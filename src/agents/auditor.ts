import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agent, runAgent } from "@future-agi/omega-core";
import type { ModelProvider, OmegaAgent } from "@future-agi/omega-core";
import { runSafeCommand, type CommandSpec } from "../auditor/commandRunner.js";
import { inspectWorktreeDiff } from "../auditor/diffInspector.js";
import { ensureAuditorSchema } from "../auditor/schema.js";
import {
  provisionWorktreeDependencies,
  type DependencyInstallExecutor,
} from "../engineer/dependencyCache.js";
import type {
  AuditDecision,
  AuditRecord,
  AuditorRunSummary,
  AuditStage,
  DiffSummary,
  VerificationCheckResult,
} from "../auditor/types.js";
import { saveCheckpoint } from "../db/checkpoints.js";
import { withTransaction } from "../db/connection.js";
import { ensureFreePlanMigrations } from "../db/migrations.js";
import type { StructuredLogger } from "../logging/logger.js";
import { OLLAMA_DEFAULT_PROVIDER_ID } from "../omega/provider.js";
import type { ApprovalStatus, RiskLevel } from "../planner/types.js";
import {
  buildSonarScannerArgs,
  createDefaultSonarScannerExecutor,
  fetchQualityGateStatus,
  loadSonarConfig,
  parseReportTaskFile,
  pollCeTaskUntilComplete,
  type SonarAnalysisResult,
  type SonarConfig,
  type SonarPullRequestContext,
  type SonarScannerExecutor,
} from "../sonar/client.js";
import { redactString } from "../security/redact.js";

export const AUDITOR_AGENT_ID = "reponightmare-auditor";
export const AUDITOR_AGENT_NAME = "RepoNightmare Auditor";

export const AUDITOR_INSTRUCTIONS = [
  "You are RepoNightmare Auditor, a strictly read-only verification assistant.",
  "You have no write, shell, GitHub, or filesystem tools.",
  "Summarize verification results concisely in 1-2 sentences without overriding the deterministic audit decision.",
].join(" ");

export function createAuditorAgent(
  modelId: string = OLLAMA_DEFAULT_PROVIDER_ID
): OmegaAgent {
  return agent({
    id: AUDITOR_AGENT_ID,
    name: AUDITOR_AGENT_NAME,
    instructions: AUDITOR_INSTRUCTIONS,
    model: modelId,
    tools: [],
    memory: "off",
    learning: "off",
    sandbox: "none",
  });
}

export interface AuditCommandsConfig {
  readonly build?: CommandSpec | null;
  readonly typecheck?: CommandSpec | null;
  readonly test?: CommandSpec | null;
}

export interface SonarAuditOptions {
  readonly config?: SonarConfig;
  readonly scannerExecutor?: SonarScannerExecutor;
  readonly fetchFn?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly scannerTimeoutSeconds?: number;
  readonly pullRequest?: SonarPullRequestContext;
}

export interface RunAuditorParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly approvedHighRiskTaskIds?: ReadonlySet<string>;
  readonly commands?: AuditCommandsConfig;
  readonly enforceAllowedFiles?: boolean;
  readonly allowDestructiveRefactor?: boolean;
  readonly depsCacheDir?: string;
  readonly dependencyInstaller?: DependencyInstallExecutor;
  readonly allowLifecycleScripts?: boolean;
  readonly commandTimeoutSeconds?: number;
  readonly llmTimeoutMs?: number;
  readonly provider?: ModelProvider;
  readonly logger?: StructuredLogger;
  readonly secretsToRedact?: readonly string[];
  readonly sonar?: SonarAuditOptions;
}

interface TaskToAuditRow {
  readonly taskId: string;
  readonly branchName: string;
  readonly defaultBranch: string;
  readonly baselineSha: string;
  readonly commitSha: string;
  readonly riskLevel: RiskLevel;
  readonly approvalStatus: ApprovalStatus;
  readonly findingIds: readonly string[];
}

function loadTasksForAudit(db: DatabaseSync, runId: string): TaskToAuditRow[] {
  const rows = db
    .prepare(
      `SELECT
         t.id AS task_id,
         t.branch_name,
         r.default_branch,
         r.baseline_sha,
         t.last_commit_sha,
         tp.risk_level,
         tp.approval_status,
         tp.finding_ids_json
       FROM tasks t
       INNER JOIN runs r ON r.id = t.run_id
       INNER JOIN task_plans tp ON tp.task_id = t.id AND tp.run_id = t.run_id
       WHERE t.run_id = ? AND t.status = 'VERIFYING'
       ORDER BY tp.execution_order ASC`
    )
    .all(runId) as Array<{
    task_id: string;
    branch_name: string;
    default_branch: string;
    baseline_sha: string;
    last_commit_sha: string | null;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    finding_ids_json: string;
  }>;

  return rows.map((r) => ({
    taskId: r.task_id,
    branchName: r.branch_name,
    defaultBranch: r.default_branch,
    baselineSha: r.baseline_sha,
    commitSha: r.last_commit_sha ?? "",
    riskLevel: r.risk_level,
    approvalStatus: r.approval_status,
    findingIds: JSON.parse(r.finding_ids_json) as string[],
  }));
}

