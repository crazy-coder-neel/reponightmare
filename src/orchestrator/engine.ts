import crypto from "node:crypto";
import os from "node:os";
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type OmegaWorkflow,
} from "@future-agi/omega-core";
import { runLocalAudit, runSonarPrAnalysis } from "../agents/auditor.js";
import { runEngineer } from "../agents/engineer.js";
import { runPlanner } from "../agents/planner.js";
import type { AuditorRunSummary } from "../auditor/types.js";
import { ensureAuditorSchema } from "../auditor/schema.js";
import { createRun } from "../db/checkpoints.js";
import { ensureFreePlanMigrations } from "../db/migrations.js";
import type { EngineerRunSummary } from "../engineer/types.js";
import {
  promoteApprovedPullRequests,
  publishDraftPullRequests,
} from "../github/publisher.js";
import type { PublishSummary } from "../github/types.js";
import { ensurePlannerSchema } from "../planner/schema.js";
import type { ExecutionPlan } from "../planner/types.js";
import { runScoutScan } from "../scout/runner.js";
import type { ScoutReport } from "../scout/types.js";
import { redactString } from "../security/redact.js";
import { runGitCommand } from "../security/subprocessEnv.js";
import { SqliteRepoNightmareJournalStore } from "./journal.js";
import {
  DEFAULT_LEASE_DURATION_MS,
  ensureOrchestrationSchema,
  finalizeOrchestrationRun,
  getOrchestrationStage,
  listOrchestrationStages,
  OrchestrationOwnershipError,
  recoverStaleOrchestrationRun,
  renewOrchestrationLease,
  saveOrchestrationStage,
  startOrResumeOrchestrationRun,
} from "./schema.js";
export { OrchestrationOwnershipError, recoverStaleOrchestrationRun };
import type {
  OrchestrationResult,
  OrchestrationStageName,
  RunOrchestratorParams,
  SonarPrAnalysisSummary,
} from "./types.js";

const DEFAULT_RUN_DURATION_MS = 6 * 60 * 60 * 1000;
const MAX_ALLOWED_STAGE_RETRIES = 3;

interface StageOutputsAccumulator {
  scout?: ScoutReport;
  plan?: ExecutionPlan;
  engineer?: EngineerRunSummary;
  localAudit?: AuditorRunSummary;
  draftPr?: PublishSummary;
  sonarPr?: SonarPrAnalysisSummary;
  promotePr?: PublishSummary;
  lastStage?: OrchestrationStageName;
}

class OrchestratorAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorAbortError";
  }
}

function clampStageRetries(raw: number | undefined): number {
  if (raw === undefined) return 1;
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.min(MAX_ALLOWED_STAGE_RETRIES, Math.floor(raw));
}

function resolveBaselineSha(repoPath: string, provided?: string): string {
  if (provided && provided.trim().length > 0) {
    return provided.trim();
  }
  return runGitCommand(repoPath, ["rev-parse", "HEAD"]);
}

