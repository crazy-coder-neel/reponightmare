import fs from "node:fs";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../db/connection.js";
import { redactString } from "../security/redact.js";
import type {
  OrchestrationRunStatus,
  OrchestrationStageName,
  OrchestrationStageRecord,
  OrchestrationStageStatus,
  PatrolCycleOutcome,
  PatrolCycleRecord,
  PatrolSessionStatus,
  StaleRecoveryResult,
} from "./types.js";

const ORCHESTRATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'STOPPED')),
  omega_workflow_id TEXT,
  omega_run_id TEXT,
  omega_trace_id TEXT,
  last_stage TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orchestration_stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage_name TEXT NOT NULL CHECK (
    stage_name IN ('SCOUT', 'PLANNER', 'ENGINEER', 'LOCAL_AUDIT', 'DRAFT_PR', 'SONAR_PR', 'PROMOTE_PR')
  ),
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  error_message TEXT,
  started_at TEXT,
  ended_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, stage_name)
);

CREATE INDEX IF NOT EXISTS idx_orch_stages_run
  ON orchestration_stages(run_id, id ASC);

CREATE TABLE IF NOT EXISTS omega_tool_journal (
  idempotency_key TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  epoch_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  step_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'compensated')),
  identity_fingerprint TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_omega_tool_journal_task
  ON omega_tool_journal(task_id, epoch_id, created_at ASC);
`;

function hasOrchestrationColumn(db: DatabaseSync, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(orchestration_runs);`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

export function ensureOrchestrationSchema(db: DatabaseSync): void {
  db.exec(ORCHESTRATION_SCHEMA_SQL);
  const migrations: Array<[string, string]> = [
    ["owner_id", `ALTER TABLE orchestration_runs ADD COLUMN owner_id TEXT;`],
    ["owner_pid", `ALTER TABLE orchestration_runs ADD COLUMN owner_pid INTEGER;`],
    ["owner_host", `ALTER TABLE orchestration_runs ADD COLUMN owner_host TEXT;`],
    ["lease_expires_at", `ALTER TABLE orchestration_runs ADD COLUMN lease_expires_at TEXT;`],
    ["heartbeat_at", `ALTER TABLE orchestration_runs ADD COLUMN heartbeat_at TEXT;`],
    ["recovery_count", `ALTER TABLE orchestration_runs ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0;`],
    ["last_recovered_at", `ALTER TABLE orchestration_runs ADD COLUMN last_recovered_at TEXT;`],
  ];
  for (const [col, sql] of migrations) {
    if (!hasOrchestrationColumn(db, col)) {
      db.exec(sql);
    }
  }
}

export function isLocalPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user; ESRCH means dead.
    return code === "EPERM";
  }

  // On Linux, a zombie ('Z') process still responds to kill(pid, 0) until reaped.
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen !== -1) {
        const state = stat.slice(rparen + 2, rparen + 3);
        if (state === "Z" || state === "X") {
          return false;
        }
      }
    } catch {
      // Ignore /proc read errors on non-procfs environments
    }
  }

  return true;
}

export const DEFAULT_LEASE_DURATION_MS = 60_000;

export class OrchestrationOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestrationOwnershipError";
  }
}

