import crypto from "node:crypto";
import os from "node:os";
import { ensureAuditorSchema } from "../auditor/schema.js";
import { createRun } from "../db/checkpoints.js";
import { ensureFreePlanMigrations } from "../db/migrations.js";
import { ensurePlannerSchema } from "../planner/schema.js";
import { redactString } from "../security/redact.js";
import { runGitCommand } from "../security/subprocessEnv.js";
import { runOrchestrator } from "./engine.js";
import {
  DEFAULT_LEASE_DURATION_MS,
  ensureOrchestrationSchema,
  ensurePatrolSchema,
  finalizePatrolSession,
  isPatrolStopRequested,
  listPatrolCycles,
  OrchestrationOwnershipError,
  recordPatrolCycle,
  recoverStalePatrolSession,
  renewPatrolLease,
  requestPatrolStop,
  resetStagesForNextPatrolCycle,
  startOrResumePatrolSession,
} from "./schema.js";
export { recoverStalePatrolSession, requestPatrolStop };
import type {
  OrchestrationResult,
  OrchestrationStageName,
  PatrolCycleOutcome,
  PatrolResult,
  PatrolSessionStatus,
  RunPatrolParams,
} from "./types.js";

export const DEFAULT_PATROL_DURATION_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_PATROL_SCAN_INTERVAL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;

