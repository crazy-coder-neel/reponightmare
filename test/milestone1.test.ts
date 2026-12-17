import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { openAppDatabase, withTransaction } from "../src/db/connection.js";
import {
  createRun,
  getIncompleteTasks,
  getLatestCheckpoint,
  recordIssueAndTask,
  saveCheckpoint,
} from "../src/db/checkpoints.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import { redactString, redactValue } from "../src/security/redact.js";

test("loadConfig validates environment variables and extracts secrets", () => {
  const cfg = loadConfig({
    REPONIGHTMARE_RUN_ID: "run_test",
    REPONIGHTMARE_HOURS: "6",
    GITHUB_TOKEN: "  ghp_secret12345678901234  ",
    SONAR_TOKEN: "\tsqp_secret12345678901234\n",
  });

  assert.equal(cfg.runId, "run_test");
  assert.equal(cfg.defaultBranch, "main");
  assert.equal(cfg.runDurationMs, 6 * 60 * 60 * 1000);
  assert.deepEqual(cfg.secretsToRedact, [
    "ghp_secret12345678901234",
    "sqp_secret12345678901234",
  ]);

  assert.throws(() => loadConfig({ REPONIGHTMARE_HOURS: "0" }), /Invalid REPONIGHTMARE_HOURS/);
  assert.throws(() => loadConfig({ REPONIGHTMARE_HOURS: "abc" }), /Invalid REPONIGHTMARE_HOURS/);
  assert.throws(() => loadConfig({ REPONIGHTMARE_RUN_ID: "   " }), /REPONIGHTMARE_RUN_ID/);
  assert.throws(() => loadConfig({ DEFAULT_BRANCH: "" }), /DEFAULT_BRANCH/);
});

