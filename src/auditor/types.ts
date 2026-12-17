import type { SonarAnalysisResult } from "../sonar/client.js";

export type AuditDecision = "PASSED" | "FAILED" | "NEEDS_HUMAN_REVIEW";

export type AuditStage =
  | "DIFF_INSPECTED"
  | "BUILD_CHECKED"
  | "TYPECHECK_CHECKED"
  | "TESTS_CHECKED"
  | "SONAR_SCANNER_DONE"
  | "SONAR_GATE_CHECKED";

export interface ChangedFileEntry {
  readonly status: string;
  readonly path: string;
}

export interface DiffSummary {
  readonly commitSha: string;
  readonly baselineSha: string;
  readonly changedFiles: readonly ChangedFileEntry[];
  readonly dirtyWorktree: boolean;
  readonly secretLeaksDetected: boolean;
  readonly conflictMarkersDetected: boolean;
  readonly whitespaceErrorsDetected: boolean;
  readonly outOfScopeFiles: readonly string[];
  readonly suspiciousFiles: readonly string[];
  readonly destructiveChanges?: readonly string[];
  readonly issues: readonly string[];
}

export interface VerificationCheckResult {
  readonly name: string;
  readonly command: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly passed: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AuditRecord {
  readonly auditId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly commitSha: string;
  readonly decision: AuditDecision;
  readonly diffSummary: DiffSummary;
  readonly checks: readonly VerificationCheckResult[];
  readonly sonarResult?: SonarAnalysisResult;
  readonly failureReasons: readonly string[];
  readonly explanation: string;
  readonly resumedFromCheckpoint: boolean;
  readonly auditedAt: string;
}

export interface AuditorRunSummary {
  readonly runId: string;
  readonly records: readonly AuditRecord[];
  readonly passed: number;
  readonly failed: number;
  readonly needsHumanReview: number;
  readonly resumed: number;
}
