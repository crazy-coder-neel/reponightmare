import assert from "node:assert/strict";
import test from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import {
  createPlannerAgent,
  PLANNER_AGENT_NAME,
  runPlanner,
} from "../src/agents/planner.js";
import { openAppDatabase } from "../src/db/connection.js";
import { createRun, recordIssueAndTask } from "../src/db/checkpoints.js";
import {
  calculatePriorityScore,
  classifyRisk,
  determineApprovalStatus,
  groupFindings,
} from "../src/planner/scoring.js";

function seedRun(db: ReturnType<typeof openAppDatabase>, runId: string): void {
  createRun(db, {
    id: runId,
    repoOwner: "org",
    repoName: "repo",
    defaultBranch: "main",
    baselineSha: "abc123",
    startedAt: "2026-12-17T00:00:00.000Z",
    deadlineAt: "2026-12-17T06:00:00.000Z",
  });
}

test("Planner agent has no write, shell, GitHub, or filesystem tools", () => {
  const planner = createPlannerAgent();
  assert.equal(planner.spec.name, PLANNER_AGENT_NAME);
  assert.deepEqual(planner.tools, []);
  assert.deepEqual(planner.spec.tools, []);
  assert.equal(planner.spec.sandbox?.mode, "none");
});

test("deterministic priority scoring, risk classification, and approval policy", () => {
  // BLOCKER + HARDCODED_SECRET: 100*0.35 + 95*0.25 + 90*0.20 + 40*0.20 = 35 + 23.75 + 18 + 8 = 84.75 -> 85
  const secScore = calculatePriorityScore("BLOCKER", "HARDCODED_SECRET", 1);
  assert.equal(secScore.total, 85);
  assert.ok(secScore.total >= 0 && secScore.total <= 100);

  // MINOR + TODO_FIXME: 30*0.35 + 35*0.25 + 75*0.20 + 85*0.20 = 10.5 + 8.75 + 15 + 17 = 51.25 -> 51
  const todoScore = calculatePriorityScore("MINOR", "TODO_FIXME", 1);
  assert.equal(todoScore.total, 51);

  assert.equal(classifyRisk("HARDCODED_SECRET", "CRITICAL", 1), "HIGH");
  assert.equal(classifyRisk("CODE_QUALITY", "BLOCKER", 1), "HIGH");
  assert.equal(classifyRisk("DEPENDENCY_HYGIENE", "MAJOR", 1), "MEDIUM");
  assert.equal(classifyRisk("MISSING_TESTS", "MAJOR", 1), "MEDIUM");
  assert.equal(classifyRisk("TODO_FIXME", "MINOR", 1), "LOW");

  assert.equal(determineApprovalStatus("LOW"), "AUTO_APPROVED");
  assert.equal(determineApprovalStatus("MEDIUM"), "NEEDS_VERIFICATION");
  assert.equal(determineApprovalStatus("HIGH"), "HUMAN_APPROVAL_REQUIRED");
});

