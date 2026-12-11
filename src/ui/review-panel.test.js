import assert from "node:assert/strict";
import test from "node:test";
import { createPanel } from "./panel.js";

const textOf = (node) => node == null ? "" : typeof node === "object" ? (node.children ?? []).map(textOf).join("") : String(node);

function reviewPanel({ ready } = {}) {
  const slots = [];
  const effects = [];
  const listeners = new Set();
  const calls = [];
  let cursor = 0;
  let tree;
  let dirty = true;
  let state = { phase: "idle", planApprovalMode: "auto", recentActivity: [] };
  const emit = (patch) => { state = { ...state, ...patch }; for (const listener of listeners) listener(structuredClone(state)); };
  const controller = {
    engine: {
      submit(text) { calls.push(["submit", text]); emit({ phase: "planning", pendingPlanApproval: null }); return Promise.resolve(state); },
      approve(id, approved) { calls.push(["approve", id, approved]); },
      cancel() { calls.push(["cancel"]); emit({ phase: "idle", pendingPlanApproval: null }); },
      snapshot: () => structuredClone(state),
      subscribe(listener) { listeners.add(listener); listener(structuredClone(state)); return () => listeners.delete(listener); },
    },
    approvePlan(id, approved, feedback) {
      calls.push(["approvePlan", id, approved, feedback]);
      if (id !== state.pendingPlanApproval?.id) return false;
      emit({ phase: approved ? "executing" : "planning", pendingPlanApproval: null });
      return true;
    },
    async setPlanApprovalMode(mode) { calls.push(["mode", mode]); emit({ planApprovalMode: mode }); },
    async importConfig(text) { calls.push(["import", text]); },
    async exportConfig() { return JSON.stringify({ planApprovalMode: state.planApprovalMode }); },
  };
  if (ready) controller.ready = ready;
  const react = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child != null && child !== false) }; },
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, (next) => { slots[index].value = typeof next === "function" ? next(slots[index].value) : next; dirty = true; }];
    },
    useRef(initial) { const index = cursor++; slots[index] ??= { current: initial }; return slots[index]; },
    useEffect(setup, deps) {
      const index = cursor++;
      if (!slots[index]) { slots[index] = { deps }; effects.push(() => { slots[index].cleanup = setup(); }); }
    },
  };
  const Panel = createPanel({ react }, () => controller);
  const view = {
    controller, emit, calls,
    flush() {
      let rounds = 0;
      while (dirty || effects.length) {
        assert.ok(++rounds < 30);
        if (dirty) { dirty = false; cursor = 0; tree = Panel({ workspacePath: "F:/workspace" }); }
        for (const effect of effects.splice(0)) effect();
      }
      return tree;
    },
    find(predicate) {
      const result = [];
      const walk = (node) => { if (!node || typeof node !== "object") return; if (predicate(node)) result.push(node); for (const child of node.children) walk(child); };
      walk(view.flush());
      return result;
    },
    button(label) { const [button] = view.find((node) => node.type === "button" && textOf(node) === label); assert.ok(button, `Missing ${label}`); return button; },
    text: () => textOf(view.flush()),
    unmount() { for (const slot of slots) slot.cleanup?.(); },
  };
  view.flush();
  return view;
}

test("mode buttons persist through controller and render acknowledged configuration, including delayed initial hydration", async (t) => {
  const view = reviewPanel(); t.after(() => view.unmount());
  assert.equal(view.button("Auto").props["aria-pressed"], true);
  view.emit({ planApprovalMode: "review" });
  assert.equal(view.button("Review").props["aria-pressed"], true);
  let resolve;
  view.controller.setPlanApprovalMode = (mode) => { view.calls.push(["mode", mode]); return new Promise((done) => { resolve = done; }); };
  const saved = view.button("Auto").props.onClick();
  assert.equal(view.button("Review").props["aria-pressed"], true, "unpersisted mode must not change displayed state");
  assert.equal(view.button("Auto").props.disabled, true);
  view.emit({ planApprovalMode: "auto" });
  resolve();
  await saved;
  assert.equal(view.button("Auto").props["aria-pressed"], true);
  assert.equal(view.button("Auto").props.disabled, false);
  assert.deepEqual(view.calls, [["mode", "auto"]]);
  view.controller.setPlanApprovalMode = async () => { throw new Error("host storage unavailable"); };
  await view.button("Review").props.onClick();
  assert.match(view.text(), /模式保存失败.*host storage unavailable/);
  assert.equal(view.button("Auto").props["aria-pressed"], true);
});

