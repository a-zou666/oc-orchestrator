import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorEngine } from "./orchestrator-engine.js";

const READ = ["read_file", "grep", "list_dir"].map((name) => ({ name, input_schema: { type: "object" } }));
const EXEC = [...READ, ...["write_file", "run_command", "git_diff", "report_plan_progress"].map((tool) => ({ name: tool.name ?? tool, input_schema: { type: "object" } }))];
const structured = (value) => ({ text: JSON.stringify(value), toolCalls: [] });
const plan = { type: "plan", steps: [{ id: "s1", title: "Implement" }], verification_commands: ["npm test"], replan_triggers: ["Two failed checks"] };

function provider(script) {
  let index = 0;
  return { async complete(...args) { return script(index++, ...args); } };
}

function toolbox(dispatch) {
  return {
    definitions: (phase) => phase === "planning" ? READ : EXEC,
    async dispatch(phase, name, input, context) {
      if (name === "write_file" || name === "run_command") {
        const normalized = name === "write_file"
          ? { ...input, path: "C:\\repo\\src\\a.js" }
          : { ...input, cwd: "C:\\repo", timeout_ms: 120000 };
        const approved = await context.requestApproval({ id: context.toolCallId, name, input: normalized });
        if (!approved) return { denied: true, message: "Approval denied." };
      }
      if (dispatch) return dispatch(phase, name, input, context);
      return name === "git_diff" ? { diff: "" } : { ok: true };
    }
  };
}

function autoApprove(engine) {
  const seen = new Set();
  return engine.subscribe((state) => {
    if (!state.pendingApproval || seen.has(state.pendingApproval.id)) return;
    seen.add(state.pendingApproval.id);
    engine.approve(state.pendingApproval.id, true);
  });
}

test("Planner answers without invoking Executor and sees only read tools", { timeout: 3000 }, async () => {
  let tools;
  let guidance;
  let executions = 0;
  const engine = new OrchestratorEngine({
    planner: provider(async (_index, _system, _messages, schemas) => { guidance = _system; tools = schemas.map((tool) => tool.name); return structured({ type: "answer", answer: "Use a Set." }); }),
    executor: provider(async () => { executions++; return { text: "", toolCalls: [] }; }),
    toolbox: toolbox()
  });
  const state = await engine.submit("How do I remove duplicates?");
  assert.deepEqual(tools, ["read_file", "grep", "list_dir"]);
  assert.match(guidance, /reading files, searching text, and listing directories/);
  assert.match(guidance, /Do not modify files, execute project code, run builds or tests/);
  assert.doesNotMatch(guidance, /Never claim to edit files or run commands|Use only the supplied read_file/);
  assert.equal(executions, 0);
  assert.equal(state.phase, "complete");
  assert.equal(state.answer, "Use a Set.");
});

test("second failed planned check escalates and keeps Executor frozen while Planner reviews", { timeout: 3000 }, async (t) => {
  let plannerCalls = 0;
  let executorCalls = 0;
  const atPlanner = new Promise((resolve) => { globalThis.__coreEscalationSeen = resolve; });
  const gate = new Promise((resolve) => { globalThis.__coreEscalationGate = resolve; });
  const engine = new OrchestratorEngine({
    planner: provider(async () => {
      if (++plannerCalls === 1) return structured(plan);
      globalThis.__coreEscalationSeen();
      return gate;
    }),
    executor: provider(async () => ({ text: "", toolCalls: [{ id: `check-${++executorCalls}`, name: "run_command", input: { command: "npm test" } }] })),
    toolbox: toolbox(async (_phase, name) => name === "git_diff"
      ? { diff: "" }
      : { ok: false, exitCode: 1, output: "failed" }),
    onState: (state) => { if (state.pendingApproval) engine.approve(state.pendingApproval.id, true); }
  });
  t.after(() => { engine.cancel(); delete globalThis.__coreEscalationSeen; delete globalThis.__coreEscalationGate; });
  const run = engine.submit("Implement and verify");
  await atPlanner;
  const state = engine.snapshot();
  assert.equal(executorCalls, 2);
  assert.equal(state.phase, "planning");
  assert.equal(state.incident.reason, "verification_failed_twice");
  engine.cancel();
  globalThis.__coreEscalationGate({ text: JSON.stringify({ type: "answer", answer: "stale" }), toolCalls: [] });
  await run;
});

test("an interruption answer pauses, but never completes, the unfinished development task", { timeout: 3000 }, async (t) => {
  let firstExecutorResolve;
  let executorCalls = 0;
  const executorStarted = new Promise((resolve) => { globalThis.__coreExecutorStarted = resolve; });
  const planner = provider(async (index) => structured(index === 0 ? plan : { type: "answer", answer: "Interruption reviewed." }));
  const engine = new OrchestratorEngine({
    planner,
    executor: provider(async () => {
      executorCalls++;
      globalThis.__coreExecutorStarted();
      return new Promise((resolve) => { firstExecutorResolve = resolve; });
    }),
    toolbox: toolbox()
  });
  t.after(() => { engine.cancel(); delete globalThis.__coreExecutorStarted; });
  const first = engine.submit("Implement the feature");
  await executorStarted;
  const interrupted = await engine.submit("What does this status mean?");
  assert.equal(interrupted.answer, "Interruption reviewed.");
  assert.notEqual(interrupted.phase, "complete");
  assert.equal(interrupted.artifact.status, "paused");
  firstExecutorResolve({ text: "", toolCalls: [] });
  await first;
  assert.equal(executorCalls, 1);
});

test("approval is requested once with normalized input and denial is returned under the right tool id", { timeout: 3000 }, async () => {
  let observed;
  const engine = new OrchestratorEngine({
    planner: provider(async (index) => structured(index === 0 ? plan : { type: "complete", summary: "done" })),
    executor: provider(async (index, _system, messages) => index === 0
      ? { text: "", toolCalls: [{ id: "write-1", name: "write_file", input: { path: "a/../a.js", content: "x" } }] }
      : { text: JSON.stringify(messages.at(-1)), toolCalls: [] }),
    toolbox: toolbox(),
    onState: (state) => {
      if (state.pendingApproval) {
        observed = state.pendingApproval;
        engine.approve(state.pendingApproval.id, false);
      }
    }
  });
  const state = await engine.submit("Write a file");
  assert.equal(observed.toolCallId, "write-1");
  assert.equal(observed.input.path, "C:\\repo\\src\\a.js");
  assert.equal(state.phase, "error", "denied write cannot satisfy the unfinished implementation gates");
});
