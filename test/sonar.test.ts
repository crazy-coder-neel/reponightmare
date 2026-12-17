import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runAuditor } from "../src/agents/auditor.js";
import { runEngineer } from "../src/agents/engineer.js";
import { runPlanner } from "../src/agents/planner.js";
import { createRun, getLatestCheckpoint, recordIssueAndTask } from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import {
  buildSonarScannerArgs,
  createDefaultSonarScannerExecutor,
  formatScannerFailureDiagnostic,
  loadEnvFileIfExists,
  loadSonarConfig,
  parseReportTaskFile,
  resolveSonarSmokeTarget,
  type SonarConfig,
} from "../src/sonar/client.js";

function initRepo(): { repoDir: string; baselineSha: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-repo-"));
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

async function prepareVerifyingTask(
  db: ReturnType<typeof openAppDatabase>,
  runId: string,
  taskId: string,
  repoDir: string,
  wtBase: string
): Promise<string> {
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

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
    issueId: `iss_${taskId}`,
    taskId,
    runId,
    fingerprint: `fp_${taskId}`,
    source: "STATIC_AUDIT",
    severity: "MINOR",
    title: "Fix TODO",
    details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
    priorityScore: 30,
    branchName: `reponightmare/${runId}/${taskId}`,
  });
  await runPlanner({ db, runId });
  const eng = await runEngineer({
    db,
    runId,
    repoPath: repoDir,
    worktreeBaseDir: wtBase,
    executor: async ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
      return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
    },
  });
  return eng.executed[0]?.worktreePath ?? "";
}

const TEST_SONAR_CONFIG: SonarConfig = {
  token: "sqp_test_sonar_secret_1234567890",
  organization: "my-org",
  projectKey: "my-org_repo",
  hostUrl: "https://sonarcloud.io",
};

test("loadSonarConfig, buildSonarScannerArgs, and parseReportTaskFile validate inputs", () => {
  assert.throws(() => loadSonarConfig({}), /SONAR_TOKEN/);
  assert.throws(() => loadSonarConfig({ SONAR_TOKEN: "t" }), /SONAR_ORGANIZATION/);
  assert.throws(
    () => loadSonarConfig({ SONAR_TOKEN: "t", SONAR_ORGANIZATION: "o" }),
    /SONAR_PROJECT_KEY/
  );

  const cfg = loadSonarConfig({
    SONAR_TOKEN: "sqp_abc123456789012345",
    SONAR_ORGANIZATION: "org",
    SONAR_PROJECT_KEY: "proj",
    SONAR_HOST_URL: "https://sonarcloud.io///",
  });
  assert.equal(cfg.hostUrl, "https://sonarcloud.io");
  assert.throws(
    () =>
      loadSonarConfig({
        SONAR_TOKEN: "sqp_abc123456789012345",
        SONAR_ORGANIZATION: "org",
        SONAR_PROJECT_KEY: "proj",
        SONAR_HOST_URL: "http://insecure.example.com",
      }),
    /must use HTTPS/
  );

  const args = buildSonarScannerArgs({
    config: cfg,
    branchName: "reponightmare/run_1/tsk_1",
    commitSha: "abc123",
    worktreePath: "/tmp/wt",
  });
  assert.equal(args.some((a) => a.includes("sqp_abc123456789012345")), false);
  assert.ok(args.includes("-Dsonar.branch.name=reponightmare/run_1/tsk_1"));
  assert.ok(args.includes("-Dsonar.sources=."));

  // When sonar-project.properties exists, -Dsonar.sources=. must NOT be added
  const tmpPropDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-props-"));
  try {
    fs.writeFileSync(path.join(tmpPropDir, "sonar-project.properties"), "sonar.sources=src\n", "utf8");
    const argsWithProps = buildSonarScannerArgs({
      config: cfg,
      branchName: "reponightmare/run_1/tsk_1",
      commitSha: "abc123",
      worktreePath: tmpPropDir,
      workingDir: "/tmp/ext-work",
    });
    assert.equal(argsWithProps.includes("-Dsonar.sources=."), false);
    assert.ok(argsWithProps.includes("-Dsonar.working.directory=/tmp/ext-work"));
  } finally {
    fs.rmSync(tmpPropDir, { recursive: true, force: true });
  }

  assert.throws(() => parseReportTaskFile("projectKey=proj\n"), /Missing ceTaskId/);
  const parsed = parseReportTaskFile("projectKey=proj\nceTaskId=AX123\n");
  assert.equal(parsed.ceTaskId, "AX123");
});