function resolveDefaultBranch(repoPath: string, provided?: string): string {
  if (provided && provided.trim().length > 0) {
    return provided.trim();
  }
  const branch = runGitCommand(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch === "HEAD" ? "main" : branch;
}

function ensureRunRecord(params: RunOrchestratorParams, runId: string, startedAt: string): void {
  const existing = params.db
    .prepare(`SELECT id FROM runs WHERE id = ?`)
    .get(runId) as { id: string } | undefined;
  if (existing) {
    return;
  }

  const durationMs = params.runDurationMs ?? DEFAULT_RUN_DURATION_MS;
  const deadlineAt = new Date(Date.parse(startedAt) + durationMs).toISOString();
  const defaultBranch = resolveDefaultBranch(params.repoPath, params.defaultBranch);
  const baselineSha = resolveBaselineSha(params.repoPath, params.baselineSha);

  createRun(params.db, {
    id: runId,
    repoOwner: params.repoOwner ?? "unknown-owner",
    repoName: params.repoName ?? "unknown-repo",
    defaultBranch,
    baselineSha,
    startedAt,
    deadlineAt,
  });
}

function summarizeForStage(stage: OrchestrationStageName, result: unknown): JsonObject {
  switch (stage) {
    case "SCOUT": {
      const r = result as ScoutReport;
      return {
        filesScanned: r.filesScanned,
        findingsCount: r.findings.length,
        persistedCount: r.persistedCount,
        deduplicatedCount: r.deduplicatedCount,
      };
    }
    case "PLANNER": {
      const r = result as ExecutionPlan;
      return {
        totalTasks: r.tasks.length,
        blockedHighRisk: r.tasks.filter((t) => t.approvalStatus === "HUMAN_APPROVAL_REQUIRED").length,
      };
    }
    case "ENGINEER": {
      const r = result as EngineerRunSummary;
      return {
        executed: r.executed.length,
        resumed: r.resumed,
        skippedBlocked: r.skippedBlocked,
        failed: r.failed,
      };
    }
    case "LOCAL_AUDIT": {
      const r = result as AuditorRunSummary;
      return {
        passed: r.passed,
        failed: r.failed,
        needsHumanReview: r.needsHumanReview,
        resumed: r.resumed,
      };
    }
    case "SONAR_PR": {
      const r = result as SonarPrAnalysisSummary;
      return {
        total: r.results.length,
        passed: r.results.filter((x) => x.passed).length,
        failed: r.results.filter((x) => !x.passed).length,
      };
    }
    case "DRAFT_PR":
    case "PROMOTE_PR": {
      const r = result as PublishSummary;
      return {
        published: r.published,
        resumed: r.resumed,
        blocked: r.blocked,
        failed: r.failed,
      };
    }
  }
}

function recordSkippedStage(
  params: RunOrchestratorParams,
  runId: string,
  ownerId: string,
  stageName: OrchestrationStageName,
  reason: string,
  signal: AbortSignal
): JsonObject {
  if (signal.aborted) {
    throw new OrchestratorAbortError(`Orchestration cancelled before ${stageName}`);
  }
  const now = new Date().toISOString();
  const summary: JsonObject = { skipped: true, reason };
  saveOrchestrationStage(params.db, {
    runId,
    stageName,
    status: "SKIPPED",
    attempts: 0,
    expectedOwnerId: ownerId,
    summary,
    startedAt: now,
    endedAt: now,
    secretsToRedact: params.secretsToRedact,
  });
  params.logger?.log("DAEMON", "INFO", `Stage ${stageName} skipped: ${reason}`);
  return summary;
}

async function runStageWithPersistence<T>(
  params: RunOrchestratorParams,
  runId: string,
  ownerId: string,
  stageName: OrchestrationStageName,
  signal: AbortSignal,
  acc: StageOutputsAccumulator,
  assignResult: (value: T) => void,
  fn: () => Promise<T>
): Promise<JsonObject> {
  if (signal.aborted) {
    throw new OrchestratorAbortError(`Orchestration cancelled before ${stageName}`);
  }

  const existing = getOrchestrationStage(params.db, runId, stageName);
  if (existing && existing.status === "COMPLETED") {
    params.logger?.log("DAEMON", "INFO", `Stage ${stageName} already ${existing.status}; skipping re-execution`);
    if (existing.summaryJson) {
      try {
        return JSON.parse(existing.summaryJson) as JsonObject;
      } catch {
        return { resumed: true, stage: stageName };
      }
    }
    return { resumed: true, stage: stageName };
  }

  const attempts = (existing?.attempts ?? 0) + 1;
  const startedAt = existing?.startedAt ?? new Date().toISOString();
  acc.lastStage = stageName;

  saveOrchestrationStage(params.db, {
    runId,
    stageName,
    status: "RUNNING",
    attempts,
    expectedOwnerId: ownerId,
    startedAt,
    secretsToRedact: params.secretsToRedact,
  });
  params.logger?.log("DAEMON", "INFO", `Stage ${stageName} started (attempt ${attempts})`);

  try {
    const result = await fn();
    if (signal.aborted) {
      saveOrchestrationStage(params.db, {
        runId,
        stageName,
        status: "CANCELLED",
        attempts,
        expectedOwnerId: ownerId,
        errorMessage: "Cancelled before stage completion",
        startedAt,
        endedAt: new Date().toISOString(),
        secretsToRedact: params.secretsToRedact,
      });
      throw new OrchestratorAbortError(`Orchestration cancelled during ${stageName}`);
    }

    assignResult(result);
    const summary = summarizeForStage(stageName, result);
    saveOrchestrationStage(params.db, {
      runId,
      stageName,
      status: "COMPLETED",
      attempts,
      expectedOwnerId: ownerId,
      summary,
      startedAt,
      endedAt: new Date().toISOString(),
      secretsToRedact: params.secretsToRedact,
    });
    params.logger?.log("DAEMON", "INFO", `Stage ${stageName} completed`, { meta: summary });
    return summary;
  } catch (err) {
    const secrets = params.secretsToRedact ?? [];
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactString(rawMsg, secrets);

    if (err instanceof OrchestrationOwnershipError) {
      params.logger?.log("DAEMON", "ERROR", `Stage ${stageName} fenced: ${safeMsg}`);
      throw err;
    }

    const isAbort = signal.aborted || err instanceof OrchestratorAbortError;

    saveOrchestrationStage(params.db, {
      runId,
      stageName,
      status: isAbort ? "CANCELLED" : "FAILED",
      attempts,
      expectedOwnerId: ownerId,
      errorMessage: safeMsg,
      startedAt,
      endedAt: new Date().toISOString(),
      secretsToRedact: secrets,
    });
    params.logger?.log(
      "DAEMON",
      isAbort ? "WARN" : "ERROR",
      `Stage ${stageName} ${isAbort ? "cancelled" : "failed"}: ${safeMsg}`
    );
    throw err;
  }
}

export function buildMaintenanceWorkflow(params: {
  runParams: RunOrchestratorParams;
  runId: string;
  ownerId: string;
  signal: AbortSignal;
  acc: StageOutputsAccumulator;
}): OmegaWorkflow {
  const { runParams, runId, ownerId, signal, acc } = params;
  const maxRetries = clampStageRetries(runParams.maxStageRetries);
  const retryConfig = {
    maxAttempts: 1 + maxRetries,
    backoffMs: runParams.retryBackoffMs ?? 25,
    retryOn: (error: unknown) =>
      !signal.aborted &&
      !(error instanceof OrchestratorAbortError) &&
      !(error instanceof OrchestrationOwnershipError),
  };

  const deps = runParams.deps ?? {};
  const publishEnabled = runParams.publishEnabled ?? true;
  const sonarEnabled = runParams.sonarEnabled ?? true;

  const scoutTool = tool({
    name: "rn_stage_scout",
    description: "Run read-only Scout repository scan.",
    inputSchema: { runId: "string" },
    execute: () =>
      runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "SCOUT",
        signal,
        acc,
        (v) => {
          acc.scout = v;
        },
        () =>
          (deps.runScout ?? runScoutScan)({
            db: runParams.db,
            runId,
            repoPath: runParams.repoPath,
            provider: runParams.provider,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      ),
  });

  const plannerTool = tool({
    name: "rn_stage_planner",
    description: "Prioritize findings and enforce risk-based approval policies.",
    inputSchema: { runId: "string" },
    execute: () =>
      runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "PLANNER",
        signal,
        acc,
        (v) => {
          acc.plan = v;
        },
        () =>
          (deps.runPlanner ?? runPlanner)({
            db: runParams.db,
            runId,
            provider: runParams.provider,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      ),
  });

  const engineerTool = tool({
    name: "rn_stage_engineer",
    description: "Implement approved tasks via Tirion in isolated Git worktrees.",
    inputSchema: { runId: "string" },
    execute: () =>
      runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "ENGINEER",
        signal,
        acc,
        (v) => {
          acc.engineer = v;
        },
        () =>
          (deps.runEngineer ?? runEngineer)({
            db: runParams.db,
            runId,
            repoPath: runParams.repoPath,
            worktreeBaseDir: runParams.worktreeBaseDir,
            approvedHighRiskTaskIds: runParams.approvedHighRiskTaskIds,
            retryFailedTaskIds: runParams.retryFailedTaskIds,
            tirionTimeoutSeconds: runParams.tirionTimeoutSeconds,
            executor: runParams.tirionExecutor,
            depsCacheDir: runParams.depsCacheDir,
            dependencyInstaller: runParams.dependencyInstaller,
            allowLifecycleScripts: runParams.allowLifecycleScripts,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      ),
  });

  const localAuditTool = tool({
    name: "rn_stage_local_audit",
    description: "Run independent local build, test, and diff verification.",
    inputSchema: { runId: "string" },
    execute: () =>
      runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "LOCAL_AUDIT",
        signal,
        acc,
        (v) => {
          acc.localAudit = v;
        },
        () =>
          (deps.runLocalAudit ?? runLocalAudit)({
            db: runParams.db,
            runId,
            approvedHighRiskTaskIds: runParams.approvedHighRiskTaskIds,
            commands: runParams.commands,
            enforceAllowedFiles: runParams.enforceAllowedFiles ?? true,
            allowDestructiveRefactor: runParams.allowDestructiveRefactor,
            depsCacheDir: runParams.depsCacheDir,
            dependencyInstaller: runParams.dependencyInstaller,
            allowLifecycleScripts: runParams.allowLifecycleScripts,
            commandTimeoutSeconds: runParams.commandTimeoutSeconds,
            provider: runParams.provider,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      ),
  });

  const draftPrTool = tool({
    name: "rn_stage_draft_pr",
    description: "Push verified task branches and create Draft Pull Requests.",
    inputSchema: { runId: "string" },
    execute: async () => {
      if (!publishEnabled) {
        return recordSkippedStage(runParams, runId, ownerId, "DRAFT_PR", "publishEnabled is false", signal);
      }
      return runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "DRAFT_PR",
        signal,
        acc,
        (v) => {
          acc.draftPr = v;
        },
        () =>
          (deps.publishDraftPrs ?? publishDraftPullRequests)({
            db: runParams.db,
            runId,
            githubConfig: runParams.githubConfig,
            remote: runParams.remote,
            approvedHighRiskTaskIds: runParams.approvedHighRiskTaskIds,
            fetchFn: runParams.githubFetchFn,
            pushExecutor: runParams.pushExecutor,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      );
    },
  });

  const sonarPrTool = tool({
    name: "rn_stage_sonar_pr",
    description: "Run SonarQube Cloud PR analysis against open Draft PRs.",
    inputSchema: { runId: "string" },
    execute: async () => {
      if (!publishEnabled || !sonarEnabled) {
        return recordSkippedStage(
          runParams,
          runId,
          ownerId,
          "SONAR_PR",
          !publishEnabled ? "publishEnabled is false" : "sonarEnabled is false",
          signal
        );
      }
      return runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "SONAR_PR",
        signal,
        acc,
        (v) => {
          acc.sonarPr = v;
        },
        () =>
          (deps.runSonarPrAnalysis ?? runSonarPrAnalysis)({
            db: runParams.db,
            runId,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
            sonar: {
              config: runParams.sonarConfig,
              scannerExecutor: runParams.sonarScannerExecutor,
              fetchFn: runParams.sonarFetchFn,
            },
          })
      );
    },
  });

  const promotePrTool = tool({
    name: "rn_stage_promote_pr",
    description: "Promote Draft PRs to Ready-for-Review after Quality Gate OK.",
    inputSchema: { runId: "string" },
    execute: async () => {
      if (!publishEnabled || !sonarEnabled) {
        return recordSkippedStage(
          runParams,
          runId,
          ownerId,
          "PROMOTE_PR",
          !publishEnabled ? "publishEnabled is false" : "sonarEnabled is false",
          signal
        );
      }
      return runStageWithPersistence(
        runParams,
        runId,
        ownerId,
        "PROMOTE_PR",
        signal,
        acc,
        (v) => {
          acc.promotePr = v;
        },
        () =>
          (deps.promoteApprovedPrs ?? promoteApprovedPullRequests)({
            db: runParams.db,
            runId,
            githubConfig: runParams.githubConfig,
            approvedHighRiskTaskIds: runParams.approvedHighRiskTaskIds,
            fetchFn: runParams.githubFetchFn,
            logger: runParams.logger,
            secretsToRedact: runParams.secretsToRedact,
          })
      );
    },
  });

  return defineWorkflow({
    id: "reponightmare-maintenance",
    name: "RepoNightmare Autonomous Maintenance Pipeline",
    steps: [
      inputStep("start"),
      toolStep("scout", scoutTool, { input: { runId }, retry: retryConfig }),
      toolStep("planner", plannerTool, { input: { runId }, retry: retryConfig }),
      toolStep("engineer", engineerTool, { input: { runId }, retry: retryConfig }),
      toolStep("local_audit", localAuditTool, { input: { runId }, retry: retryConfig }),
      toolStep("draft_pr", draftPrTool, { input: { runId }, retry: retryConfig }),
      toolStep("sonar_pr", sonarPrTool, { input: { runId }, retry: retryConfig }),
      toolStep("promote_pr", promotePrTool, { input: { runId }, retry: retryConfig }),
      outputStep("done"),
    ],
  });
}

function extractWorkflowFailureMessage(
  output: AgentWorkflowRunOutput,
  secrets: readonly string[]
): string {
  const failedStep = [...output.steps].reverse().find((s) => s.status === "failed");
  const raw = failedStep?.error ?? output.statusReason ?? `Workflow ended with status ${output.status}`;
  return redactString(raw, secrets);
}

export async function runOrchestrator(
  params: RunOrchestratorParams
): Promise<OrchestrationResult> {
  ensureFreePlanMigrations(params.db);
  ensurePlannerSchema(params.db);
  ensureAuditorSchema(params.db);
  ensureOrchestrationSchema(params.db);

  const secrets = params.secretsToRedact ?? [];
  const runId =
    params.runId?.trim() ||
    `run_${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;
  const startedAt = new Date().toISOString();
  const ownerId = `owner_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const leaseDurationMs = params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

  ensureRunRecord(params, runId, startedAt);
  if (params.recoverStale) {
    const recovery = recoverStaleOrchestrationRun(params.db, { runId });
    if (recovery.recovered) {
      params.logger?.log(
        "DAEMON",
        "WARN",
        `Recovered stale RUNNING run ${runId} (previousOwner=${recovery.previousOwnerId ?? "unknown"}, previousPid=${recovery.previousPid ?? "unknown"}, interruptedStage=${recovery.interruptedStage ?? "none"})`
      );
    }
  }

  const { resumed } = startOrResumeOrchestrationRun(params.db, {
    runId,
    omegaWorkflowId: "reponightmare-maintenance",
    startedAt,
    ownerId,
    ownerPid: process.pid,
    ownerHost: os.hostname(),
    leaseDurationMs,
  });

  params.logger?.log(
    "DAEMON",
    "INFO",
    `${resumed ? "Resuming" : "Starting"} RepoNightmare orchestration run ${runId}`
  );

  const abortController = new AbortController();
  const cleanupFns: Array<() => void> = [];

  const heartbeatMs = Math.max(
    50,
    params.heartbeatIntervalMs ?? Math.floor(leaseDurationMs / 3)
  );
  const heartbeatTimer = setInterval(() => {
    try {
      const renewed = renewOrchestrationLease(params.db, {
        runId,
        ownerId,
        leaseDurationMs,
      });
      if (!renewed && !abortController.signal.aborted) {
        abortController.abort(
          new OrchestrationOwnershipError(`Lost orchestration lease ownership for ${runId}`)
        );
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
        abortController.abort(
          new OrchestrationOwnershipError(`Lease renewal failed for ${runId}: ${msg}`)
        );
      }
    }
  }, heartbeatMs);
  heartbeatTimer.unref();
  cleanupFns.push(() => clearInterval(heartbeatTimer));

  if (params.signal) {
    if (params.signal.aborted) {
      abortController.abort(params.signal.reason ?? new OrchestratorAbortError("Cancelled by caller"));
    } else {
      const onCallerAbort = () => {
        abortController.abort(params.signal?.reason ?? new OrchestratorAbortError("Cancelled by caller"));
      };
      params.signal.addEventListener("abort", onCallerAbort, { once: true });
      cleanupFns.push(() => params.signal?.removeEventListener("abort", onCallerAbort));
    }
  }

  if (params.installSignalHandlers !== false) {
    const onSigInt = () => {
      abortController.abort(new OrchestratorAbortError("Received SIGINT"));
    };
    const onSigTerm = () => {
      abortController.abort(new OrchestratorAbortError("Received SIGTERM"));
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    cleanupFns.push(() => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    });
  }

  const acc: StageOutputsAccumulator = {};
  const workflow = buildMaintenanceWorkflow({
    runParams: params,
    runId,
    ownerId,
    signal: abortController.signal,
    acc,
  });

  const journalStore = new SqliteRepoNightmareJournalStore({
    db: params.db,
    runId,
    expectedOwnerId: ownerId,
    secretsToRedact: secrets,
  });
  const app = createOmega({
    journal: {
      store: journalStore,
      runId,
      epochId: ownerId,
    },
  });

  try {
    const wfResult = await app.runWorkflow(
      workflow,
      { runId },
      {
        signal: abortController.signal,
      }
    );

    const wasCancelled = abortController.signal.aborted;
    if (wfResult.status === "succeeded" && !wasCancelled) {
      finalizeOrchestrationRun(params.db, {
        runId,
        status: "COMPLETED",
        expectedOwnerId: ownerId,
        omegaRunId: wfResult.id,
        omegaTraceId: wfResult.traceId,
        lastStage: acc.lastStage,
        secretsToRedact: secrets,
      });
      params.logger?.log("DAEMON", "INFO", `Orchestration run ${runId} completed`);

      return {
        runId,
        status: "COMPLETED",
        resumed,
        cancelled: false,
        omegaWorkflowRunId: wfResult.id,
        omegaTraceId: wfResult.traceId,
        stages: listOrchestrationStages(params.db, runId),
        scout: acc.scout,
        plan: acc.plan,
        engineer: acc.engineer,
        localAudit: acc.localAudit,
        draftPr: acc.draftPr,
        sonarPr: acc.sonarPr,
        promotePr: acc.promotePr,
      };
    }

    const errMsg = wasCancelled
      ? "Orchestration cancelled"
      : extractWorkflowFailureMessage(wfResult, secrets);
    const finalStatus = wasCancelled ? "STOPPED" : "FAILED";

    finalizeOrchestrationRun(params.db, {
      runId,
      status: finalStatus,
      expectedOwnerId: ownerId,
      omegaRunId: wfResult.id,
      omegaTraceId: wfResult.traceId,
      lastStage: acc.lastStage,
      errorMessage: errMsg,
      secretsToRedact: secrets,
    });
    params.logger?.log(
      "DAEMON",
      wasCancelled ? "WARN" : "ERROR",
      `Orchestration run ${runId} ended with ${finalStatus}: ${errMsg}`
    );

    return {
      runId,
      status: finalStatus,
      resumed,
      cancelled: wasCancelled,
      omegaWorkflowRunId: wfResult.id,
      omegaTraceId: wfResult.traceId,
      stages: listOrchestrationStages(params.db, runId),
      scout: acc.scout,
      plan: acc.plan,
      engineer: acc.engineer,
      localAudit: acc.localAudit,
      draftPr: acc.draftPr,
      sonarPr: acc.sonarPr,
      promotePr: acc.promotePr,
      error: errMsg,
    };
  } catch (err) {
    const wasCancelled = abortController.signal.aborted || err instanceof OrchestratorAbortError;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactString(rawMsg, secrets);
    const finalStatus = wasCancelled ? "STOPPED" : "FAILED";

    finalizeOrchestrationRun(params.db, {
      runId,
      status: finalStatus,
      expectedOwnerId: ownerId,
      lastStage: acc.lastStage,
      errorMessage: safeMsg,
      secretsToRedact: secrets,
    });
    params.logger?.log(
      "DAEMON",
      wasCancelled ? "WARN" : "ERROR",
      `Orchestration run ${runId} ${finalStatus}: ${safeMsg}`
    );

    return {
      runId,
      status: finalStatus,
      resumed,
      cancelled: wasCancelled,
      stages: listOrchestrationStages(params.db, runId),
      scout: acc.scout,
      plan: acc.plan,
      engineer: acc.engineer,
      localAudit: acc.localAudit,
      draftPr: acc.draftPr,
      sonarPr: acc.sonarPr,
      promotePr: acc.promotePr,
      error: safeMsg,
    };
  } finally {
    for (const cleanup of cleanupFns) {
      cleanup();
    }
  }
}
