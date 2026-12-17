import type { DatabaseSync } from "node:sqlite";

const PLANNER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_plans (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  plan_key TEXT NOT NULL,
  finding_ids_json TEXT NOT NULL,
  priority_score INTEGER NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
  approval_status TEXT NOT NULL CHECK (
    approval_status IN ('AUTO_APPROVED', 'NEEDS_VERIFICATION', 'HUMAN_APPROVAL_REQUIRED')
  ),
  execution_order INTEGER NOT NULL,
  dependencies_json TEXT NOT NULL,
  required_verification_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, plan_key)
);

CREATE INDEX IF NOT EXISTS idx_task_plans_run_order
  ON task_plans(run_id, execution_order ASC);

CREATE TABLE IF NOT EXISTS planning_checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  plan_key TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, plan_key)
);
`;

export function ensurePlannerSchema(db: DatabaseSync): void {
  db.exec(PLANNER_SCHEMA_SQL);
}
