import { createPanel } from '../ui/index.js';
import { createCapsule } from '../ui/capsule.js';
import { createSettings } from '../ui/settings.js';
import { createSharedSettings } from './shared-settings.js';
import { createRuntime } from './runtime.js';

export default function activate(ctx) {
  for (const name of ['registerComposerStatusItem', 'registerSettingsSection', 'openSettings', 'registerPanelTab']) {
    if (typeof ctx.ui?.[name] !== 'function') throw new Error(`CC GUI SDK 缺失 ctx.ui.${name}；OC 无法加载。`);
  }
  if (typeof ctx.agent?.catalog !== 'function' || typeof ctx.agent?.start !== 'function') throw new Error('CC GUI SDK 缺失宿主 agent 渠道能力；OC 无法加载。');
  const runtime = createRuntime(ctx, { settings: createSharedSettings(ctx) });
  try {
    ctx.ui.registerPanelTab({ key: 'oc-orchestrator', label: () => 'OC 任务', component: createPanel(ctx, runtime.acquireController) });
    ctx.ui.registerSettingsSection({ key: 'oc-orchestrator', label: () => 'OC Orchestrator', component: createSettings(ctx, runtime) });
    ctx.ui.registerComposerStatusItem({ key: 'oc-orchestrator', component: createCapsule(ctx, runtime), order: 20 });
  } catch (error) { runtime.dispose(); throw error; }
  return () => runtime.dispose();
}
