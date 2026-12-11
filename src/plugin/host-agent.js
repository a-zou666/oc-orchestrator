/** Host SDK adapter. Planner requires readOnly; Executor uses the engine's declared capability. */
export function validateAgentCatalog(entries) {
  if (!Array.isArray(entries) || entries.some((e) => !e || typeof e.engine !== 'string' ||
      typeof e.available !== 'boolean' || typeof e.readOnly !== 'boolean' ||
      !Array.isArray(e.providers) || e.providers.some((p) => typeof p.id !== 'string' || typeof p.label !== 'string') ||
      !Array.isArray(e.models) || e.models.some((m) => typeof m.id !== 'string' || typeof m.label !== 'string'))) {
    throw new Error('宿主 agent.catalog 返回结构不符合本机 SDK 契约，OC 不会生成替代渠道。');
  }
  return entries;
}
export async function completeHostAgent(ctx, config, completion, { signal } = {}) {
  if (typeof ctx.agent?.catalog !== 'function' || typeof ctx.agent?.start !== 'function' || typeof ctx.agent?.interrupt !== 'function') {
    throw new Error('当前 CC GUI 缺少 ctx.agent 能力，OC 禁止降级。');
  }
  if (Object.keys(config.reasoning ?? {}).length) throw new Error('宿主 agent.start 不支持思考强度参数，仅允许默认值。');
  const entries = validateAgentCatalog(await ctx.agent.catalog(config.workspacePath));
  const channel = entries.find((e) => e.engine === config.agent_engine);
  if (!channel?.available) throw new Error('选定的宿主 CLI 渠道当前不可用。');
  if (config.role === 'planner' && !channel.readOnly) throw new Error('该宿主 CLI 不支持 readOnly；Planner 需要只读引擎。');
  if (!(channel.providers.length === 0 && config.provider_id === '') && !channel.providers.some((p) => p.id === config.provider_id)) throw new Error('选定的宿主渠道已不存在，请重新选择。');
  const models = channel.models.filter((m) => !m.provider || m.provider === config.provider_id);
  if (!models.some((m) => m.id === config.model && m.available !== false)) throw new Error('选定模型不属于当前宿主渠道。');
  signal?.throwIfAborted();
  const requestId = globalThis.crypto.randomUUID().replaceAll('-', '');
  const runId = `pa-${ctx.pluginId}-${requestId}`;
  const prompt = [completion.system,
    `You are an OC ${config.role} model worker.${channel.readOnly ? ' Native tools are read-only.' : ''} All OC tools, including writes, tests and plan progress, MUST be requested as JSON for OC to approve and execute.`,
    'Return exactly one JSON object: {"text":"your response (including any phase-specific JSON as a string)","toolCalls":[{"id":"unique-id","name":"listed OC tool","input":{}}]}. For tool calls use only the supplied schemas. Do not use Markdown fences.',
    `OC tool schemas: ${JSON.stringify(completion.tools)}`,
    `OC conversation: ${JSON.stringify(completion.messages)}`].join('\n');
  return new Promise((resolve, reject) => {
    let text = '', settled = false, timer;
    const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    let sawUsage = false;
    function finish(error, result) {
      if (settled) return;
      settled = true; clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', abort);
      if (error) { if (sawUsage) error.usage = usage; reject(error); } else resolve(result);
    }
    async function stop(error) {
      try { await ctx.agent.interrupt(runId); }
      catch (failure) { finish(new Error(`${error.message}；中断失败：${failure.message}`)); return; }
      finish(error);
    }
    const abort = () => { void stop(signal.reason instanceof Error ? signal.reason : new Error('宿主 Agent 已取消。')); };
    const unsubscribe = ctx.events.on(`agent://${ctx.pluginId}`, (event) => {
      if (event?.runId !== runId || settled) return;
      try {
        if (event.kind === 'delta') {
          if (typeof event.data !== 'string') throw new Error('宿主 delta 不是 SDK 定义的字符串。');
          text += event.data;
        } else if (event.kind === 'usage') {
          const data = event.data;
          // Pi's input excludes cache; Codex cached_input_tokens is already
          // included. Match the host usage.ts accounting, never count it twice.
          const input = data?.input_tokens ?? data?.input;
          const output = data?.output_tokens ?? data?.output;
          const cached = data?.cached_input_tokens ?? data?.cacheRead ?? 0;
          const written = data?.cache_write_input_tokens ?? data?.cacheWrite ?? 0;
          if (![input, output, cached, written].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('宿主 usage 缺少真实输入/输出 Token 计数。');
          const totalInput = data.cached_input_tokens !== undefined ? input : input + cached + written;
          usage.input_tokens += totalInput;
          usage.output_tokens += output;
          usage.total_tokens += totalInput + output;
          if (data.cached_input_tokens !== undefined || data.cacheRead !== undefined) usage.cached_input_tokens = (usage.cached_input_tokens ?? 0) + cached;
          if (Object.values(usage).some((v) => !Number.isSafeInteger(v) || v < 0)) throw new Error('宿主 usage 计数无效。');
          sawUsage = true;
        } else if (event.kind === 'error') throw new Error(`宿主 Agent 失败：${typeof event.data === 'string' ? event.data : JSON.stringify(event.data)}`);
        else if (event.kind === 'done') {
          if (!sawUsage) throw new Error('宿主 Agent 未提供用量统计，无法确认调用结果。');
          const result = JSON.parse(text);
          if (typeof result.text !== 'string' || !Array.isArray(result.toolCalls) || result.toolCalls.some((c) => !c || typeof c.id !== 'string' || !completion.tools.some((t) => t.name === c.name) || !c.input || typeof c.input !== 'object' || Array.isArray(c.input))) throw new Error('宿主 Agent 未返回符合 OC 契约的 JSON 响应。');
          finish(null, { ...result, usage });
        }
      } catch (error) { finish(error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { void stop(new Error('宿主 Agent 请求超时。')); }, 300000);
    ctx.agent.start({ engine: config.agent_engine, prompt, workspacePath: config.workspacePath,
      model: config.model, providerId: config.provider_id, readOnly: channel.readOnly, requestId }).then((result) => {
      if (result.runId !== runId) finish(new Error('宿主 Agent runId 与请求不匹配。'));
    }, (error) => finish(error));
  });
}
