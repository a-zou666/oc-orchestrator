import { completeHostAgent, validateAgentCatalog } from "./host-agent.js";
import { OrchestratorEngine } from "../core/orchestrator-engine.js";
import { createProvider } from "../providers/index.js";
import { createConfigStore } from "./config.js";
import { createEngineToolbox } from "./toolbox.js";

const ACTIVE_PHASES = new Set(["planning", "executing", "escalated", "awaiting_plan_approval", "paused"]);
const USAGE_FIELDS = ["input_tokens", "output_tokens", "total_tokens"];
const emptyUsage = () => Object.fromEntries(USAGE_FIELDS.map((field) => [field, 0]));

export function createRuntime(ctx, { settings, settingsPollMs = 2000 } = {}) {
  let disposed = false;
  let configRevision = 0;
  let configurationError = null;
  const controllers = new Set();
  const workspaceControllers = new Map();
  const store = createConfigStore(ctx, {
    settings,
    onChange: (options) => {
      configurationError = null;
      configRevision += 1;
      for (const controller of controllers) controller.setOptions(options);
    },
    onError: (error) => {
      configurationError = error.message;
      console.error("[OC Orchestrator]", error.message);
      for (const controller of controllers) controller.configError(error.message);
    },
  });
  const configListener = ctx.events.on("plugin-config://changed", (event) => {
    if (!disposed && event?.pluginId === ctx.pluginId && !store.ownsEvent(event)) return store.refresh();
  });

  let settingsTimer;
  let settingsFingerprint;
  if (settings) {
    const poll = async () => {
      try {
        const raw = await settings.read();
        if (disposed) return;
        const fingerprint = JSON.stringify(raw);
        if (fingerprint !== settingsFingerprint) {
          await store.refresh();
          settingsFingerprint = fingerprint;
        }
      } catch (error) {
        if (!disposed) {
          settingsFingerprint = undefined;
          // refresh records loadError as well as notifying views, so requests
          // cannot proceed with a silently stale configuration.
          try { await store.refresh(); }
          catch (refreshError) { console.error("[OC Orchestrator] 共享设置同步失败", refreshError.message); }
        }
      } finally {
        if (!disposed) settingsTimer = setTimeout(poll, settingsPollMs);
      }
    };
    settingsTimer = setTimeout(poll, settingsPollMs);
  }

  function createController({ workspacePath, onState, onEvent } = {}) {
    if (disposed) throw new Error("插件已释放。");
    let closed = false;
    const subscriptions = new Set();
    const listeners = new Set(typeof onState === "function" ? [onState] : []);
    const usage = { planner: emptyUsage(), executor: emptyUsage() };
    const exposeState = (state) => {
      const providerState = disposed ? {} : {
        ...store.engineOptions,
        configRevision,
        providers: Object.fromEntries(["planner", "executor"].map((role) => {
          const config = store.role(role);
          return [role, {
            protocol: config.protocol, model: config.model, reasoning: config.reasoning,
            engine: config.agent_engine, providerId: config.provider_id,
          }];
        })),
      };
      return store.sanitize({ ...state, ...providerState, usage, configurationError });
    };
    function publish(state = engine.snapshot()) {
      if (closed || disposed) return;
      for (const listener of [...listeners]) listener(exposeState(state));
    }
    function accumulateUsage(role, counters) {
      if (!counters || USAGE_FIELDS.some((field) => !Number.isSafeInteger(counters[field]) || counters[field] < 0) ||
          (counters.cached_input_tokens !== undefined &&
            (!Number.isSafeInteger(counters.cached_input_tokens) || counters.cached_input_tokens < 0))) {
        throw new TypeError(`${role} Provider.complete must return non-negative integer usage counters.`);
      }
      const next = Object.fromEntries(USAGE_FIELDS.map((field) => [field, usage[role][field] + counters[field]]));
      if (counters.cached_input_tokens !== undefined || usage[role].cached_input_tokens !== undefined) {
        next.cached_input_tokens = (usage[role].cached_input_tokens ?? 0) + (counters.cached_input_tokens ?? 0);
      }
      if (USAGE_FIELDS.some((field) => !Number.isSafeInteger(next[field]))) {
        throw new RangeError(`${role} token usage exceeds the safe integer range.`);
      }
      usage[role] = next;
      publish();
    }
    const assertActive = () => {
      if (disposed || closed) throw new Error("控制器已释放。");
    };
    const request = ({ method, url, headers, body }) => {
      assertActive();
      return ctx.bridge.invoke("plugin_http_request", { method, url, headers, body });
    };
    const codexExec = (role) => async (spec = {}) => {
      assertActive();
      if (!spec || typeof spec !== "object" || !Array.isArray(spec.args) ||
          spec.args.some((arg) => typeof arg !== "string")) {
        throw new TypeError("Codex CLI exec requires an args array of strings.");
      }
      const config = store.role(role);
      const timeoutMs = Number.isInteger(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : 120_000;
      return ctx.bridge.invoke("plugin_exec_run", {
        bin: config.codex_bin || "codex",
        args: spec.args,
        cwd: config.codex_cwd || workspacePath,
        shell: false,
        timeoutMs,
      });
    };
    const configuredProvider = (role) => {
      const provider = createProvider({ request, exec: codexExec(role), timeoutMs: 300_000 });
      return {
        get model() { return store.role(role).model; },
        async complete(...args) {
          const completion = args.length === 1
            ? args[0]
            : { system: args[0], messages: args[1], tools: args[2] };
          const callOptions = args.length === 1 ? completion.options ?? completion : args[3];
          if (!completion || !Array.isArray(completion.messages) || !Array.isArray(completion.tools)) {
            throw new TypeError(`${role} completion requires messages and tools arrays.`);
          }
          await store.ready();
          assertActive();
          let result;
          try {
            result = store.role(role).protocol === "host_agent"
              ? await completeHostAgent(ctx, { ...store.role(role), role, workspacePath }, completion, callOptions)
              : await provider.complete(
              { ...store.role(role), role, cwd: store.role(role).codex_cwd || workspacePath }, completion.system, completion.messages, completion.tools,
              callOptions,
            );
          } catch (error) {
            if (error?.usage !== undefined) accumulateUsage(role, error.usage);
            throw error;
          }
          // Provider.complete includes every internal repair request. Count that
          // aggregate once, even when its originating run has since been cancelled.
          accumulateUsage(role, result?.usage);
          return result;
        },
      };
    };
    const safeEvent = (event) => {
      if (!closed && !disposed) return onEvent?.(store.sanitize(event));
    };
    const toolbox = createEngineToolbox({ ctx, workspacePath, onEvent: safeEvent, assertActive });
    const engine = new OrchestratorEngine({
      planner: configuredProvider("planner"),
      executor: configuredProvider("executor"),
      toolbox,
      ...store.engineOptions,
    });
    subscriptions.add(engine.subscribe(publish));
    const owner = {
      setOptions(options) { Object.assign(engine, options); publish(); },
      assertConfigImportAllowed() {
        assertActive();
        if (ACTIVE_PHASES.has(engine.snapshot().phase)) throw new Error("请先取消当前任务，再导入配置。");
      },
      configError(message) { safeEvent({ type: "configuration_error", message }); publish(); },
      dispose() {
        if (closed) return;
        closed = true;
        try { engine.cancel(); }
        finally {
          for (const unsubscribe of subscriptions) unsubscribe();
          subscriptions.clear();
          listeners.clear();
          controllers.delete(owner);
        }
      },
    };
    controllers.add(owner);

    // The panel receives controls, never the raw engine/provider/config objects.
    const facade = Object.freeze({
      snapshot: () => exposeState(engine.snapshot()),
      ready() {
        assertActive();
        return store.ready().then(() => {
          assertActive();
          publish();
          return exposeState(engine.snapshot());
        });
      },
      submit(text) {
        assertActive();
        return engine.submit(text).then(exposeState);
      },
      approve(id, approved) { assertActive(); return engine.approve(id, approved); },
      approvePlan(id, approved, feedback = "") { assertActive(); return engine.approvePlan(id, approved, feedback); },
      cancel() { return exposeState(closed || disposed ? engine.snapshot() : engine.cancel()); },
      compress() { assertActive(); return engine.compress(); },
      importConfig(text) {
        assertActive();
        return store.importConfig(text, { assertAllowed() {
          assertActive();
          for (const controller of controllers) controller.assertConfigImportAllowed();
        } });
      },
      setPlanApprovalMode(mode) {
        assertActive();
        return store.importConfig(JSON.stringify({ planApprovalMode: mode }), { assertAllowed: assertActive });
      },
      exportConfig() { assertActive(); return store.exportConfig(); },
      dispose: owner.dispose,
      subscribe(callback) {
        assertActive();
        if (typeof callback !== "function") throw new TypeError("subscribe callback must be a function.");
        const listener = (state) => callback(state);
        listeners.add(listener);
        const unsubscribe = () => {
          listeners.delete(listener);
          subscriptions.delete(unsubscribe);
        };
        subscriptions.add(unsubscribe);
        listener(exposeState(engine.snapshot()));
        return unsubscribe;
      },
    });
    return Object.freeze({
      engine: facade,
      ready: facade.ready,
      importConfig: facade.importConfig,
      exportConfig: facade.exportConfig,
      approvePlan: facade.approvePlan,
      setPlanApprovalMode: facade.setPlanApprovalMode,
      compress: facade.compress,
      dispose: owner.dispose,
    });
  }

  return {
    createController,
    acquireController({ workspacePath, onState, onEvent } = {}) {
      if (!workspacePath) throw new Error("OC 需要工作区路径。");
      let entry = workspaceControllers.get(workspacePath);
      if (!entry) {
        const events = new Set();
        const controller = createController({ workspacePath, onEvent: (event) => { for (const fn of events) fn(event); } });
        entry = { controller, events };
        workspaceControllers.set(workspacePath, entry);
      }
      if (onEvent) entry.events.add(onEvent);
      const unsubscribe = onState ? entry.controller.engine.subscribe(onState) : () => {};
      return { ...entry.controller, dispose() { unsubscribe(); entry.events.delete(onEvent); } };
    },
    exportConfig: () => store.exportConfig(),
    importConfig: (text) => store.importConfig(text, { assertAllowed() { for (const controller of controllers) controller.assertConfigImportAllowed(); } }),
    async catalog(workspacePath) {
      if (typeof ctx.agent?.catalog !== "function" || typeof ctx.agent?.start !== "function") throw new Error("当前 CC GUI 缺少 ctx.agent.catalog/start；OC 禁止降级。");
      return validateAgentCatalog(await ctx.agent.catalog(workspacePath));
    },
    refreshConfig: () => store.refresh(),
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(settingsTimer);
      configListener();
      try {
        for (const controller of [...controllers]) controller.dispose();
      } finally {
        workspaceControllers.clear();
        store.dispose();
      }
    },
  };
}