export function startOrResumeOrchestrationRun(
  db: DatabaseSync,
  params: {
    runId: string;
    omegaWorkflowId: string;
    startedAt: string;
    ownerId?: string;
    ownerPid?: number;
    ownerHost?: string;
    leaseDurationMs?: number;
  }
): { resumed: boolean } {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const leaseMs = Math.max(100, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
  const ownerId = params.ownerId ?? `owner_${process.pid}`;
  const ownerPid = params.ownerPid ?? process.pid;
  const ownerHost = params.ownerHost ?? os.hostname();

  return withTransaction(db, () => {
    const existing = db
      .prepare(`SELECT run_id, status, owner_id, owner_pid FROM orchestration_runs WHERE run_id = ?`)
      .get(params.runId) as
      | {
          run_id: string;
          status: OrchestrationRunStatus;
          owner_id: string | null;
          owner_pid: number | null;
        }
      | undefined;

    if (existing) {
      if (existing.status === "RUNNING") {
        throw new Error(
          `Orchestration run '${params.runId}' is already RUNNING (owner=${existing.owner_id ?? "unknown"}, pid=${existing.owner_pid ?? "unknown"})`
        );
      }
      db.prepare(
        `UPDATE orchestration_runs
         SET status = 'RUNNING',
             owner_id = ?,
             owner_pid = ?,
             owner_host = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             ended_at = NULL,
             error_message = NULL,
             updated_at = ?
         WHERE run_id = ?`
      ).run(ownerId, ownerPid, ownerHost, leaseExpiresAt, now, now, params.runId);
      db.prepare(
        `UPDATE runs SET status = 'RUNNING', ended_at = NULL WHERE id = ?`
      ).run(params.runId);
      return { resumed: true };
    }

    db.prepare(
      `INSERT INTO orchestration_runs (
         run_id, status, omega_workflow_id, owner_id, owner_pid, owner_host,
         lease_expires_at, heartbeat_at, started_at, updated_at
       ) VALUES (?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.runId,
      params.omegaWorkflowId,
      ownerId,
      ownerPid,
      ownerHost,
      leaseExpiresAt,
      now,
      params.startedAt,
      now
    );
    return { resumed: false };
  });
}

export function renewOrchestrationLease(
  db: DatabaseSync,
  params: {
    runId: string;
    ownerId: string;
    leaseDurationMs?: number;
  }
): boolean {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const leaseMs = Math.max(100, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();

  const res = db
    .prepare(
      `UPDATE orchestration_runs
       SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
       WHERE run_id = ? AND owner_id = ? AND status = 'RUNNING'`
    )
    .run(now, leaseExpiresAt, now, params.runId, params.ownerId);

  return res.changes > 0;
}

export function recoverStaleOrchestrationRun(
  db: DatabaseSync,
  params: {
    runId: string;
    nowMs?: number;
    isPidAlive?: (pid: number) => boolean;
  }
): StaleRecoveryResult {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const pidAliveCheck = params.isPidAlive ?? isLocalPidAlive;
  const currentHost = os.hostname();

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT run_id, status, owner_id, owner_pid, owner_host, lease_expires_at, last_stage
         FROM orchestration_runs
         WHERE run_id = ?`
      )
      .get(params.runId) as
      | {
          run_id: string;
          status: OrchestrationRunStatus;
          owner_id: string | null;
          owner_pid: number | null;
          owner_host: string | null;
          lease_expires_at: string | null;
          last_stage: OrchestrationStageName | null;
        }
      | undefined;

    if (!row) {
      return { runId: params.runId, recovered: false, reason: "NOT_FOUND" };
    }
    if (row.status !== "RUNNING") {
      return {
        runId: params.runId,
        recovered: false,
        reason: "NOT_RUNNING",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
        interruptedStage: row.last_stage,
      };
    }

    const leaseExpiryMs = row.lease_expires_at ? Date.parse(row.lease_expires_at) : NaN;
    if (Number.isFinite(leaseExpiryMs) && leaseExpiryMs > nowMs) {
      return {
        runId: params.runId,
        recovered: false,
        reason: "LEASE_ACTIVE",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
        interruptedStage: row.last_stage,
      };
    }

    // Same-host liveness check: local OS PID inspection is only valid on the owning host.
    // On a different host, local kill(pid, 0) cannot inspect remote processes, so recovery
    // relies on the expired lease-based policy and fences the old owner via owner_id.
    if (
      row.owner_pid !== null &&
      row.owner_pid > 0 &&
      (!row.owner_host || row.owner_host === currentHost) &&
      pidAliveCheck(row.owner_pid)
    ) {
      return {
        runId: params.runId,
        recovered: false,
        reason: "PROCESS_ALIVE",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
        interruptedStage: row.last_stage,
      };
    }

    const recoveryReason =
      row.owner_host && row.owner_host !== currentHost
        ? "Recovered from stale RUNNING state (cross-host lease expired)"
        : "Recovered from stale RUNNING state (abrupt process termination)";

    db.prepare(
      `UPDATE orchestration_stages
       SET status = 'FAILED',
           error_message = COALESCE(error_message, 'Interrupted by abrupt process termination'),
           ended_at = COALESCE(ended_at, ?),
           updated_at = ?
       WHERE run_id = ? AND status = 'RUNNING'`
    ).run(nowIso, nowIso, params.runId);

    db.prepare(
      `UPDATE orchestration_runs
       SET status = 'FAILED',
           error_message = ?,
           ended_at = ?,
           recovery_count = COALESCE(recovery_count, 0) + 1,
           last_recovered_at = ?,
           updated_at = ?
       WHERE run_id = ? AND status = 'RUNNING'`
    ).run(recoveryReason, nowIso, nowIso, nowIso, params.runId);

    db.prepare(
      `UPDATE runs SET status = 'CRASHED', ended_at = ? WHERE id = ? AND status = 'RUNNING'`
    ).run(nowIso, params.runId);

    return {
      runId: params.runId,
      recovered: true,
      reason: "RECOVERED",
      previousOwnerId: row.owner_id,
      previousPid: row.owner_pid,
      interruptedStage: row.last_stage,
    };
  });
}

export function finalizeOrchestrationRun(
  db: DatabaseSync,
  params: {
    runId: string;
    status: OrchestrationRunStatus;
    expectedOwnerId?: string;
    omegaRunId?: string;
    omegaTraceId?: string;
    lastStage?: OrchestrationStageName;
    errorMessage?: string;
    secretsToRedact?: readonly string[];
  }
): void {
  const now = new Date().toISOString();
  const secrets = params.secretsToRedact ?? [];
  const safeErr =
    params.errorMessage !== undefined
      ? redactString(params.errorMessage, secrets)
      : null;
  const runsStatus: "RUNNING" | "COMPLETED" | "CRASHED" | "STOPPED" =
    params.status === "COMPLETED"
      ? "COMPLETED"
      : params.status === "STOPPED"
        ? "STOPPED"
        : params.status === "FAILED"
          ? "CRASHED"
          : "RUNNING";

  withTransaction(db, () => {
    const res = params.expectedOwnerId
      ? db
          .prepare(
            `UPDATE orchestration_runs
             SET status = ?,
                 omega_run_id = COALESCE(?, omega_run_id),
                 omega_trace_id = COALESCE(?, omega_trace_id),
                 last_stage = COALESCE(?, last_stage),
                 error_message = ?,
                 ended_at = ?,
                 updated_at = ?
             WHERE run_id = ? AND owner_id = ?`
          )
          .run(
            params.status,
            params.omegaRunId ?? null,
            params.omegaTraceId ?? null,
            params.lastStage ?? null,
            safeErr,
            now,
            now,
            params.runId,
            params.expectedOwnerId
          )
      : db
          .prepare(
            `UPDATE orchestration_runs
             SET status = ?,
                 omega_run_id = COALESCE(?, omega_run_id),
                 omega_trace_id = COALESCE(?, omega_trace_id),
                 last_stage = COALESCE(?, last_stage),
                 error_message = ?,
                 ended_at = ?,
                 updated_at = ?
             WHERE run_id = ?`
          )
          .run(
            params.status,
            params.omegaRunId ?? null,
            params.omegaTraceId ?? null,
            params.lastStage ?? null,
            safeErr,
            now,
            now,
            params.runId
          );

    if (res.changes > 0) {
      db.prepare(
        `UPDATE runs SET status = ?, ended_at = ? WHERE id = ?`
      ).run(runsStatus, now, params.runId);
    }
  });
}

export function getOrchestrationStage(
  db: DatabaseSync,
  runId: string,
  stageName: OrchestrationStageName
): OrchestrationStageRecord | null {
  const row = db
    .prepare(
      `SELECT run_id, stage_name, status, attempts, summary_json, error_message, started_at, ended_at, updated_at
       FROM orchestration_stages
       WHERE run_id = ? AND stage_name = ?`
    )
    .get(runId, stageName) as
    | {
        run_id: string;
        stage_name: OrchestrationStageName;
        status: OrchestrationStageStatus;
        attempts: number;
        summary_json: string | null;
        error_message: string | null;
        started_at: string | null;
        ended_at: string | null;
        updated_at: string;
      }
    | undefined;

  if (!row) return null;
  return {
    runId: row.run_id,
    stageName: row.stage_name,
    status: row.status,
    attempts: row.attempts,
    summaryJson: row.summary_json,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
  };
}

export function listOrchestrationStages(
  db: DatabaseSync,
  runId: string
): OrchestrationStageRecord[] {
  const rows = db
    .prepare(
      `SELECT run_id, stage_name, status, attempts, summary_json, error_message, started_at, ended_at, updated_at
       FROM orchestration_stages
       WHERE run_id = ?
       ORDER BY id ASC`
    )
    .all(runId) as Array<{
    run_id: string;
    stage_name: OrchestrationStageName;
    status: OrchestrationStageStatus;
    attempts: number;
    summary_json: string | null;
    error_message: string | null;
    started_at: string | null;
    ended_at: string | null;
    updated_at: string;
  }>;

  return rows.map((row) => ({
    runId: row.run_id,
    stageName: row.stage_name,
    status: row.status,
    attempts: row.attempts,
    summaryJson: row.summary_json,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
  }));
}

export function saveOrchestrationStage(
  db: DatabaseSync,
  params: {
    runId: string;
    stageName: OrchestrationStageName;
    status: OrchestrationStageStatus;
    attempts: number;
    expectedOwnerId?: string;
    summary?: unknown;
    errorMessage?: string;
    startedAt?: string;
    endedAt?: string;
    secretsToRedact?: readonly string[];
  }
): void {
  const now = new Date().toISOString();
  const secrets = params.secretsToRedact ?? [];
  const summaryJson =
    params.summary !== undefined
      ? redactString(JSON.stringify(params.summary), secrets)
      : null;
  const safeErr =
    params.errorMessage !== undefined
      ? redactString(params.errorMessage, secrets)
      : null;

  withTransaction(db, () => {
    if (params.expectedOwnerId) {
      const runRow = db
        .prepare(`SELECT owner_id, status FROM orchestration_runs WHERE run_id = ?`)
        .get(params.runId) as
        | { owner_id: string | null; status: OrchestrationRunStatus }
        | undefined;

      if (
        !runRow ||
        runRow.owner_id !== params.expectedOwnerId ||
        runRow.status !== "RUNNING"
      ) {
        throw new OrchestrationOwnershipError(
          `Orchestration ownership lost for run '${params.runId}' (expected=${params.expectedOwnerId}, actual=${runRow?.owner_id ?? "missing"}, status=${runRow?.status ?? "missing"})`
        );
      }
    }

    db.prepare(
      `INSERT INTO orchestration_stages (
         run_id, stage_name, status, attempts, summary_json, error_message, started_at, ended_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, stage_name) DO UPDATE SET
         status = excluded.status,
         attempts = excluded.attempts,
         summary_json = COALESCE(excluded.summary_json, orchestration_stages.summary_json),
         error_message = excluded.error_message,
         started_at = COALESCE(orchestration_stages.started_at, excluded.started_at),
         ended_at = excluded.ended_at,
         updated_at = excluded.updated_at`
    ).run(
      params.runId,
      params.stageName,
      params.status,
      params.attempts,
      summaryJson,
      safeErr,
      params.startedAt ?? now,
      params.endedAt ?? null,
      now
    );

    if (params.expectedOwnerId) {
      db.prepare(
        `UPDATE orchestration_runs
         SET last_stage = ?, updated_at = ?
         WHERE run_id = ? AND owner_id = ?`
      ).run(params.stageName, now, params.runId, params.expectedOwnerId);
    } else {
      db.prepare(
        `UPDATE orchestration_runs SET last_stage = ?, updated_at = ? WHERE run_id = ?`
      ).run(params.stageName, now, params.runId);
    }
  });
}

const PATROL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS patrol_sessions (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'STOPPED', 'FAILED')),
  scan_interval_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  ended_at TEXT,
  last_scan_at TEXT,
  cycles_completed INTEGER NOT NULL DEFAULT 0,
  work_cycles INTEGER NOT NULL DEFAULT 0,
  idle_cycles INTEGER NOT NULL DEFAULT 0,
  failed_cycles INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS patrol_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  cycle_number INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('WORK_EXECUTED', 'IDLE', 'FAILED', 'STOPPED')),
  new_findings_count INTEGER NOT NULL DEFAULT 0,
  tasks_processed INTEGER NOT NULL DEFAULT 0,
  idle_ms INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  UNIQUE(run_id, cycle_number)
);

