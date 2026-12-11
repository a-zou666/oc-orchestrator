import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import activate from "./activate.js";
import { createRuntime } from "./runtime.js";
import { createConfigStore, defaultConfig } from "./config.js";
import { createEngineToolbox } from "./toolbox.js";

const WORKSPACE = "F:\\github_azhou\\oc";
const PLANNER_KEY = "private-planner-credential";
const EXECUTOR_KEY = "private-executor-credential";
const configured = () => ({
  ...defaultConfig(), planner_base_url: "https://planner.example/v1", planner_api_key: PLANNER_KEY,
  planner_model: "planner-model", executor_base_url: "https://executor.example/v1",
  executor_api_key: EXECUTOR_KEY, executor_model: "executor-model",
});
const plan = () => ({
  type: "plan", steps: [{ id: "step-1", title: "Implement", description: "Update the code", status: "pending", verification: ["npm test"] }],
  verification_commands: ["npm test"], assumptions: [], replan_triggers: ["Two failed checks"],
});
function response(text = "", calls = [], usage) {
  return { status: 200, body: JSON.stringify({ usage, choices: [{ message: {
    role: "assistant", content: typeof text === "string" ? text : JSON.stringify(text),
    tool_calls: calls.map(({ id, name, input }) => ({ id, type: "function", function: { name, arguments: JSON.stringify(input) } })),
  } }] }) };
}
const call = (id, name, input) => ({ id, name, input });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 150; i += 1) { if (predicate()) return; await tick(); }
  assert.fail("Timed out awaiting integration state");
}

function host({ values = configured(), http = () => response({ type: "answer", answer: "ok" }), exec, emit, set } = {}) {
  const data = new Map(Object.entries(values).map(([field, value]) => [`config.${field}`, structuredClone(value)]));
  const events = new Map();
  const panels = [];
  const reads = [];
  const writes = [];
  const requests = [];
  const executions = [];
  const processInvocations = [];
  const emissions = [];
  let shared = null;
  const ctx = {
    pluginId: "oc-orchestrator",
    storage: {
      async get(key) { reads.push(key); return structuredClone(data.get(key)); },
      async set(key, value) { writes.push({ key, value }); await set?.(key, value); data.set(key, structuredClone(value)); },
      async delete(key) { data.delete(key); },
    },
    events: {
      on(topic, callback) {
        const listeners = events.get(topic) ?? new Set(); listeners.add(callback); events.set(topic, listeners);
        return () => listeners.delete(callback);
      },
      emit(topic, event) {
        emissions.push({ topic, event });
        if (emit) return emit(topic, event);
        return Promise.all([...(events.get(topic) ?? [])].map((callback) => callback(event)));
      },
    },
    bridge: {
      async invoke(command, args) {
        if (args.env?.OC_SETTINGS_ACTION) {
          if (args.env.OC_SETTINGS_ACTION === 'read') reads.push('shared.settings');
          if (args.env.OC_SETTINGS_ACTION === 'read') return { code: 0, stdout: JSON.stringify(shared), stderr: '' };
          let payload = args.env.OC_SETTINGS_PAYLOAD;
          for (let i=1; i<Number(args.env.OC_SETTINGS_PARTS); i++) payload += args.env['OC_SETTINGS_PAYLOAD_'+i];
          shared = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
          for (const [key, value] of Object.entries(shared)) data.set('config.'+key, value);
          return { code: 0, stdout: 'true', stderr: '' };
        }
        if (command === "plugin_http_request") { requests.push(args); return http(args, requests.length); }
        assert.equal(command, "plugin_exec_run", "only documented bridges may be used");
        if (args.shell === false && !args.env) {
          processInvocations.push(args);
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ type: "answer", answer: "4" }) } }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 8, output_tokens: 2, total_tokens: 22 } }),
            ].join("\n"),
            stderr: "",
          };
        }
        let encoded = args.env.OC_TOOL_PAYLOAD_B64;
        for (let i = 1; i < Number(args.env.OC_TOOL_PAYLOAD_PARTS); i += 1) encoded += args.env[`OC_TOOL_PAYLOAD_B64_${i}`];
        const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
        executions.push(payload);
        const result = exec ? await exec(payload) : payload.action === "run_command"
          ? { exitCode: 0, stdout: "passed", stderr: "" }
          : payload.action === "git_diff"
            ? { diff: "diff --git a/feature.js b/feature.js\n--- a/feature.js\n+++ b/feature.js\n@@ -0,0 +1 @@\n+updated\n" }
            : { written: true };
        return { code: 0, stdout: JSON.stringify(result), stderr: "" };
      },
    },
    react: { createElement() {}, useState() {}, useEffect() {}, useRef() {} },
    ui: { registerPanelTab(definition) { panels.push(definition); return () => {}; } },
  };
  return { ctx, data, events, panels, reads, writes, requests, executions, processInvocations, emissions };
}

// Minimal hook host: no React dependency is added; callbacks belong to the real panel.
function panelHost(ctx) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  ctx.react = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child != null) }; },
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, (value) => { slots[index].value = typeof value === "function" ? value(slots[index].value) : value; }];
    },
    useRef(initial) { const index = cursor++; slots[index] ??= { current: initial }; return slots[index]; },
    useEffect(setup, dependencies) {
      const index = cursor++;
      if (!slots[index]) { slots[index] = { dependencies }; effects.push({ index, setup }); }
    },
  };
  return {
    render(component) {
      cursor = 0;
      const tree = component({ workspacePath: WORKSPACE });
      for (const { index, setup } of effects.splice(0)) slots[index].cleanup = setup();
      return tree;
    },
    controller() { return slots.find((slot) => slot.current?.engine?.snapshot && slot.current?.importConfig)?.current; },
    unmount() { for (const slot of slots) slot.cleanup?.(); },
  };
}
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  return [tree, ...(tree.children ?? []).flatMap(nodes)];
}

