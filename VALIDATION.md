# Validation record

Validated locally on Windows, 2026-12-11.

- `npm test`: 158 passed, 0 failed, 0 skipped, exit 0.
- Provider tests exercise retryable HTTP statuses, network errors, `Retry-After`, logical timeout/cancellation, native OpenAI/Anthropic tool argument repair, call-ID preservation and usage aggregation.
- Four supervisor regressions cover two sequential successful checks, physical write completion before interruption audit with workspace refresh, live loopback HTTP 429 exponential backoff, and malformed tool arguments self-repair over OpenAI and Anthropic.
- Engine gate tests cover step/cwd/check identity, escalation and per-step tool budgets, plan approval/rejection, stale approvals, completed-step locking, and interruption preservation.
- OpenAI and Anthropic cross-module HTTP tests use a loopback HTTP server plus real provider/engine/tool dispatcher, with a simulated host execution bridge.
- PowerShell integration uses real UTF-8 file operations, large payloads, permission boundaries, link escape rejection, command nonzero exit status/timeouts, non-Git fallback, and staged/unstaged/untracked diff including special paths.
- Panel integration exercises the registered component through a deterministic hook host, including Review/Auto config, plan approval, usage, requests, operation approval, progress, final review, and disposal. This does not substitute for a real CC GUI window installation check.
- `npm run package`: generates self-contained ESM `main.js` and install directory `dist/oc-orchestrator`, including the updated config and manifest.
- `npm run build -- --check`: no external bundle imports.

Live Codex CLI acceptance uses `scripts/real-e2e.mjs`, `gpt-6.1-sol`, Auto mode, low reasoning, and an isolated Codex home. Credentials are inherited through the environment and are not shipped. See the live acceptance record below.

The repository initially had no commits and all source files were untracked. No external publication is performed by the validation harness.

## Codex CLI regression coverage

- Provider argv reaches the execution bridge unchanged with `shell:false`.
- `cached_input_tokens` remains a subset of input, never an additional total.
- Recoverable stream errors followed by `turn.completed` preserve successful output and usage; terminal failures remain failures.
- CLI commentary does not corrupt the final structured report.
- Successful execution reports replay independent checks and proceed to Planner review without another Executor launch. Missing/failed checks, incomplete steps and denied operations cannot bypass review gates.
- Review sends the complete request and plan once, plus a marked 4,000-character diff preview with file-reading instructions. Full diff remains available in state. Windows argv length is checked before spawn.
- `npm run package` and `npm run build -- --check` both exit 0; the bundle is self-contained. Packaged API keys are empty, local `config.json` remains ignored, and the backup scan has no matches.

## Completed live acceptance (2026-12-11)

The previously pending online run completed successfully at 19:55 local time; this continuation read its persisted report rather than spending another online run. Source: [live-e2e.json](validation/live-e2e.json). Model `gpt-6.1-sol`, Auto, low reasoning, 8-round budget; all four process launches used the direct CLI bridge.

| Task | Elapsed | Planner launches | Executor launches | Result |
| --- | ---: | ---: | ---: | --- |
| Quick question | 10.648 s | 1 | 0 | Answer 42, complete |
| Mini Job Scheduler | 273.071 s | 2 | 1 | Complete; all four files present |
| Whole run | 283.923 s | 3 | 1 | Passed |

| Role | Input | Cached input (subset) | Output | Total | Cached/input |
| --- | ---: | ---: | ---: | ---: | ---: |
| Planner | 74,959 | 41,085 | 1,140 | 76,099 | 54.81% |
| Executor | 98,165 | 53,099 | 5,498 | 103,663 | 54.09% |

The successful run used 179,762 total tokens. This remains substantial; a single Executor launch avoids repeated cold starts but does not guarantee low model usage. Scheduler-only totals were Planner 60,603 and Executor 103,663.

The independent harness ran `python -m unittest discover -s tests -v` (13 tests, exit 0) and `python -m py_compile models.py rate_limiter.py scheduler.py tests/test_scheduler.py` (exit 0). Artifacts remain in `%TEMP%/bench_oc`; the exact absolute paths are in the report. This is CLI/runtime acceptance through a simulated host bridge, not a real CC GUI installation acceptance.