CREATE INDEX IF NOT EXISTS idx_patrol_cycles_run
  ON patrol_cycles(run_id, cycle_number ASC);
`;

export function ensurePatrolSchema(db: DatabaseSync): void {
  db.exec(PATROL_SCHEMA_SQL);
  const migrations: Array<[string, string]> = [
    ["owner_id", `ALTER TABLE patrol_sessions ADD COLUMN owner_id TEXT;`],
    ["owner_pid", `ALTER TABLE patrol_sessions ADD COLUMN owner_pid INTEGER;`],
    ["owner_host", `ALTER TABLE patrol_sessions ADD COLUMN owner_host TEXT;`],
    ["lease_expires_at", `ALTER TABLE patrol_sessions ADD COLUMN lease_expires_at TEXT;`],
    ["heartbeat_at", `ALTER TABLE patrol_sessions ADD COLUMN heartbeat_at TEXT;`],
    ["recovery_count", `ALTER TABLE patrol_sessions ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0;`],
    ["last_recovered_at", `ALTER TABLE patrol_sessions ADD COLUMN last_recovered_at TEXT;`],
    ["stop_requested", `ALTER TABLE patrol_sessions ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0;`],
    ["stop_requested_at", `ALTER TABLE patrol_sessions ADD COLUMN stop_requested_at TEXT;`],
  ];
  const cols = db.prepare(`PRAGMA table_info(patrol_sessions);`).all() as Array<{ name: string }>;
  const existingCols = new Set(cols.map((c) => c.name));
  for (const [col, sql] of migrations) {
    if (!existingCols.has(col)) {
      db.exec(sql);
    }
  }
}

export function startOrResumePatrolSession(
  db: DatabaseSync,
  params: {
    runId: string;
    scanIntervalMs: number;
    startedAt: string;
    deadlineAt: string;
    ownerId?: string;
    ownerPid?: number;
    ownerHost?: string;
    leaseDurationMs?: number;
  }
): {
  resumed: boolean;
  startedAt: string;
  deadlineAt: string;
  lastCycleNumber: number;
} {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const leaseMs = Math.max(100, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
  const ownerId = params.ownerId ?? `patrol_${process.pid}`;
  const ownerPid = params.ownerPid ?? process.pid;
  const ownerHost = params.ownerHost ?? os.hostname();

  return withTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT run_id, status, owner_id, owner_pid, started_at, deadline_at
         FROM patrol_sessions
         WHERE run_id = ?`
      )
      .get(params.runId) as
      | {
          run_id: string;
          status: PatrolSessionStatus;
          owner_id: string | null;
          owner_pid: number | null;
          started_at: string;
          deadline_at: string;
        }
      | undefined;

    if (existing) {
      if (existing.status === "RUNNING") {
        throw new Error(
          `Patrol session '${params.runId}' is already RUNNING (owner=${existing.owner_id ?? "unknown"}, pid=${existing.owner_pid ?? "unknown"})`
        );
      }
      db.prepare(
        `UPDATE patrol_sessions
         SET status = 'RUNNING',
             owner_id = ?,
             owner_pid = ?,
             owner_host = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             stop_requested = 0,
             stop_requested_at = NULL,
             ended_at = NULL,
             error_message = NULL,
             updated_at = ?
         WHERE run_id = ?`
      ).run(ownerId, ownerPid, ownerHost, leaseExpiresAt, now, now, params.runId);
      const maxRow = db
        .prepare(
          `SELECT COALESCE(MAX(cycle_number), 0) AS max_cycle FROM patrol_cycles WHERE run_id = ?`
        )
        .get(params.runId) as { max_cycle: number };
      return {
        resumed: true,
        startedAt: existing.started_at,
        deadlineAt: existing.deadline_at,
        lastCycleNumber: maxRow.max_cycle,
      };
    }

    db.prepare(
      `INSERT INTO patrol_sessions (
         run_id, status, scan_interval_ms, owner_id, owner_pid, owner_host,
         lease_expires_at, heartbeat_at, started_at, deadline_at, updated_at
       ) VALUES (?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.runId,
      params.scanIntervalMs,
      ownerId,
      ownerPid,
      ownerHost,
      leaseExpiresAt,
      now,
      params.startedAt,
      params.deadlineAt,
      now
    );

    return {
      resumed: false,
      startedAt: params.startedAt,
      deadlineAt: params.deadlineAt,
      lastCycleNumber: 0,
    };
  });
}

export function requestPatrolStop(
  db: DatabaseSync,
  runId: string
): {
  readonly requested: boolean;
  readonly status: PatrolSessionStatus | null;
  readonly alreadyRequested: boolean;
} {
  const now = new Date().toISOString();
  return withTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT status, stop_requested FROM patrol_sessions WHERE run_id = ?`
      )
      .get(runId) as
      | { status: PatrolSessionStatus; stop_requested: number }
      | undefined;

    if (!row) {
      return { requested: false, status: null, alreadyRequested: false };
    }
    if (row.status !== "RUNNING") {
      return {
        requested: false,
        status: row.status,
        alreadyRequested: row.stop_requested === 1,
      };
    }
    if (row.stop_requested === 1) {
      return { requested: true, status: row.status, alreadyRequested: true };
    }
    db.prepare(
      `UPDATE patrol_sessions
       SET stop_requested = 1, stop_requested_at = ?, updated_at = ?
       WHERE run_id = ? AND status = 'RUNNING'`
    ).run(now, now, runId);
    return { requested: true, status: row.status, alreadyRequested: false };
  });
}

