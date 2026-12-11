import { reasonLabel } from './settings.js';
const h = (r, tag, props, ...children) => r.createElement(tag, props, ...children);
export function compactView(r, state, actions, busy = false, popoverProps = {}) {
  const metrics = state.contextMetrics ?? {};
  const steps = state.artifact?.steps ?? [];
  const usage = ['planner', 'executor'].reduce((sum, role) => {
    for (const field of Object.keys(sum)) sum[field] += state.usage?.[role]?.[field] ?? 0;
    return sum;
  }, { input_tokens: 0, total_tokens: 0, cached_input_tokens: 0 });
  return h(r, 'div', { className: 'oc-popover', role: 'dialog', 'aria-label': 'OC 编排信息', ...popoverProps },
    h(r, 'header', { className: 'oc-head' }, h(r, 'strong', null, state.uiPhase ?? state.phase ?? 'idle'),
      h(r, 'button', { className: 'oc-button', type: 'button', 'aria-label': '打开 OC 设置', onClick: actions.settings }, '⚙️')),
    state.configurationError ? h(r, 'div', { role: 'alert', className: 'oc-error' }, state.configurationError) : null,
    ...['planner', 'executor'].map(role => {
      const provider = state.providers?.[role] ?? {};
      return h(r, 'div', { key: role, className: 'oc-code' }, `${role === 'planner' ? 'Planner' : 'Executor'}: ${provider.engine || provider.protocol || '读取中'}${provider.providerId ? ' · ' + provider.providerId : ''} · ${provider.model || '请在设置中选择模型'} [${reasonLabel(provider.reasoning)}]`);
    }),
    ...[['shared', 'Shared 共享'], ['planner', 'Planner'], ['executor', 'Executor']].map(([scope, label]) => {
      const item = metrics[scope] ?? {};
      const ratio = item.ratio ?? 0;
      return h(r, 'div', { key: scope, className: 'oc-meter' },
        h(r, 'div', { className: 'oc-meter-label' }, h(r, 'span', null, label), h(r, 'span', null, `≈${item.estimatedTokens ?? 0} Token · ${(ratio * 100).toFixed(1)}% · 压缩 ${item.compactionCount ?? 0} 次`)),
        h(r, 'progress', { value: Math.min(1, ratio), max: 1, 'aria-label': `${label} 上下文占比` }),
        h(r, 'small', { className: 'oc-muted' }, `${item.characters ?? 0} 字符${item.actualTokens == null ? '' : ` · 最近接口输入 ${item.actualTokens} Token`}`));
    }),
    metrics.compactionPending ? h(r, 'small', { role: 'status', className: 'oc-muted' }, '压缩已排队，将在当前模型/工具回合结束后执行。') : null,
    h(r, 'div', { className: 'oc-actions' }, h(r, 'button', { className: 'oc-button', type: 'button', disabled: busy || metrics.compactionPending, onClick: actions.compress }, '立即压缩'),
      h(r, 'span', null, `Plan ${steps.filter(step => step.status === 'completed').length}/${steps.length}`),
      h(r, 'select', { className: 'oc-input oc-mode', 'aria-label': '计划审批模式', value: state.planApprovalMode ?? 'auto', disabled: busy, onChange: e => actions.mode(e.target.value) },
        h(r, 'option', { value: 'auto' }, 'Auto'), h(r, 'option', { value: 'review' }, 'Review'))),
    h(r, 'small', { className: 'oc-muted' }, `累计 ${usage.total_tokens} Token · 缓存 ${usage.cached_input_tokens} (${usage.input_tokens ? (usage.cached_input_tokens / usage.input_tokens * 100).toFixed(1) : '0.0'}%)`));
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
    const [busy, setBusy] = r.useState(false);
    const controller = r.useRef(null);
    const mounted = r.useRef(false);
    const trigger = r.useRef(null);
    const popover = r.useRef(null);
    r.useEffect(() => {
      const element = popover.current;
      if (!open) { if (typeof element?.hidePopover === 'function') element.hidePopover(); return; }
      try { return openNativePopover(element, trigger.current, window); }
      catch (failure) { setError(failure.message); setOpen(false); }
    }, [open]);
    r.useEffect(() => {
      let alive = true, path = null, timer, unsubscribe;
      mounted.current = true;
      const refresh = async () => {
        try {
          const metadata = await ctx.workspace.getMetadata();
          if (!alive) return;
          if (!metadata?.path) throw new Error('当前工作区路径不可用。');
          if (metadata.path !== path) {
            unsubscribe?.(); controller.current?.dispose();
            path = metadata.path;
            const lease = runtime.acquireController({ workspacePath: path });
            controller.current = lease;
            unsubscribe = lease.engine.subscribe(next => { if (alive) setState(next); });
            await lease.ready();
            if (alive) setError('');
          }
        } catch (failure) { if (alive) setError(failure.message); }
        finally { if (alive) timer = setTimeout(refresh, 1500); }
      };
      void refresh();
      return () => { alive = false; mounted.current = false; clearTimeout(timer); unsubscribe?.(); controller.current?.dispose(); controller.current = null; };
    }, []);
    const act = async callback => {
      setBusy(true); setError('');
      try { await callback(); } catch (failure) { if (mounted.current) setError(failure.message); } finally { if (mounted.current) setBusy(false); }
    };
    const ratio = Math.max(0, ...Object.values(state.contextMetrics ?? {}).filter(item => item && typeof item === 'object').map(item => item.ratio ?? 0));
    return h(r, 'div', { className: 'oc-capsule-anchor', onKeyDown: e => { if (e.key === 'Escape') setOpen(false); }, },
      h(r, 'button', { className: 'oc-capsule', ref: trigger, type: 'button', 'aria-label': 'OC 编排状态', 'aria-expanded': open, onClick: () => setOpen(prior => !prior) }, `OC${state.configurationError || error ? ' ⚠' : ''} · ${state.uiPhase ?? state.phase} · ${(ratio * 100).toFixed(0)}%`),
      compactView(r, state, { settings: () => ctx.ui.openSettings('oc-orchestrator'), compress: () => act(() => {
        if (!controller.current) throw new Error('工作区控制器尚未就绪。');
        return controller.current.compress();
      }), mode: mode => act(() => controller.current.setPlanApprovalMode(mode)) }, busy, { ref: popover, popover: 'auto', onToggle: e => { if (e.newState === 'closed') setOpen(false); } }),
      error ? h(r, 'span', { className: 'oc-error', role: 'alert' }, error) : null);
  };
}
