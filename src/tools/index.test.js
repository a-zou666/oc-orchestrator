import assert from "node:assert/strict";
import { test } from "node:test";
import { createToolbox } from "./index.js";
import { POWERSHELL_SCRIPT, bridgeRequest } from "./powershell.js";
import { workspaceTarget } from "./paths.js";

const WORKSPACE = "F:\\work\\project";

function harness({ approval = true, response, onEvent } = {}) {
  const calls = [];
  const approvals = [];
  const events = [];
  const ctx = {
    bridge: {
      async invoke(command, args) {
        calls.push({ command, args });
        if (response instanceof Error) throw response;
        return response ?? { code: 0, stdout: "{\"ok\":true}", stderr: "" };
      },
    },
  };
  const toolbox = createToolbox({
    ctx,
    workspacePath: WORKSPACE,
    requestApproval: async (request) => {
      approvals.push(request);
      return approval;
    },
    onEvent: onEvent ?? ((event) => events.push(event)),
  });
  return { toolbox, calls, approvals, events };
}

test("planning definitions contain only the three readonly tools", () => {
  const { toolbox } = harness();
  assert.deepEqual(toolbox.definitions("planning").map((item) => item.name), ["read_file", "grep", "list_dir"]);
  assert.deepEqual(toolbox.definitions("executing").map((item) => item.name), [
    "read_file", "grep", "list_dir", "write_file", "run_command", "report_plan_progress", "git_diff",
  ]);
  for (const item of toolbox.definitions("planning")) {
    assert.deepEqual(Object.keys(item).sort(), ["description", "input_schema", "name"]);
  }
  const altered = toolbox.definitions("planning");
  altered[0].name = "run_command";
  assert.equal(toolbox.definitions("planning")[0].name, "read_file");
});

test("planner dispatch independently rejects every non-read tool", async () => {
  const { toolbox, calls } = harness();
  await assert.rejects(toolbox.dispatch("planning", "write_file", { path: "a", content: "b" }), /not available/);
  await assert.rejects(toolbox.dispatch("planning", "run_command", { command: "whoami" }), /not available/);
  await assert.rejects(toolbox.dispatch("planning", "git_diff", {}), /not available/);
  assert.equal(calls.length, 0);
});

test("path guards reject traversal, UNC paths, and Windows device names", () => {
  assert.equal(workspaceTarget(WORKSPACE, "src\\index.js"), "F:\\work\\project\\src\\index.js");
  assert.equal(workspaceTarget(WORKSPACE, "F:\\work\\project\\src\\index.js"), "F:\\work\\project\\src\\index.js");
  assert.equal(workspaceTarget("F:\\", "work\\project\\file.js"), "F:\\work\\project\\file.js");
  assert.throws(() => workspaceTarget(WORKSPACE, "..\\secret.txt"), /escapes/);
  assert.throws(() => workspaceTarget(WORKSPACE, "F:\\work\\outside.txt"), /escapes/);
  assert.throws(() => workspaceTarget(WORKSPACE, "\\\\server\\share\\file"), /not allowed/);
  assert.throws(() => workspaceTarget(WORKSPACE, "CON.txt"), /Unsafe/);
  assert.throws(() => workspaceTarget(WORKSPACE, "trailing. "), /Unsafe/);
});

test("write and command require explicit approval; denial never reaches the bridge", async () => {
  const { toolbox, calls, approvals, events } = harness({ approval: false });
  const write = await toolbox.dispatch("executing", "write_file", { path: "src\\file.txt", content: "x" });
  const command = await toolbox.dispatch("executing", "run_command", { command: "npm test" });
  assert.deepEqual([write.executed, write.denied], [false, true]);
  assert.deepEqual([command.executed, command.denied], [false, true]);
  assert.deepEqual(approvals.map((item) => item.name), ["write_file", "run_command"]);
  assert.equal(events.filter((item) => item.type === "approval_denied").length, 2);
  assert.equal(calls.length, 0);
});

