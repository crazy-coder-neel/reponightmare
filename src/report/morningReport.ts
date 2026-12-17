import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactString } from "../security/redact.js";

export type SonarReportStatus = "PASSED" | "FAILED" | "NOT_RUN" | "UNKNOWN";

export interface MorningReportPatrolSummary {
  readonly runId: string;
  readonly repository: string;
  readonly defaultBranch: string;
  readonly baselineSha: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly deadlineAt: string | null;
  readonly actualDurationMs: number | null;
  readonly finalStatus: string;
  readonly scanCycles: number;
  readonly workCycles: number;
  readonly idleCycles: number;
  readonly failedCycles: number;
  readonly activeExecutionMs: number;
  readonly genuineIdleMs: number;
}

export interface MorningReportFindingsSummary {
  readonly totalFindings: number;
  readonly bySeverity: Readonly<Record<string, number>>;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly tasksByStatus: Readonly<Record<string, number>>;
  readonly tasksCompleted: number;
  readonly tasksFailed: number;
  readonly tasksSkipped: number;
  readonly tasksBlocked: number;
  readonly tasksRequiringHumanApproval: readonly {
    readonly taskId: string;
    readonly riskLevel: string;
    readonly approvalStatus: string;
    readonly rationale: string;
  }[];
}

export interface MorningReportPullRequestEntry {
  readonly prNumber: number;
  readonly title: string;
  readonly url: string;
  readonly branch: string;
  readonly taskId: string;
  readonly headSha: string;
  readonly status: "DRAFT" | "READY_FOR_REVIEW" | "UNKNOWN";
  readonly createdAt: string;
}

export interface MorningReportSonarEntry {
  readonly taskId: string;
  readonly commitSha: string;
  readonly projectKey: string | null;
  readonly prNumber: number | null;
  readonly analysisId: string | null;
  readonly rawGateStatus: string | null;
  readonly status: SonarReportStatus;
  readonly checkedAt: string | null;
}

export interface MorningReportReliabilitySummary {
  readonly orchestrationRecoveryCount: number;
  readonly patrolRecoveryCount: number;
  readonly lastRecoveredAt: string | null;
  readonly totalTaskRetries: number;
  readonly stageRetries: number;
  readonly failedStages: readonly {
    readonly stageName: string;
    readonly attempts: number;
    readonly errorMessage: string | null;
  }[];
  readonly ownershipLossEvents: readonly string[];
  readonly errors: readonly {
    readonly timestamp: string;
    readonly source: string;
    readonly message: string;
  }[];
}

export interface MorningReportHumanAttention {
  readonly highRiskAwaitingApproval: readonly string[];
  readonly failedAudits: readonly {
    readonly taskId: string;
    readonly decision: string;
    readonly reasons: readonly string[];
  }[];
  readonly failedOrMissingSonar: readonly {
    readonly taskId: string;
    readonly status: SonarReportStatus;
  }[];
  readonly manualInterventionTasks: readonly {
    readonly taskId: string;
    readonly status: string;
  }[];
}

export interface MorningReport {
  readonly generatedAt: string;
  readonly runId: string;
  readonly patrol: MorningReportPatrolSummary;
  readonly findings: MorningReportFindingsSummary;
  readonly github: {
    readonly totalPullRequests: number;
    readonly draftPullRequests: number;
    readonly readyPullRequests: number;
    readonly pullRequests: readonly MorningReportPullRequestEntry[];
  };
  readonly sonar: {
    readonly passed: number;
    readonly failed: number;
    readonly notRun: number;
    readonly unknown: number;
    readonly analyses: readonly MorningReportSonarEntry[];
  };
  readonly reliability: MorningReportReliabilitySummary;
  readonly humanAttention: MorningReportHumanAttention;
}

export interface GenerateMorningReportParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly outputDir?: string;
  readonly dataDir?: string;
  readonly secretsToRedact?: readonly string[];
}

