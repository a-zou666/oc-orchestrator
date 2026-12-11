# Plugin composition contract

`activate(ctx)` registers only the composer capsule and native settings section and returns an idempotent unload disposer.
HTTP calls use only `ctx.bridge.invoke("plugin_http_request", request)`.
The root `config.json` is an import template, never a bundled credential source.

`createController({ workspacePath, onState?, onEvent? })` returns:

- `engine`: a redacted facade with `submit`, `approve`, `cancel`, `snapshot`, `subscribe`, `dispose`.
- `importConfig(text): Promise<{ updatedFields, message }>`.
- `exportConfig(): Promise<string>` containing flat JSON with both API keys blank.
- `dispose(): void` cancels the engine, invalidates pending approvals and removes subscriptions.

For workspace changes and capsule unmount, UI must release its **controller.dispose()** lease
(not only engine.cancel()). A workspace lease releases view subscriptions; the runtime retains the controller until plugin unload.
The plugin unload disposer cancels and disposes every remaining controller.

Imports use the same flat field names as root config.json and can be partial.
Omitted fields are unchanged. Blank API keys preserve the existing keys; clearing
keys explicitly is done by resetting the corresponding host setting. Empty model
names from the template can be stored, but provider calls fail clearly until set.
URL, protocol, role field types, reasoning object and round limits are validated
before storage writes. Storage write failures roll back with an explicit diagnostic.
Notifications use `plugin-config://changed` with `{ pluginId, source }`; `source`
identifies own notifications, preventing a reentrant refresh/import wait cycle.
External host changes must include this plugin's pluginId. A failed refresh blocks
new model requests until a valid refresh/import. Import errors report to their caller;
configuration diagnostics also go to the existing onEvent callback.

The engine alone owns user approval. The toolbox wrapper accepts its per-dispatch
context.requestApproval, toolCallId and assertCurrent, binds the token to this call,
and consumes the token once. The toolbox constructor callback rejects missing
engine authorization. The current tools/index.js already accepts context approval;
no tools interface change is required.

Runtime config objects, providers, keys and raw engine references are never given
to UI. State callbacks, subscriptions, snapshots, results and events are recursively
redacted, including nested objects and arrays. Keys entered by the user remain only
in host configuration storage and the editor input, never an exported config value.

Validation without writing main.js:

```sh
node --test src/plugin/activate.test.js
node build.mjs --check
```

`node build.mjs` is the explicit artifact-producing build; it bundles independent
source modules into self-contained ESM main.js after checking external imports.
