import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLocalAudit, runSonarPrAnalysis } from "../src/agents/auditor.js";
import { runEngineer } from "../src/agents/engineer.js";
import { runPlanner } from "../src/agents/planner.js";
import {
  createRun,
  getLatestCheckpoint,
  recordIssueAndTask,
  saveCheckpoint,
} from "../src/db/checkpoints.js";
import { openAppDatabase, withTransaction } from "../src/db/connection.js";
import { ensureFreePlanMigrations } from "../src/db/migrations.js";
import {
  promoteApprovedPullRequests,
  publishDraftPullRequests,
} from "../src/github/publisher.js";
import type { GitHubConfig } from "../src/github/types.js";
import { buildSonarScannerArgs, type SonarConfig } from "../src/sonar/client.js";

const GH_CFG: GitHubConfig = {
  token: "ghp_freeplan_test_secret_123456",
  owner: "test-org",
  repo: "test-repo",
  baseBranch: "main",
  apiUrl: "https://api.github.com",
};

const SONAR_CFG: SonarConfig = {
  token: "sqp_freeplan_test_secret_123456",
  organization: "test-org",
  projectKey: "test-org_test-repo",
  hostUrl: "https://sonarcloud.io",
};

function initRepoWithRemote(): { repoDir: string; bareRemote: string } {
  const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-remote-"));
  execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareRemote]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "// TODO: fix\nexport const v = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "main"], { stdio: "ignore" });
  return { repoDir, bareRemote };
}

test("ensureFreePlanMigrations preserves existing records, restores foreign_keys=ON, and rejects active transactions", () => {
  const db = openAppDatabase(":memory:");
  try {
    createRun(db, {
      id: "run_mig",
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_mig",
      taskId: "tsk_mig",
      runId: "run_mig",
      fingerprint: "fp_mig",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Mig test",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_mig/tsk_mig",
    });
    saveCheckpoint(db, {
      runId: "run_mig",
      taskId: "tsk_mig",
      stepName: "TIRION_DONE",
      nextStatus: "VERIFYING",
      lastCommitSha: "sha_1",
      state: { worktreePath: "/tmp/wt" },
    });

    // Must throw if called inside an active transaction
    assert.throws(() => {
      withTransaction(db, () => {
        ensureFreePlanMigrations(db);
      });
    }, /active/);

    // Run migrations and verify idempotency
    ensureFreePlanMigrations(db);
    ensureFreePlanMigrations(db);

    const fk = db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);

    const cp = getLatestCheckpoint(db, "tsk_mig");
    assert.equal(cp?.stepName, "TIRION_DONE");

    // New step DRAFT_PR_CREATED must now be accepted by rebuilt CHECK constraint
    saveCheckpoint(db, {
      runId: "run_mig",
      taskId: "tsk_mig",
      stepName: "DRAFT_PR_CREATED",
      nextStatus: "VERIFYING",
      state: { prNumber: 7 },
    });
    assert.equal(getLatestCheckpoint(db, "tsk_mig")?.stepName, "DRAFT_PR_CREATED");
  } finally {
    db.close();
  }
});

test("buildSonarScannerArgs emits PR analysis properties and omits sonar.branch.name", () => {
  const args = buildSonarScannerArgs({
    config: SONAR_CFG,
    branchName: "reponightmare/run_1/tsk_1",
    commitSha: "sha123",
    worktreePath: "/tmp/wt",
    pullRequest: {
      key: 17,
      branch: "reponightmare/run_1/tsk_1",
      base: "main",
    },
  });

  assert.ok(args.includes("-Dsonar.pullrequest.key=17"));
  assert.ok(args.includes("-Dsonar.pullrequest.branch=reponightmare/run_1/tsk_1"));
  assert.ok(args.includes("-Dsonar.pullrequest.base=main"));
  assert.equal(
    args.some((a) => a.startsWith("-Dsonar.branch.name=")),
    false
  );
});