test("activate registers the host panel, scopes config events, and removes the subscription", async () => {
  const h = host();
  const dispose = activate(h.ctx);
  assert.equal(h.panels.length, 1);
  assert.equal(h.panels[0].key, "oc-orchestrator");
  assert.equal(h.panels[0].label(), "OC Orchestrator");
  assert.equal(typeof h.panels[0].component, "function");
  await tick();
  const count = h.reads.length;
  await h.ctx.events.emit("plugin-config://changed", { pluginId: "another-plugin" });
  await h.ctx.events.emit("plugin-config://changed", {});
  assert.equal(h.reads.length, count);
  await h.ctx.events.emit("plugin-config://changed", { pluginId: h.ctx.pluginId });
  assert.ok(h.reads.length > count);
  dispose(); dispose();
  assert.equal(h.events.get("plugin-config://changed").size, 0);
});

test("manifest grants only the configured relay and declares four protocols with per-role headers", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../manifest.json", import.meta.url), "utf8"));
  const networkPermissions = manifest.permissions.filter((permission) => permission.startsWith("network:"));
  assert.deepEqual(networkPermissions, ["network:api.xingchiapi.com"]);
  assert.equal(JSON.stringify(manifest).includes("openminds.one"), false);
  assert.ok(manifest.permissions.includes("exec:codex"));
  const protocols = ["openai", "openai_responses", "anthropic", "gemini", "codex_cli"];
  for (const role of ["planner", "executor"]) {
    const properties = manifest.configSchema.properties;
    assert.deepEqual(properties[`${role}_protocol`].enum, protocols);
    assert.equal(properties[`${role}_http_headers`].type, "object");
    assert.equal(properties[`${role}_http_headers`].additionalProperties.type, "string");
    assert.equal(properties[`${role}_codex_bin`].default, "codex");
    assert.equal(properties[`${role}_codex_cwd`].type, "string");
  }
});

test("real providers + engine + toolbox finish with one approval per call and nested snapshots stay safe", async (t) => {
  let plannerCalls = 0;
  let executorCalls = 0;
  const h = host({ http: (request) => {
    if (request.url.includes("planner.example")) {
      plannerCalls += 1;
      return response(plannerCalls === 1 ? plan() : { type: "complete", summary: "Reviewed" });
    }
    executorCalls += 1;
    return executorCalls === 1 ? response("", [
      call("write-1", "write_file", { path: "feature.js", content: "updated" }),
      call("verify-1", "run_command", { command: "npm test" }),
      call("progress-1", "report_plan_progress", { step_id: "step-1", status: "completed" }),
      call("diff-1", "git_diff", {}),
    ]) : response("Ready for review");
  } });
  const runtime = createRuntime(h.ctx);
  t.after(() => runtime.dispose());
  const states = [];
  const activity = [];
  const controller = runtime.createController({ workspacePath: WORKSPACE, onState: (state) => states.push(state), onEvent: (event) => activity.push(event), requestApproval: () => assert.fail("second UI approval must not occur") });
  const engine = controller.engine;
  const seen = new Set();
  const approvals = [];
  const subscribed = [];
  engine.subscribe((state) => {
    subscribed.push(state);
    if (state.pendingApproval && !seen.has(state.pendingApproval.id)) {
      seen.add(state.pendingApproval.id);
      approvals.push(state.pendingApproval);
      assert.equal(engine.approve(state.pendingApproval.id, true), true);
    }
  });
  const result = await engine.submit("Implement the feature");
  assert.equal(result.phase, "complete", JSON.stringify(result.error));
  assert.deepEqual(approvals.map(({ name }) => name), ["write_file", "run_command"]);
  assert.deepEqual(h.executions.map(({ action }) => action), ["write_file", "run_command", "git_diff"]);
  assert.equal(activity.some(({ type }) => type === "approval_requested"), false);
  assert.equal(result.artifact.steps[0].status, "completed");
  assert.ok(result.recentActivity.length > 0);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(states.some((state) => state.artifact?.steps.length));
  assert.ok(subscribed.some((state) => state.recentActivity.length));
  assert.deepEqual(engine.snapshot().artifact.steps, result.artifact.steps);
  const first = JSON.parse(h.requests[0].body);
  assert.equal(h.requests[0].headers.Authorization, `Bearer ${PLANNER_KEY}`);
  assert.equal(first.model, "planner-model");
  assert.deepEqual(first.tools.map(({ function: fn }) => fn.name), ["read_file", "grep", "list_dir"]);
  const execution = h.requests.find(({ url }) => url.includes("executor.example"));
  assert.equal(execution.headers.Authorization, `Bearer ${EXECUTOR_KEY}`);
  assert.equal(JSON.parse(execution.body).model, "executor-model");
  assert.ok(JSON.parse(execution.body).tools.some(({ function: fn }) => fn.name === "write_file"));
  const exposed = JSON.stringify({ controller, result, states, subscribed, activity });
  assert.equal(exposed.includes(PLANNER_KEY), false);
  assert.equal(exposed.includes(EXECUTOR_KEY), false);
  assert.equal(engine.planner, undefined);
  assert.equal(controller.config, undefined);
});

