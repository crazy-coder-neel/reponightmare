import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runSafeCommand } from "../src/auditor/commandRunner.js";
import {
  buildSafeSubprocessEnv,
  filterTrustedPathEntries,
  FIXED_SYSTEM_PATH,
  resolveTrustedExecutable,
} from "../src/security/subprocessEnv.js";

test("filterTrustedPathEntries rejects writable, temporary, relative, and project directories", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-path-test-"));
  try {
    const raw = [
      "/tmp",
      tmpDir,
      process.cwd(),
      "./node_modules/.bin",
      "/usr/bin",
      "/bin",
      "/nonexistent/system/dir",
    ].join(path.delimiter);

    const filtered = filterTrustedPathEntries(raw);
    assert.equal(filtered.includes("/tmp"), false);
    assert.equal(filtered.includes(tmpDir), false);
    assert.equal(filtered.includes(process.cwd()), false);
    assert.equal(filtered.includes("./node_modules/.bin"), false);
    assert.ok(filtered.includes("/usr/bin"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildSafeSubprocessEnv enforces fixed system PATH and drops inherited secrets", () => {
  const env = buildSafeSubprocessEnv(
    { PATH: "/tmp/evil", CUSTOM_VAR: "ok" },
    {
      PATH: "/tmp/inherited-evil:./bin:/usr/bin",
      HOME: "/home/test",
      GITHUB_TOKEN: "ghp_should_not_leak_to_subprocess_1234",
      SONAR_TOKEN: "sqp_should_not_leak_to_subprocess_1234",
    }
  );

  assert.equal(env.PATH?.includes("/tmp"), false);
  assert.equal(env.PATH?.includes("./bin"), false);
  assert.equal(env.PATH, filterTrustedPathEntries(FIXED_SYSTEM_PATH).join(path.delimiter));
  assert.equal(env.HOME, "/home/test");
  assert.equal(env.CUSTOM_VAR, "ok");
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.SONAR_TOKEN, undefined);
});

test("resolveTrustedExecutable resolves git and node to absolute system paths and rejects unknown binaries", () => {
  const gitPath = resolveTrustedExecutable("git");
  assert.ok(path.isAbsolute(gitPath));
  assert.equal(fs.existsSync(gitPath), true);

  const nodePath = resolveTrustedExecutable(process.execPath);
  assert.equal(nodePath, process.execPath);

  assert.throws(() => resolveTrustedExecutable("nonexistent_binary_xyz"), /Trusted executable not found/);
  assert.throws(() => resolveTrustedExecutable("/usr/bin"), /not a regular file/);
});

test("runSafeCommand executes with shell:false, fixed PATH, and redacts secrets", async () => {
  const res = await runSafeCommand({
    name: "env-check",
    cwd: process.cwd(),
    command: {
      bin: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({ path: process.env.PATH, tok: process.env.SONAR_TOKEN || '' }))",
      ],
    },
    timeoutSeconds: 5,
    env: { SONAR_TOKEN: "sqp_secret_in_subprocess_123456" },
    secretsToRedact: ["sqp_secret_in_subprocess_123456"],
  });

  assert.equal(res.passed, true);
  assert.equal(res.stdout.includes("sqp_secret_in_subprocess_123456"), false);
  const parsed = JSON.parse(res.stdout) as { path: string; tok: string };
  assert.equal(parsed.path.includes("/tmp"), false);
  assert.equal(parsed.tok, "[REDACTED]");
});
