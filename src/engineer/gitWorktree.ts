import fs from "node:fs";
import path from "node:path";
import { validateGitRepository } from "../scout/scanner.js";
import { runGitCommand } from "../security/subprocessEnv.js";

export interface WorktreeSetupResult {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly reusedExisting: boolean;
}

export function assertSafeTaskBranch(branchName: string, defaultBranch: string): void {
  const trimmed = branchName.trim();
  if (trimmed.length === 0) {
    throw new Error("Branch name must not be empty");
  }
  if (trimmed === defaultBranch || trimmed === "main" || trimmed === "master") {
    throw new Error(`Refusing to operate on protected branch: ${trimmed}`);
  }
  if (!trimmed.startsWith("reponightmare/")) {
    throw new Error(`Task branch must start with 'reponightmare/': ${trimmed}`);
  }
}

function branchExists(repoPath: string, branchName: string): boolean {
  try {
    runGitCommand(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
    return true;
  } catch {
    return false;
  }
}

export function ensureTaskWorktree(params: {
  repoPath: string;
  worktreeBaseDir: string;
  runId: string;
  taskId: string;
  branchName: string;
  defaultBranch: string;
  baselineSha: string;
}): WorktreeSetupResult {
  const realRepo = validateGitRepository(params.repoPath);
  assertSafeTaskBranch(params.branchName, params.defaultBranch);

  const safeBase = path.resolve(params.worktreeBaseDir);
  const worktreePath = path.resolve(safeBase, params.runId, params.taskId);
  if (!worktreePath.startsWith(safeBase + path.sep)) {
    throw new Error(`Invalid worktree path escapes base dir: ${worktreePath}`);
  }

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  // Recovery: if worktree directory already exists, verify whether it is a valid worktree or partial leftover
  if (fs.existsSync(worktreePath)) {
    const gitMarker = path.join(worktreePath, ".git");
    if (fs.existsSync(gitMarker)) {
      let headBranch: string | null = null;
      try {
        headBranch = runGitCommand(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      } catch {
        headBranch = null;
      }

      if (headBranch === params.branchName) {
        return {
          worktreePath,
          branchName: params.branchName,
          reusedExisting: true,
        };
      }

      if (headBranch !== null) {
        throw new Error(
          `Existing worktree at ${worktreePath} is on unexpected branch '${headBranch}' (expected '${params.branchName}')`
        );
      }
    }

    // Partial/corrupted worktree inside our dedicated worktreeBaseDir: prune metadata & remove only this task dir
    try {
      runGitCommand(realRepo, ["worktree", "prune"]);
    } catch {
      // Ignore prune errors before cleanup
    }
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }

  try {
    runGitCommand(realRepo, ["worktree", "prune"]);
  } catch {
    // Best-effort prune of stale worktree metadata
  }

  if (branchExists(realRepo, params.branchName)) {
    runGitCommand(realRepo, ["worktree", "add", worktreePath, params.branchName]);
  } else {
    const baseRef = params.baselineSha.trim() || "HEAD";
    runGitCommand(realRepo, ["worktree", "add", "-b", params.branchName, worktreePath, baseRef]);
  }

  return {
    worktreePath,
    branchName: params.branchName,
    reusedExisting: false,
  };
}

export function commitWorktreeChanges(params: {
  worktreePath: string;
  branchName: string;
  defaultBranch: string;
  commitMessage: string;
}): string {
  assertSafeTaskBranch(params.branchName, params.defaultBranch);
  const headBranch = runGitCommand(params.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (headBranch !== params.branchName) {
    throw new Error(`Refusing commit on mismatched branch '${headBranch}'`);
  }

  const status = runGitCommand(params.worktreePath, ["status", "--porcelain"]);
  if (status.length > 0) {
    runGitCommand(params.worktreePath, ["add", "-A"]);
    runGitCommand(params.worktreePath, ["commit", "-m", params.commitMessage]);
  }

  return runGitCommand(params.worktreePath, ["rev-parse", "HEAD"]);
}