test("WAL mode, foreign keys, busy_timeout, and all 8 domain tables are initialized", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-db-"));
  const dbPath = path.join(tmpDir, "test.db");
  const db = openAppDatabase(dbPath);

  try {
    const mode = db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    assert.equal(mode.journal_mode.toLowerCase(), "wal");

    const fk = db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);

    const busy = db.prepare("PRAGMA busy_timeout;").get() as { timeout: number };
    assert.equal(busy.timeout, 5000);

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
      )
      .all() as Array<{ name: string }>;

    assert.deepEqual(
      tables.map((t) => t.name),
      [
        "checkpoints",
        "execution_logs",
        "issues",
        "pull_requests",
        "runs",
        "sonar_gates",
        "tasks",
        "tirion_invocations",
      ]
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("withTransaction rolls back and leaves database state unchanged on error", () => {
  const db = openAppDatabase(":memory:");
  try {
    createRun(db, {
      id: "run_rb",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    assert.throws(() => {
      withTransaction(db, () => {
        db.prepare(
          `INSERT INTO issues (id, run_id, fingerprint, source, severity, title, details_json, created_at)
           VALUES ('iss_rb', 'run_rb', 'fp_rb', 'TEST', 'MAJOR', 'Rollback test', '{}', '2026-12-17T00:00:00.000Z')`
        ).run();
        throw new Error("Simulated crash mid-transaction");
      });
    }, /Simulated crash/);

    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM issues WHERE run_id = 'run_rb'")
      .get() as { cnt: number };
    assert.equal(countRow.cnt, 0);
  } finally {
    db.close();
  }
});

test("idempotency deduplicates issues, checkpoints are atomic, and getIncompleteTasks filters & orders", () => {
  const db = openAppDatabase(":memory:");
  try {
    createRun(db, {
      id: "run_1",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    const first = recordIssueAndTask(db, {
      issueId: "iss_1",
      taskId: "tsk_1",
      runId: "run_1",
      fingerprint: "fp_1",
      source: "SONAR",
      severity: "MAJOR",
      title: "Fix null check",
      details: { file: "src/index.ts" },
      priorityScore: 50,
      branchName: "reponightmare/run_1/tsk_1",
    });
    const dup = recordIssueAndTask(db, {
      issueId: "iss_2",
      taskId: "tsk_2",
      runId: "run_1",
      fingerprint: "fp_1",
      source: "SONAR",
      severity: "MAJOR",
      title: "Fix null check",
      details: { file: "src/index.ts" },
      priorityScore: 50,
      branchName: "reponightmare/run_1/tsk_2",
    });

    assert.equal(first.inserted, true);
    assert.equal(dup.inserted, false);
    assert.equal(first.idempotencyKey, dup.idempotencyKey);

    recordIssueAndTask(db, {
      issueId: "iss_3",
      taskId: "tsk_3",
      runId: "run_1",
      fingerprint: "fp_3",
      source: "TEST",
      severity: "CRITICAL",
      title: "Fix failing test",
      details: { test: "auth.test.ts" },
      priorityScore: 95,
      branchName: "reponightmare/run_1/tsk_3",
    });

    recordIssueAndTask(db, {
      issueId: "iss_4",
      taskId: "tsk_4",
      runId: "run_1",
      fingerprint: "fp_4",
      source: "LINT",
      severity: "MINOR",
      title: "Done task",
      details: {},
      priorityScore: 10,
      branchName: "reponightmare/run_1/tsk_4",
    });

    saveCheckpoint(db, {
      runId: "run_1",
      taskId: "tsk_1",
      stepName: "TIRION_DONE",
      nextStatus: "VERIFYING",
      state: { exitCode: 0 },
      lastCommitSha: "def456",
    });

    saveCheckpoint(db, {
      runId: "run_1",
      taskId: "tsk_4",
      stepName: "PR_OPENED",
      nextStatus: "PR_OPENED",
      state: { prNumber: 12 },
    });

    const latest = getLatestCheckpoint(db, "tsk_1");
    assert.equal(latest?.stepName, "TIRION_DONE");

    const incomplete = getIncompleteTasks(db, "run_1");
    assert.deepEqual(
      incomplete.map((t) => ({ id: t.id, status: t.status })),
      [
        { id: "tsk_3", status: "PENDING" },
        { id: "tsk_1", status: "VERIFYING" },
      ]
    );

    assert.throws(() => {
      saveCheckpoint(db, {
        runId: "run_1",
        taskId: "missing_task",
        stepName: "SONAR_PASSED",
        nextStatus: "VERIFYING",
        state: {},
      });
    });
  } finally {
    db.close();
  }
});

test("secrets cannot enter persisted application records or JSONL logs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-log-"));
  const db = openAppDatabase(":memory:");
  const secrets = ["my_sonar_secret", "custom_gh_secret"];

  try {
    createRun(db, {
      id: "run_sec",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    const err = new Error("Auth failed for ghp_1234567890abcdef1234 and my_sonar_secret");
    err.stack = "Error: Auth failed for my_sonar_secret\n    at test (sqa_1234567890abcdef1234)";
    const redactedErr = redactValue(err, ["my_sonar_secret"]) as {
      name: string;
      message: string;
      stack: string;
    };
    assert.equal(redactedErr.name, "Error");
    assert.equal(redactedErr.message.includes("ghp_1234567890abcdef1234"), false);
    assert.equal(redactedErr.message.includes("my_sonar_secret"), false);
    assert.equal(redactedErr.stack.includes("my_sonar_secret"), false);
    assert.equal(redactedErr.stack.includes("sqa_1234567890abcdef1234"), false);

    const circular: Record<string, unknown> = { token: "sqb_1234567890abcdef1234" };
    circular.self = circular;
    const redactedCircular = redactValue(circular) as Record<string, unknown>;
    assert.equal(redactedCircular.token, "[REDACTED]");
    assert.equal(redactedCircular.self, "[Circular]");

    for (const prefix of ["sqp_", "squ_", "sqa_", "sqb_"]) {
      assert.equal(redactString(`tok ${prefix}1234567890abcdef1234`), "tok [REDACTED]");
    }

    assert.equal(
      redactString("remote https://x-access-token:mysecret123@github.com/org/repo.git"),
      "remote [REDACTED]github.com/org/repo.git"
    );
    assert.equal(
      redactString("token ghp_1234567890abcdef1234 and secret_val", ["secret_val"]),
      "token [REDACTED] and [REDACTED]"
    );
    assert.deepEqual(
      redactValue({ auth: "Bearer abcdef1234567890" }),
      { auth: "Bearer [REDACTED]" }
    );

    recordIssueAndTask(db, {
      issueId: "iss_sec",
      taskId: "tsk_sec",
      runId: "run_sec",
      fingerprint: "fp_sec",
      source: "SONAR",
      severity: "MAJOR",
      title: "Leak custom_gh_secret in title",
      details: { token: "ghp_1234567890abcdef1234", raw: "my_sonar_secret" },
      priorityScore: 80,
      branchName: "reponightmare/run_sec/tsk_sec",
      secretsToRedact: secrets,
    });

    saveCheckpoint(db, {
      runId: "run_sec",
      taskId: "tsk_sec",
      stepName: "TIRION_DONE",
      nextStatus: "VERIFYING",
      state: { authHeader: "Bearer supersecrettoken12345", extra: "custom_gh_secret" },
      secretsToRedact: secrets,
    });

    const issueRow = db
      .prepare("SELECT title, details_json FROM issues WHERE id = 'iss_sec'")
      .get() as { title: string; details_json: string };
    assert.equal(issueRow.title.includes("custom_gh_secret"), false);
    assert.equal(issueRow.details_json.includes("ghp_1234567890abcdef1234"), false);
    assert.equal(issueRow.details_json.includes("my_sonar_secret"), false);

    const cp = getLatestCheckpoint(db, "tsk_sec");
    assert.equal(cp?.stateJson.includes("supersecrettoken12345"), false);
    assert.equal(cp?.stateJson.includes("custom_gh_secret"), false);

    const logger = createStructuredLogger({
      db,
      runId: "run_sec",
      logDir: tmpDir,
      secretsToRedact: secrets,
    });

    logger.log("DAEMON", "INFO", "Using my_sonar_secret", {
      taskId: "tsk_sec",
      meta: { header: "Basic dXNlcjpwYXNzd29yZDEyMw==" },
    });

    const jsonl = fs.readFileSync(path.join(tmpDir, "run_sec.jsonl"), "utf8");
    assert.equal(jsonl.includes("my_sonar_secret"), false);
    assert.equal(jsonl.includes("dXNlcjpwYXNzd29yZDEyMw=="), false);

    const logRow = db
      .prepare("SELECT message, meta_json FROM execution_logs WHERE run_id = 'run_sec'")
      .get() as { message: string; meta_json: string };
    assert.equal(logRow.message, "Using [REDACTED]");
    assert.equal(logRow.meta_json.includes("Basic [REDACTED]"), true);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cross-run deduplication, PK collision error, FK enforcement, and checkpoint rollback", () => {
  const db = openAppDatabase(":memory:");
  try {
    const idxRow = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_run_status_prio'`
      )
      .get() as { name: string } | undefined;
    assert.equal(idxRow?.name, "idx_tasks_run_status_prio");

    createRun(db, {
      id: "run_a",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    createRun(db, {
      id: "run_b",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T06:00:00.000Z",
      deadlineAt: "2026-12-17T12:00:00.000Z",
    });

    // Cross-run deduplication allows same fingerprint in different runs
    const runA = recordIssueAndTask(db, {
      issueId: "iss_a",
      taskId: "tsk_a",
      runId: "run_a",
      fingerprint: "shared_fp",
      source: "SONAR",
      severity: "MAJOR",
      title: "Shared issue",
      details: {},
      priorityScore: 50,
      branchName: "reponightmare/run_a/tsk_a",
    });
    const runB = recordIssueAndTask(db, {
      issueId: "iss_b",
      taskId: "tsk_b",
      runId: "run_b",
      fingerprint: "shared_fp",
      source: "SONAR",
      severity: "MAJOR",
      title: "Shared issue",
      details: {},
      priorityScore: 50,
      branchName: "reponightmare/run_b/tsk_b",
    });
    assert.equal(runA.inserted, true);
    assert.equal(runB.inserted, true);
    assert.notEqual(runA.idempotencyKey, runB.idempotencyKey);

    // Unrelated PK collision on issues.id with a different fingerprint must throw
    assert.throws(() => {
      recordIssueAndTask(db, {
        issueId: "iss_a",
        taskId: "tsk_pk_col",
        runId: "run_a",
        fingerprint: "different_fp",
        source: "SONAR",
        severity: "MAJOR",
        title: "PK collision",
        details: {},
        priorityScore: 50,
        branchName: "reponightmare/run_a/tsk_pk_col",
      });
    }, /UNIQUE constraint failed: issues\.id/);

    // Foreign-key enforcement for invalid run_id
    assert.throws(() => {
      recordIssueAndTask(db, {
        issueId: "iss_fk",
        taskId: "tsk_fk",
        runId: "nonexistent_run",
        fingerprint: "fp_fk",
        source: "TEST",
        severity: "CRITICAL",
        title: "FK test",
        details: {},
        priorityScore: 10,
        branchName: "reponightmare/none/tsk_fk",
      });
    }, /FOREIGN KEY constraint failed/);

    // Checkpoint rollback leaves task status and last_commit_sha unchanged on insert failure
    db.exec(`
      CREATE TRIGGER fail_cp_insert BEFORE INSERT ON checkpoints
      BEGIN
        SELECT RAISE(ABORT, 'simulated checkpoint failure');
      END;
    `);

    assert.throws(() => {
      saveCheckpoint(db, {
        runId: "run_a",
        taskId: "tsk_a",
        stepName: "TIRION_DONE",
        nextStatus: "VERIFYING",
        state: { ok: true },
        lastCommitSha: "should_rollback",
      });
    }, /simulated checkpoint failure/);

    const taskRow = db
      .prepare("SELECT status, last_commit_sha FROM tasks WHERE id = 'tsk_a'")
      .get() as { status: string; last_commit_sha: string | null };
    assert.equal(taskRow.status, "PENDING");
    assert.equal(taskRow.last_commit_sha, null);
    assert.equal(getLatestCheckpoint(db, "tsk_a"), null);

    // Task PK collision (different fingerprint/idempotency_key, same taskId) must throw
    assert.throws(() => {
      recordIssueAndTask(db, {
        issueId: "iss_new_for_pk_col",
        taskId: "tsk_a",
        runId: "run_a",
        fingerprint: "unique_fp_for_task_pk_col",
        source: "SONAR",
        severity: "MAJOR",
        title: "Task PK collision",
        details: {},
        priorityScore: 50,
        branchName: "reponightmare/run_a/tsk_a",
      });
    }, /UNIQUE constraint failed: tasks\.id/);

    // Duplicate idempotency_key on tasks is ignored and returns inserted: false
    const dupIdem = recordIssueAndTask(db, {
      issueId: "iss_dup_idem",
      taskId: "tsk_dup_idem",
      runId: "run_a",
      fingerprint: "shared_fp",
      source: "SONAR",
      severity: "MAJOR",
      title: "Shared issue",
      details: {},
      priorityScore: 50,
      branchName: "reponightmare/run_a/tsk_dup_idem",
    });
    assert.equal(dupIdem.inserted, false);
  } finally {
    db.close();
  }
});

test("logger preserves JSONL fallback and warns to stderr without throwing when SQLite insert fails", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-log-err-"));
  const db = openAppDatabase(":memory:");
  const secrets = ["secret_in_err_msg"];
  const stderrChunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);

  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    // No run row for 'missing_run_for_log' -> SQLite FK constraint will fail on insert
    const logger = createStructuredLogger({
      db,
      runId: "missing_run_for_log",
      logDir: tmpDir,
      secretsToRedact: secrets,
    });

    assert.doesNotThrow(() => {
      logger.log("DAEMON", "ERROR", "Error with secret_in_err_msg", {
        meta: { token: "ghp_1234567890abcdef1234" },
      });
    });

    const jsonl = fs.readFileSync(path.join(tmpDir, "missing_run_for_log.jsonl"), "utf8");
    assert.equal(jsonl.includes("Error with [REDACTED]"), true);
    assert.equal(jsonl.includes("secret_in_err_msg"), false);
    assert.equal(jsonl.includes("ghp_1234567890abcdef1234"), false);

    const stderrText = stderrChunks.join("");
    assert.equal(stderrText.includes("SQLite log insert failed:"), true);
    assert.equal(stderrText.includes("secret_in_err_msg"), false);
  } finally {
    process.stderr.write = origWrite;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