test("initial configuration hydration hides the default mode until the stored mode is published", async (t) => {
  let resolve;
  const view = reviewPanel({ ready: () => new Promise((done) => { resolve = done; }) });
  t.after(() => view.unmount());
  view.emit({ planApprovalMode: "review" });
  assert.match(view.text(), /读取配置中/);
  assert.equal(view.find((node) => node.type === "button" && ["Auto", "Review"].includes(textOf(node))).length, 0);
  assert.equal(view.find((node) => node.type === "button" && node.props.type === "submit")[0].props.disabled, true);
  resolve();
  await Promise.resolve();
  view.flush();
  assert.equal(view.button("Review").props["aria-pressed"], true);
  assert.equal(view.button("Auto").props["aria-pressed"], false);
});

test("review forwards revision-bound feedback and approval, drops stale handlers, and clears opinions for new plans", (t) => {
  const view = reviewPanel(); t.after(() => view.unmount());
  view.emit({ phase: "awaiting_plan_approval", pendingPlanApproval: { id: "first", artifactId: "plan-a", revision: 1, generation: 2 } });
  assert.match(view.text(), /REVIEW.*等待计划审批.*r1.*plan-a/s);
  view.find((node) => node.props["aria-label"] === "计划修改意见")[0].props.onChange({ target: { value: "增加离线验证" } });
  const stale = view.button("批准执行").props.onClick;
  view.button("打回修改").props.onClick();
  assert.deepEqual(view.calls.at(-1), ["approvePlan", "first", false, "增加离线验证"]);
  view.emit({ phase: "awaiting_plan_approval", pendingPlanApproval: { id: "second", artifactId: "plan-a", revision: 2, generation: 2 } });
  assert.equal(view.find((node) => node.props["aria-label"] === "计划修改意见")[0].props.value, "");
  stale();
  assert.equal(view.calls.length, 1);
  view.button("批准执行").props.onClick();
  assert.deepEqual(view.calls.at(-1), ["approvePlan", "second", true, ""]);
  assert.doesNotMatch(view.text(), /等待计划审批/);
  assert.equal(view.calls.some(([name]) => name === "approve"), false, "plan review must never approve a tool token");
});

test("review and paused phases block JSON imports while mode switching and cancellation remain available", async (t) => {
  const view = reviewPanel(); t.after(() => view.unmount());
  const staleImport = view.button("导入 JSON 配置").props.onClick;
  for (const phase of ["awaiting_plan_approval", "paused"]) {
    view.emit({ phase, uiPhase: null });
    assert.equal(view.button("导入 JSON 配置").props.disabled, true);
    assert.equal(view.button("Review").props.disabled, false);
    await staleImport();
    assert.match(view.text(), /请先取消当前任务/);
    await view.button("Review").props.onClick();
    assert.equal(view.button("Review").props["aria-pressed"], true);
    view.button("取消执行").props.onClick();
    assert.equal(view.button("导入 JSON 配置").props.disabled, false);
  }
  assert.equal(view.calls.filter(([name]) => name === "import").length, 0);
  assert.equal(view.calls.filter(([name]) => name === "cancel").length, 2);
});

test("panel renders exact per-role token counters and core non-git diff summaries", (t) => {
  const view = reviewPanel(); t.after(() => view.unmount());
  view.emit({ usage: { planner: { input_tokens: 17, output_tokens: 8, total_tokens: 25 }, executor: { input_tokens: 23, output_tokens: 19, total_tokens: 42 } }, diffSummary: "非 Git 工作区：已记录文件变更" });
  const rows = view.find((node) => node.type === "tr");
  assert.deepEqual(rows.map((row) => row.children.map(textOf)), [["角色", "输入", "输出", "总计", "缓存输入 / 占比"], ["Planner", "17", "8", "25", "0 / 0.0%"], ["Executor", "23", "19", "42", "0 / 0.0%"]]);
  assert.match(view.text(), /非 Git 工作区：已记录文件变更/);
});
