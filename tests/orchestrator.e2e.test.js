import assert from "node:assert/strict";
import test from "node:test";
import { compactTranscript, summarizeDiff, updateStep } from "../src/artifacts/index.js";
import {
  createHarness, deferred, DIFF, planArtifact, reply, resultBlocks,
  tool, toolsReply, waitForState, WORKSPACE,
} from "./harness.js";

const options = { timeout: 10000 };

test("Planner HTTP answer after a real readonly tool round never wakes Executor", options, async (t) => {
  const h = await createHarness(t, { loopback: true, planner: [
    toolsReply(tool("read-1", "read_file", { path: "src/feature.js" })),
    (request) => {
      const results = resultBlocks(request);
      assert.equal(results[0].tool_call_id, "read-1");
      assert.match(results[0].content, /export const value = 0/);
      return reply({ type: "answer", answer: "The exported value is zero." });
    },
  ] });
  const state = await h.engine.submit("Explain the current value without changing files.");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.answer, "The exported value is zero.");
  assert.equal(state.artifact, null);
  assert.deepEqual(h.httpCalls.map((call) => call.role), ["planner", "planner"]);
  assert.deepEqual(h.execCalls.map((call) => [call.phase, call.action]), [["planning", "read_file"]]);
  assert.ok(h.states.some((snapshot) => snapshot.activeModel === "planning-model"));
  h.assertConsumed();
});

for (const executorProtocol of ["openai", "anthropic"]) {
  test(`plan → approved write → verification → progress → diff → Planner review (${executorProtocol})`, options, async (t) => {
    const artifact = planArtifact();
    const h = await createHarness(t, {
      loopback: true, executorProtocol, autoApprove: false,
      planner: [reply({ type: "plan", artifact }), (request) => {
        const input = JSON.stringify(request.body.messages);
        assert.match(input, /Execution review data/);
        assert.match(input, /completed/);
        assert.match(input, /passed/);
        assert.match(input, /src\/feature.js/);
        return reply({ type: "complete", summary: "Implementation reviewed; tests and diff verified." });
      }],
      executor: [
        toolsReply(tool("progress-start", "report_plan_progress", { step_id: "step-1", status: "in_progress" })),
        toolsReply(tool("write-1", "write_file", { path: "src/feature.js", content: "export const value = 1;\n" })),
        (request) => {
          const result = resultBlocks(request).find((entry) => (entry.tool_call_id ?? entry.tool_use_id) === "write-1");
          assert.ok(result, "write result must preserve the provider tool call ID");
          assert.match(result.content, /written/);
          return toolsReply(tool("check-1", "run_command", { command: "npm test" }));
        },
        toolsReply(tool("progress-done", "report_plan_progress", { step_id: "step-1", status: "completed" })),
        toolsReply(tool("diff-1", "git_diff", {})),
        reply("Ready for Planner review."),
      ],
    });
    const run = h.engine.submit("Implement the feature and verify it.");
    const writeState = await waitForState(h.engine, (state) => state.pendingApproval?.name === "write_file");
    assert.equal(h.execCalls.length, 0, "write must not reach the host before explicit approval");
    assert.equal(h.files.get(`${WORKSPACE}\\src\\feature.js`), "export const value = 0;\n");
    assert.equal(writeState.artifact.steps[0].status, "in_progress");
    assert.equal(h.engine.approve(writeState.pendingApproval.id, true), true);
    const checkState = await waitForState(h.engine, (state) => state.pendingApproval?.name === "run_command");
    assert.deepEqual(h.execCalls.map((call) => call.action), ["write_file"]);
    assert.equal(h.engine.approve(checkState.pendingApproval.id, true), true);
    const state = await run;
    assert.equal(state.phase, "complete", JSON.stringify(state.error));
    assert.equal(state.error, null);
    assert.equal(state.artifact.steps[0].status, "completed");
    assert.equal(state.checks.length, 1);
    assert.equal(state.checks[0].status, "passed");
    assert.equal(state.diff, DIFF);
    assert.equal(state.answer, "Implementation reviewed; tests and diff verified.");
    assert.deepEqual(h.execCalls.filter((call) => call.action !== "git_diff").map((call) => call.action), ["write_file", "run_command"]);
    assert.ok(h.execCalls.some((call) => call.action === "git_diff"));
    assert.equal(h.files.get(`${WORKSPACE}\\src\\feature.js`), "export const value = 1;\n");
    assert.notEqual(h.configs.planner.base_url, h.configs.executor.base_url);
    assert.notEqual(h.configs.planner.model, h.configs.executor.model);
    assert.ok(h.states.some((snapshot) => snapshot.activeModel === "execution-model"));
    assert.ok(h.events.some((event) => event.type === "plan_progress" && event.status === "completed"));

    // Consume the engine's final progress/check/diff through the actual
    // Artifact API; do not duplicate its standalone validation unit tests.
    const completed = updateStep(artifact, "step-1", state.artifact.steps[0].status);
    const compacted = compactTranscript([
      { role: "user", content: state.request },
      { role: "assistant", content: "temporary-debug-noise".repeat(100) },
    ], { ...completed, verification_results: state.checks, diff_summary: summarizeDiff(state.diff) });
    const handoff = JSON.parse(compacted.at(-1).content);
    assert.equal(handoff.steps[0].status, "completed");
    assert.equal(handoff.verification_results[0].status, "passed");
    assert.match(handoff.diff_summary, /src\/feature.js/);
    assert.doesNotMatch(JSON.stringify(compacted), /temporary-debug-noise/);
    h.assertConsumed();
  });
}

