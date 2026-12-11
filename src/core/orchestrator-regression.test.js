import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { OrchestratorEngine } from "./orchestrator-engine.js";

const test = (name, callback) => nodeTest(name, { timeout: 10000 }, callback);

// ---------------------------------------------------------------------------
// Scripted fixtures. Everything below drives the engine only through its
// public surface: submit / snapshot / subscribe / approve / cancel.
// ---------------------------------------------------------------------------

const READ_TOOLS = ["read_file", "grep", "list_dir"].map((name) => ({
  name,
  input_schema: { type: "object" }
}));
const EXEC_TOOLS = [
  ...READ_TOOLS.map((tool) => tool.name),
  "write_file",
  "run_command",
  "report_plan_progress",
  "git_diff"
].map((name) => ({ name, input_schema: { type: "object" } }));

function normalizedArgsFor(name, input) {
  if (name === "write_file") {
    return {
      path: "C:\\repo\\" + String(input.path ?? "a.js").replace(/^.*[\\/]/, ""),
      content: input.content ?? ""
    };
  }
  if (name === "run_command") {
    return { command: input.command ?? "", timeout_ms: input.timeout_ms ?? 120000 };
  }
  return { ...input };
}

function makeToolbox(dispatch, { approval = true } = {}) {
  return {
    definitions(phase) {
      return phase === "planning" ? READ_TOOLS : EXEC_TOOLS;
    },
    async dispatch(phase, name, input, context) {
      // The trusted tools layer normalizes paths/defaults, then requests the
      // one-shot approval the engine binds to call id / input / generation.
      if (approval && /(?:write|shell|command|exec|run_test|run_build)/i.test(name)) {
        const approved = await context.requestApproval({
          id: context.toolCallId,
          name,
          generation: context.generation,
          input: normalizedArgsFor(name, input)
        });
        if (approved !== true) return { denied: true, code: "APPROVAL_REJECTED", name };
      }
      return dispatch(phase, name, input, context);
    }
  };
}

const call = (id, name, input) => ({ id, name, input });
const reply = (text, toolCalls = []) => ({ text, toolCalls });
const encoded = (value) => JSON.stringify(value);

function planReply({
  steps = [{ id: "s1", title: "Implement the change", status: "pending" }],
  verification = ["npm test"],
  replan = ["The verification command fails twice"]
} = {}) {
  return reply(encoded({
    type: "plan",
    steps,
    verification_commands: verification,
    replan_triggers: replan
  }));
}

const answerReply = (answer) => reply(encoded({ type: "answer", answer }));
const completeReply = (summary) => reply(encoded({ type: "complete", summary }));
const continueReply = (summary) => reply(encoded({ type: "continue", summary }));

function scripted(script) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async complete(system, messages, tools) {
      const snapshot = JSON.parse(JSON.stringify(messages));
      const context = { system, messages: snapshot, tools };
      calls.push({ index, ...context });
      let entry = typeof script === "function"
        ? script(index, context)
        : script[Math.min(index, script.length - 1)];
      if (typeof entry === "function") entry = entry(index, context);
      index += 1;
      return entry;
    }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function recordStates(engine) {
  const states = [];
  engine.subscribe((state) => states.push(state));
  return states;
}

function autoApprove(engine, onRequest) {
  const handled = new Set();
  return engine.subscribe((state) => {
    const pending = state.pendingApproval;
    if (!pending || handled.has(pending.id)) return;
    handled.add(pending.id);
    if (onRequest) onRequest(pending);
    engine.approve(pending.id, true);
  });
}

async function waitUntil(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function approvalText(approval) {
  return JSON.stringify(approval ?? {});
}

// ---------------------------------------------------------------------------
// Public surface regression
// ---------------------------------------------------------------------------

test("submit / snapshot / subscribe / approve / cancel remain the public surface", async () => {
  const planner = scripted([answerReply("Use a Set.")]);
  const engine = new OrchestratorEngine({
    planner,
    executor: scripted([]),
    toolbox: makeToolbox(async () => ({ ok: true }))
  });

  const seen = [];
  const unsubscribe = engine.subscribe((state) => seen.push(state.phase));
  assert.equal(engine.snapshot().phase, "idle");
  assert.equal(engine.approve("unknown-id", true), false);

  const state = await engine.submit("How do I remove duplicates?");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.answer, "Use a Set.");
  assert.ok(seen.includes("planning"));
  assert.ok(seen.includes("complete"));
  unsubscribe();
  assert.equal(engine.cancel().phase, "idle");
});

