import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsFields, createSettings } from './settings.js';
import { compactView, openNativePopover } from './capsule.js';
import { renderPanel } from './test-renderer.js';
import { defaultConfig } from '../plugin/config.js';
const r = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(item => item != null) }) };
const text = node => typeof node !== 'object' ? String(node ?? '') : node.children.map(text).join('');
const find = (node, predicate) => typeof node !== 'object' || !node ? [] : [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => find(child, predicate))];
const catalog = [{ engine: 'pi', label: 'Pi', available: true, readOnly: true, providers: [{ id: 'p', label: '渠道一' }], models: [{ id: 'model', label: '模型一', provider: 'p' }], efforts: [] }, { engine: 'codex', label: 'Codex', available: true, readOnly: false, providers: [{ id: 'c', label: 'CLI' }], models: [], efforts: [] }];
test('native settings use actual channel/model catalog and reject unavailable readonly channels in choices', () => {
  let config = { ...defaultConfig(), planner_protocol: 'host_agent', planner_agent_engine: 'pi', planner_provider_id: 'p', planner_model: 'model', planner_reasoning: {} };
  const tree = SettingsFields(r, config, fn => { config = fn(config); }, false, catalog);
  const channel = find(tree, n => n.props['aria-label'] === 'Planner（规划） 渠道')[0];
  assert.equal(channel.children.find(n => n.props.value === JSON.stringify(['codex', 'c'])).props.disabled, true);
  assert.equal(find(tree, n => n.props['aria-label'] === 'Planner（规划） 模型')[0].children[1].props.value, 'model');
  assert.equal(find(tree, n => n.props['aria-label'] === 'Planner（规划） Thinking / Reasoning')[0].children.length, 1);
  assert.equal(find(tree, n => n.props['aria-label'] === 'Planner（规划） Base URL').length, 0);
  channel.props.onChange({ target: { value: 'custom' } });
  const custom = SettingsFields(r, config, fn => { config = fn(config); }, false, catalog);
  assert.equal(find(custom, n => n.type === 'details')[0].props.open, undefined);
  assert.equal(find(custom, n => n.props['aria-label'] === 'Planner（规划） Base URL').length, 1);
});
test('native settings hydrate persisted values and save role thinking plus shared compact controls', async t => {
  let persisted = { ...defaultConfig(), planner_protocol: 'codex_cli', planner_model: 'gpt-6.1-sol', planner_reasoning: { effort: 'medium' } };
  const runtime = { exportConfig: async () => JSON.stringify(persisted), catalog: async () => catalog, importConfig: async value => { persisted = JSON.parse(value); } };
  const view = renderPanel(runtime, {}, createSettings, { workspace: { getMetadata: async () => ({ path: 'F:/project' }) } });
  t.after(() => view.unmount());
  for (let i = 0; i < 10; i++) { await Promise.resolve(); view.flush(); }
  const control = label => view.find(node => node.props['aria-label'] === label)[0];
  assert.equal(control('Planner（规划） 模型').props.value, 'gpt-6.1-sol');
  control('Planner（规划） Thinking / Reasoning').props.onChange({ target: { value: 'high' } }); view.flush();
  control('压缩触发阈值 (%)').props.onChange({ target: { value: '80' } }); view.flush();
  await view.find(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(persisted.planner_reasoning.effort, 'high');
  assert.equal(persisted.auto_compact_threshold, .8);
  assert.match(view.text(), /GUI 与 CLI 同步/);
});
test('popover renders context fall, compaction counts, role thinking, approval and cache subset', () => {
  const calls = [];
  const actions = { compress: () => calls.push('compress'), settings: () => calls.push('settings'), mode: value => calls.push(value) };
  const state = { phase: 'executing', providers: { planner: { protocol: 'codex_cli', model: 'gpt-6.1-sol', reasoning: { effort: 'medium' } } }, contextMetrics: { shared: { estimatedTokens: 100, ratio: .8, compactionCount: 1 }, executor: { estimatedTokens: 50, ratio: .1, compactionCount: 2 } }, usage: { planner: { input_tokens: 100, total_tokens: 120, cached_input_tokens: 50 } } };
  let tree = compactView(r, state, actions);
  assert.match(text(tree), /gpt-6.1-sol \[medium\]/);
  assert.match(text(tree), /80.0% · 压缩 1 次/);
  assert.match(text(tree), /累计 120 Token · 缓存 50 \(50.0%\)/);
  find(tree, n => n.type === 'button' && text(n) === '立即压缩')[0].props.onClick();
  find(tree, n => n.props['aria-label'] === '打开 OC 设置')[0].props.onClick();
  state.contextMetrics.shared = { estimatedTokens: 20, ratio: .2, compactionCount: 2 };
  tree = compactView(r, state, actions);
  assert.match(text(tree), /20.0% · 压缩 2 次/);
  assert.deepEqual(calls, ['compress', 'settings']);
  console.log('OC POPOVER: ' + text(tree));
});

test('native popover enters top layer, repositions on viewport movement and disposes listeners', () => {
  const calls = [], listeners = new Map();
  const element = { style: {}, offsetWidth: 360, offsetHeight: 300, showPopover: () => calls.push('show'), hidePopover: () => calls.push('hide') };
  let top = 600;
  const cleanup = openNativePopover(element, { getBoundingClientRect: () => ({ left: 750, top }) }, { innerWidth: 1000, addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: type => listeners.delete(type) });
  assert.equal(element.style.left, '632px'); assert.equal(element.style.top, '290px');
  top = 500; listeners.get('resize')(); assert.equal(element.style.top, '190px');
  cleanup(); assert.equal(listeners.size, 0); assert.deepEqual(calls, ['show', 'hide']);
  assert.throws(() => openNativePopover({}, {}, {}), /不支持原生 Popover/);
});