function resolveAllowedFiles(db: DatabaseSync, findingIds: readonly string[]): string[] {
  if (findingIds.length === 0) return [];
  const placeholders = findingIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT details_json FROM issues WHERE id IN (${placeholders})`)
    .all(...findingIds) as Array<{ details_json: string }>;

  const files = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.details_json) as { file?: string };
      if (typeof parsed.file === "string" && parsed.file.length > 0) {
        files.add(parsed.file);
      }
    } catch {
      // Ignore malformed details_json
    }
  }
  return Array.from(files);
}

function resolveCommands(
  worktreePath: string,
  overrides?: AuditCommandsConfig
): { build: CommandSpec | null; typecheck: CommandSpec | null; test: CommandSpec | null } {
  let pkgScripts: Record<string, string> = {};
  const pkgPath = path.join(worktreePath, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      pkgScripts = pkg.scripts ?? {};
    } catch {
      pkgScripts = {};
    }
  }

  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";

  const build =
    overrides?.build !== undefined
      ? overrides.build
      : typeof pkgScripts.build === "string"
        ? { bin: npmBin, args: ["run", "build"] }
        : null;

  const typecheck =
    overrides?.typecheck !== undefined
      ? overrides.typecheck
      : typeof pkgScripts.typecheck === "string"
        ? { bin: npmBin, args: ["run", "typecheck"] }
        : fs.existsSync(path.join(worktreePath, "tsconfig.json"))
          ? { bin: npxBin, args: ["tsc", "--noEmit"] }
          : null;

  const testScript = pkgScripts.test ?? "";
  const isPlaceholderTest = testScript.includes("no test specified");
  const test =
    overrides?.test !== undefined
      ? overrides.test
      : typeof pkgScripts.test === "string" && !isPlaceholderTest
        ? { bin: npmBin, args: ["test"] }
        : null;

  return { build, typecheck, test };
}

function loadAuditStage<T>(
  db: DatabaseSync,
  runId: string,
  taskId: string,
  commitSha: string,
  stage: AuditStage
): T | null {
  const row = db
    .prepare(
      `SELECT result_json FROM audit_checkpoints
       WHERE run_id = ? AND task_id = ? AND commit_sha = ? AND stage = ?`
    )
    .get(runId, taskId, commitSha, stage) as { result_json: string } | undefined;

  if (!row) return null;
  return JSON.parse(row.result_json) as T;
}

function saveAuditStage(
  db: DatabaseSync,
  runId: string,
  taskId: string,
  commitSha: string,
  stage: AuditStage,
  result: unknown
): void {
  db.prepare(
    `INSERT INTO audit_checkpoints (run_id, task_id, commit_sha, stage, result_json, completed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, task_id, commit_sha, stage) DO UPDATE SET
       result_json = excluded.result_json,
       completed_at = excluded.completed_at`
  ).run(runId, taskId, commitSha, stage, JSON.stringify(result), new Date().toISOString());
}

async function runSonarCheckForTask(params: {
  db: DatabaseSync;
  runId: string;
  taskId: string;
  branchName: string;
  commitSha: string;
  worktreePath: string;
  timeoutSec: number;
  secrets: readonly string[];
  sonar: SonarAuditOptions;
  pullRequest?: SonarPullRequestContext;
}): Promise<SonarAnalysisResult> {
  const sonarConfig = params.sonar.config ?? loadSonarConfig();
  const sonarSecrets = [...params.secrets, sonarConfig.token];
  const prContext = params.pullRequest ?? params.sonar.pullRequest;

  const existingSonar = params.db
    .prepare(
      `SELECT ce_task_id, analysis_id, project_key, branch_name, pr_number, gate_status, conditions_json, checked_at
       FROM sonar_analyses
       WHERE run_id = ? AND task_id = ? AND commit_sha = ? AND project_key = ?`
    )
    .get(params.runId, params.taskId, params.commitSha, sonarConfig.projectKey) as
    | {
        ce_task_id: string;
        analysis_id: string;
        project_key: string;
        branch_name: string;
        pr_number: number | null;
        gate_status: "OK" | "WARN" | "ERROR" | "NONE";
        conditions_json: string;
        checked_at: string;
      }
    | undefined;

  if (existingSonar && (!prContext || existingSonar.pr_number === prContext.key)) {
    return {
      ceTaskId: existingSonar.ce_task_id,
      analysisId: existingSonar.analysis_id,
      projectKey: existingSonar.project_key,
      branchName: existingSonar.branch_name,
      prNumber: existingSonar.pr_number ?? undefined,
      gateStatus: existingSonar.gate_status,
      passed: existingSonar.gate_status === "OK",
      conditions: JSON.parse(existingSonar.conditions_json),
      checkedAt: existingSonar.checked_at,
    };
  }

  let ceTaskId: string;
  const cachedScanner = loadAuditStage<{ ceTaskId: string; prNumber?: number }>(
    params.db,
    params.runId,
    params.taskId,
    params.commitSha,
    "SONAR_SCANNER_DONE"
  );

  const scannerMatchesContext =
    cachedScanner !== null &&
    (prContext
      ? cachedScanner.prNumber === prContext.key
      : cachedScanner.prNumber === undefined);

  if (scannerMatchesContext) {
    ceTaskId = cachedScanner.ceTaskId;
  } else {
    const scannerExec =
      params.sonar.scannerExecutor ?? createDefaultSonarScannerExecutor();
    const scannerArgs = buildSonarScannerArgs({
      config: sonarConfig,
      branchName: params.branchName,
      commitSha: params.commitSha,
      worktreePath: params.worktreePath,
      pullRequest: prContext,
    });
    const scanOut = await scannerExec({
      worktreePath: params.worktreePath,
      args: scannerArgs,
      env: { ...process.env, SONAR_TOKEN: sonarConfig.token },
      timeoutSeconds: params.sonar.scannerTimeoutSeconds ?? params.timeoutSec,
      secretsToRedact: sonarSecrets,
    });

    if (scanOut.timedOut || scanOut.exitCode !== 0) {
      throw new Error(
        scanOut.timedOut
          ? "Sonar scanner timed out"
          : `Sonar scanner failed with exitCode=${scanOut.exitCode}`
      );
    }
    if (!scanOut.reportTaskPath || !fs.existsSync(scanOut.reportTaskPath)) {
      throw new Error("Missing Sonar scanner report-task.txt");
    }
    const reportContent = fs.readFileSync(scanOut.reportTaskPath, "utf8");
    const reportData = parseReportTaskFile(reportContent);
    ceTaskId = reportData.ceTaskId;

    saveAuditStage(
      params.db,
      params.runId,
      params.taskId,
      params.commitSha,
      "SONAR_SCANNER_DONE",
      { ceTaskId, prNumber: prContext?.key }
    );
  }

  let sonarResult: SonarAnalysisResult;
  const cachedGate = loadAuditStage<SonarAnalysisResult>(
    params.db,
    params.runId,
    params.taskId,
    params.commitSha,
    "SONAR_GATE_CHECKED"
  );

  if (cachedGate && (!prContext || cachedGate.prNumber === prContext.key)) {
    sonarResult = cachedGate;
  } else {
    const ceRes = await pollCeTaskUntilComplete({
      config: sonarConfig,
      ceTaskId,
      fetchFn: params.sonar.fetchFn,
      pollIntervalMs: params.sonar.pollIntervalMs,
      pollTimeoutMs: params.sonar.pollTimeoutMs,
      secretsToRedact: sonarSecrets,
    });
    const gateRes = await fetchQualityGateStatus({
      config: sonarConfig,
      analysisId: ceRes.analysisId,
      fetchFn: params.sonar.fetchFn,
      secretsToRedact: sonarSecrets,
    });

    const checkedAt = new Date().toISOString();
    sonarResult = {
      ceTaskId,
      analysisId: ceRes.analysisId,
      projectKey: sonarConfig.projectKey,
      branchName: params.branchName,
      prNumber: prContext?.key,
      gateStatus: gateRes.gateStatus,
      passed: gateRes.gateStatus === "OK",
      conditions: gateRes.conditions,
      checkedAt,
    };

    saveAuditStage(
      params.db,
      params.runId,
      params.taskId,
      params.commitSha,
      "SONAR_GATE_CHECKED",
      sonarResult
    );
  }

  const gateId = `sg_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const analysisRowId = `sa_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  withTransaction(params.db, () => {
    params.db
      .prepare(
        `INSERT INTO sonar_analyses (
           id, run_id, task_id, commit_sha, project_key, branch_name, pr_number,
           ce_task_id, analysis_id, gate_status, conditions_json, checked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, task_id, commit_sha, project_key) DO UPDATE SET
           pr_number = COALESCE(excluded.pr_number, sonar_analyses.pr_number),
           ce_task_id = excluded.ce_task_id,
           analysis_id = excluded.analysis_id,
           gate_status = excluded.gate_status,
           conditions_json = excluded.conditions_json,
           checked_at = excluded.checked_at`
      )
      .run(
        analysisRowId,
        params.runId,
        params.taskId,
        params.commitSha,
        sonarResult.projectKey,
        sonarResult.branchName,
        sonarResult.prNumber ?? null,
        sonarResult.ceTaskId,
        sonarResult.analysisId,
        sonarResult.gateStatus,
        JSON.stringify(sonarResult.conditions),
        sonarResult.checkedAt
      );

    params.db
      .prepare(
        `INSERT INTO sonar_gates (id, task_id, ce_task_id, gate_status, conditions_json, checked_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        gateId,
        params.taskId,
        sonarResult.ceTaskId,
        sonarResult.gateStatus,
        JSON.stringify(sonarResult.conditions),
        sonarResult.checkedAt
      );
  });

  return sonarResult;
}