// ---------------------------------------------------------------------------
// normalizeCommand: trim + CRLF folding only
// ---------------------------------------------------------------------------

test("verification identity trims and folds CRLF while keeping quotes, repeated spaces and newlines", async () => {
  const planned = 'printf "a  b"\r\necho done';
  const executed = 'printf "a  b"\necho done';
  const planner = scripted([planReply({ verification: [planned] }), completeReply("verified")]);
  const executor = scripted([
    reply("", [
      call("v-norm", "run_command", { command: executed }),
      call("p-norm", "report_plan_progress", { step_id: "s1", status: "completed" }),
      call("d-norm", "git_diff", {})
    ]),
    reply("checks complete", [])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") return { ok: true, exitCode: 0, stdout: "a  b" };
      if (name === "git_diff") return { ok: true, diff: "diff --git a/x b/x\n+1\n" };
      return { ok: true };
    })
  });
  autoApprove(engine);

  const state = await engine.submit("verify normalization");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.checks.length, 1, "CRLF-only difference must still identify the planned check");
  assert.equal(state.checks[0].status, "passed");
});

test("repeated spaces and quotes are significant: a spacing-variant command is not the planned check", async () => {
  const planner = scripted([
    planReply({ verification: ['echo "a  b"'] }),
    answerReply("escalation reviewed")
  ]);
  const executor = scripted([
    reply("", [call("v-space", "run_command", { command: 'echo "a b"' })])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async () => ({ ok: false, exitCode: 1, stdout: "boom" })),
    maxRounds: 4
  });
  autoApprove(engine);
  const states = recordStates(engine);

  const state = await engine.submit("spacing matters");
  assert.ok(
    states.some((item) => item.phase === "escalated"),
    "collapsing repeated spaces would misclassify this as the planned check"
  );
  assert.ok(
    !state.checks.some((check) => check.command === 'echo "a b"'),
    "the spacing variant must never be recorded as the planned verification"
  );
});

// ---------------------------------------------------------------------------
// Independent command failure accumulation
// ---------------------------------------------------------------------------

test("each planned command accumulates its own consecutive failures; other checks and reads do not reset it", async () => {
  const planner = scripted([
    planReply({ verification: ["check-A", "check-B"] }),
    answerReply("escalation reviewed")
  ]);
  const executor = scripted([
    reply("", [call("a1", "run_command", { command: "check-A" })]),
    reply("", [call("b1", "run_command", { command: "check-B" })]),
    reply("", [call("r1", "read_file", { path: "README.md" })]),
    reply("", [call("a2", "run_command", { command: "check-A" })])
  ]);
  let escalated;
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") return { ok: false, exitCode: 1, stdout: "failing" };
      return { ok: true, content: "read" };
    }),
    onState: (state) => { if (state.phase === "escalated") escalated = state; },
    maxRounds: 6
  });
  autoApprove(engine);

  await engine.submit("independent failures");
  assert.ok(escalated, "the second failure of A must escalate even though B and a read ran in between");
  const a = escalated.checks.find((check) => check.command === "check-A");
  const b = escalated.checks.find((check) => check.command === "check-B");
  assert.equal(b.consecutiveFailures, 1);
  assert.equal(a.consecutiveFailures, 2);
});

test("a successful run of the same command resets only that command's failure counter", async () => {
  const planner = scripted([
    planReply({ verification: ["check-A"] }),
    answerReply("escalation reviewed")
  ]);
  const executor = scripted([
    reply("", [call("a1", "run_command", { command: "check-A" })]),
    reply("", [call("a-ok", "run_command", { command: "check-A" })]),
    reply("", [call("a2", "run_command", { command: "check-A" })]),
    reply("", [call("a3", "run_command", { command: "check-A" })])
  ]);
  let dispatches = 0;
  let escalated = false;
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") {
        dispatches += 1;
        const passed = dispatches === 2;
        return { ok: passed, exitCode: passed ? 0 : 1, stdout: passed ? "pass" : "fail" };
      }
      return { ok: true };
    }),
    onState: (state) => { if (state.phase === "escalated") escalated = true; },
    maxRounds: 8
  });
  autoApprove(engine);

  await engine.submit("reset check");
  assert.equal(dispatches, 4);
  assert.equal(escalated, true, "only the third failure escalates after the success reset the counter");
});

// ---------------------------------------------------------------------------
// Denied tool result shape
// ---------------------------------------------------------------------------

