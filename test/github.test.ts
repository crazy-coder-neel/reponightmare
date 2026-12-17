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
import { loadGitHubConfig } from "../src/github/client.js";
import { defaultGitPushExecutor, publishApprovedTasks } from "../src/github/publisher.js";
import type { GitHubConfig } from "../src/github/types.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import type { SonarConfig } from "../src/sonar/client.js";

const TEST_GH_CONFIG: GitHubConfig = {
  token: "ghp_test_github_secret_1234567890",
  owner: "test-org",
  repo: "test-repo",
  baseBranch: "main",
  apiUrl: "https://api.github.com",
};

const TEST_SONAR_CONFIG: SonarConfig = {
  token: "sqp_test_sonar_secret_1234567890",
  organization: "test-org",
  projectKey: "test-org_test-repo",
  hostUrl: "https://sonarcloud.io",
};

function initRepoWithBareRemote(): {
  repoDir: string;
  bareRemote: string;
  baselineSha: string;
} {
  const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-remote-"));
  execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareRemote]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "// TODO: fix\nexport const v = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "main"], { stdio: "ignore" });

  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  return { repoDir, bareRemote, baselineSha };
}

async function setupTaskThroughAudit(params: {
  db: ReturnType<typeof openAppDatabase>;
  runId: string;
  taskId: string;
  repoDir: string;
  wtBase: string;
  sonarStatus?: "OK" | "ERROR" | null;
}): Promise<{ worktreePath: string; commitSha: string }> {
  const baselineSha = execFileSync("git", ["-C", params.repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  createRun(params.db, {
    id: params.runId,
    repoOwner: "test-org",
    repoName: "test-repo",
    defaultBranch: "main",
    baselineSha,
    startedAt: "2026-12-17T00:00:00.000Z",
    deadlineAt: "2026-12-17T06:00:00.000Z",
  });
  recordIssueAndTask(params.db, {
    issueId: `iss_${params.taskId}`,
    taskId: params.taskId,
    runId: params.runId,
    fingerprint: `fp_${params.taskId}`,
    source: "STATIC_AUDIT",
    severity: "MINOR",
    title: "Fix TODO",
    details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
    priorityScore: 30,
    branchName: `reponightmare/${params.runId}/${params.taskId}`,
  });

  await runPlanner({ db: params.db, runId: params.runId });
  const eng = await runEngineer({
    db: params.db,
    runId: params.runId,
    repoPath: params.repoDir,
    worktreeBaseDir: params.wtBase,
    executor: async ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
      return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
    },
  });

  const worktreePath = eng.executed[0]?.worktreePath ?? "";
  const commitSha = eng.executed[0]?.commitSha ?? "";

  if (params.sonarStatus === null) {
    await runAuditor({
      db: params.db,
      runId: params.runId,
      commands: { build: null, typecheck: null, test: null },
    });
  } else {
    const repDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-rep-"));
    const repFile = path.join(repDir, "report-task.txt");
    fs.writeFileSync(repFile, `ceTaskId=ce_${params.taskId}\n`, "utf8");
    try {
      await runAuditor({
        db: params.db,
        runId: params.runId,
        commands: { build: null, typecheck: null, test: null },
        sonar: {
          config: TEST_SONAR_CONFIG,
          pollIntervalMs: 5,
          pollTimeoutMs: 500,
          scannerExecutor: async () => ({
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            durationMs: 5,
            timedOut: false,
            reportTaskPath: repFile,
          }),
          fetchFn: async (url) => {
            if (String(url).includes("/api/ce/task")) {
              return new Response(
                JSON.stringify({ task: { status: "SUCCESS", analysisId: `ana_${params.taskId}` } }),
                { status: 200 }
              );
            }
            return new Response(
              JSON.stringify({
                projectStatus: { status: params.sonarStatus ?? "OK", conditions: [] },
              }),
              { status: 200 }
            );
          },
        },
      });
    } finally {
      fs.rmSync(repDir, { recursive: true, force: true });
    }
  }

  return { worktreePath, commitSha };
}

test("loadGitHubConfig validates credentials and .env is ignored by git", () => {
  assert.throws(() => loadGitHubConfig({}, { loadEnvFile: false }), /GITHUB_TOKEN/);
  assert.throws(
    () => loadGitHubConfig({ GITHUB_TOKEN: "t", GITHUB_OWNER: "bad/owner" }, { loadEnvFile: false }),
    /GITHUB_OWNER/
  );
  assert.throws(
    () =>
      loadGitHubConfig(
        { GITHUB_TOKEN: "t", GITHUB_OWNER: "org", GITHUB_REPO: "../evil" },
        { loadEnvFile: false }
      ),
    /GITHUB_REPO/
  );

  assert.throws(
    () =>
      loadGitHubConfig(
        { GITHUB_TOKEN: "t", GITHUB_OWNER: "org", GITHUB_REPO: "repo", GITHUB_API_URL: "http://evil.com" },
        { loadEnvFile: false }
      ),
    /must use HTTPS/
  );

  // Verify .env is gitignored in the workspace
  execFileSync("git", ["check-ignore", "-q", ".env"]);
});

test("publishApprovedTasks pushes branch to bare remote, creates PR idempotently, never merges, and recovers", async () => {
  const { repoDir, bareRemote } = initRepoWithBareRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-log-"));
  const db = openAppDatabase(":memory:");

  try {
    const { commitSha } = await setupTaskThroughAudit({
      db,
      runId: "run_pub_ok",
      taskId: "tsk_pub_ok",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });

    const logger = createStructuredLogger({
      db,
      runId: "run_pub_ok",
      logDir,
      secretsToRedact: [TEST_GH_CONFIG.token, TEST_SONAR_CONFIG.token],
    });

    const apiCalls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      apiCalls.push(`${method} ${url}`);

      if (method === "GET" && url.endsWith("/repos/test-org/test-repo")) {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (method === "GET" && url.includes("/pulls?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/pulls")) {
        return new Response(
          JSON.stringify({
            number: 42,
            html_url: "https://github.com/test-org/test-repo/pull/42",
            state: "open",
            head: { ref: "reponightmare/run_pub_ok/tsk_pub_ok", sha: commitSha },
            base: { ref: "main" },
          }),
          { status: 201 }
        );
      }
      return new Response("Unexpected", { status: 404 });
    };

    const sum1 = await publishApprovedTasks({
      db,
      runId: "run_pub_ok",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: mockFetch,
      logger,
    });

    assert.equal(sum1.published, 1);
    assert.equal(sum1.outcomes[0]?.status, "PR_OPENED");
    assert.equal(sum1.outcomes[0]?.prNumber, 42);
    assert.equal(getLatestCheckpoint(db, "tsk_pub_ok")?.stepName, "PR_OPENED");

    // Verify no merge endpoint was ever called
    assert.equal(apiCalls.some((c) => c.includes("/merge")), false);

    // Verify remote branch exists in bareRemote with exact commitSha
    const remoteSha = execFileSync(
      "git",
      ["-C", bareRemote, "rev-parse", "refs/heads/reponightmare/run_pub_ok/tsk_pub_ok"],
      { encoding: "utf8" }
    ).trim();
    assert.equal(remoteSha, commitSha);

    // Re-running after PR_OPENED resumes from DB without creating duplicate PR
    const sum2 = await publishApprovedTasks({
      db,
      runId: "run_pub_ok",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: async (input, init) => {
        if ((init?.method ?? "GET") === "GET" && String(input).endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        throw new Error("Should not call PR endpoints when already in pull_requests");
      },
    });
    assert.equal(sum2.resumed, 1);
    assert.equal(sum2.outcomes[0]?.prNumber, 42);

    // Simulate interruption before DB insert: delete pull_requests row, remote branch & GitHub PR already exist -> reconciles idempotently
    db.prepare("DELETE FROM pull_requests WHERE task_id = 'tsk_pub_ok'").run();
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_pub_ok'").run();

    const sum3 = await publishApprovedTasks({
      db,
      runId: "run_pub_ok",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        if (method === "GET" && url.includes("/pulls?")) {
          return new Response(
            JSON.stringify([
              {
                number: 42,
                html_url: "https://github.com/test-org/test-repo/pull/42",
                state: "open",
                head: { ref: "reponightmare/run_pub_ok/tsk_pub_ok", sha: commitSha },
                base: { ref: "main" },
              },
            ]),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected call during recovery: ${method} ${url}`);
      },
    });
    assert.equal(sum3.resumed, 1);
    assert.equal(sum3.published, 0);

    // Ensure no credentials appear in persisted DB records or JSONL logs
    const prRow = db.prepare("SELECT * FROM pull_requests WHERE task_id = 'tsk_pub_ok'").get();
    const jsonl = fs.readFileSync(path.join(logDir, "run_pub_ok.jsonl"), "utf8");
    assert.equal(JSON.stringify(prRow).includes(TEST_GH_CONFIG.token), false);
    assert.equal(jsonl.includes(TEST_GH_CONFIG.token), false);
    assert.equal(jsonl.includes(TEST_SONAR_CONFIG.token), false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test("mandatory publishing gates block Sonar ERROR, missing Sonar, failed local audit, SHA mismatch, default branch, and redact API errors", async () => {
  const { repoDir, bareRemote } = initRepoWithBareRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-blk-"));
  const db = openAppDatabase(":memory:");

  const repoInfoFetch: typeof fetch = async (input) => {
    if (String(input).endsWith("/repos/test-org/test-repo")) {
      return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
    }
    return new Response(`Error leaking ${TEST_GH_CONFIG.token}`, { status: 500 });
  };

  try {
    // 1. Sonar ERROR blocks publishing
    await setupTaskThroughAudit({
      db,
      runId: "run_b_sonar_err",
      taskId: "tsk_b_se",
      repoDir,
      wtBase,
      sonarStatus: "ERROR",
    });
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_b_se'").run();
    const resSe = await publishApprovedTasks({
      db,
      runId: "run_b_sonar_err",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
    });
    assert.equal(resSe.blocked, 1);
    assert.equal(resSe.published, 0);

    // 2. Missing Sonar result blocks publishing
    await setupTaskThroughAudit({
      db,
      runId: "run_b_nosonar",
      taskId: "tsk_b_ns",
      repoDir,
      wtBase,
      sonarStatus: null,
    });
    const resNs = await publishApprovedTasks({
      db,
      runId: "run_b_nosonar",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
    });
    assert.equal(resNs.blocked, 1);

    // 3. Failed local audit blocks publishing
    await setupTaskThroughAudit({
      db,
      runId: "run_b_fa",
      taskId: "tsk_b_fa",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    db.prepare("UPDATE audit_reports SET decision = 'FAILED' WHERE task_id = 'tsk_b_fa'").run();
    const resFa = await publishApprovedTasks({
      db,
      runId: "run_b_fa",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
    });
    assert.equal(resFa.blocked, 1);

    // 4. Commit SHA mismatch blocks publishing
    const { worktreePath } = await setupTaskThroughAudit({
      db,
      runId: "run_b_sha",
      taskId: "tsk_b_sha",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 99;\n", "utf8");
    execFileSync("git", ["-C", worktreePath, "add", "-A"]);
    execFileSync("git", ["-C", worktreePath, "commit", "-m", "extra commit"], { stdio: "ignore" });
    const resSha = await publishApprovedTasks({
      db,
      runId: "run_b_sha",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
    });
    assert.equal(resSha.blocked, 1);
    assert.ok(resSha.outcomes[0]?.reason?.includes("Commit SHA mismatch"));

    // 5. Default branch publishing is rejected
    await setupTaskThroughAudit({
      db,
      runId: "run_b_def",
      taskId: "tsk_b_def",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    db.prepare("UPDATE tasks SET branch_name = 'main' WHERE id = 'tsk_b_def'").run();
    const resDef = await publishApprovedTasks({
      db,
      runId: "run_b_def",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
    });
    assert.equal(resDef.failed, 1);
    assert.ok(resDef.outcomes[0]?.reason?.includes("protected branch"));

    // 6. API error redacts GITHUB_TOKEN
    await setupTaskThroughAudit({
      db,
      runId: "run_b_api",
      taskId: "tsk_b_api",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    const resApi = await publishApprovedTasks({
      db,
      runId: "run_b_api",
      githubConfig: TEST_GH_CONFIG,
      fetchFn: repoInfoFetch,
      pushExecutor: () => {},
    });
    assert.equal(resApi.failed, 1);
    assert.equal(JSON.stringify(resApi).includes(TEST_GH_CONFIG.token), false);

    // 7. Divergent remote branch SHA refuses to overwrite (no force push)
    const { worktreePath: wtDiv, commitSha: shaDiv } = await setupTaskThroughAudit({
      db,
      runId: "run_b_div",
      taskId: "tsk_b_div",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    const branchDiv = "reponightmare/run_b_div/tsk_b_div";
    execFileSync("git", ["-C", wtDiv, "push", "origin", `refs/heads/${branchDiv}:refs/heads/${branchDiv}`], {
      stdio: "ignore",
    });
    assert.throws(
      () =>
        defaultGitPushExecutor({
          worktreePath: wtDiv,
          remote: "origin",
          branchName: branchDiv,
          expectedCommitSha: "0000000000000000000000000000000000000000",
        }),
      /Refusing to overwrite existing remote branch/
    );
    assert.ok(shaDiv.length > 0);

    // 8. HTTP 429 rate-limit handling redacts token
    await setupTaskThroughAudit({
      db,
      runId: "run_b_429",
      taskId: "tsk_b_429",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });
    const res429 = await publishApprovedTasks({
      db,
      runId: "run_b_429",
      githubConfig: TEST_GH_CONFIG,
      pushExecutor: () => {},
      fetchFn: async (input) => {
        if (String(input).endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        return new Response(`Rate limited ${TEST_GH_CONFIG.token}`, {
          status: 429,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" },
        });
      },
    });
    assert.equal(res429.failed, 1);
    assert.ok(res429.outcomes[0]?.reason?.includes("rate limit exceeded"));
    assert.equal(JSON.stringify(res429).includes(TEST_GH_CONFIG.token), false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("publishApprovedTasks rejects default-branch mismatch and existing PR with mismatched head SHA", async () => {
  const { repoDir, bareRemote } = initRepoWithBareRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-gh-mis-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    // 1. Default-branch mismatch throws before processing tasks
    await assert.rejects(
      () =>
        publishApprovedTasks({
          db,
          runId: "run_unused",
          githubConfig: TEST_GH_CONFIG,
          fetchFn: async () =>
            new Response(JSON.stringify({ default_branch: "develop" }), { status: 200 }),
        }),
      /does not match GitHub default branch/
    );

    // 2. Existing PR with mismatched head SHA blocks publishing
    await setupTaskThroughAudit({
      db,
      runId: "run_b_prmis",
      taskId: "tsk_b_prmis",
      repoDir,
      wtBase,
      sonarStatus: "OK",
    });

    const misRes = await publishApprovedTasks({
      db,
      runId: "run_b_prmis",
      githubConfig: TEST_GH_CONFIG,
      pushExecutor: () => {},
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(
            JSON.stringify([
              {
                number: 77,
                html_url: "https://github.com/test-org/test-repo/pull/77",
                head: { sha: "0000000000000000000000000000000000000000" },
              },
            ]),
            { status: 200 }
          );
        }
        throw new Error("Should not create PR when existing PR head SHA mismatches");
      },
    });
    assert.equal(misRes.blocked, 1);
    assert.equal(misRes.outcomes[0]?.prNumber, 77);
    assert.ok(misRes.outcomes[0]?.reason?.includes("head SHA"));
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});