export interface GeneratedMorningReportFiles {
  readonly report: MorningReport;
  readonly markdown: string;
  readonly markdownPath: string;
  readonly jsonPath: string;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

function tableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return "UNAVAILABLE";
  }
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${m}m ${s}s (${ms} ms)`;
}

function mapSonarGateStatus(raw: string | null | undefined): SonarReportStatus {
  if (!raw) return "NOT_RUN";
  if (raw === "OK") return "PASSED";
  if (raw === "ERROR") return "FAILED";
  return "UNKNOWN";
}

function atomicWriteFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp-${process.pid}-${suffix}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function resolveSafeReportRunDir(dataDir: string, runId: string): string {
  const trimmed = runId.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Invalid runId for report output directory: '${runId}'`);
  }
  const runsRoot = path.resolve(dataDir, "runs");
  const resolved = path.resolve(runsRoot, trimmed);
  if (!resolved.startsWith(`${runsRoot}${path.sep}`)) {
    throw new Error(`Resolved report directory escapes runs root: '${runId}'`);
  }
  return resolved;
}

export function buildMorningReport(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly secretsToRedact?: readonly string[];
}): MorningReport {
  const { db, runId } = params;
  const secrets = params.secretsToRedact ?? [];
  const generatedAt = new Date().toISOString();

  const runRow = tableExists(db, "runs")
    ? (db
        .prepare(
          `SELECT id, repo_owner, repo_name, default_branch, baseline_sha, status, started_at, deadline_at, ended_at
           FROM runs WHERE id = ?`
        )
        .get(runId) as
        | {
            id: string;
            repo_owner: string;
            repo_name: string;
            default_branch: string;
            baseline_sha: string;
            status: string;
            started_at: string;
            deadline_at: string;
            ended_at: string | null;
          }
        | undefined)
    : undefined;

  const hasPatrolCols = tableHasColumn(db, "patrol_sessions", "recovery_count");
  const patrolRow = tableExists(db, "patrol_sessions")
    ? (db
        .prepare(
          hasPatrolCols
            ? `SELECT status, started_at, deadline_at, ended_at, cycles_completed, work_cycles, idle_cycles, failed_cycles, error_message, recovery_count, last_recovered_at
               FROM patrol_sessions WHERE run_id = ?`
            : `SELECT status, started_at, deadline_at, ended_at, cycles_completed, work_cycles, idle_cycles, failed_cycles, error_message, 0 AS recovery_count, NULL AS last_recovered_at
               FROM patrol_sessions WHERE run_id = ?`
        )
        .get(runId) as
        | {
            status: string;
            started_at: string;
            deadline_at: string;
            ended_at: string | null;
            cycles_completed: number;
            work_cycles: number;
            idle_cycles: number;
            failed_cycles: number;
            error_message: string | null;
            recovery_count: number;
            last_recovered_at: string | null;
          }
        | undefined)
    : undefined;

  const hasOrchRecoveryCols = tableHasColumn(db, "orchestration_runs", "recovery_count");
  const orchRow = tableExists(db, "orchestration_runs")
    ? (db
        .prepare(
          hasOrchRecoveryCols
            ? `SELECT status, started_at, ended_at, error_message, recovery_count, last_recovered_at
               FROM orchestration_runs WHERE run_id = ?`
            : `SELECT status, started_at, ended_at, error_message, 0 AS recovery_count, NULL AS last_recovered_at
               FROM orchestration_runs WHERE run_id = ?`
        )
        .get(runId) as
        | {
            status: string;
            started_at: string;
            ended_at: string | null;
            error_message: string | null;
            recovery_count: number;
            last_recovered_at: string | null;
          }
        | undefined)
    : undefined;

  const patrolCycles = tableExists(db, "patrol_cycles")
    ? (db
        .prepare(
          `SELECT cycle_number, outcome, idle_ms, error_message, started_at, ended_at
           FROM patrol_cycles WHERE run_id = ? ORDER BY cycle_number ASC`
        )
        .all(runId) as Array<{
        cycle_number: number;
        outcome: string;
        idle_ms: number;
        error_message: string | null;
        started_at: string;
        ended_at: string;
      }>)
    : [];

  const stages = tableExists(db, "orchestration_stages")
    ? (db
        .prepare(
          `SELECT stage_name, status, attempts, error_message, started_at, ended_at
           FROM orchestration_stages WHERE run_id = ? ORDER BY id ASC`
        )
        .all(runId) as Array<{
        stage_name: string;
        status: string;
        attempts: number;
        error_message: string | null;
        started_at: string | null;
        ended_at: string | null;
      }>)
    : [];

  let activeExecutionMs = 0;
  let genuineIdleMs = 0;
  if (patrolCycles.length > 0) {
    for (const c of patrolCycles) {
      const s = parseIsoMs(c.started_at);
      const e = parseIsoMs(c.ended_at);
      if (s !== null && e !== null && e >= s) {
        activeExecutionMs += e - s;
      }
      if (Number.isFinite(c.idle_ms) && c.idle_ms > 0) {
        genuineIdleMs += c.idle_ms;
      }
    }
  } else {
    for (const st of stages) {
      const s = parseIsoMs(st.started_at);
      const e = parseIsoMs(st.ended_at);
      if (s !== null && e !== null && e >= s) {
        activeExecutionMs += e - s;
      }
    }
  }

  const startedAt = patrolRow?.started_at ?? orchRow?.started_at ?? runRow?.started_at ?? null;
  const endedAt = patrolRow?.ended_at ?? orchRow?.ended_at ?? runRow?.ended_at ?? null;
  const deadlineAt = patrolRow?.deadline_at ?? runRow?.deadline_at ?? null;
  const startMs = parseIsoMs(startedAt);
  const endMs = parseIsoMs(endedAt);
  const actualDurationMs =
    startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;

  const patrolSummary: MorningReportPatrolSummary = {
    runId,
    repository: runRow ? `${runRow.repo_owner}/${runRow.repo_name}` : "UNAVAILABLE",
    defaultBranch: runRow?.default_branch ?? "UNAVAILABLE",
    baselineSha: runRow?.baseline_sha ?? "UNAVAILABLE",
    startedAt,
    endedAt,
    deadlineAt,
    actualDurationMs,
    finalStatus: patrolRow?.status ?? orchRow?.status ?? runRow?.status ?? "UNAVAILABLE",
    scanCycles: patrolRow?.cycles_completed ?? patrolCycles.length,
    workCycles: patrolRow?.work_cycles ?? 0,
    idleCycles: patrolRow?.idle_cycles ?? 0,
    failedCycles: patrolRow?.failed_cycles ?? 0,
    activeExecutionMs,
    genuineIdleMs,
  };

  // Findings & tasks
  const issueRows = tableExists(db, "issues")
    ? (db
        .prepare(`SELECT id, severity, details_json FROM issues WHERE run_id = ?`)
        .all(runId) as Array<{ id: string; severity: string; details_json: string }>)
    : [];
  const bySeverity: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const iss of issueRows) {
    bySeverity[iss.severity] = (bySeverity[iss.severity] ?? 0) + 1;
    let category = "UNKNOWN";
    try {
      const parsed = JSON.parse(iss.details_json) as { category?: unknown };
      if (typeof parsed.category === "string" && parsed.category.length > 0) {
        category = parsed.category;
      }
    } catch {
      category = "UNKNOWN";
    }
    byCategory[category] = (byCategory[category] ?? 0) + 1;
  }

  const taskRows = tableExists(db, "tasks")
    ? (db
        .prepare(`SELECT id, status, retry_count, last_commit_sha FROM tasks WHERE run_id = ?`)
        .all(runId) as Array<{
        id: string;
        status: string;
        retry_count: number;
        last_commit_sha: string | null;
      }>)
    : [];
  const tasksByStatus: Record<string, number> = {};
  let totalTaskRetries = 0;
  for (const t of taskRows) {
    tasksByStatus[t.status] = (tasksByStatus[t.status] ?? 0) + 1;
    totalTaskRetries += t.retry_count ?? 0;
  }

  const planRows = tableExists(db, "task_plans")
    ? (db
        .prepare(
          `SELECT task_id, risk_level, approval_status, rationale
           FROM task_plans WHERE run_id = ? ORDER BY execution_order ASC`
        )
        .all(runId) as Array<{
        task_id: string;
        risk_level: string;
        approval_status: string;
        rationale: string;
      }>)
    : [];

  const tasksRequiringHumanApproval = planRows
    .filter((p) => p.approval_status === "HUMAN_APPROVAL_REQUIRED" || p.risk_level === "HIGH")
    .map((p) => ({
      taskId: p.task_id,
      riskLevel: p.risk_level,
      approvalStatus: p.approval_status,
      rationale: redactString(p.rationale, secrets),
    }));

  // GitHub PRs
  const hasPrDraftCol = tableHasColumn(db, "pull_requests", "is_draft");
  const prRows =
    tableExists(db, "pull_requests") && tableExists(db, "tasks")
      ? (db
          .prepare(
            hasPrDraftCol
              ? `SELECT pr.pr_number, pr.pr_url, pr.branch_name, pr.task_id, pr.head_sha, pr.is_draft, pr.created_at
                 FROM pull_requests pr
                 INNER JOIN tasks t ON t.id = pr.task_id
                 WHERE t.run_id = ?
                 ORDER BY pr.pr_number ASC`
              : `SELECT pr.pr_number, pr.pr_url, pr.branch_name, pr.task_id, pr.head_sha, NULL AS is_draft, pr.created_at
                 FROM pull_requests pr
                 INNER JOIN tasks t ON t.id = pr.task_id
                 WHERE t.run_id = ?
                 ORDER BY pr.pr_number ASC`
          )
          .all(runId) as Array<{
          pr_number: number;
          pr_url: string;
          branch_name: string;
          task_id: string;
          head_sha: string;
          is_draft: number | null;
          created_at: string;
        }>)
      : [];

  const pullRequests: MorningReportPullRequestEntry[] = prRows.map((pr) => ({
    prNumber: pr.pr_number,
    title: redactString(`[RepoNightmare] Fix ${pr.task_id} (run ${runId})`, secrets),
    url: redactString(pr.pr_url, secrets),
    branch: pr.branch_name,
    taskId: pr.task_id,
    headSha: pr.head_sha,
    status:
      pr.is_draft === 1
        ? "DRAFT"
        : pr.is_draft === 0
          ? "READY_FOR_REVIEW"
          : "UNKNOWN",
    createdAt: pr.created_at,
  }));

  // SonarQube
  const hasSonarPrNum = tableHasColumn(db, "sonar_analyses", "pr_number");
  const sonarRows = tableExists(db, "sonar_analyses")
    ? (db
        .prepare(
          hasSonarPrNum
            ? `SELECT task_id, commit_sha, project_key, pr_number, analysis_id, gate_status, checked_at
               FROM sonar_analyses WHERE run_id = ? ORDER BY checked_at DESC`
            : `SELECT task_id, commit_sha, project_key, NULL AS pr_number, analysis_id, gate_status, checked_at
               FROM sonar_analyses WHERE run_id = ? ORDER BY checked_at DESC`
        )
        .all(runId) as Array<{
        task_id: string;
        commit_sha: string;
        project_key: string;
        pr_number: number | null;
        analysis_id: string;
        gate_status: string;
        checked_at: string;
      }>)
    : [];

  const sonarByTaskAndSha = new Map<string, (typeof sonarRows)[number]>();
  for (const s of sonarRows) {
    const key = `${s.task_id}\0${s.commit_sha}`;
    if (!sonarByTaskAndSha.has(key)) {
      sonarByTaskAndSha.set(key, s);
    }
  }

  const sonarEntries: MorningReportSonarEntry[] = [];
  for (const t of taskRows) {
    const s = t.last_commit_sha
      ? sonarByTaskAndSha.get(`${t.id}\0${t.last_commit_sha}`)
      : undefined;
    if (s) {
      sonarEntries.push({
        taskId: t.id,
        commitSha: s.commit_sha,
        projectKey: s.project_key,
        prNumber: s.pr_number,
        analysisId: s.analysis_id,
        rawGateStatus: s.gate_status,
        status: mapSonarGateStatus(s.gate_status),
        checkedAt: s.checked_at,
      });
    } else if (t.status === "VERIFYING" || t.status === "PR_OPENED") {
      sonarEntries.push({
        taskId: t.id,
        commitSha: t.last_commit_sha ?? "UNAVAILABLE",
        projectKey: null,
        prNumber: null,
        analysisId: null,
        rawGateStatus: null,
        status: "NOT_RUN",
        checkedAt: null,
      });
    }
  }

  // Audits & human attention
  const auditRows = tableExists(db, "audit_reports")
    ? (db
        .prepare(
          `SELECT task_id, decision, failure_reasons_json
           FROM audit_reports WHERE run_id = ? ORDER BY audited_at DESC`
        )
        .all(runId) as Array<{
        task_id: string;
        decision: string;
        failure_reasons_json: string;
      }>)
    : [];

  const failedAudits: Array<{ taskId: string; decision: string; reasons: string[] }> = [];
  const seenAuditTasks = new Set<string>();
  for (const a of auditRows) {
    if (seenAuditTasks.has(a.task_id)) continue;
    seenAuditTasks.add(a.task_id);
    if (a.decision !== "PASSED") {
      let reasons: string[] = [];
      try {
        const parsed = JSON.parse(a.failure_reasons_json) as unknown;
        if (Array.isArray(parsed)) {
          reasons = parsed.map((r) => redactString(String(r), secrets));
        }
      } catch {
        reasons = [];
      }
      failedAudits.push({ taskId: a.task_id, decision: a.decision, reasons });
    }
  }

  // Reliability & redacted errors
  const logRows = tableExists(db, "execution_logs")
    ? (db
        .prepare(
          `SELECT agent, level, message, timestamp
           FROM execution_logs WHERE run_id = ? ORDER BY id ASC`
        )
        .all(runId) as Array<{
        agent: string;
        level: string;
        message: string;
        timestamp: string;
      }>)
    : [];

  const ownershipLossEvents: string[] = [];
  const errors: Array<{ timestamp: string; source: string; message: string }> = [];

  for (const l of logRows) {
    const safeMsg = redactString(l.message, secrets);
    const lower = safeMsg.toLowerCase();
    if (
      lower.includes("ownership lost") ||
      lower.includes("lease ownership") ||
      lower.includes("fenced") ||
      lower.includes("lease renewal failed")
    ) {
      ownershipLossEvents.push(`[${l.timestamp}] ${l.agent}: ${safeMsg}`);
    }
    if (l.level === "ERROR") {
      errors.push({ timestamp: l.timestamp, source: l.agent, message: safeMsg });
    }
  }

  for (const st of stages) {
    if (st.status === "FAILED" && st.error_message) {
      errors.push({
        timestamp: st.ended_at ?? generatedAt,
        source: `STAGE:${st.stage_name}`,
        message: redactString(st.error_message, secrets),
      });
    }
  }
  for (const c of patrolCycles) {
    if (c.error_message) {
      errors.push({
        timestamp: c.ended_at,
        source: `PATROL_CYCLE:${c.cycle_number}`,
        message: redactString(c.error_message, secrets),
      });
    }
  }
  if (patrolRow?.error_message) {
    const safePatrolErr = redactString(patrolRow.error_message, secrets);
    if (safePatrolErr.toLowerCase().includes("ownership")) {
      ownershipLossEvents.push(`[${endedAt ?? generatedAt}] PATROL: ${safePatrolErr}`);
    }
    errors.push({
      timestamp: endedAt ?? generatedAt,
      source: "PATROL_SESSION",
      message: safePatrolErr,
    });
  }

  const stageRetries = stages.reduce((sum, st) => sum + Math.max(0, st.attempts - 1), 0);
  const failedStages = stages
    .filter((st) => st.status === "FAILED")
    .map((st) => ({
      stageName: st.stage_name,
      attempts: st.attempts,
      errorMessage: st.error_message ? redactString(st.error_message, secrets) : null,
    }));

  const failedOrMissingSonar = sonarEntries
    .filter((s) => s.status !== "PASSED")
    .map((s) => ({ taskId: s.taskId, status: s.status }));

  const manualInterventionTasks = taskRows
    .filter((t) => t.status === "BLOCKED" || t.status === "FAILED")
    .map((t) => ({ taskId: t.id, status: t.status }));

  const lastRecoveredAt = patrolRow?.last_recovered_at ?? orchRow?.last_recovered_at ?? null;

  return {
    generatedAt,
    runId,
    patrol: patrolSummary,
    findings: {
      totalFindings: issueRows.length,
      bySeverity,
      byCategory,
      tasksByStatus,
      tasksCompleted: tasksByStatus.PR_OPENED ?? 0,
      tasksFailed: tasksByStatus.FAILED ?? 0,
      tasksSkipped: (tasksByStatus.PENDING ?? 0) + (tasksByStatus.IN_PROGRESS ?? 0),
      tasksBlocked: tasksByStatus.BLOCKED ?? 0,
      tasksRequiringHumanApproval,
    },
    github: {
      totalPullRequests: pullRequests.length,
      draftPullRequests: pullRequests.filter((p) => p.status === "DRAFT").length,
      readyPullRequests: pullRequests.filter((p) => p.status === "READY_FOR_REVIEW").length,
      pullRequests,
    },
    sonar: {
      passed: sonarEntries.filter((s) => s.status === "PASSED").length,
      failed: sonarEntries.filter((s) => s.status === "FAILED").length,
      notRun: sonarEntries.filter((s) => s.status === "NOT_RUN").length,
      unknown: sonarEntries.filter((s) => s.status === "UNKNOWN").length,
      analyses: sonarEntries,
    },
    reliability: {
      orchestrationRecoveryCount: orchRow?.recovery_count ?? 0,
      patrolRecoveryCount: patrolRow?.recovery_count ?? 0,
      lastRecoveredAt,
      totalTaskRetries,
      stageRetries,
      failedStages,
      ownershipLossEvents,
      errors,
    },
    humanAttention: {
      highRiskAwaitingApproval: tasksRequiringHumanApproval.map((t) => t.taskId),
      failedAudits,
      failedOrMissingSonar,
      manualInterventionTasks,
    },
  };
}