export async function runLocalAudit(
  params: Omit<RunAuditorParams, "sonar">
): Promise<AuditorRunSummary> {
  return runAuditor({ ...params, sonar: undefined });
}

export interface RunSonarPrAnalysisParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly sonar: SonarAuditOptions;
  readonly timeoutSeconds?: number;
  readonly logger?: StructuredLogger;
  readonly secretsToRedact?: readonly string[];
}

export async function runSonarPrAnalysis(
  params: RunSonarPrAnalysisParams
): Promise<{
  readonly runId: string;
  readonly results: readonly {
    readonly taskId: string;
    readonly prNumber: number;
    readonly commitSha: string;
    readonly passed: boolean;
    readonly gateStatus: string;
    readonly analysisId?: string;
    readonly reason?: string;
  }[];
}> {
  ensureAuditorSchema(params.db);
  ensureFreePlanMigrations(params.db);
  const secrets = [...(params.secretsToRedact ?? [])];
  if (params.sonar.config?.token) {
    secrets.push(params.sonar.config.token);
  }
  const timeoutSec = params.timeoutSeconds ?? 120;
  const tasks = loadTasksForAudit(params.db, params.runId);
  const results: Array<{
    taskId: string;
    prNumber: number;
    commitSha: string;
    passed: boolean;
    gateStatus: string;
    analysisId?: string;
    reason?: string;
  }> = [];

  for (const task of tasks) {
    const auditRow = params.db
      .prepare(
        `SELECT decision FROM audit_reports WHERE run_id = ? AND task_id = ? AND commit_sha = ?`
      )
      .get(params.runId, task.taskId, task.commitSha) as { decision: string } | undefined;

    if (!auditRow || auditRow.decision !== "PASSED") {
      results.push({
        taskId: task.taskId,
        prNumber: 0,
        commitSha: task.commitSha,
        passed: false,
        gateStatus: "BLOCKED",
        reason: `Local audit must be PASSED before Sonar PR analysis (found ${auditRow?.decision ?? "MISSING"})`,
      });
      continue;
    }

    const prRow = params.db
      .prepare(`SELECT pr_number, head_sha FROM pull_requests WHERE task_id = ?`)
      .get(task.taskId) as { pr_number: number; head_sha: string } | undefined;

    if (!prRow || prRow.head_sha !== task.commitSha) {
      results.push({
        taskId: task.taskId,
        prNumber: prRow?.pr_number ?? 0,
        commitSha: task.commitSha,
        passed: false,
        gateStatus: "BLOCKED",
        reason: "Draft PR with matching commitSha is required before Sonar PR analysis",
      });
      continue;
    }

    const cpRows = params.db
      .prepare(
        `SELECT state_json FROM checkpoints
         WHERE task_id = ? AND step_name IN ('DRAFT_PR_CREATED', 'SONAR_PASSED', 'TESTS_PASSED', 'TIRION_DONE', 'BRANCH_CREATED')
         ORDER BY id DESC`
      )
      .all(task.taskId) as Array<{ state_json: string }>;
    let worktreePath = "";
    for (const cpRow of cpRows) {
      try {
        const parsed = JSON.parse(cpRow.state_json) as { worktreePath?: string };
        if (typeof parsed.worktreePath === "string" && parsed.worktreePath.length > 0) {
          worktreePath = parsed.worktreePath;
          break;
        }
      } catch {
        // Ignore
      }
    }

    try {
      const sonarRes = await runSonarCheckForTask({
        db: params.db,
        runId: params.runId,
        taskId: task.taskId,
        branchName: task.branchName,
        commitSha: task.commitSha,
        worktreePath,
        timeoutSec,
        secrets,
        sonar: params.sonar,
        pullRequest: {
          key: prRow.pr_number,
          branch: task.branchName,
          base: task.defaultBranch,
        },
      });

      if (sonarRes.passed) {
        saveCheckpoint(params.db, {
          runId: params.runId,
          taskId: task.taskId,
          stepName: "SONAR_PASSED",
          nextStatus: "VERIFYING",
          lastCommitSha: task.commitSha,
          state: {
            worktreePath,
            commitSha: task.commitSha,
            prNumber: prRow.pr_number,
            analysisId: sonarRes.analysisId,
            gateStatus: sonarRes.gateStatus,
          },
          secretsToRedact: secrets,
        });
      }

      results.push({
        taskId: task.taskId,
        prNumber: prRow.pr_number,
        commitSha: task.commitSha,
        passed: sonarRes.passed,
        gateStatus: sonarRes.gateStatus,
        analysisId: sonarRes.analysisId,
      });
    } catch (err) {
      const reason = redactString(err instanceof Error ? err.message : String(err), secrets);
      params.logger?.log("AUDITOR", "ERROR", `Sonar PR analysis failed for ${task.taskId}: ${reason}`, {
        taskId: task.taskId,
      });
      results.push({
        taskId: task.taskId,
        prNumber: prRow.pr_number,
        commitSha: task.commitSha,
        passed: false,
        gateStatus: "ERROR",
        reason,
      });
    }
  }

  return { runId: params.runId, results };
}