export function isPatrolStopRequested(db: DatabaseSync, runId: string): boolean {
  const row = db
    .prepare(`SELECT stop_requested FROM patrol_sessions WHERE run_id = ?`)
    .get(runId) as { stop_requested: number } | undefined;
  return row?.stop_requested === 1;
}

export function renewPatrolLease(
  db: DatabaseSync,
  params: {
    runId: string;
    ownerId: string;
    leaseDurationMs?: number;
  }
): boolean {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const leaseMs = Math.max(100, params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();

  const res = db
    .prepare(
      `UPDATE patrol_sessions
       SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
       WHERE run_id = ? AND owner_id = ? AND status = 'RUNNING'`
    )
    .run(now, leaseExpiresAt, now, params.runId, params.ownerId);

  return res.changes > 0;
}

export function recoverStalePatrolSession(
  db: DatabaseSync,
  params: {
    runId: string;
    nowMs?: number;
    isPidAlive?: (pid: number) => boolean;
  }
): StaleRecoveryResult {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const pidAliveCheck = params.isPidAlive ?? isLocalPidAlive;
  const currentHost = os.hostname();

  return withTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT run_id, status, owner_id, owner_pid, owner_host, lease_expires_at
         FROM patrol_sessions
         WHERE run_id = ?`
      )
      .get(params.runId) as
      | {
          run_id: string;
          status: PatrolSessionStatus;
          owner_id: string | null;
          owner_pid: number | null;
          owner_host: string | null;
          lease_expires_at: string | null;
        }
      | undefined;

    if (!row) {
      return { runId: params.runId, recovered: false, reason: "NOT_FOUND" };
    }
    if (row.status !== "RUNNING") {
      return {
        runId: params.runId,
        recovered: false,
        reason: "NOT_RUNNING",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
      };
    }

    const leaseExpiryMs = row.lease_expires_at ? Date.parse(row.lease_expires_at) : NaN;
    if (Number.isFinite(leaseExpiryMs) && leaseExpiryMs > nowMs) {
      return {
        runId: params.runId,
        recovered: false,
        reason: "LEASE_ACTIVE",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
      };
    }

    if (
      row.owner_pid !== null &&
      row.owner_pid > 0 &&
      (!row.owner_host || row.owner_host === currentHost) &&
      pidAliveCheck(row.owner_pid)
    ) {
      return {
        runId: params.runId,
        recovered: false,
        reason: "PROCESS_ALIVE",
        previousOwnerId: row.owner_id,
        previousPid: row.owner_pid,
      };
    }

    const recoveryReason =
      row.owner_host && row.owner_host !== currentHost
        ? "Recovered stale patrol session (cross-host lease expired)"
        : "Recovered stale patrol session (abrupt process termination)";

    db.prepare(
      `UPDATE patrol_sessions
       SET status = 'FAILED',
           error_message = ?,
           ended_at = ?,
           recovery_count = COALESCE(recovery_count, 0) + 1,
           last_recovered_at = ?,
           updated_at = ?
       WHERE run_id = ? AND status = 'RUNNING'`
    ).run(recoveryReason, nowIso, nowIso, nowIso, params.runId);

    return {
      runId: params.runId,
      recovered: true,
      reason: "RECOVERED",
      previousOwnerId: row.owner_id,
      previousPid: row.owner_pid,
    };
  });
}

function assertPatrolOwnership(
  db: DatabaseSync,
  runId: string,
  expectedOwnerId: string
): void {
  const row = db
    .prepare(`SELECT owner_id, status FROM patrol_sessions WHERE run_id = ?`)
    .get(runId) as
    | { owner_id: string | null; status: PatrolSessionStatus }
    | undefined;

  if (!row || row.owner_id !== expectedOwnerId || row.status !== "RUNNING") {
    throw new OrchestrationOwnershipError(
      `Patrol ownership lost for run '${runId}' (expected=${expectedOwnerId}, actual=${row?.owner_id ?? "missing"}, status=${row?.status ?? "missing"})`
    );
  }
}

export function recordPatrolCycle(
  db: DatabaseSync,
  params: {
    runId: string;
    cycleNumber: number;
    outcome: PatrolCycleOutcome;
    newFindingsCount: number;
    tasksProcessed: number;
    idleMs: number;
    expectedOwnerId?: string;
    errorMessage?: string;
    startedAt: string;
    endedAt: string;
    secretsToRedact?: readonly string[];
  }
): void {
  const now = new Date().toISOString();
  const safeErr =
    params.errorMessage !== undefined
      ? redactString(params.errorMessage, params.secretsToRedact ?? [])
      : null;

  withTransaction(db, () => {
    if (params.expectedOwnerId) {
      assertPatrolOwnership(db, params.runId, params.expectedOwnerId);
    }

    db.prepare(
      `INSERT INTO patrol_cycles (
         run_id, cycle_number, outcome, new_findings_count, tasks_processed, idle_ms, error_message, started_at, ended_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, cycle_number) DO UPDATE SET
         outcome = excluded.outcome,
         new_findings_count = excluded.new_findings_count,
         tasks_processed = excluded.tasks_processed,
         idle_ms = excluded.idle_ms,
         error_message = excluded.error_message,
         ended_at = excluded.ended_at`
    ).run(
      params.runId,
      params.cycleNumber,
      params.outcome,
      params.newFindingsCount,
      params.tasksProcessed,
      params.idleMs,
      safeErr,
      params.startedAt,
      params.endedAt
    );

    const counts = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN outcome = 'WORK_EXECUTED' THEN 1 ELSE 0 END), 0) AS work_count,
           COALESCE(SUM(CASE WHEN outcome = 'IDLE' THEN 1 ELSE 0 END), 0) AS idle_count,
           COALESCE(SUM(CASE WHEN outcome = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed_count
         FROM patrol_cycles
         WHERE run_id = ?`
      )
      .get(params.runId) as {
      total: number;
      work_count: number;
      idle_count: number;
      failed_count: number;
    };

    db.prepare(
      `UPDATE patrol_sessions
       SET last_scan_at = ?,
           cycles_completed = ?,
           work_cycles = ?,
           idle_cycles = ?,
           failed_cycles = ?,
           updated_at = ?
       WHERE run_id = ?`
    ).run(
      params.endedAt,
      counts.total,
      counts.work_count,
      counts.idle_count,
      counts.failed_count,
      now,
      params.runId
    );
  });
}