test("loadEnvFileIfExists loads .env without overwriting existing vars, and default scanner forwards env + external workingDir", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-env-"));
  const worktreeDir = path.join(tmpDir, "wt");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const envFile = path.join(tmpDir, ".env.test");
  const fakeScanner = path.join(tmpDir, "fake-sonar.sh");

  const origTok = process.env.RN_TEST_SONAR_TOK;
  const origKeep = process.env.RN_TEST_KEEP_EXISTING;

  try {
    process.env.RN_TEST_KEEP_EXISTING = "already_set";
    delete process.env.RN_TEST_SONAR_TOK;

    fs.writeFileSync(
      envFile,
      "RN_TEST_SONAR_TOK=sqp_from_env_file_123456\nRN_TEST_KEEP_EXISTING=should_not_overwrite\n",
      "utf8"
    );

    assert.equal(loadEnvFileIfExists(path.join(tmpDir, "missing.env")), false);
    assert.equal(loadEnvFileIfExists(envFile), true);
    assert.equal(process.env.RN_TEST_SONAR_TOK, "sqp_from_env_file_123456");
    assert.equal(process.env.RN_TEST_KEEP_EXISTING, "already_set");

    // Fake scanner script verifies SONAR_TOKEN is forwarded, PATH is preserved, and writes report-task.txt to -Dsonar.working.directory
    fs.writeFileSync(
      fakeScanner,
      [
        "#!/bin/sh",
        'workdir=""',
        'for arg in "$@"; do',
        '  case "$arg" in',
        '    -Dsonar.working.directory=*) workdir="${arg#-Dsonar.working.directory=}" ;;',
        "  esac",
        "done",
        'echo "ceTaskId=ce_ext_123" > "$workdir/report-task.txt"',
        'echo "token=$SONAR_TOKEN path_ok=${PATH:+yes}"',
      ].join("\n"),
      { mode: 0o755 }
    );

    const exec = createDefaultSonarScannerExecutor(fakeScanner);
    const res = await exec({
      worktreePath: worktreeDir,
      args: ["-Dsonar.projectKey=p"],
      env: { SONAR_TOKEN: "sqp_forwarded_secret_12345" },
      timeoutSeconds: 10,
      secretsToRedact: ["sqp_forwarded_secret_12345"],
    });

    assert.equal(res.exitCode, 0);
    assert.ok(res.reportTaskPath);
    assert.equal(res.reportTaskPath.startsWith(worktreeDir), false);
    assert.equal(fs.existsSync(path.join(worktreeDir, ".scannerwork")), false);
    assert.equal(res.stdout.includes("path_ok=yes"), true);
    assert.equal(res.stdout.includes("sqp_forwarded_secret_12345"), false);

    const parsed = parseReportTaskFile(fs.readFileSync(res.reportTaskPath, "utf8"));
    assert.equal(parsed.ceTaskId, "ce_ext_123");

    const diag = formatScannerFailureDiagnostic(
      {
        exitCode: 1,
        timedOut: false,
        durationMs: 42,
        stdout: `INFO: scanning with ${"sqp_forwarded_secret_12345"}`,
        stderr: `ERROR: invalid token ${"sqp_forwarded_secret_12345"} and custom_secret_99`,
        reportTaskPath: undefined,
      },
      ["sqp_forwarded_secret_12345", "custom_secret_99"]
    );
    assert.equal(diag.includes("exitCode=1"), true);
    assert.equal(diag.includes("ERROR: invalid token"), true);
    assert.equal(diag.includes("INFO: scanning with"), true);
    assert.equal(diag.includes("sqp_forwarded_secret_12345"), false);
    assert.equal(diag.includes("custom_secret_99"), false);
  } finally {
    if (origTok === undefined) delete process.env.RN_TEST_SONAR_TOK;
    else process.env.RN_TEST_SONAR_TOK = origTok;
    if (origKeep === undefined) delete process.env.RN_TEST_KEEP_EXISTING;
    else process.env.RN_TEST_KEEP_EXISTING = origKeep;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SonarQube Cloud: polling PENDING->IN_PROGRESS->SUCCESS and Quality Gate OK passes and persists SONAR_PASSED", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-log-"));
  const db = openAppDatabase(":memory:");

  try {
    await prepareVerifyingTask(db, "run_s_ok", "tsk_s_ok", repoDir, wtBase);
    const reportPath = path.join(logDir, "report-task.txt");
    fs.writeFileSync(reportPath, "projectKey=my-org_repo\nceTaskId=ce_ok_1\n", "utf8");

    let ceCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("User-Agent"), "RepoNightmare");
      const url = String(input);
      if (url.includes("/api/ce/task")) {
        ceCalls++;
        if (ceCalls === 1) {
          return new Response(JSON.stringify({ task: { status: "PENDING" } }), { status: 200 });
        }
        if (ceCalls === 2) {
          return new Response(JSON.stringify({ task: { status: "IN_PROGRESS" } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ task: { status: "SUCCESS", analysisId: "ana_ok_1" } }),
          { status: 200 }
        );
      }
      if (url.includes("/api/qualitygates/project_status")) {
        return new Response(
          JSON.stringify({
            projectStatus: {
              status: "OK",
              conditions: [{ status: "OK", metricKey: "new_bugs", actualValue: "0" }],
            },
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const logger = createStructuredLogger({
      db,
      runId: "run_s_ok",
      logDir,
      secretsToRedact: [TEST_SONAR_CONFIG.token],
    });

    let scannerCalls = 0;
    const res = await runAuditor({
      db,
      runId: "run_s_ok",
      logger,
      commands: { build: null, typecheck: null, test: null },
      sonar: {
        config: TEST_SONAR_CONFIG,
        fetchFn: mockFetch,
        pollIntervalMs: 5,
        pollTimeoutMs: 2000,
        scannerExecutor: async () => {
          scannerCalls++;
          return {
            exitCode: 0,
            stdout: "scanner ok",
            stderr: "",
            durationMs: 10,
            timedOut: false,
            reportTaskPath: reportPath,
          };
        },
      },
    });

    assert.equal(res.passed, 1);
    assert.equal(res.records[0]?.decision, "PASSED");
    assert.equal(res.records[0]?.sonarResult?.gateStatus, "OK");
    assert.equal(res.records[0]?.sonarResult?.analysisId, "ana_ok_1");
    assert.equal(ceCalls, 3);
    assert.equal(scannerCalls, 1);
    assert.equal(getLatestCheckpoint(db, "tsk_s_ok")?.stepName, "SONAR_PASSED");

    const gateRow = db
      .prepare("SELECT gate_status, ce_task_id FROM sonar_gates WHERE task_id = 'tsk_s_ok'")
      .get() as { gate_status: string; ce_task_id: string };
    assert.equal(gateRow.gate_status, "OK");
    assert.equal(gateRow.ce_task_id, "ce_ok_1");

    // Idempotent recovery: delete audit_reports & re-run -> SONAR_SCANNER_DONE & SONAR_GATE_CHECKED checkpoints skip scanner & API
    db.prepare("DELETE FROM audit_reports WHERE run_id = 'run_s_ok'").run();
    const res2 = await runAuditor({
      db,
      runId: "run_s_ok",
      commands: { build: null, typecheck: null, test: null },
      sonar: {
        config: TEST_SONAR_CONFIG,
        fetchFn: async () => {
          throw new Error("Should not call fetch when checkpointed");
        },
        scannerExecutor: async () => {
          throw new Error("Should not call scanner when checkpointed");
        },
      },
    });
    assert.equal(res2.passed, 1);
    assert.equal(res2.records[0]?.sonarResult?.analysisId, "ana_ok_1");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test("SonarQube Cloud blocks publishing on ERROR gate, 401 auth error, timeout, missing task ID, malformed JSON, and redacts token", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-err-"));
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-rep-"));
  const db = openAppDatabase(":memory:");

  try {
    // Helper to run one failure scenario
    const runScenario = async (
      runId: string,
      taskId: string,
      opts: {
        reportContent?: string;
        fetchFn?: typeof fetch;
        pollTimeoutMs?: number;
        scannerExit?: number;
      }
    ) => {
      await prepareVerifyingTask(db, runId, taskId, repoDir, wtBase);
      const reportPath = path.join(reportDir, `${taskId}-report-task.txt`);
      if (opts.reportContent !== undefined) {
        fs.writeFileSync(reportPath, opts.reportContent, "utf8");
      }

      return runAuditor({
        db,
        runId,
        commands: { build: null, typecheck: null, test: null },
        sonar: {
          config: TEST_SONAR_CONFIG,
          pollIntervalMs: 5,
          pollTimeoutMs: opts.pollTimeoutMs ?? 500,
          fetchFn: opts.fetchFn,
          scannerExecutor: async () => ({
            exitCode: opts.scannerExit ?? 0,
            stdout: "",
            stderr: `err ${TEST_SONAR_CONFIG.token}`,
            durationMs: 5,
            timedOut: false,
            reportTaskPath: opts.reportContent !== undefined ? reportPath : undefined,
          }),
        },
      });
    };

    // 1. Quality Gate ERROR
    const gateErr = await runScenario("run_s_ge", "tsk_s_ge", {
      reportContent: "ceTaskId=ce_ge\n",
      fetchFn: async (url) => {
        if (String(url).includes("/api/ce/task")) {
          return new Response(JSON.stringify({ task: { status: "SUCCESS", analysisId: "a1" } }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({ projectStatus: { status: "ERROR", conditions: [] } }),
          { status: 200 }
        );
      },
    });
    assert.equal(gateErr.failed, 1);
    assert.equal(gateErr.records[0]?.decision, "FAILED");

    // 2. Invalid credentials (HTTP 401)
    const authErr = await runScenario("run_s_401", "tsk_s_401", {
      reportContent: "ceTaskId=ce_401\n",
      fetchFn: async () => new Response(`Unauthorized ${TEST_SONAR_CONFIG.token}`, { status: 401 }),
    });
    assert.equal(authErr.failed, 1);
    const authErrReason = authErr.records[0]?.failureReasons.join(" ") ?? "";
    assert.ok(authErrReason.includes("HTTP 401"), authErrReason);
    assert.ok(authErrReason.includes("/api/ce/task"), authErrReason);
    assert.ok(authErrReason.includes("Unauthorized"), authErrReason);
    assert.equal(JSON.stringify(authErr).includes(TEST_SONAR_CONFIG.token), false);

    // 2b. Forbidden (HTTP 403) with secret and long body -> redacted and truncated to 300 chars
    const longSuffix = "x".repeat(400);
    const auth403 = await runScenario("run_s_403", "tsk_s_403", {
      reportContent: "ceTaskId=ce_403\n",
      fetchFn: async () =>
        new Response(`Forbidden token=${TEST_SONAR_CONFIG.token} ${longSuffix}`, { status: 403 }),
    });
    assert.equal(auth403.failed, 1);
    const auth403Reason = auth403.records[0]?.failureReasons.join(" ") ?? "";
    assert.ok(auth403Reason.includes("HTTP 403"), auth403Reason);
    assert.ok(auth403Reason.includes("/api/ce/task"), auth403Reason);
    assert.ok(auth403Reason.includes("Forbidden"), auth403Reason);
    assert.equal(auth403Reason.includes(TEST_SONAR_CONFIG.token), false);
    assert.ok(auth403Reason.length < 450, `Expected truncated diagnostic, got ${auth403Reason.length}`);

    // 3. Polling timeout
    const timeoutErr = await runScenario("run_s_to", "tsk_s_to", {
      reportContent: "ceTaskId=ce_to\n",
      pollTimeoutMs: 25,
      fetchFn: async () =>
        new Response(JSON.stringify({ task: { status: "PENDING" } }), { status: 200 }),
    });
    assert.equal(timeoutErr.failed, 1);

    // 4. Missing ceTaskId in report-task.txt
    const missingTaskId = await runScenario("run_s_notask", "tsk_s_notask", {
      reportContent: "projectKey=my-org_repo\n",
    });
    assert.equal(missingTaskId.failed, 1);

    // 5. Malformed JSON response
    const malformed = await runScenario("run_s_badjson", "tsk_s_badjson", {
      reportContent: "ceTaskId=ce_bad\n",
      fetchFn: async () => new Response("{not-json", { status: 200 }),
    });
    assert.equal(malformed.failed, 1);

    // 6. API 500 error with token in body -> redacted
    const api500 = await runScenario("run_s_500", "tsk_s_500", {
      reportContent: "ceTaskId=ce_500\n",
      fetchFn: async () =>
        new Response(`Internal error with ${TEST_SONAR_CONFIG.token}`, { status: 500 }),
    });
    assert.equal(api500.failed, 1);
    assert.equal(JSON.stringify(api500).includes(TEST_SONAR_CONFIG.token), false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("local Auditor failure skips SonarQube analysis completely", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-skip-"));
  const db = openAppDatabase(":memory:");

  try {
    await prepareVerifyingTask(db, "run_s_skip", "tsk_s_skip", repoDir, wtBase);
    let scannerCalled = false;
    const res = await runAuditor({
      db,
      runId: "run_s_skip",
      commands: {
        build: { bin: process.execPath, args: ["-e", "process.exit(1)"] },
        typecheck: null,
        test: null,
      },
      sonar: {
        config: TEST_SONAR_CONFIG,
        scannerExecutor: async () => {
          scannerCalled = true;
          return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
        },
      },
    });
    assert.equal(res.failed, 1);
    assert.equal(scannerCalled, false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("resolveSonarSmokeTarget enforces Free-plan PR analysis on non-main branches", () => {
  // 1. Main branch runs main_branch mode
  const mainTarget = resolveSonarSmokeTarget({ branchName: "main", env: {} });
  assert.deepEqual(mainTarget, { mode: "main_branch", branchName: "main" });

  // 2. Non-main branch without SONAR_PR_KEY returns pr_required instead of inventing a PR or running branch analysis
  const prRequired = resolveSonarSmokeTarget({
    branchName: "feat/free-plan-pr-workflow",
    env: {},
  });
  assert.equal(prRequired.mode, "pr_required");
  if (prRequired.mode === "pr_required") {
    assert.equal(prRequired.branchName, "feat/free-plan-pr-workflow");
    assert.equal(prRequired.baseBranch, "main");
    assert.ok(prRequired.reason.includes("SONAR_PR_KEY"));
  }

  // 3. Explicit SONAR_PR_KEY selects pull_request mode and omits sonar.branch.name
  const prTarget = resolveSonarSmokeTarget({
    branchName: "feat/free-plan-pr-workflow",
    env: { SONAR_PR_KEY: "42" },
  });
  assert.deepEqual(prTarget, {
    mode: "pull_request",
    pullRequest: {
      key: 42,
      branch: "feat/free-plan-pr-workflow",
      base: "main",
    },
  });
  if (prTarget.mode === "pull_request") {
    const args = buildSonarScannerArgs({
      config: TEST_SONAR_CONFIG,
      branchName: prTarget.pullRequest.branch,
      commitSha: "abc123",
      worktreePath: "/tmp/nonexistent",
      pullRequest: prTarget.pullRequest,
    });
    assert.ok(args.includes("-Dsonar.pullrequest.key=42"));
    assert.ok(args.includes("-Dsonar.pullrequest.branch=feat/free-plan-pr-workflow"));
    assert.ok(args.includes("-Dsonar.pullrequest.base=main"));
    assert.equal(args.some((a) => a.startsWith("-Dsonar.branch.name=")), false);
  }

  // 4. Custom SONAR_PR_BRANCH and SONAR_PR_BASE
  const customTarget = resolveSonarSmokeTarget({
    branchName: "HEAD",
    env: {
      SONAR_PR_KEY: "77",
      SONAR_PR_BRANCH: "reponightmare/run1/task1",
      SONAR_PR_BASE: "develop",
    },
  });
  assert.deepEqual(customTarget, {
    mode: "pull_request",
    pullRequest: {
      key: 77,
      branch: "reponightmare/run1/task1",
      base: "develop",
    },
  });

  // 5. Rejects invalid PR key, detached HEAD without branch, and branch === base
  assert.throws(
    () => resolveSonarSmokeTarget({ branchName: "feat/x", env: { SONAR_PR_KEY: "abc" } }),
    /SONAR_PR_KEY/
  );
  assert.throws(
    () => resolveSonarSmokeTarget({ branchName: "feat/x", env: { SONAR_PR_KEY: "0" } }),
    /SONAR_PR_KEY/
  );
  assert.throws(
    () => resolveSonarSmokeTarget({ branchName: "HEAD", env: { SONAR_PR_KEY: "12" } }),
    /SONAR_PR_BRANCH/
  );
  assert.throws(
    () => resolveSonarSmokeTarget({ branchName: "main", env: { SONAR_PR_KEY: "12" } }),
    /must differ from base branch/
  );
});
