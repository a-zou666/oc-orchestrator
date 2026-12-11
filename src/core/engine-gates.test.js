import assert from "node:assert/strict";
import test from "node:test";
import { OrchestratorEngine } from "./orchestrator-engine.js";

const readTools = ["read_file", "grep", "list_dir"].map((name) => ({ name }));
const execTools = [...readTools, ...["write_file", "run_command", "report_plan_progress", "git_diff"].map((name) => ({ name }))];
const plan = (overrides = {}) => ({ type: "plan", steps: [{ id: "s1", title: "Implement", description: "Original details", verification_commands: ["npm test"] }], verification_commands: ["npm test"], replan_triggers: ["check fails"], ...overrides });
const structured = (value) => ({ text: JSON.stringify(value), toolCalls: [] });
const calls = (...toolCalls) => ({ text: "", toolCalls });
const call = (id, name, input = {}) => ({ id, name, input });

function provider(script) {
  let index = 0;
  return { async complete(_system, messages) {
    const current = index++;
    return typeof script[current] === "function" ? script[current](messages) : script[current];
  } };
}

function toolbox(dispatch = async (_phase, name) => name === "git_diff" ? { diff: "diff --git a/a b/a\n+x\n" } : { ok: true }) {
  const dispatched = [];
  return {
    dispatched,
    definitions: (phase) => phase === "planning" ? readTools : execTools,
    async dispatch(phase, name, input, context) {
      dispatched.push({ phase, name, input });
      if (name === "run_command" || name === "write_file") {
        const approved = await context.requestApproval({ id: context.toolCallId, name, generation: context.generation, input });
        if (!approved) return { denied: true };
      }
      return dispatch(phase, name, input, context);
    }
  };
}

function autoApproveTools(engine) {
  const seen = new Set();
  engine.subscribe((state) => {
    if (state.pendingApproval && !seen.has(state.pendingApproval.id)) {
      seen.add(state.pendingApproval.id);
      queueMicrotask(() => engine.approve(state.pendingApproval.id, true));
    }
  });
}

test("planned checks have step/cwd/command identity and do not clear other passed checks", async (t) => {
  const board = toolbox(async (_phase, name, input) => {
    if (name === "run_command") return { exitCode: 0, stdout: "passed", stderr: "", command: input.command };
    if (name === "git_diff") return { diff: "diff --git a/a b/a\n+updated\n" };
    return { ok: true };
  });
  const engine = new OrchestratorEngine({
    planner: provider([structured(plan({ steps: [
      { id: "s1", title: "First", cwd: ".", verification_commands: ["npm test"] },
      { id: "s2", title: "Second", cwd: "packages/app", verification_commands: ["npm test"] }
    ], verification_commands: ["npm test"], replan_triggers: ["failure"] })), structured({ type: "complete", summary: "verified" })]),
    executor: provider([
      calls(call("s1-start", "report_plan_progress", { step_id: "s1", status: "in_progress" }), call("check-root", "run_command", { command: "npm test" })),
      calls(call("s1-done", "report_plan_progress", { step_id: "s1", status: "completed" }), call("s2-start", "report_plan_progress", { step_id: "s2", status: "in_progress" }), call("check-app", "run_command", { command: "npm test", cwd: "packages/app" })),
      calls(call("s2-done", "report_plan_progress", { step_id: "s2", status: "completed" })),
      { text: "checks complete", toolCalls: [] }
    ]),
    toolbox: board,
    reviewInterval: 20
  });
  t.after(() => engine.cancel());
  autoApproveTools(engine);
  const state = await engine.submit("run checks in both workspaces");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.checks.length, 2);
  assert.ok(state.checks.every((check) => check.status === "passed"));
  assert.equal(new Set(state.checks.map((check) => check.stepId)).size, 2);
  assert.notEqual(state.checks[0].cwd, state.checks[1].cwd);
});

