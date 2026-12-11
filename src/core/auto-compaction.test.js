import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorEngine } from "./orchestrator-engine.js";
import { compactInteractionHistory, foldToolTranscript } from "./context.js";
const provider = { async complete() { return { text: JSON.stringify({type: "answer", answer: "ok"}), toolCalls: [] }; } };
const make = (options = {}) => new OrchestratorEngine({ planner: provider, executor: provider,
  toolbox: { definitions() { return []; }, async dispatch() { throw new Error("unexpected"); } }, ...options });
const history = () => [{ role: "user", content: "Original goal and ALL constraints" },
  ...Array.from({length: 18}, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}:` + "old history ".repeat(800) }))];
const transcript = () => [{role: "user", content: "Original goal and ALL constraints"},
  ...Array.from({length: 8}, (_, i) => [{role: "assistant", content: `round ${i}`, toolCalls: [{id: `t${i}`, name: "read_file", input: {}}]},
    {role: "tool", toolCallId: `t${i}`, name: "read_file", content: "raw output ".repeat(900)}]).flat()];

test("manual compaction folds all three scopes, retains locked plan/checks/diff/errors and recent verbatim turns", () => {
  const engine = make({ autoCompactEnabled: false, recentInteractionRounds: 2 });
  const messages = history();
  engine.state = { ...engine.state, request: messages[0].content, originalRequest: messages[0].content,
    userMessages: messages.filter(m => m.role === "user").map(m => m.content), sessionContext: messages,
    artifact: { steps: [{id: "locked", status: "completed", locked: true, title: "Never reopen"}] },
    checks: [{command: "npm test", status: "passed", latest: "17 passed"}],
    diffDigest: "src/a.js +3 -1", failureHistory: [{summary: "error A"}, {summary: "error B"}] };
  for (const role of ["planner", "executor"]) {
    engine._trackContext(role, "system", transcript(), [], false, () => JSON.stringify({
      goal: engine.state.originalRequest, plan: engine.state.artifact, checks: engine.state.checks,
      diff: engine.state.diffDigest, errors: engine.state.failureHistory, history: engine.state.sessionContext }));
  }
  const before = engine.snapshot();
  const after = engine.compress();
  for (const scope of ["shared", "planner", "executor"]) {
    assert.equal(after.contextMetrics[scope].compactionCount, 1);
    assert.ok(after.contextMetrics[scope].characters < before.contextMetrics[scope].characters);
    const cp = after.compactionCheckpoints.find(cp => cp.scope === scope);
    assert.ok(cp.savedTokens > 0);
    assert.ok(cp.compactedAt);
  }
  assert.deepEqual(after.artifact, before.artifact);
  assert.deepEqual(after.checks, before.checks);
  assert.deepEqual(after.failureHistory, before.failureHistory);
  assert.equal(after.diffDigest, before.diffDigest);
  assert.deepEqual(after.sessionContext.slice(-4), messages.slice(-4));
  assert.deepEqual(after.sessionContext[0], messages[0]);
  for (const role of ["planner", "executor"]) {
    const content = engine.contextFrames[role].messages[0].content;
    assert.match(content, /Original goal and ALL constraints/);
    assert.match(content, /Never reopen/);
    assert.match(content, /error A/);
    assert.deepEqual(engine.contextFrames[role].messages.slice(-4), transcript().slice(-4));
  }
});

test("automatic compaction obeys enabled flag and configured threshold for shared and both locals", () => {
  const engine = make({contextWindowTokens: 2000, recentInteractionRounds: 1});
  engine.state.sessionContext = history();
  engine.state.originalRequest = history()[0].content;
  for (const scope of ["planner", "executor"]) engine._trackContext(scope, "system", transcript(), [], false);
  engine.autoCompactEnabled = false;
  engine._maybeAutoCompact(null, engine.generation);
  assert.equal(engine.snapshot().compactionCheckpoints.length, 0);
  engine.autoCompactEnabled = true;
  engine._maybeAutoCompact(null, engine.generation);
  for (const scope of ["shared", "planner", "executor"]) assert.equal(engine.snapshot().contextMetrics[scope].compactionCount, 1);
});

test("uncompressible mandatory context is never truncated or reported as a successful compaction", () => {
  const engine = make({ contextWindowTokens: 1 });
  const raw = [{role: "user", content: "Mandatory original goal ".repeat(1000)}];
  engine._trackContext("planner", "system", raw, [], false);
  engine.compress();
  assert.equal(engine.snapshot().contextMetrics.planner.compactionCount, 0);
  assert.equal(raw[0].content, "Mandatory original goal ".repeat(1000));
  assert.equal(engine.snapshot().compactionCheckpoints.length, 0);
});

test("history and transcript folding preserve exact recent turns including large tool output", () => {
  const h = history();
  const compact = compactInteractionHistory(h, h[0].content, 2);
  assert.deepEqual(compact.messages.slice(-4), h.slice(-4));
  const t = transcript();
  const folded = foldToolTranscript(t, 2);
  assert.deepEqual(folded.messages.slice(-4), t.slice(-4));
  assert.equal(folded.archive.archivedRounds, 6);
});

test("finishing a real request triggers shared compression when the final answer crosses the threshold", async () => {
  const answer = "final answer ".repeat(600);
  const engine = make({ contextWindowTokens: 3000, recentInteractionRounds: 1,
    planner: { async complete() { return {text: JSON.stringify({type: "answer", answer}), toolCalls: []}; } } });
  engine.state.sessionContext = Array.from({length: 4}, (_, i) => ({role: i % 2 ? "assistant" : "user", content: `${i}:` + "h".repeat(1000)}));
  const result = await engine.submit("New goal");
  assert.equal(result.phase, "complete");
  assert.equal(result.contextMetrics.shared.compactionCount, 1);
  assert.equal(result.sessionContext.at(-1).content, answer);
  assert.equal(result.sessionContext[0].content, "New goal");
  const cp = result.compactionCheckpoints.find(cp => cp.scope === "shared");
  assert.ok(cp.beforeTokens > 3000 * 0.75);
  assert.ok(cp.savedTokens > 0);
});

test("manual compression while waiting for plan approval completes immediately without authorizing execution", async () => {
  let resolveApproval;
  const waiting = new Promise(resolve => { resolveApproval = resolve; });
  let executions = 0;
  const engine = make({ autoCompactEnabled: false, recentInteractionRounds: 1, planApprovalMode: "review",
    planner: { async complete() { return {text: JSON.stringify({type: "plan", steps: [{id: "s1", title: "Keep approval"}],
      verification_commands: ["npm test"], replan_triggers: ["failure"]}), toolCalls: []}; } },
    executor: { async complete() { executions++; throw new Error("must not run"); } },
    onState: state => { if (state.phase === "awaiting_plan_approval" && state.pendingPlanApproval) resolveApproval(); } });
  engine.state.sessionContext = history();
  const run = engine.submit("Goal that requires review");
  await waiting;
  const approval = engine.snapshot().pendingPlanApproval;
  const compressed = engine.compress();
  assert.equal(compressed.phase, "awaiting_plan_approval");
  assert.equal(compressed.contextMetrics.compactionPending, false);
  assert.equal(compressed.contextMetrics.shared.compactionCount, 1);
  assert.equal(compressed.contextMetrics.planner.compactionCount, 1);
  assert.deepEqual(compressed.pendingPlanApproval, approval);
  assert.equal(executions, 0);
  engine.cancel();
  await run;
});

test("successful retry clears unresolved failure evidence for that tool identity", () => {
  const engine = make();
  engine._recordToolOutput("read_file", {ok: false, error: "first failure"}, engine.generation, {path: "a"});
  engine._recordToolOutput("read_file", {ok: false, error: "second failure"}, engine.generation, {path: "b"});
  assert.equal(JSON.parse(engine._compactHandoff("test")).failures.length, 2);
  engine._recordToolOutput("read_file", {ok: true, output: "recovered"}, engine.generation, {path: "a"});
  const failures = JSON.parse(engine._compactHandoff("test")).failures;
  assert.equal(failures.length, 1);
  assert.match(failures[0].summary, /second failure/);
});

test("repeated original goal in recent user turns is preserved at its original position", () => {
  const messages = ["goal", "old".repeat(1000), "goal", "latest"];
  const compact = compactInteractionHistory(messages, "goal", 1);
  assert.deepEqual(compact.messages, ["goal", "goal", "latest"]);
});
