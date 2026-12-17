import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactString, redactValue } from "../security/redact.js";
import { withTransaction } from "./connection.js";

export type TaskStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "VERIFYING"
  | "PR_OPENED"
  | "BLOCKED"
  | "FAILED";

export type StepName =
  | "SCOUT_DONE"
  | "BRANCH_CREATED"
  | "TIRION_DONE"
  | "TESTS_PASSED"
  | "DRAFT_PR_CREATED"
  | "SONAR_PASSED"
  | "PR_OPENED";

export interface CheckpointRecord {
  readonly id: number;
  readonly runId: string;
  readonly taskId: string | null;
  readonly stepName: StepName;
  readonly stateJson: string;
  readonly createdAt: string;
}

export interface TaskRecord {
  readonly id: string;
  readonly runId: string;
  readonly issueId: string;
  readonly priorityScore: number;
  readonly branchName: string;
  readonly status: TaskStatus;
  readonly retryCount: number;
  readonly idempotencyKey: string;
  readonly lastCommitSha: string | null;
  readonly updatedAt: string;
}

export function makeIdempotencyKey(runId: string, fingerprint: string): string {
  return crypto.createHash("sha256").update(`${runId}:${fingerprint}`).digest("hex");
}

export function createRun(
  db: DatabaseSync,
  params: {
    id: string;
    repoOwner: string;
    repoName: string;
    defaultBranch: string;
    baselineSha: string;
    startedAt: string;
    deadlineAt: string;
  }
): void {
  db.prepare(
    `INSERT INTO runs (id, repo_owner, repo_name, default_branch, baseline_sha, status, started_at, deadline_at)
     VALUES (?, ?, ?, ?, ?, 'RUNNING', ?, ?)`
  ).run(
    params.id,
    params.repoOwner,
    params.repoName,
    params.defaultBranch,
    params.baselineSha,
    params.startedAt,
    params.deadlineAt
  );
}

export function recordIssueAndTask(
  db: DatabaseSync,
  params: {
    issueId: string;
    taskId: string;
    runId: string;
    fingerprint: string;
    source: "SONAR" | "TEST" | "LINT" | "STATIC_AUDIT";
    severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR";
    title: string;
    details: unknown;
    priorityScore: number;
    branchName: string;
    secretsToRedact?: readonly string[];
  }
): { inserted: boolean; idempotencyKey: string } {
  const now = new Date().toISOString();
  const idempotencyKey = makeIdempotencyKey(params.runId, params.fingerprint);
  const secrets = params.secretsToRedact ?? [];
  const safeTitle = redactString(params.title, secrets);
  const safeDetailsJson = JSON.stringify(redactValue(params.details, secrets));

  return withTransaction(db, () => {
    const issueRes = db
      .prepare(
        `INSERT INTO issues (id, run_id, fingerprint, source, severity, title, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, fingerprint) DO NOTHING`
      )
      .run(
        params.issueId,
        params.runId,
        params.fingerprint,
        params.source,
        params.severity,
        safeTitle,
        safeDetailsJson,
        now
      );

    if (issueRes.changes === 0) {
      return { inserted: false, idempotencyKey };
    }

    const taskRes = db
      .prepare(
        `INSERT INTO tasks (id, run_id, issue_id, priority_score, branch_name, status, retry_count, idempotency_key, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)
         ON CONFLICT(idempotency_key) DO NOTHING`
      )
      .run(
        params.taskId,
        params.runId,
        params.issueId,
        params.priorityScore,
        params.branchName,
        idempotencyKey,
        now
      );

    return { inserted: taskRes.changes > 0, idempotencyKey };
  });
}

export function saveCheckpoint(
  db: DatabaseSync,
  params: {
    runId: string;
    taskId: string;
    stepName: StepName;
    nextStatus: TaskStatus;
    state: unknown;
    lastCommitSha?: string;
    secretsToRedact?: readonly string[];
  }
): void {
  const now = new Date().toISOString();
  const secrets = params.secretsToRedact ?? [];
  const safeStateJson = JSON.stringify(redactValue(params.state, secrets));

  withTransaction(db, () => {
    const taskRes = db
      .prepare(
        `UPDATE tasks
         SET status = ?, last_commit_sha = COALESCE(?, last_commit_sha), updated_at = ?
         WHERE id = ? AND run_id = ?`
      )
      .run(
        params.nextStatus,
        params.lastCommitSha ?? null,
        now,
        params.taskId,
        params.runId
      );

    if (taskRes.changes === 0) {
      throw new Error(`Task not found for checkpoint: ${params.taskId}`);
    }

    db.prepare(
      `INSERT INTO checkpoints (run_id, task_id, step_name, state_json, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      params.runId,
      params.taskId,
      params.stepName,
      safeStateJson,
      now
    );
  });
}

export function getLatestCheckpoint(
  db: DatabaseSync,
  taskId: string
): CheckpointRecord | null {
  const row = db
    .prepare(
      `SELECT id, run_id, task_id, step_name, state_json, created_at
       FROM checkpoints
       WHERE task_id = ?
       ORDER BY id DESC
       LIMIT 1`
    )
    .get(taskId) as
    | {
        id: number;
        run_id: string;
        task_id: string | null;
        step_name: StepName;
        state_json: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    stepName: row.step_name,
    stateJson: row.state_json,
    createdAt: row.created_at,
  };
}

export function getIncompleteTasks(
  db: DatabaseSync,
  runId: string
): TaskRecord[] {
  const rows = db
    .prepare(
      `SELECT id, run_id, issue_id, priority_score, branch_name, status, retry_count, idempotency_key, last_commit_sha, updated_at
       FROM tasks
       WHERE run_id = ? AND status IN ('PENDING', 'IN_PROGRESS', 'VERIFYING')
       ORDER BY priority_score DESC, updated_at ASC`
    )
    .all(runId) as Array<{
    id: string;
    run_id: string;
    issue_id: string;
    priority_score: number;
    branch_name: string;
    status: TaskStatus;
    retry_count: number;
    idempotency_key: string;
    last_commit_sha: string | null;
    updated_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    issueId: row.issue_id,
    priorityScore: row.priority_score,
    branchName: row.branch_name,
    status: row.status,
    retryCount: row.retry_count,
    idempotencyKey: row.idempotency_key,
    lastCommitSha: row.last_commit_sha,
    updatedAt: row.updated_at,
  }));
}
