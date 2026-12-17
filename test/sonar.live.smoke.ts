import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactString } from "../src/security/redact.js";
import { resolveTrustedExecutable, runGitCommand } from "../src/security/subprocessEnv.js";
import {
  buildSonarScannerArgs,
  createDefaultSonarScannerExecutor,
  fetchQualityGateStatus,
  formatScannerFailureDiagnostic,
  loadSonarConfig,
  parseReportTaskFile,
  pollCeTaskUntilComplete,
  resolveSonarSmokeTarget,
} from "../src/sonar/client.js";

function findSonarScanner(): string | null {
  for (const bin of ["sonar-scanner", "sonar-scanner-npm"]) {
    try {
      return resolveTrustedExecutable(bin, { allowUserLocalBin: true });
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function main(): Promise<void> {
  const config = loadSonarConfig();
  const scannerBin = findSonarScanner();
  if (!scannerBin) {
    console.log("SKIP: sonar-scanner CLI is not installed in PATH.");
    return;
  }

  const repoPath = process.cwd();
  const headSha = runGitCommand(repoPath, ["rev-parse", "HEAD"]);
  const branchName = runGitCommand(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const target = resolveSonarSmokeTarget({ branchName });

  if (target.mode === "pr_required") {
    console.log(`SKIP: ${target.reason}`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-sonar-live-"));
  try {
    const exec = createDefaultSonarScannerExecutor(scannerBin);
    const args = buildSonarScannerArgs({
      config,
      branchName: target.mode === "pull_request" ? target.pullRequest.branch : target.branchName,
      commitSha: headSha,
      worktreePath: repoPath,
      workingDir: workDir,
      pullRequest: target.mode === "pull_request" ? target.pullRequest : undefined,
    });

    const scanRes = await exec({
      worktreePath: repoPath,
      args,
      env: { SONAR_TOKEN: config.token },
      timeoutSeconds: 180,
      secretsToRedact: [config.token],
    });

    if (scanRes.exitCode !== 0 || !scanRes.reportTaskPath) {
      throw new Error(formatScannerFailureDiagnostic(scanRes, [config.token]));
    }

    const report = parseReportTaskFile(fs.readFileSync(scanRes.reportTaskPath, "utf8"));
    const ce = await pollCeTaskUntilComplete({
      config,
      ceTaskId: report.ceTaskId,
      secretsToRedact: [config.token],
    });
    const gate = await fetchQualityGateStatus({
      config,
      analysisId: ce.analysisId,
      secretsToRedact: [config.token],
    });

    const modeLabel =
      target.mode === "pull_request"
        ? `pr#${target.pullRequest.key}`
        : `branch:${target.branchName}`;
    console.log(
      `PASS: SonarQube Cloud project=${config.projectKey} mode=${modeLabel} analysisId=${ce.analysisId} gate=${gate.gateStatus}`
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  const raw = err instanceof Error ? err.message : String(err);
  const token = process.env.SONAR_TOKEN?.trim();
  const safe = redactString(raw, token ? [token] : []);
  console.error(`FAIL: ${safe}`);
  process.exit(1);
});
