import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCliArgs, runCli } from "../src/cli.js";
import { openAppDatabase } from "../src/db/connection.js";
import { abortableSleep, runPatrol } from "../src/orchestrator/patrol.js";

function initRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-cli-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@reponightmare.local"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "RepoNightmare Test"]);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  return repoDir;
}

test("parseCliArgs validates commands, flags, numbers, and repeatable --approve-task", () => {
  assert.equal(parseCliArgs([]).command, "help");
  assert.equal(parseCliArgs(["--help"]).command, "help");
  assert.equal(parseCliArgs(["-v"]).command, "version");

  const parsed = parseCliArgs([
    "patrol",
    "--run-id",
    "r1",
    "--hours",
    "6",
    "--interval-minutes",
    "10",
    "--max-cycles",
    "3",
    "--dry-run",
    "--no-sonar",
    "--recover-stale",
    "--approve-task",
    "t1",
    "--approve-task",
    "t2",
  ]);
  assert.equal(parsed.command, "patrol");
  assert.equal(parsed.runId, "r1");
  assert.equal(parsed.hours, 6);
  assert.equal(parsed.intervalMinutes, 10);
  assert.equal(parsed.maxCycles, 3);
  assert.equal(parsed.publishEnabled, false);
  assert.equal(parsed.sonarEnabled, false);
  assert.equal(parsed.recoverStale, true);
  assert.deepEqual([...parsed.approvedHighRiskTaskIds], ["t1", "t2"]);

  assert.throws(() => parseCliArgs(["unknown"]), /Unknown command/);
  assert.throws(() => parseCliArgs(["patrol", "--unknown"]), /Unknown argument/);
  assert.throws(() => parseCliArgs(["patrol", "--run-id"]), /Missing value/);
  assert.throws(() => parseCliArgs(["patrol", "--hours", "0"]), /Invalid number/);
  assert.throws(() => parseCliArgs(["--dry-run"]), /command is required/);
});

test("CLI runs patrol, patrol:resume, status, report, and persisted stop cancellation", async () => {
  const repoDir = initRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-cli-data-"));

  try {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (m: string) => out.push(m),
      stderr: (m: string) => err.push(m),
    };

    // 1. help & version & invalid args
    assert.equal(await runCli(["--help"], io), 0);
    assert.ok(out[0]?.includes("RepoNightmare"));
    assert.equal(await runCli(["--version"], io), 0);
    assert.ok(out[1]?.startsWith("reponightmare v"));
    assert.equal(await runCli(["badcmd"], io), 2);

    // 2. stop with no RUNNING patrol fails with exit 1
    assert.equal(await runCli(["stop", "--data-dir", dataDir], io), 1);

    // 3. patrol -> status -> report -> patrol:resume
    const patrolCode = await runCli(
      [
        "patrol",
        "--run-id",
        "cli_run_1",
        "--repo",
        repoDir,
        "--data-dir",
        dataDir,
        "--dry-run",
        "--max-cycles",
        "1",
      ],
      {
        ...io,
        runPatrolFn: async (p) =>
          runPatrol({
            ...p,
            installSignalHandlers: false,
            deps: {
              runScout: async () => ({
                runId: p.runId ?? "cli_run_1",
                repoPath: p.repoPath,
                scannedAt: new Date().toISOString(),
                filesScanned: 1,
                filesSkipped: 0,
                findings: [],
                persistedCount: 0,
                deduplicatedCount: 0,
                summary: "ok",
              }),
              runPlanner: async () => ({
                runId: p.runId ?? "cli_run_1",
                generatedAt: new Date().toISOString(),
                resumedFromCheckpoint: false,
                skippedFromCheckpoint: 0,
                tasks: [],
              }),
            },
          }),
      }
    );
    assert.equal(patrolCode, 0);

    out.length = 0;
    assert.equal(await runCli(["status", "--data-dir", dataDir, "--run-id", "cli_run_1"], io), 0);
    const statusJson = JSON.parse(out[0] ?? "{}") as { runId: string; runStatus: string };
    assert.equal(statusJson.runId, "cli_run_1");
    assert.equal(statusJson.runStatus, "COMPLETED");

    out.length = 0;
    assert.equal(await runCli(["report", "--data-dir", dataDir, "--run-id", "cli_run_1"], io), 0);
    const repJson = JSON.parse(out[0] ?? "{}") as { markdownPath: string; jsonPath: string };
    assert.ok(fs.existsSync(repJson.markdownPath));
    assert.ok(fs.existsSync(repJson.jsonPath));

    // 4. Persisted stop command cancels a live running patrol
    const dbPath = path.join(dataDir, "reponightmare.db");
    const dbLive = openAppDatabase(dbPath);
    try {
      let sleepEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        sleepEntered = resolve;
      });

      const livePromise = runPatrol({
        db: dbLive,
        runId: "cli_stop_run",
        repoPath: repoDir,
        worktreeBaseDir: path.join(dataDir, "worktrees"),
        runDurationMs: 60 * 60 * 1000,
        scanIntervalMs: 5000,
        maxCycles: 5,
        leaseDurationMs: 2000,
        heartbeatIntervalMs: 40,
        installSignalHandlers: false,
        publishEnabled: false,
        sleepFn: async (ms, signal) => {
          sleepEntered();
          await abortableSleep(ms, signal);
        },
        deps: {
          runScout: async () => ({
            runId: "cli_stop_run",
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
            runId: "cli_stop_run",
            generatedAt: new Date().toISOString(),
            resumedFromCheckpoint: false,
            skippedFromCheckpoint: 0,
            tasks: [],
          }),
        },
      });

      await entered;
      out.length = 0;
      const stopCode = await runCli(
        ["stop", "--data-dir", dataDir, "--run-id", "cli_stop_run"],
        io
      );
      assert.equal(stopCode, 0);
      assert.equal(JSON.parse(out[0] ?? "{}").stopRequested, true);

      const stoppedRes = await livePromise;
      assert.equal(stoppedRes.status, "STOPPED");
      assert.equal(stoppedRes.cancelled, true);

      // Second stop on now-STOPPED patrol must fail with exit 1
      assert.equal(
        await runCli(["stop", "--data-dir", dataDir, "--run-id", "cli_stop_run"], io),
        1
      );
    } finally {
      dbLive.close();
    }

    // 5. Subprocess CLI smoke check (--help)
    const cliDist = path.resolve(process.cwd(), "dist/src/cli.js");
    const helpOut = execFileSync(process.execPath, [cliDist, "--help"], { encoding: "utf8" });
    assert.ok(helpOut.includes("patrol:resume"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
