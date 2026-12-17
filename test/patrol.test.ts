import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase } from "../src/db/connection.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import {
  abortableSleep,
  DEFAULT_PATROL_DURATION_MS,
  DEFAULT_PATROL_SCAN_INTERVAL_MS,
  recoverStalePatrolSession,
  runPatrol,
} from "../src/orchestrator/patrol.js";
import {
  ensurePatrolSchema,
  finalizePatrolSession,
  OrchestrationOwnershipError,
  recordPatrolCycle,
  resetStagesForNextPatrolCycle,
  startOrResumePatrolSession,
} from "../src/orchestrator/schema.js";

function initRepo(): { repoDir: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "app.ts"),
    "// TODO: initial fix\nexport const v = 1;\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "test", "app.test.ts"), "export {};\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  return { repoDir };
}

test("Patrol executes 6h-compatible recurring 10m cycles, records honest IDLE periods, detects new findings, and never repeats completed tasks", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-wt-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-log-"));
  const db = openAppDatabase(":memory:");

  try {
    assert.equal(DEFAULT_PATROL_DURATION_MS, 6 * 60 * 60 * 1000);
    assert.equal(DEFAULT_PATROL_SCAN_INTERVAL_MS, 10 * 60 * 1000);

    let fakeNowMs = Date.parse("2026-12-17T00:00:00.000Z");
    const sleepCalls: number[] = [];
    let tirionExecutions = 0;

    const logger = createStructuredLogger({
      db,
      runId: "patrol_main",
      logDir,
    });

    // Run 30-minute patrol with 10-minute scan interval => 3 cycles:
    // Cycle 1 (00:00): finds initial TODO -> WORK_EXECUTED, sleeps 10m
    // Cycle 2 (00:10): no new findings -> IDLE, sleeps 10m, then a new TODO is committed
    // Cycle 3 (00:20): finds new TODO -> WORK_EXECUTED, sleeps 10m -> hits 00:30 deadline -> COMPLETED
    const result = await runPatrol({
      db,
      runId: "patrol_main",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 30 * 60 * 1000,
      scanIntervalMs: DEFAULT_PATROL_SCAN_INTERVAL_MS,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      logger,
      nowMsFn: () => fakeNowMs,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
        fakeNowMs += ms;
        if (sleepCalls.length === 2) {
          // Introduce a new TODO on main before cycle 3
          fs.writeFileSync(
            path.join(repoDir, "src", "second.ts"),
            "// FIXME: second task\nexport const s = 2;\n",
            "utf8"
          );
          execFileSync("git", ["-C", repoDir, "add", "-A"]);
          execFileSync("git", ["-C", repoDir, "commit", "-m", "add second todo"], {
            stdio: "ignore",
          });
        }
      },
      tirionExecutor: async ({ worktreePath }) => {
        tirionExecutions++;
        const appPath = path.join(worktreePath, "src", "app.ts");
        const secondPath = path.join(worktreePath, "src", "second.ts");
        if (fs.existsSync(secondPath) && fs.readFileSync(secondPath, "utf8").includes("FIXME")) {
          fs.writeFileSync(secondPath, "export const s = 20;\n", "utf8");
        } else {
          fs.writeFileSync(appPath, "export const v = 10;\n", "utf8");
        }
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.resumed, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.cyclesCompleted, 3);
    assert.equal(result.workCycles, 2);
    assert.equal(result.idleCycles, 1);
    assert.equal(result.failedCycles, 0);
    assert.equal(tirionExecutions, 2); // First task in cycle 1 + second task in cycle 3; cycle 1 task NOT repeated
    assert.deepEqual(sleepCalls, [
      DEFAULT_PATROL_SCAN_INTERVAL_MS,
      DEFAULT_PATROL_SCAN_INTERVAL_MS,
      DEFAULT_PATROL_SCAN_INTERVAL_MS,
    ]);
    assert.equal(result.cycles[0]?.outcome, "WORK_EXECUTED");
    assert.equal(result.cycles[1]?.outcome, "IDLE");
    assert.equal(result.cycles[1]?.idleMs, DEFAULT_PATROL_SCAN_INTERVAL_MS);
    assert.equal(result.cycles[2]?.outcome, "WORK_EXECUTED");

    const sessionRow = db
      .prepare(`SELECT status, deadline_at, ended_at FROM patrol_sessions WHERE run_id = 'patrol_main'`)
      .get() as { status: string; deadline_at: string; ended_at: string };
    assert.equal(sessionRow.status, "COMPLETED");
    assert.equal(sessionRow.deadline_at, "2026-12-17T00:30:00.000Z");
    assert.equal(sessionRow.ended_at, "2026-12-17T00:30:00.000Z");
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Patrol supports cancellation, restart without repeating completed work, and consecutive-failure circuit breaker", async () => {
  const { repoDir } = initRepo();
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-res-wt-"));
  const db = openAppDatabase(":memory:");

  try {
    // 1. Cancelled during cycle 2 sleep -> STOPPED, then restarted with same runId -> preserves deadline & resumes cycle 2
    let fakeNowMs = Date.parse("2026-12-17T00:00:00.000Z");
    const ac = new AbortController();
    let tirionRuns = 0;

    const cancelled = await runPatrol({
      db,
      runId: "patrol_resume",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: DEFAULT_PATROL_DURATION_MS,
      scanIntervalMs: DEFAULT_PATROL_SCAN_INTERVAL_MS,
      installSignalHandlers: false,
      publishEnabled: false,
      signal: ac.signal,
      commands: { build: null, typecheck: null, test: null },
      nowMsFn: () => fakeNowMs,
      sleepFn: async () => {
        ac.abort(new Error("Stop patrol cleanly"));
      },
      tirionExecutor: async ({ worktreePath }) => {
        tirionRuns++;
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });

    assert.equal(cancelled.status, "STOPPED");
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.cyclesCompleted, 1);
    assert.equal(tirionRuns, 1);

    // Restart with same runId: preserves original 6h deadline, resumes at cycle #2, does NOT re-run cycle 1 task
    const resumed = await runPatrol({
      db,
      runId: "patrol_resume",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 1000, // Ignored on resume because original deadline_at is preserved
      scanIntervalMs: DEFAULT_PATROL_SCAN_INTERVAL_MS,
      maxCycles: 1,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      nowMsFn: () => {
        fakeNowMs += DEFAULT_PATROL_SCAN_INTERVAL_MS;
        return fakeNowMs;
      },
      sleepFn: async (ms) => {
        fakeNowMs += ms;
      },
      tirionExecutor: async () => {
        tirionRuns++;
        throw new Error("Completed task must NOT re-run after patrol restart");
      },
    });

    assert.equal(resumed.status, "COMPLETED");
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.deadlineAt, "2026-12-17T06:00:00.000Z");
    assert.equal(resumed.cyclesCompleted, 2);
    assert.equal(resumed.cycles[1]?.cycleNumber, 2);
    assert.equal(resumed.cycles[1]?.outcome, "IDLE");
    assert.equal(tirionRuns, 1);

    // 2. Consecutive failures stop patrol safely and redact secrets
    const secret = "ghp_patrol_secret_1234567890";
    let failNowMs = Date.parse("2026-12-17T00:00:00.000Z");
    const failPatrol = await runPatrol({
      db,
      runId: "patrol_fail_stop",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 60 * 60 * 1000,
      scanIntervalMs: 1000,
      maxConsecutiveFailures: 2,
      maxStageRetries: 0,
      installSignalHandlers: false,
      publishEnabled: false,
      secretsToRedact: [secret],
      nowMsFn: () => failNowMs,
      sleepFn: async (ms) => {
        failNowMs += ms;
      },
      deps: {
        runScout: async () => {
          throw new Error(`Scout failure ${secret}`);
        },
      },
    });

    assert.equal(failPatrol.status, "FAILED");
    assert.equal(failPatrol.cyclesCompleted, 2);
    assert.equal(failPatrol.failedCycles, 2);
    assert.equal(JSON.stringify(failPatrol).includes(secret), false);
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Patrol enforces multi-connection ownership during sleep, stale recovery, fencing, accurate counters, abortableSleep, and signal cleanup", async () => {
  const { repoDir } = initRepo();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-lock-db-"));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "rn-patrol-lock-wt-"));
  const dbPath = path.join(dbDir, "reponightmare.db");
  const db1 = openAppDatabase(dbPath);
  const db2 = openAppDatabase(dbPath);

  try {
    // 1. File-backed multi-connection: second patrol with same runId rejected during inter-cycle sleep
    let sleepEntered!: () => void;
    const sleepEnteredPromise = new Promise<void>((resolve) => {
      sleepEntered = resolve;
    });
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });

    const p1 = runPatrol({
      db: db1,
      runId: "patrol_lock_sleep",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 60 * 60 * 1000,
      scanIntervalMs: 1000,
      maxCycles: 1,
      leaseDurationMs: 2000,
      heartbeatIntervalMs: 50,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      sleepFn: async () => {
        sleepEntered();
        await sleepGate;
      },
      tirionExecutor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 9;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });

    // Wait until cycle 1 finished orchestration and patrol is sleeping before cycle 2
    // Note: maxCycles: 1 does not sleep, so let's test with maxCycles: 2 and cancel after sleep
    await p1;

    let cycle2SleepEntered!: () => void;
    const c2Entered = new Promise<void>((resolve) => {
      cycle2SleepEntered = resolve;
    });
    const acSleep = new AbortController();
    const pSleep = runPatrol({
      db: db1,
      runId: "patrol_lock_sleep_2",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 60 * 60 * 1000,
      scanIntervalMs: 1000,
      maxCycles: 2,
      leaseDurationMs: 2000,
      heartbeatIntervalMs: 50,
      installSignalHandlers: false,
      publishEnabled: false,
      signal: acSleep.signal,
      commands: { build: null, typecheck: null, test: null },
      sleepFn: async () => {
        cycle2SleepEntered();
        await sleepGate;
      },
      tirionExecutor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "src", "app.ts"), "export const v = 11;\n", "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "", durationMs: 5, timedOut: false };
      },
    });

    await c2Entered;

    // Even though orchestration_runs is COMPLETED during inter-cycle sleep, second patrol MUST be rejected
    await assert.rejects(
      () =>
        runPatrol({
          db: db2,
          runId: "patrol_lock_sleep_2",
          repoPath: repoDir,
          worktreeBaseDir: wtBase,
          installSignalHandlers: false,
          publishEnabled: false,
        }),
      /already RUNNING/
    );

    // Active lease & live PID block stale patrol recovery
    assert.equal(
      recoverStalePatrolSession(db2, { runId: "patrol_lock_sleep_2" }).reason,
      "LEASE_ACTIVE"
    );
    assert.equal(
      recoverStalePatrolSession(db2, {
        runId: "patrol_lock_sleep_2",
        nowMs: Date.now() + 60_000,
      }).reason,
      "PROCESS_ALIVE"
    );

    acSleep.abort(new Error("done"));
    releaseSleep();
    const pSleepRes = await pSleep;
    assert.equal(pSleepRes.status, "STOPPED");

    // 2. Stale recovery after simulated process death + ownership fencing + accurate ON CONFLICT counters
    ensurePatrolSchema(db1);
    db1
      .prepare(
        `INSERT INTO runs (id, repo_owner, repo_name, default_branch, baseline_sha, status, started_at, deadline_at)
         VALUES ('patrol_stale', 'o', 'r', 'main', 'abc', 'RUNNING', '2026-12-17T00:00:00.000Z', '2026-12-17T06:00:00.000Z')`
      )
      .run();
    startOrResumePatrolSession(db1, {
      runId: "patrol_stale",
      scanIntervalMs: 600_000,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
      ownerId: "old_patrol_1",
      ownerPid: 999998,
      leaseDurationMs: 500,
    });

    const recOk = recoverStalePatrolSession(db2, {
      runId: "patrol_stale",
      nowMs: Date.now() + 60_000,
      isPidAlive: () => false,
    });
    assert.equal(recOk.recovered, true);
    assert.equal(recOk.reason, "RECOVERED");

    startOrResumePatrolSession(db2, {
      runId: "patrol_stale",
      scanIntervalMs: 600_000,
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
      ownerId: "new_patrol_2",
      ownerPid: process.pid,
      leaseDurationMs: 5000,
    });

    // Old owner fenced from recordPatrolCycle, resetStagesForNextPatrolCycle, and finalizePatrolSession
    assert.throws(
      () =>
        recordPatrolCycle(db1, {
          runId: "patrol_stale",
          cycleNumber: 1,
          outcome: "IDLE",
          newFindingsCount: 0,
          tasksProcessed: 0,
          idleMs: 100,
          expectedOwnerId: "old_patrol_1",
          startedAt: "2026-12-17T00:00:00.000Z",
          endedAt: "2026-12-17T00:00:01.000Z",
        }),
      (e: unknown) => e instanceof OrchestrationOwnershipError
    );
    assert.throws(
      () => resetStagesForNextPatrolCycle(db1, "patrol_stale", ["SCOUT"], "old_patrol_1"),
      (e: unknown) => e instanceof OrchestrationOwnershipError
    );
    assert.equal(
      finalizePatrolSession(db1, {
        runId: "patrol_stale",
        status: "FAILED",
        endedAt: "2026-12-17T00:00:02.000Z",
        expectedOwnerId: "old_patrol_1",
      }),
      false
    );

    // Duplicate cycle upsert for new_patrol_2 does NOT inflate counters
    for (let i = 0; i < 3; i++) {
      recordPatrolCycle(db2, {
        runId: "patrol_stale",
        cycleNumber: 1,
        outcome: "WORK_EXECUTED",
        newFindingsCount: 1,
        tasksProcessed: 1,
        idleMs: 500,
        expectedOwnerId: "new_patrol_2",
        startedAt: "2026-12-17T00:00:00.000Z",
        endedAt: "2026-12-17T00:00:01.000Z",
      });
    }
    const psRow = db2
      .prepare(`SELECT cycles_completed, work_cycles FROM patrol_sessions WHERE run_id = 'patrol_stale'`)
      .get() as { cycles_completed: number; work_cycles: number };
    assert.equal(psRow.cycles_completed, 1);
    assert.equal(psRow.work_cycles, 1);

    // 3. Lease-loss abort during sleep
    const lostSleepRes = await runPatrol({
      db: db1,
      runId: "patrol_lost_sleep",
      repoPath: repoDir,
      worktreeBaseDir: wtBase,
      runDurationMs: 60 * 60 * 1000,
      scanIntervalMs: 5000,
      maxCycles: 3,
      leaseDurationMs: 300,
      heartbeatIntervalMs: 50,
      installSignalHandlers: false,
      publishEnabled: false,
      commands: { build: null, typecheck: null, test: null },
      sleepFn: async (ms, signal) => {
        db2
          .prepare(`UPDATE patrol_sessions SET owner_id = 'hijacked_owner' WHERE run_id = 'patrol_lost_sleep'`)
          .run();
        await abortableSleep(ms, signal);
      },
      deps: {
        runScout: async () => ({
          runId: "patrol_lost_sleep",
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
          runId: "patrol_lost_sleep",
          generatedAt: new Date().toISOString(),
          resumedFromCheckpoint: false,
          skippedFromCheckpoint: 0,
          tasks: [],
        }),
      },
    });
    assert.equal(lostSleepRes.status, "STOPPED");
    assert.equal(lostSleepRes.cancelled, true);
    assert.equal(lostSleepRes.cyclesCompleted, 1);

    // 4. Direct abortableSleep() cancellation test
    const acDirect = new AbortController();
    const tStart = Date.now();
    setTimeout(() => acDirect.abort(), 30);
    await abortableSleep(5000, acDirect.signal);
    assert.ok(Date.now() - tStart < 1000);

    // 5. SIGINT and SIGTERM handler installation and cleanup
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const beforeCount = process.listenerCount(sig);
      const beforeSet = new Set(process.listeners(sig));

      const sigRes = await runPatrol({
        db: db1,
        runId: `patrol_sig_${sig.toLowerCase()}`,
        repoPath: repoDir,
        worktreeBaseDir: wtBase,
        runDurationMs: 60 * 60 * 1000,
        scanIntervalMs: 5000,
        installSignalHandlers: true,
        publishEnabled: false,
        deps: {
          runScout: async () => {
            const added = process.listeners(sig).filter((fn) => !beforeSet.has(fn));
            assert.equal(added.length, 1);
            (added[0] as () => void)();
            return {
              runId: `patrol_sig_${sig.toLowerCase()}`,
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
        },
      });
      assert.equal(sigRes.status, "STOPPED");
      assert.equal(sigRes.cancelled, true);
      assert.equal(process.listenerCount(sig), beforeCount);
    }
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