export function listPatrolCycles(
  db: DatabaseSync,
  runId: string
): PatrolCycleRecord[] {
  const rows = db
    .prepare(
      `SELECT run_id, cycle_number, outcome, new_findings_count, tasks_processed, idle_ms, error_message, started_at, ended_at
       FROM patrol_cycles
       WHERE run_id = ?
       ORDER BY cycle_number ASC`
    )
    .all(runId) as Array<{
    run_id: string;
    cycle_number: number;
    outcome: PatrolCycleOutcome;
    new_findings_count: number;
    tasks_processed: number;
    idle_ms: number;
    error_message: string | null;
    started_at: string;
    ended_at: string;
  }>;

  return rows.map((r) => ({
    runId: r.run_id,
    cycleNumber: r.cycle_number,
    outcome: r.outcome,
    newFindingsCount: r.new_findings_count,
    tasksProcessed: r.tasks_processed,
    idleMs: r.idle_ms,
    errorMessage: r.error_message,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  }));
}

export function finalizePatrolSession(
  db: DatabaseSync,
  params: {
    runId: string;
    status: PatrolSessionStatus;
    endedAt: string;
    expectedOwnerId?: string;
    errorMessage?: string;
    secretsToRedact?: readonly string[];
  }
): boolean {
  const now = new Date().toISOString();
  const safeErr =
    params.errorMessage !== undefined
      ? redactString(params.errorMessage, params.secretsToRedact ?? [])
      : null;

  return withTransaction(db, () => {
    const res = params.expectedOwnerId
      ? db
          .prepare(
            `UPDATE patrol_sessions
             SET status = ?, ended_at = ?, error_message = ?, updated_at = ?
             WHERE run_id = ? AND owner_id = ?`
          )
          .run(params.status, params.endedAt, safeErr, now, params.runId, params.expectedOwnerId)
      : db
          .prepare(
            `UPDATE patrol_sessions
             SET status = ?, ended_at = ?, error_message = ?, updated_at = ?
             WHERE run_id = ?`
          )
          .run(params.status, params.endedAt, safeErr, now, params.runId);
    return res.changes > 0;
  });
}

/**
 * Resets specified orchestration stages to PENDING for a subsequent patrol scan cycle
 * after an earlier cycle completed. Does NOT reset task checkpoints or pull_requests,
 * so already-completed tasks remain idempotently skipped by each agent.
 */
export function resetStagesForNextPatrolCycle(
  db: DatabaseSync,
  runId: string,
  stages: readonly OrchestrationStageName[],
  expectedOwnerId?: string
): void {
  if (stages.length === 0) return;
  const now = new Date().toISOString();
  withTransaction(db, () => {
    if (expectedOwnerId) {
      assertPatrolOwnership(db, runId, expectedOwnerId);
    }
    const stmt = db.prepare(
      `UPDATE orchestration_stages
       SET status = 'PENDING', error_message = NULL, ended_at = NULL, updated_at = ?
       WHERE run_id = ? AND stage_name = ? AND status IN ('COMPLETED', 'SKIPPED', 'FAILED')`
    );
    for (const s of stages) {
      stmt.run(now, runId, s);
    }
  });
}
