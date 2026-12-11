import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { OrchestratorEngine } from "../src/core/index.js";
import { createProvider } from "../src/providers/index.js";
import { createToolbox } from "../src/tools/index.js";
import { createArtifact, validatePlannerResult } from "../src/artifacts/index.js";

export const WORKSPACE = "F:\\oc-acceptance\\workspace";
export const DIFF = [
  "diff --git a/src/feature.js b/src/feature.js",
  "--- a/src/feature.js", "+++ b/src/feature.js", "@@ -1 +1 @@",
  "-export const value = 0;", "+export const value = 1;", "",
].join("\n");

// Build the test plan through the public Artifact parser/constructor. This is
// the payload our scripted HTTP Planner returns, not a replacement engine.
export function planArtifact(overrides = {}) {
  const plan = {
    type: "plan", summary: "Implement and verify the feature",
    steps: [{ id: "step-1", title: "Implement feature", description: "Update the value and run the planned check.", verification: ["npm test"] }],
    verification: ["npm test"], replan_triggers: ["The same check fails twice", "A new design decision is required"],
    ...overrides,
  };
  return createArtifact(validatePlannerResult(JSON.stringify(plan), { mode: "planning" }));
}

export const reply = (value) => ({ text: typeof value === "string" ? value : JSON.stringify(value), toolCalls: [] });
export const tool = (id, name, input) => ({ id, name, input });
export const toolsReply = (...toolCalls) => ({ text: "", toolCalls });

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function wireReply(protocol, result) {
  if (protocol === "openai") return { choices: [{ finish_reason: result.toolCalls.length ? "tool_calls" : "stop", message: {
    role: "assistant", content: result.text,
    tool_calls: result.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } })),
  } }] };
  return { type: "message", role: "assistant", stop_reason: result.toolCalls.length ? "tool_use" : "end_turn", content: [
    ...(result.text ? [{ type: "text", text: result.text }] : []),
    ...result.toolCalls.map((call) => ({ type: "tool_use", ...call })),
  ] };
}

export function resultBlocks(record) {
  return record.config.protocol === "openai"
    ? record.body.messages.filter((message) => message.role === "tool")
    : record.body.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_result") : []);
}

