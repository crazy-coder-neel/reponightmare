import type { DatabaseSync } from "node:sqlite";
import { agent, runAgent } from "@future-agi/omega-core";
import type { ModelProvider, OmegaAgent } from "@future-agi/omega-core";
import { withTransaction } from "../db/connection.js";
import type { StructuredLogger } from "../logging/logger.js";
import { OLLAMA_DEFAULT_PROVIDER_ID } from "../omega/provider.js";
import { ensurePlannerSchema } from "../planner/schema.js";
import {
  calculatePriorityScore,
  classifyRisk,
  determineApprovalStatus,
  groupFindings,
  requiredVerificationFor,
  type FindingGroup,
} from "../planner/scoring.js";
import type {
  ApprovalStatus,
  ExecutionPlan,
  PlannedTask,
  RiskLevel,
  StoredFindingRow,
} from "../planner/types.js";
import type { FindingCategory, FindingSeverity } from "../scout/types.js";
import { redactString } from "../security/redact.js";

export const PLANNER_AGENT_ID = "reponightmare-planner";
export const PLANNER_AGENT_NAME = "RepoNightmare Planner";

export const PLANNER_INSTRUCTIONS = [
  "You are RepoNightmare Planner, a strictly read-only planning assistant.",
  "You have no write, shell, GitHub, or filesystem tools.",
  "Given grouped repository findings, return a JSON object mapping each planKey to a concise 1-sentence rationale.",
  "Return ONLY valid JSON: { \"rationales\": { \"<planKey>\": \"<1-sentence rationale>\" } }.",
].join(" ");

export function createPlannerAgent(
  modelId: string = OLLAMA_DEFAULT_PROVIDER_ID
): OmegaAgent {
  return agent({
    id: PLANNER_AGENT_ID,
    name: PLANNER_AGENT_NAME,
    instructions: PLANNER_INSTRUCTIONS,
    model: modelId,
    tools: [],
    memory: "off",
    learning: "off",
    sandbox: "none",
  });
}

export interface RunPlannerParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly provider?: ModelProvider;
  readonly logger?: StructuredLogger;
  readonly timeoutMs?: number;
  readonly secretsToRedact?: readonly string[];
}

function loadFindingsForRun(db: DatabaseSync, runId: string): StoredFindingRow[] {
  const rows = db
    .prepare(
      `SELECT
         i.id AS issue_id,
         t.id AS task_id,
         i.fingerprint AS fingerprint,
         i.source AS source,
         i.severity AS severity,
         i.title AS title,
         i.details_json AS details_json
       FROM issues i
       INNER JOIN tasks t ON t.issue_id = i.id AND t.run_id = i.run_id
       WHERE i.run_id = ?
       ORDER BY i.created_at ASC, i.id ASC`
    )
    .all(runId) as Array<{
    issue_id: string;
    task_id: string;
    fingerprint: string;
    source: "SONAR" | "TEST" | "LINT" | "STATIC_AUDIT";
    severity: FindingSeverity;
    title: string;
    details_json: string;
  }>;

  return rows.map((r) => {
    let details: { file?: string; line?: number; category?: FindingCategory; explanation?: string } =
      {};
    try {
      details = JSON.parse(r.details_json) as typeof details;
    } catch {
      details = {};
    }
    return {
      issueId: r.issue_id,
      taskId: r.task_id,
      fingerprint: r.fingerprint,
      source: r.source,
      severity: r.severity,
      title: r.title,
      file: typeof details.file === "string" ? details.file : ".",
      line: typeof details.line === "number" ? details.line : 1,
      category: details.category ?? "CODE_QUALITY",
      explanation: typeof details.explanation === "string" ? details.explanation : r.title,
    };
  });
}

function extractFencedBlock(raw: string): string {
  const start = raw.indexOf("```");
  if (start === -1) return raw;
  const afterOpen = raw.indexOf("\n", start + 3);
  if (afterOpen === -1) return raw;
  const end = raw.indexOf("```", afterOpen + 1);
  if (end === -1) return raw;
  return raw.slice(afterOpen + 1, end).trim();
}