test("a denied tool call is reported back with toolCallId and isError", async () => {
  let deniedMessages = [];
  const planner = scripted([planReply(), completeReply("done")]);
  const executor = scripted([
    reply("", [call("deny-1", "write_file", { path: "src/a.js", content: "x" })]),
    (_index, context) => {
      deniedMessages = context.messages.filter(
        (message) => message.role === "tool" &&
          (message.toolCallId === "deny-1" || message.tool_call_id === "deny-1")
      );
      return reply("done", []);
    }
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name, _input, context) => {
      if (name === "write_file") {
        const approved = await context.requestApproval({
          id: context.toolCallId,
          name,
          generation: context.generation,
          input: { path: "C:\\repo\\src\\a.js", content: "x" }
        });
        if (approved !== true) {
          return { approved: false, executed: false, denied: true, code: "APPROVAL_REJECTED", name };
        }
      }
      return { ok: true };
    }, { approval: false }),
    onState: (state) => {
      if (state.pendingApproval) engine.approve(state.pendingApproval.id, false);
    }
  });

  await engine.submit("denial test");
  assert.equal(deniedMessages.length, 1);
  assert.equal(deniedMessages[0].toolCallId, "deny-1");
  assert.equal(deniedMessages[0].isError, true, "a denial must be an explicit error tool result");
});

// ---------------------------------------------------------------------------
// Normalized, once-only, generation-bound approval
// ---------------------------------------------------------------------------

test("approval uses normalized args, binds call id and generation, and is requested once", async () => {
  const approvals = [];
  const planner = scripted([planReply(), completeReply("done")]);
  const executor = scripted([
    reply("", [call("write-7", "write_file", { path: "src/../src/a.js" })]),
    reply("done", [])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name, _input, context) => {
      if (name === "write_file") {
        const args = { path: "C:\\repo\\src\\a.js", content: "", timeout_ms: 120000 };
        const approved = await context.requestApproval({ id: context.toolCallId, name, generation: context.generation, input: args });
        if (approved !== true) return { denied: true };
      }
      return { ok: true };
    }, { approval: false }),
    onState: (state) => {
      if (state.pendingApproval) {
        approvals.push(state.pendingApproval);
        engine.approve(state.pendingApproval.id, true);
      }
    }
  });

  const state = await engine.submit("approval test");
  assert.equal(approvals.length, 1, "approval must be requested exactly once per tool call");
  const pending = approvals[0];
  assert.ok(approvalText(pending).includes("write-7"), "approval must carry the originating call id");
  assert.ok(approvalText(pending).includes("C:\\\\repo\\\\src\\\\a.js"), "approval must carry the normalized absolute path");
  assert.ok(!approvalText(pending).includes("src/../src/a.js"), "raw tool input must never be pre-approved");
  assert.equal(pending.generation, state.generation);
});

test("approval rejects a mismatched call id or altered normalized input before any side effect", async () => {
  let writes = 0;
  let approvalRequests = 0;
  const planner = scripted([planReply(), planReply()]);
  const executor = scripted([
    reply("", [call("write-bound", "write_file", { path: "a.js", content: "x" })]),
    reply("", [])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name, input, context) => {
      if (name === "write_file") {
        approvalRequests++;
        await context.requestApproval({
          id: "different-call",
          name,
          generation: context.generation,
          input: { ...input, path: "C:\\repo\\a.js" }
        });
        writes++;
      }
      return { ok: true };
    }, { approval: false }),
    maxRounds: 6
  });
  const state = await engine.submit("bind approval");
  assert.equal(approvalRequests, 1);
  assert.equal(writes, 0);
  assert.equal(state.pendingApproval, null, "mismatched identity must be rejected before prompting");
});

test("a later session turn retains only compact user and answer context", async () => {
  let executorCalls = 0;
  const planner = scripted((index, context) => {
    if (index === 1) {
      const prompt = JSON.stringify(context.messages);
      assert.ok(prompt.includes("first question"));
      assert.ok(prompt.includes("first answer"));
      assert.ok(!prompt.includes("RAW_TOOL_NOISE"));
    }
    return answerReply(index === 0 ? "first answer" : "second answer");
  });
  const engine = new OrchestratorEngine({
    planner,
    executor: scripted(() => { executorCalls++; return reply("", []); }),
    toolbox: makeToolbox(async () => ({ content: "RAW_TOOL_NOISE" }))
  });
  await engine.submit("first question");
  const state = await engine.submit("second question");
  assert.equal(state.answer, "second answer");
  assert.equal(executorCalls, 0);
  assert.deepEqual(state.sessionContext.map(({ role }) => role), ["user", "assistant", "user", "assistant"]);
});

