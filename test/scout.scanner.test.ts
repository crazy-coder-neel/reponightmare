import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { openAppDatabase } from "../src/db/connection.js";
import { createRun, getIncompleteTasks } from "../src/db/checkpoints.js";
import { createStructuredLogger } from "../src/logging/logger.js";
import { runScoutScan } from "../src/scout/runner.js";
import { scanRepository, validateGitRepository } from "../src/scout/scanner.js";

function makeFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-scout-repo-"));
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "build"), { recursive: true });
  fs.mkdirSync(path.join(dir, "coverage"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "fixture-app",
      version: "1.0.0",
      dependencies: { lodash: "*" },
    }),
    "utf8"
  );

  // Ignored directories should not be scanned
  fs.writeFileSync(
    path.join(dir, "node_modules", "pkg", "index.js"),
    "// TODO: should be ignored\nconst k = 'ghp_1234567890abcdef123456';\n",
    "utf8"
  );
  fs.writeFileSync(path.join(dir, "dist", "bundle.js"), "// FIXME: ignored dist\n", "utf8");
  fs.writeFileSync(path.join(dir, "build", "out.js"), "// TODO: ignored build\n", "utf8");
  fs.writeFileSync(path.join(dir, "coverage", "lcov.js"), "// TODO: ignored coverage\n", "utf8");

  // Real source file with TODO, FIXME, secret, console.log, empty catch
  fs.writeFileSync(
    path.join(dir, "src", "app.ts"),
    [
      "// TODO: refactor startup",
      "// FIXME: handle null user",
      "const token = 'ghp_supersecret1234567890abcd';",
      "const apiKey = 'my_super_secret_value_12345';",
      "export function run() {",
      "  console.log('debug');",
      "  try { return 1; } catch (e) {}",
      "}",
    ].join("\n"),
    "utf8"
  );

  return dir;
}

