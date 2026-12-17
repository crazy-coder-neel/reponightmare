import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getLatestCheckpoint } from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import type { GitHubConfig } from "../src/github/types.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import { runOrchestrator } from "../src/orchestrator/engine.js";
import type { SonarConfig } from "../src/sonar/client.js";

function initTestRepo(): { repoDir: string; bareRemote: string; baselineSha: string } {
  const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-remote-"));
  execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareRemote]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "app.ts"),
    "// TODO: clean up value\nexport const value = 1;\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "test", "app.test.ts"), "export {};\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "main"], { stdio: "ignore" });

  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  return { repoDir, bareRemote, baselineSha };
}

const TEST_GH_CONFIG: GitHubConfig = {
  token: "ghp_orch_test_secret_token_1234567890",
  owner: "test-org",
  repo: "test-repo",
  baseBranch: "main",
  apiUrl: "https://api.github.com",
};

const TEST_SONAR_CONFIG: SonarConfig = {
  token: "sqp_orch_test_secret_token_1234567890",
  organization: "test-org",
  projectKey: "test-org_test-repo",
  hostUrl: "https://sonarcloud.io",
};

function createMockGitHubFetch(opts: {
  getHeadSha: () => string;
  onCreatePr?: () => void;
  onPromotePr?: () => void;
}): typeof fetch {
  let prCreated = false;
  let isDraft = true;
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (method === "GET" && url.endsWith("/repos/test-org/test-repo")) {
      return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
    }
    if (method === "GET" && url.includes("/pulls?")) {
      if (!prCreated) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            number: 501,
            html_url: "https://github.com/test-org/test-repo/pull/501",
            node_id: "PR_node_501",
            draft: isDraft,
            state: "open",
            head: { sha: opts.getHeadSha() },
          },
        ]),
        { status: 200 }
      );
    }
    if (method === "POST" && url.endsWith("/pulls")) {
      opts.onCreatePr?.();
      prCreated = true;
      isDraft = true;
      return new Response(
        JSON.stringify({
          number: 501,
          html_url: "https://github.com/test-org/test-repo/pull/501",
          node_id: "PR_node_501",
          draft: true,
        }),
        { status: 201 }
      );
    }
    if (method === "GET" && url.endsWith("/pulls/501")) {
      return new Response(
        JSON.stringify({
          number: 501,
          html_url: "https://github.com/test-org/test-repo/pull/501",
          node_id: "PR_node_501",
          draft: isDraft,
          state: "open",
          head: { ref: "reponightmare/run_orch/tsk", sha: opts.getHeadSha() },
          base: { ref: "main" },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.endsWith("/graphql")) {
      opts.onPromotePr?.();
      isDraft = false;
      return new Response(
        JSON.stringify({
          data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_node_501", isDraft: false } } },
        }),
        { status: 200 }
      );
    }
    return new Response("Not found", { status: 404 });
  };
}

test("Omega orchestrator executes full Scout -> Planner -> Engineer -> LocalAudit -> DraftPR -> SonarPR -> PromotePR pipeline", async () => {
  const { repoDir, bareRemote } = initTestRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-wt-"));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-rep-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-log-"));
  const db = openAppDatabase(":memory:");

  try {
    const secrets = [TEST_GH_CONFIG.token, TEST_SONAR_CONFIG.token];
    const logger = createStructuredLogger({
      db,
      runId: "run_orch_full",
      logDir,
      secretsToRedact: secrets,
    });
    const repFile = path.join(repDir, "report-task.txt");
    fs.writeFileSync(repFile, "ceTaskId=ce_orch_501\n", "utf8");

    let headSha = "";
    let createPrCalls = 0;
    let promotePrCalls = 0;
    let tirionCalls = 0;
    let scannerCalls = 0;

    const ghFetch = createMockGitHubFetch({
      getHeadSha: () => headSha,
      onCreatePr: () => {
        createPrCalls++;
      },
      onPromotePr: () => {
        promotePrCalls++;
      },
    });

    const result = await runOrchestrator({
      db,
      runId: "run_orch_full",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      repoOwner: "test-org",
      repoName: "test-repo",
      logger,
      secretsToRedact: secrets,
      installSignalHandlers: false,
      commands: { build: null, typecheck: null, test: null },
      githubConfig: TEST_GH_CONFIG,
      sonarConfig: TEST_SONAR_CONFIG,
      githubFetchFn: ghFetch,
      tirionExecutor: async ({ worktreePath }) => {
        tirionCalls++;
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const value = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
      sonarScannerExecutor: async () => {
        scannerCalls++;
        return {
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          durationMs: 5,
          timedOut: false,
          reportTaskPath: repFile,
        };
      },
      sonarFetchFn: async (url) => {
        if (String(url).includes("/api/ce/task")) {
          return new Response(
            JSON.stringify({ task: { status: "SUCCESS", analysisId: "ana_orch_501" } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }),
          { status: 200 }
        );
      },
      deps: {
        publishDraftPrs: async (p) => {
          const t = db.prepare(`SELECT last_commit_sha FROM tasks WHERE run_id = ? LIMIT 1`).get(p.runId) as {
            last_commit_sha: string;
          };
          headSha = t.last_commit_sha;
          const { publishDraftPullRequests } = await import("../src/github/publisher.js");
          return publishDraftPullRequests(p);
        },
      },
    });

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.resumed, false);
    assert.equal(result.cancelled, false);
    assert.ok(result.omegaWorkflowRunId);
    assert.ok(result.omegaTraceId);
    assert.equal(result.stages.length, 7);
    assert.ok(result.stages.every((s) => s.status === "COMPLETED"));
    assert.equal(tirionCalls, 1);
    assert.equal(createPrCalls, 1);
    assert.equal(scannerCalls, 1);
    assert.equal(promotePrCalls, 1);
    assert.equal(result.promotePr?.published, 1);

    const runRow = db.prepare(`SELECT status, ended_at FROM runs WHERE id = 'run_orch_full'`).get() as {
      status: string;
      ended_at: string | null;
    };
    assert.equal(runRow.status, "COMPLETED");
    assert.ok(runRow.ended_at);

    // Re-running with the same runId resumes and does NOT re-execute completed stages or tasks
    const resumed = await runOrchestrator({
      db,
      runId: "run_orch_full",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      repoOwner: "test-org",
      repoName: "test-repo",
      installSignalHandlers: false,
      githubConfig: TEST_GH_CONFIG,
      sonarConfig: TEST_SONAR_CONFIG,
      tirionExecutor: async () => {
        throw new Error("Tirion must not re-run for completed run");
      },
      githubFetchFn: async () => {
        throw new Error("GitHub must not be called for completed stages");
      },
      sonarScannerExecutor: async () => {
        throw new Error("Sonar scanner must not re-run for completed stages");
      },
    });

    assert.equal(resumed.status, "COMPLETED");
    assert.equal(resumed.resumed, true);
    assert.equal(tirionCalls, 1);
    assert.equal(createPrCalls, 1);
    assert.equal(promotePrCalls, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("Orchestrator handles stage failures, bounded retries, secret redaction, and checkpoint resume", async () => {
  const { repoDir, bareRemote } = initTestRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-fail-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-fail-log-"));
  const db = openAppDatabase(":memory:");

  try {
    const secret = "ghp_super_secret_orch_token_999";

    // 1. Scout failure with retry limit (maxStageRetries: 1 => 2 attempts) and secret redaction
    let scoutAttempts = 0;
    const scoutFail = await runOrchestrator({
      db,
      runId: "run_scout_fail",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      maxStageRetries: 1,
      retryBackoffMs: 5,
      secretsToRedact: [secret],
      logger: createStructuredLogger({
        db,
        runId: "run_scout_fail",
        logDir,
        secretsToRedact: [secret],
      }),
      deps: {
        runScout: async () => {
          scoutAttempts++;
          throw new Error(`Scout crashed with ${secret}`);
        },
        runPlanner: async () => {
          throw new Error("Planner must not run after Scout failure");
        },
      },
    });

    assert.equal(scoutFail.status, "FAILED");
    assert.equal(scoutAttempts, 2);
    assert.equal(scoutFail.stages[0]?.stageName, "SCOUT");
    assert.equal(scoutFail.stages[0]?.status, "FAILED");
    assert.equal(scoutFail.stages[0]?.attempts, 2);
    assert.equal(JSON.stringify(scoutFail).includes(secret), false);

    // 2. Planner failure -> Scout stays COMPLETED, resume skips Scout and completes
    let scoutCalls = 0;
    let plannerCalls = 0;
    const plannerFail = await runOrchestrator({
      db,
      runId: "run_plan_resume",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      maxStageRetries: 0,
      deps: {
        runScout: async () => {
          scoutCalls++;
          return {
            runId: "run_plan_resume",
            repoPath: repoDir,
            scannedAt: new Date().toISOString(),
            filesScanned: 2,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          };
        },
        runPlanner: async () => {
          plannerCalls++;
          throw new Error("Planner transient error");
        },
      },
    });

    assert.equal(plannerFail.status, "FAILED");
    assert.equal(scoutCalls, 1);
    assert.equal(plannerCalls, 1);
    assert.equal(plannerFail.stages.find((s) => s.stageName === "SCOUT")?.status, "COMPLETED");
    assert.equal(plannerFail.stages.find((s) => s.stageName === "PLANNER")?.status, "FAILED");

    const resumedPlan = await runOrchestrator({
      db,
      runId: "run_plan_resume",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      maxStageRetries: 0,
      deps: {
        runScout: async () => {
          throw new Error("Scout must NOT re-execute on resume");
        },
        runPlanner: async () => {
          plannerCalls++;
          return {
            runId: "run_plan_resume",
            generatedAt: new Date().toISOString(),
            resumedFromCheckpoint: false,
            skippedFromCheckpoint: 0,
            tasks: [],
          };
        },
      },
    });

    assert.equal(resumedPlan.status, "COMPLETED", resumedPlan.error);
    assert.equal(resumedPlan.resumed, true);
    assert.equal(scoutCalls, 1);
    assert.equal(plannerCalls, 2);
    assert.equal(resumedPlan.stages.find((s) => s.stageName === "DRAFT_PR")?.status, "SKIPPED");
    assert.equal(resumedPlan.stages.find((s) => s.stageName === "SONAR_PR")?.status, "SKIPPED");
    assert.equal(resumedPlan.stages.find((s) => s.stageName === "PROMOTE_PR")?.status, "SKIPPED");

    // 3. Engineer, Auditor, and Publisher stage failures
    for (const [failStage, runId] of [
      ["ENGINEER", "run_eng_fail"],
      ["LOCAL_AUDIT", "run_aud_fail"],
      ["DRAFT_PR", "run_pub_fail"],
    ] as const) {
      const res = await runOrchestrator({
        db,
        runId,
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        installSignalHandlers: false,
        publishEnabled: failStage === "DRAFT_PR",
        sonarEnabled: false,
        maxStageRetries: 0,
        secretsToRedact: [secret],
        deps: {
          runScout: async () => ({
            runId,
            repoPath: repoDir,
            scannedAt: new Date().toISOString(),
            filesScanned: 1,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          }),
          runPlanner: async () => ({
            runId,
            generatedAt: new Date().toISOString(),
            resumedFromCheckpoint: false,
            skippedFromCheckpoint: 0,
            tasks: [],
          }),
          runEngineer: async () => {
            if (failStage === "ENGINEER") throw new Error(`Engineer failed ${secret}`);
            return { runId, executed: [], skippedBlocked: 0, failed: 0, resumed: 0 };
          },
          runLocalAudit: async () => {
            if (failStage === "LOCAL_AUDIT") throw new Error(`Auditor failed ${secret}`);
            return { runId, passed: 0, failed: 0, needsHumanReview: 0, resumed: 0, records: [] };
          },
          publishDraftPrs: async () => {
            throw new Error(`Publisher failed ${secret}`);
          },
        },
      });
      assert.equal(res.status, "FAILED");
      assert.equal(res.stages.find((s) => s.stageName === failStage)?.status, "FAILED");
      assert.equal(JSON.stringify(res).includes(secret), false);
    }
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("Orchestrator enforces HIGH-risk approval, handles partial task failures without duplicate runs, and supports graceful cancellation", async () => {
  const { repoDir, bareRemote } = initTestRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-hr-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    // Seed a repo with a hardcoded secret (HIGH-risk) + a normal TODO (LOW-risk)
    fs.writeFileSync(
      path.join(repoDir, "src", "secrets.ts"),
      'export const apiKey = "ghp_1234567890abcdef1234567890abcdef1234";\n',
      "utf8"
    );
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "add files"], { stdio: "ignore" });

    let githubCalled = false;
    const hrResult = await runOrchestrator({
      db,
      runId: "run_hr_check",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      githubFetchFn: async () => {
        githubCalled = true;
        throw new Error("GitHub must not be called when publishEnabled is false");
      },
      tirionExecutor: async ({ prompt, worktreePath }) => {
        if (prompt.includes("secrets.ts")) {
          throw new Error("HIGH-risk task must not execute");
        }
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const value = 3;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });

    assert.equal(hrResult.status, "COMPLETED");
    assert.equal(githubCalled, false);
    assert.ok(
      (hrResult.plan?.tasks.filter((t) => t.approvalStatus === "HUMAN_APPROVAL_REQUIRED").length ?? 0) >= 1
    );
    assert.ok((hrResult.engineer?.skippedBlocked ?? 0) >= 1);
    assert.ok((hrResult.engineer?.executed.length ?? 0) >= 1);

    const executedTaskId =
      hrResult.engineer?.executed.find((e) => e.status === "VERIFYING")?.taskId ?? "";
    assert.ok(executedTaskId.length > 0);
    assert.equal(getLatestCheckpoint(db, executedTaskId)?.stepName, "TESTS_PASSED");

    // Graceful cancellation mid-run via AbortController
    const ac = new AbortController();
    const cancelRes = await runOrchestrator({
      db,
      runId: "run_cancel",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      signal: ac.signal,
      maxStageRetries: 2,
      deps: {
        runScout: async () => {
          ac.abort(new Error("User requested stop"));
          return {
            runId: "run_cancel",
            repoPath: repoDir,
            scannedAt: new Date().toISOString(),
            filesScanned: 1,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          };
        },
        runPlanner: async () => {
          throw new Error("Planner must not run after cancellation");
        },
      },
    });

    assert.equal(cancelRes.status, "STOPPED");
    assert.equal(cancelRes.cancelled, true);
    const scoutStage = cancelRes.stages.find((s) => s.stageName === "SCOUT");
    assert.equal(scoutStage?.status, "CANCELLED");

    const runRow = db.prepare(`SELECT status FROM runs WHERE id = 'run_cancel'`).get() as {
      status: string;
    };
    assert.equal(runRow.status, "STOPPED");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("Orchestrator rejects concurrent RUNNING runId, resumes SKIPPED publishing stages when enabled, blocks promotion without Sonar, and cleans up signal handlers", async () => {
  const { repoDir, bareRemote } = initTestRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-orch-reg-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    // 1. Concurrent runId guard: second invocation while RUNNING is rejected
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const firstRunPromise = runOrchestrator({
      db,
      runId: "run_concurrent",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      deps: {
        runScout: async () => {
          firstStarted();
          await firstBlocked;
          return {
            runId: "run_concurrent",
            repoPath: repoDir,
            scannedAt: new Date().toISOString(),
            filesScanned: 1,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          };
        },
        runPlanner: async () => ({
          runId: "run_concurrent",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
      },
    });

    await startedPromise;
    await assert.rejects(
      () =>
        runOrchestrator({
          db,
          runId: "run_concurrent",
          repoPath: repoDir,
          worktreeBaseDir: wtBase,
          installSignalHandlers: false,
          publishEnabled: false,
        }),
      /already RUNNING/
    );
    releaseFirst();
    const firstDone = await firstRunPromise;
    assert.equal(firstDone.status, "COMPLETED");

    // 2. Dry-run (publishEnabled=false) -> Resume with publishEnabled=true runs previously SKIPPED publishing stages
    let scoutExecutions = 0;
    let draftExecutions = 0;
    let sonarExecutions = 0;
    let promoteExecutions = 0;

    const dryRun = await runOrchestrator({
      db,
      runId: "run_dry_then_pub",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      deps: {
        runScout: async () => {
          scoutExecutions++;
          return {
            runId: "run_dry_then_pub",
            repoPath: repoDir,
            scannedAt: new Date().toISOString(),
            filesScanned: 1,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          };
        },
        runPlanner: async () => ({
          runId: "run_dry_then_pub",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
      },
    });
    assert.equal(dryRun.status, "COMPLETED");
    assert.equal(scoutExecutions, 1);
    assert.equal(dryRun.stages.find((s) => s.stageName === "DRAFT_PR")?.status, "SKIPPED");
    assert.equal(dryRun.stages.find((s) => s.stageName === "SONAR_PR")?.status, "SKIPPED");
    assert.equal(dryRun.stages.find((s) => s.stageName === "PROMOTE_PR")?.status, "SKIPPED");

    const pubResume = await runOrchestrator({
      db,
      runId: "run_dry_then_pub",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: true,
      sonarEnabled: true,
      deps: {
        runScout: async () => {
          throw new Error("Completed SCOUT must not re-run");
        },
        runPlanner: async () => {
          throw new Error("Completed PLANNER must not re-run");
        },
        runEngineer: async () => {
          throw new Error("Completed ENGINEER must not re-run");
        },
        runLocalAudit: async () => {
          throw new Error("Completed LOCAL_AUDIT must not re-run");
        },
        publishDraftPrs: async () => {
          draftExecutions++;
          return { runId: "run_dry_then_pub", published: 0, resumed: 0, blocked: 0, failed: 0, outcomes: [] };
        },
        runSonarPrAnalysis: async () => {
          sonarExecutions++;
          return { runId: "run_dry_then_pub", results: [] };
        },
        promoteApprovedPrs: async () => {
          promoteExecutions++;
          return { runId: "run_dry_then_pub", published: 0, resumed: 0, blocked: 0, failed: 0, outcomes: [] };
        },
      },
    });
    assert.equal(pubResume.status, "COMPLETED");
    assert.equal(pubResume.resumed, true);
    assert.equal(scoutExecutions, 1);
    assert.equal(draftExecutions, 1);
    assert.equal(sonarExecutions, 1);
    assert.equal(promoteExecutions, 1);
    assert.equal(pubResume.stages.find((s) => s.stageName === "DRAFT_PR")?.status, "COMPLETED");
    assert.equal(pubResume.stages.find((s) => s.stageName === "SONAR_PR")?.status, "COMPLETED");
    assert.equal(pubResume.stages.find((s) => s.stageName === "PROMOTE_PR")?.status, "COMPLETED");

    // 3. publishEnabled=true with sonarEnabled=false never allows PR promotion
    let promoteCalledWithoutSonar = false;
    const noSonarRes = await runOrchestrator({
      db,
      runId: "run_pub_no_sonar",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: true,
      sonarEnabled: false,
      deps: {
        runScout: async () => ({
          runId: "run_pub_no_sonar",
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 1,
          filesSkipped: 0,
          findings: [],
          persistedCount: 0,
          deduplicatedCount: 0,
          summary: "ok",
        }),
        runPlanner: async () => ({
          runId: "run_pub_no_sonar",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
        publishDraftPrs: async () => ({
          runId: "run_pub_no_sonar",
          published: 0,
          resumed: 0,
          blocked: 0,
          failed: 0,
          outcomes: [],
        }),
        promoteApprovedPrs: async () => {
          promoteCalledWithoutSonar = true;
          throw new Error("Promotion must not execute when sonarEnabled=false");
        },
      },
    });
    assert.equal(noSonarRes.status, "COMPLETED");
    assert.equal(promoteCalledWithoutSonar, false);
    assert.equal(noSonarRes.stages.find((s) => s.stageName === "SONAR_PR")?.status, "SKIPPED");
    assert.equal(noSonarRes.stages.find((s) => s.stageName === "PROMOTE_PR")?.status, "SKIPPED");

    // 4. SIGINT and SIGTERM trigger controlled STOPPED shutdown and clean up listeners
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const beforeCount = process.listenerCount(sig);
      const beforeListeners = new Set(process.listeners(sig));

      const sigRes = await runOrchestrator({
        db,
        runId: `run_sig_${sig.toLowerCase()}`,
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        installSignalHandlers: true,
        publishEnabled: false,
        maxStageRetries: 2,
        deps: {
          runScout: async () => {
            const added = process.listeners(sig).filter((fn) => !beforeListeners.has(fn));
            assert.equal(added.length, 1);
            (added[0] as () => void)();
            return {
              runId: `run_sig_${sig.toLowerCase()}`,
              repoPath: repoDir,
              scannedAt: new Date().toISOString(),
              filesScanned: 1,
              filesSkipped: 0,
              findings: [],
              persistedCount: 0,
              deduplicatedCount: 0,
              summary: "ok",
            };
          },
          runPlanner: async () => {
            throw new Error(`Planner must not run after ${sig}`);
          },
        },
      });

      assert.equal(sigRes.status, "STOPPED");
      assert.equal(sigRes.cancelled, true);
      assert.equal(process.listenerCount(sig), beforeCount);
      assert.equal(
        sigRes.stages.some((s) => s.status === "SKIPPED"),
        false,
        "Aborted run must not persist SKIPPED stages"
      );
    }
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});
