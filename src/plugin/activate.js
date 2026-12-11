import { createPanel } from "../ui/index.js";
import { createSharedSettings } from "./shared-settings.js";
import { createRuntime } from "./runtime.js";

export default function activate(ctx) {
  const runtime = createRuntime(ctx, { settings: createSharedSettings(ctx) });
  try {
    const Panel = createPanel(ctx, runtime.createController);
    ctx.ui.registerPanelTab({
      key: "oc-orchestrator",
      label: () => "OC Orchestrator",
      component: Panel,
    });
  } catch (error) {
    runtime.dispose();
    throw error;
  }
  return () => runtime.dispose();
}