test("registered real panel imports/exports config, submits and approves a complete HTTP workflow", async (t) => {
  let planning = 0;
  let executing = 0;
  const h = host({ http: (request) => {
    if (request.url.includes("planner.example")) return response(++planning === 1 ? plan() : { type: "complete", summary: "Panel reviewed" });
    return ++executing === 1 ? response("", [
      call("panel-write", "write_file", { path: "feature.js", content: "panel change" }),
      call("panel-check", "run_command", { command: "npm test" }),
      call("panel-progress", "report_plan_progress", { step_id: "step-1", status: "completed" }),
      call("panel-diff", "git_diff", {}),
    ]) : response("Ready for review");
  } });
  const renderer = panelHost(h.ctx);
  const dispose = activate(h.ctx);
  t.after(() => { renderer.unmount(); dispose(); });
  const Panel = h.panels[0].component;
  renderer.render(Panel);
  await tick();
  let tree = renderer.render(Panel);
  let button = nodes(tree).find((node) => node.type === "button" && node.children.includes("读取当前配置"));
  assert.ok(button && !button.props.disabled);
  await button.props.onClick();
  tree = renderer.render(Panel);
  const editor = nodes(tree).find((node) => node.type === "textarea" && node.props["aria-label"] === "JSON 配置编辑器");
  const editable = JSON.parse(editor.props.value);
  assert.equal(editable.planner_api_key, "");
  assert.equal(editable.executor_api_key, "");
  editor.props.onChange({ target: { value: JSON.stringify({ ...editable, planner_model: "panel-planner" }) } });
  tree = renderer.render(Panel);
  button = nodes(tree).find((node) => node.type === "button" && node.children.includes("导入 JSON 配置"));
  await button.props.onClick();
  assert.equal(h.data.get("config.planner_model"), "panel-planner");
  assert.equal(h.data.get("config.planner_api_key"), PLANNER_KEY);
  tree = renderer.render(Panel);
  nodes(tree).find((node) => node.type === "textarea" && node.props["aria-label"] !== "JSON 配置编辑器")
    .props.onChange({ target: { value: "Implement from the panel" } });
  tree = renderer.render(Panel);
  nodes(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  const controller = renderer.controller();
  assert.ok(controller?.engine?.snapshot, `controller facade not found: ${JSON.stringify(controller && Object.keys(controller))}`);
  const approved = new Set();
  await until(() => {
    tree = renderer.render(Panel);
    const state = controller.engine.snapshot();
    if (state.pendingApproval && !approved.has(state.pendingApproval.id)) {
      const approvalButton = nodes(tree).find((node) => node.type === "button" && node.children.includes("批准"));
      assert.ok(approvalButton);
      approved.add(state.pendingApproval.id);
      approvalButton.props.onClick();
    }
    assert.notEqual(state.phase, "error", JSON.stringify(state.error));
    return state.phase === "complete";
  });
  assert.equal(approved.size, 2);
  assert.equal(controller.engine.snapshot().artifact.steps[0].status, "completed");
  assert.equal(JSON.parse(h.requests[0].body).model, "panel-planner");
  assert.equal(JSON.stringify(tree).includes(PLANNER_KEY), false);
  assert.equal(JSON.stringify(tree).includes(EXECUTOR_KEY), false);
});

test("panel persists Review/Auto selection and exposes plan approval actions before execution", async (t) => {
  let planning = 0;
  let executing = 0;
  const h = host({
    values: { ...configured(), planApprovalMode: "review" },
    http: (request) => request.url.includes("planner.example")
      ? response(++planning === 1 ? plan() : { type: "complete", summary: "Reviewed" })
      : ++executing === 1 ? response("", [
        call("review-check", "run_command", { command: "npm test" }),
        call("review-progress", "report_plan_progress", { step_id: "step-1", status: "completed" }),
        call("review-diff", "git_diff", {}),
      ]) : response("Ready for Planner review"),
  });
  const renderer = panelHost(h.ctx);
  const dispose = activate(h.ctx);
  t.after(() => { renderer.unmount(); dispose(); });
  const Panel = h.panels[0].component;
  renderer.render(Panel);
  await tick();
  let tree = renderer.render(Panel);
  let auto = nodes(tree).find((node) => node.type === "button" && node.children.includes("Auto"));
  assert.equal(auto.props["aria-pressed"], false);
  await auto.props.onClick();
  assert.equal(h.data.get("config.planApprovalMode"), "auto");
  tree = renderer.render(Panel);
  let review = nodes(tree).find((node) => node.type === "button" && node.children.includes("Review"));
  await review.props.onClick();
  assert.equal(h.data.get("config.planApprovalMode"), "review");

  tree = renderer.render(Panel);
  nodes(tree).find((node) => node.type === "textarea" && node.props["aria-label"] === "输入任务")
    .props.onChange({ target: { value: "Implement under plan review" } });
  tree = renderer.render(Panel);
  nodes(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  const controller = renderer.controller();
  await until(() => Boolean(controller.engine.snapshot().pendingPlanApproval));
  tree = renderer.render(Panel);
  assert.ok(nodes(tree).some((node) => node.type === "button" && node.children.includes("批准执行")));
  assert.ok(nodes(tree).some((node) => node.type === "button" && node.children.includes("打回修改")));
  assert.equal(h.requests.filter(({ url }) => url.includes("executor.example")).length, 0);

  nodes(tree).find((node) => node.type === "button" && node.children.includes("批准执行")).props.onClick();
  const approved = new Set();
  await until(() => {
    tree = renderer.render(Panel);
    const state = controller.engine.snapshot();
    if (state.pendingApproval && !approved.has(state.pendingApproval.id)) {
      const action = nodes(tree).find((node) => node.type === "button" && node.children.includes("批准"));
      assert.ok(action);
      approved.add(state.pendingApproval.id);
      action.props.onClick();
    }
    assert.notEqual(state.phase, "error", JSON.stringify(state.error));
    return state.phase === "complete";
  });
  assert.equal(h.requests.filter(({ url }) => url.includes("executor.example")).length, 2);
  assert.ok(approved.size > 0);
});

test("explicit denial never dispatches the denied write to the host", async (t) => {
  let plannerCalls = 0;
  let executorCalls = 0;
  const h = host({ http: (request) => {
    if (request.url.includes("planner.example")) return response(++plannerCalls === 1 ? plan() : { type: "answer", answer: "Stopped" });
    return ++executorCalls === 1 ? response("", [call("denied-write", "write_file", { path: "feature.js", content: "x" })]) : response("User denied the operation");
  } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const { engine } = runtime.createController({ workspacePath: WORKSPACE });
  let approvals = 0;
  engine.subscribe((state) => { if (state.pendingApproval) { approvals += 1; engine.approve(state.pendingApproval.id, false); } });
  await engine.submit("Implement");
  assert.equal(approvals, 1);
  assert.equal(h.executions.some(({ action }) => action === "write_file" || action === "run_command"), false);
});

test("approval tokens are one-shot, call-bound, generation-checked and fail closed", async () => {
  const h = host();
  const toolbox = createEngineToolbox({ ctx: h.ctx, workspacePath: WORKSPACE, assertActive() {} });
  let active = true;
  let grants = 0;
  const context = { toolCallId: "call-1", assertCurrent() { if (!active) throw new Error("stale"); }, requestApproval: async () => { grants += 1; return true; } };
  const input = { path: "feature.js", content: "x" };
  await toolbox.dispatch("executing", "write_file", input, context);
  await assert.rejects(toolbox.dispatch("executing", "write_file", input, context), /consumed/);
  await assert.rejects(toolbox.dispatch("executing", "write_file", input), /approval token/);
  active = false;
  await assert.rejects(toolbox.dispatch("executing", "write_file", input, { ...context, requestApproval: async () => true }), /stale/);
  await assert.rejects(toolbox.dispatch("planning", "write_file", input, context), /stale|approval token|not available/);
  assert.equal(grants, 1);
  assert.equal(h.executions.length, 1);
});

test("default config import round-trip keeps blank keys, writes flat host fields, and switches mocked Anthropic transport", async (t) => {
  const h = host({ http: (request) => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ type: "answer", answer: "Anthropic works" }) }] }) }) });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  const root = defaultConfig();
  const receipt = await controller.importConfig(JSON.stringify(root));
  assert.ok(receipt.message.includes("留空"));
  assert.equal(h.data.get("config.planner_api_key"), PLANNER_KEY);
  assert.equal(h.data.get("config.executor_api_key"), EXECUTOR_KEY);
  assert.equal(h.writes.some(({ key }) => key.endsWith("_api_key")), false);
  await controller.importConfig(JSON.stringify({ planner_protocol: "anthropic", planner_base_url: "https://anthropic.example/v1", planner_model: "claude-model", planner_reasoning: { max_tokens: 2048, temperature: 0.1 } }));
  const exported = JSON.parse(await controller.exportConfig());
  assert.equal(exported.planner_api_key, "");
  assert.equal(exported.executor_api_key, "");
  assert.equal(exported.planner_protocol, "anthropic");
  await controller.importConfig(JSON.stringify(exported));
  const result = await controller.engine.submit("Explain this code");
  assert.equal(result.phase, "complete");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, "https://anthropic.example/v1/messages");
  assert.equal(h.requests[0].headers["x-api-key"], PLANNER_KEY);
  const body = JSON.parse(h.requests[0].body);
  assert.equal(body.model, "claude-model");
  assert.equal(body.max_tokens, 2048);
  assert.equal(h.writes.every(({ key }) => key.startsWith("config.")), true);
});