export function renderMorningReportMarkdown(report: MorningReport): string {
  const p = report.patrol;
  const f = report.findings;
  const lines: string[] = [
    `# RepoNightmare Morning Report — ${report.runId}`,
    ``,
    `- **Generated At:** ${report.generatedAt}`,
    ``,
    `## 1. Patrol Summary`,
    `- **Run ID:** \`${p.runId}\``,
    `- **Repository:** \`${p.repository}\` (branch: \`${p.defaultBranch}\`, baseline: \`${p.baselineSha}\`)`,
    `- **Final Status:** \`${p.finalStatus}\``,
    `- **Start Time:** ${p.startedAt ?? "UNAVAILABLE"}`,
    `- **End Time:** ${p.endedAt ?? "UNAVAILABLE"}`,
    `- **Configured Deadline:** ${p.deadlineAt ?? "UNAVAILABLE"}`,
    `- **Actual Duration:** ${formatDuration(p.actualDurationMs)}`,
    `- **Scan Cycles:** ${p.scanCycles} (work=${p.workCycles}, idle=${p.idleCycles}, failed=${p.failedCycles})`,
    `- **Active Execution Time:** ${formatDuration(p.activeExecutionMs)}`,
    `- **Genuine Idle Time:** ${formatDuration(p.genuineIdleMs)}`,
    ``,
    `## 2. Findings & Tasks`,
    `- **New Findings Discovered:** ${f.totalFindings}`,
    `- **By Severity:** ${Object.entries(f.bySeverity).map(([k, v]) => `${k}=${v}`).join(", ") || "NONE"}`,
    `- **By Category:** ${Object.entries(f.byCategory).map(([k, v]) => `${k}=${v}`).join(", ") || "NONE"}`,
    `- **Tasks:** completed=${f.tasksCompleted}, failed=${f.tasksFailed}, skipped=${f.tasksSkipped}, blocked=${f.tasksBlocked}, verifying=${f.tasksByStatus.VERIFYING ?? 0}`,
    `- **Tasks Requiring Human Approval:** ${f.tasksRequiringHumanApproval.length}`,
    ``,
    `## 3. GitHub Pull Requests`,
    `- **Total PRs:** ${report.github.totalPullRequests} (draft=${report.github.draftPullRequests}, ready=${report.github.readyPullRequests})`,
  ];

  if (report.github.pullRequests.length === 0) {
    lines.push(`- No Pull Requests recorded.`);
  } else {
    for (const pr of report.github.pullRequests) {
      lines.push(
        `- **PR #${pr.prNumber}** [${pr.status}] — ${pr.title} | task=\`${pr.taskId}\` | branch=\`${pr.branch}\` | ${pr.url}`
      );
    }
  }

  lines.push(
    ``,
    `## 4. SonarQube Quality Gates`,
    `- **Summary:** PASSED=${report.sonar.passed}, FAILED=${report.sonar.failed}, NOT_RUN=${report.sonar.notRun}, UNKNOWN=${report.sonar.unknown}`
  );
  if (report.sonar.analyses.length === 0) {
    lines.push(`- No SonarQube analyses recorded.`);
  } else {
    for (const s of report.sonar.analyses) {
      lines.push(
        `- task=\`${s.taskId}\` | status=\`${s.status}\` (raw=${s.rawGateStatus ?? "NONE"}) | analysisId=\`${s.analysisId ?? "UNAVAILABLE"}\` | pr=${s.prNumber ?? "N/A"}`
      );
    }
  }

  lines.push(
    ``,
    `## 5. Reliability & Recovery`,
    `- **Crash Recoveries:** orchestration=${report.reliability.orchestrationRecoveryCount}, patrol=${report.reliability.patrolRecoveryCount}, lastRecoveredAt=${report.reliability.lastRecoveredAt ?? "NONE"}`,
    `- **Retries:** taskRetries=${report.reliability.totalTaskRetries}, stageRetries=${report.reliability.stageRetries}`,
    `- **Failed Stages:** ${report.reliability.failedStages.length}`,
    `- **Ownership-Loss Events:** ${report.reliability.ownershipLossEvents.length}`,
    `- **Recorded Errors:** ${report.reliability.errors.length}`
  );

  for (const err of report.reliability.errors) {
    lines.push(`  - [${err.timestamp}] \`${err.source}\`: ${err.message}`);
  }

  lines.push(
    ``,
    `## 6. Human Attention Required`,
    `- **High-Risk Tasks Awaiting Approval:** ${report.humanAttention.highRiskAwaitingApproval.join(", ") || "NONE"}`,
    `- **Failed Audits:** ${report.humanAttention.failedAudits.map((a) => `${a.taskId} (${a.decision})`).join(", ") || "NONE"}`,
    `- **Failed or Missing Sonar Gates:** ${report.humanAttention.failedOrMissingSonar.map((s) => `${s.taskId} (${s.status})`).join(", ") || "NONE"}`,
    `- **Manual Intervention Tasks:** ${report.humanAttention.manualInterventionTasks.map((t) => `${t.taskId} (${t.status})`).join(", ") || "NONE"}`,
    ``
  );

  return lines.join("\n");
}

export function generateMorningReport(
  params: GenerateMorningReportParams
): GeneratedMorningReportFiles {
  const report = buildMorningReport({
    db: params.db,
    runId: params.runId,
    secretsToRedact: params.secretsToRedact,
  });
  const markdown = renderMorningReportMarkdown(report);
  const json = `${JSON.stringify(report, null, 2)}\n`;

  const baseDir =
    params.outputDir ??
    resolveSafeReportRunDir(params.dataDir ?? ".reponightmare", params.runId);
  const markdownPath = path.join(baseDir, "morning-report.md");
  const jsonPath = path.join(baseDir, "morning-report.json");

  atomicWriteFile(markdownPath, markdown);
  atomicWriteFile(jsonPath, json);

  return {
    report,
    markdown,
    markdownPath,
    jsonPath,
  };
}
