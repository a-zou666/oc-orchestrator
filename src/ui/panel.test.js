import assert from "node:assert/strict";
import test from "node:test";
import { createPanel } from "./index.js";

// A deterministic hook renderer: effects run after render, and callbacks/setters
// trigger a subsequent render, including cleanup on dependency change/unmount.
function renderPanel(factory, props = { workspacePath: "F:/project" }) {
  const slots = [];
  let cursor = 0;
  let dirty = true;
  let tree;
  let disposed = false;
  let lateUpdates = 0;
  const effects = [];
  const react = {
    createElement: (type, attributes, ...children) => ({ type, props: attributes ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }),
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, (next) => {
        if (disposed) { lateUpdates += 1; return; }
        const value = typeof next === "function" ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index];
    },
    useEffect(callback, dependencies) {
      const index = cursor++;
      const prior = slots[index];
      if (!prior || dependencies.some((item, i) => !Object.is(item, prior.dependencies[i]))) {
        effects.push(() => {
          prior?.cleanup?.();
          slots[index] = { callback, dependencies, cleanup: callback() };
        });
      }
    },
  };
  const Panel = createPanel({ react }, factory);
  const api = {
    flush() {
      for (let rounds = 0; dirty || effects.length; rounds += 1) {
        assert.ok(rounds < 30, "hook render must converge");
        if (dirty) { dirty = false; cursor = 0; tree = Panel(props); }
        for (const effect of effects.splice(0)) effect();
      }
      return tree;
    },
    update(next) { props = next; dirty = true; return api.flush(); },
    unmount() {
      for (const slot of slots) slot?.cleanup?.();
      disposed = true;
    },
    replayEffects() {
      // Development Strict Mode replays setup/cleanup without dropping refs.
      for (const slot of slots) if (slot?.callback) { slot.cleanup?.(); slot.cleanup = slot.callback(); }
      api.flush();
    },
    find(predicate) {
      api.flush();
      const all = [];
      const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (predicate(node)) all.push(node);
        for (const child of node.children ?? []) visit(child);
      };
      visit(tree);
      return all;
    },
    text() { return textOf(api.flush()); },
    button(label) {
      const matches = api.find((node) => node.type === "button" && textOf(node) === label);
      assert.equal(matches.length, 1, `expected button: ${label}`);
      return matches[0];
    },
    get lateUpdates() { return lateUpdates; },
  };
  api.flush();
  return api;
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node !== "object") return String(node);
  return (node.children ?? []).map(textOf).join("");
}

function engineFixture() {
  const listeners = new Set();
  const calls = [];
  let state = { phase: "idle", recentActivity: [] };
  let resolveApproval;
  const fixture = {
    calls,
    get state() { return state; },
    snapshot: () => state,
    subscribe(callback) { listeners.add(callback); callback(state); return () => listeners.delete(callback); },
    emit(next) { state = { ...state, ...next }; for (const listener of listeners) listener(state); },
    submit(text) {
      calls.push(["submit", text]);
      resolveApproval?.(false);
      resolveApproval = null;
      fixture.emit({ phase: "planning", uiPhase: "PLANNING", pendingApproval: null, activeModel: "planner-custom" });
      return Promise.resolve(state);
    },
    approve(id, decision) {
      calls.push(["approve", id, decision]);
      if (state.pendingApproval?.id !== id) return false;
      resolveApproval?.(decision);
      resolveApproval = null;
      fixture.emit({ pendingApproval: null });
      return true;
    },
    cancel() {
      calls.push(["cancel"]);
      resolveApproval?.(false);
      resolveApproval = null;
      fixture.emit({ phase: "idle", uiPhase: null, pendingApproval: null });
    },
    requestApproval(id = "call-1") {
      const promise = new Promise((resolve) => { resolveApproval = resolve; });
      fixture.emit({ phase: "executing", uiPhase: "EXECUTING", pendingApproval: { id, generation: 1, name: "write_file", input: { path: "a.js", content: "change" } } });
      return promise;
    },
    get listenerCount() { return listeners.size; },
  };
  return fixture;
}

function typeTask(view, text) {
  view.find((node) => node.type === "textarea" && node.props["aria-label"] !== "JSON 配置编辑器")[0].props.onChange({ target: { value: text } });
  view.flush();
}