test("new protocols and independent custom headers round-trip through config without provider dispatch", async (t) => {
  const h = host();
  const store = createConfigStore(h.ctx);
  t.after(() => store.dispose());
  await store.ready();
  const patch = {
    planner_protocol: "openai_responses",
    planner_http_headers: { "X-Route-Name": "planner", "OpenAI-Organization": "planner-org" },
    executor_protocol: "gemini",
    executor_http_headers: { "X-Route-Name": "executor", "X-Tenant": "tenant-2" },
    executor_reasoning: { temperature: 1.5, maxOutputTokens: 2048, stopSequences: ["DONE"] },
  };
  await store.importConfig(JSON.stringify(patch));
  assert.equal(store.role("planner").protocol, "openai_responses");
  assert.equal(store.role("executor").protocol, "gemini");
  assert.deepEqual(store.role("planner").http_headers, patch.planner_http_headers);
  assert.deepEqual(store.role("executor").http_headers, patch.executor_http_headers);
  assert.notStrictEqual(store.role("planner").http_headers, store.role("executor").http_headers);
  assert.deepEqual(h.data.get("config.planner_http_headers"), patch.planner_http_headers);
  assert.deepEqual(h.data.get("config.executor_http_headers"), patch.executor_http_headers);
  const exported = JSON.parse(await store.exportConfig());
  assert.equal(exported.planner_protocol, "openai_responses");
  assert.equal(exported.executor_protocol, "gemini");
  assert.deepEqual(exported.planner_http_headers, patch.planner_http_headers);
  assert.deepEqual(exported.executor_http_headers, patch.executor_http_headers);
});

