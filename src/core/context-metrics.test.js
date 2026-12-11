import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorEngine } from "./orchestrator-engine.js";

const structured = (value, usage) => ({ text: JSON.stringify(value), toolCalls: [], usage });
const plan = { type: "plan", steps: [{ id: "s1", title: "Implement" }], verification_commands: ["npm test"], replan_triggers: ["failure"] };
const tools = [{ name: "read_file" }, { name: "grep" }, { name: "list_dir" }];
const board = { definitions: () => tools, async dispatch() { return { output: "x".repeat(4900) }; } };

test("context metrics measure the full Planner request and shared state, with isolated actual usage", async () => {
  let engine;
  let captured;
  engine = new OrchestratorEngine({
    planner: { async complete(system, messages, definitions) {
      captured = { system, messages, tools: definitions };
      const metrics = engine.snapshot().contextMetrics;
      assert.equal(metrics.planner.characters, JSON.stringify(captured).length);
      assert.equal(metrics.planner.estimatedTokens, Math.ceil(JSON.stringify(captured).length / 4));
      assert.equal(metrics.planner.actualTokens, null);
      return structured({ type: "answer", answer: "42" }, { input_tokens: 123, output_tokens: 4 });
    } }, executor: { async complete() { throw new Error("Unexpected Executor"); } }, toolbox: board
  });
  const state = await engine.submit("What is 6 times 7?");
  assert.equal(state.phase, "complete");
  assert.equal(state.contextMetrics.planner.actualTokens, 123);
  assert.equal(state.contextMetrics.planner.actualTokenScope, "last_provider_completion");
  assert.equal(state.contextMetrics.executor.characters, 0);
  const shared = JSON.stringify({ artifact: state.artifact, handoff: state.handoff,
    userMessages: state.userMessages, sessionContext: state.sessionContext });
  assert.equal(state.contextMetrics.shared.characters, shared.length);
  assert.equal(state.contextMetrics.shared.actualTokens, null);
  assert.equal(state.contextMetrics.shared.ratio, shared.length / 40000);
  state.contextMetrics.planner.characters = 0;
  assert.equal(engine.snapshot().contextMetrics.planner.characters, JSON.stringify(captured).length);
});

test("tool batch growth crosses the real Executor window threshold then drops after counted pruning", async () => {
  const states = [];
  let plannerCalls = 0;
  let executorCalls = 0;
  let unblock;
  let entered;
  const secondExecutor = new Promise((resolve) => { entered = resolve; });
  const engine = new OrchestratorEngine({
    planner: { async complete() { return structured(plannerCalls++ === 0 ? plan : { type: "continue", summary: "Proceed" }); } },
    executor: { async complete() {
      if (executorCalls++ === 0) return { text: "", toolCalls: Array.from({ length: 9 }, (_, i) => ({ id: `read-${i}`, name: "read_file", input: { path: "file.txt" } })) };
      entered();
      return new Promise((resolve) => { unblock = resolve; });
    } }, toolbox: board, reviewInterval: 20, maxRounds: 12,
    onState: (state) => states.push(state)
  });
  const run = engine.submit("Implement");
  await secondExecutor;
  const grown = states.find((state) => state.contextMetrics.executor.windowCharacters > 40000 && state.contextMetrics.executor.pruneCount === 0);
  assert.ok(grown, "the last complete tool batch is visible before pruning");
  const pruned = states.find((state) => state.contextMetrics.executor.pruneCount === 1);
  assert.ok(pruned);
  assert.ok(pruned.contextMetrics.executor.windowCharacters < grown.contextMetrics.executor.windowCharacters);
  assert.equal(pruned.contextMetrics.executor.windowLimitCharacters, 40000);
  assert.equal(pruned.contextMetrics.executor.actualTokens, null);
  assert.equal(engine.snapshot().contextMetrics.executor.pruneCount, 1);
  engine.cancel();
  unblock(structured({ type: "execution_report" }));
  await run;
});

test("new request invalidates the previous local actual token measurement", async () => {
  let count = 0;
  let engine;
  engine = new OrchestratorEngine({
    planner: { async complete() {
      assert.equal(engine.snapshot().contextMetrics.planner.actualTokens, null);
      return structured({ type: "answer", answer: `answer ${++count}` }, { input_tokens: count * 10 });
    } }, executor: { async complete() { throw new Error("Unexpected Executor"); } }, toolbox: board
  });
  await engine.submit("First");
  const state = await engine.submit("Second");
  assert.equal(state.contextMetrics.planner.actualTokens, 20);
  assert.equal(state.contextMetrics.executor.pruneCount, 0);
});

test("cancel from context usage broadcast cannot dispatch stale provider tools", async () => {
  let engine;
  let dispatched = 0;
  engine = new OrchestratorEngine({
    planner: { async complete() { return { text: "", usage: { input_tokens: 7 }, toolCalls: [{ id: "read", name: "read_file", input: { path: "file" } }] }; } },
    executor: { async complete() { throw new Error("Unexpected Executor"); } },
    toolbox: { definitions: () => tools, async dispatch() { dispatched++; return {}; } },
    onState: (state) => { if (state.contextMetrics.planner.actualTokens === 7 && state.phase === "planning") engine.cancel(); }
  });
  await engine.submit("Inspect");
  assert.equal(dispatched, 0);
  assert.equal(engine.snapshot().phase, "idle");
});
