import { SettingsFields, reasonLabel, contextCards } from "./settings.js";
const h = (react, type, props, ...children) => react.createElement(type, props, ...children);

const PHASE_LABELS = {
  idle: "IDLE",
  planning: "PLANNING",
  executing: "EXECUTING",
  escalated: "ESCALATED",
  awaiting_plan_approval: "REVIEW",
  paused: "PAUSED",
  complete: "COMPLETE",
  error: "ERROR",
};

const CONFIG_EXAMPLE = JSON.stringify({
  planner_protocol: "openai",
  planner_base_url: "https://api.openai.com/v1",
  planner_api_key: "",
  planner_model: "",
  planner_reasoning: { temperature: 0.2 },
  planner_http_headers: {},
  planner_codex_bin: "codex",
  planner_codex_cwd: "",
  executor_protocol: "anthropic",
  executor_base_url: "https://api.anthropic.com",
  executor_api_key: "",
  executor_model: "",
  executor_reasoning: { max_tokens: 4096 },
  executor_http_headers: {},
  executor_codex_bin: "codex",
  executor_codex_cwd: "",
  max_tool_rounds: 24,
  planApprovalMode: "auto",
  max_escalations: 3,
  max_tools_per_step: 40,
}, null, 2);

function errorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  return [error.code, error.message].filter(Boolean).join(": ") || String(error);
}

function configErrorText(error, text) {
  let message = errorText(error);
  // Redact known values without parsing possibly invalid editor text again.
  for (const match of text.matchAll(/"[^"\r\n]*(?:api[_-]?key|token|secret)[^"\r\n]*"\s*:\s*"([^"\r\n]+)"/gi)) {
    message = message.split(match[1]).join("[REDACTED]");
  }
  return message.replace(/\b(?:sk|rk|key|token)-[A-Za-z0-9_-]+/gi, "[REDACTED]");
}

function activityLabel(event) {
  if (!event || typeof event !== "object") return "工具活动";
  const name = event.name ? ` ${event.name}` : "";
  const labels = {
    approval_requested: `等待审批${name}`,
    approval_denied: `已拒绝${name}`,
    tool_started: `开始${name}`,
    tool_finished: `完成${name}`,
    plan_progress: `计划步骤更新${event.step_id ? `：${event.step_id}` : ""}`,
  };
  return labels[event.type] ?? `${event.type ?? "工具事件"}${name}`;
}

function statusMark(status) {
  if (status === "completed") return "✓";
  if (status === "in_progress") return "◷";
  if (status === "blocked") return "!";
  return "○";
}