test("each native protocol and custom headers can be assigned independently to either role", async (t) => {
  const h = host();
  const store = createConfigStore(h.ctx);
  t.after(() => store.dispose());
  await store.ready();
  for (const protocol of ["openai", "openai_responses", "anthropic", "gemini", "codex_cli"]) {
    const headers = { "x-openai-actor-authorization": `route-${protocol}` };
    const patch = {
      planner_protocol: protocol,
      planner_http_headers: headers,
      executor_protocol: protocol,
      executor_http_headers: { ...headers, "x-role": "executor" },
    };
    await store.importConfig(JSON.stringify(patch));
    assert.equal(store.role("planner").protocol, protocol);
    assert.deepEqual(store.role("planner").http_headers, headers);
    assert.equal(store.role("executor").protocol, protocol);
    assert.deepEqual(store.role("executor").http_headers, { ...headers, "x-role": "executor" });
  }
});

test("Codex CLI argv reaches the process bridge unchanged with shell disabled", async (t) => {
  const codexBin = String.raw`C:\Users\azhou\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`;
  const h = host({ values: {
    ...configured(),
    planner_protocol: "codex_cli",
    planner_model: "gpt-6.1-sol",
    planner_codex_bin: codexBin,
    planner_reasoning: { effort: "low" },
  } });
  const runtime = createRuntime(h.ctx);
  t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  await controller.ready();

  const state = await controller.engine.submit("What is 2 + 2?");

  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.equal(state.answer, "4");
  assert.deepEqual(h.requests, [], "codex_cli must not use the HTTP bridge");
  assert.equal(h.processInvocations.length, 1, "a quick answer starts only Planner");
  assert.equal(h.processInvocations[0].bin, codexBin);
  assert.equal(h.processInvocations[0].cwd, WORKSPACE);
  assert.equal(h.processInvocations[0].shell, false);
  assert.deepEqual(h.processInvocations[0].args.slice(0, 13), [
    "exec", "--json", "--ephemeral", "--sandbox", "read-only", "-C", WORKSPACE,
    "-m", "gpt-6.1-sol", "-c", "approval_policy=never", "-c", 'model_reasoning_effort="low"',
  ]);
  assert.match(h.processInvocations[0].args.at(-1), /What is 2 \+ 2\?/);
  assert.deepEqual(state.usage.planner, {
    input_tokens: 20, output_tokens: 2, total_tokens: 22, cached_input_tokens: 8,
  });
  assert.deepEqual(state.usage.executor, {
    input_tokens: 0, output_tokens: 0, total_tokens: 0,
  });
});

test("custom headers reject malformed, unsafe, and protocol-controlled values before writing", async (t) => {
  const h = host();
  const store = createConfigStore(h.ctx);
  t.after(() => store.dispose());
  await store.ready();
  for (const headers of [
    [], { "bad header": "value" }, { "X-Test": 1 }, { "X-Test": "line one\r\nX-Injected: yes" },
    { Authorization: "Bearer example" }, { "X-Goog-Api-Key": "example" },
    { "Anthropic-Version": "2023-06-01" }, { "Content-Type": "text/plain" },
    JSON.parse('{"__proto__":"unsafe"}'),
  ]) {
    await assert.rejects(store.importConfig(JSON.stringify({ planner_http_headers: headers })));
  }
  assert.equal(h.writes.length, 0);
});

test("invalid config is rejected before any writes and a later corrected import succeeds", async (t) => {
  const h = host();
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  for (const patch of [
    { unknown_field: true }, { planner_protocol: "client" }, { planner_model: 1 }, { planner_api_key: "bad\rkey" },
    { planner_base_url: "http://example.com/v1" }, { planner_base_url: "https://user:pass@example.com" },
    { planner_base_url: "https://example.com?key=secret" }, { planner_reasoning: [] },
    { planner_reasoning: { tools: [] } }, { planner_reasoning: { temperature: 3 } },
    { executor_protocol: "anthropic", executor_reasoning: { thinking: { type: "enabled", budget_tokens: 100 } } },
    { max_tool_rounds: 0 },
    { planApprovalMode: "manual" }, { planApprovalMode: null }, { planApprovalMode: true },
    { max_escalations: 0 }, { max_escalations: 21 }, { max_escalations: "3" }, { max_escalations: 1.5 },
    { max_tools_per_step: 0 }, { max_tools_per_step: 1001 }, { max_tools_per_step: "40" }, { max_tools_per_step: 2.5 },
  ]) await assert.rejects(controller.importConfig(JSON.stringify(patch)));
  assert.equal(h.writes.length, 0);
  await controller.importConfig(JSON.stringify({ planner_model: "fixed-model" }));
  assert.equal(JSON.parse(await controller.exportConfig()).planner_model, "fixed-model");
});