export async function runAuditor(params: RunAuditorParams): Promise<AuditorRunSummary> {
  ensureAuditorSchema(params.db);
  ensureFreePlanMigrations(params.db);
  const secrets = [...(params.secretsToRedact ?? [])];
  if (params.sonar?.config?.token) {
    secrets.push(params.sonar.config.token);
  }
  const timeoutSec = params.commandTimeoutSeconds ?? 120;
  const approvedHigh = params.approvedHighRiskTaskIds ?? new Set<string>();
  const tasks = loadTasksForAudit(params.db, params.runId);

  const records: AuditRecord[] = [];
  let passed = 0;
  let failed = 0;
  let needsHumanReview = 0;
  let resumed = 0;

  for (const task of tasks) {
    // 1. Idempotency: if already audited for this commitSha, return stored record
    const existing = params.db
      .prepare(
        `SELECT id, decision, changed_files_json, diff_summary_json, checks_json, failure_reasons_json, explanation, audited_at
         FROM audit_reports
         WHERE run_id = ? AND task_id = ? AND commit_sha = ?`
      )
      .get(params.runId, task.taskId, task.commitSha) as
      | {
          id: string;
          decision: AuditDecision;
          changed_files_json: string;
          diff_summary_json: string;
          checks_json: string;
          failure_reasons_json: string;
          explanation: string;
          audited_at: string;
        }
      | undefined;

    if (existing) {
      resumed++;
      if (existing.decision === "PASSED") passed++;
      else if (existing.decision === "FAILED") failed++;
      else needsHumanReview++;

      let restoredDiff: DiffSummary | null = null;
      try {
        const parsed = JSON.parse(existing.diff_summary_json) as Partial<DiffSummary>;
        if (typeof parsed.commitSha === "string") {
          restoredDiff = parsed as DiffSummary;
        }
      } catch {
        restoredDiff = null;
      }

      if (!restoredDiff) {
        restoredDiff = loadAuditStage<DiffSummary>(
          params.db,
          params.runId,
          task.taskId,
          task.commitSha,
          "DIFF_INSPECTED"
        );
      }

      records.push({
        auditId: existing.id,
        runId: params.runId,
        taskId: task.taskId,
        commitSha: task.commitSha,
        decision: existing.decision,
        diffSummary: restoredDiff ?? {
          commitSha: task.commitSha,
          baselineSha: task.baselineSha,
          changedFiles: JSON.parse(existing.changed_files_json),
          dirtyWorktree: false,
          secretLeaksDetected: false,
          conflictMarkersDetected: false,
          whitespaceErrorsDetected: false,
          outOfScopeFiles: [],
          suspiciousFiles: [],
          issues: [],
        },
        checks: JSON.parse(existing.checks_json),
        failureReasons: JSON.parse(existing.failure_reasons_json),
        explanation: existing.explanation,
        resumedFromCheckpoint: true,
        auditedAt: existing.audited_at,
      });
      continue;
    }

    const auditId = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const failureReasons: string[] = [];
    const checks: VerificationCheckResult[] = [];
    let diffSummary: DiffSummary = {
      commitSha: task.commitSha,
      baselineSha: task.baselineSha,
      changedFiles: [],
      dirtyWorktree: false,
      secretLeaksDetected: false,
      conflictMarkersDetected: false,
      whitespaceErrorsDetected: false,
      outOfScopeFiles: [],
      suspiciousFiles: [],
      issues: [],
    };

    // Extract worktreePath from Engineer's TIRION_DONE / BRANCH_CREATED checkpoint
    const cpRows = params.db
      .prepare(
        `SELECT state_json FROM checkpoints
         WHERE task_id = ? AND step_name IN ('SONAR_PASSED', 'TESTS_PASSED', 'TIRION_DONE', 'BRANCH_CREATED')
         ORDER BY id DESC`
      )
      .all(task.taskId) as Array<{ state_json: string }>;
    let worktreePath = "";
    for (const cpRow of cpRows) {
      try {
        const cpState = JSON.parse(cpRow.state_json) as { worktreePath?: string };
        if (typeof cpState.worktreePath === "string" && cpState.worktreePath.length > 0) {
          worktreePath = cpState.worktreePath;
          break;
        }
      } catch {
        // Ignore malformed state_json
      }
    }

    // Enforce HIGH-risk human approval
    const isHighRisk =
      task.riskLevel === "HIGH" || task.approvalStatus === "HUMAN_APPROVAL_REQUIRED";
    if (isHighRisk && !approvedHigh.has(task.taskId)) {
      const reason = "HIGH-risk task lacks explicit human approval";
      failureReasons.push(reason);
      let record = persistAuditResult(params.db, {
        auditId,
        runId: params.runId,
        taskId: task.taskId,
        commitSha: task.commitSha || "missing",
        decision: "NEEDS_HUMAN_REVIEW",
        nextTaskStatus: "BLOCKED",
        diffSummary,
        checks,
        failureReasons,
        explanation: reason,
        secrets,
      });
      needsHumanReview++;
      records.push(record);
      continue;
    }

    // Validate required evidence
    if (!task.commitSha || !worktreePath) {
      const reason = "Missing required evidence (worktreePath or commitSha)";
      failureReasons.push(reason);
      let record = persistAuditResult(params.db, {
        auditId,
        runId: params.runId,
        taskId: task.taskId,
        commitSha: task.commitSha || "missing",
        decision: "FAILED",
        nextTaskStatus: "FAILED",
        diffSummary,
        checks,
        failureReasons,
        explanation: reason,
        secrets,
      });
      failed++;
      records.push(record);
      continue;
    }

    // Stage 1: Git diff & security inspection (checkpointed)
    let diffError: string | null = null;
    const cachedDiff = loadAuditStage<DiffSummary>(
      params.db,
      params.runId,
      task.taskId,
      task.commitSha,
      "DIFF_INSPECTED"
    );

    if (cachedDiff) {
      diffSummary = cachedDiff;
    } else {
      try {
        const allowedFiles = params.enforceAllowedFiles
          ? resolveAllowedFiles(params.db, task.findingIds)
          : undefined;
        if (params.enforceAllowedFiles && (!allowedFiles || allowedFiles.length === 0)) {
          failureReasons.push("Cannot establish allowed files for task scope");
        }
        const effectiveAllowDestructiveRefactor =
          Boolean(params.allowDestructiveRefactor) &&
          task.riskLevel === "HIGH" &&
          approvedHigh.has(task.taskId);
        diffSummary = inspectWorktreeDiff({
          worktreePath,
          branchName: task.branchName,
          defaultBranch: task.defaultBranch,
          baselineSha: task.baselineSha,
          expectedCommitSha: task.commitSha,
          allowedFiles,
          allowDestructiveRefactor: effectiveAllowDestructiveRefactor,
          secretsToRedact: secrets,
        });
        if (params.enforceAllowedFiles && (!allowedFiles || allowedFiles.length === 0)) {
          const allChanged = diffSummary.changedFiles.map((f) => f.path);
          diffSummary = {
            ...diffSummary,
            outOfScopeFiles: allChanged.length > 0 ? allChanged : ["<unknown-scope>"],
            issues: [...diffSummary.issues, "Cannot establish allowed files for task scope"],
          };
        }
        saveAuditStage(
          params.db,
          params.runId,
          task.taskId,
          task.commitSha,
          "DIFF_INSPECTED",
          diffSummary
        );
      } catch (err) {
        diffError = redactString(err instanceof Error ? err.message : String(err), secrets);
        failureReasons.push(diffError);
      }
    }

    if (diffError !== null) {
      let record = persistAuditResult(params.db, {
        auditId,
        runId: params.runId,
        taskId: task.taskId,
        commitSha: task.commitSha,
        decision: "FAILED",
        nextTaskStatus: "FAILED",
        diffSummary,
        checks,
        failureReasons,
        explanation: diffError,
        secrets,
      });
      failed++;
      records.push(record);
      continue;
    }

    if (diffSummary.dirtyWorktree) {
      failureReasons.push("Worktree has uncommitted or untracked modifications");
    }
    if (diffSummary.secretLeaksDetected) {
      failureReasons.push("Secret exposure detected in diff");
    }
    if (diffSummary.conflictMarkersDetected) {
      failureReasons.push("Conflict markers detected in diff");
    }
    if (diffSummary.outOfScopeFiles.length > 0) {
      failureReasons.push(`Out-of-scope files modified: ${diffSummary.outOfScopeFiles.join(", ")}`);
    }
    if (diffSummary.suspiciousFiles.length > 0) {
      failureReasons.push(`Suspicious files modified: ${diffSummary.suspiciousFiles.join(", ")}`);
    }
    if (diffSummary.whitespaceErrorsDetected) {
      failureReasons.push("Git diff --check reported whitespace/conflict errors");
    }
    const destructiveChanges = diffSummary.destructiveChanges ?? [];
    for (const d of destructiveChanges) {
      failureReasons.push(d);
    }

    // Stage 2–4: Build, Typecheck, Tests (each checkpointed individually)
    const cmds = resolveCommands(worktreePath, params.commands);
    const stageList: Array<{ stage: AuditStage; name: string; cmd: CommandSpec | null }> = [
      { stage: "BUILD_CHECKED", name: "build", cmd: cmds.build },
      { stage: "TYPECHECK_CHECKED", name: "typecheck", cmd: cmds.typecheck },
      { stage: "TESTS_CHECKED", name: "tests", cmd: cmds.test },
    ];

    let dependencyProvisionFailed = false;
    const hasCommandsToRun = stageList.some((s) => s.cmd !== null);
    if (hasCommandsToRun && fs.existsSync(path.join(worktreePath, "package.json"))) {
      try {
        const prov = await provisionWorktreeDependencies({
          worktreePath,
          cacheBaseDir:
            params.depsCacheDir ?? path.join(os.tmpdir(), "reponightmare-deps-cache"),
          installExecutor: params.dependencyInstaller,
          timeoutSeconds: timeoutSec,
          secretsToRedact: secrets,
          allowLifecycleScripts: params.allowLifecycleScripts,
        });
        if (prov.status === "MISSING_LOCKFILE") {
          dependencyProvisionFailed = true;
          failureReasons.push(
            "Missing package-lock.json or npm-shrinkwrap.json in isolated worktree; cannot provision dependencies safely"
          );
        }
      } catch (err) {
        dependencyProvisionFailed = true;
        failureReasons.push(
          redactString(err instanceof Error ? err.message : String(err), secrets)
        );
      }
    }

    for (const item of stageList) {
      if (!item.cmd || dependencyProvisionFailed) continue;
      const cached = loadAuditStage<VerificationCheckResult>(
        params.db,
        params.runId,
        task.taskId,
        task.commitSha,
        item.stage
      );
      if (cached) {
        checks.push(cached);
        if (!cached.passed) {
          failureReasons.push(
            cached.timedOut
              ? `${item.name} timed out`
              : `${item.name} failed with exitCode=${cached.exitCode}`
          );
        }
        continue;
      }

      const res = await runSafeCommand({
        name: item.name,
        cwd: worktreePath,
        command: item.cmd,
        timeoutSeconds: timeoutSec,
        secretsToRedact: secrets,
      });
      checks.push(res);
      saveAuditStage(params.db, params.runId, task.taskId, task.commitSha, item.stage, res);

      if (!res.passed) {
        failureReasons.push(
          res.timedOut
            ? `${item.name} timed out`
            : `${item.name} failed with exitCode=${res.exitCode}`
        );
      }
    }

    // Deterministic Audit Decision
    const anyCheckFailed = checks.some((c) => !c.passed);
    let decision: AuditDecision;
    let nextTaskStatus: "VERIFYING" | "FAILED" | "BLOCKED";

    const hasDeletedCritical = destructiveChanges.some(
      (d) =>
        d.startsWith("Deleted critical configuration file") ||
        d.startsWith("Deleted test file") ||
        d.startsWith("Renamed critical configuration file") ||
        d.startsWith("Renamed test file")
    );
    if (
      diffSummary.secretLeaksDetected ||
      diffSummary.conflictMarkersDetected ||
      hasDeletedCritical ||
      dependencyProvisionFailed ||
      anyCheckFailed
    ) {
      decision = "FAILED";
      nextTaskStatus = "FAILED";
    } else if (
      diffSummary.dirtyWorktree ||
      diffSummary.outOfScopeFiles.length > 0 ||
      diffSummary.suspiciousFiles.length > 0 ||
      diffSummary.whitespaceErrorsDetected ||
      destructiveChanges.length > 0
    ) {
      decision = "NEEDS_HUMAN_REVIEW";
      nextTaskStatus = "BLOCKED";
    } else {
      decision = "PASSED";
      nextTaskStatus = "VERIFYING";
    }

    // Stage 5: Optional SonarQube Cloud analysis (only when local audit PASSED)
    let sonarResult: SonarAnalysisResult | undefined;
    if (decision === "PASSED" && params.sonar) {
      try {
        sonarResult = await runSonarCheckForTask({
          db: params.db,
          runId: params.runId,
          taskId: task.taskId,
          branchName: task.branchName,
          commitSha: task.commitSha,
          worktreePath,
          timeoutSec,
          secrets,
          sonar: params.sonar,
        });

        if (!sonarResult.passed) {
          decision = "FAILED";
          nextTaskStatus = "FAILED";
          failureReasons.push(`SonarQube quality gate status: ${sonarResult.gateStatus}`);
        }
      } catch (err) {
        const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
        decision = "FAILED";
        nextTaskStatus = "FAILED";
        failureReasons.push(msg);
      }
    }

    if (decision === "FAILED") failed++;
    else if (decision === "NEEDS_HUMAN_REVIEW") needsHumanReview++;
    else passed++;

    // Optional Omega LLM explanation (never overrides deterministic decision)
    let explanation =
      decision === "PASSED"
        ? `Audit PASSED for ${task.taskId} (${diffSummary.changedFiles.length} changed file(s), ${checks.length} check(s) passed).`
        : `Audit ${decision} for ${task.taskId}: ${failureReasons.join("; ")}`;

    if (params.provider) {
      try {
        const auditorAgent = createAuditorAgent(params.provider.id);
        const out = await runAgent(
          auditorAgent,
          `Summarize audit result in 1 sentence. Decision: ${decision}. Changed files: ${diffSummary.changedFiles.length}. Failures: ${failureReasons.join("; ") || "none"}.`,
          {
            providers: [params.provider],
            maxTurns: 2,
            run: {
              signal: AbortSignal.timeout(params.llmTimeoutMs ?? 30_000),
            },
          }
        );
        const raw =
          typeof out.content === "string" ? out.content.trim() : JSON.stringify(out.content);
        if (raw.length > 0) {
          explanation = redactString(raw.slice(0, 400), secrets);
        }
      } catch {
        // Keep deterministic explanation on LLM error/timeout
      }
    }

    let record = persistAuditResult(params.db, {
      auditId,
      runId: params.runId,
      taskId: task.taskId,
      commitSha: task.commitSha,
      decision,
      nextTaskStatus,
      diffSummary,
      checks,
      failureReasons,
      explanation,
      secrets,
    });

    if (decision === "PASSED") {
      saveCheckpoint(params.db, {
        runId: params.runId,
        taskId: task.taskId,
        stepName: sonarResult ? "SONAR_PASSED" : "TESTS_PASSED",
        nextStatus: "VERIFYING",
        lastCommitSha: task.commitSha,
        state: {
          auditId: record.auditId,
          worktreePath,
          commitSha: task.commitSha,
          checksPassed: checks.length,
          sonarGateStatus: sonarResult?.gateStatus,
        },
        secretsToRedact: secrets,
      });
    }

    if (sonarResult) {
      record = { ...record, sonarResult };
    }

    params.logger?.log("AUDITOR", decision === "FAILED" ? "ERROR" : "INFO", explanation, {
      taskId: task.taskId,
      meta: { auditId: record.auditId, decision, commitSha: task.commitSha },
    });

    records.push(record);
  }

  return {
    runId: params.runId,
    records,
    passed,
    failed,
    needsHumanReview,
    resumed,
  };
}

