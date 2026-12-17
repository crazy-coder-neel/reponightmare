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

const CRITICAL_CONFIG_FILES = new Set<string>([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "tsconfig.json",
  ".gitignore",
  "sonar-project.properties",
]);

function isTestFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.startsWith("test/") ||
    lower.startsWith("tests/") ||
    lower.includes("/test/") ||
    lower.includes("/tests/") ||
    lower.includes("/__tests__/") ||
    /\.(?:test|spec)\.[^/]+$/i.test(lower)
  );
}

function isCriticalConfigPath(filePath: string): boolean {
  return (
    CRITICAL_CONFIG_FILES.has(filePath) ||
    filePath.startsWith(".github/workflows/")
  );
}

const CONFLICT_MARKER_RE = /^(?:\+)(?:<{7}\s|={7}$|>{7}\s)/;

export function inspectWorktreeDiff(params: {
  worktreePath: string;
  branchName: string;
  defaultBranch: string;
  baselineSha: string;
  expectedCommitSha: string;
  allowedFiles?: readonly string[];
  allowDestructiveRefactor?: boolean;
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
  const destructiveChanges: string[] = [];
  const renamedOldToNew = new Map<string, string>();
  const renamedNewPaths = new Set<string>();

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

      if (status.startsWith("D") && isCriticalConfigPath(filePath)) {
        const msg = `Deleted critical configuration file: ${filePath}`;
        destructiveChanges.push(msg);
        issues.push(msg);
      } else if (status.startsWith("D") && isTestFilePath(filePath) && !params.allowDestructiveRefactor) {
        const msg = `Deleted test file: ${filePath}`;
        destructiveChanges.push(msg);
        issues.push(msg);
      } else if (status.startsWith("R") && parts.length >= 3) {
        const oldPath = (parts[1] ?? "").trim().replace(/\\/g, "/");
        if (oldPath && oldPath !== filePath) {
          renamedOldToNew.set(oldPath, filePath);
          renamedNewPaths.add(filePath);
          if (oldPath.startsWith("../") || path.isAbsolute(oldPath)) {
            outOfScopeFiles.push(oldPath);
            issues.push(`Path outside repository boundary: ${oldPath}`);
          }
          if (isCriticalConfigPath(oldPath)) {
            const msg = `Renamed critical configuration file: ${oldPath} -> ${filePath}`;
            destructiveChanges.push(msg);
            issues.push(msg);
          } else if (
            isTestFilePath(oldPath) &&
            !isTestFilePath(filePath) &&
            !params.allowDestructiveRefactor
          ) {
            const msg = `Renamed test file out of test structure: ${oldPath} -> ${filePath}`;
            destructiveChanges.push(msg);
            issues.push(msg);
          }
          if (allowedSet && !allowedSet.has(oldPath) && !allowedSet.has(".")) {
            outOfScopeFiles.push(oldPath);
            issues.push(`Out-of-scope file modified: ${oldPath}`);
          }
        }
      }

      if (allowedSet && !allowedSet.has(filePath) && !allowedSet.has(".")) {
        outOfScopeFiles.push(filePath);
        issues.push(`Out-of-scope file modified: ${filePath}`);
      }
    }
  }

  // Inspect per-file numstat for wholesale truncation / large unexplained deletions
  if (!params.allowDestructiveRefactor) {
    const numstatRaw = runGitCommand(realWorktree, [
      "diff",
      "--numstat",
      "--no-renames",
      `${params.baselineSha}..${actualSha}`,
    ]);
    if (numstatRaw.length > 0) {
      const numstatByPath = new Map<string, { added: number; deleted: number }>();
      for (const line of numstatRaw.split(/\r?\n/)) {
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const added = Number(parts[0]);
        const deleted = Number(parts[1]);
        const filePath = (parts[2] ?? "").trim().replace(/\\/g, "/");
        if (!filePath || !Number.isFinite(added) || !Number.isFinite(deleted)) continue;
        numstatByPath.set(filePath, { added, deleted });
      }

      for (const [filePath, stat] of numstatByPath.entries()) {
        if (renamedNewPaths.has(filePath)) continue;

        const renameTarget = renamedOldToNew.get(filePath);
        const added = renameTarget ? (numstatByPath.get(renameTarget)?.added ?? 0) : stat.added;
        const deleted = stat.deleted;
        const displayPath = renameTarget ? `${filePath} -> ${renameTarget}` : filePath;

        if ((isTestFilePath(filePath) || (renameTarget && isTestFilePath(renameTarget))) && deleted >= 30 && deleted > added * 3) {
          const msg = `Destructive test deletion in ${displayPath} (-${deleted}/+${added} lines)`;
          destructiveChanges.push(msg);
          issues.push(msg);
          continue;
        }

        if (deleted >= 50 && (added === 0 || deleted > added * 3)) {
          let baselineLines = 0;
          try {
            const prevContent = runGitCommand(realWorktree, ["show", `${params.baselineSha}:${filePath}`]);
            baselineLines = prevContent.length === 0 ? 0 : prevContent.split(/\r?\n/).length;
          } catch {
            baselineLines = 0;
          }
          if (added === 0 || (baselineLines >= 50 && (deleted - added) / baselineLines >= 0.7)) {
            const msg = `Wholesale truncation or large unexplained deletion in ${displayPath} (-${deleted}/+${added} lines)`;
            destructiveChanges.push(msg);
            issues.push(msg);
          }
        }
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
    destructiveChanges,
    issues: issues.map((i) => redactString(i, secrets)),
  };
}