test("Free-plan PR workflow: Engineer -> Local Audit -> Draft PR -> Sonar PR Analysis -> Promote -> Recover", async () => {
  const { repoDir, bareRemote } = initRepoWithRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-wt-"));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-rep-"));
  const db = openAppDatabase(":memory:");

  try {
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    createRun(db, {
      id: "run_fp",
      repoOwner: "test-org",
      repoName: "test-repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_fp",
      taskId: "tsk_fp",
      runId: "run_fp",
      fingerprint: "fp_fp",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_fp/tsk_fp",
    });

    await runPlanner({ db, runId: "run_fp" });
    const eng = await runEngineer({
      db,
      runId: "run_fp",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const commitSha = eng.executed[0]?.commitSha ?? "";
    assert.ok(commitSha);

    // 1. Local Audit
    const localAudit = await runLocalAudit({
      db,
      runId: "run_fp",
      commands: { build: null, typecheck: null, test: null },
    });
    assert.equal(localAudit.passed, 1);

    // 2. Draft PR creation
    let isRemoteDraft = true;
    let graphqlPromoteCalls = 0;
    const ghFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "GET" && url.endsWith("/repos/test-org/test-repo")) {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (method === "GET" && url.includes("/pulls?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/pulls")) {
        const body = JSON.parse(String(init?.body)) as { draft?: boolean };
        assert.equal(body.draft, true);
        return new Response(
          JSON.stringify({
            number: 101,
            html_url: "https://github.com/test-org/test-repo/pull/101",
            node_id: "PR_node_101",
            draft: true,
            state: "open",
            head: { ref: "reponightmare/run_fp/tsk_fp", sha: commitSha },
            base: { ref: "main" },
          }),
          { status: 201 }
        );
      }
      if (method === "GET" && url.endsWith("/pulls/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            html_url: "https://github.com/test-org/test-repo/pull/101",
            node_id: "PR_node_101",
            draft: isRemoteDraft,
            state: "open",
            head: { ref: "reponightmare/run_fp/tsk_fp", sha: commitSha },
            base: { ref: "main" },
          }),
          { status: 200 }
        );
      }
      if (method === "POST" && url.endsWith("/graphql")) {
        graphqlPromoteCalls++;
        isRemoteDraft = false;
        return new Response(
          JSON.stringify({
            data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_node_101", isDraft: false } } },
          }),
          { status: 200 }
        );
      }
      return new Response("Unexpected", { status: 404 });
    };

    const draftRes = await publishDraftPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: ghFetch,
    });
    assert.equal(draftRes.published, 1);
    assert.equal(draftRes.outcomes[0]?.status, "DRAFT_PR_CREATED");
    assert.equal(draftRes.outcomes[0]?.prNumber, 101);
    assert.equal(getLatestCheckpoint(db, "tsk_fp")?.stepName, "DRAFT_PR_CREATED");

    // Promotion before Sonar PR analysis must be BLOCKED (keeps PR as Draft)
    const preSonarPromote = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: ghFetch,
    });
    assert.equal(preSonarPromote.blocked, 1);
    assert.equal(graphqlPromoteCalls, 0);

    // 3. SonarQube PR Analysis (with PR args verified)
    const repFile = path.join(repDir, "report-task.txt");
    fs.writeFileSync(repFile, "ceTaskId=ce_fp_101\n", "utf8");
    let capturedArgs: readonly string[] = [];

    const sonarRes = await runSonarPrAnalysis({
      db,
      runId: "run_fp",
      sonar: {
        config: SONAR_CFG,
        pollIntervalMs: 5,
        pollTimeoutMs: 500,
        scannerExecutor: async ({ args }) => {
          capturedArgs = args;
          return {
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            durationMs: 5,
            timedOut: false,
            reportTaskPath: repFile,
          };
        },
        fetchFn: async (url) => {
          if (String(url).includes("/api/ce/task")) {
            return new Response(
              JSON.stringify({ task: { status: "SUCCESS", analysisId: "ana_fp_101" } }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }),
            { status: 200 }
          );
        },
      },
    });
    assert.equal(sonarRes.results[0]?.passed, true);
    assert.equal(sonarRes.results[0]?.prNumber, 101);
    assert.ok(capturedArgs.includes("-Dsonar.pullrequest.key=101"));
    assert.equal(getLatestCheckpoint(db, "tsk_fp")?.stepName, "SONAR_PASSED");

    // 4. Promote Draft PR -> Ready for Review
    const promoteRes = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: ghFetch,
    });
    assert.equal(promoteRes.published, 1);
    assert.equal(promoteRes.outcomes[0]?.status, "PR_OPENED");
    assert.equal(graphqlPromoteCalls, 1);
    assert.equal(getLatestCheckpoint(db, "tsk_fp")?.stepName, "PR_OPENED");

    // 5. Crash recovery: simulate crash after GraphQL promotion succeeded (isRemoteDraft=false) before SQLite update
    db.prepare("UPDATE pull_requests SET is_draft = 1 WHERE pr_number = 101").run();
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_fp'").run();

    const recoveredPromote = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: ghFetch,
    });
    assert.equal(recoveredPromote.resumed, 1);
    assert.equal(recoveredPromote.outcomes[0]?.status, "RESUMED");
    // Must NOT repeat GraphQL mutation when live GitHub PR is already non-draft
    assert.equal(graphqlPromoteCalls, 1);

    // 6. Wrong PR number in sonar_analyses blocks promotion
    db.prepare("UPDATE pull_requests SET is_draft = 1 WHERE pr_number = 101").run();
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_fp'").run();
    db.prepare("UPDATE sonar_analyses SET pr_number = 999 WHERE task_id = 'tsk_fp'").run();

    const wrongPrPromote = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: ghFetch,
    });
    assert.equal(wrongPrPromote.blocked, 1);
    assert.ok(wrongPrPromote.outcomes[0]?.reason?.includes("does not match PR #101"));

    // 7. Closed PR blocks promotion without calling markPullRequestReadyForReview
    db.prepare("UPDATE sonar_analyses SET pr_number = 101 WHERE task_id = 'tsk_fp'").run();
    const closedPrFetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "GET" && String(input).endsWith("/pulls/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            html_url: "https://github.com/test-org/test-repo/pull/101",
            node_id: "PR_node_101",
            draft: true,
            state: "closed",
            head: { ref: "reponightmare/run_fp/tsk_fp", sha: commitSha },
            base: { ref: "main" },
          }),
          { status: 200 }
        );
      }
      throw new Error("Should not call GraphQL on closed PR");
    };
    const closedPromote = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: closedPrFetch,
    });
    assert.equal(closedPromote.blocked, 1);
    assert.ok(closedPromote.outcomes[0]?.reason?.includes("not open"));

    // 8. GraphQL error during promotion fails safely and leaves is_draft=1
    const gqlErrFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/pulls/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            html_url: "https://github.com/test-org/test-repo/pull/101",
            node_id: "PR_node_101",
            draft: true,
            state: "open",
            head: { ref: "reponightmare/run_fp/tsk_fp", sha: commitSha },
            base: { ref: "main" },
          }),
          { status: 200 }
        );
      }
      if (method === "POST" && url.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({ errors: [{ message: `Forbidden ${GH_CFG.token}` }] }),
          { status: 200 }
        );
      }
      return new Response("Unexpected", { status: 404 });
    };
    const gqlErrRes = await promoteApprovedPullRequests({
      db,
      runId: "run_fp",
      githubConfig: GH_CFG,
      fetchFn: gqlErrFetch,
    });
    assert.equal(gqlErrRes.failed, 1);
    assert.equal(JSON.stringify(gqlErrRes).includes(GH_CFG.token), false);
    const prAfterGqlErr = db
      .prepare("SELECT is_draft FROM pull_requests WHERE pr_number = 101")
      .get() as { is_draft: number };
    assert.equal(prAfterGqlErr.is_draft, 1);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("existing Draft PR reconciliation validates headSha and rejects mismatched SHA", async () => {
  const { repoDir, bareRemote } = initRepoWithRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-rec-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const setup = async (runId: string, taskId: string) => {
      createRun(db, {
        id: runId,
        repoOwner: "test-org",
        repoName: "test-repo",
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
          fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 3;\n", "utf8");
          return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
        },
      });
      await runLocalAudit({
        db,
        runId,
        commands: { build: null, typecheck: null, test: null },
      });
      return eng.executed[0]?.commitSha ?? "";
    };

    // 1. Existing Draft PR with matching SHA reconciles without POST /pulls
    const sha1 = await setup("run_ex_ok", "tsk_ex_ok");
    let postCalls = 0;
    const matchRes = await publishDraftPullRequests({
      db,
      runId: "run_ex_ok",
      githubConfig: GH_CFG,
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
                number: 202,
                html_url: "https://github.com/test-org/test-repo/pull/202",
                node_id: "PR_node_202",
                draft: true,
                state: "open",
                head: { ref: "reponightmare/run_ex_ok/tsk_ex_ok", sha: sha1 },
                base: { ref: "main" },
              },
            ]),
            { status: 200 }
          );
        }
        if (method === "POST") postCalls++;
        return new Response("Unexpected", { status: 404 });
      },
    });
    assert.equal(matchRes.resumed, 1);
    assert.equal(matchRes.outcomes[0]?.prNumber, 202);
    assert.equal(postCalls, 0);

    // 2. Existing PR with mismatched headSha is rejected
    await setup("run_ex_bad", "tsk_ex_bad");
    const mismatchRes = await publishDraftPullRequests({
      db,
      runId: "run_ex_bad",
      githubConfig: GH_CFG,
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
                number: 203,
                html_url: "https://github.com/test-org/test-repo/pull/203",
                node_id: "PR_node_203",
                draft: true,
                state: "open",
                head: { ref: "reponightmare/run_ex_bad/tsk_ex_bad", sha: "deadbeef00000000" },
                base: { ref: "main" },
              },
            ]),
            { status: 200 }
          );
        }
        return new Response("Unexpected", { status: 404 });
      },
    });
    assert.equal(mismatchRes.blocked, 1);
    assert.ok(mismatchRes.outcomes[0]?.reason?.includes("head SHA"));
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("cached Sonar checkpoint with missing or different prNumber is not reused for PR analysis", async () => {
  const { repoDir, bareRemote } = initRepoWithRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-son-wt-"));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-son-rep-"));
  const db = openAppDatabase(":memory:");

  try {
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    createRun(db, {
      id: "run_son_pr",
      repoOwner: "test-org",
      repoName: "test-repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });
    recordIssueAndTask(db, {
      issueId: "iss_sp",
      taskId: "tsk_sp",
      runId: "run_son_pr",
      fingerprint: "fp_sp",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "t" },
      priorityScore: 30,
      branchName: "reponightmare/run_son_pr/tsk_sp",
    });
    await runPlanner({ db, runId: "run_son_pr" });
    const eng = await runEngineer({
      db,
      runId: "run_son_pr",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 4;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });
    const commitSha = eng.executed[0]?.commitSha ?? "";
    await runLocalAudit({
      db,
      runId: "run_son_pr",
      commands: { build: null, typecheck: null, test: null },
    });
    await publishDraftPullRequests({
      db,
      runId: "run_son_pr",
      githubConfig: GH_CFG,
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        if (method === "GET" && url.includes("/pulls?")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/pulls")) {
          return new Response(
            JSON.stringify({
              number: 303,
              html_url: "https://github.com/test-org/test-repo/pull/303",
              node_id: "PR_node_303",
              draft: true,
              state: "open",
              head: { ref: "reponightmare/run_son_pr/tsk_sp", sha: commitSha },
              base: { ref: "main" },
            }),
            { status: 201 }
          );
        }
        return new Response("Unexpected", { status: 404 });
      },
    });

    // Inject a stale non-PR SONAR_SCANNER_DONE checkpoint (no prNumber)
    db.prepare(
      `INSERT INTO audit_checkpoints (run_id, task_id, commit_sha, stage, result_json, completed_at)
       VALUES (?, ?, ?, 'SONAR_SCANNER_DONE', ?, ?)`
    ).run(
      "run_son_pr",
      "tsk_sp",
      commitSha,
      JSON.stringify({ ceTaskId: "stale_non_pr_ce" }),
      new Date().toISOString()
    );

    const repFile = path.join(repDir, "report-task.txt");
    fs.writeFileSync(repFile, "ceTaskId=fresh_pr_303_ce\n", "utf8");
    let scannerInvocations = 0;
    let polledCeId = "";

    const res1 = await runSonarPrAnalysis({
      db,
      runId: "run_son_pr",
      sonar: {
        config: SONAR_CFG,
        pollIntervalMs: 5,
        pollTimeoutMs: 500,
        scannerExecutor: async () => {
          scannerInvocations++;
          return {
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            durationMs: 5,
            timedOut: false,
            reportTaskPath: repFile,
          };
        },
        fetchFn: async (url) => {
          if (String(url).includes("/api/ce/task")) {
            polledCeId = new URL(String(url)).searchParams.get("id") ?? "";
            return new Response(
              JSON.stringify({ task: { status: "SUCCESS", analysisId: "ana_303" } }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }),
            { status: 200 }
          );
        },
      },
    });

    assert.equal(scannerInvocations, 1);
    assert.equal(polledCeId, "fresh_pr_303_ce");
    assert.equal(res1.results[0]?.passed, true);

    // Inject a cached SONAR_SCANNER_DONE for a DIFFERENT PR number (999) and clear sonar_analyses/SONAR_GATE_CHECKED
    db.prepare("DELETE FROM sonar_analyses WHERE task_id = 'tsk_sp'").run();
    db.prepare(
      "DELETE FROM audit_checkpoints WHERE task_id = 'tsk_sp' AND stage = 'SONAR_GATE_CHECKED'"
    ).run();
    db.prepare(
      "UPDATE audit_checkpoints SET result_json = ? WHERE task_id = 'tsk_sp' AND stage = 'SONAR_SCANNER_DONE'"
    ).run(JSON.stringify({ ceTaskId: "wrong_pr_999_ce", prNumber: 999 }));

    await runSonarPrAnalysis({
      db,
      runId: "run_son_pr",
      sonar: {
        config: SONAR_CFG,
        pollIntervalMs: 5,
        pollTimeoutMs: 500,
        scannerExecutor: async () => {
          scannerInvocations++;
          return {
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            durationMs: 5,
            timedOut: false,
            reportTaskPath: repFile,
          };
        },
        fetchFn: async (url) => {
          if (String(url).includes("/api/ce/task")) {
            polledCeId = new URL(String(url)).searchParams.get("id") ?? "";
            return new Response(
              JSON.stringify({ task: { status: "SUCCESS", analysisId: "ana_303_b" } }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }),
            { status: 200 }
          );
        },
      },
    });

    assert.equal(scannerInvocations, 2);
    assert.equal(polledCeId, "fresh_pr_303_ce");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});

