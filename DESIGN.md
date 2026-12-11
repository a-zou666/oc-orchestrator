# OC Orchestrator: Design

## Goal and fidelity boundary

Implement the externally observable single-conversation Orchestrator loop with independent Planner and Executor API configurations. HTTP backends support OpenAI Chat Completions, OpenAI Responses, Anthropic Messages and Gemini. An optional `codex_cli` backend launches the local Codex client directly with an argv array and `shell:false`. The runtime does not call `agy` or Antigravity ACP.

Google documents Orchestrator as a paired-model conversation: a read-only planning phase explores the codebase and produces a concrete plan; a faster executor performs searches, edits, builds, and tests; control returns to the planner when execution hits friction; longer work is reviewed against the plan. This is the behavior target. Google's private prompts, policy implementation, and service-side runtime are not public, so “1:1” here means matching documented behavior and user-visible handoffs, not reproducing proprietary internals byte-for-byte.

Primary reference: [Antigravity models: Orchestrator](https://antigravity.google/docs/models/). Google also documents Antigravity SDK and ACP integration, but those are intentionally outside this product's runtime boundary; the implementation uses its own state machine with HTTP adapters or the optional Codex CLI adapter.

Evidence checked on 2026-12-11: the official Orchestrator description explicitly describes the read-only planning phase, direct answers without implementation, automatic handoff back after friction (including verification failing twice), and Planner review when the user sends a message during execution. The exact private trial-log pruning algorithm is not published there. Bounded transcript pruning and compact Artifact handoffs in this project implement the user's requested semantics independently; they are not presented as recovered Google source code.

## Runtime topology

```text
CLI / runtime controller
  -> Orchestrator state machine
      -> Planner HTTP adapter (read-only tool schema + dispatcher allowlist)
      -> Executor HTTP adapter (full tool schema + approval gates)
      -> Artifact/context store (plan, progress, compact errors, diff summary)
      -> Tool boundary (workspace-scoped file tools, approved shell, git diff)
```

The CC GUI capsule is a status view; the native settings page edits shared configuration. These are the only two GUI entries. The state machine owns transitions and run identity. Provider adapters own protocol serialization and response normalization. Tool execution is behind a phase-aware dispatcher; API-supplied tool names are never invoked directly.

## State machine

| State | Owner | Allowed next states | Meaning |
| --- | --- | --- | --- |
| `IDLE` | UI | `PLANNING` | Waiting for a user request. |
| `PLANNING` | Planner | `REVIEW`, `EXECUTING`, `COMPLETE`, `ESCALATED`, `ERROR` | Read-only exploration; return a direct answer or an Implementation Plan Artifact. |
| `EXECUTING` | Executor | `PLANNING`, `ESCALATED`, `COMPLETE`, `ERROR`, `PAUSED` | Apply the approved plan, report step progress, run checks, and collect diffs. |
| `ESCALATED` | Supervisor | `PLANNING`, `ERROR` | Freeze Executor tool dispatch and send a compact incident/handoff to Planner. |
| `REVIEW` | User | `EXECUTING`, `PLANNING`, `IDLE` | Review mode waits for approval of the current Artifact revision; rejection feedback returns to Planner. Auto mode bypasses this plan gate. |
| `PAUSED` | Supervisor/User | `PLANNING`, `IDLE` | A hard escalation/tool budget requires user intervention. |
| `COMPLETE` | Planner/Supervisor | `PLANNING`, `IDLE` | Planner review passed or a direct-answer request finished. |
| `ERROR` | Supervisor | `PLANNING`, `IDLE` | Surface a concrete API, tool, or protocol failure. |

### Phase 1: Planner

Every new user turn starts with the Planner, including interruptions. It receives only `read_file`, `grep`, and `list_dir` schemas. The dispatcher independently enforces the same allowlist. The Planner returns one structured object:

- `answer`: direct answer; no Executor request follows.
- `plan`: ordered steps, step-level status, verification commands, assumptions, and explicit replan triggers.
- `complete`: reserved for Planner review after execution.

Malformed JSON, missing steps, or missing verification commands is a visible protocol error rather than an implicit fallback.

### Phase 2: Executor

Executor receives read, write, shell, progress-reporting, and `git_diff` tools. Read/write operations are constrained to the active workspace. Writes and shell commands wait for an explicit caller approval; denial is returned to the Executor as a tool result. The API-provided tool name is checked against the Executor allowlist before dispatch.

The Executor marks Artifact steps as `in_progress`, `completed`, or `blocked`. After implementation it reports verification results and requests a final Planner review. Only Planner may mark the run complete after reviewing the plan, progress, and diff/check summaries.

### Phase 3: escalation

For each planned verification command, count consecutive non-zero results by step ID, workspace directory and normalized command identity. On the second consecutive failure, stop dispatching all remaining Executor tools and transition to `ESCALATED`. Success resets only that identity. Planned verification commands do not invalidate other successful checks. Non-verification side effects invalidate checks and the captured diff. A default limit of three escalations and forty tool calls per step pauses for user intervention; the per-step gate is checked before dispatch, including within one response batch. An unexpected shell failure, a tool/API exception that invalidates the plan, or an explicitly unresolved decision also escalates immediately. The handoff excludes the raw Executor transcript.

Planner may inspect files through its read-only tools and returns a replacement/repair plan. Completed work remains complete unless Planner explicitly invalidates it. The Executor resumes only after the revised plan is validated.

### Phase 4: interruption and context pruning

Submitting a message while Executor is active increments the run generation, blocks subsequent tool dispatch, denies unresolved approvals, and queues the message for Planner audit. Before any audit HTTP request, the engine awaits the physical tool tail, records completed or partially failed side effects as dirty even for stale generations, and refreshes the workspace diff. Stale tool results cannot alter the new plan's progress. In-flight HTTP transport may not be cancellable through the host bridge; stale responses cannot dispatch tools. The Planner chooses a direct response/resume decision or produces a revised plan. Completed step content is locked unless explicitly invalidated. Review mode requires user approval of every new plan revision; rejection feedback returns to Planner.

Raw tool/model messages stay in the stage-local transcript. At a bounded tool-round interval, the transcript is replaced with a compact handoff containing the original request, latest plan and statuses, verified/unverified checks, changed-file list, `git diff` digest, and only the newest actionable error. The runtime exposes that handoff and recent activity to its caller.

## Provider contract

Planner and Executor each configure `{ protocol, base_url, api_key, model, reasoning }`. OpenAI-compatible calls use `/chat/completions`; Anthropic-compatible calls use `/v1/messages`. Both adapters normalize results into assistant text, typed tool calls and `{ input_tokens, output_tokens, total_tokens }` usage. Transient HTTP 429/502/503/504, network failures and timeouts retry with bounded exponential backoff (four attempts by default); `Retry-After` is honored when the host exposes response headers. Malformed native tool arguments are returned to the same model with their original tool-call IDs for at most two repair exchanges, and repair usage is included. Tool schemas differ by protocol but are derived from one canonical registry. API keys are never written to logs or Artifact objects.

For `codex_cli`, the CLI owns its internal tools and provider credentials. Planner runs with read-only sandbox and native inspection guidance; Executor runs with workspace-write. OC operation approval applies to OC-dispatched calls, not individual native tools inside the CLI process. The CLI adapter replays planned checks independently, then sends completed execution to Planner review without launching another Executor. Cached input is a subset of input tokens. Stream errors recovered by `turn.completed` do not override a successful turn. Review includes one complete plan and a bounded diff preview; the Planner can inspect full changed files. Oversized Windows command lines fail before spawn.

## Host and security constraints

- CC GUI plugins run from a self-contained `main.js`; source modules are bundled into that file for installation.
- Plugin network access is mediated by the host and each host must be declared exactly in `manifest.json`; wildcard domains are not supported. The current manifest authorizes only `api.xingchiapi.com`. Another API domain requires adding `network:<host>` and reinstalling the plugin.
- The host SDK has no OS credential-vault API. API keys use plugin configuration storage and password-style settings fields; this is local host storage, not a claim of encrypted vault storage.
- Shell/file access goes only through the declared `exec:` bridge capability. Shell commands and file writes require per-operation UI approval. Workspace path checks and explicit failure reporting are mandatory.
- API transport through the documented plugin bridge returns a complete HTTP response, not token streaming; the documented bridge response does not include response headers, so `Retry-After` cannot be read unless a host extension provides them. Provider deadlines and AbortSignal stop local waiting and prevent stale model results from continuing; the documented HTTP bridge does not promise cancellation of an already-issued physical network request. State/tool progress updates are live; model-token deltas are not promised.

## Module plan

| Module | Ownership | Contract |
| --- | --- | --- |
| `src/providers/` | OpenAI/Anthropic requests and normalization | `complete(config, system, messages, tools, { signal }) -> { text, toolCalls, usage }`; bounded HTTP retries/timeouts and native tool argument repair. |
| `src/core/` | State machine, phase transitions, handoffs, interrupt gate | Owns generation IDs and invokes provider/tool interfaces only. |
| `src/tools/` | Read-only and Executor tool schemas, workspace enforcement, approval | Phase-aware dispatcher; Planner schemas are physically limited to three read tools. |
| `src/artifacts/` | Plan validation, statuses, context folding, diff digest | Stable Artifact shape passed between phases and rendered by UI. |
| `src/ui/` | Composer capsule and native settings | Renders status and edits shared configuration. |
| `src/plugin/` | CC GUI activation/config wiring and bundle entry | Composes adapters and registers the capsule and settings section. |
| `tests/` | Provider, isolation, state transition, escalation, interrupt, compaction tests | No live API keys or network required. |

## Acceptance gates

1. A direct-answer request reaches Planner and completes without invoking Executor.
2. Planner HTTP payload and dispatcher contain no write, shell, or diff tool.
3. Development requests produce a validated Artifact with steps, verification commands, and replan triggers.
4. Executor can only dispatch its allowlisted tools, and write/shell operations wait for approval.
5. The same planned check failing twice freezes execution and returns to Planner with a compact incident.
6. An interruption invalidates the active generation, waits for physical tools already in progress, marks potential writes dirty, refreshes the workspace diff and only then starts Planner audit.
7. Transcript compaction preserves request, latest plan/progress, key failures, and diff digest while dropping repeated raw output.
8. API/provider configuration is independent for Planner and Executor; tests cover both protocols without live requests.
9. The installable `main.js` has no imports and the manifest only requests required permissions.
10. Review mode requires revision-bound plan approval; escalation and per-step tool budgets pause visibly instead of looping indefinitely.
