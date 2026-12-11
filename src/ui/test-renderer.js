import assert from "node:assert/strict";
export function renderComponent(factory, props, componentFactory, extraContext = {}) {
  const slots = [];
  let cursor = 0;
  let dirty = true;
  let tree;
  let disposed = false;
  let lateUpdates = 0;
  let stateUpdates = 0;
  const effects = [];
  const react = {
    createElement: (type, attributes, ...children) => ({ type, props: attributes ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }),
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, (next) => {
        stateUpdates += 1;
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
  const Component = componentFactory({ react, ...extraContext }, factory);
  const api = {
    flush() {
      for (let rounds = 0; dirty || effects.length; rounds += 1) {
        assert.ok(rounds < 30, "hook render must converge");
        if (dirty) { dirty = false; cursor = 0; tree = Component(props); }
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
    get stateUpdates() { return stateUpdates; },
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

