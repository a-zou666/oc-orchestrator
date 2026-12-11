import { createToolbox } from "../tools/index.js";

/** Adapt each dispatch to one engine-approved call without a second UI approval. */
export function createEngineToolbox({ ctx, workspacePath, onEvent, assertActive }) {
  const consumed = new WeakSet();
  const unavailable = () => { throw new Error("Tool dispatch requires an engine call-scoped approval token."); };
  const registry = createToolbox({ ctx, workspacePath, onEvent, requestApproval: unavailable });
  return {
    definitions: (phase) => registry.definitions(phase),
    async dispatch(phase, name, input, context) {
      assertActive();
      const capturedInput = structuredClone(input);
      const check = () => {
        assertActive();
        context?.assertCurrent?.();
        if (context?.signal?.aborted || (context?.isCurrent && !context.isCurrent())) throw new Error("Stale tool call.");
      };
      check();
      let requestApproval = unavailable;
      if (name === "write_file" || name === "run_command") {
        const token = context?.requestApproval;
        const id = context?.toolCallId;
        if (phase !== "executing" || typeof token !== "function" || typeof id !== "string" || !id ||
            typeof context.assertCurrent !== "function") unavailable();
        requestApproval = async (request) => {
          check();
          if (request.id !== id || request.name !== name || consumed.has(token)) throw new Error("Invalid or already consumed engine approval token.");
          consumed.add(token);
          const approved = await token(request);
          check();
          return approved === true;
        };
      }
      return registry.dispatch(phase, name, capturedInput, { ...context, requestApproval, assertCurrent: check });
    },
  };
}
