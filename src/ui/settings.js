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
export function SettingsFields(r, config, update, disabled, catalog = []) {
  const set = (key, value) => update((prior) => ({ ...prior, [key]: value }));
  const input = (label, value, callback, props = {}) => h(r, 'label', { className: 'oc-setting-field' }, label,
    h(r, 'input', { className: 'oc-input', 'aria-label': label, value: value ?? '', disabled, onChange: e => callback(e.target.value), ...props }));
  const select = (label, value, choices, callback) => h(r, 'label', { className: 'oc-setting-field' }, label,
    h(r, 'select', { className: 'oc-input', 'aria-label': label, value, disabled, onChange: e => callback(e.target.value) },
      ...choices.map(([id, text, unavailable]) => h(r, 'option', { key: id, value: id, disabled: unavailable }, text))));
  return h(r, 'div', { className: 'oc-settings-grid' }, ...['planner', 'executor'].map(role => {
    const label = role === 'planner' ? 'Planner（规划）' : 'Executor（执行）';
    const key = name => `${role}_${name}`;
    const protocol = config[key('protocol')];
    const native = protocol === 'host_agent';
    const selected = native ? JSON.stringify([config[key('agent_engine')], config[key('provider_id')]]) : 'custom';
    const channels = catalog.flatMap(entry => entry.providers.map(provider => [JSON.stringify([entry.engine, provider.id]), `${entry.label} · ${provider.label}${!entry.readOnly ? '（不支持只读工具编排）' : ''}`, !entry.available || !entry.readOnly]));
    const entry = catalog.find(item => item.engine === config[key('agent_engine')]);
    const models = (entry?.models ?? []).filter(item => !item.provider || item.provider === config[key('provider_id')]);
    const reasoning = config[key('reasoning')] ?? {};
    const rawLevel = reasonLabel(reasoning);
    const level = typeof rawLevel === 'number' ? 'budget' : rawLevel === '默认' ? 'default' : rawLevel;
    const budget = reasoning.thinking?.budget_tokens ?? reasoning.budget_tokens ?? reasoning.thinkingConfig?.thinkingBudget ?? 2048;
    const headers = Object.entries(config[key('http_headers')] ?? {});
    return h(r, 'fieldset', { className: 'oc-settings-role', key: role, disabled }, h(r, 'legend', null, label),
      select(`${label} 渠道`, selected, [['', '请选择宿主渠道', true], ...channels, ['custom', '自定义直连 API / CLI']], value => update(prior => {
        if (value === 'custom') return { ...prior, [key('protocol')]: 'openai_responses', [key('agent_engine')]: '', [key('provider_id')]: '', [key('reasoning')]: {} };
        const [engine, provider] = JSON.parse(value);
        return { ...prior, [key('protocol')]: 'host_agent', [key('agent_engine')]: engine, [key('provider_id')]: provider, [key('model')]: '', [key('reasoning')]: {} };
      })),
      native ? select(`${label} 模型`, config[key('model')], [['', '请选择模型', true], ...models.map(model => [model.id, model.label])], value => set(key('model'), value))
        : input(`${label} 模型`, config[key('model')], value => set(key('model'), value)),
      select(`${label} Thinking / Reasoning`, level, (native ? ['default'] : protocol === 'anthropic' ? ['default', 'none', 'budget'] : ['default', 'none', 'low', 'medium', 'high', ...(protocol === 'gemini' ? ['budget'] : [])]).map(value => [value, value === 'default' ? '默认（宿主渠道由 CLI 配置决定）' : value]), value => set(key('reasoning'), value === 'default' ? {} : changeReasoning(protocol, reasoning, value, budget))),
      native ? h(r, 'p', { className: 'oc-muted' }, '宿主 agent.start 不支持覆盖思考强度。仅支持只读渠道；写入由 OC 审批工具执行。') : h(r, 'details', { className: 'oc-section' }, h(r, 'summary', null, '自定义连接参数'),
        select(`${label} 协议`, protocol, ['openai_responses', 'openai', 'anthropic', 'gemini', 'codex_cli'].map(value => [value, value]), value => update(prior => ({ ...prior, [key('protocol')]: value, [key('reasoning')]: {} }))),
        level === 'budget' ? input(`${label} budget_tokens`, budget, value => set(key('reasoning'), changeReasoning(protocol, reasoning, 'budget', value)), { type: 'number', min: 0 }) : null,
        protocol === 'codex_cli' ? input(`${label} Codex 路径`, config[key('codex_bin')], value => set(key('codex_bin'), value)) : null,
        input(`${label} Base URL`, config[key('base_url')], value => set(key('base_url'), value), { type: 'url' }),
        input(`${label} API Key`, config[key('api_key')], value => set(key('api_key'), value), { type: 'password', autoComplete: 'new-password', placeholder: '留空保留已保存密钥' }),
        ...headers.map(([name, value], index) => h(r, 'div', { className: 'oc-header-row', key: index },
          input(`${label} Header ${index + 1} 名称`, name, next => set(key('http_headers'), Object.fromEntries(headers.map((row, i) => i === index ? [next, row[1]] : row)))),
          input(`${label} Header ${index + 1} 值`, value, next => set(key('http_headers'), Object.fromEntries(headers.map((row, i) => i === index ? [row[0], next] : row))), { type: 'password' }),
          h(r, 'button', { className: 'oc-button', type: 'button', onClick: () => set(key('http_headers'), Object.fromEntries(headers.filter((_, i) => i !== index))) }, '移除'))),
        h(r, 'button', { className: 'oc-button', type: 'button', onClick: () => set(key('http_headers'), { ...config[key('http_headers')], [`X-Custom-${headers.length + 1}`]: '' }) }, `${label} 添加 Header`)));
  }),
  h(r, 'fieldset', { className: 'oc-settings-role', disabled }, h(r, 'legend', null, '编排与压缩'),
    h(r, 'label', { className: 'oc-setting-field' }, h(r, 'input', { type: 'checkbox', checked: config.auto_compact_enabled, onChange: e => set('auto_compact_enabled', e.target.checked) }), '自动压缩'),
    input('压缩触发阈值 (%)', Math.round(config.auto_compact_threshold * 100), value => set('auto_compact_threshold', Number(value) / 100), { type: 'number', min: 40, max: 95 }),
    input('上下文窗口 Token 上限', config.context_window_tokens, value => set('context_window_tokens', Number(value)), { type: 'number', min: 1024, max: 2000000 }),
    select('计划审批模式', config.planApprovalMode, [['auto', 'Auto'], ['review', 'Review']], value => set('planApprovalMode', value))));
}