function parseRationalesFromLlm(
  rawContent: string,
  validKeys: ReadonlySet<string>,
  secrets: readonly string[]
): Map<string, string> {
  const out = new Map<string, string>();
  const trimmed = rawContent.trim();
  if (!trimmed) return out;

  const candidate = extractFencedBlock(trimmed);

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return out;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return out;
  }

  const record = parsed as Record<string, unknown>;
  const rationalesObj =
    record.rationales !== null &&
    typeof record.rationales === "object" &&
    !Array.isArray(record.rationales)
      ? (record.rationales as Record<string, unknown>)
      : record;

  for (const [key, val] of Object.entries(rationalesObj)) {
    if (validKeys.has(key) && typeof val === "string" && val.trim().length > 0) {
      out.set(key, redactString(val.trim().slice(0, 300), secrets));
    }
  }

  return out;
}

function defaultRationale(group: FindingGroup, risk: RiskLevel): string {
  return `${group.category} (${group.maxSeverity}, ${risk} risk) across ${group.findings.length} finding(s) in ${group.file}.`;
}

function computeOrderAndDeps(
  drafts: Array<{
    group: FindingGroup;
    scoreBreakdown: ReturnType<typeof calculatePriorityScore>;
    riskLevel: RiskLevel;
    approvalStatus: ApprovalStatus;
    requiredVerification: string[];
  }>
): Array<
  (typeof drafts)[number] & { dependencies: string[]; executionOrder: number }
> {
  const infraTaskIds = drafts
    .filter(
      (d) =>
        d.group.category === "DEPENDENCY_HYGIENE" ||
        d.group.category === "MISSING_TESTS"
    )
    .map((d) => d.group.primaryTaskId);

  const withDeps = drafts.map((d) => {
    const needsInfra =
      d.group.category === "CODE_QUALITY" || d.group.category === "TODO_FIXME";
    const dependencies = needsInfra
      ? infraTaskIds.filter((id) => id !== d.group.primaryTaskId)
      : [];
    return { ...d, dependencies };
  });

  // Sort: HIGH-priority items first, with infra tasks ahead of cleanup tasks they block
  const phaseRank = (cat: FindingCategory): number => {
    if (cat === "HARDCODED_SECRET") return 0;
    if (cat === "DEPENDENCY_HYGIENE") return 1;
    if (cat === "MISSING_TESTS") return 2;
    return 3;
  };

  withDeps.sort((a, b) => {
    const phaseDiff = phaseRank(a.group.category) - phaseRank(b.group.category);
    if (phaseDiff !== 0) return phaseDiff;
    const scoreDiff = b.scoreBreakdown.total - a.scoreBreakdown.total;
    if (scoreDiff !== 0) return scoreDiff;
    return a.group.primaryTaskId.localeCompare(b.group.primaryTaskId);
  });

  return withDeps.map((item, idx) => ({
    ...item,
    executionOrder: idx + 1,
  }));
}