Two earlier failed online attempts are preserved separately: [19:30 attempt](validation/failed-e2e-1930.json) hit Windows argv length at review (221,356 reported tokens); [19:40 attempt](validation/failed-e2e-1940.json) exhausted the 8-round limit (705,157 reported tokens). They are not included in the successful-run totals. These three persisted reports total 1,106,275 tokens; this is not a claim to account for older sessions without reports.

Final continuation gates (all exit 0):

```text
npm test: tests 158, pass 158, fail 0, skipped 0
npm run package: Bundled main.js; Packaged dist/oc-orchestrator
npm run build -- --check: 237310 bytes, no external imports
python -m unittest discover -s tests -v: Ran 13 tests in 0.012s, OK
python -m py_compile models.py rate_limiter.py scheduler.py tests/test_scheduler.py: exit 0
Credential scan: no matches; packaged API keys empty
Backup scan: no matches; repository bench_oc absent; config.json ignored
Source/package bundle identical; live report token arithmetic valid
```

The Python checks above were replayed during this continuation against the persisted successful benchmark. No additional online model calls were needed.

## Visual settings, shared persistence and CLI (2026-12-11)

- `npm test`: 177 passed, 0 failed, exit 0; includes four context metric cases, UI hydration/protocol/header/pruning cases, shared-file persistence across runtime recreation, and five CLI tests.
- A real PowerShell bridge test saved settings to an isolated temp `settings.json`, disposed/recreated the GUI runtime, restored both role settings and reasoning, verified live provider state, and confirmed the API Key was redacted from panel export. The temp directory contained only `settings.json` after save; no residual lock/temp/backup file.
- `npm run cli -- --status`, run against an isolated temp fixture without network/model launch, printed:

```text
Planner: gpt-6.1-sol [medium] (codex_cli)
Executor: gpt-6.1-sol [low] (codex_cli)
阶段: idle
Shared Context: 70/40000 字符 (0.2%) · 估算 18 Token · 实际 Token 未提供
Planner Context: 0/40000 字符 (0.0%) · 估算 0 Token · 实际 Token 未提供
Executor Context: 0/40000 字符 (0.0%) · 估算 0 Token · 实际 Token 未提供
  剪枝窗口: 0/40000 字符 · 已剪枝 0 次
planner: 输入 0 · 输出 0 · 总计 0 Token · 缓存 0 (0.00%)
executor: 输入 0 · 输出 0 · 总计 0 Token · 缓存 0 (0.00%)
```

- A separate CLI loopback task completed from `planning` to `complete` with input 128, cached input 64 and total 140; CLI renders provider-reported cache as part of input, not as additional total. The HTTP provider tests cover native cache fields for OpenAI Chat/Responses, Anthropic and Gemini.
- `npm run package`: generated the latest 256,682-byte self-contained GUI bundle in `dist/oc-orchestrator`.
- `npm run build -- --check`: 256,682 bytes, no external imports.
- Packaged config template has blank API keys; root `config.json` remains ignored. Backup scan was empty; no repository `bench_oc` directory remains.
- The panel is verified through deterministic hook-host integration tests; its rendered fixture includes:

```text
Planner: gpt-6.1-sol [medium]
Executor: gpt-6.1-sol [low]
共享 Shared: 39000 字符 · ≈9750 Token
Planner Local: 39000 字符 · ≈9750 Token
Executor Local: 8000 字符 · ≈2000 Token · 局部窗口 6000 字符 · 已剪枝 1 次
```

  The CLI output is from a real Node CLI process with an isolated settings fixture. Neither is a screenshot or manual re-check of the CC GUI window.

## Composer capsule, native settings and auto-compaction (2026-12-12)

Local capability inspection:

- Running binary: `C:/Users/azhou/AppData/Local/CC GUI/ccgui-next.exe`, ProductVersion/FileVersion **1.2.8**.
- Its installed `skills/ccgui-plugin-creator/references/sdk-api.md` identifies **SDK 0.3.28**. Lines 72/247 describe `registerComposerStatusItem` after the branch switcher in the composer status row; lines 237/257 declare native settings registration/deep link. Required grants: `ui:composer-status`, `ui:settings-section`.
- Lines 443/445 declare `agent.catalog(workspacePath)` and `agent.start({engine,prompt,workspacePath,model,providerId,sessionId,readOnly,requestId})`. There is no thinking/effort parameter. Host worker thinking is therefore restricted to the host default; unsupported overrides are rejected.
- Host catalog responses are validated before using their providers/models. Both host workers require catalog `readOnly=true`; OC executes their structured tool requests through its own approval pipeline. The Windows Codex host capability does not supply this guarantee and is disabled rather than silently substituted.
- Standalone CLI has no `ctx.agent`: it displays saved host channel settings, but refuses to execute them. The child-process CLI test verifies explicit failure, without substituting another provider.

