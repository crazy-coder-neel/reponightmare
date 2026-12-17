import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSafeCommand } from "../auditor/commandRunner.js";
import { redactString } from "../security/redact.js";

export const DEFAULT_SONAR_HOST_URL = "https://sonarcloud.io";

export interface SonarConfig {
  readonly token: string;
  readonly organization: string;
  readonly projectKey: string;
  readonly hostUrl: string;
}

export interface ReportTaskData {
  readonly ceTaskId: string;
  readonly projectKey?: string;
  readonly ceTaskUrl?: string;
  readonly dashboardUrl?: string;
}

export interface SonarQualityGateCondition {
  readonly status: string;
  readonly metricKey: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

export interface SonarPullRequestContext {
  readonly key: number;
  readonly branch: string;
  readonly base: string;
}

export interface SonarAnalysisResult {
  readonly ceTaskId: string;
  readonly analysisId: string;
  readonly projectKey: string;
  readonly branchName: string;
  readonly prNumber?: number;
  readonly gateStatus: "OK" | "WARN" | "ERROR" | "NONE";
  readonly passed: boolean;
  readonly conditions: readonly SonarQualityGateCondition[];
  readonly checkedAt: string;
}

export type SonarScannerExecutor = (params: {
  worktreePath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
  secretsToRedact: readonly string[];
}) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  reportTaskPath?: string;
}>;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}

export function loadEnvFileIfExists(
  envPath: string = path.resolve(process.cwd(), ".env")
): boolean {
  if (!fs.existsSync(envPath)) {
    return false;
  }
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
    return true;
  }
  return false;
}

export function loadSonarConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly envFilePath?: string; readonly loadEnvFile?: boolean }
): SonarConfig {
  const shouldLoadEnv = options?.loadEnvFile ?? env === process.env;
  if (shouldLoadEnv) {
    loadEnvFileIfExists(options?.envFilePath);
  }

  const token = (env.SONAR_TOKEN ?? "").trim();
  const organization = (env.SONAR_ORGANIZATION ?? "").trim();
  const projectKey = (env.SONAR_PROJECT_KEY ?? "").trim();
  const hostUrl = stripTrailingSlashes((env.SONAR_HOST_URL ?? DEFAULT_SONAR_HOST_URL).trim());

  if (token.length === 0) {
    throw new Error("SONAR_TOKEN is required for SonarQube Cloud analysis");
  }
  if (organization.length === 0) {
    throw new Error("SONAR_ORGANIZATION is required for SonarQube Cloud analysis");
  }
  if (projectKey.length === 0) {
    throw new Error("SONAR_PROJECT_KEY is required for SonarQube Cloud analysis");
  }
  if (hostUrl.length === 0) {
    throw new Error("SONAR_HOST_URL must not be empty");
  }
  if (
    !hostUrl.startsWith("https://") &&
    !hostUrl.startsWith("http://127.0.0.1") &&
    !hostUrl.startsWith("http://localhost")
  ) {
    throw new Error("SONAR_HOST_URL must use HTTPS");
  }

  return { token, organization, projectKey, hostUrl };
}

export type SonarSmokeTarget =
  | { readonly mode: "main_branch"; readonly branchName: string }
  | { readonly mode: "pull_request"; readonly pullRequest: SonarPullRequestContext }
  | {
      readonly mode: "pr_required";
      readonly branchName: string;
      readonly baseBranch: string;
      readonly reason: string;
    };

export function resolveSonarSmokeTarget(params: {
  readonly branchName: string;
  readonly env?: NodeJS.ProcessEnv;
}): SonarSmokeTarget {
  const env = params.env ?? process.env;
  const branchName = params.branchName.trim();
  const baseBranch = (env.SONAR_PR_BASE ?? env.GITHUB_BASE_BRANCH ?? "main").trim() || "main";
  const rawPrKey = (env.SONAR_PR_KEY ?? "").trim();

  if (rawPrKey.length > 0) {
    if (!/^\d+$/.test(rawPrKey)) {
      throw new Error("SONAR_PR_KEY must be a positive integer Pull Request number");
    }
    const key = Number(rawPrKey);
    if (!Number.isSafeInteger(key) || key <= 0) {
      throw new Error("SONAR_PR_KEY must be a positive integer Pull Request number");
    }
    const prBranch = (env.SONAR_PR_BRANCH ?? branchName).trim();
    if (prBranch.length === 0 || prBranch === "HEAD") {
      throw new Error(
        "SONAR_PR_BRANCH is required when SONAR_PR_KEY is set on a detached HEAD"
      );
    }
    if (prBranch === baseBranch) {
      throw new Error(
        `SONAR_PR_BRANCH ('${prBranch}') must differ from base branch ('${baseBranch}')`
      );
    }
    return {
      mode: "pull_request",
      pullRequest: {
        key,
        branch: prBranch,
        base: baseBranch,
      },
    };
  }

  if (branchName === baseBranch) {
    return {
      mode: "main_branch",
      branchName,
    };
  }

  return {
    mode: "pr_required",
    branchName,
    baseBranch,
    reason:
      `SonarQube Cloud Free plan does not allow non-main branch analysis for '${branchName}'. ` +
      `Open a real GitHub Pull Request against '${baseBranch}' and set SONAR_PR_KEY=<pr-number> ` +
      `(optional: SONAR_PR_BRANCH, SONAR_PR_BASE) to run PR analysis.`,
  };
}

