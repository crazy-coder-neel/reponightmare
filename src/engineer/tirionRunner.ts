import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { runSafeCommand } from "../auditor/commandRunner.js";
import { redactString } from "../security/redact.js";
import type { TirionRunResult } from "./types.js";

const MAX_PROMPT_CHARS = 8000;

export type TirionExecutor = (params: {
  worktreePath: string;
  prompt: string;
  timeoutSeconds: number;
  secretsToRedact: readonly string[];
}) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}>;

export function buildTirionArgs(params: {
  worktreePath: string;
  prompt: string;
  timeoutSeconds: number;
}): string[] {
  const safePrompt = params.prompt.slice(0, MAX_PROMPT_CHARS);
  const safeTimeout = Math.max(1, Math.floor(params.timeoutSeconds));
  return [
    "--cd",
    params.worktreePath,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--no-subagents",
    "--format",
    "result-json",
    "--timeout",
    String(safeTimeout),
    "--prompt",
    safePrompt,
  ];
}

export function createChildProcessTirionExecutor(
  tirionBin: string = "tirion"
): TirionExecutor {
  return async ({ worktreePath, prompt, timeoutSeconds, secretsToRedact }) => {
    const args = buildTirionArgs({ worktreePath, prompt, timeoutSeconds });
    const res = await runSafeCommand({
      name: "tirion",
      cwd: worktreePath,
      command: { bin: tirionBin, args },
      timeoutSeconds,
      secretsToRedact,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
    };
  };
}

export async function invokeAndRecordTirion(params: {
  db: DatabaseSync;
  taskId: string;
  worktreePath: string;
  prompt: string;
  timeoutSeconds: number;
  secretsToRedact?: readonly string[];
  executor?: TirionExecutor;
}): Promise<TirionRunResult> {
  const secrets = params.secretsToRedact ?? [];
  const executor = params.executor ?? createChildProcessTirionExecutor("tirion");
  const invocationId = `tir_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const promptHash = crypto.createHash("sha256").update(params.prompt).digest("hex");

  const execRes = await executor({
    worktreePath: params.worktreePath,
    prompt: params.prompt,
    timeoutSeconds: params.timeoutSeconds,
    secretsToRedact: secrets,
  });

  const safeStdout = redactString(execRes.stdout, secrets);
  const safeStderr = redactString(execRes.stderr, secrets);

  params.db
    .prepare(
      `INSERT INTO tirion_invocations (id, task_id, prompt_hash, exit_code, duration_ms, stdout_json, stderr_log, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      invocationId,
      params.taskId,
      promptHash,
      execRes.exitCode,
      execRes.durationMs,
      safeStdout,
      safeStderr,
      new Date().toISOString()
    );

  return {
    invocationId,
    exitCode: execRes.exitCode,
    durationMs: execRes.durationMs,
    stdout: safeStdout,
    stderr: safeStderr,
    timedOut: execRes.timedOut,
  };
}
