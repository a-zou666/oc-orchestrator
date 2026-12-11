const h = (r, tag, props, ...children) => r.createElement(tag, props, ...children);
export function reasonLabel(reasoning = {}) {
  return reasoning?.effort ?? reasoning?.reasoning_effort ?? reasoning?.thinkingConfig?.thinkingLevel ??
    (reasoning?.thinking?.type === 'disabled' ? 'none' : reasoning?.thinking?.budget_tokens ?? reasoning?.budget_tokens ?? reasoning?.thinkingConfig?.thinkingBudget ?? '默认');
}
export function changeReasoning(protocol, prior = {}, level, budget) {
  const next = { ...prior };
  for (const key of ['effort', 'reasoning_effort', 'thinking', 'thinkingConfig', 'budget_tokens']) delete next[key];
  if (level === 'default') return next;
  if (protocol === 'anthropic') {
    next.thinking = level === 'none' ? { type: 'disabled' } : { type: 'enabled', budget_tokens: Number(budget || { low: 1024, medium: 4096, high: 8192 }[level] || 2048) };
    if (level !== 'none') next.max_tokens = Math.max(next.max_tokens ?? next.maxTokens ?? 4096, next.thinking.budget_tokens + 1024);
  } else if (protocol === 'gemini') next.thinkingConfig = level === 'budget' ? { thinkingBudget: Number(budget || 2048) } : level === 'none' ? { thinkingBudget: 0 } : { thinkingLevel: level };
  else next[protocol === 'codex_cli' ? 'effort' : 'reasoning_effort'] = level;
  return next;
}
export function Segments(r, label, value, choices, onChange, disabled = false) {
  return h(r, 'div', { className: 'oc-segments', role: 'group', 'aria-label': label }, ...choices.map(([id, text, unavailable]) =>
    h(r, 'button', { key: id, type: 'button', disabled: disabled || unavailable, 'aria-pressed': value === id, onClick: () => onChange(id) }, text)));
}
export const channelModels = (entry, provider) => (entry?.models ?? []).filter(model => (!model.provider || model.provider === provider) && model.available !== false);
export function catalogStatus(catalog) {
  if (!catalog.length) return '宿主 catalog 返回 0 个引擎，当前没有宿主渠道。';
  return catalog.map(entry => `${entry.label || entry.engine}：available=${entry.available}，readOnly=${entry.readOnly}，${entry.providers.length} 个渠道，${entry.models.length} 个模型${entry.providers.length === 0 && entry.available ? '（使用默认配置）' : ''}`).join('；');
}
export function SettingsFields(r, config, update, disabled, catalog = [], catalogMessage = '') {
  const set = (key, value) => update(prior => ({ ...prior, [key]: value }));
  const row = (label, control, note) => h(r, 'div', { className: 'oc-setting-row' }, h(r, 'span', { className: 'oc-setting-label' }, label),
    h(r, 'div', { className: 'oc-setting-control' }, control, note ? h(r, 'small', { className: 'oc-muted' }, note) : null));
  const input = (label, value, callback, props = {}) => h(r, 'input', { className: 'oc-input', 'aria-label': label, value: value ?? '', disabled, onChange: e => callback(e.target.value), ...props });
  const select = (label, value, choices, callback) => h(r, 'select', { className: 'oc-input', 'aria-label': label, value, disabled, onChange: e => callback(e.target.value) },
    ...choices.map(([id, text, unavailable]) => h(r, 'option', { key: id, value: id, disabled: unavailable }, text)));
  return h(r, 'div', { className: 'oc-settings-cards' }, ...['planner', 'executor'].map(role => {
    const title = role === 'planner' ? 'Planner（规划模型）' : 'Executor（执行模型）';
    const name = role === 'planner' ? 'Planner' : 'Executor';
    const key = field => `${role}_${field}`;
    const protocol = config[key('protocol')];
    const native = protocol === 'host_agent';
    const providerId = config[key('provider_id')];
    const selected = native ? JSON.stringify([config[key('agent_engine')], providerId]) : 'custom';
    const channels = catalog.flatMap(entry => (entry.providers.length ? entry.providers : [{ id: '', label: '默认配置' }]).map(provider => [
      JSON.stringify([entry.engine, provider.id]), `${entry.label || entry.engine}${entry.providers.length ? ' · ' + provider.label : '（默认配置）'}${!entry.available ? '（不可用）' : role === 'planner' && !entry.readOnly ? '（不支持只读）' : ''}`,
      !entry.available || provider.available === false || (role === 'planner' && !entry.readOnly),
    ]));
    if (native && !channels.some(([id]) => id === selected)) channels.push([selected, `${config[key('agent_engine')]} · ${providerId || '默认配置'}（catalog 中不存在）`, true]);
    const entry = catalog.find(item => item.engine === config[key('agent_engine')]);
    const models = channelModels(entry, providerId);
    const reasoning = config[key('reasoning')] ?? {};
    const rawLevel = reasonLabel(reasoning);
    const level = rawLevel === '默认' ? 'default' : typeof rawLevel === 'number' && protocol === 'anthropic' ? ({ 1024: 'low', 4096: 'medium', 8192: 'high' }[rawLevel] ?? '') : rawLevel;
    const headers = Object.entries(config[key('http_headers')] ?? {});
    const modelChoices = [['', models.length ? '请选择模型' : 'catalog 未返回可用模型', true], ...models.map(model => [model.id, model.label])];
    if (config[key('model')] && !models.some(model => model.id === config[key('model')])) modelChoices.push([config[key('model')], `${config[key('model')]}（catalog 中不存在）`, true]);
    return h(r, 'section', { className: 'oc-settings-card', key: role, 'aria-label': title }, h(r, 'h3', null, title),
      row('渠道', select(`${name} 渠道`, selected, [...channels, ['custom', '自定义直连 API']], value => update(prior => {
        if (value === 'custom') return { ...prior, [key('protocol')]: 'openai_responses', [key('agent_engine')]: '', [key('provider_id')]: '', [key('reasoning')]: {} };
        const [engine, provider] = JSON.parse(value);
        const firstModel = channelModels(catalog.find(item => item.engine === engine), provider)[0];
        return { ...prior, [key('protocol')]: 'host_agent', [key('agent_engine')]: engine, [key('provider_id')]: provider, [key('model')]: firstModel?.id ?? '', [key('reasoning')]: {} };
      })), catalogMessage || catalogStatus(catalog)),
      row('模型', native ? select(`${name} 模型`, config[key('model')], modelChoices, value => set(key('model'), value)) : input(`${name} 模型`, config[key('model')], value => set(key('model'), value)),
        native && models.length === 0 ? '该渠道 catalog 未返回可用模型，请检查宿主渠道配置。' : ''),
      row('思考强度', Segments(r, `${name} 思考强度`, level, [['default', '默认'], ['low', '低', native], ['medium', '中', native], ['high', '高', native]],
        value => set(key('reasoning'), changeReasoning(protocol, reasoning, value)), disabled), native ? '宿主 agent.start 仅支持默认思考强度。' : ''),
      !native ? h(r, 'details', { className: 'oc-connection' }, h(r, 'summary', null, '连接参数（协议 / Base URL / API Key / Header）'),
        row('协议', select(`${name} 协议`, protocol, ['openai_responses', 'openai', 'anthropic', 'gemini', 'codex_cli'].map(value => [value, value]), value => update(prior => ({ ...prior, [key('protocol')]: value, [key('reasoning')]: {} })))),
        protocol === 'codex_cli' ? row('Codex 路径', input(`${name} Codex 路径`, config[key('codex_bin')], value => set(key('codex_bin'), value))) : null,
        row('Base URL', input(`${name} Base URL`, config[key('base_url')], value => set(key('base_url'), value), { type: 'url' })),
        row('API Key', input(`${name} API Key`, config[key('api_key')], value => set(key('api_key'), value), { type: 'password', autoComplete: 'new-password', placeholder: '留空保留已保存密钥' })),
        ...headers.map(([header, value], index) => row(`Header ${index + 1}`, h(r, 'div', { className: 'oc-header-row', key: index },
          input(`${name} Header ${index + 1} 名称`, header, next => set(key('http_headers'), Object.fromEntries(headers.map((item, i) => i === index ? [next, item[1]] : item)))),
          input(`${name} Header ${index + 1} 值`, value, next => set(key('http_headers'), Object.fromEntries(headers.map((item, i) => i === index ? [item[0], next] : item))), { type: 'password' }),
          h(r, 'button', { className: 'oc-text-button', type: 'button', disabled, onClick: () => set(key('http_headers'), Object.fromEntries(headers.filter((_, i) => i !== index))) }, '移除')))),
        h(r, 'button', { className: 'oc-text-button', type: 'button', disabled, onClick: () => set(key('http_headers'), { ...config[key('http_headers')], [`X-Custom-${headers.length + 1}`]: '' }) }, '添加 Header')) : null);
  }),
  h(r, 'section', { className: 'oc-settings-card', 'aria-label': '编排与自动压缩' }, h(r, 'h3', null, '编排与自动压缩'),
    row('自动压缩', h(r, 'button', { className: 'oc-switch', role: 'switch', 'aria-label': '自动压缩', 'aria-checked': config.auto_compact_enabled, type: 'button', disabled, onClick: () => set('auto_compact_enabled', !config.auto_compact_enabled) }, h(r, 'span'))),
    row('触发阈值', h(r, 'div', { className: 'oc-unit-input' }, input('触发阈值', Math.round(config.auto_compact_threshold * 100), value => set('auto_compact_threshold', Number(value) / 100), { type: 'number', min: 40, max: 95, required: true }), h(r, 'span', null, '%'))),
    row('上下文上限', h(r, 'div', { className: 'oc-unit-input' }, input('上下文上限', config.context_window_tokens, value => set('context_window_tokens', Number(value)), { type: 'number', min: 1024, max: 2000000, required: true }), h(r, 'span', null, 'Token'))),
    row('默认审批模式', Segments(r, '默认审批模式', config.planApprovalMode, [['auto', 'Auto'], ['review', 'Review']], value => set('planApprovalMode', value), disabled))));
}