export function buildSonarScannerArgs(params: {
  config: SonarConfig;
  branchName: string;
  commitSha: string;
  worktreePath: string;
  workingDir?: string;
  pullRequest?: SonarPullRequestContext;
}): string[] {
  const args = [
    `-Dsonar.host.url=${params.config.hostUrl}`,
    `-Dsonar.organization=${params.config.organization}`,
    `-Dsonar.projectKey=${params.config.projectKey}`,
    `-Dsonar.scm.revision=${params.commitSha}`,
    `-Dsonar.projectBaseDir=${params.worktreePath}`,
  ];

  if (params.pullRequest) {
    args.push(
      `-Dsonar.pullrequest.key=${params.pullRequest.key}`,
      `-Dsonar.pullrequest.branch=${params.pullRequest.branch}`,
      `-Dsonar.pullrequest.base=${params.pullRequest.base}`
    );
  } else {
    args.push(`-Dsonar.branch.name=${params.branchName}`);
  }

  if (params.workingDir) {
    args.push(`-Dsonar.working.directory=${params.workingDir}`);
  }

  const propsPath = path.join(params.worktreePath, "sonar-project.properties");
  if (!fs.existsSync(propsPath)) {
    args.push("-Dsonar.sources=.");
  }

  return args;
}

export function parseReportTaskFile(content: string): ReportTaskData {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    map.set(key, val);
  }

  const ceTaskId = map.get("ceTaskId") ?? "";
  if (ceTaskId.length === 0) {
    throw new Error("Missing ceTaskId in Sonar scanner report-task.txt");
  }

  return {
    ceTaskId,
    projectKey: map.get("projectKey"),
    ceTaskUrl: map.get("ceTaskUrl"),
    dashboardUrl: map.get("dashboardUrl"),
  };
}

export function formatScannerFailureDiagnostic(
  scanRes: {
    readonly exitCode: number;
    readonly timedOut: boolean;
    readonly durationMs: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly reportTaskPath?: string;
  },
  secretsToRedact: readonly string[] = []
): string {
  const MAX_TAIL = 1500;
  const stderrTail = redactString(scanRes.stderr.trim().slice(-MAX_TAIL), secretsToRedact);
  const stdoutTail = redactString(scanRes.stdout.trim().slice(-MAX_TAIL), secretsToRedact);

  const parts = [
    `SonarScanner failed (exitCode=${scanRes.exitCode}, timedOut=${scanRes.timedOut}, durationMs=${scanRes.durationMs}, reportTaskFound=${Boolean(scanRes.reportTaskPath)})`,
  ];
  if (stderrTail.length > 0) {
    parts.push(`stderr:\n${stderrTail}`);
  }
  if (stdoutTail.length > 0) {
    parts.push(`stdout:\n${stdoutTail}`);
  }
  return parts.join("\n");
}

export function createDefaultSonarScannerExecutor(
  scannerBin: string = "sonar-scanner"
): SonarScannerExecutor {
  return async ({ worktreePath, args, env, timeoutSeconds, secretsToRedact }) => {
    const existingWorkingArg = args.find((a) => a.startsWith("-Dsonar.working.directory="));
    const externalWorkDir = existingWorkingArg
      ? existingWorkingArg.slice("-Dsonar.working.directory=".length)
      : fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonarwork-"));

    const finalArgs = existingWorkingArg
      ? [...args]
      : [...args, `-Dsonar.working.directory=${externalWorkDir}`];

    const res = await runSafeCommand({
      name: "sonar-scanner",
      cwd: worktreePath,
      command: { bin: scannerBin, args: finalArgs },
      timeoutSeconds,
      env,
      secretsToRedact,
    });

    const candidates = [
      path.join(externalWorkDir, "report-task.txt"),
      path.join(worktreePath, ".scannerwork", "report-task.txt"),
      path.join(worktreePath, ".sonarqube", "out", "report-task.txt"),
    ];
    const reportTaskPath = candidates.find((p) => fs.existsSync(p));

    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      reportTaskPath,
    };
  };
}

function makeSonarAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`${token}:`, "utf8").toString("base64")}`;
}

async function fetchSonarJson(params: {
  url: string;
  token: string;
  fetchFn: typeof fetch;
  secretsToRedact: readonly string[];
  timeoutMs: number;
}): Promise<unknown> {
  const res = await params.fetchFn(params.url, {
    method: "GET",
    headers: {
      Authorization: makeSonarAuthHeader(params.token),
      Accept: "application/json",
      "User-Agent": "RepoNightmare",
    },
    signal: AbortSignal.timeout(params.timeoutMs),
  });

  if (res.status === 401 || res.status === 403) {
    const body = redactString(await res.text(), params.secretsToRedact).slice(0, 300);
    throw new Error(
      `SonarQube authentication failed (HTTP ${res.status}) at ${params.url}: ${body}`
    );
  }
  if (!res.ok) {
    const body = redactString(await res.text(), params.secretsToRedact).slice(0, 300);
    throw new Error(`SonarQube API error HTTP ${res.status}: ${body}`);
  }

  try {
    return (await res.json()) as unknown;
  } catch {
    throw new Error(`Malformed JSON response from SonarQube API (${params.url})`);
  }
}

export async function pollCeTaskUntilComplete(params: {
  config: SonarConfig;
  ceTaskId: string;
  fetchFn?: typeof fetch;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<{ ceTaskId: string; analysisId: string }> {
  const fetchFn = params.fetchFn ?? fetch;
  const intervalMs = params.pollIntervalMs ?? 2000;
  const timeoutMs = params.pollTimeoutMs ?? 60_000;
  const secrets = params.secretsToRedact ?? [];
  const deadline = Date.now() + timeoutMs;

  const url = `${params.config.hostUrl}/api/ce/task?id=${encodeURIComponent(params.ceTaskId)}`;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out polling SonarQube CE task ${params.ceTaskId}`);
    }

    const payload = (await fetchSonarJson({
      url,
      token: params.config.token,
      fetchFn,
      secretsToRedact: [params.config.token, ...secrets],
      timeoutMs: Math.min(10_000, remaining),
    })) as { task?: { status?: string; analysisId?: string; errorMessage?: string } };

    const task = payload?.task;
    if (!task || typeof task.status !== "string") {
      throw new Error("Malformed SonarQube api/ce/task response: missing task.status");
    }

    if (task.status === "SUCCESS") {
      if (typeof task.analysisId !== "string" || task.analysisId.length === 0) {
        throw new Error("SonarQube CE task succeeded but analysisId is missing");
      }
      return { ceTaskId: params.ceTaskId, analysisId: task.analysisId };
    }

    if (task.status === "FAILED" || task.status === "CANCELED") {
      const errDetail = task.errorMessage
        ? redactString(task.errorMessage, [params.config.token, ...secrets])
        : task.status;
      throw new Error(`SonarQube CE task ${params.ceTaskId} failed: ${errDetail}`);
    }

    if (task.status !== "PENDING" && task.status !== "IN_PROGRESS") {
      throw new Error(`Unexpected SonarQube CE task status: ${task.status}`);
    }

    const sleepMs = Math.min(intervalMs, Math.max(1, deadline - Date.now()));
    if (Date.now() + sleepMs >= deadline) {
      throw new Error(`Timed out polling SonarQube CE task ${params.ceTaskId}`);
    }
    await new Promise((r) => setTimeout(r, sleepMs));
  }
}

export async function fetchQualityGateStatus(params: {
  config: SonarConfig;
  analysisId: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<{
  gateStatus: "OK" | "WARN" | "ERROR" | "NONE";
  conditions: readonly SonarQualityGateCondition[];
}> {
  const fetchFn = params.fetchFn ?? fetch;
  const secrets = params.secretsToRedact ?? [];
  const url = `${params.config.hostUrl}/api/qualitygates/project_status?analysisId=${encodeURIComponent(params.analysisId)}`;

  const payload = (await fetchSonarJson({
    url,
    token: params.config.token,
    fetchFn,
    secretsToRedact: [params.config.token, ...secrets],
    timeoutMs: params.timeoutMs ?? 10_000,
  })) as {
    projectStatus?: {
      status?: string;
      conditions?: SonarQualityGateCondition[];
    };
  };

  const ps = payload?.projectStatus;
  if (!ps || typeof ps.status !== "string") {
    throw new Error("Malformed SonarQube qualitygates/project_status response");
  }

  if (ps.status !== "OK" && ps.status !== "WARN" && ps.status !== "ERROR" && ps.status !== "NONE") {
    throw new Error(`Invalid SonarQube quality gate status: ${ps.status}`);
  }

  const conditions = Array.isArray(ps.conditions) ? ps.conditions : [];
  return {
    gateStatus: ps.status,
    conditions,
  };
}