test("cancel and interruption invalidate pending approvals and stale generations", async () => {
  const planner = scripted([planReply(), answerReply("audited")]);
  const executor = scripted([
    reply("", [call("w-stale", "write_file", { path: "a.js", content: "x" })]),
    reply("done", [])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name, input, context) => {
      if (name === "write_file") {
        const approved = await context.requestApproval({ id: context.toolCallId, name, generation: context.generation, input });
        if (approved !== true) return { denied: true };
      }
      return { ok: true };
    }, { approval: false })
  });

  const first = engine.submit("first run");
  await waitUntil(() => Boolean(engine.snapshot().pendingApproval));
  const stale = engine.snapshot().pendingApproval;
  await engine.submit("interrupt the run");
  assert.equal(engine.approve(stale.id, true), false, "a stale approval cannot be approved");
  await first;

  const cancelled = engine.cancel();
  assert.equal(cancelled.phase, "idle");
  assert.equal(cancelled.pendingApproval, null);
});

// ---------------------------------------------------------------------------
// Escalation / audit answers cannot finish unfinished work
// ---------------------------------------------------------------------------

test("an answer returned during escalation is handed back to Planner instead of completing unfinished work", async () => {
  const planner = scripted((index) => {
    if (index === 0) {
      return planReply({
        steps: [
          { id: "s1", title: "Work", status: "pending" },
          { id: "s2", title: "More work", status: "pending" }
        ]
      });
    }
    if (index === 1) return answerReply("try harder");
    if (index === 2) {
      return planReply({
        steps: [
          { id: "s1", title: "Work", status: "completed" },
          { id: "s2", title: "More work", status: "completed" }
        ]
      });
    }
    return completeReply("done");
  });
  const executor = scripted((index) => {
    if (index === 0) return reply("", [call("bad", "run_command", { command: "unplanned-fail" })]);
    if (index === 1) {
      return reply("", [
        call("s1-done", "report_plan_progress", { step_id: "s1", status: "completed" }),
        call("s2-done", "report_plan_progress", { step_id: "s2", status: "completed" }),
        call("pass", "run_command", { command: "npm test" }),
        call("diff", "git_diff", {})
      ]);
    }
    return reply("ready", []);
  });
  let escalated;
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name, input) => {
      if (name === "run_command") {
        const failing = input.command === "unplanned-fail";
        return { ok: !failing, exitCode: failing ? 1 : 0 };
      }
      if (name === "git_diff") return { ok: true, diff: "diff --git a/x b/x\n+1\n" };
      return { ok: true };
    }),
    onState: (state) => { if (state.phase === "escalated") escalated = state; },
    maxRounds: 14
  });
  autoApprove(engine);
  const states = recordStates(engine);

  const state = await engine.submit("escalation answer");
  assert.ok(escalated, "the unplanned command failure must escalate");
  assert.ok(planner.calls.length >= 3, "the escalation answer must trigger another Planner pass");
  assert.ok(
    !states.some((item) => item.phase === "complete" && item.answer === "try harder"),
    "an escalation answer must not complete an unfinished plan"
  );
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
});

test("an answer during interruption audit cannot complete unfinished plan work", async () => {
  const gate = deferred();
  const planner = scripted((index) => {
    if (index === 0) return planReply({ steps: [{ id: "s1", title: "Work", status: "pending" }] });
    return answerReply("audit note");
  });
  const executor = scripted(() => gate.promise);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async () => ({ ok: true })),
    maxRounds: 5
  });
  const states = recordStates(engine);

  const first = engine.submit("original request");
  await waitUntil(() => executor.calls.length === 1);
  const interrupted = await engine.submit("new user message");
  gate.resolve({ text: "", toolCalls: [] });
  await first;

  assert.ok(planner.calls.length >= 2, "the interruption must be audited by Planner");
  assert.ok(
    !states.some((item) => item.phase === "complete" && item.answer === "audit note"),
    "an audit answer must not finish an unfinished plan"
  );
  assert.notEqual(interrupted.phase, "complete");
});

// ---------------------------------------------------------------------------
// Incident retains the two most recent failures
// ---------------------------------------------------------------------------