test("panel renders model, artifact progress, checks, diff, answer, and bounded activity", () => {
  const engine = engineFixture();
  let options;
  const view = renderPanel((received) => { options = received; return { engine, toolbox: {} }; });
  engine.emit({ phase: "executing", activeModel: "executor-custom", artifact: { revision: 2, steps: [{ id: "a", title: "实现", status: "completed" }, { id: "b", title: "验证", status: "in_progress" }], verificationCommands: ["npm test"], replanTriggers: ["接口变化"] }, checks: [{ command: "npm test", status: "passed" }], diff: "+hello", diffSummary: "1 file", answer: "审查完成" });
  options.onEvent({ type: "tool_started", name: "read_file", api_key: "never-in-activity" });
  assert.match(view.text(), /EXECUTING.*executor-custom/s);
  assert.match(view.text(), /1\/2 步完成 · 50%/);
  assert.match(view.text(), /npm test.*接口变化.*\+hello/s);
  assert.doesNotMatch(view.text(), /never-in-activity/);
  assert.equal(view.find((node) => node.type === "progress")[0].props.value, 1);
  assert.equal(options.requestApproval, undefined, "UI must not own a second approval/token path");
  view.unmount();
});

test("engine approval is explicit; rapid interruptions reject pending approval without approving tokens", async () => {
  const engine = engineFixture();
  const view = renderPanel(() => ({ engine }));
  const approved = engine.requestApproval();
  view.button("批准").props.onClick();
  assert.equal(await approved, true);
  assert.deepEqual(engine.calls[0], ["approve", "call-1", true]);
  const denied = engine.requestApproval("call-2");
  view.button("拒绝").props.onClick();
  assert.equal(await denied, false);
  const interrupted = engine.requestApproval("call-3");
  typeTask(view, "增加测试");
  view.find((node) => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  assert.equal(await interrupted, false);
  typeTask(view, "测试也要离线");
  view.find((node) => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  assert.deepEqual(engine.calls.filter((call) => call[0] === "submit"), [["submit", "增加测试"], ["submit", "测试也要离线"]]);
  assert.equal(engine.calls.filter((call) => call[0] === "approve").length, 2);
  assert.doesNotMatch(view.text(), /等待操作审批/);
  const cancelled = engine.requestApproval("call-4");
  view.button("取消执行").props.onClick();
  assert.equal(await cancelled, false);
  view.unmount();
});

test("workspace change/unmount cleans subscriptions, rejects approvals, and drops stale callbacks/promises", async () => {
  const engines = [];
  const callbacks = [];
  const controllers = [];
  let rejectOld;
  const view = renderPanel((options) => {
    callbacks.push(options);
    const engine = engineFixture();
    engines.push(engine);
    const controller = { engine, dispose: () => { controllers.push(engine); engine.cancel(); } };
    return controller;
  });
  const first = engines[0];
  first.submit = () => new Promise((_, reject) => { rejectOld = reject; });
  typeTask(view, "旧任务");
  view.find((node) => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  const pending = first.requestApproval();
  view.update({ workspacePath: "F:/new-project" });
  assert.equal(await pending, false);
  assert.equal(first.listenerCount, 0);
  assert.deepEqual(controllers, [first], "workspace changes must dispose the host controller");
  assert.equal(engines[1].listenerCount, 1);
  callbacks[0].onState({ phase: "error", error: "stale callback" });
  callbacks[0].onEvent({ type: "stale event" });
  rejectOld(new Error("stale rejection"));
  await Promise.resolve();
  assert.doesNotMatch(view.text(), /stale callback|stale event|stale rejection/);
  view.replayEffects();
  assert.equal(engines[1].listenerCount, 0);
  assert.equal(engines[2].listenerCount, 1);
  view.unmount();
  callbacks[2].onState({ phase: "error" });
  callbacks[2].onEvent({ type: "tool_started" });
  assert.equal(engines[2].listenerCount, 0);
  assert.deepEqual(controllers, [first, engines[1], engines[2]], "Strict Mode cleanup and unmount must release each host controller");
  assert.equal(view.lateUpdates, 0);
});

test("JSON editor calls controller config methods, preserves independent reasoning/keys, and redacts failures", async () => {
  const engine = engineFixture();
  const config = { planner_model: "p", planner_base_url: "https://planner.example/v1", planner_api_key: "custom-planner-credential", planner_reasoning: { reasoning_effort: "high" }, executor_model: "e", executor_api_key: "custom-executor-credential", executor_reasoning: { thinking: { type: "enabled", budget_tokens: 2048 } } };
  const imported = [];
  const controller = { engine, exportConfig: async () => config, importConfig: async (text) => { imported.push(text); } };
  const view = renderPanel(() => controller);
  const editor = () => view.find((node) => node.props["aria-label"] === "JSON 配置编辑器")[0];
  await view.button("读取当前配置").props.onClick();
  assert.deepEqual(JSON.parse(editor().props.value), config);
  await view.button("导入 JSON 配置").props.onClick();
  assert.deepEqual(JSON.parse(imported[0]), config);
  assert.doesNotMatch(view.text(), /custom-planner-credential|custom-executor-credential/);
  controller.importConfig = async () => { throw new Error(`bad ${config.planner_api_key} and ${config.executor_api_key}`); };
  await view.button("导入 JSON 配置").props.onClick();
  assert.match(view.text(), /导入失败/);
  assert.doesNotMatch(view.text(), /custom-planner-credential|custom-executor-credential/);
  editor().props.onChange({ target: { value: "{invalid-json" } });
  await view.button("导入 JSON 配置").props.onClick();
  assert.match(view.text(), /JSON 格式无效/);
  assert.equal(imported.length, 1);
  engine.emit({ phase: "executing" });
  assert.equal(view.button("导入 JSON 配置").props.disabled, true);
  view.unmount();
});

test("direct engine, callback-only state, and missing config capabilities are supported visibly", async () => {
  const engine = engineFixture();
  engine.subscribe = undefined;
  let options;
  const view = renderPanel((received) => { options = received; return engine; });
  options.onState({ phase: "complete", answer: "只需 Planner 回答" });
  assert.match(view.text(), /只需 Planner 回答/);
  await view.button("读取当前配置").props.onClick();
  assert.match(view.text(), /尚未提供 exportConfig/);
  view.unmount();
});


test("visual settings hydrate persisted roles, save thinking and custom headers, and restore on remount", async (t) => {
  const engine = engineFixture();
  let persisted = { planner_protocol: "codex_cli", planner_model: "gpt-6.1-sol", planner_reasoning: { effort: "medium" }, planner_api_key: "", executor_protocol: "openai_responses", executor_model: "gpt-6.1-sol", executor_reasoning: { reasoning_effort: "low" }, executor_api_key: "", executor_http_headers: { "X-Project": "oc" } };
  const factory = () => ({ engine, ready: async () => {}, exportConfig: async () => JSON.stringify(persisted), importConfig: async (text) => {
    persisted = JSON.parse(text);
    engine.emit({ providers: Object.fromEntries(["planner", "executor"].map((role) => [role, { model: persisted[`${role}_model`], protocol: persisted[`${role}_protocol`], reasoning: persisted[`${role}_reasoning`] }])) });
  } });
  const view = renderPanel(factory); t.after(() => view.unmount());
  for (let i = 0; i < 8; i++) { await Promise.resolve(); view.flush(); }
  assert.match(view.text(), /Planner: gpt-6.1-sol \[medium\]/);
  assert.match(view.text(), /Executor: gpt-6.1-sol \[low\]/);
  const control = (label) => view.find((node) => node.props["aria-label"] === label)[0];
  assert.equal(control("Planner（规划） 模型").props.value, "gpt-6.1-sol");
  control("Planner（规划） Thinking / Reasoning").props.onChange({ target: { value: "high" } }); view.flush();
  control("Executor（执行） Header 1 值").props.onChange({ target: { value: "project-new" } }); view.flush();
  await view.button("保存设置").props.onClick();
  for (let i = 0; i < 8; i++) { await Promise.resolve(); view.flush(); }
  assert.equal(persisted.planner_reasoning.effort, "high");
  assert.equal(persisted.executor_reasoning.reasoning_effort, "low");
  assert.equal(persisted.executor_http_headers["X-Project"], "project-new");
  assert.match(view.text(), /Planner: gpt-6.1-sol \[high\]/);
  const second = renderPanel(factory); t.after(() => second.unmount());
  for (let i = 0; i < 8; i++) { await Promise.resolve(); second.flush(); }
  assert.match(second.text(), /Planner: gpt-6.1-sol \[high\]/);
  assert.equal(second.find((node) => node.type === "details" && textOf(node).startsWith("高级 JSON 编辑"))[0].props.open, undefined);
});

test("context cards show estimated and actual input, pruning fall and cache subset", () => {
  const engine = engineFixture(); const view = renderPanel(() => ({ engine }));
  const metric = { characters: 39000, estimatedTokens: 9750, actualTokens: 10000, limitCharacters: 40000, ratio: .975, pruneCount: 0 };
  engine.emit({ contextMetrics: { shared: { ...metric, actualTokens: null }, planner: metric, executor: { ...metric, windowCharacters: 39000, windowRatio: .975 } }, usage: { planner: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 5, total_tokens: 105 } } });
  assert.match(view.text(), /共享 Shared.*39000 字符.*实测输入：暂无.*Planner Local.*最近请求实测输入：10000/s);
  assert.match(view.text(), /50 \/ 50.0%/);
  engine.emit({ contextMetrics: { shared: metric, planner: metric, executor: { ...metric, characters: 8000, estimatedTokens: 2000, windowCharacters: 6000, windowRatio: .15, pruneCount: 1 } } });
  assert.match(view.text(), /Executor Local.*8000 字符.*15.0%.*局部窗口 6000 字符 · 已剪枝 1 次/s);
  const bar = view.find((node) => node.props["aria-label"] === "Executor Local 上下文阈值")[0];
  assert.equal(bar.props.value, .15);
  console.log("PANEL: " + view.text().slice(0, view.text().indexOf("计划审批")));
  view.unmount();
});
