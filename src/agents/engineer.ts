import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { agent } from "@future-agi/omega-core";
import type { OmegaAgent } from "@future-agi/omega-core";
import { getLatestCheckpoint, saveCheckpoint } from "../db/checkpoints.js";
import {
  provisionWorktreeDependencies,
  type DependencyInstallExecutor,
} from "../engineer/dependencyCache.js";
import type { StructuredLogger } from "../logging/logger.js";
import { OLLAMA_DEFAULT_PROVIDER_ID } from "../omega/provider.js";
import type { ApprovalStatus, RiskLevel } from "../planner/types.js";
import { redactString } from "../security/redact.js";
import {
  assertSafeTaskBranch,
  commitWorktreeChanges,
  ensureTaskWorktree,
} from "../engineer/gitWorktree.js";
import {
  invokeAndRecordTirion,
  type TirionExecutor,
} from "../engineer/tirionRunner.js";
import type {
  EligiblePlannedTask,
  EngineerRunSummary,
  EngineerTaskOutcome,
} from "../engineer/types.js";

export const ENGINEER_AGENT_ID = "reponightmare-engineer";
export const ENGINEER_AGENT_NAME = "RepoNightmare Engineer";

export const ENGINEER_INSTRUCTIONS = [
  "You are RepoNightmare Engineer.",
  "You delegate code changes exclusively to Tirion inside isolated Git worktrees.",
  "Never push, never open pull requests, never merge, and never execute unapproved high-risk tasks.",
].join(" ");

export function createEngineerAgent(
  modelId: string = OLLAMA_DEFAULT_PROVIDER_ID
): OmegaAgent {
  return agent({
    id: ENGINEER_AGENT_ID,
    name: ENGINEER_AGENT_NAME,
    instructions: ENGINEER_INSTRUCTIONS,
    model: modelId,
    tools: [],
    memory: "off",
    learning: "off",
    sandbox: "none",
  });
}

export interface RunEngineerParams {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly repoPath: string;
  readonly worktreeBaseDir: string;
  readonly approvedHighRiskTaskIds?: ReadonlySet<string>;
  readonly retryFailedTaskIds?: ReadonlySet<string>;
  readonly tirionTimeoutSeconds?: number;
  readonly executor?: TirionExecutor;
  readonly depsCacheDir?: string;
  readonly dependencyInstaller?: DependencyInstallExecutor;
  readonly allowLifecycleScripts?: boolean;
  readonly logger?: StructuredLogger;
  readonly secretsToRedact?: readonly string[];
}

function loadPlannedTasks(db: DatabaseSync, runId: string): EligiblePlannedTask[] {
  const rows = db
    .prepare(
      `SELECT
         tp.task_id,
         tp.run_id,
         tp.plan_key,
         t.branch_name,
         r.default_branch,
         r.baseline_sha,
         tp.priority_score,
         tp.risk_level,
         tp.approval_status,
         tp.execution_order,
         tp.dependencies_json,
         tp.finding_ids_json,
         tp.rationale,
         t.status
       FROM task_plans tp
       INNER JOIN tasks t ON t.id = tp.task_id AND t.run_id = tp.run_id
       INNER JOIN runs r ON r.id = tp.run_id
       WHERE tp.run_id = ?
       ORDER BY tp.execution_order ASC`
    )
    .all(runId) as Array<{
    task_id: string;
    run_id: string;
    plan_key: string;
    branch_name: string;
    default_branch: string;
    baseline_sha: string;
    priority_score: number;
    risk_level: RiskLevel;
    approval_status: ApprovalStatus;
    execution_order: number;
    dependencies_json: string;
    finding_ids_json: string;
    rationale: string;
    status: string;
  }>;

  return rows.map((r) => ({
    taskId: r.task_id,
    runId: r.run_id,
    planKey: r.plan_key,
    branchName: r.branch_name,
    defaultBranch: r.default_branch,
    baselineSha: r.baseline_sha,
    priorityScore: r.priority_score,
    riskLevel: r.risk_level,
    approvalStatus: r.approval_status,
    executionOrder: r.execution_order,
    dependencies: JSON.parse(r.dependencies_json) as string[],
    findingIds: JSON.parse(r.finding_ids_json) as string[],
    rationale: r.rationale,
    status: r.status,
  }));
}