test("own config events reset undefined/null to defaults, other plugins are ignored", async (t) => {
  const h = host({ values: { ...configured(), planner_reasoning: { temperature: 1 }, max_tool_rounds: 40 } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  await controller.exportConfig();
  h.data.set("config.planner_reasoning", undefined);
  h.data.set("config.max_tool_rounds", null);
  const reads = h.reads.length;
  await h.ctx.events.emit("plugin-config://changed", { pluginId: "other" });
  assert.equal(h.reads.length, reads);
  assert.equal(JSON.parse(await controller.exportConfig()).max_tool_rounds, 40);
  await h.ctx.events.emit("plugin-config://changed", { pluginId: h.ctx.pluginId });
  const config = JSON.parse(await controller.exportConfig());
  assert.deepEqual(config.planner_reasoning, { temperature: 0.2 });
  assert.equal(config.max_tool_rounds, 24);
});

test("config refresh errors fail subsequent requests visibly without sending HTTP", async (t) => {
  const h = host();
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  await controller.exportConfig();
  h.data.set("config.planner_base_url", "http://unsafe.example");
  await assert.rejects(h.ctx.events.emit("plugin-config://changed", { pluginId: h.ctx.pluginId }));
  const result = await controller.engine.submit("Explain");
  assert.equal(result.phase, "error");
  assert.match(result.error.message, /HTTPS/);
  assert.equal(h.requests.length, 0);
  await controller.importConfig(JSON.stringify({ planner_base_url: "https://fixed.example/v1" }));
  assert.equal((await controller.engine.submit("Explain again")).phase, "complete");
});

test("async emit rejection is surfaced after save and never leaks a credential", async (t) => {
  const h = host({ emit: async () => { throw new Error(`event rejected ${PLANNER_KEY}`); } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  await assert.rejects(controller.importConfig(JSON.stringify({ planner_model: "saved-model" })), (error) => {
    assert.match(error.message, /已保存.*通知失败/);
    assert.equal(error.message.includes(PLANNER_KEY), false);
    return true;
  });
  assert.equal(h.data.get("config.planner_model"), "saved-model");
  assert.equal(JSON.parse(await controller.exportConfig()).planner_model, "saved-model");
});

test("failed storage writes roll back earlier fields and keep the previous configuration", async (t) => {
  const h = host({ set: async (_key, value) => { if (value === "reject-model") throw new Error("host rejected"); } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  await assert.rejects(controller.importConfig(JSON.stringify({ planner_base_url: "https://new.example/v1", planner_model: "reject-model" })), /回滚/);
  assert.equal(h.data.get("config.planner_base_url"), "https://planner.example/v1");
  assert.equal(h.data.get("config.planner_model"), "planner-model");
});

test("nested arrays/objects and exact keys are sanitized with no this binding", async (t) => {
  const h = host();
  const store = createConfigStore(h.ctx); t.after(() => store.dispose());
  await store.ready();
  const sanitize = store.sanitize;
  const safe = sanitize({ artifact: { steps: [{ title: PLANNER_KEY, values: [[{ key: EXECUTOR_KEY }]] }] }, recentActivity: [{ message: PLANNER_KEY }] });
  assert.equal(safe.artifact.steps[0].title, "[REDACTED]");
  assert.equal(safe.artifact.steps[0].values[0][0].key, "[REDACTED]");
  assert.equal(safe.recentActivity[0].message, "[REDACTED]");
});

test("provider answer/error echoes never expose either key to snapshots or activity", async (t) => {
  let fail = false;
  const h = host({ http: () => fail
    ? { status: 400, body: JSON.stringify({ error: { message: `${PLANNER_KEY} ${EXECUTOR_KEY}` } }) }
    : response({ type: "answer", answer: `${PLANNER_KEY} ${EXECUTOR_KEY}` }) });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const states = [];
  const controller = runtime.createController({ workspacePath: WORKSPACE, onState: (state) => states.push(state) });
  assert.equal((await controller.engine.submit("Explain")).phase, "complete");
  fail = true;
  assert.equal((await controller.engine.submit("Again")).phase, "error");
  const text = JSON.stringify([states, controller.engine.snapshot(), await controller.exportConfig()]);
  assert.equal(text.includes(PLANNER_KEY), false);
  assert.equal(text.includes(EXECUTOR_KEY), false);
});

test("dispose cancels pending approvals and unload cancels every live engine", async () => {
  const h = host({ http: (request) => request.url.includes("planner.example") ? response(plan()) : response("", [call("waiting", "write_file", { path: "feature.js", content: "x" })]) });
  const runtime = createRuntime(h.ctx);
  const one = runtime.createController({ workspacePath: WORKSPACE });
  const two = runtime.createController({ workspacePath: WORKSPACE });
  const runOne = one.engine.submit("first");
  const runTwo = two.engine.submit("second");
  await until(() => one.engine.snapshot().pendingApproval && two.engine.snapshot().pendingApproval);
  one.dispose(); one.dispose();
  assert.equal(one.engine.snapshot().phase, "idle");
  assert.equal(one.engine.snapshot().pendingApproval, null);
  assert.throws(() => one.engine.submit("no"), /释放/);
  runtime.dispose(); runtime.dispose();
  assert.equal(two.engine.snapshot().phase, "idle");
  assert.equal(two.engine.snapshot().pendingApproval, null);
  await Promise.all([runOne, runTwo]);
  assert.equal(h.executions.length, 0);
});

test("review options hydrate asynchronously, persist flat fields, and hot update every controller", async (t) => {
  const h = host({ values: { ...configured(), planApprovalMode: "review", max_escalations: 7, max_tools_per_step: 123 } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const changes = [];
  const one = runtime.createController({ workspacePath: WORKSPACE, onState: (state) => changes.push(state) });
  const two = runtime.createController({ workspacePath: WORKSPACE });
  const subscribed = [];
  two.engine.subscribe((state) => subscribed.push(state));
  const config = JSON.parse(await one.exportConfig());
  assert.equal(config.planApprovalMode, "review");
  assert.equal(one.engine.snapshot().planApprovalMode, "review");
  assert.equal(changes.at(-1).planApprovalMode, "review", "initial ready must publish without any engine transition");
  assert.equal(subscribed.at(-1).planApprovalMode, "review");
  assert.equal(one.engine.snapshot().maxEscalations, 7);
  assert.equal(one.engine.snapshot().maxToolsPerStep, 123);
  await one.setPlanApprovalMode("auto");
  assert.equal(h.data.get("config.planApprovalMode"), "auto");
  assert.equal(two.engine.snapshot().planApprovalMode, "auto");
  await one.importConfig(JSON.stringify({ max_escalations: 20, max_tools_per_step: 1000 }));
  assert.equal(two.engine.snapshot().maxEscalations, 20);
  assert.equal(two.engine.snapshot().maxToolsPerStep, 1000);
  await one.importConfig(JSON.stringify({ max_escalations: 1, max_tools_per_step: 1 }));
  const exported = JSON.parse(await two.exportConfig());
  assert.equal(exported.max_escalations, 1);
  assert.equal(exported.max_tools_per_step, 1);
  assert.equal(exported.planner_api_key, "");
  assert.equal(exported.executor_api_key, "");
  h.data.delete("config.planApprovalMode");
  h.data.delete("config.max_escalations");
  h.data.delete("config.max_tools_per_step");
  await h.ctx.events.emit("plugin-config://changed", { pluginId: h.ctx.pluginId });
  assert.equal(changes.at(-1).planApprovalMode, "auto");
  assert.equal(changes.at(-1).maxEscalations, 3);
  assert.equal(changes.at(-1).maxToolsPerStep, 40);
});

test("review mode approval rejects stale ids, returns feedback to Planner, and blocks credentials throughout the run", async (t) => {
  let planning = 0;
  const h = host({ values: { ...configured(), planApprovalMode: "review" }, http: (request) => {
    if (request.url.includes("planner.example")) {
      planning += 1;
      return response(plan());
    }
    return response("", [call("review-write", "write_file", { path: "feature.js", content: "x" })]);
  } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  const other = runtime.createController({ workspacePath: WORKSPACE });
  const run = controller.engine.submit("Implement with review");
  await until(() => controller.engine.snapshot().pendingPlanApproval);
  const first = controller.engine.snapshot().pendingPlanApproval;
  assert.equal(controller.engine.snapshot().phase, "awaiting_plan_approval");
  assert.equal(controller.engine.snapshot().uiPhase, "REVIEW");
  assert.equal(h.requests.filter(({ url }) => url.includes("executor.example")).length, 0);
  assert.equal(controller.approvePlan("stale-id", true), false);
  await assert.rejects(controller.importConfig(JSON.stringify({ planner_api_key: "replacement-credential" })), /取消当前任务/);
  await assert.rejects(other.importConfig(JSON.stringify({ executor_model: "changed" })), /取消当前任务/);
  assert.equal(h.data.get("config.planner_api_key"), PLANNER_KEY);
  assert.equal(controller.approvePlan(first.id, false, "先增加离线验证"), true);
  await until(() => controller.engine.snapshot().pendingPlanApproval?.id !== first.id && controller.engine.snapshot().pendingPlanApproval);
  const second = controller.engine.snapshot().pendingPlanApproval;
  assert.notEqual(second.id, first.id);
  assert.equal(controller.approvePlan(first.id, true), false);
  assert.ok(h.requests.some(({ body }) => body.includes("先增加离线验证")));
  assert.equal(controller.engine.approvePlan(second.id, true), true);
  await until(() => controller.engine.snapshot().pendingApproval);
  const write = controller.engine.snapshot().pendingApproval;
  assert.equal(h.executions.length, 0, "plan approval does not authorize writes");
  await controller.setPlanApprovalMode("auto");
  assert.equal(controller.engine.snapshot().planApprovalMode, "auto");
  assert.equal(controller.engine.snapshot().pendingApproval.id, write.id);
  assert.equal(h.data.get("config.planApprovalMode"), "auto");
  await assert.rejects(controller.engine.importConfig(JSON.stringify({ executor_api_key: "new-secret" })), /取消当前任务/);
  controller.engine.cancel();
  await run;
  assert.equal(controller.engine.snapshot().pendingPlanApproval, null);
  assert.equal(controller.approvePlan(second.id, true), false);
  assert.ok(planning >= 2);
});

test("runtime counts aggregate Provider repair usage once and exposes identical isolated snapshots, callbacks and results", async (t) => {
  let planning = 0;
  let executing = 0;
  const h = host({ http: (request) => {
    if (request.url.includes("planner.example")) {
      planning += 1;
      if (planning === 1) {
        const malformed = JSON.parse(response("", [call("malformed", "read_file", {})], { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }).body);
        malformed.choices[0].message.tool_calls[0].function.arguments = '{"path":';
        return { status: 200, body: JSON.stringify(malformed) };
      }
      return response(planning === 2 ? plan() : { type: "complete", summary: "Checked" }, [], { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
    }
    executing += 1;
    return executing === 1 ? response("", [
      call("count-write", "write_file", { path: "feature.js", content: "updated" }),
      call("count-check", "run_command", { command: "npm test" }),
      call("count-progress", "report_plan_progress", { step_id: "step-1", status: "completed" }),
      call("count-diff", "git_diff", {}),
    ], { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 }) : response("Ready", [], { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 });
  } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const states = [];
  const observed = [];
  const controller = runtime.createController({ workspacePath: WORKSPACE, onState: (state) => states.push(state) });
  const other = runtime.createController({ workspacePath: WORKSPACE });
  const seen = new Set();
  controller.engine.subscribe((state) => {
    observed.push(state);
    if (state.pendingApproval && !seen.has(state.pendingApproval.id)) {
      seen.add(state.pendingApproval.id);
      controller.engine.approve(state.pendingApproval.id, true);
    }
  });
  const result = await controller.engine.submit("Count real tokens");
  assert.equal(result.phase, "complete", JSON.stringify(result.error));
  const expected = {
    planner: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    executor: { input_tokens: 18, output_tokens: 10, total_tokens: 28 },
  };
  assert.equal(planning, 3);
  assert.equal(executing, 2);
  assert.deepEqual(result.usage, expected);
  assert.deepEqual(states.at(-1).usage, expected);
  assert.deepEqual(observed.at(-1).usage, expected);
  assert.deepEqual(controller.engine.snapshot().usage, expected);
  assert.equal(other.engine.snapshot().usage.planner.total_tokens, 0);
  result.usage.planner.total_tokens = 99999;
  observed.at(-1).usage.executor.total_tokens = 99999;
  assert.deepEqual(controller.engine.snapshot().usage, expected);
  assert.equal(JSON.stringify(states).includes(PLANNER_KEY), false);
  assert.equal(JSON.stringify(states).includes(EXECUTOR_KEY), false);
  controller.engine.cancel();
  assert.deepEqual(controller.engine.snapshot().usage, expected, "cancel does not erase already billed calls");
});

test("Anthropic usage reaches the same runtime contract and survives repeated submissions", async (t) => {
  const h = host({ values: { ...configured(), planner_protocol: "anthropic" }, http: () => ({
    status: 200, body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ type: "answer", answer: "ok" }) }], usage: { input_tokens: 9, output_tokens: 4 } }),
  }) });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  assert.equal((await controller.engine.submit("First")).usage.planner.total_tokens, 13);
  const second = await controller.engine.submit("Second");
  assert.deepEqual(second.usage.planner, { input_tokens: 18, output_tokens: 8, total_tokens: 26 });
  assert.deepEqual(second.usage.executor, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
});

test("failed native repair usage is counted once on error and never erased by a later success", async (t) => {
  let attempts = 0;
  let repaired = false;
  const h = host({ http: () => {
    if (repaired) return response({ type: "answer", answer: "fixed" }, [], { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
    attempts += 1;
    const payload = JSON.parse(response("", [call(`invalid-${attempts}`, "read_file", {})], { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }).body);
    payload.choices[0].message.tool_calls[0].function.arguments = '{"path":';
    return { status: 200, body: JSON.stringify(payload) };
  } });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const states = [];
  const controller = runtime.createController({ workspacePath: WORKSPACE, onState: (state) => states.push(state) });
  const failed = await controller.engine.submit("Read with broken arguments");
  assert.equal(failed.phase, "error");
  assert.equal(attempts, 3, "initial request plus two bounded repairs");
  assert.deepEqual(failed.usage.planner, { input_tokens: 9, output_tokens: 3, total_tokens: 12 });
  assert.deepEqual(states.at(-1).usage, failed.usage);
  assert.deepEqual(controller.engine.snapshot().usage, failed.usage);
  assert.equal(h.executions.length, 0);
  repaired = true;
  const complete = await controller.engine.submit("Try after provider correction");
  assert.equal(complete.phase, "complete");
  assert.deepEqual(complete.usage.planner, { input_tokens: 13, output_tokens: 5, total_tokens: 18 });
});

test("runtime refuses an unsafe cumulative token sum without publishing partial counters", async (t) => {
  let calls = 0;
  const h = host({ http: () => response({ type: "answer", answer: "ok" }, [], ++calls === 1
    ? { prompt_tokens: Number.MAX_SAFE_INTEGER - 1, completion_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER - 1 }
    : { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2 }) });
  const runtime = createRuntime(h.ctx); t.after(() => runtime.dispose());
  const controller = runtime.createController({ workspacePath: WORKSPACE });
  const first = await controller.engine.submit("First");
  assert.equal(first.phase, "complete");
  const second = await controller.engine.submit("Second");
  assert.equal(second.phase, "error");
  assert.match(second.error.message, /safe integer/);
  assert.deepEqual(second.usage, first.usage);
  assert.deepEqual(controller.engine.snapshot().usage, first.usage);
});
