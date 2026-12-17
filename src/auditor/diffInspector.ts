import fs from "node:fs";
import path from "node:path";
import { assertSafeTaskBranch } from "../engineer/gitWorktree.js";
import { redactString } from "../security/redact.js";
import { runGitCommand } from "../security/subprocessEnv.js";
import type { ChangedFileEntry, DiffSummary } from "./types.js";

const SECRET_DIFF_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bsq[puab]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:api[_-]?key|apikey|secret[_-]?key|password|passwd|auth[_-]?token|access[_-]?token)\b[ \t]{0,10}[:=][ \t]{0,10}["'][A-Za-z0-9_+/=.-]{12,256}["']/i,
];

const SUSPICIOUS_PATH_PATTERNS: readonly RegExp[] = [
  /^\.github\/workflows\//,
  /^\.git\//,
  /(^|\/)\.env(?:\.|$)/,
  /\.(?:pem|key|p12|pfx)$/i,
];

const CONFLICT_MARKER_RE = /^(?:\+)(?:<{7}\s|={7}$|>{7}\s)/;

export function inspectWorktreeDiff(params: {
  worktreePath: string;
  branchName: string;
  defaultBranch: string;
  baselineSha: string;
  expectedCommitSha: string;
  allowedFiles?: readonly string[];
  secretsToRedact?: readonly string[];
}): DiffSummary {
  const secrets = params.secretsToRedact ?? [];
  const issues: string[] = [];

  if (!params.worktreePath || !fs.existsSync(params.worktreePath)) {
    throw new Error(`Worktree path does not exist: ${params.worktreePath}`);
  }
  const realWorktree = fs.realpathSync(params.worktreePath);
  if (!fs.existsSync(path.join(realWorktree, ".git"))) {
    throw new Error(`Worktree is not a valid Git checkout: ${realWorktree}`);
  }

  assertSafeTaskBranch(params.branchName, params.defaultBranch);

  const headBranch = runGitCommand(realWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (headBranch !== params.branchName) {
    throw new Error(
      `Worktree branch mismatch: expected '${params.branchName}', found '${headBranch}'`
    );
  }

  let actualSha: string;
  try {
    actualSha = runGitCommand(realWorktree, ["rev-parse", "--verify", `${params.expectedCommitSha}^{commit}`]);
  } catch {
    throw new Error(`Invalid or missing commit SHA: ${params.expectedCommitSha}`);
  }

  const headSha = runGitCommand(realWorktree, ["rev-parse", "HEAD"]);
  if (headSha !== actualSha) {
    throw new Error(`Worktree HEAD (${headSha}) does not match expected commit (${actualSha})`);
  }

  const dirty = runGitCommand(realWorktree, ["status", "--porcelain", "--untracked-files=all"]);
  const dirtyWorktree = dirty.length > 0;
  if (dirtyWorktree) {
    issues.push("Worktree has uncommitted or untracked modifications");
  }

  // Diff name-status between baseline and commit
  const nameStatusRaw = runGitCommand(realWorktree, [
    "diff",
    "--name-status",
    `${params.baselineSha}..${actualSha}`,
  ]);

  const changedFiles: ChangedFileEntry[] = [];
  const outOfScopeFiles: string[] = [];
  const suspiciousFiles: string[] = [];

  const allowedSet =
    params.allowedFiles && params.allowedFiles.length > 0
      ? new Set(params.allowedFiles.map((f) => f.replace(/\\/g, "/")))
      : null;

  if (nameStatusRaw.length > 0) {
    for (const line of nameStatusRaw.split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length < 2) continue;
      const status = parts[0]?.trim() ?? "M";
      const filePath = (parts[parts.length - 1] ?? "").trim().replace(/\\/g, "/");
      if (!filePath) continue;

      changedFiles.push({ status, path: filePath });

      // Boundary check: reject .. traversal or symlinks escaping worktree
      if (filePath.startsWith("../") || path.isAbsolute(filePath)) {
        outOfScopeFiles.push(filePath);
        issues.push(`Path outside repository boundary: ${filePath}`);
        continue;
      }

      const fullTarget = path.resolve(realWorktree, filePath);
      if (fs.existsSync(fullTarget)) {
        try {
          const realTarget = fs.realpathSync(fullTarget);
          if (realTarget !== realWorktree && !realTarget.startsWith(realWorktree + path.sep)) {
            outOfScopeFiles.push(filePath);
            issues.push(`Symlink escapes worktree boundary: ${filePath}`);
          }
        } catch {
          // Ignore broken symlink check here
        }
      }

      if (SUSPICIOUS_PATH_PATTERNS.some((re) => re.test(filePath))) {
        suspiciousFiles.push(filePath);
        issues.push(`Suspicious file modification: ${filePath}`);
      }

      if (allowedSet && !allowedSet.has(filePath) && !allowedSet.has(".")) {
        outOfScopeFiles.push(filePath);
        issues.push(`Out-of-scope file modified: ${filePath}`);
      }
    }
  }

  // Inspect added lines in patch for secrets and conflict markers
  const patch = runGitCommand(realWorktree, ["diff", "--unified=0", `${params.baselineSha}..${actualSha}`]);
  let secretLeaksDetected = false;
  let conflictMarkersDetected = false;

  for (const line of patch.split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);

    if (CONFLICT_MARKER_RE.test(line)) {
      conflictMarkersDetected = true;
    }

    for (const secret of secrets) {
      if (secret.length >= 4 && added.includes(secret)) {
        secretLeaksDetected = true;
      }
    }
    if (SECRET_DIFF_PATTERNS.some((re) => re.test(added))) {
      secretLeaksDetected = true;
    }
  }

  if (secretLeaksDetected) {
    issues.push("Potential secret exposure detected in diff");
  }
  if (conflictMarkersDetected) {
    issues.push("Merge conflict markers detected in diff");
  }

  // Git whitespace & conflict marker check
  let whitespaceErrorsDetected = false;
  try {
    runGitCommand(realWorktree, ["diff", "--check", `${params.baselineSha}..${actualSha}`]);
  } catch {
    whitespaceErrorsDetected = true;
    issues.push("Git diff --check reported whitespace or conflict errors");
  }

  return {
    commitSha: actualSha,
    baselineSha: params.baselineSha,
    changedFiles,
    dirtyWorktree,
    secretLeaksDetected,
    conflictMarkersDetected,
    whitespaceErrorsDetected,
    outOfScopeFiles,
    suspiciousFiles,
    issues: issues.map((i) => redactString(i, secrets)),
  };
}
