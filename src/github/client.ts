import { redactString } from "../security/redact.js";
import { loadEnvFileIfExists } from "../sonar/client.js";
import type { GitHubConfig, PullRequestInfo } from "./types.js";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const VALID_SLUG_RE = /^[A-Za-z0-9_.-]+$/;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}

export function loadGitHubConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly envFilePath?: string; readonly loadEnvFile?: boolean }
): GitHubConfig {
  const shouldLoadEnv = options?.loadEnvFile ?? env === process.env;
  if (shouldLoadEnv) {
    loadEnvFileIfExists(options?.envFilePath);
  }

  const token = (env.GITHUB_TOKEN ?? "").trim();
  const owner = (env.GITHUB_OWNER ?? "").trim();
  const repo = (env.GITHUB_REPO ?? "").trim();
  const baseBranch = (env.GITHUB_BASE_BRANCH ?? env.DEFAULT_BRANCH ?? "main").trim();
  const apiUrl = stripTrailingSlashes((env.GITHUB_API_URL ?? DEFAULT_GITHUB_API_URL).trim());

  if (token.length === 0) {
    throw new Error("GITHUB_TOKEN is required for GitHub publishing");
  }
  if (owner.length === 0 || !VALID_SLUG_RE.test(owner)) {
    throw new Error("GITHUB_OWNER is missing or invalid");
  }
  if (repo.length === 0 || !VALID_SLUG_RE.test(repo)) {
    throw new Error("GITHUB_REPO is missing or invalid");
  }
  if (baseBranch.length === 0) {
    throw new Error("GITHUB_BASE_BRANCH must not be empty");
  }
  if (
    !apiUrl.startsWith("https://") &&
    !apiUrl.startsWith("http://127.0.0.1") &&
    !apiUrl.startsWith("http://localhost")
  ) {
    throw new Error("GITHUB_API_URL must use HTTPS");
  }

  return { token, owner, repo, baseBranch, apiUrl };
}

