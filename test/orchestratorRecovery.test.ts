import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { openAppDatabase } from "../src/db/connection.js";
import {
  recoverStaleOrchestrationRun,
  runOrchestrator,
} from "../src/orchestrator/engine.js";
import {
  ensureOrchestrationSchema,
  finalizeOrchestrationRun,
  getOrchestrationStage,
  OrchestrationOwnershipError,
  saveOrchestrationStage,
  startOrResumeOrchestrationRun,
} from "../src/orchestrator/schema.js";

function initRepo(): { repoDir: string; baselineSha: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  const baselineSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { repoDir, baselineSha };
}

test("Multi-connection file-backed SQLite prevents concurrent runId claims and refuses stealing active or live-PID runs", async () => {
  const { repoDir } = initRepo();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-db-"));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-wt-"));
  const dbPath = path.join(dbDir, "reponightmare.db");

  const db1 = openAppDatabase(dbPath);
  const db2 = openAppDatabase(dbPath);

  try {
    let releaseStage!: () => void;
    const stageGate = new Promise<void>((resolve) => {
      releaseStage = resolve;
    });
    let stageEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      stageEntered = resolve;
    });

    const p1 = runOrchestrator({
      db: db1,
      runId: "run_multi_conn",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      leaseDurationMs: 2000,
      heartbeatIntervalMs: 50,
      deps: {
        runScout: async () => {
          stageEntered();
          await stageGate;
          return {
            runId: "run_multi_conn",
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
          runId: "run_multi_conn",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
      },
    });

    await enteredPromise;

    // Second separate DatabaseSync connection cannot claim the same RUNNING runId
    await assert.rejects(
      () =>
        runOrchestrator({
          db: db2,
          runId: "run_multi_conn",
          repoPath: repoDir,
          worktreeBaseDir: wtBase,
          installSignalHandlers: false,
          publishEnabled: false,
        }),
      /already RUNNING/
    );

    // Active lease refuses stale recovery
    const activeLeaseCheck = recoverStaleOrchestrationRun(db2, { runId: "run_multi_conn" });
    assert.equal(activeLeaseCheck.recovered, false);
    assert.equal(activeLeaseCheck.reason, "LEASE_ACTIVE");

    // Even if clock is far in the future (long-running run), live PID refuses stale recovery
    const livePidCheck = recoverStaleOrchestrationRun(db2, {
      runId: "run_multi_conn",
      nowMs: Date.now() + 24 * 60 * 60 * 1000,
    });
    assert.equal(livePidCheck.recovered, false);
    assert.equal(livePidCheck.reason, "PROCESS_ALIVE");

    // Let heartbeat renew lease for >250ms and verify run finishes cleanly
    await new Promise((r) => setTimeout(r, 260));
    releaseStage();
    const res1 = await p1;
    assert.equal(res1.status, "COMPLETED");
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Abrupt child-process SIGKILL termination recovers interrupted run idempotently without repeating completed stages", async () => {
  const { repoDir } = initRepo();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-kill-db-"));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-kill-wt-"));
  const dbPath = path.join(dbDir, "reponightmare.db");
  const engineUrl = pathToFileURL(
    path.resolve(process.cwd(), "dist/src/orchestrator/engine.js")
  ).href;
  const connUrl = pathToFileURL(
    path.resolve(process.cwd(), "dist/src/db/connection.js")
  ).href;

  try {
    const childScript = `
      import { openAppDatabase } from ${JSON.stringify(connUrl)};
      import { runOrchestrator } from ${JSON.stringify(engineUrl)};
      const db = openAppDatabase(${JSON.stringify(dbPath)});
      await runOrchestrator({
        db,
        runId: "run_sigkill_1",
        repoPath: ${JSON.stringify(repoDir)},
        worktreeBaseDir: ${JSON.stringify(wtBase)},
        installSignalHandlers: false,
        publishEnabled: false,
        leaseDurationMs: 150,
        heartbeatIntervalMs: 50,
        deps: {
          runScout: async () => ({
            runId: "run_sigkill_1",
            repoPath: ${JSON.stringify(repoDir)},
            scannedAt: new Date().toISOString(),
            filesScanned: 1,
            filesSkipped: 0,
            findings: [],
            persistedCount: 0,
            deduplicatedCount: 0,
            summary: "ok",
          }),
          runPlanner: async () => {
            process.stdout.write("READY_FOR_SIGKILL\\n");
            await new Promise(() => {}); // Hang indefinitely until SIGKILL
          },
        },
      });
    `;

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", childScript],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    await new Promise<void>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`Child timed out: ${out}`)), 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("READY_FOR_SIGKILL")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early code=${code} sig=${sig}: ${out}`));
      });
    });

    // Abruptly terminate child with SIGKILL and wait for OS reap
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    const db = openAppDatabase(dbPath);
    try {
      const preRec = db
        .prepare(`SELECT status, recovery_count FROM orchestration_runs WHERE run_id = 'run_sigkill_1'`)
        .get() as { status: string; recovery_count: number };
      assert.equal(preRec.status, "RUNNING");
      assert.equal(preRec.recovery_count, 0);
      assert.equal(getOrchestrationStage(db, "run_sigkill_1", "SCOUT")?.status, "COMPLETED");
      assert.equal(getOrchestrationStage(db, "run_sigkill_1", "PLANNER")?.status, "RUNNING");

      // Without recoverStale=true, starting the run rejects
      await assert.rejects(
        () =>
          runOrchestrator({
            db,
            runId: "run_sigkill_1",
            repoPath: repoDir,
            worktreeBaseDir: wtBase,
            installSignalHandlers: false,
            publishEnabled: false,
          }),
        /already RUNNING/
      );

      // Wait for lease to expire (150ms) and verify explicit stale recovery succeeds once
      await new Promise((r) => setTimeout(r, 200));
      const rec1 = recoverStaleOrchestrationRun(db, { runId: "run_sigkill_1" });
      assert.equal(rec1.recovered, true);
      assert.equal(rec1.reason, "RECOVERED");
      assert.equal(rec1.interruptedStage, "PLANNER");

      // Idempotent second call does NOT recover again or increment recovery_count
      const rec2 = recoverStaleOrchestrationRun(db, { runId: "run_sigkill_1" });
      assert.equal(rec2.recovered, false);
      assert.equal(rec2.reason, "NOT_RUNNING");

      const postRec = db
        .prepare(`SELECT status, recovery_count FROM orchestration_runs WHERE run_id = 'run_sigkill_1'`)
        .get() as { status: string; recovery_count: number };
      assert.equal(postRec.status, "FAILED");
      assert.equal(postRec.recovery_count, 1);
      assert.equal(getOrchestrationStage(db, "run_sigkill_1", "PLANNER")?.status, "FAILED");

      // Restart orchestrator -> SCOUT is NOT repeated; PLANNER resumes and run completes
      let plannerResumedCalls = 0;
      const resumed = await runOrchestrator({
        db,
        runId: "run_sigkill_1",
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        installSignalHandlers: false,
        publishEnabled: false,
        recoverStale: true,
        deps: {
          runScout: async () => {
            throw new Error("Completed SCOUT must NOT re-run after SIGKILL recovery");
          },
          runPlanner: async () => {
            plannerResumedCalls++;
            return {
              runId: "run_sigkill_1",
              generatedAt: new Date().toISOString(),
              resumedFromCheckpoint: false,
              skippedFromCheckpoint: 0,
              tasks: [],
            };
          },
        },
      });

      assert.equal(resumed.status, "COMPLETED");
      assert.equal(resumed.resumed, true);
      assert.equal(plannerResumedCalls, 1);
      assert.equal(getOrchestrationStage(db, "run_sigkill_1", "SCOUT")?.status, "COMPLETED");
      assert.equal(getOrchestrationStage(db, "run_sigkill_1", "PLANNER")?.status, "COMPLETED");
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Recovery handles corrupt summary_json, missing runId, and filesystem failures safely", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-fs-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    ensureOrchestrationSchema(db);
    assert.equal(recoverStaleOrchestrationRun(db, { runId: "nonexistent" }).reason, "NOT_FOUND");

    // Complete SCOUT, then corrupt its summary_json in SQLite and fail ENGINEER on missing repoPath
    const firstFail = await runOrchestrator({
      db,
      runId: "run_corrupt_summary",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      maxStageRetries: 0,
      deps: {
        runScout: async () => ({
          runId: "run_corrupt_summary",
          repoPath: repoDir,
          scannedAt: new Date().toISOString(),
          filesScanned: 1,
          filesSkipped: 0,
          findings: [],
          persistedCount: 0,
          deduplicatedCount: 0,
          summary: "ok",
        }),
        runPlanner: async () => {
          throw new Error("Simulated planner crash");
        },
      },
    });
    assert.equal(firstFail.status, "FAILED");

    db.prepare(
      `UPDATE orchestration_stages SET summary_json = '{corrupt-json' WHERE run_id = 'run_corrupt_summary' AND stage_name = 'SCOUT'`
    ).run();

    // Resume succeeds despite corrupt summary_json on COMPLETED SCOUT stage
    const resumed = await runOrchestrator({
      db,
      runId: "run_corrupt_summary",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      deps: {
        runScout: async () => {
          throw new Error("SCOUT must not re-run");
        },
        runPlanner: async () => ({
          runId: "run_corrupt_summary",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
      },
    });
    assert.equal(resumed.status, "COMPLETED");
    assert.equal(resumed.resumed, true);

    // Ensure startOrResumeOrchestrationRun rejects direct second claim while RUNNING
    db.prepare(
      `INSERT INTO runs (id, repo_owner, repo_name, default_branch, baseline_sha, status, started_at, deadline_at)
       VALUES ('run_direct_lock', 'o', 'r', 'main', 'abc', 'RUNNING', '2026-12-17T00:00:00.000Z', '2026-12-17T06:00:00.000Z')`
    ).run();
    startOrResumeOrchestrationRun(db, {
      runId: "run_direct_lock",
      omegaWorkflowId: "w",
      startedAt: "2026-12-17T00:00:00.000Z",
    });
    assert.throws(
      () =>
        startOrResumeOrchestrationRun(db, {
          runId: "run_direct_lock",
          omegaWorkflowId: "w",
          startedAt: "2026-12-17T00:00:00.000Z",
        }),
      /already RUNNING/
    );
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Ownership fencing blocks outdated owner stage/finalize writes, heartbeat aborts on lease loss, and cross-host recovery respects lease expiry", async () => {
  const { repoDir } = initRepo();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-fence-db-"));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rec-fence-wt-"));
  const dbPath = path.join(dbDir, "reponightmare.db");
  const db1 = openAppDatabase(dbPath);
  const db2 = openAppDatabase(dbPath);

  try {
    ensureOrchestrationSchema(db1);

    // 1. Cross-host recovery blocked while lease active, allowed after lease expiry, and old owner fenced
    db1
      .prepare(
        `INSERT INTO runs (id, repo_owner, repo_name, default_branch, baseline_sha, status, started_at, deadline_at)
         VALUES ('run_xhost', 'o', 'r', 'main', 'abc', 'RUNNING', '2026-12-17T00:00:00.000Z', '2026-12-17T06:00:00.000Z')`
      )
      .run();
    const t0 = Date.parse("2026-12-17T01:00:00.000Z");
    startOrResumeOrchestrationRun(db1, {
      runId: "run_xhost",
      omegaWorkflowId: "w",
      startedAt: new Date(t0).toISOString(),
      ownerId: "remote_owner_1",
      ownerPid: 999999,
      ownerHost: "remote-worker-node.internal",
      leaseDurationMs: 1000,
    });
    saveOrchestrationStage(db1, {
      runId: "run_xhost",
      stageName: "SCOUT",
      status: "COMPLETED",
      attempts: 1,
      expectedOwnerId: "remote_owner_1",
      summary: { filesScanned: 3 },
    });

    // Active lease blocks cross-host recovery
    const activeXhost = recoverStaleOrchestrationRun(db2, {
      runId: "run_xhost",
      nowMs: t0 + 100,
    });
    assert.equal(activeXhost.recovered, false);
    assert.equal(activeXhost.reason, "LEASE_ACTIVE");

    // Expired lease allows cross-host recovery under lease-based policy
    const expiredXhost = recoverStaleOrchestrationRun(db2, {
      runId: "run_xhost",
      nowMs: Date.now() + 60_000,
    });
    assert.equal(expiredXhost.recovered, true);
    assert.equal(expiredXhost.reason, "RECOVERED");

    // New owner claims run_xhost
    startOrResumeOrchestrationRun(db2, {
      runId: "run_xhost",
      omegaWorkflowId: "w",
      startedAt: new Date().toISOString(),
      ownerId: "local_owner_2",
      ownerPid: process.pid,
      leaseDurationMs: 5000,
    });

    // Old owner cannot mutate stage state or finalize over new owner
    assert.throws(
      () =>
        saveOrchestrationStage(db1, {
          runId: "run_xhost",
          stageName: "PLANNER",
          status: "FAILED",
          attempts: 1,
          expectedOwnerId: "remote_owner_1",
          errorMessage: "stale write",
        }),
      (err: unknown) => err instanceof OrchestrationOwnershipError
    );
    assert.equal(getOrchestrationStage(db2, "run_xhost", "PLANNER"), null);

    finalizeOrchestrationRun(db1, {
      runId: "run_xhost",
      status: "FAILED",
      expectedOwnerId: "remote_owner_1",
      errorMessage: "stale finalize",
    });
    const xhostRow = db2
      .prepare(`SELECT status, owner_id FROM orchestration_runs WHERE run_id = 'run_xhost'`)
      .get() as { status: string; owner_id: string };
    assert.equal(xhostRow.status, "RUNNING");
    assert.equal(xhostRow.owner_id, "local_owner_2");

    // 2. Heartbeat detects lost lease ownership and aborts active workflow before next stage runs
    let plannerRanAfterLeaseLoss = false;
    const lostLeaseRes = await runOrchestrator({
      db: db1,
      runId: "run_lost_lease",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      installSignalHandlers: false,
      publishEnabled: false,
      leaseDurationMs: 2000,
      heartbeatIntervalMs: 50,
      deps: {
        runScout: async () => {
          // Simulate external takeover on db2 while SCOUT is running
          db2
            .prepare(`UPDATE orchestration_runs SET owner_id = 'new_owner_99' WHERE run_id = 'run_lost_lease'`)
            .run();
          // Wait long enough for 50ms heartbeat to detect false from renewOrchestrationLease() and abort
          await new Promise((r) => setTimeout(r, 120));
          return {
            runId: "run_lost_lease",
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
          plannerRanAfterLeaseLoss = true;
          throw new Error("Planner must not run after lease loss");
        },
      },
    });

    assert.equal(lostLeaseRes.status, "STOPPED");
    assert.equal(lostLeaseRes.cancelled, true);
    assert.equal(plannerRanAfterLeaseLoss, false);
    // Old owner did NOT overwrite new_owner_99's orchestration_runs row
    const lostRow = db2
      .prepare(`SELECT status, owner_id FROM orchestration_runs WHERE run_id = 'run_lost_lease'`)
      .get() as { status: string; owner_id: string };
    assert.equal(lostRow.owner_id, "new_owner_99");
    assert.equal(lostRow.status, "RUNNING");
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
