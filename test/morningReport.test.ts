import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureAuditorSchema } from "../src/auditor/schema.js";
import { createRun, recordIssueAndTask } from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import { ensureFreePlanMigrations } from "../src/db/migrations.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import {
  ensureOrchestrationSchema,
  ensurePatrolSchema,
  finalizeOrchestrationRun,
  finalizePatrolSession,
  recordPatrolCycle,
  recoverStalePatrolSession,
  saveOrchestrationStage,
  startOrResumeOrchestrationRun,
  startOrResumePatrolSession,
} from "../src/orchestrator/schema.js";
import { ensurePlannerSchema } from "../src/planner/schema.js";
import {
  buildMorningReport,
  generateMorningReport,
} from "../src/report/morningReport.js";

test("Morning report: completed patrol with multiple PRs, Sonar gates, active/idle timing, and idempotent regeneration", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rep-comp-"));
  const db = openAppDatabase(":memory:");

  try {
    ensurePlannerSchema(db);
    ensureAuditorSchema(db);
    ensureFreePlanMigrations(db);
    ensureOrchestrationSchema(db);
    ensurePatrolSchema(db);

    createRun(db, {
      id: "run_rep_1",
      repoOwner: "crazy-coder-neel",
      repoName: "reponightmare",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    startOrResumePatrolSession(db, {
      runId: "run_rep_1",
      scanIntervalMs: 600_000,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
      ownerId: "p1",
    });
    // Cycle 1: 5000ms active, 600_000ms idle
    recordPatrolCycle(db, {
      runId: "run_rep_1",
      cycleNumber: 1,
      outcome: "WORK_EXECUTED",
      newFindingsCount: 2,
      tasksProcessed: 2,
      idleMs: 600_000,
      expectedOwnerId: "p1",
      startedAt: "2026-12-17T00:00:00.000Z",
      endedAt: "2026-12-17T00:00:05.000Z",
    });
    // Cycle 2: 2000ms active, 300_000ms idle
    recordPatrolCycle(db, {
      runId: "run_rep_1",
      cycleNumber: 2,
      outcome: "IDLE",
      newFindingsCount: 0,
      tasksProcessed: 0,
      idleMs: 300_000,
      expectedOwnerId: "p1",
      startedAt: "2026-12-17T00:10:05.000Z",
      endedAt: "2026-12-17T00:10:07.000Z",
    });
    finalizePatrolSession(db, {
      runId: "run_rep_1",
      status: "COMPLETED",
      endedAt: "2026-12-17T06:00:00.000Z",
      expectedOwnerId: "p1",
    });

    recordIssueAndTask(db, {
      issueId: "iss_1",
      taskId: "tsk_1",
      runId: "run_rep_1",
      fingerprint: "fp_1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { category: "TODO_FIXME" },
      priorityScore: 40,
      branchName: "reponightmare/run_rep_1/tsk_1",
    });
    recordIssueAndTask(db, {
      issueId: "iss_2",
      taskId: "tsk_2",
      runId: "run_rep_1",
      fingerprint: "fp_2",
      source: "STATIC_AUDIT",
      severity: "CRITICAL",
      title: "Secret exposure",
      details: { category: "HARDCODED_SECRET" },
      priorityScore: 95,
      branchName: "reponightmare/run_rep_1/tsk_2",
    });

    db.prepare(`UPDATE tasks SET status = 'PR_OPENED', last_commit_sha = 'sha_1' WHERE id = 'tsk_1'`).run();
    db.prepare(`UPDATE tasks SET status = 'BLOCKED' WHERE id = 'tsk_2'`).run();

    db.prepare(
      `INSERT INTO task_plans (id, run_id, task_id, plan_key, finding_ids_json, priority_score, risk_level, approval_status, execution_order, dependencies_json, required_verification_json, rationale, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "tp_2",
      "run_rep_1",
      "tsk_2",
      "pk_2",
      '["iss_2"]',
      95,
      "HIGH",
      "HUMAN_APPROVAL_REQUIRED",
      1,
      "[]",
      "[]",
      "Requires human review",
      "2026-12-17T00:00:01.000Z",
      "2026-12-17T00:00:01.000Z"
    );

    db.prepare(
      `INSERT INTO pull_requests (id, task_id, pr_number, pr_url, branch_name, head_sha, is_draft, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "pr_1",
      "tsk_1",
      10,
      "https://github.com/crazy-coder-neel/reponightmare/pull/10",
      "reponightmare/run_rep_1/tsk_1",
      "sha_1",
      0,
      "2026-12-17T00:00:04.000Z"
    );
    db.prepare(
      `INSERT INTO pull_requests (id, task_id, pr_number, pr_url, branch_name, head_sha, is_draft, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "pr_2",
      "tsk_2",
      11,
      "https://github.com/crazy-coder-neel/reponightmare/pull/11",
      "reponightmare/run_rep_1/tsk_2",
      "sha_2",
      1,
      "2026-12-17T00:00:05.000Z"
    );

    db.prepare(
      `INSERT INTO sonar_analyses (id, run_id, task_id, commit_sha, project_key, branch_name, pr_number, ce_task_id, analysis_id, gate_status, conditions_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "sa_1",
      "run_rep_1",
      "tsk_1",
      "sha_1",
      "crazy-coder-neel_reponightmare",
      "reponightmare/run_rep_1/tsk_1",
      10,
      "ce_1",
      "ana_1",
      "OK",
      "[]",
      "2026-12-17T00:00:03.000Z"
    );

    const gen1 = generateMorningReport({ db, runId: "run_rep_1", outputDir: outDir });
    const gen2 = generateMorningReport({ db, runId: "run_rep_1", outputDir: outDir });

    assert.equal(gen1.report.patrol.repository, "crazy-coder-neel/reponightmare");
    assert.equal(gen1.report.patrol.finalStatus, "COMPLETED");
    assert.equal(gen1.report.patrol.scanCycles, 2);
    assert.equal(gen1.report.patrol.activeExecutionMs, 7000);
    assert.equal(gen1.report.patrol.genuineIdleMs, 900_000);
    assert.equal(gen1.report.patrol.actualDurationMs, 6 * 60 * 60 * 1000);

    assert.equal(gen1.report.findings.totalFindings, 2);
    assert.equal(gen1.report.findings.bySeverity.MINOR, 1);
    assert.equal(gen1.report.findings.bySeverity.CRITICAL, 1);
    assert.equal(gen1.report.findings.byCategory.TODO_FIXME, 1);
    assert.equal(gen1.report.findings.byCategory.HARDCODED_SECRET, 1);
    assert.equal(gen1.report.findings.tasksCompleted, 1);
    assert.equal(gen1.report.findings.tasksBlocked, 1);
    assert.deepEqual(gen1.report.humanAttention.highRiskAwaitingApproval, ["tsk_2"]);

    assert.equal(gen1.report.github.totalPullRequests, 2);
    assert.equal(gen1.report.github.readyPullRequests, 1);
    assert.equal(gen1.report.github.draftPullRequests, 1);
    assert.equal(gen1.report.sonar.passed, 1);

    assert.ok(fs.existsSync(gen1.markdownPath));
    assert.ok(fs.existsSync(gen1.jsonPath));
    assert.ok(gen2.markdown.includes("PR #10"));
    assert.ok(gen2.markdown.includes("PR #11"));

    // Idempotent regeneration does not alter historical execution records
    const cycleCount = (
      db.prepare(`SELECT COUNT(*) AS c FROM patrol_cycles WHERE run_id = 'run_rep_1'`).get() as {
        c: number;
      }
    ).c;
    assert.equal(cycleCount, 2);
  } finally {
    db.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("Morning report: handles failed/recovered patrols, missing/unknown Sonar gates, empty runs, and secret redaction", () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rep-log-"));
  const db = openAppDatabase(":memory:");

  try {
    ensurePlannerSchema(db);
    ensureAuditorSchema(db);
    ensureFreePlanMigrations(db);
    ensureOrchestrationSchema(db);
    ensurePatrolSchema(db);

    const secret = "ghp_morning_report_secret_987654321";

    // 1. Empty patrol -> unavailable fields clearly labeled
    const empty = buildMorningReport({ db, runId: "nonexistent_run" });
    assert.equal(empty.patrol.repository, "UNAVAILABLE");
    assert.equal(empty.patrol.finalStatus, "UNAVAILABLE");
    assert.equal(empty.patrol.actualDurationMs, null);
    assert.equal(empty.findings.totalFindings, 0);
    assert.equal(empty.sonar.passed, 0);

    // 2. Failed & recovered patrol with missing Sonar, UNKNOWN Sonar, failed audit, ownership loss, and secrets
    createRun(db, {
      id: "run_rep_fail",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "def456",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    startOrResumePatrolSession(db, {
      runId: "run_rep_fail",
      scanIntervalMs: 600_000,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
      ownerId: "p_dead",
      ownerPid: 999997,
      leaseDurationMs: 100,
    });
    recoverStalePatrolSession(db, {
      runId: "run_rep_fail",
      nowMs: Date.now() + 60_000,
      isPidAlive: () => false,
    });

    startOrResumeOrchestrationRun(db, {
      runId: "run_rep_fail",
      omegaWorkflowId: "w",
      startedAt: "2026-12-17T00:00:00.000Z",
      ownerId: "o1",
    });
    saveOrchestrationStage(db, {
      runId: "run_rep_fail",
      stageName: "LOCAL_AUDIT",
      status: "FAILED",
      attempts: 2,
      expectedOwnerId: "o1",
      errorMessage: `Audit failed with ${secret}`,
      secretsToRedact: [],
    });
    finalizeOrchestrationRun(db, {
      runId: "run_rep_fail",
      status: "FAILED",
      expectedOwnerId: "o1",
      errorMessage: `Run failed ${secret}`,
      secretsToRedact: [],
    });

    const logger = createStructuredLogger({
      db,
      runId: "run_rep_fail",
      logDir,
      secretsToRedact: [],
    });
    logger.log("DAEMON", "ERROR", `Lost orchestration lease ownership for run_rep_fail (${secret})`);

    recordIssueAndTask(db, {
      issueId: "iss_f1",
      taskId: "tsk_f1",
      runId: "run_rep_fail",
      fingerprint: "fp_f1",
      source: "STATIC_AUDIT",
      severity: "MAJOR",
      title: "Fix bug",
      details: {},
      priorityScore: 50,
      branchName: "reponightmare/run_rep_fail/tsk_f1",
    });
    recordIssueAndTask(db, {
      issueId: "iss_f2",
      taskId: "tsk_f2",
      runId: "run_rep_fail",
      fingerprint: "fp_f2",
      source: "STATIC_AUDIT",
      severity: "MAJOR",
      title: "Fix bug 2",
      details: {},
      priorityScore: 50,
      branchName: "reponightmare/run_rep_fail/tsk_f2",
    });
    db.prepare(`UPDATE tasks SET status = 'VERIFYING', retry_count = 2, last_commit_sha = 's1' WHERE id = 'tsk_f1'`).run();
    db.prepare(`UPDATE tasks SET status = 'FAILED', last_commit_sha = 's2' WHERE id = 'tsk_f2'`).run();

    db.prepare(
      `INSERT INTO audit_reports (id, run_id, task_id, commit_sha, decision, changed_files_json, checks_json, failure_reasons_json, explanation, audited_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "aud_1",
      "run_rep_fail",
      "tsk_f2",
      "s2",
      "FAILED",
      "[]",
      "[]",
      JSON.stringify([`Test failed ${secret}`]),
      "failed",
      "2026-12-17T00:01:00.000Z"
    );

    db.prepare(
      `INSERT INTO sonar_analyses (id, run_id, task_id, commit_sha, project_key, branch_name, pr_number, ce_task_id, analysis_id, gate_status, conditions_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "sa_warn",
      "run_rep_fail",
      "tsk_f2",
      "s2",
      "org_repo",
      "b2",
      2,
      "ce_w",
      "ana_w",
      "WARN",
      "[]",
      "2026-12-17T00:02:00.000Z"
    );

    const failRep = buildMorningReport({
      db,
      runId: "run_rep_fail",
      secretsToRedact: [secret],
    });

    assert.equal(failRep.sonar.passed, 0);
    assert.equal(failRep.sonar.notRun, 1); // tsk_f1 VERIFYING with no Sonar row
    assert.equal(failRep.sonar.unknown, 1); // tsk_f2 with WARN
    assert.equal(failRep.reliability.patrolRecoveryCount, 1);
    assert.equal(failRep.reliability.totalTaskRetries, 2);
    assert.equal(failRep.reliability.stageRetries, 1);
    assert.equal(failRep.reliability.failedStages.length, 1);
    assert.equal(failRep.reliability.ownershipLossEvents.length, 1);
    assert.equal(failRep.humanAttention.failedAudits.length, 1);
    assert.equal(failRep.humanAttention.failedOrMissingSonar.length, 2);
    assert.equal(failRep.humanAttention.manualInterventionTasks.length, 1);
    assert.equal(JSON.stringify(failRep).includes(secret), false);
  } finally {
    db.close();
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test("Morning report: enforces exact Sonar commit SHA match, rejects runId path traversal, and supports concurrent generation", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rep-sec-"));
  const db = openAppDatabase(":memory:");

  try {
    ensurePlannerSchema(db);
    ensureAuditorSchema(db);
    ensureFreePlanMigrations(db);
    ensureOrchestrationSchema(db);
    ensurePatrolSchema(db);

    createRun(db, {
      id: "run_sha_check",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "base1",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    recordIssueAndTask(db, {
      issueId: "iss_sha_ok",
      taskId: "tsk_sha_ok",
      runId: "run_sha_check",
      fingerprint: "fp_sha_ok",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Matching SHA",
      details: {},
      priorityScore: 20,
      branchName: "reponightmare/run_sha_check/tsk_sha_ok",
    });
    recordIssueAndTask(db, {
      issueId: "iss_sha_stale",
      taskId: "tsk_sha_stale",
      runId: "run_sha_check",
      fingerprint: "fp_sha_stale",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Stale SHA",
      details: {},
      priorityScore: 20,
      branchName: "reponightmare/run_sha_check/tsk_sha_stale",
    });

    db.prepare(`UPDATE tasks SET status = 'VERIFYING', last_commit_sha = 'sha_new_ok' WHERE id = 'tsk_sha_ok'`).run();
    db.prepare(`UPDATE tasks SET status = 'VERIFYING', last_commit_sha = 'sha_new_2' WHERE id = 'tsk_sha_stale'`).run();

    // tsk_sha_ok has OK for exact matching commit_sha 'sha_new_ok'
    db.prepare(
      `INSERT INTO sonar_analyses (id, run_id, task_id, commit_sha, project_key, branch_name, pr_number, ce_task_id, analysis_id, gate_status, conditions_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("sa_match", "run_sha_check", "tsk_sha_ok", "sha_new_ok", "org_repo", "b1", 1, "ce1", "ana1", "OK", "[]", "2026-12-17T00:01:00.000Z");

    // tsk_sha_stale has OK only for OLD commit_sha 'sha_old_1', NOT for current 'sha_new_2'
    db.prepare(
      `INSERT INTO sonar_analyses (id, run_id, task_id, commit_sha, project_key, branch_name, pr_number, ce_task_id, analysis_id, gate_status, conditions_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("sa_old", "run_sha_check", "tsk_sha_stale", "sha_old_1", "org_repo", "b2", 2, "ce2", "ana2", "OK", "[]", "2026-12-17T00:01:00.000Z");

    const rep = buildMorningReport({ db, runId: "run_sha_check" });
    assert.equal(rep.sonar.passed, 1);
    assert.equal(rep.sonar.notRun, 1);
    assert.equal(rep.sonar.analyses.find((a) => a.taskId === "tsk_sha_ok")?.status, "PASSED");
    assert.equal(rep.sonar.analyses.find((a) => a.taskId === "tsk_sha_stale")?.status, "NOT_RUN");
    assert.deepEqual(rep.humanAttention.failedOrMissingSonar, [
      { taskId: "tsk_sha_stale", status: "NOT_RUN" },
    ]);

    // 2. Path traversal attempts in runId are rejected
    for (const badRunId of ["../escape", "../../etc", "a/b", "a\\b", ".", "..", ""]) {
      assert.throws(
        () => generateMorningReport({ db, runId: badRunId, dataDir }),
        /Invalid runId|escapes runs root/
      );
    }

    // 3. Same-process parallel generateMorningReport() calls complete without temp-file collisions
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve().then(() =>
          generateMorningReport({ db, runId: "run_sha_check", dataDir })
        )
      )
    );
    assert.equal(results.length, 8);
    const runOutDir = path.join(dataDir, "runs", "run_sha_check");
    const files = fs.readdirSync(runOutDir).sort();
    assert.deepEqual(files, ["morning-report.json", "morning-report.md"]);
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
