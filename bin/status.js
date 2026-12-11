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
    lines.push(`${role === "planner" ? "Planner" : "Executor"}: ${provider.model || "未配置模型"} [${reasoningLabel(provider)}] (${provider.protocol || "未配置协议"})`);
  }
  lines.push(`阶段: ${state.phase ?? "idle"}`);
  for (const [key, title] of [["shared", "Shared Context"], ["planner", "Planner Context"], ["executor", "Executor Context"]]) {
    const metric = state.contextMetrics?.[key] ?? {};
    const chars = metric.characters ?? 0;
    const limit = metric.limitCharacters ?? 40000;
    const ratio = metric.ratio ?? chars / limit;
    const tokens = metric.actualTokens == null ? "实际 Token 未提供" : `最近请求实际输入 ${metric.actualTokens} Token`;
    lines.push(`${title}: ${chars}/${limit} 字符 (${(ratio * 100).toFixed(1)}%) · 估算 ${metric.estimatedTokens ?? Math.ceil(chars / 4)} Token · ${tokens}`);
    if (key === "executor") lines.push(`  剪枝窗口: ${metric.windowCharacters ?? chars}/${metric.windowLimitCharacters ?? limit} 字符 · 已剪枝 ${metric.pruneCount ?? 0} 次`);
  }
  lines.push("字符阈值为监控/剪枝阈值；Token 估算不代表模型硬上限。");
  for (const role of ["planner", "executor"]) {
    const u = state.usage?.[role] ?? {};
    const cached = u.cached_input_tokens ?? 0;
    const ratio = u.input_tokens ? cached * 100 / u.input_tokens : 0;
    lines.push(`${role}: 输入 ${u.input_tokens ?? 0} · 输出 ${u.output_tokens ?? 0} · 总计 ${u.total_tokens ?? 0} Token · 缓存 ${cached} (${ratio.toFixed(2)}%)`);
  }
  return lines.join("\n");
}