// Only the two documented host bridges are mocked. Providers, the engine,
// tool schemas/validation/approval dispatcher and Artifacts are real modules.
// No tools are executed on the machine and no fixture writes go outside tests.
export async function createHarness(t, {
  planner = [], executor = [], executorProtocol = "anthropic", loopback = false,
  autoApprove = true, toolHandler, maxRounds = 40,
} = {}) {
  const queues = { planner: [...planner], executor: [...executor] };
  const configs = {
    planner: { protocol: "openai", base_url: "https://planner.example.test/v1", api_key: "offline-planner-key", model: "planning-model", reasoning: { temperature: 0.1 } },
    executor: { protocol: executorProtocol, base_url: "https://executor.example.test/v1", api_key: "offline-executor-key", model: "execution-model", reasoning: { max_tokens: 2048 } },
  };
  const httpCalls = [];
  const execCalls = [];
  const states = [];
  const events = [];
  const failures = [];
  const fallbackApprovals = [];
  const files = new Map([[`${WORKSPACE}\\src\\feature.js`, "export const value = 0;\n"]]);

  async function serve(args) {
    try {
      const role = Object.keys(configs).find((name) => args.url.startsWith(`${configs[name].base_url}/`));
      assert.ok(role, `Unexpected HTTP destination: ${args.url}`);
      const config = configs[role];
      const headers = Object.fromEntries(Object.entries(args.headers).map(([key, value]) => [key.toLowerCase(), value]));
      const body = JSON.parse(args.body);
      const record = { ...args, role, config: { ...config }, headers, body };
      httpCalls.push(record);
      assert.equal(args.method, "POST");
      assert.equal(body.model, config.model);
      assert.equal(headers[config.protocol === "openai" ? "authorization" : "x-api-key"], config.protocol === "openai" ? `Bearer ${config.api_key}` : config.api_key);
      const names = body.tools.map((entry) => entry.name ?? entry.function.name);
      if (role === "planner") assert.deepEqual(names, ["read_file", "grep", "list_dir"]);
      else for (const name of ["write_file", "run_command", "report_plan_progress", "git_diff"]) assert.ok(names.includes(name));
      assert.ok(queues[role].length, `Unexpected extra ${role} request`);
      const next = queues[role].shift();
      const result = typeof next === "function" ? await next(record) : next;
      return { status: 200, body: JSON.stringify(wireReply(config.protocol, result)) };
    } catch (error) {
      failures.push(error);
      throw error;
    }
  }

  let httpTransport = serve;
  if (loopback) {
    const server = http.createServer(async (req, res) => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const response = await serve({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers: req.headers, body });
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(response.body);
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: error.message } }));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const root = `http://127.0.0.1:${server.address().port}`;
    configs.planner.base_url = `${root}/planner/v1`;
    configs.executor.base_url = `${root}/executor/v1`;
    httpTransport = (args) => new Promise((resolve, reject) => {
      const req = http.request(args.url, { method: args.method, headers: args.headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
        res.on("error", reject);
      });
      req.setTimeout(3000, () => req.destroy(new Error("Loopback HTTP timed out")));
      req.on("error", reject);
      req.end(args.body);
    });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  }

  async function invoke(command, args) {
    if (command === "plugin_http_request") return httpTransport(args);
    assert.equal(command, "plugin_exec_run", "Only documented host bridges may be invoked");
    let encoded = args.env.OC_TOOL_PAYLOAD_B64;
    for (let index = 1; index < Number(args.env.OC_TOOL_PAYLOAD_PARTS); index++) encoded += args.env[`OC_TOOL_PAYLOAD_B64_${index}`];
    const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    execCalls.push(payload);
    assert.equal(payload.workspacePath, WORKSPACE);
    let result = toolHandler ? await toolHandler(payload, files) : undefined;
    if (result === undefined) {
      if (payload.action === "read_file") {
        assert.ok(files.has(payload.input.path), `Unexpected read: ${payload.input.path}`);
        result = { path: payload.input.path, content: files.get(payload.input.path) };
      } else if (payload.action === "write_file") {
        files.set(payload.input.path, payload.input.content);
        result = { written: true, path: payload.input.path };
      } else if (payload.action === "run_command") result = { exitCode: 0, stdout: "Tests passed", stderr: "", command: payload.input.command };
      else if (payload.action === "git_diff") result = { diff: DIFF };
      else assert.fail(`Unexpected tool bridge action: ${payload.action}`);
    }
    return { code: 0, stdout: JSON.stringify(result), stderr: "" };
  }
  const ctx = { bridge: { async invoke(command, args) {
    try { return await invoke(command, args); } catch (error) {
      // Test assertions raised by a mocked host must remain visible even if
      // the engine treats that bridge error as a recoverable escalation.
      if (command !== "plugin_http_request") failures.push(error);
      throw error;
    }
  } } };
  const toolbox = createToolbox({ ctx, workspacePath: WORKSPACE,
    requestApproval: async (request) => { fallbackApprovals.push(request); return false; },
    onEvent: (event) => events.push(event),
  });
  function bind(role) {
    const provider = createProvider({ request: (args) => ctx.bridge.invoke("plugin_http_request", args) });
    return { model: configs[role].model, complete: (system, messages, tools) => provider.complete(configs[role], system, messages, tools) };
  }
  const seenApprovals = new Set();
  const engine = new OrchestratorEngine({ planner: bind("planner"), executor: bind("executor"), toolbox, maxRounds,
    onState: (state) => {
      states.push(state);
      if (autoApprove && state.pendingApproval && !seenApprovals.has(state.pendingApproval.id)) {
        seenApprovals.add(state.pendingApproval.id);
        queueMicrotask(() => engine.approve(state.pendingApproval.id, true));
      }
    },
  });
  t.after(() => engine.cancel());
  return { engine, toolbox, configs, httpCalls, execCalls, states, events, files, fallbackApprovals,
    assertConsumed() {
      assert.deepEqual(failures.map((error) => error.stack), [], "HTTP script assertions must not be hidden by escalation");
      assert.equal(queues.planner.length, 0, "Every planned Planner HTTP response must be consumed");
      assert.equal(queues.executor.length, 0, "Every planned Executor HTTP response must be consumed");
      assert.equal(fallbackApprovals.length, 0, "Engine-authorized tools must not prompt again inside toolbox");
    },
  };
}

// Bound event waits so a broken approval/interrupt path fails rather than
// hanging the test runner. Avoid timers for ordering the actual interactions.
export function waitForState(engine, predicate) {
  if (predicate(engine.snapshot())) return Promise.resolve(engine.snapshot());
  if (engine.snapshot().phase === "error") return Promise.reject(new Error(`Engine failed before expected state: ${JSON.stringify(engine.snapshot().error)}`));
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`Expected state was not reached: ${JSON.stringify(engine.snapshot())}`)); }, 2000);
    unsubscribe = engine.subscribe((state) => {
      if (state.phase === "error") {
        clearTimeout(timer);
        unsubscribe();
        reject(new Error(`Engine failed before expected state: ${JSON.stringify(state.error)}`));
        return;
      }
      if (!predicate(state)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(state);
    });
  });
}