test("publishDraftPullRequests enforces gates, resumes from DB, redacts errors, and checks default branch", async () => {
  const { repoDir, bareRemote } = initRepoWithRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-fp-gates-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const setupTask = async (runId: string, taskId: string, runAudit = true) => {
      createRun(db, {
        id: runId,
        repoOwner: "test-org",
        repoName: "test-repo",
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
          fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 4;\n", "utf8");
          return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
        },
      });
      if (runAudit) {
        await runLocalAudit({
          db,
          runId,
          commands: { build: null, typecheck: null, test: null },
        });
      }
      return {
        worktreePath: eng.executed[0]?.worktreePath ?? "",
        commitSha: eng.executed[0]?.commitSha ?? "",
      };
    };

    const baseFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/test-org/test-repo")) {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (url.includes("/pulls?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    // 1. Default-branch mismatch throws before processing tasks
    await assert.rejects(
      () =>
        publishDraftPullRequests({
          db,
          runId: "run_unused",
          githubConfig: GH_CFG,
          fetchFn: async () =>
            new Response(JSON.stringify({ default_branch: "develop" }), { status: 200 }),
        }),
      /does not match GitHub default branch/
    );

    // 2. Unapproved HIGH-risk task is blocked
    await setupTask("run_dr_hr", "tsk_dr_hr");
    db.prepare(
      "UPDATE task_plans SET risk_level = 'HIGH', approval_status = 'HUMAN_APPROVAL_REQUIRED' WHERE task_id = 'tsk_dr_hr'"
    ).run();
    const hrRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_hr",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: baseFetch,
    });
    assert.equal(hrRes.blocked, 1);
    assert.ok(hrRes.outcomes[0]?.reason?.includes("HIGH-risk"));

    // 3. Missing and FAILED local audit reports block Draft PR creation
    await setupTask("run_dr_noaud", "tsk_dr_noaud", false);
    db.prepare("UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_dr_noaud'").run();
    const noAudRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_noaud",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: baseFetch,
    });
    assert.equal(noAudRes.blocked, 1);
    assert.ok(noAudRes.outcomes[0]?.reason?.includes("MISSING"));

    await setupTask("run_dr_faud", "tsk_dr_faud");
    db.prepare("UPDATE audit_reports SET decision = 'FAILED' WHERE task_id = 'tsk_dr_faud'").run();
    const fAudRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_faud",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: baseFetch,
    });
    assert.equal(fAudRes.blocked, 1);
    assert.ok(fAudRes.outcomes[0]?.reason?.includes("FAILED"));

    // 4. Missing commit SHA is blocked
    await setupTask("run_dr_nosha", "tsk_dr_nosha");
    db.prepare("UPDATE tasks SET last_commit_sha = NULL WHERE id = 'tsk_dr_nosha'").run();
    const noShaRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_nosha",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: baseFetch,
    });
    assert.equal(noShaRes.blocked, 1);
    assert.ok(noShaRes.outcomes[0]?.reason?.includes("Missing Engineer commit SHA"));

    // 5. Worktree HEAD SHA mismatch is blocked
    const { worktreePath: wtMis } = await setupTask("run_dr_wtmis", "tsk_dr_wtmis");
    fs.writeFileSync(path.join(wtMis, "src", "app.ts"), "export const v = 99;\n", "utf8");
    execFileSync("git", ["-C", wtMis, "add", "-A"]);
    execFileSync("git", ["-C", wtMis, "commit", "-m", "extra commit"], { stdio: "ignore" });
    const wtMisRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_wtmis",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: baseFetch,
    });
    assert.equal(wtMisRes.blocked, 1);
    assert.ok(wtMisRes.outcomes[0]?.reason?.includes("Commit SHA mismatch"));

    // 6. Existing pull_requests DB row resumes without pushing or calling POST /pulls
    const { commitSha: shaResume } = await setupTask("run_dr_res", "tsk_dr_res");
    db.prepare(
      `INSERT INTO pull_requests (id, task_id, pr_number, pr_url, branch_name, head_sha, is_draft, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "pr_existing_1",
      "tsk_dr_res",
      88,
      "https://github.com/test-org/test-repo/pull/88",
      "reponightmare/run_dr_res/tsk_dr_res",
      shaResume,
      1,
      "2026-12-17T00:00:00.000Z"
    );
    let pushCalls = 0;
    const resumeRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_res",
      githubConfig: GH_CFG,
      pushExecutor: () => {
        pushCalls++;
      },
      fetchFn: baseFetch,
    });
    assert.equal(resumeRes.resumed, 1);
    assert.equal(resumeRes.published, 0);
    assert.equal(resumeRes.outcomes[0]?.status, "RESUMED");
    assert.equal(resumeRes.outcomes[0]?.prNumber, 88);
    assert.equal(pushCalls, 0);

    // 7. Secret redaction when pushExecutor throws and when createPullRequest fails
    await setupTask("run_dr_pusherr", "tsk_dr_pusherr");
    const pushErrRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_pusherr",
      githubConfig: GH_CFG,
      pushExecutor: () => {
        throw new Error(`git push failed using ${GH_CFG.token}`);
      },
      fetchFn: baseFetch,
    });
    assert.equal(pushErrRes.failed, 1);
    assert.equal(JSON.stringify(pushErrRes).includes(GH_CFG.token), false);

    await setupTask("run_dr_prerr", "tsk_dr_prerr");
    const prErrRes = await publishDraftPullRequests({
      db,
      runId: "run_dr_prerr",
      githubConfig: GH_CFG,
      pushExecutor: () => {},
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/repos/test-org/test-repo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        if ((init?.method ?? "GET") === "GET" && url.includes("/pulls?")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if ((init?.method ?? "GET") === "POST" && url.endsWith("/pulls")) {
          return new Response(`Validation failed ${GH_CFG.token}`, { status: 422 });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    assert.equal(prErrRes.failed, 1);
    assert.equal(JSON.stringify(prErrRes).includes(GH_CFG.token), false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareRemote, { recursive: true, force: true });
  }
});
