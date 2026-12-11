import assert from "node:assert/strict";
import test from "node:test";
import { renderPanel } from "./test-renderer.js";
function textOf(node) { return node && typeof node === "object" ? (node.children ?? []).map(textOf).join("") : String(node ?? ""); }

// A deterministic hook renderer: effects run after render, and callbacks/setters
// trigger a subsequent render, including cleanup on dependency change/unmount.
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

test("task panel contains no settings form, JSON editor or context cards", () => {
  const engine = engineFixture(); const view = renderPanel(() => ({ engine }));
  assert.equal(view.find(node => node.props['aria-label'] === 'JSON 配置编辑器').length, 0);
  assert.doesNotMatch(view.text(), /模型与连接设置|高级 JSON 编辑|Shared Context/);
  view.unmount();
});
