import { spawn } from "node:child_process";
import { redactString } from "../security/redact.js";
import {
  buildSafeSubprocessEnv,
  resolveTrustedExecutable,
} from "../security/subprocessEnv.js";
import type { VerificationCheckResult } from "./types.js";

const MAX_STDIO_CHARS = 64_000;

export interface CommandSpec {
  readonly bin: string;
  readonly args: readonly string[];
}

export async function runSafeCommand(params: {
  name: string;
  cwd: string;
  command: CommandSpec;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  secretsToRedact?: readonly string[];
}): Promise<VerificationCheckResult> {
  const started = Date.now();
  const secrets = params.secretsToRedact ?? [];
  const cmdLabel = `${params.command.bin} ${params.command.args.join(" ")}`.trim();

  return new Promise((resolve) => {
    const isPosix = process.platform !== "win32";
    const childEnv = buildSafeSubprocessEnv(params.env);
    let resolvedBin: string;
    try {
      resolvedBin = resolveTrustedExecutable(params.command.bin, { allowUserLocalBin: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({
        name: params.name,
        command: redactString(cmdLabel, secrets),
        exitCode: 1,
        durationMs: Date.now() - started,
        timedOut: false,
        passed: false,
        stdout: "",
        stderr: redactString(msg, secrets),
      });
      return;
    }

    const child = spawn(resolvedBin, [...params.command.args], {
      cwd: params.cwd,
      env: childEnv,
      shell: false,
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killProcessGroup = (signal: NodeJS.Signals): void => {
      if (isPosix && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Process group already exited
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited
      }
    };

    const finish = (exitCode: number, extraErr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardCloseTimer) clearTimeout(hardCloseTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const combinedStderr = extraErr ? `${stderr}\n${extraErr}`.trim() : stderr;
      resolve({
        name: params.name,
        command: redactString(cmdLabel, secrets),
        exitCode,
        durationMs: Date.now() - started,
        timedOut,
        passed: !timedOut && exitCode === 0,
        stdout: redactString(stdout.slice(0, MAX_STDIO_CHARS), secrets),
        stderr: redactString(combinedStderr.slice(0, MAX_STDIO_CHARS), secrets),
      });
    };

    const timeoutMs = Math.max(100, params.timeoutSeconds * 1000);
    let killTimer: NodeJS.Timeout | undefined;
    let hardCloseTimer: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup("SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) {
          killProcessGroup("SIGKILL");
          hardCloseTimer = setTimeout(() => finish(143), 250);
        }
      }, 1000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_STDIO_CHARS) {
        stdout += chunk.toString();
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_STDIO_CHARS) {
        stderr += chunk.toString();
      }
    });

    child.on("error", (err) => {
      finish(1, err.message);
    });

    child.on("close", (code) => {
      finish(timedOut ? 143 : (code ?? 1));
    });
  });
}
