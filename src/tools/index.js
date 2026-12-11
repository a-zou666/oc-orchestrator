import { allowedNames, definitions, validateInput } from "./registry.js";
import { normalizeWorkspace, workspaceTarget } from "./paths.js";
import { bridgeRequest } from "./powershell.js";

let approvalSequence = 0;

function assertActive(context) {
  if (!context) return;
  if (typeof context.assertCurrent === "function") context.assertCurrent();
  if (typeof context.assertActive === "function") context.assertActive();
  if (typeof context.throwIfCancelled === "function") context.throwIfCancelled();
  if (context.signal?.aborted || context.cancelled === true || context.isFrozen === true ||
      (typeof context.isCurrent === "function" && !context.isCurrent())) {
    throw new Error("Tool dispatch is interrupted, frozen, or belongs to a stale generation.");
  }
}

function prepareInput(name, input, workspacePath) {
  const normalized = validateInput(name, input);
  if (["read_file", "write_file", "list_dir", "grep"].includes(name)) {
    normalized.path = workspaceTarget(workspacePath, input.path ?? ".");
    if (name === "write_file" && normalized.path.toLowerCase() === workspacePath.toLowerCase()) {
      throw new Error("Cannot write to workspace root.");
    }
  }
  if (name === "grep") normalized.max_results ??= 200;
  if (name === "run_command") {
    normalized.cwd = workspaceTarget(workspacePath, input.cwd ?? ".");
    normalized.timeout_ms ??= 120000;
  }
  return Object.freeze(normalized);
}

export function createToolbox({ ctx, workspacePath, requestApproval, onEvent }) {
  if (typeof ctx?.bridge?.invoke !== "function") throw new TypeError("createToolbox requires ctx.bridge.invoke.");
  if (typeof requestApproval !== "function") throw new TypeError("createToolbox requires requestApproval.");
  if (onEvent !== undefined && typeof onEvent !== "function") throw new TypeError("onEvent must be a function.");
  const root = normalizeWorkspace(workspacePath);
  const emit = async (event) => { if (onEvent) await onEvent(Object.freeze(event)); };

  return {
    definitions,
    async dispatch(phase, name, input, context) {
      // Independent of the API-visible schemas: a forged tool name cannot bypass this allowlist.
      if (!allowedNames(phase).includes(name)) throw new Error("Tool " + String(name) + " is not available during " + phase + ".");
      assertActive(context);
      const normalized = prepareInput(name, input, root);
      if (name === "write_file" || name === "run_command") {
        const upstreamApproval = typeof context?.requestApproval === "function";
        const id = context?.toolCallId || "oc-tool-" + Date.now() + "-" + (++approvalSequence);
        if (!upstreamApproval) await emit({ type: "approval_requested", id, name });
        assertActive(context);
        const approval = upstreamApproval ? context.requestApproval : requestApproval;
        const approved = await approval(Object.freeze({ id, name, input: normalized }));
        assertActive(context);
        if (approved !== true) {
          if (!upstreamApproval) await emit({ type: "approval_denied", id, name });
          return { approved: false, executed: false, denied: true, message: "User approval was denied." };
        }
      }
      if (name === "report_plan_progress") {
        if (typeof context?.updateStep === "function") {
          await context.updateStep(normalized.step_id, normalized.status, normalized.note);
        }
        await emit({ type: "plan_progress", ...normalized, stepId: normalized.step_id, runId: context?.runId });
        assertActive(context);
        return { reported: true, ...normalized };
      }
      await emit({ type: "tool_started", phase, name });
      // Event/approval callbacks may yield to an interruption: recheck immediately before IPC.
      assertActive(context);
      const response = await ctx.bridge.invoke("plugin_exec_run", bridgeRequest(phase, name, root, normalized));
      assertActive(context);
      if (!response || !Number.isInteger(response.code) || typeof response.stdout !== "string" || typeof response.stderr !== "string") {
        throw new Error("plugin_exec_run returned an invalid {code, stdout, stderr} response.");
      }
      if (response.code !== 0) {
        throw new Error("Tool " + name + " failed (PowerShell exit " + response.code + "): " + (response.stderr.trim() || response.stdout.trim() || "no diagnostic output"));
      }
      let result;
      try { result = JSON.parse(response.stdout.replace(/^\uFEFF/, "").trim()); }
      catch (error) { throw new Error("Tool " + name + " returned invalid JSON: " + error.message, { cause: error }); }
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Tool " + name + " returned an invalid result object.");
      if (response.stderr.trim()) result.bridgeStderr = response.stderr.trim();
      if (name === "run_command" && (!Number.isInteger(result.exitCode) || typeof result.stdout !== "string" || typeof result.stderr !== "string")) {
        throw new Error("run_command result is missing exitCode/stdout/stderr.");
      }
      await emit({ type: "tool_finished", phase, name, exitCode: result.exitCode });
      assertActive(context);
      return result;
    },
  };
}
