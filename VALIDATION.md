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