test("engine approval context is authoritative and avoids a second user prompt", async () => {
  const { toolbox, calls, events } = harness({ approval: false });
  const result = await toolbox.dispatch("executing", "write_file", { path: "src\\file.txt", content: "x" }, {
    toolCallId: "engine-call-7",
    requestApproval: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(events.some((event) => event.type === "approval_requested"), false);

  const denied = await toolbox.dispatch("executing", "run_command", { command: "npm test" }, {
    requestApproval: async () => false,
  });
  assert.equal(denied.denied, true);
  assert.equal(calls.length, 1);
});

test("approved calls use the authorized bridge, static encoded script, and Base64 JSON payload", async () => {
  const { toolbox, calls, approvals } = harness();
  await toolbox.dispatch("executing", "write_file", { path: "src\\name;not-code.txt", content: "safe data" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "plugin_exec_run");
  assert.equal(calls[0].args.bin, "powershell.exe");
  assert.deepEqual(calls[0].args.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(calls[0].args.args.length, 5);
  assert.equal(calls[0].args.args[4].includes("name;not-code"), false);
  const payload = JSON.parse(Buffer.from(calls[0].args.env.OC_TOOL_PAYLOAD_B64, "base64").toString("utf8"));
  assert.deepEqual(payload, {
    phase: "executing",
    action: "write_file",
    workspacePath: WORKSPACE,
    input: { path: WORKSPACE + "\\src\\name;not-code.txt", content: "safe data" },
  });
  assert.equal(Buffer.from(calls[0].args.args[4], "base64").toString("utf16le"), POWERSHELL_SCRIPT);
  assert.equal(approvals[0].input.path, WORKSPACE + "\\src\\name;not-code.txt");
  assert.equal(bridgeRequest("planning", "list_dir", WORKSPACE, { path: WORKSPACE }).bin, "powershell.exe");
});

test("large Unicode payloads are split below the Windows environment value limit and round-trip unchanged", () => {
  const input = { path: WORKSPACE + "\\large.txt", content: "中文💡".repeat(10000) };
  const request = bridgeRequest("executing", "write_file", WORKSPACE, input);
  assert.ok(Number(request.env.OC_TOOL_PAYLOAD_PARTS) > 1);
  let encoded = request.env.OC_TOOL_PAYLOAD_B64;
  for (let index = 1; index < Number(request.env.OC_TOOL_PAYLOAD_PARTS); index++) {
    encoded += request.env["OC_TOOL_PAYLOAD_B64_" + index];
  }
  assert.ok(Object.values(request.env).every((value) => value.length <= 16000));
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")).input, input);
  assert.ok(request.args.join(" ").length < 32000, "Static PowerShell command must fit the Windows command-line limit");
});
test("preflight rejects traversal and invalid tool arguments before approval or IPC", async () => {
  const { toolbox, calls, approvals } = harness();
  await assert.rejects(toolbox.dispatch("executing", "write_file", { path: "..\\outside", content: "x" }), /escapes/);
  await assert.rejects(toolbox.dispatch("executing", "run_command", { command: "dir", cwd: "F:\\other" }), /escapes/);
  await assert.rejects(toolbox.dispatch("executing", "write_file", { path: "ok", content: "x", overwrite_all: true }), /unknown argument/);
  assert.equal(approvals.length, 0);
  assert.equal(calls.length, 0);
});

test("freeze, cancellation, and stale generations block side effects", async () => {
  const { toolbox, calls, approvals } = harness();
  await assert.rejects(
    toolbox.dispatch("executing", "write_file", { path: "a", content: "b" }, { isFrozen: true }),
    /interrupted, frozen/,
  );
  await assert.rejects(
    toolbox.dispatch("executing", "run_command", { command: "echo no" }, { signal: { aborted: true } }),
    /interrupted, frozen/,
  );
  await assert.rejects(
    toolbox.dispatch("executing", "run_command", { command: "echo no" }, { isCurrent: () => false }),
    /interrupted, frozen/,
  );
  assert.equal(approvals.length, 0);
  assert.equal(calls.length, 0);
});

test("a freeze during approval is rechecked before the physical call", async () => {
  let release;
  const calls = [];
  const toolbox = createToolbox({
    ctx: { bridge: { invoke: async (...args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; } } },
    workspacePath: WORKSPACE,
    requestApproval: () => new Promise((resolve) => { release = resolve; }),
  });
  let frozen = false;
  const pending = toolbox.dispatch("executing", "run_command", { command: "echo no" }, {
    get isFrozen() { return frozen; },
  });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  frozen = true;
  release(true);
  await assert.rejects(pending, /interrupted, frozen/);
  assert.equal(calls.length, 0);
});

test("report_plan_progress emits the artifact event without invoking a process", async () => {
  const { toolbox, calls, events } = harness();
  const updates = [];
  const result = await toolbox.dispatch("executing", "report_plan_progress", {
    step_id: "step-1", status: "completed", note: "Validation passed",
  }, { runId: "run-42", updateStep: (...args) => updates.push(args) });
  assert.equal(result.reported, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(updates, [["step-1", "completed", "Validation passed"]]);
  assert.equal(events[0].type, "plan_progress");
  assert.equal(events[0].stepId, "step-1");
  assert.equal(events[0].runId, "run-42");
});

test("command nonzero status is returned for the state machine to count", async () => {
  const response = {
    code: 0,
    stdout: "{\"exitCode\":2,\"code\":2,\"stdout\":\"\",\"stderr\":\"compile failed\",\"timedOut\":false,\"truncated\":false,\"command\":\"npm test\",\"cwd\":\"F:\\\\work\\\\project\",\"output\":\"compile failed\"}",
    stderr: "",
  };
  const { toolbox } = harness({ response });
  const result = await toolbox.dispatch("executing", "run_command", { command: "npm test" });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, "compile failed");
});

test("host failures and malformed results stay visible", async () => {
  const failedBridge = harness({ response: new Error("bridge unavailable") });
  await assert.rejects(failedBridge.toolbox.dispatch("planning", "read_file", { path: "README.md" }), /bridge unavailable/);
  const malformed = harness({ response: { code: 0, stdout: "not-json", stderr: "" } });
  await assert.rejects(malformed.toolbox.dispatch("planning", "list_dir", {}), /invalid JSON/);
  const badStatus = harness({ response: { code: 1, stdout: "", stderr: "PowerShell syntax error" } });
  await assert.rejects(badStatus.toolbox.dispatch("planning", "list_dir", {}), /syntax error/);
});
