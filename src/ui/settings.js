const h = (r, tag, props, ...children) => r.createElement(tag, props, ...children);
export function reasonLabel(reasoning = {}) {
  return reasoning?.effort ?? reasoning?.reasoning_effort ?? reasoning?.thinkingConfig?.thinkingLevel ??
    (reasoning?.thinking?.type === "disabled" ? "none" : reasoning?.thinking?.budget_tokens ?? reasoning?.budget_tokens ?? reasoning?.thinkingConfig?.thinkingBudget ?? "默认");
}
export function changeReasoning(protocol, prior = {}, level, budget) {
  const next = { ...prior };
  for (const key of ["effort", "reasoning_effort", "thinking", "thinkingConfig", "budget_tokens"]) delete next[key];
  if (protocol === "anthropic") {
    next.thinking = level === "none" ? { type: "disabled" } : { type: "enabled", budget_tokens: Number(budget || 2048) };
    if (level !== "none") next.max_tokens = Math.max(next.max_tokens ?? next.maxTokens ?? 4096, next.thinking.budget_tokens + 1024);
  } else if (protocol === "gemini") next.thinkingConfig = level === "budget" ? { thinkingBudget: Number(budget || 2048) } : level === "none" ? { thinkingBudget: 0 } : { thinkingLevel: level };
  else next[protocol === "codex_cli" ? "effort" : "reasoning_effort"] = level;
  return next;
}
export function SettingsFields(r, config, update, disabled) {
  const set = (key, value) => update((prior) => ({ ...prior, [key]: value }));
  const input = (label, value, onChange, options = {}) => h(r, "label", { className: "oc-setting-field" }, label,
    h(r, "input", { className: "oc-input", "aria-label": label, value: value ?? "", disabled, onChange: (event) => onChange(event.target.value), ...options }));
  const select = (label, value, values, onChange) => h(r, "label", { className: "oc-setting-field" }, label,
    h(r, "select", { className: "oc-input", "aria-label": label, value, disabled, onChange: (event) => onChange(event.target.value) }, ...values.map((entry) => h(r, "option", { key: entry, value: entry }, entry))));
  return h(r, "div", { className: "oc-settings-grid" }, ...["planner", "executor"].map((role) => {
    const label = role === "planner" ? "Planner（规划）" : "Executor（执行）";
    const key = (name) => `${role}_${name}`;
    const protocol = config[key("protocol")] ?? "openai";
    const reasoning = config[key("reasoning")] ?? {};
    const budget = reasoning.thinking?.budget_tokens ?? reasoning.budget_tokens ?? reasoning.thinkingConfig?.thinkingBudget ?? 2048;
    const rawLevel = reasonLabel(reasoning);
    const level = protocol === "gemini" && rawLevel === 0 ? "none" : typeof rawLevel === "number" ? "budget" : rawLevel === "默认" ? "default" : rawLevel;
    const headers = Object.entries(config[key("http_headers")] ?? {});
    const saveHeaders = (rows) => set(key("http_headers"), Object.fromEntries(rows));
    return h(r, "fieldset", { className: "oc-settings-role", key: role, disabled },
      h(r, "legend", null, label),
      select(`${label} 协议`, protocol, ["codex_cli", "openai_responses", "openai", "anthropic", "gemini"], (value) => update((prior) => ({ ...prior, [key("protocol")]: value, [key("reasoning")]: {} }))),
      input(`${label} 模型`, config[key("model")], (value) => set(key("model"), value), { placeholder: "例如 gpt-6.1-sol" }),
      select(`${label} Thinking / Reasoning`, level, protocol === "anthropic" ? ["default", "none", "budget"] : protocol === "gemini" ? ["default", "none", "low", "medium", "high", "budget"] : ["default", "none", "low", "medium", "high"], (value) => set(key("reasoning"), value === "default" ? {} : changeReasoning(protocol, reasoning, value, budget))),
      level === "budget" ? input(`${label} budget_tokens`, budget, (value) => set(key("reasoning"), changeReasoning(protocol, reasoning, "budget", value)), { type: "number", min: protocol === "anthropic" ? 1024 : 0 }) : null,
      protocol === "codex_cli" ? h(r, "div", null,
        input(`${label} Codex 路径`, config[key("codex_bin")] || "codex", (value) => set(key("codex_bin"), value)),
        input(`${label} Codex 工作目录`, config[key("codex_cwd")], (value) => set(key("codex_cwd"), value)),
        h(r, "p", { className: "oc-muted" }, "CLI 使用本机 Codex 凭证配置；以下 HTTP 设置用于 API 协议。")) : null,
      input(`${label} Base URL`, config[key("base_url")], (value) => set(key("base_url"), value), { type: "url" }),
      input(`${label} API Key`, config[key("api_key")], (value) => set(key("api_key"), value), { type: "password", autoComplete: "new-password", placeholder: "留空保留已保存的密钥" }),
      h(r, "div", { className: "oc-setting-field" }, "自定义 Header", ...headers.map(([name, value], index) => h(r, "div", { className: "oc-header-row", key: index },
        input(`${label} Header ${index + 1} 名称`, name, (next) => saveHeaders(headers.map((row, at) => at === index ? [next, row[1]] : row))),
        input(`${label} Header ${index + 1} 值`, value, (next) => saveHeaders(headers.map((row, at) => at === index ? [row[0], next] : row)), { type: "password", autoComplete: "off" }),
        h(r, "button", { type: "button", className: "oc-button", disabled, onClick: () => saveHeaders(headers.filter((_, at) => at !== index)) }, "移除"))),
        h(r, "button", { type: "button", className: "oc-button", disabled, onClick: () => saveHeaders([...headers, [`X-Custom-${headers.length + 1}`, ""]]) }, `${label} 添加 Header`)));
  }));
}
export function contextCards(r, metrics) {
  if (!metrics) return null;
  return h(r, "div", { className: "oc-context-grid", "aria-label": "实时上下文" }, ...[["shared", "共享 Shared"], ["planner", "Planner Local"], ["executor", "Executor Local"]].map(([role, label]) => {
    const item = metrics[role] ?? {};
    const ratio = role === "executor" ? item.windowRatio ?? item.ratio ?? 0 : item.ratio ?? 0;
    return h(r, "section", { className: "oc-context-card", key: role },
      h(r, "strong", null, label),
      h(r, "div", { className: "oc-code" }, `${item.characters ?? 0} 字符 · ≈${item.estimatedTokens ?? 0} Token`),
      h(r, "div", { className: "oc-muted" }, item.actualTokens == null ? "实测输入：暂无" : `最近请求实测输入：${item.actualTokens} Token`),
      h(r, "progress", { value: Math.min(ratio, 1), max: 1, "aria-label": `${label} 上下文阈值`, title: "监控/剪枝阈值，非模型上下文上限" }),
      h(r, "div", { className: "oc-muted" }, `${(ratio * 100).toFixed(1)}% / ${role === "executor" ? item.windowLimitCharacters ?? item.limitCharacters ?? 40000 : item.limitCharacters ?? 40000} 字符监控阈值`),
      role === "executor" ? h(r, "div", { className: "oc-muted" }, `局部窗口 ${item.windowCharacters ?? item.characters ?? 0} 字符 · 已剪枝 ${item.pruneCount ?? 0} 次`) : null);
  }));
}
