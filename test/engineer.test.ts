import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createEngineerAgent,
  ENGINEER_AGENT_NAME,
  runEngineer,
} from "../src/agents/engineer.js";
import { runPlanner } from "../src/agents/planner.js";
import { openAppDatabase } from "../src/db/connection.js";
import {
  createRun,
  getLatestCheckpoint,
  recordIssueAndTask,
} from "../src/db/checkpoints.js";
import { assertSafeTaskBranch, ensureTaskWorktree } from "../src/engineer/gitWorktree.js";
import {
  buildTirionArgs,
  createChildProcessTirionExecutor,
} from "../src/engineer/tirionRunner.js";
import { createStructuredLogger } from "../src/logging/logger.js";

function initGitRepo(): { repoDir: string; baselineSha: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-eng-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "// TODO: fix me\nexport const x = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "initial commit"], { stdio: "ignore" });
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  return { repoDir, baselineSha };
}

test("Engineer agent is read-only metadata wrapper and branch guard protects default branch", () => {
  const eng = createEngineerAgent();
  assert.equal(eng.spec.name, ENGINEER_AGENT_NAME);
  assert.deepEqual(eng.tools, []);
  assert.equal(eng.spec.sandbox?.mode, "none");

  assert.throws(() => assertSafeTaskBranch("main", "main"), /protected branch/);
  assert.throws(() => assertSafeTaskBranch("master", "main"), /protected branch/);
  assert.throws(() => assertSafeTaskBranch("feature/foo", "main"), /reponightmare\//);
  assert.doesNotThrow(() => assertSafeTaskBranch("reponightmare/run_1/tsk_1", "main"));

  const args = buildTirionArgs({
    worktreePath: "/tmp/wt",
    prompt: "Fix TODO",
    timeoutSeconds: 60,
  });
  assert.ok(args.includes("--prompt-permission-mode"));
  assert.ok(args.includes("fail-on-ask"));
  assert.ok(args.includes("--no-subagents"));
  assert.ok(args.includes("result-json"));
});

test("runEngineer enforces HIGH-risk approval, isolates worktree, commits fix, redacts secrets, and recovers idempotently", async () => {
  const { repoDir, baselineSha } = initGitRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-eng-log-"));
  const db = openAppDatabase(":memory:");
  const secrets = ["ghp_secret_engineer_1234567890"];

  try {
    createRun(db, {
      id: "run_eng_1",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    // 1 LOW-risk TODO task and 1 HIGH-risk secret task
    recordIssueAndTask(db, {
      issueId: "iss_low",
      taskId: "tsk_low",
      runId: "run_eng_1",
      fingerprint: "fp_low",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Resolve TODO in app.ts",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "todo" },
      priorityScore: 30,
      branchName: "reponightmare/run_eng_1/tsk_low",
    });

    recordIssueAndTask(db, {
      issueId: "iss_high",
      taskId: "tsk_high",
      runId: "run_eng_1",
      fingerprint: "fp_high",
      source: "STATIC_AUDIT",
      severity: "CRITICAL",
      title: "Rotate secret",
      details: { file: "src/app.ts", line: 2, category: "HARDCODED_SECRET", explanation: "secret" },
      priorityScore: 95,
      branchName: "reponightmare/run_eng_1/tsk_high",
    });

    await runPlanner({ db, runId: "run_eng_1" });

    const logger = createStructuredLogger({
      db,
      runId: "run_eng_1",
      logDir,
      secretsToRedact: secrets,
    });

    let tirionCalls = 0;
    const summary1 = await runEngineer({
      db,
      runId: "run_eng_1",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      logger,
      secretsToRedact: secrets,
      executor: async ({ worktreePath }) => {
        tirionCalls++;
        // Simulate Tirion editing inside isolated worktree only
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const x = 2;\n", "utf8");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ outcome: "success", tokenLeak: "ghp_secret_engineer_1234567890" }),
          stderr: "stderr ghp_secret_engineer_1234567890",
          durationMs: 25,
          timedOut: false,
        };
      },
    });

    assert.equal(tirionCalls, 1);
    assert.equal(summary1.skippedBlocked, 1);
    assert.equal(summary1.failed, 0);

    const lowOutcome = summary1.executed.find((e) => e.taskId === "tsk_low");
    const highOutcome = summary1.executed.find((e) => e.taskId === "tsk_high");
    assert.equal(lowOutcome?.status, "VERIFYING");
    assert.ok(lowOutcome?.commitSha);
    assert.notEqual(lowOutcome?.commitSha, baselineSha);
    assert.equal(highOutcome?.status, "SKIPPED_BLOCKED");

    // Original repository main branch and working tree must remain completely untouched
    const mainShaAfter = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.equal(mainShaAfter, baselineSha);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src", "app.ts"), "utf8"),
      "// TODO: fix me\nexport const x = 1;\n"
    );

    // Check secret redaction in tirion_invocations
    const invRow = db
      .prepare("SELECT stdout_json, stderr_log FROM tirion_invocations WHERE task_id = 'tsk_low'")
      .get() as { stdout_json: string; stderr_log: string };
    assert.equal(invRow.stdout_json.includes("ghp_secret_engineer_1234567890"), false);
    assert.equal(invRow.stderr_log.includes("ghp_secret_engineer_1234567890"), false);

    // Checkpoint is TIRION_DONE
    assert.equal(getLatestCheckpoint(db, "tsk_low")?.stepName, "TIRION_DONE");

    // Re-running Engineer resumes without re-running Tirion on tsk_low and still skips tsk_high
    const summary2 = await runEngineer({
      db,
      runId: "run_eng_1",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async () => {
        tirionCalls++;
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 1, timedOut: false };
      },
    });
    assert.equal(tirionCalls, 1);
    assert.equal(summary2.resumed, 1);
    assert.equal(summary2.skippedBlocked, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test("failed task recovery skips FAILED tasks by default and supports idempotent explicit retry", async () => {
  const { repoDir, baselineSha } = initGitRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-wt-fail-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_fail",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_f1",
      taskId: "tsk_f1",
      runId: "run_fail",
      fingerprint: "fp_f1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fail test",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "todo" },
      priorityScore: 30,
      branchName: "reponightmare/run_fail/tsk_f1",
    });
    await runPlanner({ db, runId: "run_fail" });

    // Initial failure sets tasks.status = 'FAILED'
    let calls = 0;
    const failSummary = await runEngineer({
      db,
      runId: "run_fail",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async () => {
        calls++;
        return { exitCode: 1, stdout: "", stderr: "boom", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(calls, 1);
    assert.equal(failSummary.failed, 1);
    const taskRow = db.prepare("SELECT status, retry_count FROM tasks WHERE id = 'tsk_f1'").get() as {
      status: string;
      retry_count: number;
    };
    assert.equal(taskRow.status, "FAILED");
    assert.equal(taskRow.retry_count, 0);

    // Subsequent runEngineer without retryFailedTaskIds must NOT re-execute FAILED task
    const skipSummary = await runEngineer({
      db,
      runId: "run_fail",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async () => {
        calls++;
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(calls, 1);
    assert.equal(skipSummary.skippedBlocked, 1);

    // Explicit retry executes once, increments retry_count, and reaches VERIFYING
    const retrySummary = await runEngineer({
      db,
      runId: "run_fail",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      retryFailedTaskIds: new Set(["tsk_f1"]),
      executor: async ({ worktreePath }) => {
        calls++;
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const x = 3;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(calls, 2);
    assert.equal(retrySummary.executed[0]?.status, "VERIFYING");

    const retriedRow = db.prepare("SELECT status, retry_count FROM tasks WHERE id = 'tsk_f1'").get() as {
      status: string;
      retry_count: number;
    };
    assert.equal(retriedRow.status, "VERIFYING");
    assert.equal(retriedRow.retry_count, 1);

    // Re-running with the same retryFailedTaskIds is idempotent (resumes from TIRION_DONE, retry_count stays 1)
    const idempotentSummary = await runEngineer({
      db,
      runId: "run_fail",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      retryFailedTaskIds: new Set(["tsk_f1"]),
      executor: async () => {
        calls++;
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(calls, 2);
    assert.equal(idempotentSummary.resumed, 1);
    const afterRow = db.prepare("SELECT retry_count FROM tasks WHERE id = 'tsk_f1'").get() as {
      retry_count: number;
    };
    assert.equal(afterRow.retry_count, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("runEngineer enforces prerequisite dependencies on both failure and success", async () => {
  const { repoDir, baselineSha } = initGitRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-wt-deps-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_deps",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    // MISSING_TESTS (order 1) is a prerequisite for TODO_FIXME (order 2)
    recordIssueAndTask(db, {
      issueId: "iss_dep_tests",
      taskId: "tsk_dep_tests",
      runId: "run_deps",
      fingerprint: "fp_dep_tests",
      source: "TEST",
      severity: "MAJOR",
      title: "Add tests",
      details: { file: ".", line: 1, category: "MISSING_TESTS", explanation: "tests" },
      priorityScore: 75,
      branchName: "reponightmare/run_deps/tsk_dep_tests",
    });
    recordIssueAndTask(db, {
      issueId: "iss_dep_todo",
      taskId: "tsk_dep_todo",
      runId: "run_deps",
      fingerprint: "fp_dep_todo",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "todo" },
      priorityScore: 30,
      branchName: "reponightmare/run_deps/tsk_dep_todo",
    });

    await runPlanner({ db, runId: "run_deps" });

    // 1. Prerequisite fails -> dependent task must be BLOCKED & skipped
    const executedIds: string[] = [];
    const failDepRun = await runEngineer({
      db,
      runId: "run_deps",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ prompt }) => {
        executedIds.push(prompt.includes("tsk_dep_tests") ? "tsk_dep_tests" : "tsk_dep_todo");
        return { exitCode: 1, stdout: "", stderr: "failed", durationMs: 5, timedOut: false };
      },
    });
    assert.deepEqual(executedIds, ["tsk_dep_tests"]);
    assert.equal(failDepRun.failed, 1);
    assert.equal(failDepRun.skippedBlocked, 1);
    const todoRowBlocked = db
      .prepare("SELECT status FROM tasks WHERE id = 'tsk_dep_todo'")
      .get() as { status: string };
    assert.equal(todoRowBlocked.status, "BLOCKED");

    // 2. Unblock & retry prerequisite successfully -> dependent task now executes
    db.prepare("UPDATE tasks SET status = 'PENDING' WHERE id = 'tsk_dep_todo'").run();
    const successDepRun = await runEngineer({
      db,
      runId: "run_deps",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      retryFailedTaskIds: new Set(["tsk_dep_tests"]),
      executor: async ({ worktreePath, prompt }) => {
        const id = prompt.includes("tsk_dep_tests") ? "tsk_dep_tests" : "tsk_dep_todo";
        executedIds.push(id);
        fs.writeFileSync(path.join(worktreePath, `${id}.txt`), "ok", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.deepEqual(executedIds, ["tsk_dep_tests", "tsk_dep_tests", "tsk_dep_todo"]);
    assert.equal(successDepRun.failed, 0);
    assert.equal(successDepRun.skippedBlocked, 0);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("ensureTaskWorktree recovers partial/empty worktree directories without touching unrelated dirs", () => {
  const { repoDir, baselineSha } = initGitRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-wt-partial-"));

  try {
    const partialDir = path.join(wtBase, "run_p", "tsk_p");
    const unrelatedDir = path.join(wtBase, "unrelated-user-dir");
    fs.mkdirSync(partialDir, { recursive: true });
    fs.writeFileSync(path.join(partialDir, "partial.tmp"), "leftover", "utf8");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedDir, "keep.txt"), "important", "utf8");

    const wt = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_p",
      taskId: "tsk_p",
      branchName: "reponightmare/run_p/tsk_p",
      defaultBranch: "main",
      baselineSha,
    });

    assert.equal(wt.reusedExisting, false);
    assert.equal(fs.existsSync(path.join(wt.worktreePath, ".git")), true);
    assert.equal(fs.existsSync(path.join(wt.worktreePath, "partial.tmp")), false);
    assert.equal(fs.readFileSync(path.join(unrelatedDir, "keep.txt"), "utf8"), "important");
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("createChildProcessTirionExecutor terminates descendant processes holding stdio pipes open", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-tirion-to-"));
  const fakeBin = path.join(tmpDir, "fake-tirion.sh");
  // Spawn a background descendant that inherits stdout/stderr and sleeps 10s
  fs.writeFileSync(fakeBin, "#!/bin/sh\nsleep 10 &\nwait\n", { mode: 0o755 });

  try {
    const exec = createChildProcessTirionExecutor(fakeBin);
    const started = Date.now();
    const res = await exec({
      worktreePath: tmpDir,
      prompt: "hang",
      timeoutSeconds: 0.2,
      secretsToRedact: [],
    });
    const elapsed = Date.now() - started;
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 143);
    assert.ok(elapsed < 3000, `Expected fast process-group termination, took ${elapsed}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