export function createSettings(ctx, runtime) {
  const r = ctx.react;
  return function Settings() {
    const [config, setConfig] = r.useState(null);
    const [catalog, setCatalog] = r.useState([]);
    const [catalogMessage, setCatalogMessage] = r.useState('正在读取宿主 catalog…');
    const [message, setMessage] = r.useState('');
    const [busy, setBusy] = r.useState(false);
    const mounted = r.useRef(false);
    r.useEffect(() => {
      let alive = true;
      mounted.current = true;
      const loadConfig = async () => {
        try { await runtime.refreshConfig(); const text = await runtime.exportConfig(); if (alive) setConfig(JSON.parse(text)); }
        catch (error) { if (alive) setMessage(`配置读取失败：${error.message}`); }
      };
      const loadCatalog = async () => {
        try {
          const meta = await ctx.workspace.getMetadata();
          if (!meta?.path) throw new Error('当前工作区路径为空，无法请求 catalog。');
          const entries = await runtime.catalog(meta.path);
          if (alive) { setCatalog(entries); setCatalogMessage(''); }
        } catch (error) { if (alive) setCatalogMessage(`宿主 catalog 读取失败：${error.message}`); }
      };
      void loadConfig();
      void loadCatalog();
      return () => { alive = false; mounted.current = false; };
    }, []);
    const save = async e => {
      e.preventDefault(); setBusy(true); setMessage('');
      try { await runtime.importConfig(JSON.stringify(config)); if (mounted.current) setMessage('已保存，GUI 与 CLI 同步。'); }
      catch (error) { if (mounted.current) setMessage(error.message); }
      finally { if (mounted.current) setBusy(false); }
    };
    return h(r, 'form', { className: 'oc-settings', onSubmit: save },
      config ? SettingsFields(r, config, setConfig, busy, catalog, catalogMessage) : h(r, 'p', null, message || '正在读取设置…'),
      h(r, 'div', { className: 'oc-settings-footer' }, h(r, 'span', { className: 'oc-muted', role: 'status' }, message),
        h(r, 'button', { className: 'oc-button oc-button-primary', type: 'submit', disabled: !config || busy }, busy ? '保存中…' : '保存设置')));
  };
}
