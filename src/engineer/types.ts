import type { ApprovalStatus, RiskLevel } from "../planner/types.js";

export interface EligiblePlannedTask {
  readonly taskId: string;
  readonly runId: string;
  readonly planKey: string;
  readonly branchName: string;
  readonly defaultBranch: string;
  readonly baselineSha: string;
  readonly priorityScore: number;
  readonly riskLevel: RiskLevel;
  readonly approvalStatus: ApprovalStatus;
  readonly executionOrder: number;
  readonly dependencies: readonly string[];
  readonly findingIds: readonly string[];
  readonly rationale: string;
  readonly status: string;
}

export interface TirionRunResult {
  readonly invocationId: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface EngineerTaskOutcome {
  readonly taskId: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly invocationId?: string;
  readonly commitSha?: string;
  readonly status: "VERIFYING" | "FAILED" | "SKIPPED_BLOCKED" | "RESUMED";
  readonly resumedFromCheckpoint: boolean;
  readonly reason?: string;
}

export interface EngineerRunSummary {
  readonly runId: string;
  readonly executed: readonly EngineerTaskOutcome[];
  readonly skippedBlocked: number;
  readonly failed: number;
  readonly resumed: number;
}