function isTaskSpecValid(task: EligiblePlannedTask): boolean {
  if (!task.taskId || !task.branchName || task.findingIds.length === 0) {
    return false;
  }
  try {
    assertSafeTaskBranch(task.branchName, task.defaultBranch);
    return true;
  } catch {
    return false;
  }
}

function buildTirionPrompt(
  db: DatabaseSync,
  task: EligiblePlannedTask,
  secrets: readonly string[]
): string {
  const placeholders = task.findingIds.map(() => "?").join(", ");
  const issueRows = db
    .prepare(
      `SELECT id, severity, title, details_json FROM issues WHERE id IN (${placeholders})`
    )
    .all(...task.findingIds) as Array<{
    id: string;
    severity: string;
    title: string;
    details_json: string;
  }>;

  const lines = issueRows.map(
    (i) => `- [${i.severity}] ${i.title} (${i.details_json})`
  );

  const raw = [
    `Implement a minimal, safe fix for task ${task.taskId}.`,
    `Rationale: ${task.rationale}`,
    `Findings:`,
    ...lines,
    `Constraints: Keep changes minimal, preserve existing tests, do not commit or push.`,
  ].join("\n");

  return redactString(raw, secrets);
}

export async function runEngineer(params: RunEngineerParams): Promise<EngineerRunSummary> {
  const secrets = params.secretsToRedact ?? [];
  const timeoutSec = params.tirionTimeoutSeconds ?? 120;
  const approvedHigh = params.approvedHighRiskTaskIds ?? new Set<string>();
  const retryFailed = params.retryFailedTaskIds ?? new Set<string>();
  const planned = loadPlannedTasks(params.db, params.runId);

  const executed: EngineerTaskOutcome[] = [];
  let skippedBlocked = 0;
  let failed = 0;
  let resumed = 0;

  for (const task of planned) {
    if (!isTaskSpecValid(task)) {
      params.logger?.log("ENGINEER", "WARN", `Rejected malformed task specification: ${task.taskId}`, {
        taskId: task.taskId,
      });
      failed++;
      executed.push({
        taskId: task.taskId,
        branchName: task.branchName,
        worktreePath: "",
        status: "FAILED",
        resumedFromCheckpoint: false,
        reason: "Malformed or unsafe task specification",
      });
      continue;
    }

    // Strict approval enforcement: HIGH-risk or BLOCKED tasks never run without explicit human approval
    const isHighRisk =
      task.riskLevel === "HIGH" || task.approvalStatus === "HUMAN_APPROVAL_REQUIRED";
    if (isHighRisk && !approvedHigh.has(task.taskId)) {
      skippedBlocked++;
      params.logger?.log(
        "ENGINEER",
        "INFO",
        `Skipping HIGH-risk task pending human approval: ${task.taskId}`,
        { taskId: task.taskId }
      );
      executed.push({
        taskId: task.taskId,
        branchName: task.branchName,
        worktreePath: "",
        status: "SKIPPED_BLOCKED",
        resumedFromCheckpoint: false,
        reason: "Human approval required for HIGH-risk task",
      });
      continue;
    }

    if (task.status === "BLOCKED" && !approvedHigh.has(task.taskId)) {
      skippedBlocked++;
      executed.push({
        taskId: task.taskId,
        branchName: task.branchName,
        worktreePath: "",
        status: "SKIPPED_BLOCKED",
        resumedFromCheckpoint: false,
        reason: "Task is BLOCKED",
      });
      continue;
    }

    // Check latest checkpoint for crash recovery before retry/execution:
    // Any post-Tirion checkpoint (TIRION_DONE, TESTS_PASSED, DRAFT_PR_CREATED, SONAR_PASSED, PR_OPENED)
    // or VERIFYING/PR_OPENED task status means Engineer already finished for this task.
    const latestCp = getLatestCheckpoint(params.db, task.taskId);
    const postTirionSteps = new Set([
      "TIRION_DONE",
      "TESTS_PASSED",
      "DRAFT_PR_CREATED",
      "SONAR_PASSED",
      "PR_OPENED",
    ]);
    if (
      (latestCp && postTirionSteps.has(latestCp.stepName)) ||
      task.status === "VERIFYING" ||
      task.status === "PR_OPENED"
    ) {
      let state: { worktreePath?: string; commitSha?: string; invocationId?: string } = {};
      if (latestCp) {
        try {
          state = JSON.parse(latestCp.stateJson) as typeof state;
        } catch {
          state = {};
        }
      }
      resumed++;
      executed.push({
        taskId: task.taskId,
        branchName: task.branchName,
        worktreePath: state.worktreePath ?? "",
        commitSha: state.commitSha,
        invocationId: state.invocationId,
        status: "RESUMED",
        resumedFromCheckpoint: true,
      });
      continue;
    }

    // Do not automatically re-execute permanently FAILED tasks unless explicitly retried
    if (task.status === "FAILED") {
      if (!retryFailed.has(task.taskId)) {
        skippedBlocked++;
        params.logger?.log(
          "ENGINEER",
          "INFO",
          `Skipping previously FAILED task without explicit retry: ${task.taskId}`,
          { taskId: task.taskId }
        );
        executed.push({
          taskId: task.taskId,
          branchName: task.branchName,
          worktreePath: "",
          status: "SKIPPED_BLOCKED",
          resumedFromCheckpoint: true,
          reason: "Task previously FAILED; explicit retry required",
        });
        continue;
      }
      params.db
        .prepare(
          `UPDATE tasks SET retry_count = retry_count + 1, status = 'IN_PROGRESS', updated_at = ?
           WHERE id = ? AND run_id = ?`
        )
        .run(new Date().toISOString(), task.taskId, params.runId);
    }

    // Enforce prerequisite task dependencies before executing
    if (task.dependencies.length > 0) {
      const placeholders = task.dependencies.map(() => "?").join(", ");
      const depRows = params.db
        .prepare(
          `SELECT id, status FROM tasks WHERE run_id = ? AND id IN (${placeholders})`
        )
        .all(params.runId, ...task.dependencies) as Array<{ id: string; status: string }>;
      const statusById = new Map(depRows.map((d) => [d.id, d.status]));
      const unmet = task.dependencies.filter((depId) => {
        const st = statusById.get(depId);
        return st !== "VERIFYING" && st !== "PR_OPENED";
      });

      if (unmet.length > 0) {
        params.db
          .prepare(`UPDATE tasks SET status = 'BLOCKED', updated_at = ? WHERE id = ? AND run_id = ?`)
          .run(new Date().toISOString(), task.taskId, params.runId);
        skippedBlocked++;
        params.logger?.log(
          "ENGINEER",
          "WARN",
          `Blocking ${task.taskId} due to unmet dependencies: ${unmet.join(", ")}`,
          { taskId: task.taskId }
        );
        executed.push({
          taskId: task.taskId,
          branchName: task.branchName,
          worktreePath: "",
          status: "SKIPPED_BLOCKED",
          resumedFromCheckpoint: false,
          reason: `Unmet prerequisite dependencies: ${unmet.join(", ")}`,
        });
        continue;
      }
    }

    // Step 1: Ensure isolated Git worktree & checkpoint BRANCH_CREATED
    const wt = ensureTaskWorktree({
      repoPath: params.repoPath,
      worktreeBaseDir: params.worktreeBaseDir,
      runId: params.runId,
      taskId: task.taskId,
      branchName: task.branchName,
      defaultBranch: task.defaultBranch,
      baselineSha: task.baselineSha,
    });

    if (!latestCp || latestCp.stepName === "SCOUT_DONE") {
      saveCheckpoint(params.db, {
        runId: params.runId,
        taskId: task.taskId,
        stepName: "BRANCH_CREATED",
        nextStatus: "IN_PROGRESS",
        state: {
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          reusedExisting: wt.reusedExisting,
        },
        secretsToRedact: secrets,
      });
    }

    // Step 1.5: Provision isolated worktree dependencies before Tirion runs
    try {
      const prov = await provisionWorktreeDependencies({
        worktreePath: wt.worktreePath,
        cacheBaseDir:
          params.depsCacheDir ?? path.join(os.tmpdir(), "reponightmare-deps-cache"),
        installExecutor: params.dependencyInstaller,
        timeoutSeconds: timeoutSec,
        secretsToRedact: secrets,
        allowLifecycleScripts: params.allowLifecycleScripts,
      });
      if (prov.status === "MISSING_LOCKFILE") {
        throw new Error(
          "Missing package-lock.json or npm-shrinkwrap.json in isolated worktree; cannot provision dependencies safely"
        );
      }
    } catch (err) {
      failed++;
      const reason = redactString(
        err instanceof Error ? err.message : String(err),
        secrets
      );
      params.db
        .prepare(`UPDATE tasks SET status = 'FAILED', updated_at = ? WHERE id = ? AND run_id = ?`)
        .run(new Date().toISOString(), task.taskId, params.runId);
      params.logger?.log(
        "ENGINEER",
        "ERROR",
        `Dependency provisioning failed for ${task.taskId}: ${reason}`,
        { taskId: task.taskId }
      );
      executed.push({
        taskId: task.taskId,
        status: "FAILED",
        branchName: task.branchName,
        worktreePath: wt.worktreePath,
        resumedFromCheckpoint: false,
        reason,
      });
      continue;
    }

    // Step 2: Invoke Tirion in isolated worktree (no silent retry on failure)
    const prompt = buildTirionPrompt(params.db, task, secrets);
    const tirionRes = await invokeAndRecordTirion({
      db: params.db,
      taskId: task.taskId,
      worktreePath: wt.worktreePath,
      prompt,
      timeoutSeconds: timeoutSec,
      secretsToRedact: secrets,
      executor: params.executor,
    });

    if (tirionRes.exitCode !== 0) {
      failed++;
      const failureCategory = tirionRes.timedOut
        ? "TIMEOUT"
        : /permission|fail-on-ask|denied/i.test(tirionRes.stderr)
          ? "PERMISSION_DENIED"
          : "NON_ZERO_EXIT";
      const stderrSummary = redactString(tirionRes.stderr.trim().slice(-400), secrets);
      const stdoutSummary = redactString(tirionRes.stdout.trim().slice(-400), secrets);
      const detail = stderrSummary || stdoutSummary;
      const reason = tirionRes.timedOut
        ? `Tirion execution timed out (${failureCategory})${detail ? `: ${detail}` : ""}`
        : `Tirion exited with code ${tirionRes.exitCode} (${failureCategory})${detail ? `: ${detail}` : ""}`;

      params.db
        .prepare(`UPDATE tasks SET status = 'FAILED', updated_at = ? WHERE id = ? AND run_id = ?`)
        .run(new Date().toISOString(), task.taskId, params.runId);
      params.logger?.log(
        "ENGINEER",
        "ERROR",
        `Tirion failed for ${task.taskId}: ${reason}`,
        {
          taskId: task.taskId,
          meta: {
            invocationId: tirionRes.invocationId,
            exitCode: tirionRes.exitCode,
            timedOut: tirionRes.timedOut,
            failureCategory,
          },
        }
      );
      executed.push({
        taskId: task.taskId,
        branchName: wt.branchName,
        worktreePath: wt.worktreePath,
        invocationId: tirionRes.invocationId,
        status: "FAILED",
        resumedFromCheckpoint: wt.reusedExisting,
        reason,
      });
      continue;
    }

    // Step 3: Commit changes in isolated worktree & checkpoint TIRION_DONE
    const commitSha = commitWorktreeChanges({
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      defaultBranch: task.defaultBranch,
      commitMessage: `reponightmare(${task.taskId}): apply Tirion fix`,
    });

    saveCheckpoint(params.db, {
      runId: params.runId,
      taskId: task.taskId,
      stepName: "TIRION_DONE",
      nextStatus: "VERIFYING",
      lastCommitSha: commitSha,
      state: {
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        invocationId: tirionRes.invocationId,
        commitSha,
      },
      secretsToRedact: secrets,
    });

    params.logger?.log("ENGINEER", "INFO", `Completed Tirion task ${task.taskId} at ${commitSha}`, {
      taskId: task.taskId,
      meta: { invocationId: tirionRes.invocationId, commitSha },
    });

    executed.push({
      taskId: task.taskId,
      branchName: wt.branchName,
      worktreePath: wt.worktreePath,
      invocationId: tirionRes.invocationId,
      commitSha,
      status: "VERIFYING",
      resumedFromCheckpoint: wt.reusedExisting,
    });
  }

  return {
    runId: params.runId,
    executed,
    skippedBlocked,
    failed,
    resumed,
  };
}
