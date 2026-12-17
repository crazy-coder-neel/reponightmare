import type { DatabaseSync } from "node:sqlite";

function assertNoActiveTransaction(db: DatabaseSync): void {
  if ("isTransaction" in db && db.isTransaction === true) {
    throw new Error("Cannot run schema migration while a SQLite transaction is active");
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name: string } | undefined;
  return row !== undefined;
}

function isVersionApplied(db: DatabaseSync, version: number): boolean {
  const row = db
    .prepare(`SELECT version FROM rn_schema_migrations WHERE version = ?`)
    .get(version) as { version: number } | undefined;
  return row !== undefined;
}

function recordVersion(db: DatabaseSync, version: number): void {
  db.prepare(
    `INSERT INTO rn_schema_migrations (version, applied_at) VALUES (?, ?)`
  ).run(version, new Date().toISOString());
}

/**
 * Applies versioned, idempotent SQLite migrations for Free-plan PR analysis.
 * Must be called outside any active transaction.
 */
export function ensureFreePlanMigrations(db: DatabaseSync): void {
  assertNoActiveTransaction(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS rn_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  // Migration v1: Rebuild checkpoints table to allow 'DRAFT_PR_CREATED' in step_name CHECK constraint.
  // PRAGMA foreign_keys MUST be toggled outside an active transaction.
  if (!isVersionApplied(db, 1)) {
    assertNoActiveTransaction(db);
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(`
          CREATE TABLE checkpoints_v1 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
            task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
            step_name TEXT NOT NULL CHECK (
              step_name IN (
                'SCOUT_DONE',
                'BRANCH_CREATED',
                'TIRION_DONE',
                'TESTS_PASSED',
                'DRAFT_PR_CREATED',
                'SONAR_PASSED',
                'PR_OPENED'
              )
            ),
            state_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          INSERT INTO checkpoints_v1 (id, run_id, task_id, step_name, state_json, created_at)
          SELECT id, run_id, task_id, step_name, state_json, created_at FROM checkpoints;

          DROP TABLE checkpoints;
          ALTER TABLE checkpoints_v1 RENAME TO checkpoints;

          CREATE INDEX IF NOT EXISTS idx_checkpoints_task_latest
            ON checkpoints(task_id, id DESC);
        `);
        recordVersion(db, 1);
        db.exec("COMMIT;");
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }

    const fkViolations = db.prepare("PRAGMA foreign_key_check;").all();
    if (fkViolations.length > 0) {
      throw new Error(`Foreign key violations detected after migration v1: ${JSON.stringify(fkViolations)}`);
    }
  }

  // Migration v2: Add is_draft and node_id to pull_requests
  if (!isVersionApplied(db, 2)) {
    assertNoActiveTransaction(db);
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (!hasColumn(db, "pull_requests", "is_draft")) {
        db.exec(`ALTER TABLE pull_requests ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 1;`);
      }
      if (!hasColumn(db, "pull_requests", "node_id")) {
        db.exec(`ALTER TABLE pull_requests ADD COLUMN node_id TEXT;`);
      }
      recordVersion(db, 2);
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  // Migration v3: Add pr_number to sonar_analyses (when sonar_analyses exists)
  if (!isVersionApplied(db, 3) && tableExists(db, "sonar_analyses")) {
    assertNoActiveTransaction(db);
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (!hasColumn(db, "sonar_analyses", "pr_number")) {
        db.exec(`ALTER TABLE sonar_analyses ADD COLUMN pr_number INTEGER;`);
      }
      recordVersion(db, 3);
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }
}
