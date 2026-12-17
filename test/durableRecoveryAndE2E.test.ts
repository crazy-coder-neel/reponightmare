import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRun, recordIssueAndTask } from "../src/db/checkpoints.js";
import { openAppDatabase } from "../src/db/connection.js";
import { cleanupDependencyCache } from "../src/engineer/dependencyCache.js";
import { runOrchestrator } from "../src/orchestrator/engine.js";
import {
  listOmegaToolJournalRecords,
  SqliteRepoNightmareJournalStore,
} from "../src/orchestrator/journal.js";
import {
  ensureOrchestrationSchema,
  listOrchestrationStages,
  OrchestrationOwnershipError,
  startOrResumeOrchestrationRun,
} from "../src/orchestrator/schema.js";
import type { GitHubConfig } from "../src/github/types.js";
import type { RunOrchestratorParams } from "../src/orchestrator/types.js";
import type { SonarConfig } from "../src/sonar/client.js";

function initGitRepoWithBareRemote(): {
  repoDir: string;
  bareDir: string;
  baselineSha: string;
} {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-bare-"));
  execFileSync("git", ["init", "--bare", "-b", "main", bareDir], { stdio: "ignore" });

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareDir]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({
      name: "e2e-fixture",
      version: "1.0.0",
      scripts: {
        build: "node -e \"process.exit(0)\"",
        test: "node -e \"process.exit(0)\"",
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "package-lock.json"),
    JSON.stringify({ name: "e2e-fixture", lockfileVersion: 3 }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "app.ts"),
    "// TODO: fix low risk\nexport const x = 1;\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "test", "app.test.ts"),
    "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
    "utf8"
  );

  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "main"], { stdio: "ignore" });
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { repoDir, bareDir, baselineSha };
}