test("validateGitRepository rejects missing, non-directory, and non-git paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-invalid-"));
  const filePath = path.join(tmp, "file.txt");
  fs.writeFileSync(filePath, "hello", "utf8");

  try {
    assert.throws(() => validateGitRepository(""), /non-empty/);
    assert.throws(() => validateGitRepository(path.join(tmp, "nope")), /does not exist/);
    assert.throws(() => validateGitRepository(filePath), /not a directory/);
    assert.throws(() => validateGitRepository(tmp), /not a Git repository/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scanRepository detects TODO/FIXME, secrets (redacted), deps, missing tests, code quality, ignores generated dirs, and never modifies files", () => {
  const repo = makeFixtureRepo();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-outside-"));
  fs.writeFileSync(path.join(outsideDir, "leak.ts"), "// TODO: outside symlink\n", "utf8");

  try {
    // Symlink pointing outside repo root must be skipped safely
    fs.symlinkSync(path.join(outsideDir, "leak.ts"), path.join(repo, "src", "outside-link.ts"));

    const beforeApp = fs.readFileSync(path.join(repo, "src", "app.ts"), "utf8");
    const result = scanRepository(repo);
    const afterApp = fs.readFileSync(path.join(repo, "src", "app.ts"), "utf8");

    assert.equal(afterApp, beforeApp);
    assert.equal(result.filesScanned, 2); // package.json + src/app.ts

    const categories = new Set(result.findings.map((f) => f.category));
    assert.ok(categories.has("TODO_FIXME"));
    assert.ok(categories.has("HARDCODED_SECRET"));
    assert.ok(categories.has("DEPENDENCY_HYGIENE"));
    assert.ok(categories.has("MISSING_TESTS"));
    assert.ok(categories.has("CODE_QUALITY"));

    // Ensure no findings came from ignored dirs or outside symlink
    for (const f of result.findings) {
      assert.equal(f.file.startsWith("node_modules/"), false);
      assert.equal(f.file.startsWith("dist/"), false);
      assert.equal(f.file.startsWith("build/"), false);
      assert.equal(f.file.startsWith("coverage/"), false);
      assert.equal(f.file.includes("outside-link"), false);
    }

    // Ensure raw secrets never appear in findings
    const serialized = JSON.stringify(result.findings);
    assert.equal(serialized.includes("ghp_supersecret1234567890abcd"), false);
    assert.equal(serialized.includes("my_super_secret_value_12345"), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("scanRepository handles adversarial empty-catch / whitespace lines and test path precedence in linear time", () => {
  const repo = makeFixtureRepo();
  try {
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo, "tests", "unit.spec.ts"), "export const ok = true;\n", "utf8");
    // Adversarial line with repeated catch + whitespace that would backtrack on vulnerable regexes
    const adversarial = `try {} catch   (${" ".repeat(10_000)} /* unclosed */\n`;
    fs.writeFileSync(path.join(repo, "src", "adv.ts"), adversarial, "utf8");

    const started = Date.now();
    const result = scanRepository(repo);
    assert.ok(Date.now() - started < 2000, "Scan should complete in linear time");
    assert.equal(
      result.findings.some((f) => f.category === "MISSING_TESTS"),
      false
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("scanRepository enforces maxFileSizeBytes limit", () => {
  const repo = makeFixtureRepo();
  try {
    fs.writeFileSync(path.join(repo, "src", "huge.ts"), "x".repeat(2048), "utf8");
    const result = scanRepository(repo, { maxFileSizeBytes: 1024 });
    assert.ok(result.filesSkipped >= 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runScoutScan persists findings/tasks to SQLite, deduplicates on re-scan, and generates JSON report with Omega summary", async () => {
  const repo = makeFixtureRepo();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-scout-log-"));
  const db = openAppDatabase(":memory:");

  try {
    createRun(db, {
      id: "run_scout_1",
      repoOwner: "org",
      repoName: "fixture-app",
      defaultBranch: "main",
      baselineSha: "abc123",
      startedAt: "2026-12-17T00:00:00.000Z",
      deadlineAt: "2026-12-17T06:00:00.000Z",
    });

    const logger = createStructuredLogger({
      db,
      runId: "run_scout_1",
      logDir,
      secretsToRedact: ["my_super_secret_value_12345"],
    });

    const mockProvider = scriptedModel({
      id: "scripted-scout",
      turns: ["Executive summary: prioritize hardcoded secrets and missing tests."],
    });

    const report1 = await runScoutScan({
      db,
      runId: "run_scout_1",
      repoPath: repo,
      provider: mockProvider,
      logger,
      secretsToRedact: ["my_super_secret_value_12345"],
    });

    assert.equal(report1.persistedCount, report1.findings.length);
    assert.equal(report1.deduplicatedCount, 0);
    assert.equal(
      report1.summary,
      "Executive summary: prioritize hardcoded secrets and missing tests."
    );
    assert.equal(mockProvider.calls, 1);

    const tasks = getIncompleteTasks(db, "run_scout_1");
    assert.equal(tasks.length, report1.findings.length);

    // Ensure raw secrets did not enter SQLite issues or logs
    const rawIssues = db
      .prepare("SELECT title, details_json FROM issues WHERE run_id = 'run_scout_1'")
      .all() as Array<{ title: string; details_json: string }>;
    const joinedIssues = JSON.stringify(rawIssues);
    assert.equal(joinedIssues.includes("ghp_supersecret1234567890abcd"), false);
    assert.equal(joinedIssues.includes("my_super_secret_value_12345"), false);

    // Second scan on same run deduplicates all findings
    const failingProvider = scriptedModel({
      id: "scripted-fail",
      turns: [new Error("Simulated LLM timeout")],
    });

    const report2 = await runScoutScan({
      db,
      runId: "run_scout_1",
      repoPath: repo,
      provider: failingProvider,
      logger,
    });

    assert.equal(report2.persistedCount, 0);
    assert.equal(report2.deduplicatedCount, report2.findings.length);
    assert.ok(report2.summary.includes("deduplicated="));
    assert.equal(getIncompleteTasks(db, "run_scout_1").length, report1.findings.length);
  } finally {
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});