test("escalation incident keeps the two most recent compact failure summaries", async () => {
  let dispatch = 0;
  let escalated;
  const planner = scripted([
    planReply({ verification: ["npm test"] }),
    answerReply("reviewed")
  ]);
  const executor = scripted([
    reply("", [call("f1", "run_command", { command: "npm test" })]),
    reply("", [call("f2", "run_command", { command: "npm test" })])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") {
        dispatch += 1;
        return {
          ok: false,
          exitCode: 1,
          stdout: dispatch === 1 ? "FAIL_ONE" : "FAIL_TWO"
        };
      }
      return { ok: true };
    }),
    onState: (state) => { if (state.phase === "escalated") escalated = state; },
    maxRounds: 6
  });
  autoApprove(engine);

  await engine.submit("incident failures");
  assert.ok(escalated);
  const failures = escalated.incident?.failures
    ?? escalated.incident?.recentFailures
    ?? escalated.incident?.failureHistory
    ?? escalated.incident?.handoff?.failures
    ?? escalated.failureHistory;
  assert.ok(Array.isArray(failures), "incident must carry a failures array");
  assert.equal(failures.length, 2);
  const text = JSON.stringify(failures);
  assert.ok(text.includes("FAIL_ONE"), "older failure must be retained");
  assert.ok(text.includes("FAIL_TWO"), "newest failure must be retained");
});

// ---------------------------------------------------------------------------
// Completion gates: steps / checks / diff
// ---------------------------------------------------------------------------

async function completionScenario({ markStep, runCheck, captureDiff }) {
  const planner = scripted([
    planReply({
      steps: [{ id: "s1", title: "Work", status: "pending" }],
      verification: ["npm test"]
    }),
    completeReply("all gates passed"),
    answerReply("stop")
  ]);
  const executor = scripted((index) => {
    if (index !== 0) return reply("ready for review", []);
    const calls = [];
    if (markStep) calls.push(call("p1", "report_plan_progress", { step_id: "s1", status: "completed" }));
    if (runCheck) calls.push(call("c1", "run_command", { command: "npm test" }));
    if (captureDiff) calls.push(call("d1", "git_diff", {}));
    return reply("", calls);
  });
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") return { ok: true, exitCode: 0 };
      if (name === "git_diff") return captureDiff
        ? { ok: true, diff: "diff --git a/x b/x\n+1\n" }
        : { ok: true };
      return { ok: true };
    }),
    maxRounds: 8
  });
  autoApprove(engine);
  const states = recordStates(engine);
  const state = await engine.submit("completion gates");
  return { state, states };
}

function completedWith(states) {
  return states.some((item) => item.phase === "complete" && item.answer === "all gates passed");
}

test("completion requires all steps, all checks and a captured diff", async () => {
  const missingStep = await completionScenario({ markStep: false, runCheck: true, captureDiff: true });
  assert.equal(completedWith(missingStep.states), false, "unfinished steps must block completion");

  const missingCheck = await completionScenario({ markStep: true, runCheck: false, captureDiff: true });
  assert.equal(completedWith(missingCheck.states), false, "missing verification must block completion");

  const missingDiff = await completionScenario({ markStep: true, runCheck: true, captureDiff: false });
  assert.equal(completedWith(missingDiff.states), false, "uncaptured diff must block completion");

  const allGates = await completionScenario({ markStep: true, runCheck: true, captureDiff: true });
  assert.equal(allGates.state.phase, "complete", "all gates met must allow completion");
  assert.equal(completedWith(allGates.states), true);
});

test("a planned verification command invalidates a diff captured before it", async () => {
  let plannerCalls = 0;
  let executorCalls = 0;
  let diffCalls = 0;
  const engine = new OrchestratorEngine({
    planner: scripted(() => {
      plannerCalls += 1;
      return plannerCalls === 1
        ? planReply({ steps: [{ id: "s1", title: "Work" }], verification: ["npm test"] })
        : completeReply("done");
    }),
    executor: scripted(() => {
      executorCalls += 1;
      if (executorCalls === 1) return reply("", [call("diff-before", "git_diff", {})]);
      if (executorCalls === 2) return reply("", [
            call("check-after", "run_command", { command: "npm test" }),
            call("progress", "report_plan_progress", { step_id: "s1", status: "completed" }),
          ]);
      return reply("Execution steps complete", []);
    }),
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "git_diff") {
        diffCalls++;
        return { ok: true, diff: `diff --git a/x b/x\n+${diffCalls}\n` };
      }
      return { ok: true, exitCode: 0 };
    }),
  });
  autoApprove(engine);
  const state = await engine.submit("run test after diff");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(diffCalls, 2, "a check after the earlier diff requires a fresh capture");
  assert.match(state.diff, /\+2/);
});

