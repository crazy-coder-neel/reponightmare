import type { DatabaseSync } from "node:sqlite";
import type { ModelProvider } from "@future-agi/omega-core";
import type {
  AuditCommandsConfig,
  RunAuditorParams,
  RunSonarPrAnalysisParams,
} from "../agents/auditor.js";
import type { RunEngineerParams } from "../agents/engineer.js";
import type { RunPlannerParams } from "../agents/planner.js";
import type { AuditorRunSummary } from "../auditor/types.js";
import type { EngineerRunSummary } from "../engineer/types.js";
import type { DependencyInstallExecutor } from "../engineer/dependencyCache.js";
import type { TirionExecutor } from "../engineer/tirionRunner.js";
import type { GitPushExecutor, PublishTasksParams } from "../github/publisher.js";
import type { GitHubConfig, PublishSummary } from "../github/types.js";
import type { StructuredLogger } from "../logging/logger.js";
import type { ExecutionPlan } from "../planner/types.js";
import type { RunScoutScanParams } from "../scout/runner.js";
import type { ScoutReport } from "../scout/types.js";
import type { SonarConfig, SonarScannerExecutor } from "../sonar/client.js";

export type OrchestrationStageName =
  | "SCOUT"
  | "PLANNER"
  | "ENGINEER"
  | "LOCAL_AUDIT"
  | "DRAFT_PR"
  | "SONAR_PR"
  | "PROMOTE_PR";

export type OrchestrationStageStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED"
  | "CANCELLED";

export type OrchestrationRunStatus =
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "STOPPED";

export type SonarPrAnalysisSummary = Awaited<
  ReturnType<typeof import("../agents/auditor.js").runSonarPrAnalysis>
>;

export interface OrchestratorDependencies {
  readonly runScout?: (params: RunScoutScanParams) => Promise<ScoutReport>;
  readonly runPlanner?: (params: RunPlannerParams) => Promise<ExecutionPlan>;
  readonly runEngineer?: (params: RunEngineerParams) => Promise<EngineerRunSummary>;
  readonly runLocalAudit?: (params: RunAuditorParams) => Promise<AuditorRunSummary>;
  readonly publishDraftPrs?: (params: PublishTasksParams) => Promise<PublishSummary>;
  readonly runSonarPrAnalysis?: (
    params: RunSonarPrAnalysisParams
  ) => Promise<SonarPrAnalysisSummary>;
  readonly promoteApprovedPrs?: (params: PublishTasksParams) => Promise<PublishSummary>;
}

export interface RunOrchestratorParams {
  readonly db: DatabaseSync;
  readonly repoPath: string;
  readonly worktreeBaseDir: string;
  readonly runId?: string;
  readonly repoOwner?: string;
  readonly repoName?: string;
  readonly defaultBranch?: string;
  readonly baselineSha?: string;
  readonly runDurationMs?: number;
  readonly provider?: ModelProvider;
  readonly logger?: StructuredLogger;
  readonly secretsToRedact?: readonly string[];
  readonly approvedHighRiskTaskIds?: ReadonlySet<string>;
  readonly retryFailedTaskIds?: ReadonlySet<string>;
  readonly commands?: AuditCommandsConfig;
  readonly enforceAllowedFiles?: boolean;
  readonly allowDestructiveRefactor?: boolean;
  readonly depsCacheDir?: string;
  readonly dependencyInstaller?: DependencyInstallExecutor;
  readonly allowLifecycleScripts?: boolean;
  readonly tirionExecutor?: TirionExecutor;
  readonly tirionTimeoutSeconds?: number;
  readonly commandTimeoutSeconds?: number;
  readonly publishEnabled?: boolean;
  readonly sonarEnabled?: boolean;
  readonly githubConfig?: GitHubConfig;
  readonly sonarConfig?: SonarConfig;
  readonly sonarScannerExecutor?: SonarScannerExecutor;
  readonly githubFetchFn?: typeof fetch;
  readonly sonarFetchFn?: typeof fetch;
  readonly pushExecutor?: GitPushExecutor;
  readonly remote?: string;
  readonly maxStageRetries?: number;
  readonly retryBackoffMs?: number;
  readonly leaseDurationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly recoverStale?: boolean;
  readonly signal?: AbortSignal;
  readonly installSignalHandlers?: boolean;
  readonly deps?: OrchestratorDependencies;
}

export interface StaleRecoveryResult {
  readonly runId: string;
  readonly recovered: boolean;
  readonly reason:
    | "RECOVERED"
    | "NOT_FOUND"
    | "NOT_RUNNING"
    | "LEASE_ACTIVE"
    | "PROCESS_ALIVE";
  readonly previousOwnerId?: string | null;
  readonly previousPid?: number | null;
  readonly interruptedStage?: OrchestrationStageName | null;
}

export type PatrolSessionStatus = "RUNNING" | "COMPLETED" | "STOPPED" | "FAILED";

export type PatrolCycleOutcome = "WORK_EXECUTED" | "IDLE" | "FAILED" | "STOPPED";

export interface PatrolCycleRecord {
  readonly runId: string;
  readonly cycleNumber: number;
  readonly outcome: PatrolCycleOutcome;
  readonly newFindingsCount: number;
  readonly tasksProcessed: number;
  readonly idleMs: number;
  readonly errorMessage: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface RunPatrolParams extends RunOrchestratorParams {
  readonly scanIntervalMs?: number;
  readonly maxCycles?: number;
  readonly maxConsecutiveFailures?: number;
  readonly sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly nowMsFn?: () => number;
}

export interface PatrolResult {
  readonly runId: string;
  readonly status: PatrolSessionStatus;
  readonly resumed: boolean;
  readonly cancelled: boolean;
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly endedAt: string;
  readonly cyclesCompleted: number;
  readonly workCycles: number;
  readonly idleCycles: number;
  readonly failedCycles: number;
  readonly cycles: readonly PatrolCycleRecord[];
  readonly error?: string;
}

export interface OrchestrationStageRecord {
  readonly runId: string;
  readonly stageName: OrchestrationStageName;
  readonly status: OrchestrationStageStatus;
  readonly attempts: number;
  readonly summaryJson: string | null;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly updatedAt: string;
}

export interface OrchestrationResult {
  readonly runId: string;
  readonly status: OrchestrationRunStatus;
  readonly resumed: boolean;
  readonly cancelled: boolean;
  readonly omegaWorkflowRunId?: string;
  readonly omegaTraceId?: string;
  readonly stages: readonly OrchestrationStageRecord[];
  readonly scout?: ScoutReport;
  readonly plan?: ExecutionPlan;
  readonly engineer?: EngineerRunSummary;
  readonly localAudit?: AuditorRunSummary;
  readonly draftPr?: PublishSummary;
  readonly sonarPr?: SonarPrAnalysisSummary;
  readonly promotePr?: PublishSummary;
  readonly error?: string;
}
