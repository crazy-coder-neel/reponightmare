import type { DatabaseSync } from "node:sqlite";
import type { ModelProvider } from "@future-agi/omega-core";
import { runScoutOnce } from "../agents/scout.js";
import { recordIssueAndTask } from "../db/checkpoints.js";
import type { StructuredLogger } from "../logging/logger.js";
import { redactString } from "../security/redact.js";
import { scanRepository } from "./scanner.js";
import type { ScanOptions, ScoutFinding, ScoutReport } from "./types.js";

export interface RunScoutScanParams extends ScanOptions {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly repoPath: string;
  readonly provider?: ModelProvider;
  readonly logger?: StructuredLogger;
  readonly timeoutMs?: number;
}

function buildDeterministicSummary(
  filesScanned: number,
  findings: readonly ScoutFinding[],
  persistedCount: number,
  deduplicatedCount: number
): string {
  if (findings.length === 0) {
    return `Scanned ${filesScanned} files with 0 findings.`;
  }
  const byCat = new Map<string, number>();
  for (const f of findings) {
    byCat.set(f.category, (byCat.get(f.category) ?? 0) + 1);
  }
  const breakdown = Array.from(byCat.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  return `Scanned ${filesScanned} files: ${findings.length} findings (${breakdown}); persisted=${persistedCount}, deduplicated=${deduplicatedCount}.`;
}

export async function runScoutScan(params: RunScoutScanParams): Promise<ScoutReport> {
  const secrets = params.secretsToRedact ?? [];
  const scannedAt = new Date().toISOString();

  params.logger?.log("SCOUT", "INFO", `Starting read-only scan of ${params.repoPath}`);

  const scan = scanRepository(params.repoPath, {
    maxFiles: params.maxFiles,
    maxFileSizeBytes: params.maxFileSizeBytes,
    secretsToRedact: secrets,
  });

  let persistedCount = 0;
  let deduplicatedCount = 0;

  for (const finding of scan.findings) {
    const shortHash = finding.fingerprint.slice(0, 12);
    const issueId = `iss_${params.runId}_${shortHash}`;
    const taskId = `tsk_${params.runId}_${shortHash}`;
    const branchName = `reponightmare/${params.runId}/${taskId}`;

    const res = recordIssueAndTask(params.db, {
      issueId,
      taskId,
      runId: params.runId,
      fingerprint: finding.fingerprint,
      source: finding.source,
      severity: finding.severity,
      title: finding.title,
      details: {
        file: finding.file,
        line: finding.line,
        category: finding.category,
        explanation: finding.explanation,
        evidence: finding.evidence,
      },
      priorityScore: finding.priorityScore,
      branchName,
      secretsToRedact: secrets,
    });

    if (res.inserted) {
      persistedCount++;
    } else {
      deduplicatedCount++;
    }
  }

  let summary = buildDeterministicSummary(
    scan.filesScanned,
    scan.findings,
    persistedCount,
    deduplicatedCount
  );

  if (params.provider) {
    const topFindings = [...scan.findings]
      .sort((a, b) => b.priorityScore - a.priorityScore)
      .slice(0, 10)
      .map((f) => `- [${f.severity}] ${f.category} at ${f.file}:${f.line} — ${f.title}`)
      .join("\n");

    const prompt = [
      `Summarize this read-only repository scan in 2 concise sentences.`,
      `Files scanned: ${scan.filesScanned}, Total findings: ${scan.findings.length}, Persisted: ${persistedCount}, Deduplicated: ${deduplicatedCount}.`,
      topFindings ? `Top findings:\n${topFindings}` : "No issues were detected.",
    ].join("\n");

    try {
      const out = await runScoutOnce({
        input: prompt,
        provider: params.provider,
        timeoutMs: params.timeoutMs,
      });
      const rawText =
        typeof out.content === "string" ? out.content.trim() : JSON.stringify(out.content);
      if (rawText.length > 0) {
        summary = redactString(rawText, secrets);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      params.logger?.log("SCOUT", "WARN", `LLM summary failed, using deterministic summary: ${errMsg}`);
    }
  }

  params.logger?.log("SCOUT", "INFO", summary, {
    meta: {
      filesScanned: scan.filesScanned,
      filesSkipped: scan.filesSkipped,
      persistedCount,
      deduplicatedCount,
    },
  });

  return {
    runId: params.runId,
    repoPath: scan.repoPath,
    scannedAt,
    filesScanned: scan.filesScanned,
    filesSkipped: scan.filesSkipped,
    persistedCount,
    deduplicatedCount,
    findings: scan.findings,
    summary,
  };
}