function makeGitHubMock(opts: {
  expectedOwner: string;
  expectedRepo: string;
  headShaLookup?: () => string;
}) {
  const prs = new Map<
    number,
    { number: number; headRef: string; headSha: string; draft: boolean; state: "open" | "closed" }
  >();
  let nextPr = 10;
  let createCalls = 0;
  let promoteCalls = 0;
  let mergeCalls = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.endsWith(`/repos/${opts.expectedOwner}/${opts.expectedRepo}`)) {
      return new Response(JSON.stringify({ default_branch: "main", private: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.includes(`/repos/${opts.expectedOwner}/${opts.expectedRepo}/pulls?`)) {
      const parsed = new URL(url);
      const head = parsed.searchParams.get("head") ?? "";
      const branch = head.includes(":") ? head.split(":")[1] : head;
      const matches = [...prs.values()]
        .filter((p) => p.headRef === branch && p.state === "open")
        .map((p) => ({
          number: p.number,
          html_url: `https://github.com/${opts.expectedOwner}/${opts.expectedRepo}/pull/${p.number}`,
          node_id: `PR_node_${p.number}`,
          draft: p.draft,
          state: p.state,
          head: { sha: p.headSha, ref: p.headRef },
        }));
      return new Response(JSON.stringify(matches), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const singlePrMatch = url.match(/\/pulls\/(\d+)$/);
    if (singlePrMatch && method === "GET") {
      const num = Number(singlePrMatch[1]);
      const p = prs.get(num);
      if (!p) return new Response("Not Found", { status: 404 });
      return new Response(
        JSON.stringify({
          number: p.number,
          html_url: `https://github.com/${opts.expectedOwner}/${opts.expectedRepo}/pull/${p.number}`,
          node_id: `PR_node_${p.number}`,
          draft: p.draft,
          state: p.state,
          head: { sha: p.headSha, ref: p.headRef },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url.endsWith(`/repos/${opts.expectedOwner}/${opts.expectedRepo}/pulls`) && method === "POST") {
      createCalls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        head: string;
        draft?: boolean;
      };
      const prNum = nextPr++;
      const headSha = opts.headShaLookup?.() ?? "unknown";
      prs.set(prNum, {
        number: prNum,
        headRef: body.head,
        headSha,
        draft: body.draft !== false,
        state: "open",
      });
      return new Response(
        JSON.stringify({
          number: prNum,
          html_url: `https://github.com/${opts.expectedOwner}/${opts.expectedRepo}/pull/${prNum}`,
          node_id: `PR_node_${prNum}`,
          draft: body.draft !== false,
          state: "open",
          head: { sha: headSha, ref: body.head },
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      );
    }

    if (url.endsWith("/graphql") && method === "POST") {
      promoteCalls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        variables?: { pullRequestId?: string };
      };
      const nodeId = body.variables?.pullRequestId ?? "";
      const num = Number(nodeId.replace("PR_node_", ""));
      const p = prs.get(num);
      if (p) p.draft = false;
      return new Response(
        JSON.stringify({
          data: { markPullRequestReadyForReview: { pullRequest: { id: nodeId, isDraft: false } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url.includes("/merge")) {
      mergeCalls++;
      return new Response("Forbidden merge", { status: 403 });
    }

    return new Response(`Unhandled GitHub URL: ${method} ${url}`, { status: 500 });
  };

  return {
    fetchFn,
    prs,
    seedExistingDraftPr(prNumber: number, headRef: string, headSha: string) {
      prs.set(prNumber, { number: prNumber, headRef, headSha, draft: true, state: "open" });
    },
    getStats: () => ({ createCalls, promoteCalls, mergeCalls }),
  };
}

function makeSonarMock(opts: { gateStatus: "OK" | "ERROR" }) {
  let scannerCalls = 0;
  let ceStatus: "OK" | "ERROR" = opts.gateStatus;
  let failOnce = false;

  const scannerExecutor = async (p: {
    worktreePath: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    timeoutSeconds: number;
    secretsToRedact: readonly string[];
  }) => {
    scannerCalls++;
    const workingDirArg = p.args.find((a) => a.startsWith("-Dsonar.working.directory="));
    const workingDir = workingDirArg
      ? workingDirArg.slice("-Dsonar.working.directory=".length)
      : path.join(p.worktreePath, ".scannerwork");
    const reportTaskFile = path.join(workingDir, "report-task.txt");
    fs.mkdirSync(path.dirname(reportTaskFile), { recursive: true });
    fs.writeFileSync(
      reportTaskFile,
      [
        "projectKey=org_repo",
        "serverUrl=https://sonarcloud.io",
        `ceTaskId=ce_task_${scannerCalls}`,
        "ceTaskUrl=https://sonarcloud.io/api/ce/task?id=ce_task_1",
      ].join("\n"),
      "utf8"
    );
    return {
      exitCode: 0,
      stdout: "scanner ok",
      stderr: "",
      durationMs: 5,
      timedOut: false,
      reportTaskPath: reportTaskFile,
    };
  };

  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/ce/task")) {
      if (failOnce) {
        failOnce = false;
        return new Response("Temporary Sonar error", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          task: {
            id: "ce_task_1",
            status: "SUCCESS",
            analysisId: "analysis_1",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.includes("/api/qualitygates/project_status")) {
      return new Response(
        JSON.stringify({
          projectStatus: { status: ceStatus, conditions: [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(`Unhandled Sonar URL: ${url}`, { status: 500 });
  };

  return {
    scannerExecutor,
    fetchFn,
    setGateStatus: (s: "OK" | "ERROR") => {
      ceStatus = s;
    },
    setFailNextCePollOnce: () => {
      failOnce = true;
    },
    getScannerCalls: () => scannerCalls,
  };
}

test("5C.6: SqliteRepoNightmareJournalStore enforces owner fencing, redacts secrets, and supports get/list/prune", async () => {
  const db = openAppDatabase(":memory:");
  try {
    ensureOrchestrationSchema(db);
    createRun(db, {
      id: "run_j",
      repoOwner: "o",
      repoName: "r",
      defaultBranch: "main",
      baselineSha: "abc",
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    startOrResumeOrchestrationRun(db, {
      runId: "run_j",
      omegaWorkflowId: "w",
      startedAt: new Date().toISOString(),
      ownerId: "owner_1",
      ownerPid: process.pid,
      ownerHost: os.hostname(),
      leaseDurationMs: 60_000,
    });

    const store1 = new SqliteRepoNightmareJournalStore({
      db,
      runId: "run_j",
      expectedOwnerId: "owner_1",
      secretsToRedact: ["SECRET_VAL_123"],
    });
    await store1.save({
      taskId: "run_j",
      epochId: "owner_1",
      stepId: "s1",
      idempotencyKey: "k1",
      stepKind: "activity",
      status: "started",
      input: { a: 1 },
    });
    await store1.save({
      taskId: "run_j",
      epochId: "owner_1",
      stepId: "s1",
      idempotencyKey: "k1",
      stepKind: "activity",
      status: "succeeded",
      input: { a: 1 },
      result: { msg: "ok SECRET_VAL_123" },
    });

    const got = await store1.get("k1");
    assert.equal(got?.status, "succeeded");
    assert.equal(JSON.stringify(got).includes("SECRET_VAL_123"), false);
    assert.equal((await store1.list({ taskId: "run_j" })).length, 1);

    // Change owner -> old owner write must throw OrchestrationOwnershipError
    db.prepare(`UPDATE orchestration_runs SET owner_id = 'owner_2' WHERE run_id = 'run_j'`).run();
    await assert.rejects(
      () =>
        store1.save({
          taskId: "run_j",
          epochId: "owner_1",
          stepId: "s2",
          idempotencyKey: "k2",
          stepKind: "activity",
          status: "started",
        }),
      OrchestrationOwnershipError
    );

    assert.equal(await store1.prune({ taskId: "run_j" }), 1);
    assert.equal((await store1.list({ taskId: "run_j" })).length, 0);
  } finally {
    db.close();
  }
});

test("5C.6.1: SqliteRepoNightmareJournalStore safely redacts secrets with quotes, backslashes, nested objects, and Errors", async () => {
  const db = openAppDatabase(":memory:");
  try {
    ensureOrchestrationSchema(db);
    createRun(db, {
      id: "run_j_special",
      repoOwner: "o",
      repoName: "r",
      defaultBranch: "main",
      baselineSha: "abc",
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    startOrResumeOrchestrationRun(db, {
      runId: "run_j_special",
      omegaWorkflowId: "w",
      startedAt: new Date().toISOString(),
      ownerId: "owner_1",
      ownerPid: process.pid,
      ownerHost: os.hostname(),
      leaseDurationMs: 60_000,
    });

    const quoteSecret = 'sec"with"quotes_1234';
    const slashSecret = "sec\\with\\slashes_5678";
    const bothSecret = 'sec"both\\chars_9012';
    const store = new SqliteRepoNightmareJournalStore({
      db,
      runId: "run_j_special",
      expectedOwnerId: "owner_1",
      secretsToRedact: [quoteSecret, slashSecret, bothSecret],
    });

    const errVal = new Error(`boom ${bothSecret}`);
    await store.save({
      taskId: "run_j_special",
      epochId: "owner_1",
      stepId: "s_special",
      idempotencyKey: "k_special",
      stepKind: "activity",
      status: "succeeded",
      input: { q: quoteSecret },
      result: {
        nested: {
          s: slashSecret,
          b: bothSecret,
          errMsg: errVal.message,
          errObj: errVal as unknown as never,
        },
      },
      error: `err ${quoteSecret} ${slashSecret}`,
    });

    const persisted = await store.get("k_special");
    assert.ok(persisted);
    assert.equal(persisted.protocol, "omega-durable-task-journal-record/v0");
    assert.equal(persisted.status, "succeeded");
    const serialized = JSON.stringify(persisted);
    assert.equal(serialized.includes(quoteSecret), false);
    assert.equal(serialized.includes(slashSecret), false);
    assert.equal(serialized.includes(bothSecret), false);
    assert.ok(serialized.includes("[REDACTED]"));
  } finally {
    db.close();
  }
});

test("5C.6: crash recovery across all 7 stages and concurrent recovery protection", async () => {
  const { repoDir, bareDir, baselineSha } = initGitRepoWithBareRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-rec-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-rec-cache-"));
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-rec-db-")), "app.db");
  const db1 = openAppDatabase(dbPath);
  const db2 = openAppDatabase(dbPath);

  try {
    const runId = "run_5c6_crash";
    const ghMock = makeGitHubMock({ expectedOwner: "org", expectedRepo: "repo" });
    const sonarMock = makeSonarMock({ gateStatus: "OK" });
    const ghCfg: GitHubConfig = {
      token: "ghp_mock_1234567890123456",
      owner: "org",
      repo: "repo",
      baseBranch: "main",
      apiUrl: "https://api.github.com",
    };
    const sonarCfg: SonarConfig = {
      token: "squ_mock_1234567890123456",
      organization: "org",
      projectKey: "org_repo",
      hostUrl: "https://sonarcloud.io",
    };

    const calls = { scout: 0, planner: 0, engineer: 0, audit: 0, draft: 0, sonar: 0, promote: 0 };

    // Crash points: fail after Scout, then Engineer, then LocalAudit, then DraftPR (external PR exists!), then Sonar
    const makeDeps = (failAt?: "PLANNER" | "LOCAL_AUDIT" | "DRAFT_PR" | "SONAR_PR" | "PROMOTE_PR") => ({
      runScout: async () => {
        calls.scout++;
        return {
          runId,
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 1,
          filesSkipped: 0,
          findings: [],
          persistedCount: 1,
          deduplicatedCount: 0,
          summary: "ok",
        };
      },
      runPlanner: async () => {
        calls.planner++;
        if (failAt === "PLANNER") throw new Error("Simulated crash before PLANNER completes");
        return {
          runId,
          generatedAt: new Date().toISOString(),
          tasks: [],
          autoEligibleCount: 1,
          verificationRequiredCount: 0,
          humanApprovalRequiredCount: 0,
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          summary: "ok",
        };
      },
      runEngineer: async () => {
        calls.engineer++;
        return {
          runId,
          executed: [],
          skippedBlocked: 0,
          failed: 0,
          resumed: 0,
        };
      },
      runLocalAudit: async () => {
        calls.audit++;
        if (failAt === "LOCAL_AUDIT") throw new Error("Simulated crash during LOCAL_AUDIT");
        return { runId, records: [], passed: 1, failed: 0, needsHumanReview: 0, resumed: 0 };
      },
      publishDraftPrs: async () => {
        calls.draft++;
        if (failAt === "DRAFT_PR") {
          // Simulate external Draft PR created right before crash & checkpoint persistence
          ghMock.seedExistingDraftPr(77, `reponightmare/${runId}/tsk_1`, baselineSha);
          throw new Error("Simulated crash after external Draft PR creation");
        }
        return { runId, published: 1, skipped: 0, failed: 0, resumed: 0, blocked: 0, outcomes: [] };
      },
      runSonarPrAnalysis: async () => {
        calls.sonar++;
        if (failAt === "SONAR_PR") throw new Error("Simulated crash during SONAR_PR");
        return { runId, results: [] };
      },
      promoteApprovedPrs: async () => {
        calls.promote++;
        if (failAt === "PROMOTE_PR") throw new Error("Simulated crash before PROMOTE_PR");
        return { runId, published: 1, skipped: 0, failed: 0, resumed: 0, blocked: 0, outcomes: [] };
      },
    });

    const baseOpts = {
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      runId,
      githubConfig: ghCfg,
      sonarConfig: sonarCfg,
      githubFetchFn: ghMock.fetchFn,
      sonarFetchFn: sonarMock.fetchFn,
      sonarScannerExecutor: sonarMock.scannerExecutor,
      publishEnabled: true,
      sonarEnabled: true,
      maxStageRetries: 0,
      installSignalHandlers: false,
      recoverStale: true,
    };

    // 1. Crash after Scout -> SCOUT stays COMPLETED
    const r1 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps("PLANNER") });
    assert.equal(r1.status, "FAILED");
    assert.equal(calls.scout, 1);

    // 2. Resume -> SCOUT not repeated; crash at LOCAL_AUDIT
    const r2 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps("LOCAL_AUDIT") });
    assert.equal(r2.status, "FAILED");
    assert.equal(calls.scout, 1);
    assert.equal(calls.planner, 2);
    assert.equal(calls.engineer, 1);

    // 3. Resume -> crash after external Draft PR creation
    const r3 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps("DRAFT_PR") });
    assert.equal(r3.status, "FAILED");
    assert.equal(calls.engineer, 1);
    assert.equal(calls.audit, 2);
    assert.equal(ghMock.prs.has(77), true);

    // 4. Resume -> crash at SONAR_PR
    const r4 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps("SONAR_PR") });
    assert.equal(r4.status, "FAILED");
    assert.equal(calls.draft, 2);

    // 5. Resume -> crash at PROMOTE_PR
    const r5 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps("PROMOTE_PR") });
    assert.equal(r5.status, "FAILED");
    assert.equal(calls.sonar, 2);

    // 6. Concurrent recovery attempt while run is actively RUNNING on db1 must be rejected on db2
    db1.prepare(`UPDATE orchestration_runs SET status = 'RUNNING' WHERE run_id = ?`).run(runId);
    await assert.rejects(
      () => runOrchestrator({ ...baseOpts, db: db2, deps: makeDeps() }),
      /already RUNNING/
    );
    db1.prepare(`UPDATE orchestration_runs SET status = 'FAILED' WHERE run_id = ?`).run(runId);

    // 7. Final resume -> completes PROMOTE_PR without repeating completed stages
    const r6 = await runOrchestrator({ ...baseOpts, db: db1, deps: makeDeps() });
    assert.equal(r6.status, "COMPLETED");
    assert.equal(calls.scout, 1);
    assert.equal(calls.engineer, 1);
    assert.equal(calls.draft, 2);
    assert.equal(calls.sonar, 2);
    assert.equal(calls.promote, 2);

    const stages = listOrchestrationStages(db1, runId);
    assert.equal(stages.every((s) => s.status === "COMPLETED"), true);
    assert.ok(listOmegaToolJournalRecords(db1, runId).length >= 1);
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareDir, { recursive: true, force: true });
  }
});

test("5C.6: full 7-stage E2E pipeline enforces gates, Sonar OK, approval, non-merge, and idempotent restart", async () => {
  const { repoDir, bareDir, baselineSha } = initGitRepoWithBareRemote();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-e2e-wt-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-5c6-e2e-cache-"));
  const db = openAppDatabase(":memory:");

  try {
    const runId = "run_5c6_e2e";
    createRun(db, {
      id: runId,
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    recordIssueAndTask(db, {
      issueId: "iss_low",
      taskId: "tsk_low",
      runId,
      fingerprint: "fp_low",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "Fix TODO in src/app.ts",
      details: { file: "src/app.ts", line: 1, category: "TODO_FIXME", explanation: "Fix TODO" },
      priorityScore: 25,
      branchName: `reponightmare/${runId}/tsk_low`,
    });
    recordIssueAndTask(db, {
      issueId: "iss_high",
      taskId: "tsk_high",
      runId,
      fingerprint: "fp_high",
      source: "SONAR",
      severity: "BLOCKER",
      title: "High risk change",
      details: { file: "src/app.ts", line: 2, category: "HARDCODED_SECRET", explanation: "High risk" },
      priorityScore: 95,
      branchName: `reponightmare/${runId}/tsk_high`,
    });

    let latestCommitSha = "";
    const ghMock = makeGitHubMock({
      expectedOwner: "org",
      expectedRepo: "repo",
      headShaLookup: () => latestCommitSha,
    });
    const sonarMock = makeSonarMock({ gateStatus: "ERROR" });

    const commonParams: RunOrchestratorParams = {
      db,
      runId,
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      depsCacheDir: cacheDir,
      repoOwner: "org",
      repoName: "repo",
      defaultBranch: "main",
      baselineSha,
      publishEnabled: true,
      sonarEnabled: true,
      enforceAllowedFiles: true,
      githubConfig: {
        token: "ghp_e2e_1234567890123456",
        owner: "org",
        repo: "repo",
        baseBranch: "main",
        apiUrl: "https://api.github.com",
      },
      sonarConfig: {
        token: "squ_e2e_1234567890123456",
        organization: "org",
        projectKey: "org_repo",
        hostUrl: "https://sonarcloud.io",
      },
      githubFetchFn: ghMock.fetchFn,
      sonarFetchFn: sonarMock.fetchFn,
      sonarScannerExecutor: sonarMock.scannerExecutor,
      dependencyInstaller: async ({ stagingDir }) => {
        fs.mkdirSync(path.join(stagingDir, "node_modules"), { recursive: true });
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
      tirionExecutor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const x = 2;\n", "utf8");
        return { exitCode: 0, stdout: "fixed", stderr: "", durationMs: 5, timedOut: false };
      },
      commands: {
        build: { bin: "npm", args: ["run", "build"] },
        typecheck: null,
        test: { bin: "npm", args: ["test"] },
      },
      deps: {
        runScout: async () => ({
          runId,
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 2,
          filesSkipped: 0,
          findings: [],
          persistedCount: 2,
          deduplicatedCount: 0,
          summary: "scout ok",
        }),
      },
      maxStageRetries: 0,
      installSignalHandlers: false,
    };

    // Pass 1: Sonar gate is ERROR -> Draft PR is created, SONAR_PR fails gate, PROMOTE_PR refuses promotion
    const resGateErr = await runOrchestrator(commonParams);
    latestCommitSha =
      resGateErr.engineer?.executed.find((e) => typeof e.commitSha === "string" && e.commitSha.length > 0)
        ?.commitSha ?? "";
    assert.ok(latestCommitSha.length >= 7, `Expected commitSha, got error=${resGateErr.error ?? "none"}`);
    assert.equal(resGateErr.localAudit?.passed, 1);
    assert.equal(resGateErr.draftPr?.published, 1);
    assert.equal(resGateErr.sonarPr?.results[0]?.passed, false);
    assert.equal(resGateErr.sonarPr?.results[0]?.gateStatus, "ERROR");
    assert.equal(resGateErr.promotePr?.published, 0);
    assert.equal(ghMock.getStats().createCalls, 1);
    assert.equal(ghMock.getStats().promoteCalls, 0);
    assert.equal(ghMock.getStats().mergeCalls, 0);
    assert.equal(resGateErr.status, "COMPLETED");

    // Ensure the created Draft PR headSha in mock matches the commit
    const prRecord = [...ghMock.prs.values()][0];
    assert.ok(prRecord);
    prRecord.headSha = latestCommitSha;
    assert.equal(prRecord.draft, true);

    // HIGH-risk task remained blocked (never executed by Engineer)
    const highTask = db.prepare(`SELECT status FROM tasks WHERE id = 'tsk_high'`).get() as {
      status: string;
    };
    assert.equal(highTask.status, "BLOCKED");

    // Pass 2: Flip Sonar gate to OK and restart with the same runId -> Draft PR is NOT duplicated, Sonar passes, PR promoted!
    sonarMock.setGateStatus("OK");
    db.prepare(`DELETE FROM audit_checkpoints WHERE run_id = ? AND stage LIKE 'SONAR_%'`).run(runId);
    db.prepare(`DELETE FROM sonar_analyses WHERE run_id = ?`).run(runId);
    db.prepare(
      `UPDATE orchestration_stages SET status = 'FAILED' WHERE run_id = ? AND stage_name IN ('SONAR_PR', 'PROMOTE_PR')`
    ).run(runId);
    db.prepare(`UPDATE audit_reports SET decision = 'PASSED' WHERE task_id = 'tsk_low' AND run_id = ?`).run(runId);
    db.prepare(`UPDATE tasks SET status = 'VERIFYING' WHERE id = 'tsk_low' AND run_id = ?`).run(runId);

    const resOk = await runOrchestrator({ ...commonParams, recoverStale: true });
    assert.equal(resOk.status, "COMPLETED");
    assert.equal(ghMock.getStats().createCalls, 1);
    assert.equal(
      ghMock.getStats().promoteCalls,
      1,
      `Expected promoteCalls=1; sonarPr=${JSON.stringify(resOk.sonarPr)} promotePr=${JSON.stringify(resOk.promotePr)}`
    );
    assert.equal(ghMock.getStats().mergeCalls, 0);
    assert.equal(prRecord.draft, false);

    // Verify exact 7-stage ordering in DB
    const stages = listOrchestrationStages(db, runId).map((s) => s.stageName);
    assert.deepEqual(stages, [
      "SCOUT",
      "PLANNER",
      "ENGINEER",
      "LOCAL_AUDIT",
      "DRAFT_PR",
      "SONAR_PR",
      "PROMOTE_PR",
    ]);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    cleanupDependencyCache(cacheDir);
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(bareDir, { recursive: true, force: true });
  }
});