export async function runPlanner(params: RunPlannerParams): Promise<ExecutionPlan> {
  ensurePlannerSchema(params.db);
  const secrets = params.secretsToRedact ?? [];
  const generatedAt = new Date().toISOString();

  const stored = loadFindingsForRun(params.db, params.runId);
  const groups = groupFindings(stored);

  const checkpointRows = params.db
    .prepare(`SELECT plan_key FROM planning_checkpoints WHERE run_id = ?`)
    .all(params.runId) as Array<{ plan_key: string }>;
  const checkpointedKeys = new Set(checkpointRows.map((r) => r.plan_key));

  const drafts = groups.map((group) => {
    const scoreBreakdown = calculatePriorityScore(
      group.maxSeverity,
      group.category,
      group.findings.length
    );
    const riskLevel = classifyRisk(
      group.category,
      group.maxSeverity,
      group.findings.length
    );
    const approvalStatus = determineApprovalStatus(riskLevel);
    const requiredVerification = requiredVerificationFor(riskLevel, group.category);
    return {
      group,
      scoreBreakdown,
      riskLevel,
      approvalStatus,
      requiredVerification,
    };
  });

  const ordered = computeOrderAndDeps(drafts);
  const pendingItems = ordered.filter((item) => !checkpointedKeys.has(item.group.planKey));

  const llmRationales = new Map<string, string>();
  if (params.provider && pendingItems.length > 0) {
    const pendingKeys = new Set(pendingItems.map((i) => i.group.planKey));
    const promptLines = pendingItems.map(
      (i) =>
        `- planKey=${i.group.planKey} category=${i.group.category} severity=${i.group.maxSeverity} file=${i.group.file} count=${i.group.findings.length}`
    );

    try {
      const plannerAgent = createPlannerAgent(params.provider.id);
      const out = await runAgent(
        plannerAgent,
        `Provide concise 1-sentence rationales for these planned tasks:\n${promptLines.join("\n")}`,
        {
          providers: [params.provider],
          maxTurns: 2,
          run: {
            signal: AbortSignal.timeout(params.timeoutMs ?? 30_000),
          },
        }
      );
      const rawText =
        typeof out.content === "string" ? out.content : JSON.stringify(out.content);
      const parsed = parseRationalesFromLlm(rawText, pendingKeys, secrets);
      for (const [k, v] of parsed.entries()) {
        llmRationales.set(k, v);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      params.logger?.log("PLANNER", "WARN", `LLM rationale failed, using deterministic fallback: ${msg}`);
    }
  }

  // Persist only uncheckpointed plans atomically
  for (const item of pendingItems) {
    const rationale =
      llmRationales.get(item.group.planKey) ??
      defaultRationale(item.group, item.riskLevel);
    const findingIds = item.group.findings.map((f) => f.issueId);
    const now = new Date().toISOString();

    withTransaction(params.db, () => {
      params.db
        .prepare(
          `INSERT INTO task_plans (
             id, run_id, task_id, plan_key, finding_ids_json, priority_score,
             risk_level, approval_status, execution_order, dependencies_json,
             required_verification_json, rationale, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id, plan_key) DO NOTHING`
        )
        .run(
          `pln_${item.group.planKey}`,
          params.runId,
          item.group.primaryTaskId,
          item.group.planKey,
          JSON.stringify(findingIds),
          item.scoreBreakdown.total,
          item.riskLevel,
          item.approvalStatus,
          item.executionOrder,
          JSON.stringify(item.dependencies),
          JSON.stringify(item.requiredVerification),
          rationale,
          now,
          now
        );

      // Enforce priority score and block HIGH-risk tasks pending human approval
      if (item.riskLevel === "HIGH") {
        params.db
          .prepare(
            `UPDATE tasks SET priority_score = ?, status = 'BLOCKED', updated_at = ?
             WHERE id = ? AND run_id = ?`
          )
          .run(item.scoreBreakdown.total, now, item.group.primaryTaskId, params.runId);
      } else {
        params.db
          .prepare(
            `UPDATE tasks SET priority_score = ?, updated_at = ?
             WHERE id = ? AND run_id = ?`
          )
          .run(item.scoreBreakdown.total, now, item.group.primaryTaskId, params.runId);
      }

      params.db
        .prepare(
          `INSERT INTO planning_checkpoints (run_id, plan_key, completed_at)
           VALUES (?, ?, ?)
           ON CONFLICT(run_id, plan_key) DO NOTHING`
        )
        .run(params.runId, item.group.planKey, now);
    });
  }

  // Load persisted plans for final consistent ExecutionPlan
  const persistedRows = params.db
    .prepare(
      `SELECT task_id, plan_key, finding_ids_json, priority_score, risk_level,
              approval_status, execution_order, dependencies_json,
              required_verification_json, rationale
       FROM task_plans
       WHERE run_id = ?
       ORDER BY execution_order ASC`
    )
    .all(params.runId) as Array<{
    task_id: string;
    plan_key: string;
    finding_ids_json: string;
    priority_score: number;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    execution_order: number;
    dependencies_json: string;
    required_verification_json: string;
    rationale: string;
  }>;

  const breakdownByKey = new Map(
    ordered.map((o) => [o.group.planKey, o.scoreBreakdown])
  );

  const tasks: PlannedTask[] = persistedRows.map((row) => ({
    taskId: row.task_id,
    planKey: row.plan_key,
    findingIds: JSON.parse(row.finding_ids_json) as string[],
    priorityScore: row.priority_score,
    scoreBreakdown: breakdownByKey.get(row.plan_key) ?? {
      severity: 0,
      impact: 0,
      confidence: 0,
      fixability: 0,
      total: row.priority_score,
    },
    riskLevel: row.risk_level,
    approvalStatus: row.approval_status,
    rationale: row.rationale,
    dependencies: JSON.parse(row.dependencies_json) as string[],
    requiredVerification: JSON.parse(row.required_verification_json) as string[],
    executionOrder: row.execution_order,
  }));

  params.logger?.log(
    "PLANNER",
    "INFO",
    `Planned ${tasks.length} task(s) (${ordered.length - pendingItems.length} resumed from checkpoint)`,
    { meta: { totalTasks: tasks.length, skippedFromCheckpoint: ordered.length - pendingItems.length } }
  );

  return {
    runId: params.runId,
    generatedAt,
    resumedFromCheckpoint: checkpointedKeys.size > 0,
    skippedFromCheckpoint: ordered.length - pendingItems.length,
    tasks,
  };
}
