import path from "node:path";

export interface AppConfig {
  readonly runId: string;
  readonly dbPath: string;
  readonly logDir: string;
  readonly repoOwner: string;
  readonly repoName: string;
  readonly defaultBranch: string;
  readonly runDurationMs: number;
  readonly secretsToRedact: readonly string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const now = new Date().toISOString().replace(/[:.]/g, "-");
  const runId = (env.REPONIGHTMARE_RUN_ID ?? `run_${now}`).trim();
  if (runId.length === 0) {
    throw new Error("REPONIGHTMARE_RUN_ID must not be empty");
  }

  const dataDirRaw = (env.REPONIGHTMARE_DATA_DIR ?? ".reponightmare").trim();
  if (dataDirRaw.length === 0) {
    throw new Error("REPONIGHTMARE_DATA_DIR must not be empty");
  }
  const dataDir = path.resolve(dataDirRaw);

  const defaultBranch = (env.DEFAULT_BRANCH ?? "main").trim();
  if (defaultBranch.length === 0) {
    throw new Error("DEFAULT_BRANCH must not be empty");
  }

  const hoursRaw = env.REPONIGHTMARE_HOURS ?? "6";
  const hours = Number(hoursRaw);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error(`Invalid REPONIGHTMARE_HOURS: ${hoursRaw}`);
  }

  const secretsToRedact = [
    env.GITHUB_TOKEN,
    env.SONAR_TOKEN,
    env.GH_TOKEN,
  ]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v) => v.length >= 4);

  return {
    runId,
    dbPath: path.join(dataDir, "reponightmare.db"),
    logDir: path.join(dataDir, "logs"),
    repoOwner: (env.GITHUB_OWNER ?? "").trim(),
    repoName: (env.GITHUB_REPO ?? "").trim(),
    defaultBranch,
    runDurationMs: Math.round(hours * 60 * 60 * 1000),
    secretsToRedact,
  };
}