for (const executorProtocol of ["openai", "anthropic"]) {
  test(`denied write is returned with its toolCallId to ${executorProtocol}; no bridge side effect`, options, async (t) => {
    const h = await createHarness(t, {
      executorProtocol, autoApprove: false,
      planner: [reply({ type: "plan", artifact: planArtifact() }), reply({ type: "complete", summary: "Existing behavior verified without the denied edit." })],
      executor: [
        toolsReply(tool("denied-write-id", "write_file", { path: "src/feature.js", content: "should never be written" })),
        (request) => {
          const results = resultBlocks(request);
          assert.equal(results.length, 1, "denial must reach the next model request as a tool result");
          assert.equal(results[0].tool_call_id ?? results[0].tool_use_id, "denied-write-id");
          assert.match(results[0].content, /denied/i);
          return toolsReply(
            tool("check-after-denial", "run_command", { command: "npm test" }),
            tool("progress-after-denial", "report_plan_progress", { step_id: "step-1", status: "completed" }),
          );
        },
        toolsReply(tool("diff-after-denial", "git_diff", {})),
        reply("The edit was denied; existing checks passed."),
      ],
      toolHandler: (payload) => payload.action === "git_diff" ? { diff: "" } : undefined,
    });
    const run = h.engine.submit("Consider this edit but let me deny it.");
    const pending = await waitForState(h.engine, (state) => state.pendingApproval?.name === "write_file");
    h.engine.approve(pending.pendingApproval.id, false);
    const check = await waitForState(h.engine, (state) => state.pendingApproval?.name === "run_command");
    assert.equal(h.execCalls.length, 0);
    h.engine.approve(check.pendingApproval.id, true);
    const state = await run;
    assert.equal(state.phase, "complete", JSON.stringify(state.error));
    assert.deepEqual(h.execCalls.filter((call) => call.action !== "git_diff").map((call) => call.action), ["run_command"]);
    assert.ok(h.execCalls.some((call) => call.action === "git_diff"));
    assert.equal(h.files.get(`${WORKSPACE}\\src\\feature.js`), "export const value = 0;\n");
    assert.ok(!h.states.some((snapshot) => snapshot.phase === "escalated"), "normal user denial must not be misclassified as an API error");
    h.assertConsumed();
  });
}

test("interruption audits via Planner HTTP and discards stale Executor write response", options, async (t) => {
  const entered = deferred();
  const late = deferred();
  const h = await createHarness(t, {
    autoApprove: false,
    planner: [reply({ type: "plan", artifact: planArtifact() }), (request) => {
      const input = JSON.stringify(request.body.messages);
      assert.match(input, /user_interruption/);
      assert.match(input, /Stop editing; explain instead/);
      return reply({ type: "continue", summary: "The interruption is acknowledged; resume the approved plan." });
    }, reply({ type: "complete", summary: "Resumed plan complete." })],
    executor: [
      () => { entered.resolve(); return late.promise; },
      toolsReply(
        tool("resume-progress", "report_plan_progress", { step_id: "step-1", status: "completed" }),
        tool("resume-check", "run_command", { command: "npm test" }),
        tool("resume-diff", "git_diff", {}),
      ),
      reply("Resumed plan complete."),
    ],
  });
  t.after(() => late.resolve(reply("Discarded")));
  const original = h.engine.submit("Implement the feature.");
  await entered.promise;
  const before = h.engine.snapshot().generation;
  const audited = h.engine.submit("Stop editing; explain instead.");
  const approval = await waitForState(h.engine, (state) => state.pendingApproval?.name === "run_command");
  assert.ok(approval.generation > before);
  assert.deepEqual(h.execCalls, [], "stale response and the not-yet-approved resumed test have no side effect");
  h.engine.approve(approval.pendingApproval.id, true);
  const state = await audited;
  late.resolve(toolsReply(tool("stale-write", "write_file", { path: "src/feature.js", content: "stale" })));
  await original;
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.answer, "Resumed plan complete.");
  assert.deepEqual(h.execCalls.map((call) => call.action), ["run_command", "git_diff"]);
  assert.equal(h.files.get(`${WORKSPACE}\\src\\feature.js`), "export const value = 0;\n");
  assert.deepEqual(h.httpCalls.map((call) => call.role), ["planner", "executor", "planner", "executor", "executor", "planner"]);
  h.assertConsumed();
});

