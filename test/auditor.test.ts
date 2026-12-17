import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import {
  AUDITOR_AGENT_NAME,
  createAuditorAgent,
  runAuditor,
} from "../src/agents/auditor.js";
import { runEngineer } from "../src/agents/engineer.js";
import { runPlanner } from "../src/agents/planner.js";
import {
  createRun,
  getLatestCheckpoint,
  recordIssueAndTask,
  saveCheckpoint,
} from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import { createStructuredLogger } from "../src/logging/logger.js";

function initRepo(): { repoDir: string; baselineSha: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "// TODO: fix\nexport const v = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  return { repoDir, baselineSha };
}

test("Auditor agent is strictly read-only", () => {
  const aud = createAuditorAgent();
  assert.equal(aud.spec.name, AUDITOR_AGENT_NAME);
  assert.deepEqual(aud.tools, []);
  assert.equal(aud.spec.sandbox?.mode, "none");
});

test("successful audit passes, persists TESTS_PASSED checkpoint, keeps original repo immutable, and is idempotent", async () => {
  const { repoDir, baselineSha } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-log-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_aud_ok",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_ok",
      taskId: "tsk_ok",
      runId: "run_aud_ok",
      fingerprint: "fp_ok",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "todo" },
      priorityScore: 30,
      branchName: "reponightmare/run_aud_ok/tsk_ok",
    });
    await runPlanner({ db, runId: "run_aud_ok" });
    await runEngineer({
      db,
      runId: "run_aud_ok",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 10, timedOut: false };
      },
    });

    const logger = createStructuredLogger({ db, runId: "run_aud_ok", logDir });
    const counterFile = path.join(logDir, "cmd-count.txt");
    const mockLlm = scriptedModel({
      id: "aud-llm",
      turns: ["All verification checks passed cleanly."],
    });

    const summary1 = await runAuditor({
      db,
      runId: "run_aud_ok",
      provider: mockLlm,
      logger,
      enforceAllowedFiles: true,
      commands: {
        build: {
          bin: process.execPath,
          args: ["-e", `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'b\\n')`],
        },
        typecheck: null,
        test: {
          bin: process.execPath,
          args: ["-e", `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 't\\n')`],
        },
      },
    });

    assert.equal(summary1.passed, 1);
    assert.equal(summary1.failed, 0);
    assert.equal(summary1.records[0]?.decision, "PASSED");
    assert.equal(summary1.records[0]?.explanation, "All verification checks passed cleanly.");
    assert.equal(getLatestCheckpoint(db, "tsk_ok")?.stepName, "TESTS_PASSED");

    // Original repository untouched
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src", "app.ts"), "utf8"),
      "// TODO: fix\nexport const v = 1;\n"
    );

    // Idempotency: second run does not re-execute commands or LLM
    const summary2 = await runAuditor({
      db,
      runId: "run_aud_ok",
      provider: mockLlm,
      commands: {
        build: { bin: process.execPath, args: ["-e", "process.exit(1)"] },
        typecheck: null,
        test: { bin: process.execPath, args: ["-e", "process.exit(1)"] },
      },
    });
    assert.equal(summary2.resumed, 1);
    assert.equal(summary2.passed, 1);
    assert.equal(summary2.records[0]?.resumedFromCheckpoint, true);
    assert.equal(fs.readFileSync(counterFile, "utf8"), "b\nt\n");
    assert.equal(mockLlm.calls, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test("failed build, failed tests, timeout, and secret redaction produce FAILED", async () => {
  const { repoDir, baselineSha } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-fail-"));
  const db = openAppDatabase(":memory:");
  const secrets = ["ghp_auditor_secret_1234567890"];

  try {
    const setupTask = async (runId: string, taskId: string, issueId: string, fp: string) => {
      createRun(db, {
        id: runId,
        repoOwner: "org",
        repoName: "repo",
        defaultBranch: "main",
        baselineSha,
        startedAt: "2026-12-17T00:00:00.000Z",
        deadlineAt: "2026-12-17T06:00:00.000Z",
      });
      recordIssueAndTask(db, {
        issueId,
        taskId,
        runId,
        fingerprint: fp,
        source: "STATIC_AUDIT",
        severity: "MINOR",
        title: "Fix",
        details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
        priorityScore: 30,
        branchName: `reponightmare/${runId}/${taskId}`,
      });
      await runPlanner({ db, runId });
      await runEngineer({
        db,
        runId,
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        executor: async ({ worktreePath }) => {
          fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
          return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
        },
      });
    };

    // 1. Failed build + secret redaction in stderr
    await setupTask("run_fb", "tsk_fb", "iss_fb", "fp_fb");
    const fb = await runAuditor({
      db,
      runId: "run_fb",
      secretsToRedact: secrets,
      commands: {
        build: {
          bin: process.execPath,
          args: ["-e", "console.error('leak ghp_auditor_secret_1234567890'); process.exit(2)"],
        },
        typecheck: null,
        test: null,
      },
    });
    assert.equal(fb.failed, 1);
    assert.equal(fb.records[0]?.decision, "FAILED");
    assert.equal(JSON.stringify(fb.records[0]).includes("ghp_auditor_secret_1234567890"), false);

    // 2. Failed tests
    await setupTask("run_ft", "tsk_ft", "iss_ft", "fp_ft");
    const ft = await runAuditor({
      db,
      runId: "run_ft",
      commands: {
        build: { bin: process.execPath, args: ["-e", "process.exit(0)"] },
        typecheck: null,
        test: { bin: process.execPath, args: ["-e", "process.exit(1)"] },
      },
    });
    assert.equal(ft.failed, 1);
    assert.equal(ft.records[0]?.decision, "FAILED");

    // 3. Command timeout
    await setupTask("run_to", "tsk_to", "iss_to", "fp_to");
    const to = await runAuditor({
      db,
      runId: "run_to",
      commandTimeoutSeconds: 0.2,
      commands: {
        build: null,
        typecheck: null,
        test: { bin: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
      },
    });
    assert.equal(to.failed, 1);
    assert.equal(to.records[0]?.checks[0]?.timedOut, true);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("secret exposure in diff => FAILED, out-of-scope => NEEDS_HUMAN_REVIEW, invalid worktree/commit => FAILED", async () => {
  const { repoDir, baselineSha } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-sec-"));
  const db = openAppDatabase(":memory:");

  try {
    // 1. Secret exposure in diff
    createRun(db, {
      id: "run_leak",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_l",
      taskId: "tsk_l",
      runId: "run_leak",
      fingerprint: "fp_l",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_leak/tsk_l",
    });
    await runPlanner({ db, runId: "run_leak" });
    await runEngineer({
      db,
      runId: "run_leak",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(
          path.join(worktreePath, "src", "app.ts"),
          "export const tok = 'ghp_1234567890abcdef123456';\n",
          "utf8"
        );
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const leakRes = await runAuditor({
      db,
      runId: "run_leak",
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(leakRes.failed, 1);
    assert.equal(leakRes.records[0]?.decision, "FAILED");
    assert.equal(leakRes.records[0]?.diffSummary.secretLeaksDetected, true);

    // 2. Out-of-scope file modification => NEEDS_HUMAN_REVIEW
    createRun(db, {
      id: "run_oos",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_o",
      taskId: "tsk_o",
      runId: "run_oos",
      fingerprint: "fp_o",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_oos/tsk_o",
    });
    await runPlanner({ db, runId: "run_oos" });
    await runEngineer({
      db,
      runId: "run_oos",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "UNRELATED.md"), "oops\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const oosRes = await runAuditor({
      db,
      runId: "run_oos",
      enforceAllowedFiles: true,
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(oosRes.needsHumanReview, 1);
    assert.equal(oosRes.records[0]?.decision, "NEEDS_HUMAN_REVIEW");

    // 3. Invalid commit SHA => FAILED
    createRun(db, {
      id: "run_badsha",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_b",
      taskId: "tsk_b",
      runId: "run_badsha",
      fingerprint: "fp_b",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_badsha/tsk_b",
    });
    await runPlanner({ db, runId: "run_badsha" });
    saveCheckpoint(db, {
      runId: "run_badsha",
      taskId: "tsk_b",
      stepName: "TIRION_DONE",
      nextStatus: "VERIFYING",
      lastCommitSha: "0000000000000000000000000000000000000000",
      state: { worktreePath: "/nonexistent/wt/path" },
    });
    const badRes = await runAuditor({ db, runId: "run_badsha" });
    assert.equal(badRes.failed, 1);
    assert.equal(badRes.records[0]?.decision, "FAILED");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("checkpoint recovery resumes interrupted audit and enforces HIGH-risk approval", async () => {
  const { repoDir, baselineSha } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-rec-"));
  const flagDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-flag-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_rec",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_r",
      taskId: "tsk_r",
      runId: "run_rec",
      fingerprint: "fp_r",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_rec/tsk_r",
    });
    recordIssueAndTask(db, {
      issueId: "iss_h",
      taskId: "tsk_h",
      runId: "run_rec",
      fingerprint: "fp_h",
      source: "STATIC_AUDIT",
      severity: "CRITICAL",
      title: "High risk",
      details: { file: "src/app.ts", line: 1, category: "HARDCODED_SECRET", explanation: "h" },
      priorityScore: 95,
      branchName: "reponightmare/run_rec/tsk_h",
    });

    await runPlanner({ db, runId: "run_rec" });
    const eng = await runEngineer({
      db,
      runId: "run_rec",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const commitSha = eng.executed.find((e) => e.taskId === "tsk_r")?.commitSha;
    assert.ok(commitSha);

    // Run once, then delete audit_reports & TESTS_CHECKED checkpoint to simulate crash after BUILD_CHECKED
    const buildFlag = path.join(flagDir, "built.txt");
    await runAuditor({
      db,
      runId: "run_rec",
      commands: {
        build: {
          bin: process.execPath,
          args: ["-e", `require('fs').appendFileSync(${JSON.stringify(buildFlag)}, '1\\n')`],
        },
        typecheck: null,
        test: { bin: process.execPath, args: ["-e", "process.exit(0)"] },
      },
    });
    assert.equal(fs.readFileSync(buildFlag, "utf8"), "1\n");

    db.prepare("DELETE FROM audit_reports WHERE run_id = 'run_rec' AND task_id = 'tsk_r'").run();
    db.prepare(
      "DELETE FROM audit_checkpoints WHERE run_id = 'run_rec' AND task_id = 'tsk_r' AND stage = 'TESTS_CHECKED'"
    ).run();
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_r'").run();

    // Resumed audit must skip BUILD_CHECKED (buildFlag stays '1\n') and still pass
    const resumed = await runAuditor({
      db,
      runId: "run_rec",
      commands: {
        build: {
          bin: process.execPath,
          args: ["-e", `require('fs').appendFileSync(${JSON.stringify(buildFlag)}, '2\\n')`],
        },
        typecheck: null,
        test: { bin: process.execPath, args: ["-e", "process.exit(0)"] },
      },
    });
    assert.equal(resumed.passed, 1);
    assert.equal(fs.readFileSync(buildFlag, "utf8"), "1\n");

    // HIGH-risk task placed into VERIFYING without human approval must be rejected by Auditor
    db.prepare("UPDATE tasks SET status = 'VERIFYING', last_commit_sha = ? WHERE id = 'tsk_h'").run(
      commitSha
    );
    const highAudit = await runAuditor({ db, runId: "run_rec" });
    assert.equal(highAudit.needsHumanReview, 1);
    assert.equal(
      highAudit.records.find((r) => r.taskId === "tsk_h")?.decision,
      "NEEDS_HUMAN_REVIEW"
    );
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(flagDir, { recursive: true, force: true });
  }
});

test("dirty and untracked worktrees cannot pass, never auto-clean, and cached audit restores full DiffSummary", async () => {
  const { repoDir, baselineSha } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-aud-dirty-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_dirty",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_d",
      taskId: "tsk_d",
      runId: "run_dirty",
      fingerprint: "fp_d",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_dirty/tsk_d",
    });

    await runPlanner({ db, runId: "run_dirty" });
    const eng = await runEngineer({
      db,
      runId: "run_dirty",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const worktreePath = eng.executed[0]?.worktreePath ?? "";
    assert.ok(worktreePath);

    // 1. Add an untracked file after commit -> must NOT pass and must NOT delete untracked file
    const untrackedFile = path.join(worktreePath, "untracked.tmp");
    fs.writeFileSync(untrackedFile, "keep-me", "utf8");

    const dirtyAudit1 = await runAuditor({
      db,
      runId: "run_dirty",
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(dirtyAudit1.passed, 0);
    assert.equal(dirtyAudit1.needsHumanReview, 1);
    assert.equal(dirtyAudit1.records[0]?.decision, "NEEDS_HUMAN_REVIEW");
    assert.equal(dirtyAudit1.records[0]?.diffSummary.dirtyWorktree, true);
    assert.equal(fs.readFileSync(untrackedFile, "utf8"), "keep-me");

    // 2. Cached audit retrieval (when task is re-checked for the same commitSha) restores full DiffSummary
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_d'").run();
    const cachedAudit = await runAuditor({
      db,
      runId: "run_dirty",
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(cachedAudit.resumed, 1);
    assert.equal(cachedAudit.records[0]?.resumedFromCheckpoint, true);
    assert.equal(cachedAudit.records[0]?.decision, "NEEDS_HUMAN_REVIEW");
    assert.equal(cachedAudit.records[0]?.diffSummary.dirtyWorktree, true);
    assert.equal(cachedAudit.records[0]?.diffSummary.changedFiles.length, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
