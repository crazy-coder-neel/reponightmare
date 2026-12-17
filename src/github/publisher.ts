import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { saveCheckpoint } from "../db/checkpoints.js";
import { withTransaction } from "../db/connection.js";
import { ensureFreePlanMigrations } from "../db/migrations.js";
import { assertSafeTaskBranch } from "../engineer/gitWorktree.js";
import type { StructuredLogger } from "../logging/logger.js";
import type { ApprovalStatus, RiskLevel } from "../planner/types.js";
import { redactString } from "../security/redact.js";
import { runGitCommand } from "../security/subprocessEnv.js";
import {
  createPullRequest,
  fetchGitHubRepoDefaultBranch,
  findExistingPullRequest,
  getPullRequest,
  loadGitHubConfig,
  markPullRequestReadyForReview,
} from "./client.js";
import type { GitHubConfig, PublishSummary, PublishTaskOutcome } from "./types.js";

export type GitPushExecutor = (params: {
  worktreePath: string;
  remote: string;
  branchName: string;
  expectedCommitSha: string;
}) => void;

export interface PublishTasksParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly githubConfig?: GitHubConfig;
  readonly remote?: string;
  readonly approvedHighRiskTaskIds?: ReadonlySet<string>;
  readonly fetchFn?: typeof fetch;
  readonly pushExecutor?: GitPushExecutor;
  readonly logger?: StructuredLogger;
  readonly secretsToRedact?: readonly string[];
}

interface CandidateTaskRow {
  readonly taskId: string;
  readonly branchName: string;
  readonly defaultBranch: string;
  readonly status: string;
  readonly lastCommitSha: string | null;
  readonly riskLevel: RiskLevel;
  readonly approvalStatus: ApprovalStatus;
  readonly rationale: string;
}

export function defaultGitPushExecutor(params: {
  worktreePath: string;
  remote: string;
  branchName: string;
  expectedCommitSha: string;
}): void {
  const lsRemoteOut = runGitCommand(params.worktreePath, [
    "ls-remote",
    "--heads",
    params.remote,
    `refs/heads/${params.branchName}`,
  ]);

  if (lsRemoteOut.length > 0) {
    const remoteSha = lsRemoteOut.split(/\s+/)[0]?.trim() ?? "";
    if (remoteSha === params.expectedCommitSha) {
      return; // Idempotent: remote branch already points to exact commit
    }
    throw new Error(
      `Refusing to overwrite existing remote branch '${params.branchName}' (${remoteSha} !== ${params.expectedCommitSha})`
    );
  }

  // Never force push: explicit refspec without '+'
  runGitCommand(params.worktreePath, [
    "push",
    params.remote,
    `refs/heads/${params.branchName}:refs/heads/${params.branchName}`,
  ]);
}

function resolveWorktreePath(db: DatabaseSync, taskId: string): string {
  const rows = db
    .prepare(
      `SELECT state_json FROM checkpoints
       WHERE task_id = ? AND step_name IN ('SONAR_PASSED', 'TESTS_PASSED', 'TIRION_DONE', 'BRANCH_CREATED')
       ORDER BY id DESC`
    )
    .all(taskId) as Array<{ state_json: string }>;

  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.state_json) as { worktreePath?: string };
      if (typeof parsed.worktreePath === "string" && parsed.worktreePath.length > 0) {
        return parsed.worktreePath;
      }
    } catch {
      // Ignore malformed state_json
    }
  }
  return "";
}

