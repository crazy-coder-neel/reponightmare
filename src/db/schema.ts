import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  baseline_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'CRASHED', 'STOPPED')),
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('SONAR', 'TEST', 'LINT', 'STATIC_AUDIT')),
  severity TEXT NOT NULL CHECK (severity IN ('BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR')),
  title TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  priority_score INTEGER NOT NULL,
  branch_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'IN_PROGRESS', 'VERIFYING', 'PR_OPENED', 'BLOCKED', 'FAILED')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL UNIQUE,
  last_commit_sha TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_run_status_prio
  ON tasks(run_id, status, priority_score DESC, updated_at ASC);

CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL CHECK (
    step_name IN ('SCOUT_DONE', 'BRANCH_CREATED', 'TIRION_DONE', 'TESTS_PASSED', 'SONAR_PASSED', 'PR_OPENED')
  ),
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_task_latest
  ON checkpoints(task_id, id DESC);

CREATE TABLE IF NOT EXISTS tirion_invocations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  prompt_hash TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  stdout_json TEXT,
  stderr_log TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sonar_gates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  ce_task_id TEXT NOT NULL,
  gate_status TEXT NOT NULL CHECK (gate_status IN ('OK', 'WARN', 'ERROR', 'NONE')),
  conditions_json TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(branch_name)
);

CREATE TABLE IF NOT EXISTS execution_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT,
  agent TEXT NOT NULL CHECK (agent IN ('DAEMON', 'SCOUT', 'PLANNER', 'ENGINEER', 'AUDITOR')),
  level TEXT NOT NULL CHECK (level IN ('INFO', 'WARN', 'ERROR')),
  message TEXT NOT NULL,
  meta_json TEXT,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_run_ts
  ON execution_logs(run_id, timestamp);
`;

export function applySchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
}
