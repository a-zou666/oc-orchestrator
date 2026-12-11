import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const workspace = join(tmpdir(), "bench_oc");
const codexBin = process.env.OC_CODEX_BIN;
if (!codexBin || !existsSync(codexBin)) throw new Error("Set OC_CODEX_BIN to a verified codex executable.");
const endpoint = process.env.OPENAI_BASE_URL;
if (!endpoint || !process.env.OPENAI_API_KEY) throw new Error("OPENAI_BASE_URL and OPENAI_API_KEY are required.");
if (new URL(endpoint).protocol !== "https:") throw new Error("Online benchmark requires HTTPS.");
const model = "gpt-6.1-sol";
await mkdir(workspace, { recursive: true });
const reportPath = join(workspace, "e2e-report.json");
const sessionLog = [];
const outside = readdirSync(workspace).filter((name) => name !== ".git" && name !== "e2e-report.json" && name !== "e2e-session.json");
if (outside.length) throw new Error(`Refusing to overwrite non-empty benchmark workspace: ${outside.join(", ")}`);
if (!existsSync(join(workspace, ".git"))) {
  await execFileAsync("git", ["init"], { cwd: workspace, shell: false, windowsHide: true });
}

const codexHome = await mkdtemp(join(tmpdir(), "oc-real-e2e-codex-"));
const codexConfig = [
  'model_provider = "oc-bench"',
  'approval_policy = "never"',
  '[windows]',
  'sandbox = "elevated"',
  '[model_providers.oc-bench]',
  'name = "OC benchmark provider"',
  `base_url = ${JSON.stringify(endpoint)}`,
  `model_catalog_url = ${JSON.stringify(endpoint.replace(/\/$/, "") + "/models")}`,
  'wire_api = "responses"',
  'env_key = "OPENAI_API_KEY"',
  'requires_openai_auth = false',
  'supports_websockets = false',
  `[projects.'${workspace}']`,
  'trust_level = "trusted"',
].join("\n");
await writeFile(join(codexHome, "config.toml"), `${codexConfig}\n`, { mode: 0o600 });
const config = {
  planner_protocol: "codex_cli",
  executor_protocol: "codex_cli",
  planner_model: model,
  executor_model: model,
  planner_codex_bin: codexBin,
  executor_codex_bin: codexBin,
  planner_codex_cwd: workspace,
  executor_codex_cwd: workspace,
  planner_reasoning: { effort: "low" },
  executor_reasoning: { effort: "low" },
  max_tool_rounds: 8,
  max_escalations: 2,
  max_tools_per_step: 12,
  planApprovalMode: "auto",
};

const launches = [];
const attempts = [];
const listeners = new Map();
const storage = new Map(Object.entries(config).map(([key, value]) => [`config.${key}`, structuredClone(value)]));
const ctx = {
  pluginId: "oc-orchestrator",
  storage: {
    async get(key) { return structuredClone(storage.get(key)); },
    async set(key, value) { storage.set(key, structuredClone(value)); },
    async delete(key) { storage.delete(key); },
  },
  events: {
    on(topic, callback) {
      const callbacks = listeners.get(topic) ?? new Set();
      callbacks.add(callback);
      listeners.set(topic, callbacks);
      return () => callbacks.delete(callback);
    },
    async emit(topic, event) {
      await Promise.all([...(listeners.get(topic) ?? [])].map((callback) => callback(event)));
    },
  },
  bridge: {
    async invoke(command, spec) {
      if (command !== "plugin_exec_run") throw new Error(`Unexpected host bridge: ${command}`);
      if (spec.shell !== false && spec.bin.toLowerCase().endsWith("codex.exe")) {
        throw new Error("Codex process launch must explicitly set shell:false.");
      }
      const isCodex = resolve(spec.bin).toLowerCase() === resolve(codexBin).toLowerCase();
      let role;
      let launch;
      if (isCodex) {
        const sandboxIndex = spec.args.indexOf("--sandbox");
        role = sandboxIndex >= 0 && spec.args[sandboxIndex + 1] === "read-only" ? "planner" : "executor";
        launch = { role, time: performance.now(), model: spec.args[spec.args.indexOf("-m") + 1] };
        attempts.push(launch);
      }
      const childEnv = { ...process.env, ...(spec.env ?? {}) };
      if (isCodex) {
        childEnv.CODEX_HOME = codexHome;
      }
      try {
        const pending = execFileAsync(spec.bin, spec.args, {
          cwd: spec.cwd ?? workspace,
          env: childEnv,
          timeout: spec.timeoutMs ?? 300_000,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
          shell: false,
          signal: spec.signal,
        });
        if (isCodex) {
          pending.child.once("spawn", () => launches.push(launch));
          pending.child.stdout.on("data", (chunk) => {
            for (const line of chunk.toString().split(/\r?\n/)) {
              const event = line.match(/"type"\s*:\s*"(item.completed|turn.completed|turn.failed)"/);
              if (event) console.log(JSON.stringify({ role, event: event[1] }));
            }
          });
        }
        pending.child.stdin.end();
        const result = await pending;
        if (isCodex) await writeFile(join(codexHome, `launch-${launches.length}.jsonl`), result.stdout);
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        return {
          code: Number.isInteger(error.code) ? error.code : 1,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? error.message ?? String(error),
        };
      }
    },
  },
};