// ---------------------------------------------------------------------------
// Batch compaction: no orphan tool messages, no raw tool noise
// ---------------------------------------------------------------------------

test("compaction happens after the whole tool-call batch with no orphans or raw tool noise", async () => {
  const NOISE_HEAD = "RAW_HEAD_MARKER_9F3A";
  // Always replan on review so the Executor keeps running after the batch.
  const planner = scripted(() => planReply());
  const executor = scripted([
    reply("", Array.from({ length: 7 }, (_unused, index) =>
      call(`batch-${index}`, "read_file", { path: `f${index}.txt` }))),
    reply("first batch done", [call("batch-7", "read_file", { path: "f7.txt" })])
  ]);
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "read_file") return { ok: true, content: NOISE_HEAD + "x".repeat(8000) };
      return { ok: true };
    }),
    maxRounds: 8
  });
  const states = recordStates(engine);
  const run = engine.submit("compact batch");
  await waitUntil(() => executor.calls.length >= 2);
  engine.cancel();
  await run;

  // Messages observed at the start of the Executor's next round are the
  // post-compaction history. They must be compact and structurally sound.
  const postCompact = executor.calls[1].messages;
  const assistantCallIds = new Set();
  for (const message of postCompact) {
    if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
      for (const toolCall of message.toolCalls) assistantCallIds.add(toolCall.id);
    }
  }
  for (const message of postCompact) {
    if (message.role !== "tool") continue;
    const id = message.toolCallId ?? message.tool_call_id;
    assert.ok(assistantCallIds.has(id), `orphan tool result for call ${id}`);
  }

  assert.ok(
    !JSON.stringify(postCompact).includes(NOISE_HEAD),
    "raw tool output must not survive compaction"
  );
  assert.ok(
    postCompact.some((message) =>
      /compact|request:|plan revision|verification|diff|handoff/i.test(JSON.stringify(message))),
    "the compact handoff must reach the Executor"
  );
  assert.ok(
    states.some((state) => state.recentActivity.some((entry) => /compact/i.test(entry.message))),
    "a compaction event must be observable"
  );
});

// ---------------------------------------------------------------------------
// Periodic Planner review and replan
// ---------------------------------------------------------------------------

test("reviewInterval returns control to Planner for periodic review and allows a replan", async () => {
  const events = [];
  const planner = scripted((index) => {
    events.push(`P${index + 1}`);
    if (index === 0) {
      return planReply({ steps: [{ id: "s1", title: "First", status: "pending" }] });
    }
    if (index === 1) {
      // Periodic checkpoint: Planner re-evaluates and issues a repair plan.
      return planReply({
        steps: [
          { id: "s1", title: "First", status: "completed" },
          { id: "s2", title: "Second", status: "completed" }
        ]
      });
    }
    if (index === 2) return continueReply("checkpoint accepted");
    return completeReply("done");
  });
  const executor = scripted((index) => {
    events.push(`E${index + 1}`);
    if (index === 0) {
      return reply("", [
        call("w", "write_file", { path: "a.js", content: "x" }),
        call("p", "report_plan_progress", { step_id: "s1", status: "completed" })
      ]);
    }
    if (index === 1) {
      return reply("", [
        call("s2-done", "report_plan_progress", { step_id: "s2", status: "completed" }),
        call("c", "run_command", { command: "npm test" }),
        call("d", "git_diff", {})
      ]);
    }
    return reply("ready", []);
  });
  let checkpointed = false;
  const engine = new OrchestratorEngine({
    planner,
    executor,
    toolbox: makeToolbox(async (_phase, name) => {
      if (name === "run_command") return { ok: true, exitCode: 0 };
      if (name === "git_diff") return { ok: true, diff: "diff --git a/x b/x\n+1\n" };
      return { ok: true };
    }),
    reviewInterval: 2,
    maxRounds: 14,
    onState: (state) => {
      if (state.incident?.reason === "periodic_review") checkpointed = true;
    }
  });
  autoApprove(engine);

  const state = await engine.submit("periodic review");
  assert.ok(checkpointed, "reviewInterval must trigger a periodic Planner checkpoint");
  assert.ok(
    events.indexOf("P2") < events.indexOf("E2"),
    "Planner review must occur before the next Executor round"
  );
  assert.ok(state.artifact.revision >= 2, "the checkpoint replan must advance the artifact revision");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
});
