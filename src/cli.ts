import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { ensureAuditorSchema } from "./auditor/schema.js";
import { loadConfig } from "./config.js";
import { openAppDatabase } from "./db/connection.js";
import { ensureFreePlanMigrations } from "./db/migrations.js";
import { createStructuredLogger } from "./logging/logger.js";
import { createOllamaProvider } from "./omega/provider.js";
import {
  DEFAULT_PATROL_DURATION_MS,
  DEFAULT_PATROL_SCAN_INTERVAL_MS,
  requestPatrolStop,
  runPatrol,
} from "./orchestrator/patrol.js";
import {
  ensureOrchestrationSchema,
  ensurePatrolSchema,
} from "./orchestrator/schema.js";
import type { PatrolResult, RunPatrolParams } from "./orchestrator/types.js";
import { ensurePlannerSchema } from "./planner/schema.js";
import { generateMorningReport } from "./report/morningReport.js";
import { redactString } from "./security/redact.js";
import { loadEnvFileIfExists } from "./sonar/client.js";

export type CliCommand =
  | "patrol"
  | "patrol:resume"
  | "report"
  | "status"
  | "stop"
  | "help"
  | "version";

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly runId?: string;
  readonly repoPath: string;
  readonly dataDir?: string;
  readonly outputDir?: string;
  readonly hours?: number;
  readonly intervalMinutes?: number;
  readonly maxCycles?: number;
  readonly publishEnabled: boolean;
  readonly sonarEnabled: boolean;
  readonly recoverStale: boolean;
  readonly approvedHighRiskTaskIds: ReadonlySet<string>;
}

const VALID_COMMANDS = new Set<string>([
  "patrol",
  "patrol:resume",
  "report",
  "status",
  "stop",
  "help",
  "version",
]);

export function getCliVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    }
  } catch {
    // Fallback
  }
  return "0.1.0";
}

export function formatCliHelp(): string {
  return [
    "RepoNightmare — Autonomous Overnight Repository Maintenance",
    "",
    "Usage:",
    "  reponightmare <command> [options]",
    "",
    "Commands:",
    "  patrol           Start a six-hour autonomous repository patrol",
    "  patrol:resume    Resume an interrupted or stopped patrol",
    "  report           Generate Markdown and JSON morning reports",
    "  status           Show persisted status for a run or latest run",
    "  stop             Request graceful persisted stop for a running patrol",
    "",
    "Options:",
    "  --run-id <id>             Target run ID (optional for resume/report/status/stop)",
    "  --repo <path>             Local Git repository path (default: cwd)",
    "  --data-dir <path>         Data/SQLite directory (default: .reponightmare)",
    "  --output-dir <path>       Report output directory (report command)",
    "  --hours <n>               Patrol duration in hours (default: 6)",
    "  --interval-minutes <n>    Scan interval in minutes (default: 10)",
    "  --max-cycles <n>          Maximum scan cycles before stopping",
    "  --dry-run                 Disable GitHub publishing (local verification only)",
    "  --no-sonar                Disable SonarQube PR analysis",
    "  --recover-stale           Recover stale RUNNING state before starting",
    "  --approve-task <id>       Approve a HIGH-risk task ID (repeatable)",
    "  -h, --help                Show this help message",
    "  -v, --version             Show version",
    "",
  ].join("\n");
}

function readNextValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("-")) {
    throw new Error(`Missing value for option ${flag}`);
  }
  return val;
}

function parsePositiveNumber(raw: string, flag: string, allowZero = false): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`Invalid number for ${flag}: ${raw}`);
  }
  return n;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  if (argv.length === 0) {
    return {
      command: "help",
      repoPath: process.cwd(),
      publishEnabled: true,
      sonarEnabled: true,
      recoverStale: false,
      approvedHighRiskTaskIds: new Set(),
    };
  }

  let command: CliCommand | undefined;
  let runId: string | undefined;
  let repoPath = process.cwd();
  let dataDir: string | undefined;
  let outputDir: string | undefined;
  let hours: number | undefined;
  let intervalMinutes: number | undefined;
  let maxCycles: number | undefined;
  let publishEnabled = true;
  let sonarEnabled = true;
  let recoverStale = false;
  const approvedHighRiskTaskIds = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return {
        command: "help",
        repoPath,
        publishEnabled,
        sonarEnabled,
        recoverStale,
        approvedHighRiskTaskIds,
      };
    }
    if (arg === "-v" || arg === "--version") {
      return {
        command: "version",
        repoPath,
        publishEnabled,
        sonarEnabled,
        recoverStale,
        approvedHighRiskTaskIds,
      };
    }

    if (!arg.startsWith("-") && !command) {
      if (!VALID_COMMANDS.has(arg)) {
        throw new Error(`Unknown command: ${arg}`);
      }
      command = arg as CliCommand;
      continue;
    }

    switch (arg) {
      case "--run-id":
        runId = readNextValue(argv, i, arg).trim();
        if (runId.length === 0) throw new Error("--run-id must not be empty");
        i++;
        break;
      case "--repo":
        repoPath = path.resolve(readNextValue(argv, i, arg));
        i++;
        break;
      case "--data-dir":
        dataDir = path.resolve(readNextValue(argv, i, arg));
        i++;
        break;
      case "--output-dir":
        outputDir = path.resolve(readNextValue(argv, i, arg));
        i++;
        break;
      case "--hours":
        hours = parsePositiveNumber(readNextValue(argv, i, arg), arg);
        i++;
        break;
      case "--interval-minutes":
        intervalMinutes = parsePositiveNumber(readNextValue(argv, i, arg), arg, true);
        i++;
        break;
      case "--max-cycles":
        maxCycles = Math.floor(parsePositiveNumber(readNextValue(argv, i, arg), arg));
        i++;
        break;
      case "--dry-run":
        publishEnabled = false;
        break;
      case "--no-sonar":
        sonarEnabled = false;
        break;
      case "--recover-stale":
        recoverStale = true;
        break;
      case "--approve-task": {
        const taskId = readNextValue(argv, i, arg).trim();
        if (taskId.length === 0) throw new Error("--approve-task must not be empty");
        approvedHighRiskTaskIds.add(taskId);
        i++;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!command) {
    throw new Error("A command is required (patrol, patrol:resume, report, status, stop)");
  }

  return {
    command,
    runId,
    repoPath,
    dataDir,
    outputDir,
    hours,
    intervalMinutes,
    maxCycles,
    publishEnabled,
    sonarEnabled,
    recoverStale,
    approvedHighRiskTaskIds,
  };
}

