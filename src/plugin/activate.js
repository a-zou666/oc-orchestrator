import { createPanel } from "../ui/index.js";
import { createRuntime } from "./runtime.js";

export default function activate(ctx) {
  const runtime = createRuntime(ctx);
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