async function fetchGitHubJson(params: {
  url: string;
  method: "GET" | "POST";
  token: string;
  body?: unknown;
  fetchFn: typeof fetch;
  timeoutMs: number;
  secretsToRedact: readonly string[];
}): Promise<unknown> {
  const res = await params.fetchFn(params.url, {
    method: params.method,
    headers: {
      Authorization: `Bearer ${params.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "RepoNightmare",
      ...(params.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: AbortSignal.timeout(params.timeoutMs),
  });

  if (res.status === 401) {
    throw new Error("GitHub authentication failed (HTTP 401)");
  }
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    const bodyText = redactString(await res.text(), [params.token, ...params.secretsToRedact]).slice(
      0,
      300
    );
    if (remaining === "0" || res.status === 429) {
      throw new Error(`GitHub API rate limit exceeded (HTTP ${res.status}, reset=${reset ?? "unknown"})`);
    }
    throw new Error(`GitHub API forbidden (HTTP 403): ${bodyText}`);
  }
  if (!res.ok) {
    const bodyText = redactString(await res.text(), [params.token, ...params.secretsToRedact]).slice(
      0,
      300
    );
    throw new Error(`GitHub API error HTTP ${res.status}: ${bodyText}`);
  }

  try {
    return (await res.json()) as unknown;
  } catch {
    throw new Error(`Malformed JSON response from GitHub API (${params.url})`);
  }
}

export async function fetchGitHubRepoDefaultBranch(params: {
  config: GitHubConfig;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<string> {
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${params.config.apiUrl}/repos/${params.config.owner}/${params.config.repo}`;
  const payload = (await fetchGitHubJson({
    url,
    method: "GET",
    token: params.config.token,
    fetchFn,
    timeoutMs: params.timeoutMs ?? 15_000,
    secretsToRedact: params.secretsToRedact ?? [],
  })) as { default_branch?: string };

  if (!payload || typeof payload.default_branch !== "string" || payload.default_branch.length === 0) {
    throw new Error("Malformed GitHub repository response: missing default_branch");
  }
  return payload.default_branch;
}

export async function findExistingPullRequest(params: {
  config: GitHubConfig;
  branchName: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<PullRequestInfo | null> {
  const fetchFn = params.fetchFn ?? fetch;
  const head = encodeURIComponent(`${params.config.owner}:${params.branchName}`);
  const url = `${params.config.apiUrl}/repos/${params.config.owner}/${params.config.repo}/pulls?head=${head}&state=all`;

  const payload = (await fetchGitHubJson({
    url,
    method: "GET",
    token: params.config.token,
    fetchFn,
    timeoutMs: params.timeoutMs ?? 15_000,
    secretsToRedact: params.secretsToRedact ?? [],
  })) as Array<{
    number?: number;
    html_url?: string;
    node_id?: string;
    draft?: boolean;
    state?: string;
    head?: { ref?: string; sha?: string };
    base?: { ref?: string };
  }>;

  if (!Array.isArray(payload) || payload.length === 0) {
    return null;
  }

  const pr = payload.find((p) => p.state === "open") ?? payload[0];
  if (!pr || typeof pr.number !== "number" || typeof pr.html_url !== "string") {
    throw new Error("Malformed GitHub pull request list response");
  }

  return {
    prNumber: pr.number,
    prUrl: pr.html_url,
    nodeId: typeof pr.node_id === "string" ? pr.node_id : undefined,
    isDraft: Boolean(pr.draft),
    branchName: pr.head?.ref ?? params.branchName,
    baseBranch: pr.base?.ref ?? params.config.baseBranch,
    headSha: pr.head?.sha ?? "",
    state: pr.state ?? "open",
    alreadyExisted: true,
  };
}

export async function getPullRequest(params: {
  config: GitHubConfig;
  prNumber: number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<PullRequestInfo> {
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${params.config.apiUrl}/repos/${params.config.owner}/${params.config.repo}/pulls/${params.prNumber}`;

  const pr = (await fetchGitHubJson({
    url,
    method: "GET",
    token: params.config.token,
    fetchFn,
    timeoutMs: params.timeoutMs ?? 15_000,
    secretsToRedact: params.secretsToRedact ?? [],
  })) as {
    number?: number;
    html_url?: string;
    node_id?: string;
    draft?: boolean;
    state?: string;
    head?: { ref?: string; sha?: string };
    base?: { ref?: string };
  };

  if (!pr || typeof pr.number !== "number" || typeof pr.html_url !== "string") {
    throw new Error("Malformed GitHub pull request response");
  }

  return {
    prNumber: pr.number,
    prUrl: pr.html_url,
    nodeId: typeof pr.node_id === "string" ? pr.node_id : undefined,
    isDraft: Boolean(pr.draft),
    branchName: pr.head?.ref ?? "",
    baseBranch: pr.base?.ref ?? params.config.baseBranch,
    headSha: pr.head?.sha ?? "",
    state: pr.state ?? "open",
    alreadyExisted: true,
  };
}

export async function createPullRequest(params: {
  config: GitHubConfig;
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
  draft?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<PullRequestInfo> {
  const fetchFn = params.fetchFn ?? fetch;
  const secrets = [params.config.token, ...(params.secretsToRedact ?? [])];
  const url = `${params.config.apiUrl}/repos/${params.config.owner}/${params.config.repo}/pulls`;

  const payload = (await fetchGitHubJson({
    url,
    method: "POST",
    token: params.config.token,
    body: {
      title: redactString(params.title, secrets),
      body: redactString(params.body, secrets),
      head: params.headBranch,
      base: params.baseBranch,
      ...(params.draft !== undefined ? { draft: params.draft } : {}),
    },
    fetchFn,
    timeoutMs: params.timeoutMs ?? 15_000,
    secretsToRedact: secrets,
  })) as {
    number?: number;
    html_url?: string;
    node_id?: string;
    draft?: boolean;
    state?: string;
    head?: { ref?: string; sha?: string };
    base?: { ref?: string };
  };

  if (!payload || typeof payload.number !== "number" || typeof payload.html_url !== "string") {
    throw new Error("Malformed GitHub create pull request response");
  }

  return {
    prNumber: payload.number,
    prUrl: payload.html_url,
    nodeId: typeof payload.node_id === "string" ? payload.node_id : undefined,
    isDraft: Boolean(payload.draft),
    branchName: payload.head?.ref ?? params.headBranch,
    baseBranch: payload.base?.ref ?? params.baseBranch,
    headSha: payload.head?.sha ?? "",
    state: payload.state ?? "open",
    alreadyExisted: false,
  };
}

export async function markPullRequestReadyForReview(params: {
  config: GitHubConfig;
  nodeId: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  secretsToRedact?: readonly string[];
}): Promise<{ isDraft: boolean }> {
  const fetchFn = params.fetchFn ?? fetch;
  const secrets = [params.config.token, ...(params.secretsToRedact ?? [])];
  const graphqlUrl = `${params.config.apiUrl}/graphql`;

  const payload = (await fetchGitHubJson({
    url: graphqlUrl,
    method: "POST",
    token: params.config.token,
    body: {
      query: `mutation($pullRequestId: ID!) {
        markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
          pullRequest { id isDraft }
        }
      }`,
      variables: { pullRequestId: params.nodeId },
    },
    fetchFn,
    timeoutMs: params.timeoutMs ?? 15_000,
    secretsToRedact: secrets,
  })) as {
    data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } };
    errors?: Array<{ message?: string }>;
  };

  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const msg = payload.errors.map((e) => e.message ?? "GraphQL error").join("; ");
    throw new Error(redactString(`GitHub GraphQL error: ${msg}`, secrets));
  }

  const prNode = payload.data?.markPullRequestReadyForReview?.pullRequest;
  if (!prNode || typeof prNode.isDraft !== "boolean") {
    throw new Error("Malformed GitHub markPullRequestReadyForReview response");
  }

  return { isDraft: prNode.isDraft };
}