test("step tool budget persists through model batches and pauses before over-budget dispatch", async (t) => {
  const board = toolbox();
  const engine = new OrchestratorEngine({
    planner: provider([structured(plan())]),
    executor: provider([
      calls(call("one", "report_plan_progress", { step_id: "s1", status: "in_progress" })),
      calls(call("two", "report_plan_progress", { step_id: "s1", status: "completed" }))
    ]),
    toolbox: board,
    maxToolsPerStep: 1
  });
  t.after(() => engine.cancel());
  const state = await engine.submit("bounded dispatch");
  assert.equal(state.phase, "paused");
  assert.equal(state.uiPhase, "PAUSED");
  assert.equal(state.error.code, "TOOL_LIMIT");
  assert.equal(board.dispatched.length, 1);
});

test("review plan rejection is sent to Planner and stale approvals cannot authorize execution", async (t) => {
  const board = toolbox();
  const planner = provider([
    structured(plan()),
    (messages) => {
      assert.match(JSON.stringify(messages), /Add coverage for the edge case/);
      return structured(plan({ steps: [{ id: "s1", title: "Revised", description: "Revised details", verification_commands: ["npm test"] }] }));
    },
    structured({ type: "complete", summary: "done" })
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor: provider([calls(
      call("check", "run_command", { command: "npm test" }),
      call("done", "report_plan_progress", { step_id: "s1", status: "completed" }),
      call("diff", "git_diff", {})
    ), { text: "finished", toolCalls: [] }]),
    toolbox: board,
    planApprovalMode: "review"
  });
  t.after(() => engine.cancel());
  autoApproveTools(engine);
  const run = engine.submit("Implement with review");
  while (engine.snapshot().phase !== "awaiting_plan_approval") await new Promise((resolve) => setTimeout(resolve, 2));
  const first = engine.snapshot().pendingPlanApproval;
  assert.equal(first.artifactId, engine.snapshot().artifact.id);
  assert.equal(engine.snapshot().uiPhase, "REVIEW");
  assert.equal(board.dispatched.length, 0);
  assert.equal(engine.approvePlan(first.id, false, "Add coverage for the edge case"), true);
  while (engine.snapshot().phase !== "awaiting_plan_approval" || !engine.snapshot().pendingPlanApproval || engine.snapshot().pendingPlanApproval.revision === first.revision) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const second = engine.snapshot().pendingPlanApproval;
  assert.equal(engine.approvePlan(first.id, true), false);
  assert.equal(board.dispatched.length, 0);
  assert.equal(engine.approvePlan(second.id, true), true);
  const state = await run;
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.deepEqual(board.dispatched.map((entry) => entry.name), ["run_command", "report_plan_progress", "git_diff"]);
});