export async function publishDraftPullRequests(
  params: PublishTasksParams
): Promise<PublishSummary> {
  ensureFreePlanMigrations(params.db);
  const config = params.githubConfig ?? loadGitHubConfig();
  const secrets = [...(params.secretsToRedact ?? []), config.token];
  const remote = params.remote ?? "origin";
  const approvedHigh = params.approvedHighRiskTaskIds ?? new Set<string>();
  const pushExec = params.pushExecutor ?? defaultGitPushExecutor;

  const repoDefaultBranch = await fetchGitHubRepoDefaultBranch({
    config,
    fetchFn: params.fetchFn,
    secretsToRedact: secrets,
  });

  if (config.baseBranch !== repoDefaultBranch) {
    throw new Error(
      `Configured baseBranch '${config.baseBranch}' does not match GitHub default branch '${repoDefaultBranch}'`
    );
  }

  const candidates = params.db
    .prepare(
      `SELECT
         t.id AS task_id,
         t.branch_name,
         r.default_branch,
         t.status,
         t.last_commit_sha,
         tp.risk_level,
         tp.approval_status,
         tp.rationale
       FROM tasks t
       INNER JOIN runs r ON r.id = t.run_id
       INNER JOIN task_plans tp ON tp.task_id = t.id AND tp.run_id = t.run_id
       WHERE t.run_id = ? AND t.status IN ('VERIFYING', 'PR_OPENED')
       ORDER BY tp.execution_order ASC`
    )
    .all(params.runId) as Array<{
    task_id: string;
    branch_name: string;
    default_branch: string;
    status: string;
    last_commit_sha: string | null;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    rationale: string;
  }>;

  const outcomes: PublishTaskOutcome[] = [];
  let published = 0;
  let resumed = 0;
  let blocked = 0;
  let failed = 0;

  for (const row of candidates) {
    const task: CandidateTaskRow = {
      taskId: row.task_id,
      branchName: row.branch_name,
      defaultBranch: row.default_branch,
      status: row.status,
      lastCommitSha: row.last_commit_sha,
      riskLevel: row.risk_level,
      approvalStatus: row.approval_status,
      rationale: row.rationale,
    };

    try {
      const existingDbPr = params.db
        .prepare(
          `SELECT pr_number, pr_url, head_sha FROM pull_requests WHERE task_id = ? OR branch_name = ?`
        )
        .get(task.taskId, task.branchName) as
        | { pr_number: number; pr_url: string; head_sha: string }
        | undefined;

      if (existingDbPr) {
        resumed++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "RESUMED",
          prNumber: existingDbPr.pr_number,
          prUrl: existingDbPr.pr_url,
          headSha: existingDbPr.head_sha,
        });
        continue;
      }

      assertSafeTaskBranch(task.branchName, repoDefaultBranch);
      if (task.branchName !== `reponightmare/${params.runId}/${task.taskId}`) {
        throw new Error(`Invalid task branch format: ${task.branchName}`);
      }

      const isHighRisk =
        task.riskLevel === "HIGH" || task.approvalStatus === "HUMAN_APPROVAL_REQUIRED";
      if (isHighRisk && !approvedHigh.has(task.taskId)) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: "HIGH-risk task requires human approval",
        });
        continue;
      }

      const commitSha = task.lastCommitSha ?? "";
      if (commitSha.length === 0) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: "Missing Engineer commit SHA",
        });
        continue;
      }

      const auditRow = params.db
        .prepare(
          `SELECT decision FROM audit_reports
           WHERE run_id = ? AND task_id = ? AND commit_sha = ?`
        )
        .get(params.runId, task.taskId, commitSha) as { decision: string } | undefined;

      if (!auditRow || auditRow.decision !== "PASSED") {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: `Local Auditor gate not PASSED (${auditRow?.decision ?? "MISSING"})`,
        });
        continue;
      }

      const worktreePath = resolveWorktreePath(params.db, task.taskId);
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        throw new Error(`Missing worktree path for task ${task.taskId}`);
      }
      const actualHeadSha = runGitCommand(worktreePath, ["rev-parse", "HEAD"]);
      if (actualHeadSha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: `Commit SHA mismatch: worktree HEAD (${actualHeadSha}) !== audited (${commitSha})`,
        });
        continue;
      }

      pushExec({
        worktreePath,
        remote,
        branchName: task.branchName,
        expectedCommitSha: commitSha,
      });

      let pr = await findExistingPullRequest({
        config,
        branchName: task.branchName,
        fetchFn: params.fetchFn,
        secretsToRedact: secrets,
      });

      if (pr && pr.headSha && pr.headSha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          prNumber: pr.prNumber,
          reason: `Existing PR #${pr.prNumber} head SHA (${pr.headSha}) !== audited commit (${commitSha})`,
        });
        continue;
      }

      if (!pr) {
        const title = redactString(
          `[RepoNightmare] Fix ${task.taskId} (run ${params.runId})`,
          secrets
        );
        const body = redactString(
          [
            `Automated maintenance fix generated by Tirion and verified locally by RepoNightmare.`,
            ``,
            `- **Run ID:** \`${params.runId}\``,
            `- **Task ID:** \`${task.taskId}\``,
            `- **Commit SHA:** \`${commitSha}\``,
            `- **Rationale:** ${task.rationale}`,
            ``,
            `> Draft PR pending SonarQube Cloud PR Quality Gate verification. Automatic merging is disabled.`,
          ].join("\n"),
          secrets
        );

        pr = await createPullRequest({
          config,
          title,
          body,
          headBranch: task.branchName,
          baseBranch: repoDefaultBranch,
          draft: true,
          fetchFn: params.fetchFn,
          secretsToRedact: secrets,
        });
      }

      const prId = `pr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      withTransaction(params.db, () => {
        params.db
          .prepare(
            `INSERT INTO pull_requests (id, task_id, pr_number, pr_url, branch_name, head_sha, is_draft, node_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(branch_name) DO UPDATE SET
               node_id = COALESCE(excluded.node_id, pull_requests.node_id)`
          )
          .run(
            prId,
            task.taskId,
            pr.prNumber,
            pr.prUrl,
            task.branchName,
            commitSha,
            pr.isDraft ? 1 : 0,
            pr.nodeId ?? null,
            new Date().toISOString()
          );
      });

      saveCheckpoint(params.db, {
        runId: params.runId,
        taskId: task.taskId,
        stepName: "DRAFT_PR_CREATED",
        nextStatus: "VERIFYING",
        lastCommitSha: commitSha,
        state: {
          worktreePath,
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          nodeId: pr.nodeId,
          isDraft: pr.isDraft,
          branchName: task.branchName,
          baseBranch: repoDefaultBranch,
          headSha: commitSha,
        },
        secretsToRedact: secrets,
      });

      if (pr.alreadyExisted) {
        resumed++;
      } else {
        published++;
      }

      outcomes.push({
        taskId: task.taskId,
        branchName: task.branchName,
        status: pr.alreadyExisted ? "RESUMED" : "DRAFT_PR_CREATED",
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        headSha: commitSha,
      });
    } catch (err) {
      const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
      failed++;
      params.logger?.log("AUDITOR", "ERROR", `Draft PR publishing failed for ${task.taskId}: ${msg}`, {
        taskId: task.taskId,
      });
      outcomes.push({
        taskId: task.taskId,
        branchName: task.branchName,
        status: "FAILED",
        reason: msg,
      });
    }
  }

  return { runId: params.runId, published, resumed, blocked, failed, outcomes };
}

export async function promoteApprovedPullRequests(
  params: PublishTasksParams
): Promise<PublishSummary> {
  ensureFreePlanMigrations(params.db);
  const config = params.githubConfig ?? loadGitHubConfig();
  const secrets = [...(params.secretsToRedact ?? []), config.token];
  const approvedHigh = params.approvedHighRiskTaskIds ?? new Set<string>();

  const rows = params.db
    .prepare(
      `SELECT
         t.id AS task_id,
         t.branch_name,
         t.status,
         t.last_commit_sha,
         tp.risk_level,
         tp.approval_status,
         pr.pr_number,
         pr.pr_url,
         pr.head_sha,
         pr.is_draft,
         pr.node_id
       FROM tasks t
       INNER JOIN task_plans tp ON tp.task_id = t.id AND tp.run_id = t.run_id
       INNER JOIN pull_requests pr ON pr.task_id = t.id
       WHERE t.run_id = ? AND t.status IN ('VERIFYING', 'PR_OPENED')
       ORDER BY tp.execution_order ASC`
    )
    .all(params.runId) as Array<{
    task_id: string;
    branch_name: string;
    status: string;
    last_commit_sha: string | null;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    pr_number: number;
    pr_url: string;
    head_sha: string;
    is_draft: number;
    node_id: string | null;
  }>;

  const outcomes: PublishTaskOutcome[] = [];
  let published = 0;
  let resumed = 0;
  let blocked = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      if (row.status === "PR_OPENED" && row.is_draft === 0) {
        resumed++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "RESUMED",
          prNumber: row.pr_number,
          prUrl: row.pr_url,
          headSha: row.head_sha,
        });
        continue;
      }

      const isHighRisk =
        row.risk_level === "HIGH" || row.approval_status === "HUMAN_APPROVAL_REQUIRED";
      if (isHighRisk && !approvedHigh.has(row.task_id)) {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: "HIGH-risk task requires human approval",
        });
        continue;
      }

      const commitSha = row.last_commit_sha ?? "";
      if (!commitSha || row.head_sha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `PR head_sha (${row.head_sha}) does not match task commitSha (${commitSha})`,
        });
        continue;
      }

      const auditRow = params.db
        .prepare(
          `SELECT decision FROM audit_reports WHERE run_id = ? AND task_id = ? AND commit_sha = ?`
        )
        .get(params.runId, row.task_id, commitSha) as { decision: string } | undefined;

      if (!auditRow || auditRow.decision !== "PASSED") {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `Local Auditor gate not PASSED (${auditRow?.decision ?? "MISSING"})`,
        });
        continue;
      }

      const sonarRow = params.db
        .prepare(
          `SELECT pr_number, gate_status, analysis_id FROM sonar_analyses
           WHERE run_id = ? AND task_id = ? AND commit_sha = ?
           ORDER BY checked_at DESC LIMIT 1`
        )
        .get(params.runId, row.task_id, commitSha) as
        | { pr_number: number | null; gate_status: string; analysis_id: string }
        | undefined;

      if (!sonarRow || sonarRow.gate_status !== "OK") {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `SonarQube Quality Gate not OK (${sonarRow?.gate_status ?? "MISSING"})`,
        });
        continue;
      }

      if (sonarRow.pr_number !== row.pr_number) {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `SonarQube PR number (${sonarRow.pr_number ?? "null"}) does not match PR #${row.pr_number}`,
        });
        continue;
      }

      // Query live GitHub PR state to verify head.sha and reconcile draft status before mutation
      const livePr = await getPullRequest({
        config,
        prNumber: row.pr_number,
        fetchFn: params.fetchFn,
        secretsToRedact: secrets,
      });

      if (livePr.state !== "open") {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `PR #${row.pr_number} is not open (state=${livePr.state})`,
        });
        continue;
      }

      if (livePr.headSha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: row.task_id,
          branchName: row.branch_name,
          status: "BLOCKED",
          prNumber: row.pr_number,
          reason: `Live GitHub PR head SHA (${livePr.headSha}) !== audited commit (${commitSha})`,
        });
        continue;
      }

      const nodeId = livePr.nodeId ?? row.node_id ?? "";
      let wasAlreadyReady = !livePr.isDraft;
      if (livePr.isDraft) {
        if (!nodeId) {
          throw new Error(`Missing GitHub GraphQL node_id for PR #${row.pr_number}`);
        }
        await markPullRequestReadyForReview({
          config,
          nodeId,
          fetchFn: params.fetchFn,
          secretsToRedact: secrets,
        });
      }

      withTransaction(params.db, () => {
        params.db
          .prepare(`UPDATE pull_requests SET is_draft = 0, node_id = COALESCE(?, node_id) WHERE pr_number = ?`)
          .run(nodeId || null, row.pr_number);
      });

      saveCheckpoint(params.db, {
        runId: params.runId,
        taskId: row.task_id,
        stepName: "PR_OPENED",
        nextStatus: "PR_OPENED",
        lastCommitSha: commitSha,
        state: {
          worktreePath: resolveWorktreePath(params.db, row.task_id),
          prNumber: row.pr_number,
          prUrl: row.pr_url,
          nodeId,
          isDraft: false,
          branchName: row.branch_name,
          headSha: commitSha,
        },
        secretsToRedact: secrets,
      });

      if (wasAlreadyReady) {
        resumed++;
      } else {
        published++;
      }

      outcomes.push({
        taskId: row.task_id,
        branchName: row.branch_name,
        status: wasAlreadyReady ? "RESUMED" : "PR_OPENED",
        prNumber: row.pr_number,
        prUrl: row.pr_url,
        headSha: commitSha,
      });
    } catch (err) {
      const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
      failed++;
      outcomes.push({
        taskId: row.task_id,
        branchName: row.branch_name,
        status: "FAILED",
        prNumber: row.pr_number,
        reason: msg,
      });
    }
  }

  return { runId: params.runId, published, resumed, blocked, failed, outcomes };
}

