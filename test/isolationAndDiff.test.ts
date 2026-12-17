import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLocalAudit } from "../src/agents/auditor.js";
import { runEngineer } from "../src/agents/engineer.js";
import { runPlanner } from "../src/agents/planner.js";
import { runCli } from "../src/cli.js";
import { createRun, recordIssueAndTask } from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import {
  cleanupDependencyCache,
  createDefaultDependencyInstallExecutor,
  provisionWorktreeDependencies,
  type DependencyInstallExecutor,
} from "../src/engineer/dependencyCache.js";
import { inspectWorktreeDiff } from "../src/auditor/diffInspector.js";
import { ensureTaskWorktree } from "../src/engineer/gitWorktree.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import { runOrchestrator } from "../src/orchestrator/engine.js";

function initProjectRepo(): { repoDir: string; baselineSha: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({
      name: "iso-fixture",
      version: "1.0.0",
      scripts: {
        build: "node -e \"require('fake-pkg')\"",
        test: "node -e \"process.exit(0)\"",
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "package-lock.json"),
    JSON.stringify({ name: "iso-fixture", lockfileVersion: 3, packages: { v: 1 } }),
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "tsconfig.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "// TODO: fix\nexport const v = 1;\n", "utf8");
  const testLines = Array.from({ length: 60 }, (_, i) => `// test line ${i}`).join("\n");
  fs.writeFileSync(path.join(repoDir, "test", "sample.test.ts"), `${testLines}\n`, "utf8");

  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { repoDir, baselineSha };
}

test("Dependency cache: creates, reuses by lockfile hash, invalidates on lockfile change, handles concurrency and failures", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-cache-"));

  try {
    const wt1 = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "r1",
      taskId: "t1",
      branchName: "reponightmare/r1/t1",
      defaultBranch: "main",
      baselineSha,
    });
    const wt2 = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "r1",
      taskId: "t2",
      branchName: "reponightmare/r1/t2",
      defaultBranch: "main",
      baselineSha,
    });

    let installCalls = 0;
    const mockInstaller: DependencyInstallExecutor = async ({ stagingDir }) => {
      installCalls++;
      const modDir = path.join(stagingDir, "node_modules", "fake-pkg");
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(path.join(modDir, "index.js"), "module.exports = { ok: true };\n", "utf8");
      await new Promise((r) => setTimeout(r, 30));
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };

    // 1. Concurrent provisioning for identical lockfile -> installs only once
    const [p1, p2] = await Promise.all([
      provisionWorktreeDependencies({
        worktreePath: wt1.worktreePath,
        cacheBaseDir: cacheDir,
        installExecutor: mockInstaller,
      }),
      provisionWorktreeDependencies({
        worktreePath: wt2.worktreePath,
        cacheBaseDir: cacheDir,
        installExecutor: mockInstaller,
      }),
    ]);
    assert.equal(installCalls, 1);
    assert.deepEqual([p1.status, p2.status].sort(), ["PROVISIONED", "REUSED"]);
    assert.equal(p1.lockfileHash, p2.lockfileHash);

    // node_modules remains gitignored (worktree git status stays clean)
    const st = execFileSync("git", ["-C", wt1.worktreePath, "status", "--porcelain"], {
      encoding: "utf8",
    }).trim();
    assert.equal(st, "");

    // 2. Cache invalidates when lockfile changes
    fs.writeFileSync(
      path.join(wt2.worktreePath, "package-lock.json"),
      JSON.stringify({ name: "iso-fixture", lockfileVersion: 3, packages: { v: 2 } }),
      "utf8"
    );
    fs.rmSync(path.join(wt2.worktreePath, "node_modules"), { recursive: true, force: true });
    const p3 = await provisionWorktreeDependencies({
      worktreePath: wt2.worktreePath,
      cacheBaseDir: cacheDir,
      installExecutor: mockInstaller,
    });
    assert.equal(p3.status, "PROVISIONED");
    assert.equal(installCalls, 2);
    assert.notEqual(p3.lockfileHash, p1.lockfileHash);

    // 3. Missing lockfile returns MISSING_LOCKFILE without falling back to main repo node_modules
    fs.rmSync(path.join(wt2.worktreePath, "node_modules"), { recursive: true, force: true });
    fs.rmSync(path.join(wt2.worktreePath, "package-lock.json"), { force: true });
    const missing = await provisionWorktreeDependencies({
      worktreePath: wt2.worktreePath,
      cacheBaseDir: cacheDir,
      installExecutor: mockInstaller,
    });
    assert.equal(missing.status, "MISSING_LOCKFILE");

    // 4. Failed install rejects and redacts secrets
    fs.writeFileSync(
      path.join(wt2.worktreePath, "package-lock.json"),
      JSON.stringify({ name: "iso-fixture", lockfileVersion: 3, packages: { v: 3 } }),
      "utf8"
    );
    const secret = "ghp_dep_install_secret_123456";
    await assert.rejects(
      () =>
        provisionWorktreeDependencies({
          worktreePath: wt2.worktreePath,
          cacheBaseDir: cacheDir,
          secretsToRedact: [secret],
          installExecutor: async () => ({
            exitCode: 1,
            stdout: "",
            stderr: `npm ci failed auth=${secret}`,
            timedOut: false,
          }),
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes("exitCode=1") && !msg.includes(secret);
      }
    );
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Allowed-file enforcement, destructive-diff protection, explicit refactor approval, and Tirion redacted diagnostics", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-diff-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-diff-cache-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-diff-log-"));
  const db = openAppDatabase(":memory:");

  try {
    const secret = "ghp_tirion_err_secret_987654321";

    // 1. Auditor succeeds in isolated worktree when dependencies are provisioned via cache
    createRun(db, {
      id: "run_iso_ok",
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
      runId: "run_iso_ok",
      fingerprint: "fp_ok",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_iso_ok/tsk_ok",
    });

    const orchOk = await runOrchestrator({
      db,
      runId: "run_iso_ok",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: {
        build: { bin: "npm", args: ["run", "build"] },
        typecheck: null,
        test: { bin: "npm", args: ["test"] },
      },
      dependencyInstaller: async ({ stagingDir }) => {
        const modDir = path.join(stagingDir, "node_modules", "fake-pkg");
        fs.mkdirSync(modDir, { recursive: true });
        fs.writeFileSync(path.join(modDir, "index.js"), "module.exports = {};\n", "utf8");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      deps: {
        runScout: async () => ({
          runId: "run_iso_ok",
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 1,
          filesSkipped: 0,
          findings: [],
          persistedCount: 1,
          deduplicatedCount: 0,
          summary: "ok",
        }),
      },
      tirionExecutor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(orchOk.status, "COMPLETED");
    assert.equal(orchOk.localAudit?.passed, 1);

    // 2. Default enforceAllowedFiles in runOrchestrator blocks out-of-scope edits (e.g. touching test/sample.test.ts)
    createRun(db, {
      id: "run_iso_oos",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_oos",
      taskId: "tsk_oos",
      runId: "run_iso_oos",
      fingerprint: "fp_oos",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_iso_oos/tsk_oos",
    });
    const orchOos = await runOrchestrator({
      db,
      runId: "run_iso_oos",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      deps: {
        runScout: async () => ({
          runId: "run_iso_oos",
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 1,
          filesSkipped: 0,
          findings: [],
          persistedCount: 1,
          deduplicatedCount: 0,
          summary: "ok",
        }),
      },
      tirionExecutor: async ({ worktreePath }) => {
        // Modify unrelated test file (and delete 50 lines!)
        fs.writeFileSync(path.join(worktreePath, "test", "sample.test.ts"), "// truncated\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    assert.equal(orchOos.localAudit?.passed, 0);
    assert.equal(orchOos.localAudit?.needsHumanReview, 1);
    assert.ok((orchOos.localAudit?.records[0]?.diffSummary.outOfScopeFiles.length ?? 0) > 0);
    assert.ok((orchOos.localAudit?.records[0]?.diffSummary.destructiveChanges?.length ?? 0) > 0);

    // 3. Large test deletion even inside allowed scope -> NEEDS_HUMAN_REVIEW unless allowDestructiveRefactor=true
    createRun(db, {
      id: "run_iso_del",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_del",
      taskId: "tsk_del",
      runId: "run_iso_del",
      fingerprint: "fp_del",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Refactor test",
      details: { file: "test/sample.test.ts", line: 1, category: "CODE_QUALITY", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_iso_del/tsk_del",
    });
    await runPlanner({ db, runId: "run_iso_del" });
    await runEngineer({
      db,
      runId: "run_iso_del",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "test", "sample.test.ts"), "// slim\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const blockedDel = await runLocalAudit({
      db,
      runId: "run_iso_del",
      enforceAllowedFiles: true,
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(blockedDel.needsHumanReview, 1);

    // Legitimate large refactoring when explicitly approved (HIGH risk + human approval + allowDestructiveRefactor: true)
    db.prepare("DELETE FROM audit_reports WHERE run_id = 'run_iso_del'").run();
    db.prepare("DELETE FROM audit_checkpoints WHERE run_id = 'run_iso_del'").run();
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_del'").run();
    db.prepare("UPDATE task_plans SET risk_level = 'HIGH', approval_status = 'HUMAN_APPROVAL_REQUIRED' WHERE task_id = 'tsk_del'").run();
    const approvedDel = await runLocalAudit({
      db,
      runId: "run_iso_del",
      approvedHighRiskTaskIds: new Set(["tsk_del"]),
      enforceAllowedFiles: true,
      allowDestructiveRefactor: true,
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(approvedDel.passed, 1);

    // 4. Configuration file deletion -> FAILED
    createRun(db, {
      id: "run_iso_cfg",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_cfg",
      taskId: "tsk_cfg",
      runId: "run_iso_cfg",
      fingerprint: "fp_cfg",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Edit",
      details: { file: "tsconfig.json", line: 1, category: "CODE_QUALITY", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_iso_cfg/tsk_cfg",
    });
    await runPlanner({ db, runId: "run_iso_cfg" });
    await runEngineer({
      db,
      runId: "run_iso_cfg",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      executor: async ({ worktreePath }) => {
        fs.rmSync(path.join(worktreePath, "tsconfig.json"));
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const cfgAudit = await runLocalAudit({
      db,
      runId: "run_iso_cfg",
      enforceAllowedFiles: true,
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(cfgAudit.failed, 1);

    // 5. Redacted Tirion failure diagnostics
    createRun(db, {
      id: "run_iso_tir",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_tir",
      taskId: "tsk_tir",
      runId: "run_iso_tir",
      fingerprint: "fp_tir",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_iso_tir/tsk_tir",
    });
    await runPlanner({ db, runId: "run_iso_tir" });
    const engLogger = createStructuredLogger({
      db,
      runId: "run_iso_tir",
      logDir,
      secretsToRedact: [secret],
    });
    const engFail = await runEngineer({
      db,
      runId: "run_iso_tir",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      logger: engLogger,
      secretsToRedact: [secret],
      executor: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `Permission denied (fail-on-ask) token=${secret}`,
        durationMs: 10,
        timedOut: false,
      }),
    });
    assert.equal(engFail.failed, 1);
    assert.ok(engFail.executed[0]?.reason?.includes("PERMISSION_DENIED"));
    assert.equal(JSON.stringify(engFail).includes(secret), false);

    // 6. CLI passes enforceAllowedFiles: true by default
    let cliSawEnforceAllowed = false;
    const cliDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-iso-cli-"));
    try {
      const code = await runCli(
        ["patrol", "--repo", repoDir, "--data-dir", cliDataDir, "--dry-run", "--max-cycles", "1"],
        {
          stdout: () => {},
          stderr: () => {},
          runPatrolFn: async (p) => {
            cliSawEnforceAllowed = p.enforceAllowedFiles === true;
            return {
              runId: p.runId ?? "r",
              status: "COMPLETED",
              resumed: false,
              cancelled: false,
              startedAt: new Date().toISOString(),
              deadlineAt: new Date().toISOString(),
              endedAt: new Date().toISOString(),
              cyclesCompleted: 1,
              workCycles: 0,
              idleCycles: 1,
              failedCycles: 0,
              cycles: [],
            };
          },
        }
      );
      assert.equal(code, 0);
      assert.equal(cliSawEnforceAllowed, true);
    } finally {
      fs.rmSync(cliDataDir, { recursive: true, force: true });
    }
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.2: shared dependency cache is read-only and revalidates on lockfile change", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-cache-"));
  try {
    const wt = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_1",
      taskId: "t_cache_ro",
      branchName: "reponightmare/run_1/t_cache_ro",
      defaultBranch: "main",
      baselineSha,
    });

    const installer: DependencyInstallExecutor = async ({ stagingDir }) => {
      const lockRaw = fs.readFileSync(path.join(stagingDir, "package-lock.json"), "utf8");
      const version = lockRaw.includes('"1.0.1"') ? "1.0.1" : "1.0.0";
      const pkgDir = path.join(stagingDir, "node_modules", "fake-pkg");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "index.js"), `module.exports = "${version}";\n`, "utf8");
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };

    const p1 = await provisionWorktreeDependencies({
      worktreePath: wt.worktreePath,
      cacheBaseDir: cacheDir,
      installExecutor: installer,
    });
    assert.equal(p1.status, "PROVISIONED");
    const worktreePkgFile = path.join(wt.worktreePath, "node_modules", "fake-pkg", "index.js");
    assert.equal(fs.readFileSync(worktreePkgFile, "utf8").trim(), 'module.exports = "1.0.0";');

    // Attempted write through worktree symlink must fail when running as non-root
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      assert.throws(() => {
        fs.writeFileSync(worktreePkgFile, "corrupted\n", "utf8");
      }, /EACCES|EPERM/);
      assert.equal(fs.readFileSync(worktreePkgFile, "utf8").trim(), 'module.exports = "1.0.0";');
    }

    // Modify package-lock.json in the existing worktree -> failing install must NOT wipe existing links
    fs.writeFileSync(
      path.join(wt.worktreePath, "package-lock.json"),
      JSON.stringify({ name: "iso-fixture", lockfileVersion: 3, version: "1.0.1" }),
      "utf8"
    );
    await assert.rejects(
      () =>
        provisionWorktreeDependencies({
          worktreePath: wt.worktreePath,
          cacheBaseDir: cacheDir,
          installExecutor: async () => ({
            exitCode: 1,
            stdout: "",
            stderr: "install failed",
            timedOut: false,
          }),
        }),
      /Dependency installation failed/
    );
    assert.equal(fs.readFileSync(worktreePkgFile, "utf8").trim(), 'module.exports = "1.0.0";');

    // Succeeding install for updated lockfile replaces symlinks to new cache entry
    const p2 = await provisionWorktreeDependencies({
      worktreePath: wt.worktreePath,
      cacheBaseDir: cacheDir,
      installExecutor: installer,
    });
    assert.equal(p2.status, "PROVISIONED");
    assert.notEqual(p2.lockfileHash, p1.lockfileHash);
    assert.equal(fs.readFileSync(worktreePkgFile, "utf8").trim(), 'module.exports = "1.0.1";');
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    // Restore write permissions before removing cacheDir
    if (fs.existsSync(cacheDir)) {
      execFileSync("chmod", ["-R", "u+w", cacheDir]);
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.2: inspectWorktreeDiff detects destructive git mv renames without false positives", () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-mv-wt-"));
  try {
    // 1. Renaming package.json outside its original location -> destructive
    const wtPkg = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_mv",
      taskId: "t_mv_pkg",
      branchName: "reponightmare/run_mv/t_mv_pkg",
      defaultBranch: "main",
      baselineSha,
    });
    execFileSync("git", ["-C", wtPkg.worktreePath, "mv", "package.json", "package.bak.json"]);
    execFileSync("git", ["-C", wtPkg.worktreePath, "commit", "-m", "move package.json"]);
    const shaPkg = execFileSync("git", ["-C", wtPkg.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const diffPkg = inspectWorktreeDiff({
      worktreePath: wtPkg.worktreePath,
      branchName: wtPkg.branchName,
      defaultBranch: "main",
      baselineSha,
      expectedCommitSha: shaPkg,
    });
    assert.ok(
      diffPkg.destructiveChanges?.some((d) =>
        d.startsWith("Renamed critical configuration file: package.json")
      )
    );

    // 2. Renaming test file outside test structure -> destructive
    const wtTest = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_mv",
      taskId: "t_mv_test",
      branchName: "reponightmare/run_mv/t_mv_test",
      defaultBranch: "main",
      baselineSha,
    });
    fs.mkdirSync(path.join(wtTest.worktreePath, "docs"), { recursive: true });
    execFileSync("git", ["-C", wtTest.worktreePath, "mv", "test/sample.test.ts", "docs/notes.txt"]);
    execFileSync("git", ["-C", wtTest.worktreePath, "commit", "-m", "move test out"]);
    const shaTest = execFileSync("git", ["-C", wtTest.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const diffTest = inspectWorktreeDiff({
      worktreePath: wtTest.worktreePath,
      branchName: wtTest.branchName,
      defaultBranch: "main",
      baselineSha,
      expectedCommitSha: shaTest,
    });
    assert.ok(
      diffTest.destructiveChanges?.some((d) =>
        d.startsWith("Renamed test file out of test structure: test/sample.test.ts")
      )
    );

    // 3. Normal source file rename -> no destructive false positive
    const wtSrc = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_mv",
      taskId: "t_mv_src",
      branchName: "reponightmare/run_mv/t_mv_src",
      defaultBranch: "main",
      baselineSha,
    });
    execFileSync("git", ["-C", wtSrc.worktreePath, "mv", "src/app.ts", "src/app2.ts"]);
    execFileSync("git", ["-C", wtSrc.worktreePath, "commit", "-m", "rename source file"]);
    const shaSrc = execFileSync("git", ["-C", wtSrc.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const diffSrc = inspectWorktreeDiff({
      worktreePath: wtSrc.worktreePath,
      branchName: wtSrc.branchName,
      defaultBranch: "main",
      baselineSha,
      expectedCommitSha: shaSrc,
    });
    assert.equal(diffSrc.destructiveChanges?.length ?? 0, 0);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.2: Engineer provisions dependencies before Tirion and aborts Tirion on failure", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-eng-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-eng-cache-"));
  const db = openAppDatabase(":memory:");
  try {
    const now = new Date().toISOString();
    createRun(db, {
      id: "run_eng_deps",
      repoOwner: "o",
      repoName: "r",
      defaultBranch: "main",
      baselineSha,
      startedAt: now,
      deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    recordIssueAndTask(db, {
      issueId: "iss_1",
      taskId: "task_1",
      runId: "run_eng_deps",
      fingerprint: "fp_1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix src/app.ts",
      details: { file: "src/app.ts", line: 1, explanation: "Fix src/app.ts", evidence: "export const v = 1;" },
      priorityScore: 20,
      branchName: "reponightmare/run_eng_deps/task_1",
    });
    await runPlanner({ db, runId: "run_eng_deps" });

    // Failure case: Tirion must NOT be invoked if dependency provisioning fails
    let tirionCalled = false;
    const failRes = await runEngineer({
      db,
      runId: "run_eng_deps",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      secretsToRedact: ["SUPER_SECRET_TOKEN"],
      dependencyInstaller: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "auth failed with SUPER_SECRET_TOKEN",
        timedOut: false,
      }),
      executor: async () => {
        tirionCalled = true;
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
      },
    });
    assert.equal(tirionCalled, false);
    assert.equal(failRes.failed, 1);
    assert.equal(failRes.executed[0]?.reason?.includes("SUPER_SECRET_TOKEN"), false);

    // Success case on retry: Tirion sees node_modules/fake-pkg already provisioned
    let tirionSawDeps = false;
    const okRes = await runEngineer({
      db,
      runId: "run_eng_deps",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      retryFailedTaskIds: new Set(["task_1"]),
      dependencyInstaller: async ({ stagingDir }) => {
        const pkgDir = path.join(stagingDir, "node_modules", "fake-pkg");
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "index.js"), "module.exports = 1;\n", "utf8");
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
      executor: async ({ worktreePath }) => {
        tirionSawDeps = fs.existsSync(path.join(worktreePath, "node_modules", "fake-pkg", "index.js"));
        fs.writeFileSync(path.join(worktreePath, "src/app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "done", stderr: "", durationMs: 1, timedOut: false };
      },
    });
    assert.equal(tirionSawDeps, true);
    assert.equal(okRes.failed, 0);
    assert.equal(okRes.executed[0]?.status, "VERIFYING");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    if (fs.existsSync(cacheDir)) {
      execFileSync("chmod", ["-R", "u+w", cacheDir]);
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.2: allowDestructiveRefactor override requires HIGH risk and explicit human approval", async () => {
  const { repoDir, baselineSha: initialSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-gate-wt-"));
  const db = openAppDatabase(":memory:");
  try {
    const cases: Array<{
      id: string;
      file: string;
      risk: "LOW" | "MEDIUM" | "HIGH";
      approve: boolean;
      expectedDecision: "FAILED" | "NEEDS_HUMAN_REVIEW" | "PASSED";
    }> = [
      { id: "task_low", file: "test/low.test.ts", risk: "LOW", approve: false, expectedDecision: "FAILED" },
      { id: "task_med", file: "test/med.test.ts", risk: "MEDIUM", approve: false, expectedDecision: "FAILED" },
      { id: "task_high_unapproved", file: "test/high_unapproved.test.ts", risk: "HIGH", approve: false, expectedDecision: "NEEDS_HUMAN_REVIEW" },
      { id: "task_high_approved", file: "test/high_approved.test.ts", risk: "HIGH", approve: true, expectedDecision: "PASSED" },
    ];
    for (const c of cases) {
      fs.writeFileSync(path.join(repoDir, c.file), "// test file\n", "utf8");
    }
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "add test files"], { stdio: "ignore" });
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.notEqual(baselineSha, initialSha);

    createRun(db, {
      id: "run_gate",
      repoOwner: "o",
      repoName: "r",
      defaultBranch: "main",
      baselineSha,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    for (const c of cases) {
      recordIssueAndTask(db, {
        issueId: `iss_${c.id}`,
        taskId: c.id,
        runId: "run_gate",
        fingerprint: `fp_${c.id}`,
        source: "STATIC_AUDIT",
        severity: c.risk === "HIGH" ? "CRITICAL" : c.risk === "MEDIUM" ? "MAJOR" : "MINOR",
        title: `Refactor ${c.file}`,
        details: { file: c.file, line: 1, explanation: "Refactor test", evidence: "test" },
        priorityScore: 50,
        branchName: `reponightmare/run_gate/${c.id}`,
      });
    }
    await runPlanner({ db, runId: "run_gate" });

    for (const c of cases) {
      const branchName = `reponightmare/run_gate/${c.id}`;
      const wt = ensureTaskWorktree({
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        runId: "run_gate",
        taskId: c.id,
        branchName,
        defaultBranch: "main",
        baselineSha,
      });
      fs.unlinkSync(path.join(wt.worktreePath, c.file));
      execFileSync("git", ["-C", wt.worktreePath, "add", "-A"]);
      execFileSync("git", ["-C", wt.worktreePath, "commit", "-m", "delete test"]);
      const commitSha = execFileSync("git", ["-C", wt.worktreePath, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();

      db.prepare(
        `UPDATE task_plans SET risk_level = ?, approval_status = ? WHERE task_id = ? AND run_id = 'run_gate'`
      ).run(
        c.risk,
        c.risk === "HIGH"
          ? "HUMAN_APPROVAL_REQUIRED"
          : c.risk === "MEDIUM"
            ? "NEEDS_VERIFICATION"
            : "AUTO_APPROVED",
        c.id
      );
      db.prepare(
        `UPDATE tasks SET status = 'VERIFYING', last_commit_sha = ? WHERE id = ? AND run_id = ?`
      ).run(commitSha, c.id, "run_gate");
      db.prepare(
        `INSERT INTO checkpoints (run_id, task_id, step_name, state_json, created_at)
         VALUES ('run_gate', ?, 'TIRION_DONE', ?, ?)`
      ).run(c.id, JSON.stringify({ worktreePath: wt.worktreePath }), new Date().toISOString());
    }

    const audit = await runLocalAudit({
      db,
      runId: "run_gate",
      approvedHighRiskTaskIds: new Set(["task_high_approved"]),
      enforceAllowedFiles: true,
      allowDestructiveRefactor: true,
      commands: { build: null, typecheck: null, test: null },
    });

    const byTask = new Map(audit.records.map((r) => [r.taskId, r.decision]));
    for (const c of cases) {
      assert.equal(byTask.get(c.id), c.expectedDecision, `Mismatch for ${c.id}`);
    }
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.2: offline real npm ci integration test with local .tgz package and lifecycle script opt-in", async () => {
  const pkgSrcDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-tgz-src-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-real-repo-"));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-real-wt-"));
  const cacheDefault = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-real-cache-def-"));
  const cacheOptIn = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c52-real-cache-opt-"));
  try {
    // Build a local .tgz package with types and a postinstall script
    fs.writeFileSync(
      path.join(pkgSrcDir, "package.json"),
      JSON.stringify({
        name: "tiny-local-pkg",
        version: "1.0.0",
        main: "index.js",
        types: "index.d.ts",
        scripts: {
          postinstall: "node -e \"require('fs').writeFileSync('postinstall.marker', 'ran')\"",
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgSrcDir, "index.js"),
      'exports.greet = function greet() { return "hello-from-tgz"; };\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgSrcDir, "index.d.ts"),
      "export function greet(): string;\n",
      "utf8"
    );
    const tgzName = execFileSync("npm", ["pack", "--silent"], {
      cwd: pkgSrcDir,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

    fs.copyFileSync(path.join(pkgSrcDir, tgzName), path.join(repoDir, tgzName));
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "offline-real-app",
        version: "1.0.0",
        dependencies: {
          "tiny-local-pkg": `file:./${tgzName}`,
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(repoDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
        },
        include: ["index.ts"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(repoDir, "index.ts"),
      'import { greet } from "tiny-local-pkg";\nexport const msg: string = greet();\n',
      "utf8"
    );
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init offline app"]);
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const wt = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_real",
      taskId: "t_real_ci",
      branchName: "reponightmare/run_real/t_real_ci",
      defaultBranch: "main",
      baselineSha,
    });

    // Real npm ci --ignore-scripts (default)
    const prov = await provisionWorktreeDependencies({
      worktreePath: wt.worktreePath,
      cacheBaseDir: cacheDefault,
    });
    assert.equal(prov.status, "PROVISIONED");
    assert.ok(prov.cacheEntryDir);
    assert.equal(fs.existsSync(path.join(prov.cacheEntryDir, ".ready.json")), true);
    const readyMeta = JSON.parse(
      fs.readFileSync(path.join(prov.cacheEntryDir, ".ready.json"), "utf8")
    ) as { allowLifecycleScripts: boolean };
    assert.equal(readyMeta.allowLifecycleScripts, false);
    assert.equal(
      fs.existsSync(path.join(wt.worktreePath, "node_modules", "tiny-local-pkg", "postinstall.marker")),
      false
    );

    // Node resolution through symlinked node_modules
    const nodeOut = execFileSync(
      process.execPath,
      ["-e", "process.stdout.write(require('tiny-local-pkg').greet())"],
      { cwd: wt.worktreePath, encoding: "utf8" }
    );
    assert.equal(nodeOut, "hello-from-tgz");

    // TypeScript resolution through symlinked node_modules
    const tscPath = path.resolve(process.cwd(), "node_modules", ".bin", "tsc");
    if (fs.existsSync(tscPath)) {
      execFileSync(tscPath, ["--noEmit"], { cwd: wt.worktreePath, stdio: "pipe" });
    }

    // Worktree remains clean in git status
    const gitStatus = execFileSync("git", ["-C", wt.worktreePath, "status", "--porcelain"], {
      encoding: "utf8",
    }).trim();
    assert.equal(gitStatus, "");

    // Read-only cache protection on real installed files
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      assert.throws(() => {
        fs.writeFileSync(
          path.join(wt.worktreePath, "node_modules", "tiny-local-pkg", "index.js"),
          "tampered",
          "utf8"
        );
      }, /EACCES|EPERM/);
    }

    // Explicit opt-in allowLifecycleScripts: true executes postinstall
    const execOptIn = createDefaultDependencyInstallExecutor();
    const resOptIn = await provisionWorktreeDependencies({
      worktreePath: wt.worktreePath,
      cacheBaseDir: cacheOptIn,
      allowLifecycleScripts: true,
      installExecutor: async (p) => execOptIn({ ...p, allowLifecycleScripts: true }),
    });
    assert.equal(resOptIn.status, "PROVISIONED");
    assert.ok(resOptIn.cacheEntryDir);
    assert.equal(
      fs.existsSync(path.join(resOptIn.cacheEntryDir, "node_modules", "tiny-local-pkg", "postinstall.marker")),
      true
    );
  } finally {
    fs.rmSync(pkgSrcDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
    for (const dir of [cacheDefault, cacheOptIn]) {
      if (fs.existsSync(dir)) {
        execFileSync("chmod", ["-R", "u+w", dir]);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.3: lifecycle-script mode separation (false->true and true->false) never reuses other mode's cache", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-mode-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-mode-cache-"));
  try {
    const wtA = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_mode",
      taskId: "t_mode_a",
      branchName: "reponightmare/run_mode/t_mode_a",
      defaultBranch: "main",
      baselineSha,
    });
    const wtB = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_mode",
      taskId: "t_mode_b",
      branchName: "reponightmare/run_mode/t_mode_b",
      defaultBranch: "main",
      baselineSha,
    });

    const installer: DependencyInstallExecutor = async ({ stagingDir, allowLifecycleScripts }) => {
      const pkgDir = path.join(stagingDir, "node_modules", "fake-pkg");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "mode.txt"),
        allowLifecycleScripts ? "scripts-enabled" : "noscripts",
        "utf8"
      );
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };

    // Direction 1: false -> true
    const resFalse = await provisionWorktreeDependencies({
      worktreePath: wtA.worktreePath,
      cacheBaseDir: cacheDir,
      allowLifecycleScripts: false,
      installExecutor: installer,
    });
    assert.equal(resFalse.status, "PROVISIONED");
    assert.equal(
      fs.readFileSync(path.join(wtA.worktreePath, "node_modules", "fake-pkg", "mode.txt"), "utf8"),
      "noscripts"
    );

    const resTrueAfterFalse = await provisionWorktreeDependencies({
      worktreePath: wtA.worktreePath,
      cacheBaseDir: cacheDir,
      allowLifecycleScripts: true,
      installExecutor: installer,
    });
    assert.equal(resTrueAfterFalse.status, "PROVISIONED");
    assert.notEqual(resTrueAfterFalse.cacheEntryDir, resFalse.cacheEntryDir);
    assert.equal(
      fs.readFileSync(path.join(wtA.worktreePath, "node_modules", "fake-pkg", "mode.txt"), "utf8"),
      "scripts-enabled"
    );

    // Direction 2: true -> false (must not reuse scripts-enabled cache entry)
    const resFalseAfterTrue = await provisionWorktreeDependencies({
      worktreePath: wtB.worktreePath,
      cacheBaseDir: cacheDir,
      allowLifecycleScripts: false,
      installExecutor: installer,
    });
    assert.equal(resFalseAfterTrue.status, "REUSED");
    assert.equal(resFalseAfterTrue.cacheEntryDir, resFalse.cacheEntryDir);
    assert.equal(
      fs.readFileSync(path.join(wtB.worktreePath, "node_modules", "fake-pkg", "mode.txt"), "utf8"),
      "noscripts"
    );
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.3: crash-safe atomic node_modules linking repairs incomplete provisioning without deleting user node_modules", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-link-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-link-cache-"));
  try {
    const wtIncomplete = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_link",
      taskId: "t_incomplete",
      branchName: "reponightmare/run_link/t_incomplete",
      defaultBranch: "main",
      baselineSha,
    });

    // Simulate an interrupted previous attempt: empty node_modules (no .reponightmare-lockhash) + abandoned temp dir
    fs.mkdirSync(path.join(wtIncomplete.worktreePath, "node_modules"), { recursive: true });
    fs.mkdirSync(path.join(wtIncomplete.worktreePath, ".reponightmare-node_modules.tmp-999-dead"), {
      recursive: true,
    });

    const res = await provisionWorktreeDependencies({
      worktreePath: wtIncomplete.worktreePath,
      cacheBaseDir: cacheDir,
      installExecutor: async ({ stagingDir }) => {
        const pkgDir = path.join(stagingDir, "node_modules", "fake-pkg");
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "index.js"), "module.exports = 'repaired';\n", "utf8");
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
    });
    assert.equal(res.status, "PROVISIONED");
    assert.equal(
      fs.existsSync(path.join(wtIncomplete.worktreePath, ".reponightmare-node_modules.tmp-999-dead")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(wtIncomplete.worktreePath, "node_modules", ".reponightmare-lockhash")),
      true
    );
    assert.equal(
      fs.readFileSync(path.join(wtIncomplete.worktreePath, "node_modules", "fake-pkg", "index.js"), "utf8").trim(),
      "module.exports = 'repaired';"
    );

    // User-managed real node_modules must never be deleted
    const wtUser = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_link",
      taskId: "t_user",
      branchName: "reponightmare/run_link/t_user",
      defaultBranch: "main",
      baselineSha,
    });
    const userPkg = path.join(wtUser.worktreePath, "node_modules", "user-pkg");
    fs.mkdirSync(userPkg, { recursive: true });
    fs.writeFileSync(path.join(userPkg, "keep.txt"), "keep-me", "utf8");

    const userRes = await provisionWorktreeDependencies({
      worktreePath: wtUser.worktreePath,
      cacheBaseDir: cacheDir,
    });
    assert.equal(userRes.status, "ALREADY_PRESENT");
    assert.equal(fs.readFileSync(path.join(userPkg, "keep.txt"), "utf8"), "keep-me");
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.3: numstat --no-renames detects wholesale truncation combined with git mv while allowing ordinary renames", () => {
  const { repoDir } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-numstat-wt-"));
  try {
    const largeLines = Array.from({ length: 120 }, (_, i) => `export const line${i} = ${i};`).join("\n");
    fs.writeFileSync(path.join(repoDir, "src", "large.ts"), `${largeLines}\n`, "utf8");
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "add large.ts"], { stdio: "ignore" });
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    // 1. Rename + >70% deletion -> must detect destructive truncation
    const wtTrunc = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_ns",
      taskId: "t_mv_trunc",
      branchName: "reponightmare/run_ns/t_mv_trunc",
      defaultBranch: "main",
      baselineSha,
    });
    execFileSync("git", ["-C", wtTrunc.worktreePath, "mv", "src/large.ts", "src/large_renamed.ts"]);
    fs.writeFileSync(
      path.join(wtTrunc.worktreePath, "src", "large_renamed.ts"),
      "export const line0 = 0;\n",
      "utf8"
    );
    execFileSync("git", ["-C", wtTrunc.worktreePath, "add", "-A"]);
    execFileSync("git", ["-C", wtTrunc.worktreePath, "commit", "-m", "mv and truncate"]);
    const shaTrunc = execFileSync("git", ["-C", wtTrunc.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const diffTrunc = inspectWorktreeDiff({
      worktreePath: wtTrunc.worktreePath,
      branchName: wtTrunc.branchName,
      defaultBranch: "main",
      baselineSha,
      expectedCommitSha: shaTrunc,
    });
    assert.ok(
      diffTrunc.destructiveChanges?.some((d) => d.includes("Wholesale truncation")),
      `Expected truncation warning, got: ${JSON.stringify(diffTrunc.destructiveChanges)}`
    );

    // 2. Ordinary rename without destructive edits -> no false positive
    const wtOk = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_ns",
      taskId: "t_mv_ok",
      branchName: "reponightmare/run_ns/t_mv_ok",
      defaultBranch: "main",
      baselineSha,
    });
    execFileSync("git", ["-C", wtOk.worktreePath, "mv", "src/large.ts", "src/large_clean.ts"]);
    execFileSync("git", ["-C", wtOk.worktreePath, "commit", "-m", "clean rename"]);
    const shaOk = execFileSync("git", ["-C", wtOk.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const diffOk = inspectWorktreeDiff({
      worktreePath: wtOk.worktreePath,
      branchName: wtOk.branchName,
      defaultBranch: "main",
      baselineSha,
      expectedCommitSha: shaOk,
    });
    assert.equal(diffOk.destructiveChanges?.length ?? 0, 0);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5C.5.3: concurrent lockfile mutation TOCTOU is rejected before staging/promotion", async () => {
  const { repoDir, baselineSha } = initProjectRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-toctou-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c53-toctou-cache-"));
  try {
    const wt = ensureTaskWorktree({
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runId: "run_toctou",
      taskId: "t_toctou",
      branchName: "reponightmare/run_toctou/t_toctou",
      defaultBranch: "main",
      baselineSha,
    });

    const lockBytes = fs.readFileSync(path.join(wt.worktreePath, "package-lock.json"));
    const lockHash = (await import("node:crypto")).default
      .createHash("sha256")
      .update(lockBytes)
      .digest("hex");
    const lockFile = path.join(cacheDir, `${lockHash}-noscripts.lock`);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(lockFile, "held-by-peer\n", "utf8");

    // Mutate package-lock.json while provisionWorktreeDependencies is waiting on the lock, then release the lock
    setTimeout(() => {
      fs.writeFileSync(
        path.join(wt.worktreePath, "package-lock.json"),
        JSON.stringify({ name: "iso-fixture", lockfileVersion: 3, mutated: true }),
        "utf8"
      );
      fs.rmSync(lockFile, { force: true });
    }, 80);

    let installerRan = false;
    await assert.rejects(
      () =>
        provisionWorktreeDependencies({
          worktreePath: wt.worktreePath,
          cacheBaseDir: cacheDir,
          installExecutor: async () => {
            installerRan = true;
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          },
        }),
      /changed concurrently during dependency provisioning/
    );
    assert.equal(installerRan, false);
    assert.equal(fs.existsSync(path.join(cacheDir, `${lockHash}-noscripts`, ".ready.json")), false);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
