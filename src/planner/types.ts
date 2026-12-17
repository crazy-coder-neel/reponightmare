import type { FindingCategory, FindingSeverity } from "../scout/types.js";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type ApprovalStatus =
  | "AUTO_APPROVED"
  | "NEEDS_VERIFICATION"
  | "HUMAN_APPROVAL_REQUIRED";

export interface ScoreBreakdown {
  readonly severity: number;
  readonly impact: number;
  readonly confidence: number;
  readonly fixability: number;
  readonly total: number;
}

export interface StoredFindingRow {
  readonly issueId: string;
  readonly taskId: string;
  readonly fingerprint: string;
  readonly source: "SONAR" | "TEST" | "LINT" | "STATIC_AUDIT";
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly file: string;
  readonly line: number;
  readonly category: FindingCategory;
  readonly explanation: string;
}

export interface PlannedTask {
  readonly taskId: string;
  readonly planKey: string;
  readonly findingIds: readonly string[];
  readonly priorityScore: number;
  readonly scoreBreakdown: ScoreBreakdown;
  readonly riskLevel: RiskLevel;
  readonly approvalStatus: ApprovalStatus;
  readonly rationale: string;
  readonly dependencies: readonly string[];
  readonly requiredVerification: readonly string[];
  readonly executionOrder: number;
}

export interface ExecutionPlan {
  readonly runId: string;
  readonly generatedAt: string;
  readonly resumedFromCheckpoint: boolean;
  readonly skippedFromCheckpoint: number;
  readonly tasks: readonly PlannedTask[];
}