const ALL_PATROL_STAGES: readonly OrchestrationStageName[] = [
  "SCOUT",
  "PLANNER",
  "ENGINEER",
  "LOCAL_AUDIT",
  "DRAFT_PR",
  "SONAR_PR",
  "PROMOTE_PR",
];

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveGitDefaultBranch(repoPath: string, provided?: string): string {
  if (provided && provided.trim().length > 0) {
    return provided.trim();
  }
  const branch = runGitCommand(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch === "HEAD" ? "main" : branch;
}

function resolveGitHeadSha(repoPath: string, provided?: string): string {
  if (provided && provided.trim().length > 0) {
    return provided.trim();
  }
  return runGitCommand(repoPath, ["rev-parse", "HEAD"]);
}

function countTasksProcessed(res: OrchestrationResult): number {
  const executed = res.engineer?.executed.filter((t) => t.status === "VERIFYING").length ?? 0;
  const published =
    (res.draftPr?.published ?? 0) + (res.promotePr?.published ?? 0);
  return Math.max(executed, published);
}

function countNewFindings(res: OrchestrationResult): number {
  return res.scout?.persistedCount ?? 0;
}

function hasPendingWork(res: OrchestrationResult): boolean {
  const newFindings = countNewFindings(res);
  const freshExecuted =
    res.engineer?.executed.filter((t) => t.status === "VERIFYING" || t.status === "FAILED")
      .length ?? 0;
  const freshAudited =
    res.localAudit?.records.filter((r) => !r.resumedFromCheckpoint).length ?? 0;
  const freshPublished =
    (res.draftPr?.published ?? 0) + (res.promotePr?.published ?? 0);
  return newFindings > 0 || freshExecuted > 0 || freshAudited > 0 || freshPublished > 0;
}

export async function runPatrol(params: RunPatrolParams): Promise<PatrolResult> {
  ensureFreePlanMigrations(params.db);
  ensurePlannerSchema(params.db);
  ensureAuditorSchema(params.db);
  ensureOrchestrationSchema(params.db);
  ensurePatrolSchema(params.db);

  const nowMsFn = params.nowMsFn ?? (() => Date.now());
  const sleepFn = params.sleepFn ?? abortableSleep;
  const secrets = params.secretsToRedact ?? [];

  const durationMs =
    params.runDurationMs !== undefined && Number.isFinite(params.runDurationMs) && params.runDurationMs > 0
      ? Math.floor(params.runDurationMs)
      : DEFAULT_PATROL_DURATION_MS;
  const scanIntervalMs =
    params.scanIntervalMs !== undefined && Number.isFinite(params.scanIntervalMs) && params.scanIntervalMs >= 0
      ? Math.floor(params.scanIntervalMs)
      : DEFAULT_PATROL_SCAN_INTERVAL_MS;
  const maxConsecutiveFailures = Math.max(
    1,
    params.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
  );

  const runId =
    params.runId?.trim() ||
    `patrol_${new Date(nowMsFn()).toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;

  const initStartedAt = new Date(nowMsFn()).toISOString();
  const initDeadlineAt = new Date(nowMsFn() + durationMs).toISOString();

  const existingRun = params.db
    .prepare(`SELECT id FROM runs WHERE id = ?`)
    .get(runId) as { id: string } | undefined;
  if (!existingRun) {
    createRun(params.db, {
      id: runId,
      repoOwner: params.repoOwner ?? "unknown-owner",
      repoName: params.repoName ?? "unknown-repo",
      defaultBranch: resolveGitDefaultBranch(params.repoPath, params.defaultBranch),
      baselineSha: resolveGitHeadSha(params.repoPath, params.baselineSha),
      startedAt: initStartedAt,
      deadlineAt: initDeadlineAt,
    });
  }

  const ownerId = `patrol_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const leaseDurationMs = params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

  if (params.recoverStale) {
    const stalePatrol = recoverStalePatrolSession(params.db, { runId });
    if (stalePatrol.recovered) {
      params.logger?.log(
        "DAEMON",
        "WARN",
        `Recovered stale patrol ${runId} (previousOwner=${stalePatrol.previousOwnerId ?? "unknown"}, previousPid=${stalePatrol.previousPid ?? "unknown"})`
      );
    }
  }

  const session = startOrResumePatrolSession(params.db, {
    runId,
    scanIntervalMs,
    startedAt: initStartedAt,
    deadlineAt: initDeadlineAt,
    ownerId,
    ownerPid: process.pid,
    ownerHost: os.hostname(),
    leaseDurationMs,
  });

  const deadlineMs = Date.parse(session.deadlineAt);
  const abortController = new AbortController();
  const cleanupFns: Array<() => void> = [];

  const heartbeatMs = Math.max(
    50,
    params.heartbeatIntervalMs ?? Math.floor(leaseDurationMs / 3)
  );
  const heartbeatTimer = setInterval(() => {
    try {
      const renewed = renewPatrolLease(params.db, {
        runId,
        ownerId,
        leaseDurationMs,
      });
      if (!renewed && !abortController.signal.aborted) {
        abortController.abort(
          new OrchestrationOwnershipError(`Lost patrol lease ownership for ${runId}`)
        );
        return;
      }
      if (!abortController.signal.aborted && isPatrolStopRequested(params.db, runId)) {
        abortController.abort(new Error(`Stop requested for patrol ${runId}`));
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
        abortController.abort(
          new OrchestrationOwnershipError(`Patrol lease renewal failed for ${runId}: ${msg}`)
        );
      }
    }
  }, heartbeatMs);
  heartbeatTimer.unref();
  cleanupFns.push(() => clearInterval(heartbeatTimer));

  if (params.signal) {
    if (params.signal.aborted) {
      abortController.abort(params.signal.reason);
    } else {
      const onCallerAbort = () => abortController.abort(params.signal?.reason);
      params.signal.addEventListener("abort", onCallerAbort, { once: true });
      cleanupFns.push(() => params.signal?.removeEventListener("abort", onCallerAbort));
    }
  }

  if (params.installSignalHandlers !== false) {
    const onSigInt = () => abortController.abort(new Error("Received SIGINT"));
    const onSigTerm = () => abortController.abort(new Error("Received SIGTERM"));
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    cleanupFns.push(() => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    });
  }

  params.logger?.log(
    "DAEMON",
    "INFO",
    `${session.resumed ? "Resuming" : "Starting"} patrol ${runId} (deadline=${session.deadlineAt}, scanIntervalMs=${scanIntervalMs})`
  );

  let cycleNumber = session.lastCycleNumber;
  let consecutiveFailures = 0;
  let finalStatus: PatrolSessionStatus = "COMPLETED";
  let finalError: string | undefined;

  try {
    while (!abortController.signal.aborted && nowMsFn() < deadlineMs) {
      if (isPatrolStopRequested(params.db, runId)) {
        abortController.abort(new Error(`Stop requested for patrol ${runId}`));
        break;
      }
      if (params.maxCycles !== undefined && cycleNumber - session.lastCycleNumber >= params.maxCycles) {
        break;
      }

      cycleNumber++;
      const cycleStartMs = nowMsFn();
      const cycleStartedAt = new Date(cycleStartMs).toISOString();

      // If previous orchestration run ended COMPLETED, reset stage state for the new scan cycle.
      // If it ended FAILED/STOPPED/RUNNING (with recoverStale), let runOrchestrator resume incomplete stages first.
      const prevOrch = params.db
        .prepare(`SELECT status FROM orchestration_runs WHERE run_id = ?`)
        .get(runId) as { status: string } | undefined;
      if (prevOrch?.status === "COMPLETED") {
        resetStagesForNextPatrolCycle(params.db, runId, ALL_PATROL_STAGES, ownerId);
      }

      params.logger?.log("DAEMON", "INFO", `Patrol ${runId} starting cycle #${cycleNumber}`);

      const orchRes = await runOrchestrator({
        ...params,
        runId,
        signal: abortController.signal,
        installSignalHandlers: false,
      });

      const cycleEndMs = nowMsFn();
      const cycleEndedAt = new Date(cycleEndMs).toISOString();

      let outcome: PatrolCycleOutcome;
      let cycleErr: string | undefined;
      if (orchRes.cancelled || abortController.signal.aborted) {
        outcome = "STOPPED";
        cycleErr = orchRes.error ?? "Patrol cancelled";
        finalStatus = "STOPPED";
        finalError = cycleErr;
      } else if (orchRes.status === "FAILED") {
        outcome = "FAILED";
        cycleErr = orchRes.error ?? "Orchestration cycle failed";
        consecutiveFailures++;
      } else if (hasPendingWork(orchRes)) {
        outcome = "WORK_EXECUTED";
        consecutiveFailures = 0;
      } else {
        outcome = "IDLE";
        consecutiveFailures = 0;
      }

      const remainingBeforeNext = Math.max(0, deadlineMs - nowMsFn());
      const willSleep =
        outcome !== "STOPPED" &&
        consecutiveFailures < maxConsecutiveFailures &&
        remainingBeforeNext > 0 &&
        (params.maxCycles === undefined ||
          cycleNumber - session.lastCycleNumber < params.maxCycles);

      const plannedIdleMs = willSleep ? Math.min(scanIntervalMs, remainingBeforeNext) : 0;

      try {
        recordPatrolCycle(params.db, {
          runId,
          cycleNumber,
          outcome,
          newFindingsCount: countNewFindings(orchRes),
          tasksProcessed: countTasksProcessed(orchRes),
          idleMs: plannedIdleMs,
          expectedOwnerId: ownerId,
          errorMessage: cycleErr,
          startedAt: cycleStartedAt,
          endedAt: cycleEndedAt,
          secretsToRedact: secrets,
        });
      } catch (err) {
        if (err instanceof OrchestrationOwnershipError) {
          finalStatus = "STOPPED";
          finalError = redactString(err.message, secrets);
          break;
        }
        throw err;
      }

      params.logger?.log(
        "DAEMON",
        outcome === "FAILED" ? "ERROR" : outcome === "STOPPED" ? "WARN" : "INFO",
        `Patrol ${runId} cycle #${cycleNumber} finished: outcome=${outcome}, idleMs=${plannedIdleMs}`,
        { meta: { cycleNumber, outcome, newFindings: countNewFindings(orchRes), tasksProcessed: countTasksProcessed(orchRes), idleMs: plannedIdleMs } }
      );

      if (outcome === "STOPPED") {
        break;
      }

      if (consecutiveFailures >= maxConsecutiveFailures) {
        finalStatus = "FAILED";
        finalError = redactString(
          `Patrol stopped after ${consecutiveFailures} consecutive failed cycles: ${cycleErr ?? "unknown error"}`,
          secrets
        );
        break;
      }

      if (!willSleep) {
        break;
      }

      await sleepFn(plannedIdleMs, abortController.signal);
    }

    if (abortController.signal.aborted && finalStatus !== "FAILED") {
      finalStatus = "STOPPED";
      finalError =
        finalError ??
        (abortController.signal.reason instanceof Error
          ? redactString(abortController.signal.reason.message, secrets)
          : "Patrol cancelled");
    }

    const endedAt = new Date(nowMsFn()).toISOString();
    finalizePatrolSession(params.db, {
      runId,
      status: finalStatus,
      endedAt,
      expectedOwnerId: ownerId,
      errorMessage: finalError,
      secretsToRedact: secrets,
    });

    params.logger?.log(
      "DAEMON",
      finalStatus === "FAILED" ? "ERROR" : finalStatus === "STOPPED" ? "WARN" : "INFO",
      `Patrol ${runId} ended with status=${finalStatus}`
    );

    const sessionRow = params.db
      .prepare(
        `SELECT cycles_completed, work_cycles, idle_cycles, failed_cycles
         FROM patrol_sessions WHERE run_id = ?`
      )
      .get(runId) as {
      cycles_completed: number;
      work_cycles: number;
      idle_cycles: number;
      failed_cycles: number;
    };

    return {
      runId,
      status: finalStatus,
      resumed: session.resumed,
      cancelled: finalStatus === "STOPPED",
      startedAt: session.startedAt,
      deadlineAt: session.deadlineAt,
      endedAt,
      cyclesCompleted: sessionRow.cycles_completed,
      workCycles: sessionRow.work_cycles,
      idleCycles: sessionRow.idle_cycles,
      failedCycles: sessionRow.failed_cycles,
      cycles: listPatrolCycles(params.db, runId),
      error: finalError,
    };
  } finally {
    for (const cleanup of cleanupFns) {
      cleanup();
    }
  }
}
