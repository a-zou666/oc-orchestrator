import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsFields, createSettings } from './settings.js';
import { compactView, openNativePopover, createCapsule, capsuleLabel } from './capsule.js';
import { renderComponent } from './test-renderer.js';
import { defaultConfig } from '../plugin/config.js';
const r = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(item => item != null && item !== false) }) };
const text = node => typeof node !== 'object' ? String(node ?? '') : node.children.map(text).join('');
const find = (node, predicate) => typeof node !== 'object' || !node ? [] : [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => find(child, predicate))];
const settle = async view => { for (let i = 0; i < 20; i++) { await Promise.resolve(); view.flush(); } };
const catalog = [
  { engine: 'pi', label: 'Pi', available: true, readOnly: true, providers: [{ id: 'p', label: '渠道一' }], models: [{ id: 'model', label: '模型一', provider: 'p' }], efforts: [] },
  { engine: 'codex', label: 'Codex', available: true, readOnly: false, providers: [], models: [{ id: 'off', label: 'Off', available: false }, { id: 'gpt', label: 'GPT' }], efforts: [] },
  { engine: 'offline', label: 'Offline', available: false, readOnly: true, providers: [], models: [] },
];
test('channel choices include defaults, restrict only Planner readOnly and select the first available model', () => {
  let config = { ...defaultConfig(), planner_protocol: 'host_agent', planner_agent_engine: 'pi', planner_provider_id: 'p', planner_model: 'model', planner_reasoning: {} };
  const update = fn => { config = fn(config); };
  let tree = SettingsFields(r, config, update, false, catalog);
  const control = label => find(tree, n => n.props['aria-label'] === label)[0];
  const id = JSON.stringify(['codex', '']);
  assert.equal(control('Planner 渠道').children.find(n => n.props.value === id).props.disabled, true);
  assert.equal(control('Executor 渠道').children.find(n => n.props.value === id).props.disabled, false);
  assert.match(text(control('Executor 渠道')), /Codex（默认配置）/);
  assert.equal(control('Executor 渠道').children.find(n => n.props.value === JSON.stringify(['offline', ''])).props.disabled, true);
  control('Executor 渠道').props.onChange({ target: { value: id } });
  assert.equal(config.executor_model, 'gpt');assert.equal(config.executor_provider_id, '');assert.deepEqual(config.executor_reasoning, {});
  tree = SettingsFields(r, config, update, false, catalog);
  assert.equal(control('Executor 模型').props.value, 'gpt');
  assert.equal(find(control('Planner 思考强度'), n => n.type === 'button' && !n.props.disabled).length, 1);
  assert.equal(find(tree, n => n.props['aria-label'] === 'Planner Base URL').length, 0);
  control('Planner 渠道').props.onChange({ target: { value: 'custom' } });
  tree = SettingsFields(r, config, update, false, catalog);
  assert.equal(find(tree, n => n.type === 'details')[0].props.open, undefined);
  assert.equal(find(tree, n => n.props['aria-label'] === 'Planner Base URL').length, 1);
  assert.equal(find(tree, n => ['fieldset', 'legend'].includes(n.type)).length, 0);
  assert.match(text(tree), /available=false/);
});
test('settings hydrate and save reasoning and compact controls without custom parameters', async t => {
  let persisted = { ...defaultConfig(), planner_protocol: 'codex_cli', planner_model: 'gpt', planner_reasoning: { effort: 'medium' } };
  const runtime = { refreshConfig: async () => {}, exportConfig: async () => JSON.stringify(persisted), catalog: async () => catalog, importConfig: async value => { persisted = JSON.parse(value); } };
  const view = renderComponent(runtime, {}, createSettings, { workspace: { getMetadata: async () => ({ path: 'F:/project' }) } });
  t.after(() => view.unmount());await settle(view);
  const control = label => view.find(node => node.props['aria-label'] === label)[0];
  assert.equal(control('Planner 模型').props.value, 'gpt');
  find(control('Planner 思考强度'), n => n.type === 'button' && text(n) === '高')[0].props.onClick();view.flush();
  control('触发阈值').props.onChange({ target: { value: '80' } });view.flush();
  control('Executor 渠道').props.onChange({ target: { value: JSON.stringify(['codex', '']) } });view.flush();
  await view.find(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(persisted.planner_reasoning.effort, 'high');assert.equal(persisted.auto_compact_threshold, .8);
  assert.equal(persisted.executor_protocol, 'host_agent');assert.equal(persisted.executor_model, 'gpt');assert.equal(persisted.executor_api_key, '');
  assert.match(view.text(), /GUI 与 CLI 同步/);
});
test('settings config loads independently of missing workspace, catalog rejection or a pending catalog', async t => {
  for (const scenario of ['missing', 'reject', 'pending']) {
    const runtime = { refreshConfig: async () => {}, exportConfig: async () => JSON.stringify(defaultConfig()), catalog: async () => { if (scenario === 'pending') return new Promise(() => {}); throw new Error('catalog unavailable'); } };
    const view = renderComponent(runtime, {}, createSettings, { workspace: { getMetadata: async () => scenario === 'missing' ? null : { path: 'F:/p' } } });
    await settle(view);
    assert.equal(view.button('保存设置').props.disabled, false);
    assert.equal(view.find(n => n.props.className === 'oc-settings-card').length, 3);
    assert.match(view.text(), scenario === 'pending' ? /正在读取宿主 catalog/ : /宿主 catalog 读取失败/);
    view.unmount();assert.equal(view.lateUpdates, 0);
  }
});
test('catalog still loads when config export fails; empty catalog explains its actual state', async () => {
  let calls = 0;
  const runtime = { refreshConfig: async () => {}, exportConfig: async () => { throw new Error('config unreadable'); }, catalog: async () => { calls++;return []; } };
  const view = renderComponent(runtime, {}, createSettings, { workspace: { getMetadata: async () => ({ path: 'F:/p' }) } });
  await settle(view);assert.equal(calls, 1);assert.match(view.text(), /config unreadable/);view.unmount();
  assert.match(text(SettingsFields(r, defaultConfig(), () => {}, false, [])), /catalog 返回 0 个引擎/);
});
const configured = { phase: 'idle', providers: { planner: { protocol: 'codex_cli', model: 'gpt', reasoning: { effort: 'medium' } }, executor: { engine: 'pi', model: 'pi-model' } } };
test('popover is compact, keeps errors inside and omits empty models and bars until configured', () => {
  const calls = [];
  const actions = { compress: () => calls.push('compress'), settings: () => calls.push('settings'), mode: value => calls.push(value) };
  const state = { ...configured, phase: 'executing', contextMetrics: { shared: { estimatedTokens: 1200, ratio: .12, compactionCount: 2 } }, usage: { planner: { input_tokens: 100, total_tokens: 120, cached_input_tokens: 50 } } };
  const tree = compactView(r, state, actions);
  assert.match(text(tree), /gpt \[medium\]/);assert.match(text(tree), /1.2k · 12% · 压缩 2 次/);assert.match(text(tree), /累计 120 Token · 缓存 50%/);
  assert.equal(find(tree, n => n.props.className === 'oc-bar').length, 3);
  assert.equal(find(tree, n => n.props.className === 'oc-bar-fill')[0].props.style.width, '12%');
  assert.equal(find(tree, n => ['progress', 'fieldset', 'legend'].includes(n.type)).length, 0);
  find(tree, n => n.type === 'button' && text(n) === '立即压缩')[0].props.onClick();
  find(tree, n => n.props['aria-label'] === '打开 OC 设置')[0].props.onClick();
  find(tree, n => n.type === 'button' && text(n) === 'Review')[0].props.onClick();
  assert.deepEqual(calls, ['compress', 'settings', 'review']);
  const empty = compactView(r, { configurationError: 'read failed' }, actions);
  assert.match(text(empty), /尚未配置编排模型/);assert.match(text(empty), /read failed/);
  assert.equal(find(empty, n => n.props.className === 'oc-bar' || n.props.className === 'oc-model-row').length, 0);
  assert.equal(text(empty).includes('请在设置中选择模型'), false);
});
test('capsule labels follow the requested idle, unconfigured and running formats', () => {
  assert.equal(capsuleLabel({ phase: 'idle' }), 'OC · 未配置');
  assert.equal(capsuleLabel(configured), 'OC');
  assert.equal(capsuleLabel({ ...configured, contextMetrics: { shared: { ratio: .12 } } }), 'OC · 12%');
  assert.equal(capsuleLabel({ ...configured, phase: 'planning' }), 'OC · 规划中');
  assert.equal(capsuleLabel({ ...configured, phase: 'executing', artifact: { steps: [{ status: 'completed' }, { status: 'in_progress' }, {}, {}, {}] } }), 'OC · 执行中 2/5');
});
test('capsule reads workspace once, follows events without timers or duplicate state and releases only changed paths', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let path = 'F:/one', reads = 0, acquired = 0, released = 0, publish;
  const listeners = new Map();
  const events = { on(topic, fn) { const set = listeners.get(topic) ?? new Set();set.add(fn);listeners.set(topic, set);return () => set.delete(fn); } };
  const emit = async (topic, event) => { for (const fn of listeners.get(topic) ?? []) await fn(event); };
  const runtime = { acquireController({workspacePath}) { acquired++;assert.equal(workspacePath, path);return { engine: { subscribe(fn) { publish = fn;fn(configured);return () => {}; } }, ready: async () => structuredClone(configured), dispose() { released++; } }; } };
  const view = renderComponent(runtime, {}, createCapsule, { pluginId: 'oc', events, workspace: { async getMetadata() { reads++;return { path }; } } });
  await settle(view);assert.equal(reads, 1);assert.equal(acquired, 1);
  const updates = view.stateUpdates;
  t.mock.timers.tick(60_000);await settle(view);assert.equal(reads, 1);
  await emit('session://activated');await settle(view);assert.equal(acquired, 1);assert.equal(released, 0);assert.equal(view.stateUpdates, updates);
  publish(structuredClone(configured));view.flush();assert.equal(view.stateUpdates, updates);
  await emit('plugin-config://changed', { pluginId: 'other' });await settle(view);assert.equal(view.stateUpdates, updates);
  await emit('plugin-config://changed', { pluginId: 'oc' });await settle(view);assert.equal(view.stateUpdates, updates);
  path = 'F:/two';await emit('session://activated');await settle(view);assert.equal(acquired, 2);assert.equal(released, 1);
  view.unmount();assert.equal(released, 2);assert.equal([...listeners.values()].every(set => !set.size), true);
  publish({ phase: 'error' });assert.equal(view.lateUpdates, 0);
});
test('workspace failures are displayed only inside popover and do not add status-row error nodes', async () => {
  const view = renderComponent({}, {}, createCapsule, { events: { on: () => () => {} }, workspace: { getMetadata: async () => { throw new Error('metadata failed'); } } });
  await settle(view);
  const anchor = view.find(n => n.props.className === 'oc-capsule-anchor')[0];
  assert.equal(anchor.children.length, 2);assert.equal(anchor.children[0].type, 'button');assert.equal(anchor.children[1].props.className, 'oc-popover');
  assert.match(text(anchor.children[1]), /metadata failed/);assert.equal(text(anchor.children[0]).includes('metadata failed'), false);view.unmount();
});
test('native popover enters top layer, repositions on viewport movement and disposes listeners', () => {
  const calls = [], listeners = new Map();
  const element = { style: {}, offsetWidth: 300, offsetHeight: 300, showPopover: () => calls.push('show'), hidePopover: () => calls.push('hide') };
  let top = 600;
  const cleanup = openNativePopover(element, { getBoundingClientRect: () => ({ left: 750, top }) }, { innerWidth: 1000, addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: type => listeners.delete(type) });
  assert.equal(element.style.left, '692px');assert.equal(element.style.top, '290px');
  top = 500;listeners.get('resize')();assert.equal(element.style.top, '190px');
  cleanup();assert.equal(listeners.size, 0);assert.deepEqual(calls, ['show', 'hide']);
  assert.throws(() => openNativePopover({}, {}, {}), /不支持原生 Popover/);
});
