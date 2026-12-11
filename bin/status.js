export function reasoningLabel(config = {}) {
  const options = config.reasoning ?? {};
  if (options.thinking?.type === "disabled" || options.thinkingConfig?.thinkingBudget === 0) return "none";
  const budget = options.thinking?.budget_tokens ?? options.budget_tokens ?? options.thinkingConfig?.thinkingBudget;
  if (budget != null) return `budget ${budget}`;
  return options.effort ?? options.reasoning_effort ?? options.thinkingConfig?.thinkingLevel ?? "default";
}

export function renderStatus(state) {
  const lines = ["OC Orchestrator"];
  for (const role of ["planner", "executor"]) {
    const provider = state.providers?.[role] ?? {};
    const channel = provider.protocol === "host_agent" ? `${provider.engine}${provider.providerId ? ` / ${provider.providerId}` : ""}` : provider.protocol || "未配置渠道";
    lines.push(`${role === "planner" ? "Planner" : "Executor"}: ${provider.model || "未配置模型"} [${reasoningLabel(provider)}] (${channel})`);
  }
  lines.push(`阶段: ${state.phase ?? "idle"}`);
  for (const [key, title] of [["shared", "Shared Context"], ["planner", "Planner Context"], ["executor", "Executor Context"]]) {
    const metric = state.contextMetrics?.[key] ?? {};
    const chars = metric.characters ?? 0;
    const limit = metric.limitCharacters ?? (state.contextWindowTokens ?? 128000) * 4;
    const ratio = metric.ratio ?? chars / limit;
    const tokens = metric.actualTokens == null ? "实际 Token 未提供" : `最近请求实际输入 ${metric.actualTokens} Token`;
    lines.push(`${title}: ${chars}/${limit} 字符 (${(ratio * 100).toFixed(1)}%) · 估算 ${metric.estimatedTokens ?? Math.ceil(chars / 4)} Token · ${tokens} · 已压缩 ${metric.compactionCount ?? 0} 次`);
    const checkpoint = [...(state.contextMetrics?.checkpoints ?? [])].reverse().find((item) => item.scope === key);
    if (checkpoint) lines.push(`  最近压缩: ${checkpoint.beforeTokens} → ${checkpoint.afterTokens} Token · 节省 ${checkpoint.savedTokens} Token`);
  }
  lines.push(`自动压缩: ${state.autoCompactEnabled === false ? "关闭" : "开启"} · 触发 ${((state.autoCompactThreshold ?? .75) * 100).toFixed(0)}%${state.contextMetrics?.compactionPending ? " · 等待当前请求/工具批次结束后压缩" : ""}。Token 按字符估算，实际输入单独列示。`);
  for (const role of ["planner", "executor"]) {
    const u = state.usage?.[role] ?? {};
    const cached = u.cached_input_tokens ?? 0;
    const ratio = u.input_tokens ? cached * 100 / u.input_tokens : 0;
    lines.push(`${role}: 输入 ${u.input_tokens ?? 0} · 输出 ${u.output_tokens ?? 0} · 总计 ${u.total_tokens ?? 0} Token · 缓存 ${cached} (${ratio.toFixed(2)}%)`);
  }
  return lines.join("\n");
}