test("interruption invalidates a pending plan approval while preserving its plan for audit", async (t) => {
  const engine = new OrchestratorEngine({
    planner: provider([structured(plan()), structured({ type: "answer", answer: "The interruption is acknowledged." })]),
    executor: provider([]),
    toolbox: toolbox(),
    planApprovalMode: "review"
  });
  t.after(() => engine.cancel());
  const original = engine.submit("prepare a reviewed plan");
  const deadline = Date.now() + 2000;
  while (!engine.snapshot().pendingPlanApproval && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  const pending = engine.snapshot().pendingPlanApproval;
  assert.ok(pending, "the plan must be awaiting review");
  const artifactId = engine.snapshot().artifact.id;
  const audited = engine.submit("What does the plan cover?");
  assert.equal(engine.approvePlan(pending.id, true), false);
  const state = await audited;
  await original;
  assert.equal(state.artifact.id, artifactId);
  assert.equal(state.artifact.status, "paused");
  assert.equal(state.answer, "The interruption is acknowledged.");
});

test("replanning preserves every completed step field, verification and order", async (t) => {
  const board = toolbox();
  const planner = provider([
    structured(plan({ steps: [
      { id: "done", title: "Completed", description: "Keep this exact description", verification_commands: ["npm test"] },
      { id: "todo", title: "Remaining", description: "Old details" }
    ] })),
    structured(plan({ steps: [{ id: "todo", title: "Revised", description: "New details" }] })),
    structured({ type: "complete", summary: "done" })
  ]);
  const executor = provider([
    calls(call("check", "run_command", { command: "npm test" }), call("complete", "report_plan_progress", { step_id: "done", status: "completed" }), call("blocked", "report_plan_progress", { step_id: "todo", status: "blocked" })),
    calls(call("replan", "report_plan_progress", { step_id: "todo", status: "completed" }), call("diff", "git_diff", {})),
    { text: "finished", toolCalls: [] }
  ]);
  const engine = new OrchestratorEngine({ planner, executor, toolbox: board, reviewInterval: 20 });
  t.after(() => engine.cancel());
  autoApproveTools(engine);
  const state = await engine.submit("preserve completed work");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.deepEqual(state.artifact.steps.map((step) => step.id), ["done", "todo"]);
  assert.equal(state.artifact.steps[0].description, "Keep this exact description");
  assert.deepEqual(state.artifact.steps[0].verificationCommands, ["npm test"]);
});

test("escalation budget pauses with a visible reason instead of starting another Planner loop", async (t) => {
  let plannerCalls = 0;
  const engine = new OrchestratorEngine({
    planner: { async complete() { plannerCalls++; return structured(plan()); } },
    executor: provider([calls(call("unknown", "not_registered", {}))]),
    toolbox: toolbox(),
    maxEscalations: 0
  });
  t.after(() => engine.cancel());
  const state = await engine.submit("stop after first escalation");
  assert.equal(state.phase, "paused");
  assert.equal(state.uiPhase, "PAUSED");
  assert.equal(state.error.code, "ESCALATION_LIMIT");
  assert.equal(plannerCalls, 1);
});


test("terminal execution report reviews successful tools without another Executor call", async (t) => {
  let executorCalls = 0;
  const board = toolbox(async (_phase, name) => name === "run_command"
    ? { exitCode: 0, stdout: "passed", stderr: "" }
    : name === "git_diff" ? { diff: "+implemented" } : { ok: true });
  const engine = new OrchestratorEngine({
    planner: provider([structured(plan()), structured({ type: "complete", summary: "verified" })]),
    executor: { async complete() {
      assert.equal(++executorCalls, 1, "must not cold-start Executor to collect tool results");
      return {
        text: "Implementation and checks complete.", executionReport: { type: "execution_report" },
        toolCalls: [call("check", "run_command", { command: "npm test" }), call("done", "report_plan_progress", { step_id: "s1", status: "completed" })]
      };
    } },
    toolbox: board
  });
  t.after(() => engine.cancel());
  autoApproveTools(engine);
  const state = await engine.submit("implement");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(executorCalls, 1);
  assert.equal(state.diffCaptured, true);
  assert.equal(state.executionSummary, "Implementation and checks complete.");
  assert.deepEqual(board.dispatched.map(({ name }) => name), ["run_command", "report_plan_progress", "git_diff"]);
});

for (const scenario of ["failed check", "missing check", "incomplete step", "denied operation", "no tools"]) {
  test(`terminal execution report escalates ${scenario} without another Executor call`, async (t) => {
    let executorCalls = 0;
    let plannerCalls = 0;
    const board = toolbox(async (_phase, name) => name === "run_command"
      ? { exitCode: scenario === "failed check" ? 1 : 0, stdout: "check", stderr: "" }
      : name === "git_diff" ? { diff: "+implemented" } : { ok: true });
    const engine = new OrchestratorEngine({
      planner: { async complete(_system, messages) {
        if (++plannerCalls === 1) return structured(plan());
        assert.match(JSON.stringify(messages), /execution_report_incomplete/);
        throw new Error("Stopped after observing escalation");
      } },
      executor: { async complete() {
        assert.equal(++executorCalls, 1);
        return {
          text: "Done", executionReport: { type: "execution_report" },
          toolCalls: scenario === "no tools" ? [] : [
            ...(scenario === "missing check" ? [] : [call("check", "run_command", { command: "npm test" })]),
            ...(scenario === "incomplete step" ? [] : [call("done", "report_plan_progress", { step_id: "s1", status: "completed" })])
          ]
        };
      } }, toolbox: board
    });
    t.after(() => engine.cancel());
    if (scenario === "denied operation") engine.subscribe((state) => {
      if (state.pendingApproval) queueMicrotask(() => engine.approve(state.pendingApproval.id, false));
    });
    else autoApproveTools(engine);
    const state = await engine.submit("implement");
    assert.equal(executorCalls, 1);
    assert.equal(plannerCalls, 2);
    assert.equal(state.phase, "error");
    assert.equal(state.incident.reason, "execution_report_incomplete");
  });
}


test("Executor decision escalation takes precedence over accompanying tool calls", async (t) => {
  const board = toolbox();
  let plannerCalls = 0;
  const engine = new OrchestratorEngine({
    planner: { async complete(_system, messages) {
      if (++plannerCalls === 1) return structured(plan());
      assert.match(JSON.stringify(messages), /unresolved_design_branch/);
      throw new Error("Stopped after observing decision escalation");
    } },
    executor: provider([{
      text: JSON.stringify({ type: "escalate", reason: "Need a design decision" }),
      toolCalls: [call("must-not-run", "run_command", { command: "npm test" })]
    }]),
    toolbox: board
  });
  t.after(() => engine.cancel());
  const state = await engine.submit("implement");
  assert.equal(state.phase, "error");
  assert.equal(state.incident.reason, "unresolved_design_branch");
  assert.equal(board.dispatched.length, 0);
});


test("large review diffs keep one complete plan and a bounded recoverable preview", async (t) => {
  const request = "Implement the unique scheduler request.";
  const description = "Preserve this exact detailed plan requirement with quotes: \"ordered\".";
  const diff = "diff --git a/scheduler.py b/scheduler.py\n" + '+print("large diff")\n'.repeat(5000);
  let plannerCalls = 0;
  const engine = new OrchestratorEngine({
    planner: { async complete(_system, messages) {
      if (++plannerCalls === 1) return structured(plan({
        steps: [{ id: "s1", title: "Implement", description, verification_commands: ["npm test"] }]
      }));
      const input = messages[0].content;
      assert.equal(input.split(request).length - 1, 1, "request appears exactly once");
      assert.equal(input.split(JSON.stringify(description).slice(1, -1)).length - 1, 1, "plan description appears exactly once");
      assert.ok(JSON.stringify(messages).length < 16000, `review context was ${JSON.stringify(messages).length} chars`);
      const handoff = JSON.parse(input.split("Execution review data:\n")[1]);
      assert.equal(handoff.diffPreviewTruncated, true);
      assert.ok(handoff.diffPreview.length < 4100);
      assert.deepEqual(handoff.changedFiles, ["scheduler.py"]);
      assert.match(handoff.reviewInstruction, /read-only file, search and directory inspection/);
      assert.equal(engine.snapshot().diff, diff, "prompt compaction must not alter the full diff in state");
      return structured({ type: "complete", summary: "reviewed" });
    } },
    executor: provider([{
      text: "Done", executionReport: { type: "execution_report" },
      toolCalls: [call("check", "run_command", { command: "npm test" }), call("done", "report_plan_progress", { step_id: "s1", status: "completed" })]
    }]),
    toolbox: toolbox(async (_phase, name) => name === "run_command" ? { exitCode: 0, stdout: "passed" } : name === "git_diff" ? { diff } : { ok: true })
  });
  t.after(() => engine.cancel());
  autoApproveTools(engine);
  const state = await engine.submit(request);
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
});
