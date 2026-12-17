export type FindingCategory =
  | "TODO_FIXME"
  | "HARDCODED_SECRET"
  | "DEPENDENCY_HYGIENE"
  | "MISSING_TESTS"
  | "CODE_QUALITY";

export type FindingSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR";

export interface ScoutFinding {
  readonly id: string;
  readonly fingerprint: string;
  readonly file: string;
  readonly line: number;
  readonly category: FindingCategory;
  readonly severity: FindingSeverity;
  readonly source: "TEST" | "STATIC_AUDIT";
  readonly title: string;
  readonly explanation: string;
  readonly evidence: string;
  readonly priorityScore: number;
}

export interface ScanOptions {
  readonly maxFiles?: number;
  readonly maxFileSizeBytes?: number;
  readonly secretsToRedact?: readonly string[];
}

export interface ScanResult {
  readonly repoPath: string;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly findings: readonly ScoutFinding[];
}

export interface ScoutReport {
  readonly runId: string;
  readonly repoPath: string;
  readonly scannedAt: string;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly persistedCount: number;
  readonly deduplicatedCount: number;
  readonly findings: readonly ScoutFinding[];
  readonly summary: string;
}