test("same planned verification failing twice freezes remaining tool batch and replans via HTTP", options, async (t) => {
  let commandCount = 0;
  const h = await createHarness(t, {
    planner: [reply({ type: "plan", artifact: planArtifact() }), (request) => {
      const input = JSON.stringify(request.body.messages);
      assert.match(input, /verification_failed_twice/);
      assert.match(input, /npm test/);
      assert.match(input, /consecutiveFailures/);
      return reply({ type: "plan", artifact: planArtifact() });
    }, reply({ type: "complete", summary: "The repair passed verification." })],
    executor: [
      toolsReply(tool("check-1", "run_command", { command: "npm test" })),
      toolsReply(tool("check-2", "run_command", { command: "npm test" }), tool("must-not-run", "write_file", { path: "src/feature.js", content: "unsafe after escalation" })),
      toolsReply(
        tool("check-after-replan", "run_command", { command: "npm test" }),
        tool("repair-progress", "report_plan_progress", { step_id: "step-1", status: "completed" }),
        tool("repair-diff", "git_diff", {}),
      ),
      reply("Repaired plan and check complete."),
    ],
    autoApprove: true,
    toolHandler: (payload) => {
      if (payload.action !== "run_command") return undefined;
      const failed = ++commandCount <= 2;
      return { exitCode: failed ? 1 : 0, stdout: failed ? "" : "Tests passed", stderr: failed ? "assertion failed" : "", command: payload.input.command };
    },
  });
  const state = await h.engine.submit("Implement and test.");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  const escalated = h.states.find((snapshot) => snapshot.phase === "escalated");
  assert.ok(escalated);
  assert.equal(escalated.checks[0].consecutiveFailures, 2);
  assert.equal(state.checks[0].status, "passed");
  assert.equal(state.artifact.revision, 2);
  assert.deepEqual(h.execCalls.map((call) => call.action), ["run_command", "run_command", "git_diff", "run_command", "git_diff"]);
  assert.deepEqual(h.httpCalls.map((call) => call.role), ["planner", "executor", "executor", "planner", "executor", "executor", "planner"]);
  h.assertConsumed();
});

test("physical write tail finishes and refreshes workspace before Planner audits an interruption", options, async (t) => {
  const physicalStarted = deferred();
  const finishPhysicalWrite = deferred();
  const order = [];
  const h = await createHarness(t, {
    loopback: true,
    autoApprove: false,
    planner: [reply({ type: "plan", artifact: planArtifact() }), (request) => {
      order.push("planner_audit_started");
      const input = JSON.stringify(request.body.messages);
      assert.match(input, /user_interruption/);
      assert.match(input, /workspaceRefresh/);
      assert.match(input, /refreshed/);
      assert.match(input, /diffDirty/);
      assert.match(input, /nonGit/);
      assert.match(input, /truncated/);
      assert.match(input, /workspaceRevision/);
      assert.match(input, /diffMetadata/);
      assert.match(input, /workspace snapshot refreshed/);
      return reply({ type: "answer", answer: "The write finished and the refreshed workspace is recorded." });
    }],
    executor: [toolsReply(tool("physical-write", "write_file", { path: "src/feature.js", content: "export const value = 1;\n" }))],
    toolHandler: async (payload, files) => {
      if (payload.action === "write_file") {
        physicalStarted.resolve();
        await finishPhysicalWrite.promise;
        files.set(payload.input.path, payload.input.content);
        order.push("physical_write_finished");
        return { written: true, path: payload.input.path };
      }
      if (payload.action === "git_diff") {
        order.push("git_diff_refresh");
        return {
          diff: DIFF, staged: "", unstaged: DIFF, untracked: [],
          nonGit: true, includesUntracked: true, truncated: true,
          summary: { message: "workspace snapshot refreshed", changedFiles: 1 }
        };
      }
      return undefined;
    }
  });
  t.after(() => finishPhysicalWrite.resolve());
  const original = h.engine.submit("Implement the feature.");
  const pending = await waitForState(h.engine, (state) => state.pendingApproval?.name === "write_file");
  assert.equal(h.engine.approve(pending.pendingApproval.id, true), true);
  await physicalStarted.promise;
  const audited = h.engine.submit("Stop and report what has physically changed.");
  finishPhysicalWrite.resolve();
  const state = await audited;
  await original;
  assert.equal(state.answer, "The write finished and the refreshed workspace is recorded.", JSON.stringify(state));
  assert.ok(state.artifact, "interruption preserves the existing plan");
  assert.equal(state.diffDirty, false);
  assert.equal(state.diffMetadata.nonGit, true);
  assert.equal(state.diffMetadata.truncated, true);
  assert.ok(state.workspaceRevision > 0);
  assert.ok(order.indexOf("physical_write_finished") < order.indexOf("git_diff_refresh"));
  assert.ok(order.indexOf("git_diff_refresh") < order.indexOf("planner_audit_started"));
  assert.ok(h.states.some((snapshot) => snapshot.diffDirty === true), "dirty state is observable before the refreshed audit");
  assert.deepEqual(h.execCalls.map((call) => call.action), ["write_file", "git_diff"]);
  h.assertConsumed();
});
