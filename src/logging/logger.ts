import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactString, redactValue } from "../security/redact.js";

export type AgentRole = "DAEMON" | "SCOUT" | "PLANNER" | "ENGINEER" | "AUDITOR";
export type LogLevel = "INFO" | "WARN" | "ERROR";

export interface StructuredLogger {
  log(
    agent: AgentRole,
    level: LogLevel,
    message: string,
    options?: { taskId?: string; meta?: unknown }
  ): void;
}

export function createStructuredLogger(params: {
  db: DatabaseSync;
  runId: string;
  logDir: string;
  secretsToRedact?: readonly string[];
}): StructuredLogger {
  fs.mkdirSync(params.logDir, { recursive: true });
  const jsonlPath = path.join(params.logDir, `${params.runId}.jsonl`);
  const secrets = params.secretsToRedact ?? [];

  const insertStmt = params.db.prepare(
    `INSERT INTO execution_logs (run_id, task_id, agent, level, message, meta_json, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

  return {
    log(agent, level, message, options) {
      const timestamp = new Date().toISOString();
      const safeMessage = redactString(message, secrets);
      const redactedMeta =
        options?.meta !== undefined
          ? redactValue(options.meta, secrets)
          : undefined;
      const safeMetaJson =
        redactedMeta !== undefined ? JSON.stringify(redactedMeta) : null;

      const line = JSON.stringify({
        timestamp,
        runId: params.runId,
        taskId: options?.taskId ?? null,
        agent,
        level,
        message: safeMessage,
        meta: redactedMeta,
      });

      fs.appendFileSync(jsonlPath, `${line}\n`, "utf8");
      try {
        insertStmt.run(
          params.runId,
          options?.taskId ?? null,
          agent,
          level,
          safeMessage,
          safeMetaJson,
          timestamp
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[reponightmare] SQLite log insert failed: ${redactString(errMsg, secrets)}\n`
        );
      }
    },
  };
}