function initializeAllSchemas(db: DatabaseSync): void {
  ensurePlannerSchema(db);
  ensureAuditorSchema(db);
  ensureFreePlanMigrations(db);
  ensureOrchestrationSchema(db);
  ensurePatrolSchema(db);
}

function resolveLatestRunId(
  db: DatabaseSync,
  filter?: { readonly status?: string; readonly preferPatrol?: boolean }
): string | null {
  if (filter?.preferPatrol) {
    const row = filter.status
      ? (db
          .prepare(
            `SELECT run_id FROM patrol_sessions WHERE status = ? ORDER BY updated_at DESC LIMIT 1`
          )
          .get(filter.status) as { run_id: string } | undefined)
      : (db
          .prepare(
            `SELECT run_id FROM patrol_sessions ORDER BY updated_at DESC LIMIT 1`
          )
          .get() as { run_id: string } | undefined);
    if (row) return row.run_id;
  }

  const runRow = db
    .prepare(`SELECT id FROM runs ORDER BY started_at DESC LIMIT 1`)
    .get() as { id: string } | undefined;
  return runRow?.id ?? null;
}

export interface CliIo {
  readonly stdout: (msg: string) => void;
  readonly stderr: (msg: string) => void;
  readonly runPatrolFn?: (params: RunPatrolParams) => Promise<PatrolResult>;
  readonly env?: NodeJS.ProcessEnv;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (m) => process.stdout.write(`${m}\n`),
    stderr: (m) => process.stderr.write(`${m}\n`),
  }
): Promise<number> {
  loadEnvFileIfExists();
  const env = io.env ?? process.env;

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    io.stderr("Run with --help for usage.");
    return 2;
  }

  if (parsed.command === "help") {
    io.stdout(formatCliHelp());
    return 0;
  }
  if (parsed.command === "version") {
    io.stdout(`reponightmare v${getCliVersion()}`);
    return 0;
  }

  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(parsed.dataDir ? { REPONIGHTMARE_DATA_DIR: parsed.dataDir } : {}),
    ...(parsed.hours !== undefined ? { REPONIGHTMARE_HOURS: String(parsed.hours) } : {}),
    ...(parsed.runId ? { REPONIGHTMARE_RUN_ID: parsed.runId } : {}),
  };
  const appConfig = loadConfig(effectiveEnv);
  const secrets = appConfig.secretsToRedact;
  const dataDir = path.dirname(appConfig.dbPath);

  const db = openAppDatabase(appConfig.dbPath);
  try {
    initializeAllSchemas(db);

    if (parsed.command === "stop") {
      const targetRunId =
        parsed.runId ?? resolveLatestRunId(db, { status: "RUNNING", preferPatrol: true });
      if (!targetRunId) {
        io.stderr("No RUNNING patrol session found to stop.");
        return 1;
      }
      const stopRes = requestPatrolStop(db, targetRunId);
      if (!stopRes.requested) {
        io.stderr(
          `Cannot stop patrol '${targetRunId}': status is ${stopRes.status ?? "NOT_FOUND"}.`
        );
        return 1;
      }
      io.stdout(
        JSON.stringify({
          runId: targetRunId,
          stopRequested: true,
          alreadyRequested: stopRes.alreadyRequested,
        })
      );
      return 0;
    }

    if (parsed.command === "status") {
      const targetRunId = parsed.runId ?? resolveLatestRunId(db, { preferPatrol: true });
      if (!targetRunId) {
        io.stderr("No RepoNightmare runs found.");
        return 1;
      }
      const runRow = db.prepare(`SELECT * FROM runs WHERE id = ?`).get(targetRunId) as
        | Record<string, unknown>
        | undefined;
      if (!runRow) {
        io.stderr(`Run '${targetRunId}' not found.`);
        return 1;
      }
      const patrolRow = db
        .prepare(`SELECT status, cycles_completed, work_cycles, idle_cycles, failed_cycles, stop_requested, deadline_at, last_scan_at FROM patrol_sessions WHERE run_id = ?`)
        .get(targetRunId) as Record<string, unknown> | undefined;
      const taskCounts = db
        .prepare(`SELECT status, COUNT(*) AS count FROM tasks WHERE run_id = ? GROUP BY status`)
        .all(targetRunId) as Array<{ status: string; count: number }>;
      const prCount = (
        db
          .prepare(`SELECT COUNT(*) AS count FROM pull_requests pr INNER JOIN tasks t ON t.id = pr.task_id WHERE t.run_id = ?`)
          .get(targetRunId) as { count: number }
      ).count;

      io.stdout(
        redactString(
          JSON.stringify(
            {
              runId: targetRunId,
              runStatus: runRow.status,
              repository: `${runRow.repo_owner}/${runRow.repo_name}`,
              startedAt: runRow.started_at,
              deadlineAt: runRow.deadline_at,
              endedAt: runRow.ended_at,
              patrol: patrolRow ?? null,
              tasks: Object.fromEntries(taskCounts.map((r) => [r.status, r.count])),
              pullRequests: prCount,
            },
            null,
            2
          ),
          secrets
        )
      );
      return 0;
    }

    if (parsed.command === "report") {
      const targetRunId = parsed.runId ?? resolveLatestRunId(db, { preferPatrol: true });
      if (!targetRunId) {
        io.stderr("No RepoNightmare runs found for report generation.");
        return 1;
      }
      const generated = generateMorningReport({
        db,
        runId: targetRunId,
        outputDir: parsed.outputDir,
        dataDir,
        secretsToRedact: secrets,
      });
      io.stdout(
        JSON.stringify(
          {
            runId: targetRunId,
            markdownPath: generated.markdownPath,
            jsonPath: generated.jsonPath,
            finalStatus: generated.report.patrol.finalStatus,
          },
          null,
          2
        )
      );
      return 0;
    }

    // patrol or patrol:resume
    let targetRunId = appConfig.runId;
    if (parsed.command === "patrol:resume") {
      const resumeId = parsed.runId ?? resolveLatestRunId(db, { preferPatrol: true });
      if (!resumeId) {
        io.stderr("No existing patrol session found to resume.");
        return 1;
      }
      targetRunId = resumeId;
    }

    const logger = createStructuredLogger({
      db,
      runId: targetRunId,
      logDir: appConfig.logDir,
      secretsToRedact: secrets,
    });
    const provider = createOllamaProvider();
    const worktreeBaseDir = path.join(dataDir, "worktrees");
    const depsCacheDir = path.join(dataDir, "deps-cache");
    const scanIntervalMs =
      parsed.intervalMinutes !== undefined
        ? Math.round(parsed.intervalMinutes * 60 * 1000)
        : DEFAULT_PATROL_SCAN_INTERVAL_MS;
    const runDurationMs =
      parsed.hours !== undefined
        ? appConfig.runDurationMs
        : DEFAULT_PATROL_DURATION_MS;

    const patrolFn = io.runPatrolFn ?? runPatrol;
    const result = await patrolFn({
      db,
      runId: targetRunId,
      repoPath: parsed.repoPath,
      worktreeBaseDir,
      depsCacheDir,
      enforceAllowedFiles: true,
      repoOwner: appConfig.repoOwner || undefined,
      repoName: appConfig.repoName || undefined,
      defaultBranch: appConfig.defaultBranch,
      runDurationMs,
      scanIntervalMs,
      maxCycles: parsed.maxCycles,
      publishEnabled: parsed.publishEnabled,
      sonarEnabled: parsed.sonarEnabled,
      recoverStale: parsed.command === "patrol:resume" ? true : parsed.recoverStale,
      approvedHighRiskTaskIds: parsed.approvedHighRiskTaskIds,
      provider,
      logger,
      secretsToRedact: secrets,
    });

    io.stdout(
      redactString(
        JSON.stringify(
          {
            runId: result.runId,
            status: result.status,
            resumed: result.resumed,
            cancelled: result.cancelled,
            cyclesCompleted: result.cyclesCompleted,
            workCycles: result.workCycles,
            idleCycles: result.idleCycles,
            failedCycles: result.failedCycles,
            deadlineAt: result.deadlineAt,
            endedAt: result.endedAt,
            error: result.error,
          },
          null,
          2
        ),
        secrets
      )
    );

    return result.status === "FAILED" ? 1 : 0;
  } catch (err) {
    const safeMsg = redactString(err instanceof Error ? err.message : String(err), secrets);
    io.stderr(`Error: ${safeMsg}`);
    return 1;
  } finally {
    db.close();
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    }
  );
}
