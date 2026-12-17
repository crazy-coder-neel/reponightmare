export interface GitHubConfig {
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly apiUrl: string;
}

export interface PullRequestInfo {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly nodeId?: string;
  readonly isDraft: boolean;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly state: string;
  readonly alreadyExisted: boolean;
}

export interface PublishTaskOutcome {
  readonly taskId: string;
  readonly branchName: string;
  readonly status: "DRAFT_PR_CREATED" | "PR_OPENED" | "BLOCKED" | "RESUMED" | "FAILED";
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly headSha?: string;
  readonly reason?: string;
}

export interface PublishSummary {
  readonly runId: string;
  readonly published: number;
  readonly resumed: number;
  readonly blocked: number;
  readonly failed: number;
  readonly outcomes: readonly PublishTaskOutcome[];
}