function persistAuditResult(
  db: DatabaseSync,
  params: {
    auditId: string;
    runId: string;
    taskId: string;
    commitSha: string;
    decision: AuditDecision;
    nextTaskStatus: "VERIFYING" | "FAILED" | "BLOCKED";
    diffSummary: DiffSummary;
    checks: readonly VerificationCheckResult[];
    failureReasons: readonly string[];
    explanation: string;
    secrets: readonly string[];
  }
): AuditRecord {
  const auditedAt = new Date().toISOString();
  const safeExplanation = redactString(params.explanation, params.secrets);
  const safeReasons = params.failureReasons.map((r) => redactString(r, params.secrets));

  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO audit_reports (
         id, run_id, task_id, commit_sha, decision, changed_files_json, diff_summary_json,
         checks_json, failure_reasons_json, explanation, audited_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, task_id, commit_sha) DO NOTHING`
    ).run(
      params.auditId,
      params.runId,
      params.taskId,
      params.commitSha,
      params.decision,
      JSON.stringify(params.diffSummary.changedFiles),
      JSON.stringify(params.diffSummary),
      JSON.stringify(params.checks),
      JSON.stringify(safeReasons),
      safeExplanation,
      auditedAt
    );

    db.prepare(
      `UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND run_id = ?`
    ).run(params.nextTaskStatus, auditedAt, params.taskId, params.runId);
  });

  return {
    auditId: params.auditId,
    runId: params.runId,
    taskId: params.taskId,
    commitSha: params.commitSha,
    decision: params.decision,
    diffSummary: params.diffSummary,
    checks: params.checks,
    failureReasons: safeReasons,
    explanation: safeExplanation,
    resumedFromCheckpoint: false,
    auditedAt,
  };
}