const { createRuntime } = await import(pathToFileURL(join(root, "src/plugin/runtime.js")));
const runtime = createRuntime(ctx);
const controller = runtime.createController({ workspacePath: workspace });
controller.engine.subscribe((state) => {
  const line = { phase: state.phase, activity: state.activity, error: state.error };
  if (JSON.stringify(sessionLog.at(-1)) !== JSON.stringify(line)) { sessionLog.push(line); console.log(JSON.stringify(line)); }
  if (state.pendingApproval) queueMicrotask(() => controller.engine.approve(state.pendingApproval.id, true));
});
const report = {
  model,
  codexHome,
  endpoint,
  codexBin,
  planApprovalMode: config.planApprovalMode,
  reasoningEffort: "low",
  maxToolRounds: config.max_tool_rounds,
  workspace,
  tests: [],
  verification: [],
};
const start = performance.now();

try {
  await controller.ready();
  const quickStart = performance.now();
  const quick = await controller.engine.submit("What is 6 times 7? Answer directly in one sentence.");
  const quickElapsedMs = Math.round(performance.now() - quickStart);
  const quickLaunches = launches.slice();
  const quickPassed = /\b42\b/.test(quick.answer ?? "") && quick.phase === "complete" && quick.error === null && quick.artifact === null &&
    quickLaunches.filter((entry) => entry.role === "planner").length === 1 &&
    quickLaunches.filter((entry) => entry.role === "executor").length === 0;
  report.tests.push({
    name: "Quick question routing",
    passed: quickPassed,
    answer: quick.answer,
    elapsedMs: quickElapsedMs,
    plannerLaunches: quickLaunches.filter((entry) => entry.role === "planner").length,
    executorLaunches: quickLaunches.filter((entry) => entry.role === "executor").length,
    usage: quick.usage,
    error: quick.error,
  });
  if (!quickPassed) throw new Error(`Quick routing acceptance failed: ${JSON.stringify(report.tests.at(-1))}`);

  const schedulerStart = performance.now();
  const usageBeforeScheduler = controller.engine.snapshot().usage;
  const scheduler = await controller.engine.submit([
    "Implement a small, production-quality Python Mini Job Scheduler in this empty repository.",
    "The user explicitly authorizes workspace inspection, creating and updating the four named files, running both named Python verification commands, and inspecting git diff for this isolated benchmark. This is the user approval required by the OC guidance for these operations.",
    "Create exactly these implementation/test files: models.py, rate_limiter.py, scheduler.py, tests/test_scheduler.py.",
    "Use only the Python standard library. Define a Job dataclass with stable ID, callable/payload, priority, attempts, status, result, and error fields. Implement a thread-safe token-bucket rate limiter with injectable monotonic clock/sleep for deterministic tests. Implement a scheduler with duplicate-ID rejection, deterministic priority/FIFO ordering, configurable worker concurrency, rate-limited dispatch, bounded retries, and observable completion/failure states.",
    "The unittest suite must cover ordering, duplicate IDs, rate limiting, concurrent execution limits, retry success, exhausted retries, and invalid inputs without slow real-time sleeps.",
    "Run exactly `python -m unittest discover -s tests -v` and `python -m py_compile models.py rate_limiter.py scheduler.py tests/test_scheduler.py`; fix failures before reporting. Return an execution report with the completed plan step IDs and both exact verification commands.",
  ].join("\n"));
  const schedulerElapsedMs = Math.round(performance.now() - schedulerStart);
  const schedulerLaunches = launches.slice(quickLaunches.length);
  const requiredFiles = ["models.py", "rate_limiter.py", "scheduler.py", "tests/test_scheduler.py"];
  const missingFiles = requiredFiles.filter((name) => !existsSync(join(workspace, name)));
  report.tests.push({
    name: "Mini Job Scheduler implementation",
    passed: scheduler.phase === "complete" && scheduler.error === null && missingFiles.length === 0,
    phase: scheduler.phase,
    elapsedMs: schedulerElapsedMs,
    plannerLaunches: schedulerLaunches.filter((entry) => entry.role === "planner").length,
    executorLaunches: schedulerLaunches.filter((entry) => entry.role === "executor").length,
    missingFiles,
    usage: Object.fromEntries(["planner", "executor"].map((role) => [role, Object.fromEntries(Object.entries(scheduler.usage[role]).map(([field, value]) => [field, value - (usageBeforeScheduler[role][field] ?? 0)]))])),
    error: scheduler.error,
  });
  if (scheduler.phase !== "complete" || scheduler.error !== null || missingFiles.length) {
    throw new Error(`Scheduler implementation did not complete: ${JSON.stringify(report.tests.at(-1))}`);
  }

  for (const args of [
    ["-m", "unittest", "discover", "-s", "tests", "-v"],
    ["-m", "py_compile", ...requiredFiles],
  ]) {
    const label = args[1] === "unittest" ? "python -m unittest discover -s tests -v" : `python -m py_compile ${requiredFiles.join(" ")}`;
    try {
      const result = await execFileAsync("python", args, { cwd: workspace, shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
      const testCount = args[1] === "unittest"
        ? Number((result.stdout + result.stderr).match(/\bRan (\d+) tests?\b/)?.[1] ?? 0)
        : undefined;
      report.verification.push({ command: label, exitCode: 0, passed: testCount === undefined || testCount > 0,
        ...(testCount === undefined ? {} : { testCount }), stdout: result.stdout, stderr: result.stderr });
    } catch (error) {
      report.verification.push({ command: label, exitCode: Number.isInteger(error.code) ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message ?? String(error) });
    }
  }
  if (report.verification.some((result) => result.exitCode !== 0 || result.passed === false)) {
    report.tests.at(-1).passed = false;
    throw new Error("Required Python verification failed or unittest discovered zero tests.");
  }

  const finalState = controller.engine.snapshot();
  report.totalElapsedMs = Math.round(performance.now() - start);
  report.attemptedLaunches = attempts.length;
  report.launches = {
    total: launches.length,
    planner: launches.filter((entry) => entry.role === "planner").length,
    executor: launches.filter((entry) => entry.role === "executor").length,
    records: launches,
  };
  report.usage = finalState.usage;
  report.cacheRatios = Object.fromEntries(["planner", "executor"].map((role) => {
    const usage = finalState.usage[role];
    const cached = usage.cached_input_tokens ?? 0;
    return [role, { cachedInputTokens: cached, inputTokens: usage.input_tokens, percent: usage.input_tokens ? Number((cached * 100 / usage.input_tokens).toFixed(2)) : 0 }];
  }));
  report.artifacts = [...requiredFiles, "e2e-report.json"].map((name) => join(workspace, name));
  report.gitStatus = (await execFileAsync("git", ["status", "--short", "--branch"], { cwd: workspace, shell: false, windowsHide: true })).stdout;
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.message;
  report.totalElapsedMs = Math.round(performance.now() - start);
  report.attemptedLaunches = attempts.length;
  report.launches = {
    total: launches.length,
    planner: launches.filter((entry) => entry.role === "planner").length,
    executor: launches.filter((entry) => entry.role === "executor").length,
    records: launches,
  };
  report.usage = controller.engine.snapshot().usage;
} finally {
  controller.dispose();
  runtime.dispose();
  await writeFile(join(workspace, "e2e-session.json"), JSON.stringify(sessionLog, null, 2));
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