test("groupFindings deduplicates fingerprints and groups same (category, file)", () => {
  const groups = groupFindings([
    {
      issueId: "i1",
      taskId: "t1",
      fingerprint: "fp1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "TODO 1",
      file: "src/a.ts",
      line: 10,
      category: "TODO_FIXME",
      explanation: "e1",
    },
    {
      issueId: "i2",
      taskId: "t2",
      fingerprint: "fp2",
      source: "STATIC_AUDIT",
      severity: "MAJOR",
      title: "FIXME 2",
      file: "src/a.ts",
      line: 20,
      category: "TODO_FIXME",
      explanation: "e2",
    },
    {
      issueId: "i_dup",
      taskId: "t_dup",
      fingerprint: "fp1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "TODO 1 dup",
      file: "src/a.ts",
      line: 10,
      category: "TODO_FIXME",
      explanation: "e1",
    },
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.primaryTaskId, "t2"); // MAJOR ranks above MINOR
  assert.deepEqual(
    groups[0]?.findings.map((f) => f.issueId),
    ["i2", "i1"]
  );
});

test("runPlanner persists plans, blocks HIGH-risk tasks, orders execution, is idempotent, and handles malformed LLM output", async () => {
  const db = openAppDatabase(":memory:");
  try {
    seedRun(db, "run_plan_1");

    recordIssueAndTask(db, {
      issueId: "iss_todo_1",
      taskId: "tsk_todo_1",
      runId: "run_plan_1",
      fingerprint: "fp_todo_1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "TODO in app.ts",
      details: { file: "src/app.ts", line: 5, category: "TODO_FIXME", explanation: "todo" },
      priorityScore: 30,
      branchName: "reponightmare/run_plan_1/tsk_todo_1",
    });

    recordIssueAndTask(db, {
      issueId: "iss_todo_2",
      taskId: "tsk_todo_2",
      runId: "run_plan_1",
      fingerprint: "fp_todo_2",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "TODO 2 in app.ts",
      details: { file: "src/app.ts", line: 12, category: "TODO_FIXME", explanation: "todo 2" },
      priorityScore: 30,
      branchName: "reponightmare/run_plan_1/tsk_todo_2",
    });

    recordIssueAndTask(db, {
      issueId: "iss_tests",
      taskId: "tsk_tests",
      runId: "run_plan_1",
      fingerprint: "fp_tests",
      source: "TEST",
      severity: "MAJOR",
      title: "Missing tests",
      details: { file: ".", line: 1, category: "MISSING_TESTS", explanation: "no tests" },
      priorityScore: 75,
      branchName: "reponightmare/run_plan_1/tsk_tests",
    });

    recordIssueAndTask(db, {
      issueId: "iss_sec",
      taskId: "tsk_sec",
      runId: "run_plan_1",
      fingerprint: "fp_sec",
      source: "STATIC_AUDIT",
      severity: "CRITICAL",
      title: "Hardcoded secret",
      details: { file: "src/app.ts", line: 2, category: "HARDCODED_SECRET", explanation: "secret" },
      priorityScore: 95,
      branchName: "reponightmare/run_plan_1/tsk_sec",
    });

    // Malformed LLM output (not valid JSON + adversarial unclosed code fence) should fall back safely in linear time
    const adversarialUnclosedFence = "```json\n" + " ".repeat(20_000) + "{ invalid";
    const malformedProvider = scriptedModel({
      id: "malformed-llm",
      turns: [adversarialUnclosedFence],
    });

    const plan1 = await runPlanner({
      db,
      runId: "run_plan_1",
      provider: malformedProvider,
    });

    assert.equal(plan1.resumedFromCheckpoint, false);
    assert.equal(plan1.tasks.length, 3); // 2 TODOs grouped into 1 + tests + secret
    assert.equal(malformedProvider.calls, 1);

    // Order: HARDCODED_SECRET (1) -> MISSING_TESTS (2) -> TODO_FIXME (3)
    assert.equal(plan1.tasks[0]?.taskId, "tsk_sec");
    assert.equal(plan1.tasks[0]?.riskLevel, "HIGH");
    assert.equal(plan1.tasks[0]?.approvalStatus, "HUMAN_APPROVAL_REQUIRED");
    assert.equal(plan1.tasks[0]?.executionOrder, 1);

    assert.equal(plan1.tasks[1]?.taskId, "tsk_tests");
    assert.equal(plan1.tasks[1]?.riskLevel, "MEDIUM");
    assert.equal(plan1.tasks[1]?.approvalStatus, "NEEDS_VERIFICATION");
    assert.equal(plan1.tasks[1]?.executionOrder, 2);

    assert.equal(plan1.tasks[2]?.taskId, "tsk_todo_1");
    assert.deepEqual(plan1.tasks[2]?.findingIds, ["iss_todo_1", "iss_todo_2"]);
    assert.equal(plan1.tasks[2]?.riskLevel, "LOW");
    assert.equal(plan1.tasks[2]?.approvalStatus, "AUTO_APPROVED");
    assert.deepEqual(plan1.tasks[2]?.dependencies, ["tsk_tests"]);
    assert.equal(plan1.tasks[2]?.executionOrder, 3);

    // Verify HIGH-risk task is BLOCKED in SQLite tasks table
    const secTaskRow = db
      .prepare("SELECT status FROM tasks WHERE id = 'tsk_sec'")
      .get() as { status: string };
    assert.equal(secTaskRow.status, "BLOCKED");

    // Re-running Planner is idempotent: skips all checkpointed plans and makes 0 LLM calls
    const plan2 = await runPlanner({
      db,
      runId: "run_plan_1",
      provider: malformedProvider,
    });
    assert.equal(plan2.resumedFromCheckpoint, true);
    assert.equal(plan2.skippedFromCheckpoint, 3);
    assert.equal(plan2.tasks.length, 3);
    assert.equal(malformedProvider.calls, 1);
  } finally {
    db.close();
  }
});

test("checkpoint recovery resumes interrupted planning without duplicating completed plans", async () => {
  const db = openAppDatabase(":memory:");
  try {
    seedRun(db, "run_resume");

    recordIssueAndTask(db, {
      issueId: "iss_r1",
      taskId: "tsk_r1",
      runId: "run_resume",
      fingerprint: "fp_r1",
      source: "STATIC_AUDIT",
      severity: "MINOR",
      title: "TODO 1",
      details: { file: "src/one.ts", line: 1, category: "TODO_FIXME", explanation: "one" },
      priorityScore: 30,
      branchName: "reponightmare/run_resume/tsk_r1",
    });

    recordIssueAndTask(db, {
      issueId: "iss_r2",
      taskId: "tsk_r2",
      runId: "run_resume",
      fingerprint: "fp_r2",
      source: "STATIC_AUDIT",
      severity: "MAJOR",
      title: "Empty catch",
      details: { file: "src/two.ts", line: 4, category: "CODE_QUALITY", explanation: "two" },
      priorityScore: 50,
      branchName: "reponightmare/run_resume/tsk_r2",
    });

    // Run once, then delete one plan & its checkpoint to simulate mid-planning crash
    await runPlanner({ db, runId: "run_resume" });

    const allPlans = db
      .prepare("SELECT plan_key, task_id FROM task_plans WHERE run_id = 'run_resume'")
      .all() as Array<{ plan_key: string; task_id: string }>;
    assert.equal(allPlans.length, 2);

    const dropped = allPlans.find((p) => p.task_id === "tsk_r1");
    assert.ok(dropped);
    db.prepare("DELETE FROM task_plans WHERE run_id = 'run_resume' AND plan_key = ?").run(
      dropped.plan_key
    );
    db.prepare("DELETE FROM planning_checkpoints WHERE run_id = 'run_resume' AND plan_key = ?").run(
      dropped.plan_key
    );

    const resumeProvider = scriptedModel({
      id: "resume-llm",
      turns: [
        JSON.stringify({
          rationales: {
            [dropped.plan_key]: "Resumed rationale for tsk_r1.",
          },
        }),
      ],
    });

    const resumed = await runPlanner({
      db,
      runId: "run_resume",
      provider: resumeProvider,
    });

    assert.equal(resumed.resumedFromCheckpoint, true);
    assert.equal(resumed.skippedFromCheckpoint, 1);
    assert.equal(resumed.tasks.length, 2);
    assert.equal(resumeProvider.calls, 1);

    const restoredTask = resumed.tasks.find((t) => t.taskId === "tsk_r1");
    assert.equal(restoredTask?.rationale, "Resumed rationale for tsk_r1.");
  } finally {
    db.close();
  }
});
