import { reasonLabel, Segments } from './settings.js';
const h = (r, tag, props, ...children) => r.createElement(tag, props, ...children);
const roles = ['planner', 'executor'];
const configured = state => roles.every(role => Boolean(state.providers?.[role]?.model));
const phases = { idle: '空闲', planning: '规划中', executing: '执行中', escalated: '规划中', awaiting_plan_approval: '待审批', paused: '已暂停', complete: '已完成', cancelled: '已取消', error: '异常' };
const tokens = value => value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
export function statusDot(r, active = false) {
  return h(r, 'svg', { className: active ? 'oc-dot oc-dot-active' : 'oc-dot', width: 14, height: 14, viewBox: '0 0 14 14', 'aria-hidden': true }, h(r, 'circle', { cx: 7, cy: 7, r: 3, fill: 'currentColor' }));
}
export function capsuleLabel(state) {
  if (!configured(state)) return 'OC · 未配置';
  if (state.phase === 'planning' || state.phase === 'escalated') return 'OC · 规划中';
  if (state.phase === 'executing') {
    const steps = state.artifact?.steps ?? [];
    const index = steps.findIndex(step => step.status === 'in_progress');
    const current = index >= 0 ? index + 1 : Math.min(steps.length, steps.filter(step => step.status === 'completed').length + 1);
    return `OC · 执行中${steps.length ? ` ${current}/${steps.length}` : ''}`;
  }
  if (['awaiting_plan_approval', 'paused', 'error'].includes(state.phase)) return `OC · ${phases[state.phase]}`;
  const ratio = Math.max(0, ...roles.concat('shared').map(scope => state.contextMetrics?.[scope]?.ratio ?? 0));
  return ratio > 0 ? `OC · ${Math.round(ratio * 100)}%` : 'OC';
}
export function compactView(r, state, actions, busy = false, popoverProps = {}) {
  const metrics = state.contextMetrics ?? {};
  const steps = state.artifact?.steps ?? [];
  const ready = configured(state);
  const usage = roles.reduce((sum, role) => {
    for (const field of Object.keys(sum)) sum[field] += state.usage?.[role]?.[field] ?? 0;
    return sum;
  }, { input_tokens: 0, total_tokens: 0, cached_input_tokens: 0 });
  return h(r, 'div', { className: 'oc-popover', role: 'dialog', 'aria-label': 'OC 编排信息', ...popoverProps },
    h(r, 'header', { className: 'oc-head' }, h(r, 'div', { className: 'oc-phase' }, statusDot(r, ready && ['planning', 'executing', 'escalated'].includes(state.phase)), h(r, 'strong', null, 'OC'), h(r, 'span', { className: 'oc-muted' }, phases[state.phase] ?? state.phase)),
      h(r, 'div', { className: 'oc-head-actions' }, Segments(r, '计划审批模式', state.planApprovalMode ?? 'auto', [['auto', 'Auto'], ['review', 'Review']], actions.mode, busy),
        h(r, 'button', { className: 'oc-icon-button', type: 'button', 'aria-label': '打开 OC 设置', onClick: actions.settings },
          h(r, 'svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
            h(r, 'path', { d: 'm9 3-.6 2.3-2 .9-2.1-.6-2 3.4L4 10.7v2.6l-1.7 1.7 2 3.4 2.1-.6 2 .9L9 21h4l.6-2.3 2-.9 2.1.6 2-3.4-1.7-1.7v-2.6L19.7 9l-2-3.4-2.1.6-2-.9L13 3Z' }), h(r, 'circle', { cx: 11, cy: 12, r: 3 }))))),
    state.configurationError ? h(r, 'div', { role: 'alert', className: 'oc-error' }, state.configurationError) : null,
    ready ? h(r, 'div', { className: 'oc-models' }, ...roles.map(role => {
      const provider = state.providers[role];
      const channel = provider.providerLabel || provider.providerId || provider.engine || provider.protocol;
      return h(r, 'div', { key: role, className: 'oc-model-row' }, h(r, 'span', { className: 'oc-muted' }, role === 'planner' ? 'Planner' : 'Executor'),
        h(r, 'span', { className: 'oc-model-value', title: `${channel} · ${provider.model} [${reasonLabel(provider.reasoning)}]` }, `${channel} · ${provider.modelLabel || provider.model} [${reasonLabel(provider.reasoning)}]`));
    })) : h(r, 'div', { className: 'oc-guide' }, h(r, 'span', null, '尚未配置编排模型'), h(r, 'button', { type: 'button', className: 'oc-text-button', onClick: actions.settings }, '前往设置')),
    ...(ready ? [['shared', 'Shared'], ['planner', 'Planner'], ['executor', 'Executor']].map(([scope, label]) => {
      const item = metrics[scope] ?? {};
      const ratio = item.ratio ?? 0;
      return h(r, 'div', { key: scope, className: 'oc-meter' },
        h(r, 'div', { className: 'oc-meter-label' }, h(r, 'span', null, label), h(r, 'span', { className: 'oc-muted' }, `${tokens(item.estimatedTokens ?? 0)} · ${Math.round(ratio * 100)}%${item.compactionCount ? ` · 压缩 ${item.compactionCount} 次` : ''}`)),
        h(r, 'div', { className: 'oc-bar', role: 'progressbar', 'aria-label': `${label} 上下文占比`, 'aria-valuenow': Math.round(ratio * 100), 'aria-valuemin': 0, 'aria-valuemax': 100 },
          h(r, 'div', { className: 'oc-bar-fill', style: { width: `${Math.max(0, Math.min(100, ratio * 100))}%` } })));
    }) : []),
    ready ? h(r, 'div', { className: 'oc-compress' }, metrics.compactionPending ? h(r, 'small', { role: 'status', className: 'oc-muted' }, '压缩已排队') : null,
      h(r, 'button', { className: 'oc-text-button', type: 'button', disabled: busy || metrics.compactionPending, onClick: actions.compress }, '立即压缩')) : null,
    h(r, 'footer', { className: 'oc-footer oc-muted' }, h(r, 'span', null, `Plan ${steps.filter(step => step.status === 'completed').length}/${steps.length}`),
      h(r, 'span', null, `累计 ${usage.total_tokens} Token · 缓存 ${usage.input_tokens ? Math.round(usage.cached_input_tokens / usage.input_tokens * 100) : 0}%`)));
}
export function openNativePopover(element, trigger, viewport) {
  if (typeof element?.showPopover !== 'function' || typeof element?.hidePopover !== 'function') throw new Error('当前 WebView 不支持原生 Popover；请更新 CC GUI。');
  const position = () => {
    const box = trigger.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(box.left, viewport.innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, box.top - element.offsetHeight - 10)}px`;
  };
  element.showPopover(); position();
  viewport.addEventListener('resize', position);
  viewport.addEventListener('scroll', position, true);
  return () => { viewport.removeEventListener('resize', position); viewport.removeEventListener('scroll', position, true); element.hidePopover(); };
}
export function createCapsule(ctx, runtime) {
  const r = ctx.react;
  return function Capsule() {
    const [state, setState] = r.useState({ phase: 'idle' });
    const [open, setOpen] = r.useState(false);
    const [error, setError] = r.useState('');
    const lastError = r.useRef('');
    const [busy, setBusy] = r.useState(false);
    const controller = r.useRef(null);
    const mounted = r.useRef(false);
    const trigger = r.useRef(null);
    const popover = r.useRef(null);
    const lastState = r.useRef('');
    const reportError = message => {
      if (message !== lastError.current) { lastError.current = message; setError(message); }
    };
    r.useEffect(() => {
      if (!open) return;
      return openNativePopover(popover.current, trigger.current, window);
    }, [open]);
    r.useEffect(() => {
      let alive = true, path, generation = 0, unsubscribe;
      mounted.current = true;
      const publish = next => {
        if (!alive) return;
        const fingerprint = JSON.stringify(next);
        if (fingerprint !== lastState.current) { lastState.current = fingerprint; setState(next); }
      };
      const refresh = async () => {
        const request = ++generation;
        try {
          const metadata = await ctx.workspace.getMetadata();
          if (!alive || request !== generation) return;
          const nextPath = metadata?.path || null;
          if (nextPath === path) { if (path) reportError(''); return; }
          unsubscribe?.(); unsubscribe = null; controller.current?.dispose(); controller.current = null;
          path = nextPath;
          if (!path) { publish({ phase: 'idle' }); throw new Error('当前工作区路径不可用。'); }
          const lease = runtime.acquireController({ workspacePath: path });
          controller.current = lease;
          unsubscribe = lease.engine.subscribe(publish);
          const next = await lease.ready();
          if (alive && request === generation) { publish(next); reportError(''); }
        } catch (failure) { if (alive && request === generation) reportError(failure.message); }
      };
      const configChanged = async event => {
        if (event?.pluginId !== ctx.pluginId || !controller.current) return;
        const lease = controller.current;
        try { const next = await lease.ready(); if (alive && controller.current === lease) { publish(next); reportError(''); } }
        catch (failure) { if (alive && controller.current === lease) reportError(failure.message); }
      };
      const sessionListener = ctx.events.on('session://activated', refresh);
      const configListener = ctx.events.on('plugin-config://changed', configChanged);
      void refresh();
      return () => { alive = false; mounted.current = false; generation++; sessionListener(); configListener(); unsubscribe?.(); controller.current?.dispose(); controller.current = null; };
    }, []);
    const act = async callback => {
      setBusy(true); reportError('');
      try { await callback(); } catch (failure) { if (mounted.current) reportError(failure.message); } finally { if (mounted.current) setBusy(false); }
    };
    const toggle = () => {
      if (!open) void act(() => runtime.refreshConfig());
      setOpen(prior => !prior);
    };
    return h(r, 'div', { className: 'oc-capsule-anchor', onKeyDown: e => { if (e.key === 'Escape') setOpen(false); } },
      h(r, 'button', { className: 'oc-capsule', ref: trigger, type: 'button', 'aria-label': 'OC 编排状态', 'aria-expanded': open, onClick: toggle }, statusDot(r, configured(state) && ['planning', 'executing', 'escalated'].includes(state.phase)), capsuleLabel(state)),
      compactView(r, { ...state, configurationError: error || state.configurationError }, {
        settings: () => ctx.ui.openSettings('oc-orchestrator'),
        compress: () => act(() => {
          if (!controller.current) throw new Error('工作区控制器尚未就绪。');
          return controller.current.compress();
        }),
        mode: mode => act(() => {
          if (!controller.current) throw new Error('工作区控制器尚未就绪。');
          return controller.current.setPlanApprovalMode(mode);
        }),
      }, busy, { ref: popover, popover: 'auto', onToggle: e => { if (e.newState === 'closed') setOpen(false); } }));
  };
}
