import crypto from "node:crypto";
import type { FindingCategory, FindingSeverity } from "../scout/types.js";
import type {
  ApprovalStatus,
  RiskLevel,
  ScoreBreakdown,
  StoredFindingRow,
} from "./types.js";

/**
 * Deterministic Priority Scoring Rules (normalized 0–100):
 *   total = round(0.35 * severity + 0.25 * impact + 0.20 * confidence + 0.20 * fixability)
 *
 * - Severity (35%): BLOCKER=100, CRITICAL=85, MAJOR=60, MINOR=30
 * - Impact (25%): HARDCODED_SECRET=95, MISSING_TESTS=80, DEPENDENCY_HYGIENE=75,
 *                 CODE_QUALITY=55, TODO_FIXME=35 (+5 per extra grouped finding, max 100)
 * - Confidence (20%): MISSING_TESTS=95, HARDCODED_SECRET=90, DEPENDENCY_HYGIENE=90,
 *                     CODE_QUALITY=80, TODO_FIXME=75
 * - Fixability (20%): TODO_FIXME=85, CODE_QUALITY=80, MISSING_TESTS=75,
 *                     DEPENDENCY_HYGIENE=60, HARDCODED_SECRET=40
 */

const SEVERITY_SCORES: Record<FindingSeverity, number> = {
  BLOCKER: 100,
  CRITICAL: 85,
  MAJOR: 60,
  MINOR: 30,
};

const CATEGORY_IMPACT: Record<FindingCategory, number> = {
  HARDCODED_SECRET: 95,
  MISSING_TESTS: 80,
  DEPENDENCY_HYGIENE: 75,
  CODE_QUALITY: 55,
  TODO_FIXME: 35,
};

const CATEGORY_CONFIDENCE: Record<FindingCategory, number> = {
  MISSING_TESTS: 95,
  HARDCODED_SECRET: 90,
  DEPENDENCY_HYGIENE: 90,
  CODE_QUALITY: 80,
  TODO_FIXME: 75,
};

const CATEGORY_FIXABILITY: Record<FindingCategory, number> = {
  TODO_FIXME: 85,
  CODE_QUALITY: 80,
  MISSING_TESTS: 75,
  DEPENDENCY_HYGIENE: 60,
  HARDCODED_SECRET: 40,
};

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  BLOCKER: 4,
  CRITICAL: 3,
  MAJOR: 2,
  MINOR: 1,
};

export interface FindingGroup {
  readonly planKey: string;
  readonly primaryTaskId: string;
  readonly category: FindingCategory;
  readonly file: string;
  readonly maxSeverity: FindingSeverity;
  readonly findings: readonly StoredFindingRow[];
}

export function calculatePriorityScore(
  severity: FindingSeverity,
  category: FindingCategory,
  groupSize: number = 1
): ScoreBreakdown {
  const sev = SEVERITY_SCORES[severity];
  const baseImpact = CATEGORY_IMPACT[category];
  const imp = Math.min(100, baseImpact + Math.max(0, groupSize - 1) * 5);
  const conf = CATEGORY_CONFIDENCE[category];
  const fix = CATEGORY_FIXABILITY[category];
  const total = Math.max(
    0,
    Math.min(100, Math.round(sev * 0.35 + imp * 0.25 + conf * 0.2 + fix * 0.2))
  );

  return {
    severity: sev,
    impact: imp,
    confidence: conf,
    fixability: fix,
    total,
  };
}

export function classifyRisk(
  category: FindingCategory,
  severity: FindingSeverity,
  groupSize: number = 1
): RiskLevel {
  if (
    category === "HARDCODED_SECRET" ||
    severity === "BLOCKER" ||
    severity === "CRITICAL" ||
    groupSize > 5
  ) {
    return "HIGH";
  }

  if (
    category === "DEPENDENCY_HYGIENE" ||
    category === "MISSING_TESTS" ||
    severity === "MAJOR"
  ) {
    return "MEDIUM";
  }

  return "LOW";
}

export function determineApprovalStatus(riskLevel: RiskLevel): ApprovalStatus {
  switch (riskLevel) {
    case "LOW":
      return "AUTO_APPROVED";
    case "MEDIUM":
      return "NEEDS_VERIFICATION";
    case "HIGH":
      return "HUMAN_APPROVAL_REQUIRED";
  }
}

export function requiredVerificationFor(riskLevel: RiskLevel, category: FindingCategory): string[] {
  const checks = ["typecheck", "unit_tests"];
  if (riskLevel === "MEDIUM" || riskLevel === "HIGH") {
    checks.push("sonar_quality_gate");
  }
  if (category === "DEPENDENCY_HYGIENE") {
    checks.push("lockfile_integrity_check");
  }
  if (riskLevel === "HIGH") {
    checks.push("human_security_review");
  }
  return checks;
}

export function groupFindings(rows: readonly StoredFindingRow[]): FindingGroup[] {
  const seenFingerprints = new Set<string>();
  const buckets = new Map<string, StoredFindingRow[]>();

  for (const row of rows) {
    if (seenFingerprints.has(row.fingerprint)) continue;
    seenFingerprints.add(row.fingerprint);

    const groupKey = `${row.category}::${row.file}`;
    const list = buckets.get(groupKey) ?? [];
    list.push(row);
    buckets.set(groupKey, list);
  }

  const groups: FindingGroup[] = [];
  for (const [groupKey, list] of buckets.entries()) {
    const sorted = [...list].sort((a, b) => {
      const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (sevDiff !== 0) return sevDiff;
      if (a.line !== b.line) return a.line - b.line;
      return a.issueId.localeCompare(b.issueId);
    });

    const primary = sorted[0];
    if (!primary) continue;

    const planKey = crypto
      .createHash("sha256")
      .update(`${groupKey}:${sorted.map((f) => f.fingerprint).join(",")}`)
      .digest("hex")
      .slice(0, 24);

    groups.push({
      planKey,
      primaryTaskId: primary.taskId,
      category: primary.category,
      file: primary.file,
      maxSeverity: primary.severity,
      findings: sorted,
    });
  }

  return groups;
}