export async function publishApprovedTasks(
  params: PublishTasksParams
): Promise<PublishSummary> {
  ensureFreePlanMigrations(params.db);
  const config = params.githubConfig ?? loadGitHubConfig();
  const secrets = [...(params.secretsToRedact ?? []), config.token];
  const remote = params.remote ?? "origin";
  const approvedHigh = params.approvedHighRiskTaskIds ?? new Set<string>();
  const pushExec = params.pushExecutor ?? defaultGitPushExecutor;

  // Verify repository default branch from GitHub before any publishing
  const repoDefaultBranch = await fetchGitHubRepoDefaultBranch({
    config,
    fetchFn: params.fetchFn,
    secretsToRedact: secrets,
  });

  if (config.baseBranch !== repoDefaultBranch) {
    throw new Error(
      `Configured baseBranch '${config.baseBranch}' does not match GitHub default branch '${repoDefaultBranch}'`
    );
  }

  const candidates = params.db
    .prepare(
      `SELECT
         t.id AS task_id,
         t.branch_name,
         r.default_branch,
         t.status,
         t.last_commit_sha,
         tp.risk_level,
         tp.approval_status,
         tp.rationale
       FROM tasks t
       INNER JOIN runs r ON r.id = t.run_id
       INNER JOIN task_plans tp ON tp.task_id = t.id AND tp.run_id = t.run_id
       WHERE t.run_id = ? AND t.status IN ('VERIFYING', 'PR_OPENED')
       ORDER BY tp.execution_order ASC`
    )
    .all(params.runId) as Array<{
    task_id: string;
    branch_name: string;
    default_branch: string;
    status: string;
    last_commit_sha: string | null;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    rationale: string;
  }>;

  const outcomes: PublishTaskOutcome[] = [];
  let published = 0;
  let resumed = 0;
  let blocked = 0;
  let failed = 0;

  for (const row of candidates) {
    const task: CandidateTaskRow = {
      taskId: row.task_id,
      branchName: row.branch_name,
      defaultBranch: row.default_branch,
      status: row.status,
      lastCommitSha: row.last_commit_sha,
      riskLevel: row.risk_level,
      approvalStatus: row.approval_status,
      rationale: row.rationale,
    };

    try {
      // 1. Check if PR already persisted in SQLite
      const existingDbPr = params.db
        .prepare(
          `SELECT pr_number, pr_url, head_sha FROM pull_requests WHERE task_id = ? OR branch_name = ?`
        )
        .get(task.taskId, task.branchName) as
        | { pr_number: number; pr_url: string; head_sha: string }
        | undefined;

      if (existingDbPr) {
        resumed++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "RESUMED",
          prNumber: existingDbPr.pr_number,
          prUrl: existingDbPr.pr_url,
          headSha: existingDbPr.head_sha,
        });
        continue;
      }

      // 2. Enforce strict branch safety (never defaultBranch, main, master)
      assertSafeTaskBranch(task.branchName, repoDefaultBranch);
      if (task.branchName !== `reponightmare/${params.runId}/${task.taskId}`) {
        throw new Error(`Invalid task branch format: ${task.branchName}`);
      }

      // 3. Enforce HIGH-risk human approval gate
      const isHighRisk =
        task.riskLevel === "HIGH" || task.approvalStatus === "HUMAN_APPROVAL_REQUIRED";
      if (isHighRisk && !approvedHigh.has(task.taskId)) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: "HIGH-risk task requires human approval",
        });
        continue;
      }

      // 4. Enforce Engineer commit SHA
      const commitSha = task.lastCommitSha ?? "";
      if (commitSha.length === 0) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: "Missing Engineer commit SHA",
        });
        continue;
      }

      // 5. Enforce Local Auditor PASSED gate for exact commitSha
      const auditRow = params.db
        .prepare(
          `SELECT decision FROM audit_reports
           WHERE run_id = ? AND task_id = ? AND commit_sha = ?`
        )
        .get(params.runId, task.taskId, commitSha) as { decision: string } | undefined;

      if (!auditRow || auditRow.decision !== "PASSED") {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: `Local Auditor gate not PASSED (${auditRow?.decision ?? "MISSING"})`,
        });
        continue;
      }

      // 6. Enforce SonarQube Quality Gate === 'OK' for exact commitSha
      const sonarRow = params.db
        .prepare(
          `SELECT project_key, analysis_id, gate_status FROM sonar_analyses
           WHERE run_id = ? AND task_id = ? AND commit_sha = ?
           ORDER BY checked_at DESC LIMIT 1`
        )
        .get(params.runId, task.taskId, commitSha) as
        | { project_key: string; analysis_id: string; gate_status: string }
        | undefined;

      if (!sonarRow || sonarRow.gate_status !== "OK") {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: `SonarQube Quality Gate not OK (${sonarRow?.gate_status ?? "MISSING"})`,
        });
        continue;
      }

      // 7. Verify worktree HEAD matches approved commitSha
      const worktreePath = resolveWorktreePath(params.db, task.taskId);
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        throw new Error(`Missing worktree path for task ${task.taskId}`);
      }
      const actualHeadSha = runGitCommand(worktreePath, ["rev-parse", "HEAD"]);
      if (actualHeadSha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          reason: `Commit SHA mismatch: worktree HEAD (${actualHeadSha}) !== audited (${commitSha})`,
        });
        continue;
      }

      // 8. Push isolated branch idempotently (no force push)
      pushExec({
        worktreePath,
        remote,
        branchName: task.branchName,
        expectedCommitSha: commitSha,
      });

      // 9. Reconcile existing GitHub PR before creating a new one
      let pr = await findExistingPullRequest({
        config,
        branchName: task.branchName,
        fetchFn: params.fetchFn,
        secretsToRedact: secrets,
      });

      if (pr && pr.headSha && pr.headSha !== commitSha) {
        blocked++;
        outcomes.push({
          taskId: task.taskId,
          branchName: task.branchName,
          status: "BLOCKED",
          prNumber: pr.prNumber,
          reason: `Existing PR #${pr.prNumber} head SHA (${pr.headSha}) !== audited commit (${commitSha})`,
        });
        continue;
      }

      if (!pr) {
        const title = redactString(
          `[RepoNightmare] Fix ${task.taskId} (run ${params.runId})`,
          secrets
        );
        const body = redactString(
          [
            `Automated maintenance fix generated by Tirion and verified by RepoNightmare.`,
            ``,
            `- **Run ID:** \`${params.runId}\``,
            `- **Task ID:** \`${task.taskId}\``,
            `- **Commit SHA:** \`${commitSha}\``,
            `- **SonarQube Project:** \`${sonarRow.project_key}\``,
            `- **SonarQube Analysis ID:** \`${sonarRow.analysis_id}\``,
            `- **SonarQube Quality Gate:** \`${sonarRow.gate_status}\``,
            `- **Rationale:** ${task.rationale}`,
            ``,
            `> Human review required. Automatic merging is disabled.`,
          ].join("\n"),
          secrets
        );

        pr = await createPullRequest({
          config,
          title,
          body,
          headBranch: task.branchName,
          baseBranch: repoDefaultBranch,
          fetchFn: params.fetchFn,
          secretsToRedact: secrets,
        });
      }

      // 10. Persist PR and PR_OPENED checkpoint atomically
      const prId = `pr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      withTransaction(params.db, () => {
        params.db
          .prepare(
            `INSERT INTO pull_requests (id, task_id, pr_number, pr_url, branch_name, head_sha, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(branch_name) DO NOTHING`
          )
          .run(
            prId,
            task.taskId,
            pr.prNumber,
            pr.prUrl,
            task.branchName,
            commitSha,
            new Date().toISOString()
          );
      });

      saveCheckpoint(params.db, {
        runId: params.runId,
        taskId: task.taskId,
        stepName: "PR_OPENED",
        nextStatus: "PR_OPENED",
        lastCommitSha: commitSha,
        state: {
          worktreePath,
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          branchName: task.branchName,
          baseBranch: repoDefaultBranch,
          headSha: commitSha,
        },
        secretsToRedact: secrets,
      });

      if (pr.alreadyExisted) {
        resumed++;
      } else {
        published++;
      }

      params.logger?.log(
        "AUDITOR",
        "INFO",
        `Published PR #${pr.prNumber} for ${task.taskId} (${pr.prUrl})`,
        { taskId: task.taskId, meta: { prNumber: pr.prNumber, branchName: task.branchName } }
      );

      outcomes.push({
        taskId: task.taskId,
        branchName: task.branchName,
        status: pr.alreadyExisted ? "RESUMED" : "PR_OPENED",
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        headSha: commitSha,
      });
    } catch (err) {
      const msg = redactString(err instanceof Error ? err.message : String(err), secrets);
      failed++;
      params.logger?.log("AUDITOR", "ERROR", `GitHub publishing failed for ${task.taskId}: ${msg}`, {
        taskId: task.taskId,
      });
      outcomes.push({
        taskId: task.taskId,
        branchName: task.branchName,
        status: "FAILED",
        reason: msg,
      });
    }
  }

  return {
    runId: params.runId,
    published,
    resumed,
    blocked,
    failed,
    outcomes,
  };
}