The native settings page replaces the former panel form/JSON editor. Composer and task panel acquire the same workspace controller; unmounting a view releases its lease, while plugin disposal cancels and cleans the engine. File changes refresh GUI settings via a two-second comparison loop; the CLI watches the same file. Synchronization failures are surfaced, rather than continuing model calls with silently stale configuration.

Three-scope compression uses a configurable Token window (default 128,000), a 75% default trigger, structured checkpoints and measured savings. Original task, latest Plan/locked steps, verification/Diff, unresolved errors and recent original turns are retained. No fixed 40,000-character pruning branch remains. In-flight manual requests wait for a complete boundary; paused/approval states compact immediately without granting approval. Mandatory content can remain above threshold when no older history is available to fold.

Standalone CLI output from an isolated shared-settings fixture (real Node process, no network):

```text
Planner: gpt-6.1-sol [medium] (codex_cli)
Executor: gpt-6.1-sol [low] (codex_cli)
阶段: idle
Shared Context: 92/512000 字符 (0.0%) · 估算 23 Token · 实际 Token 未提供 · 已压缩 0 次
Planner Context: 0/512000 字符 (0.0%) · 估算 0 Token · 实际 Token 未提供 · 已压缩 0 次
Executor Context: 0/512000 字符 (0.0%) · 估算 0 Token · 实际 Token 未提供 · 已压缩 0 次
自动压缩: 开启 · 触发 75%。Token 按字符估算，实际输入单独列示。
```

Manual CC GUI overwrite-install acceptance remains to be performed: install `dist/oc-orchestrator`, open the composer capsule, follow its gear to native settings, save and compare CLI status; submit/review a task, inspect Diff, trigger compression, and inspect light/dark themes. Host agent event handling is tested with a contract fixture, not a live host agent execution. No claim of completed GUI screenshot or host model E2E is made.

Final verification, performed in the requested sequence:

| Command | Result |
|---|---|
| `npm test` | Exit 0; **197 passed, 0 failed**, 22.04 seconds |
| `npm run package` | Exit 0; rebuilt `dist/oc-orchestrator` at version **0.2.0** |
| `npm run build -- --check` | Exit 0; **286,602 bytes**, no external imports |
| `git diff --check` | Exit 0 |
| Repository backup/temp and CSS hard-coded color/legacy token scans | 0 matches |

Full logs: `validation/final-tests.log`, `validation/package.log`, `validation/build-check.log` (local artifacts; logs are Git-ignored). Pi usage uses the host's native `{input,output,cacheRead,cacheWrite}` fields: input includes fresh input + cache read + cache write, cached input includes only cache read; Codex's cached input is already included in reported input. A fixture verifies the Pi mapping without counting cache twice.

Changed implementation files: `src/core/context.js`, `src/core/orchestrator-engine.js`; `src/plugin/config.js`, `src/plugin/runtime.js`, `src/plugin/host-agent.js`, `src/plugin/activate.js`; `src/ui/settings.js`, `src/ui/panel.js`, `src/ui/capsule.js`; `bin/oc.js`, `bin/status.js`; `manifest.json`, `styles.css`. Updated/added tests: core auto-compaction/context metrics, plugin activation/host-agent/shared persistence, UI panel/review/native surfaces, CLI. Documentation: `README.md`, `VALIDATION.md`; generated `main.js` and `dist/oc-orchestrator` refreshed.

Host implementation details were checked against the local desktop-cc-gui source in addition to the installed SDK declarations: `src/features/plugins/conversation/agent-catalog.ts:18` (Codex readOnly platform/version condition), `:30` (catalog shape); `src-tauri/src/plugin_caps.rs:221` (request-derived run ID); `src-tauri/src/engine/reader.rs:542` (string deltas), `:639` (usage forwarding); `src-tauri/src/engine/pi_family.rs:972` (text delta), `:1156` (native usage); `src/features/chat/usage.ts:50` and `:74` (cache normalization). Those source checks support adapter contract choices; they do not replace an installed host agent E2E.