export function createPanel(ctx, createController) {
  const react = ctx?.react;
  if (!react || typeof react.createElement !== "function" ||
      typeof react.useState !== "function" || typeof react.useEffect !== "function" ||
      typeof react.useRef !== "function") {
    throw new TypeError("createPanel requires ctx.react with createElement, useState, useEffect, and useRef.");
  }
  if (typeof createController !== "function") throw new TypeError("createPanel requires createController.");

  function Panel({ workspacePath = "" } = {}) {
    const [state, setState] = react.useState({ phase: "idle", recentActivity: [] });
    const [input, setInput] = react.useState("");
    const [localActivity, setLocalActivity] = react.useState([]);
    const [controllerError, setControllerError] = react.useState("");
    const [ready, setReady] = react.useState(false);
    const [configText, setConfigText] = react.useState(CONFIG_EXAMPLE);
    const [settings, setSettings] = react.useState(null);
    const [configStatus, setConfigStatus] = react.useState("");
    const [configBusy, setConfigBusy] = react.useState(false);
    const [configReady, setConfigReady] = react.useState(false);
    const [modeBusy, setModeBusy] = react.useState(false);
    const [planFeedback, setPlanFeedback] = react.useState({ id: null, text: "" });
    const mounted = react.useRef(false);
    const engineRef = react.useRef(null);
    const controllerRef = react.useRef(null);
    const latestState = react.useRef(null);
    const operationGeneration = react.useRef(0);

    react.useEffect(() => {
      mounted.current = true;
      let alive = true;
      operationGeneration.current += 1;
      setReady(false);
      setState({ phase: "idle", recentActivity: [] });
      setInput("");
      setLocalActivity([]);
      setControllerError("");
      setConfigText(CONFIG_EXAMPLE);
      setSettings(null);
      setConfigStatus("");
      setConfigBusy(false);
      setConfigReady(false);
      setModeBusy(false);
      setPlanFeedback({ id: null, text: "" });
      latestState.current = null;
      let engine;
      let unsubscribe;
      const onState = (next) => {
        if (!alive || !next || typeof next !== "object") return;
        latestState.current = next;
        setState(next);
      };
      const onEvent = (event) => {
        if (!alive || /config/i.test(String(event?.type ?? ""))) return;
        const item = { at: new Date().toISOString(), message: activityLabel(event) };
        setLocalActivity((items) => [...items, item].slice(-16));
      };

      try {
        if (!workspacePath.trim()) return () => { alive = false; mounted.current = false; };
        // Engine owns approval identity, input, generation, and promise resolution.
        // Integration must forward toolbox context.requestApproval to that gate.
        const created = createController({ workspacePath, onEvent, onState });
        engine = created?.engine ?? created;
        if (!engine || typeof engine.submit !== "function" || typeof engine.approve !== "function" || typeof engine.cancel !== "function") {
          throw new TypeError("createController must return an engine with submit(), approve(), and cancel().");
        }
        engineRef.current = engine;
        controllerRef.current = created;
        if (typeof engine.subscribe === "function") {
          unsubscribe = engine.subscribe(onState);
        } else if (typeof engine.snapshot === "function") {
          onState(engine.snapshot());
        }
        if (typeof created?.ready !== "function") { setReady(true); setConfigReady(true); }
        else Promise.resolve(created.ready()).then(() => {
          if (!alive || !mounted.current || engineRef.current !== engine) return;
          if (typeof engine.snapshot === "function") onState(engine.snapshot());
          setReady(true);
          setConfigReady(true);
        }).catch((error) => {
          if (alive && mounted.current && engineRef.current === engine) {
            setControllerError(errorText(error));
            setReady(true);
          }
        });
      } catch (error) {
        setControllerError(errorText(error));
      }

      return () => {
        alive = false;
        mounted.current = false;
        operationGeneration.current += 1;
        if (typeof unsubscribe === "function") unsubscribe();
        latestState.current = null;
        const controller = controllerRef.current;
        controllerRef.current = null;
        if (engineRef.current === engine) engineRef.current = null;
        if (typeof controller?.dispose === "function") controller.dispose();
        else if (engine && typeof engine.cancel === "function") engine.cancel();
      };
    }, [workspacePath]);

    const providerSignature = JSON.stringify(state.providers ?? {});
    react.useEffect(() => {
      const controller = controllerRef.current;
      let alive = true;
      if (!configReady || typeof controller?.exportConfig !== "function") return;
      Promise.resolve(controller.exportConfig()).then((value) => {
        if (!alive || controllerRef.current !== controller) return;
        const parsed = typeof value === "string" ? JSON.parse(value) : value;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("配置必须为对象。");
        setSettings(parsed);
        setConfigText(JSON.stringify(parsed, null, 2));
      }).catch((error) => {
        if (alive && controllerRef.current === controller) setConfigStatus(`配置读取失败：${configErrorText(error, "")}`);
      });
      return () => { alive = false; };
    }, [configReady, providerSignature, state.configRevision, workspacePath]);

    const phase = String(state.uiPhase ?? PHASE_LABELS[state.phase] ?? "IDLE").toUpperCase();
    const artifact = state.artifact;
    const steps = Array.isArray(artifact?.steps) ? artifact.steps : [];
    const completed = steps.filter((step) => step.status === "completed").length;
    const progress = steps.length ? Math.round((completed / steps.length) * 100) : 0;
    const engineApproval = state.pendingApproval;
    const activeApproval = engineApproval;
    const planApproval = state.pendingPlanApproval;
    const feedback = planFeedback.id === planApproval?.id ? planFeedback.text : "";
    const approvalMode = state.planApprovalMode ?? "auto";
    const renderedEngine = engineRef.current;
    const running = ["PLANNING", "EXECUTING", "ESCALATED", "REVIEW", "PAUSED"].includes(phase);
    const recent = [
      ...(Array.isArray(state.recentActivity) ? state.recentActivity : []),
      ...localActivity,
    ].sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? ""))).slice(-24);

    const approve = (approved) => {
      if (!activeApproval || renderedEngine !== engineRef.current) return;
      try {
        if (engineApproval) {
          engineRef.current?.approve(engineApproval.id, Boolean(approved));
          return;
        }
      } catch (error) {
        setControllerError(errorText(error));
      }
    };

    const approvePlan = (approved) => {
      const controller = controllerRef.current;
      if (!planApproval || renderedEngine !== engineRef.current || latestState.current?.pendingPlanApproval?.id !== planApproval.id) return;
      try {
        if (typeof controller?.approvePlan !== "function") throw new Error("integration 尚未提供 approvePlan()。");
        if (controller.approvePlan(planApproval.id, approved, feedback) === false) throw new Error("计划审批已失效，请查看当前计划。");
        setPlanFeedback({ id: null, text: "" });
        setControllerError("");
      } catch (error) {
        setControllerError(configErrorText(error, configText));
      }
    };

    const changeMode = async (mode) => {
      const controller = controllerRef.current;
      if (!controller || modeBusy) return;
      if (typeof controller.setPlanApprovalMode !== "function") {
        setConfigStatus("integration 尚未提供 setPlanApprovalMode()。");
        return;
      }
      setModeBusy(true);
      setConfigStatus("");
      try {
        await controller.setPlanApprovalMode(mode);
        if (mounted.current && controllerRef.current === controller) setConfigStatus(`计划审批模式已保存：${mode === "review" ? "Review" : "Auto"}。`);
      } catch (error) {
        if (mounted.current && controllerRef.current === controller) setConfigStatus(`模式保存失败：${configErrorText(error, configText)}`);
      } finally {
        if (mounted.current && controllerRef.current === controller) setModeBusy(false);
      }
    };

    const submit = (event) => {
      event?.preventDefault?.();
      const text = input.trim();
      const engine = engineRef.current;
      if (!text || !engine || !configReady) return;
      const operation = ++operationGeneration.current;
      setControllerError("");
      try {
        // Invalidate before resuming any pending tool promise. Engine submit()
        // owns denial of the previous generation's approval (no UI token cache).
        const result = engine.submit(text);
        setInput("");
        Promise.resolve(result).catch((error) => {
          if (mounted.current && engineRef.current === engine && operation === operationGeneration.current) setControllerError(errorText(error));
        });
      } catch (error) {
        setControllerError(errorText(error));
      }
    };

    const cancel = () => {
      operationGeneration.current += 1;
      try {
        engineRef.current?.cancel();
      } catch (error) {
        setControllerError(errorText(error));
      }
    };

    const transferConfig = async (direction, source = configText) => {
      const controller = controllerRef.current;
      const method = direction === "import" ? "importConfig" : "exportConfig";
      if (!controller) return;
      if (direction === "import" && ["planning", "executing", "escalated", "awaiting_plan_approval", "paused"].includes(latestState.current?.phase?.toLowerCase())) {
        setConfigStatus("请先取消当前任务，再导入配置。");
        return;
      }
      if (typeof controller[method] !== "function") {
        setConfigStatus(`integration 尚未提供 ${method}()。`);
        return;
      }
      if (direction === "import") {
        try {
          const parsed = JSON.parse(source);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("object required");
        } catch {
          setConfigStatus("JSON 格式无效：配置必须是 JSON 对象，请检查编辑器文本。");
          return;
        }
      }
      const currentEngine = engineRef.current;
      const generation = operationGeneration.current;
      const isCurrent = () => mounted.current && controllerRef.current === controller && engineRef.current === currentEngine && generation === operationGeneration.current;
      setConfigBusy(true);
      setConfigStatus("");
      try {
        const result = direction === "import" ? await controller.importConfig(source) : await controller.exportConfig();
        if (!isCurrent()) return;
        if (direction === "export") {
          const exported = typeof result === "string" ? JSON.parse(result) : result;
          if (!exported || typeof exported !== "object" || Array.isArray(exported)) throw new TypeError("exportConfig() must return a JSON object or its JSON text.");
          setConfigText(JSON.stringify(exported, null, 2));
          setSettings(exported);
        }
        setConfigStatus(direction === "import" ? "配置已导入。" : "当前配置已载入编辑器。");
        if (direction === "import") {
          setSettings(JSON.parse(source));
          setConfigText(source);
          setConfigReady(true);
          setControllerError("");
          if (typeof currentEngine?.snapshot === "function") {
            latestState.current = currentEngine.snapshot();
            setState(latestState.current);
          }
        }
      } catch (error) {
        if (isCurrent()) {
          // Provider keys belong only in the editor, never in activity or error logs.
          setConfigStatus(`配置${direction === "import" ? "导入" : "读取"}失败：${configErrorText(error, source)}`);
        }
      } finally {
        if (mounted.current && controllerRef.current === controller) setConfigBusy(false);
      }
    };

    return h(react, "div", { className: "oc-root" },
      h(react, "header", { className: "oc-head" },
        h(react, "div", null,
          h(react, "div", { className: "oc-title" }, "OC Orchestrator"),
          h(react, "div", { className: "oc-phase", role: "status", "aria-live": "polite" }, phase)),
        h(react, "div", { className: "oc-phase", title: state.activeModel ?? "" },
          state.activeRole ? `${state.activeRole} · ` : "",
          state.activeModel ?? "等待任务")),
      h(react, "div", { className: "oc-muted", style: { overflowWrap: "anywhere" } }, workspacePath || "请选择工作区"),
      h(react, "div", { className: "oc-actions", role: "group", "aria-label": "角色模型配置" },
        ...["planner", "executor"].map((role) => {
          const provider = state.providers?.[role];
          const model = provider?.model || settings?.[`${role}_model`];
          const protocol = provider?.protocol || settings?.[`${role}_protocol`];
          const reasoning = provider?.reasoning ?? settings?.[`${role}_reasoning`];
          const label = role === "planner" ? "Planner" : "Executor";
          return h(react, "span", { className: "oc-code", key: role,
            title: `${label}: ${model || (configReady ? "请在设置中填写模型" : "读取配置中…")} [${reasonLabel(reasoning)}] · ${protocol ?? "未配置"}` },
          `${label}: ${model || (configReady ? "请在设置中填写模型" : "读取配置中…")} [${reasonLabel(reasoning)}] · ${protocol ?? "未配置"}`);
        })),
      contextCards(react, state.contextMetrics),
      h(react, "div", { className: "oc-actions", role: "group", "aria-label": "计划审批模式" },
        h(react, "span", null, "计划审批"),
        ...(configReady ? ["auto", "review"].map((mode) => h(react, "button", {
          key: mode, className: "oc-button", type: "button", "aria-pressed": approvalMode === mode,
          disabled: !ready || modeBusy || !configReady, onClick: () => changeMode(mode),
        }, mode === "review" ? "Review" : "Auto")) : [h(react, "span", { className: "oc-muted", role: "status" }, ready ? "配置读取失败" : "读取配置中…")]),
      ),

      h(react, "form", { className: "oc-form", onSubmit: submit },
        h(react, "label", null, "任务或插话",
        h(react, "textarea", {
          className: "oc-textarea",
          value: input,
          onChange: (event) => setInput(event.target.value),
          onKeyDown: (event) => {
            if (!event.isComposing && !event.nativeEvent?.isComposing && (event.ctrlKey || event.metaKey) && event.key === "Enter") submit(event);
          },
          placeholder: running ? "发送新消息，Planner 会先审核当前计划" : "描述要实现的任务，或提出技术问题",
          "aria-label": running ? "向 Planner 发送插话" : "输入任务",
        })),
        h(react, "div", { className: "oc-actions" },
          h(react, "button", {
            className: "oc-button oc-button-primary",
            type: "submit",
            disabled: !input.trim() || !ready || !configReady,
          }, running ? "插话并审核" : "发送给 Planner"),
          running || activeApproval || planApproval ? h(react, "button", {
            className: "oc-button oc-button-danger",
            type: "button",
            onClick: cancel,
          }, "取消执行") : null)),

      planApproval ? h(react, "section", { className: "oc-approval", "aria-live": "assertive" },
        h(react, "div", { className: "oc-section-title" }, "等待计划审批"),
        h(react, "div", { className: "oc-code" }, `Implementation Plan · r${planApproval.revision} · ${planApproval.artifactId}`),
        h(react, "label", null, "修改意见",
          h(react, "textarea", { className: "oc-textarea", "aria-label": "计划修改意见", value: feedback,
            onChange: (event) => setPlanFeedback({ id: planApproval.id, text: event.target.value }),
            placeholder: "描述需要 Planner 调整的内容",
          })),
        h(react, "div", { className: "oc-actions" },
          h(react, "button", { className: "oc-button oc-button-primary", type: "button", onClick: () => approvePlan(true) }, "批准执行"),
          h(react, "button", { className: "oc-button", type: "button", onClick: () => approvePlan(false) }, "打回修改"))) : null,

      activeApproval ? h(react, "section", { className: "oc-approval", "aria-live": "assertive" },
        h(react, "div", { className: "oc-section-title" }, "等待操作审批"),
        h(react, "div", null, activeApproval.name ?? "工具操作"),
        activeApproval.input ? h(react, "pre", { className: "oc-code", style: { maxHeight: 180, overflow: "auto" } }, JSON.stringify(activeApproval.input, null, 2)) : null,
        h(react, "div", { className: "oc-actions" },
          h(react, "button", { className: "oc-button oc-button-primary", type: "button", onClick: () => approve(true) }, "批准"),
          h(react, "button", { className: "oc-button", type: "button", onClick: () => approve(false) }, "拒绝"))) : null,

      h(react, "div", { className: "oc-scroll" },
        h(react, "section", { className: "oc-section", "aria-label": "Token 用量" },
          h(react, "div", { className: "oc-section-title" }, "Token 用量"),
          h(react, "table", { className: "oc-code", style: { width: "100%" } },
            h(react, "thead", null, h(react, "tr", null, ...["角色", "输入", "输出", "总计", "缓存输入 / 占比"].map((label) => h(react, "th", { key: label, scope: "col" }, label)))),
            h(react, "tbody", null, ...["planner", "executor"].map((role) => h(react, "tr", { key: role },
              h(react, "th", { scope: "row" }, role === "planner" ? "Planner" : "Executor"),
              ...["input_tokens", "output_tokens", "total_tokens"].map((field) => h(react, "td", { key: field }, state.usage?.[role]?.[field] ?? 0)),
              h(react, "td", null, `${state.usage?.[role]?.cached_input_tokens ?? 0} / ${state.usage?.[role]?.input_tokens ? ((state.usage[role].cached_input_tokens ?? 0) * 100 / state.usage[role].input_tokens).toFixed(1) : "0.0"}%`)))))),
        h(react, "section", { className: "oc-section", "aria-label": "可视化设置" },
          h(react, "div", { className: "oc-section-title" }, "模型与连接设置"),
          settings ? SettingsFields(react, settings, setSettings, configBusy || running) : h(react, "p", { className: "oc-muted" }, "正在读取已保存配置…"),
          h(react, "button", { className: "oc-button oc-button-primary", type: "button", disabled: !settings || !ready || configBusy || running,
            onClick: () => transferConfig("import", JSON.stringify(settings)) }, "保存设置"),
          configStatus ? h(react, "div", { role: "status", className: "oc-code" }, configStatus) : null),
        h(react, "details", { className: "oc-section" },
          h(react, "summary", { className: "oc-section-title" }, "高级 JSON 编辑"),
          h(react, "p", { className: "oc-muted" }, "Planner / Executor 可独立配置 protocol（openai、openai_responses、anthropic、gemini、codex_cli）、base_url、api_key、model、reasoning 和 http_headers。codex_cli 使用本机 Codex CLI；codex_bin 默认 codex，codex_cwd 留空时使用当前工作区。Planner 强制 read-only，Executor 使用 workspace-write。HTTP 自定义 Header 按角色隔离；API Key 不会写入活动日志。"),
          h(react, "textarea", {
            className: "oc-textarea oc-code",
            value: configText,
            onChange: (event) => setConfigText(event.target.value),
            "aria-label": "JSON 配置编辑器",
            spellCheck: false,
            autoComplete: "off",
            rows: 16,
            disabled: configBusy,
          }),
          h(react, "div", { className: "oc-actions" },
            h(react, "button", { className: "oc-button", type: "button", disabled: !ready || configBusy, onClick: () => transferConfig("export") }, "读取当前配置"),
            h(react, "button", { className: "oc-button oc-button-primary", type: "button", disabled: !ready || configBusy || running, onClick: () => transferConfig("import") }, "导入 JSON 配置")),
          configStatus ? h(react, "div", { role: "status", className: "oc-code" }, configStatus) : null),
        controllerError ? h(react, "section", { className: "oc-section oc-error", role: "alert" }, controllerError) : null,
        state.error ? h(react, "section", { className: "oc-section oc-error", role: "alert" }, errorText(state.error)) : null,
        state.incident ? h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, "交接 / 异常摘要"),
          h(react, "div", { className: "oc-code" }, state.incident.summary ?? state.incident.reason ?? "Planner 正在审查")) : null,
        state.answer ? h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, "Planner 回复"),
          h(react, "div", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, state.answer)) : null,

        artifact ? h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, `Implementation Plan · r${artifact.revision ?? 1}`),
          h(react, "div", { className: "oc-muted", role: "status" }, `${completed}/${steps.length} 步完成 · ${progress}%`),
          h(react, "progress", { value: completed, max: Math.max(steps.length, 1), "aria-label": "计划完成进度", style: { width: "100%" } }),
          h(react, "div", { className: "oc-plan-list" }, ...steps.map((step) => h(react, "div", { className: "oc-row", key: step.id },
            h(react, "span", { className: "oc-mark", "aria-label": step.status }, statusMark(step.status)),
            h(react, "div", null,
              h(react, "div", null, step.title ?? step.name ?? step.id),
              step.description || step.details ? h(react, "div", { className: "oc-muted" }, step.description ?? step.details) : null,
              Array.isArray(step.verificationCommands ?? step.verification) && (step.verificationCommands ?? step.verification).length
                ? h(react, "div", { className: "oc-code" }, (step.verificationCommands ?? step.verification).join("\n")) : null)))),
          h(react, "div", { className: "oc-section" },
            h(react, "div", { className: "oc-section-title" }, "验收命令"),
            h(react, "div", { className: "oc-code" }, (artifact.verificationCommands ?? artifact.verification_commands ?? artifact.verification ?? []).join("\n") || "暂无")),
          h(react, "div", { className: "oc-section" },
            h(react, "div", { className: "oc-section-title" }, "重规划条件"),
            h(react, "ul", null, ...(artifact.replanTriggers ?? artifact.replan_triggers ?? []).map((trigger, index) => h(react, "li", { key: `${index}-${trigger}` }, trigger))))) : null,

        Array.isArray(state.checks) && state.checks.length ? h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, "验证结果"),
          h(react, "div", { className: "oc-plan-list" }, ...state.checks.map((check, index) => h(react, "div", { className: "oc-row", key: `${check.command}-${index}` },
            h(react, "span", { className: check.status === "passed" ? "oc-mark" : "oc-error" }, check.status === "passed" ? "✓" : check.status),
            h(react, "div", null,
              h(react, "div", { className: "oc-code" }, check.command),
              check.latest ? h(react, "div", { className: "oc-muted" }, check.latest) : null))))) : null,

        h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, "Git diff · ", state.diffSummary ?? "尚未采集"),
          state.diff ? h(react, "details", null,
            h(react, "summary", null, "查看 diff"),
            h(react, "pre", { className: "oc-code oc-diff" }, state.diff)) : h(react, "div", { className: "oc-muted" }, "执行器调用 git_diff 后将在这里显示变更。")),

        h(react, "section", { className: "oc-section" },
          h(react, "div", { className: "oc-section-title" }, "活动"),
          recent.length ? h(react, "div", { className: "oc-activity-list", "aria-live": "polite" }, ...recent.map((item, index) => h(react, "div", { className: "oc-row", key: `${item.at ?? index}-${index}` },
            h(react, "span", { className: "oc-mark" }, "·"),
            h(react, "div", null, item.message ?? String(item))))) : h(react, "div", { className: "oc-muted" }, "暂无活动"))));
  }

  return Panel;
}
