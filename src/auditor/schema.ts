import type { DatabaseSync } from "node:sqlite";

const AUDITOR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS audit_reports (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('PASSED', 'FAILED', 'NEEDS_HUMAN_REVIEW')),
  changed_files_json TEXT NOT NULL,
  diff_summary_json TEXT NOT NULL DEFAULT '{}',
  checks_json TEXT NOT NULL,
  failure_reasons_json TEXT NOT NULL,
  explanation TEXT NOT NULL,
  audited_at TEXT NOT NULL,
  UNIQUE(run_id, task_id, commit_sha)
);

CREATE INDEX IF NOT EXISTS idx_audit_reports_run_task
  ON audit_reports(run_id, task_id);

CREATE TABLE IF NOT EXISTS audit_checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (
    stage IN (
      'DIFF_INSPECTED',
      'BUILD_CHECKED',
      'TYPECHECK_CHECKED',
      'TESTS_CHECKED',
      'SONAR_SCANNER_DONE',
      'SONAR_GATE_CHECKED'
    )
  ),
  result_json TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, task_id, commit_sha, stage)
);

CREATE TABLE IF NOT EXISTS sonar_analyses (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  project_key TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  ce_task_id TEXT NOT NULL,
  analysis_id TEXT NOT NULL,
  gate_status TEXT NOT NULL CHECK (gate_status IN ('OK', 'WARN', 'ERROR', 'NONE')),
  conditions_json TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  UNIQUE(run_id, task_id, commit_sha, project_key)
);
`;

export function ensureAuditorSchema(db: DatabaseSync): void {
  db.exec(AUDITOR_SCHEMA_SQL);
}