export function createSettings(ctx, runtime) {
  const r = ctx.react;
  return function Settings() {
    const [config, setConfig] = r.useState(null);
    const [catalog, setCatalog] = r.useState([]);
    const [message, setMessage] = r.useState('');
    const [busy, setBusy] = r.useState(false);
    const mounted = r.useRef(false);
    r.useEffect(() => {
      let alive = true;
      mounted.current = true;
      Promise.all([runtime.exportConfig(), ctx.workspace.getMetadata().then(meta => runtime.catalog(meta.path))]).then(([text, entries]) => {
        if (alive) { setConfig(JSON.parse(text)); setCatalog(entries); }
      }).catch(error => { if (alive) setMessage(error.message); });
      return () => { alive = false; mounted.current = false; };
    }, []);
    const save = async e => {
      e.preventDefault(); setBusy(true); setMessage('');
      try { await runtime.importConfig(JSON.stringify(config)); if (mounted.current) setMessage('已保存，GUI 与 CLI 同步。'); }
      catch (error) { if (mounted.current) setMessage(error.message); }
      finally { if (mounted.current) setBusy(false); }
    };
    return h(r, 'form', { className: 'oc-settings', onSubmit: save },
      config ? SettingsFields(r, config, setConfig, busy, catalog) : h(r, 'p', null, message ? '设置与宿主渠道读取失败。' : '正在读取设置与宿主渠道…'),
      h(r, 'button', { className: 'oc-button oc-button-primary', type: 'submit', disabled: !config || busy }, '保存设置'),
      message ? h(r, 'p', { role: 'status', className: 'oc-code' }, message) : null);
  };
}
