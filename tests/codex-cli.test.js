import assert from "node:assert/strict";
import { test } from "node:test";
import { createProvider } from "../src/providers/provider.js";

// These tests exercise the injected process boundary only.  They never invoke
// Codex, make a network request, or load the repository's private config.json.
// The production adapter is expected to keep the existing provider contract:
// createProvider({ exec }).complete(config, system, messages, tools, options).

const MODEL = "gpt-6.1-sol";
const WORKSPACE = "C:\\bench_oc";

const READ_TOOLS = [
  { name: "read_file", description: "Read a file", input_schema: { type: "object" } },
  { name: "grep", description: "Search files", input_schema: { type: "object" } },
  { name: "list_dir", description: "List a directory", input_schema: { type: "object" } },
];

const WRITE_TOOLS = [
  ...READ_TOOLS,
  { name: "write_file", description: "Write a file", input_schema: { type: "object" } },
  { name: "run_command", description: "Run a command", input_schema: { type: "object" } },
];

function config(role, overrides = {}) {
  return {
    protocol: "codex_cli",
    codex_bin: "codex",
    cwd: WORKSPACE,
    model: MODEL,
    approval_policy: "never",
    ephemeral: true,
    json: true,
    role,
    ...overrides,
  };
}

function jsonl(...events) {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function normalizeInvocation(args) {
  // Accept either the documented object form or the common
  // execFile(bin, argv, options) form at the mock boundary.  Assertions below
  // still require the complete argv contract.
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const request = args[0];
    const options = request.options ?? {};
    return {
      bin: request.bin ?? request.file ?? request.command,
      argv: request.args ?? request.argv ?? [],
      cwd: request.cwd ?? options.cwd,
      input: request.input ?? request.stdin ?? options.input,
      signal: request.signal ?? options.signal,
    };
  }
  return {
    bin: args[0],
    argv: args[1] ?? [],
    cwd: args[2]?.cwd,
    input: args[2]?.input ?? args[2]?.stdin,
    signal: args[2]?.signal,
  };
}

function makeExec(response) {
  const calls = [];
  const exec = async (...args) => {
    const invocation = normalizeInvocation(args);
    calls.push(invocation);
    return typeof response === "function" ? response(invocation, calls) : response;
  };
  return { exec, calls };
}

function argvValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
}

function assertExecArgv(invocation, sandbox) {
  assert.equal(invocation.bin, "codex");
  assert.ok(invocation.argv.includes("exec"), "must invoke `codex exec`");
  assert.ok(invocation.argv.includes("--json"), "must request JSONL output");
  assert.ok(invocation.argv.includes("--ephemeral"), "must avoid persistent Codex sessions");
  assert.equal(argvValue(invocation.argv, "--sandbox"), sandbox);
  assert.equal(argvValue(invocation.argv, "-C"), WORKSPACE);
  assert.equal(argvValue(invocation.argv, "-m"), MODEL);
  const configIndex = invocation.argv.findIndex((value) => value === "-c" || value === "--config");
  assert.ok(configIndex >= 0, "approval_policy must be passed as a Codex config override");
  assert.match(String(invocation.argv[configIndex + 1]), /^approval_policy\s*=\s*(['"]?)(never)\1$/);
  assert.equal(invocation.cwd, WORKSPACE);
}

function makeProvider(exec, options = {}) {
  // The HTTP request bridge is deliberately unreachable in these tests.  A
  // Codex configuration must select the exec backend before it can ever call
  // this fallback bridge.
  return createProvider({
    exec,
    request: async () => {
      throw new Error("HTTP bridge must not be used by codex_cli tests");
    },
    timeoutMs: 200,
    ...options,
  });
}

test("codex CLI invocation honors the verified version/help contract", async () => {
  const { exec, calls } = makeExec((invocation) => {
    if (invocation.argv.includes("--version")) {
      return { code: 0, stdout: "codex-cli 0.175.0\n", stderr: "" };
    }
    if (invocation.argv.includes("--help")) {
      return { code: 0, stdout: "Usage: codex exec [OPTIONS] [PROMPT]\n--json\n--ephemeral\n--sandbox\n-C\n-m\n", stderr: "" };
    }
    return { code: 0, stdout: jsonl({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }), stderr: "" };
  });

  const provider = makeProvider(exec);
  assert.equal(typeof provider.checkCli, "function", "provider must expose a mocked CLI capability check");
  const info = await provider.checkCli({ codex_bin: "codex" });
  assert.equal(info.version, "codex-cli 0.175.0");
  assert.match(info.help, /--json/);
  assert.deepEqual(calls.map((call) => call.argv), [["--version"], ["exec", "--help"]]);
});

test("Planner is physically read-only and cannot produce a write effect", async () => {
  let writes = 0;
  const { exec, calls } = makeExec((invocation) => {
    assertExecArgv(invocation, "read-only");
    const prompt = invocation.argv.at(-1);
    assert.match(prompt, /logical read-only capabilities, not tool names/);
    assert.match(prompt, /exec_command or its code-mode shell interface/);
    assert.match(prompt, /Get-Content -LiteralPath/);
    assert.match(prompt, /never execute tests, builds, benchmarks or other project code/);
    assert.ok(!prompt.includes('"name":"write_file"'), "Planner descriptions remain read-only");
    if (invocation.argv.includes("workspace-write")) writes++;
    return {
      code: 0,
      stdout: jsonl(
        { type: "item.completed", item: { type: "agent_message", text: "The workspace contains only a starter file." } },
        { type: "turn.completed", usage: { input_tokens: 11, output_tokens: 8 } },
      ),
      stderr: "",
    };
  });

  const result = await makeProvider(exec).complete(
    config("planner", { sandbox: "workspace-write" }),
    "You are the read-only planner.",
    [{ role: "user", content: "Describe the project structure." }],
    // Supplying a write tool here is intentional: the adapter must enforce the
    // Planner boundary rather than trust the caller's tool list.
    [...READ_TOOLS, { name: "write_file", input_schema: { type: "object" } }],
  );

  assert.equal(writes, 0);
  assert.equal(calls.length, 1);
  assert.equal(result.text, "The workspace contains only a starter file.");
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(result.usage, { input_tokens: 11, output_tokens: 8, total_tokens: 19, cached_input_tokens: 0 });
});

test("Codex reasoning effort is passed through and cached input is not added twice", async () => {
  const { exec, calls } = makeExec({
    code: 0,
    stdout: jsonl(
      { type: "item.completed", item: { type: "agent_message", text: "The answer is 42." } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 10, total_tokens: 110 } },
    ),
    stderr: "",
  });
  const result = await makeProvider(exec).complete(
    config("planner", { reasoning: { effort: "low" } }),
    "", [{ role: "user", content: "Answer the question." }], READ_TOOLS,
  );

  const args = calls[0].argv;
  const effortIndex = args.findIndex((value, index) => value === "-c" && args[index + 1]?.startsWith("model_reasoning_effort="));
  assert.ok(effortIndex >= 0);
  assert.equal(args[effortIndex + 1], 'model_reasoning_effort="low"');
  assert.deepEqual(result.usage, {
    input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_input_tokens: 70,
  });
});

test("CLI rejects oversized quoted argv before spawning and preserves caller content", async () => {
  const { exec, calls } = makeExec({ code: 0, stdout: "", stderr: "" });
  const content = 'A "quoted" requirement. '.repeat(1600);
  const messages = [{ role: "user", content }];
  await assert.rejects(makeProvider(exec).complete(config("planner"), "", messages, READ_TOOLS),
    (error) => error.name === "RangeError" && /Windows command-line limit/.test(error.message));
  assert.equal(calls.length, 0);
  assert.equal(messages[0].content, content);
});

test("native CLI tool descriptions omit unused schemas without truncating user input", async () => {
  const { exec, calls } = makeExec({ code: 0, stderr: "", stdout: jsonl(
    { type: "item.completed", item: { type: "agent_message", text: "Answer" } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ) });
  const content = 'Preserve "this" complete request.';
  await makeProvider(exec).complete(config("planner"), "", [{ role: "user", content }], [
    { name: "read_file", description: "Inspect the full source", input_schema: { type: "object", description: "unused schema detail".repeat(2000) } },
  ]);
  const prompt = calls[0].argv.at(-1);
  assert.match(prompt, /Inspect the full source/);
  assert.ok(!prompt.includes("unused schema detail"));
  assert.ok(prompt.includes(JSON.stringify(content)));
});

test("Executor uses workspace-write and maps command_execution events", async () => {
  const { exec, calls } = makeExec((invocation) => {
    assertExecArgv(invocation, "workspace-write");
    return {
      code: 0,
      stdout: jsonl(
        { type: "item.completed", item: { type: "agent_message", text: "Running the planned check." } },
        {
          type: "item.completed",
          item: {
            type: "command_execution",
            id: "cmd-1",
            command: "python -m unittest discover -s tests -v",
            status: "completed",
            exit_code: 0,
            aggregated_output: "8 tests passed",
          },
        },
        { type: "turn.completed", usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } },
      ),
      stderr: "",
    };
  });

  const result = await makeProvider(exec).complete(
    config("executor"),
    "Execute the approved plan.",
    [{ role: "user", content: "Implement the task. Verification: python -m unittest discover -s tests -v" }],
    WRITE_TOOLS,
  );

  assert.equal(calls.length, 1);
  assert.equal(result.text, "Running the planned check.");
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.toolCalls[0], {
    id: "cmd-1",
    name: "run_command",
    input: { command: "python -m unittest discover -s tests -v" },
  });
  assert.deepEqual(result.usage, { input_tokens: 20, output_tokens: 10, total_tokens: 30, cached_input_tokens: 0 });
});

test("JSONL agent_message and turn.completed usage are normalized with total fallback", async () => {
  const { exec } = makeExec({
    code: 0,
    stdout: jsonl(
      { type: "thread.started", thread_id: "thread-offline" },
      { type: "item.completed", item: { type: "agent_message", text: "first" } },
      { type: "item.completed", item: { type: "agent_message", text: " second" } },
      { type: "turn.completed", usage: { input_tokens: 4, output_tokens: 6 } },
    ),
    stderr: "",
  });

  const result = await makeProvider(exec).complete(config("planner"), "", [], READ_TOOLS);
  assert.equal(result.text, "first second");
  assert.deepEqual(result.usage, { input_tokens: 4, output_tokens: 6, total_tokens: 10, cached_input_tokens: 0 });
});

test("completed CLI report carries a completion boundary alongside replayed checks", async () => {
  const report = {
    type: "execution_report", summary: "Implementation ready for independent checks.",
    completed_step_ids: ["implement"], verification_commands: ["python -m unittest discover -s tests -v"],
  };
  const { exec, calls } = makeExec({ code: 0, stderr: "", stdout: jsonl(
    { type: "item.completed", item: { type: "agent_message", text: "I will implement the approved plan now." } },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(report) } },
    { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 9 } },
  ) });
  const result = await makeProvider(exec).complete(config("executor"), "", [
    { role: "user", content: "Step implement; verification: python -m unittest discover -s tests -v" },
  ], [...WRITE_TOOLS, { name: "report_plan_progress", input_schema: { type: "object" } }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(result.executionReport, report);
  assert.deepEqual(result.toolCalls.map((call) => call.name), ["report_plan_progress", "run_command"]);
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 9, total_tokens: 109, cached_input_tokens: 80 });
});

test("CLI decision requests retain their JSON and cannot mark steps complete", async () => {
  for (const report of [
    { type: "escalate", reason: "Need a design decision", summary: "blocked", completed_step_ids: ["implement"] },
    { type: "execution_report", needsDecision: true, summary: "blocked", completed_step_ids: ["implement"] },
    { type: "execution_report", unresolvedDecision: true, summary: "blocked", completed_step_ids: ["implement"] },
  ]) {
    const { exec } = makeExec({ code: 0, stderr: "", stdout: jsonl(
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(report) } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ) });
    const result = await makeProvider(exec).complete(config("executor"), "", [], WRITE_TOOLS);
    assert.deepEqual(JSON.parse(result.text), report);
    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.executionReport, undefined);
  }
});

test("a recovered CLI stream error does not override turn.completed or lose usage", async () => {
  const counters = { input_tokens: 34862, cached_input_tokens: 20543, output_tokens: 231 };
  const { exec } = makeExec({ code: 0, stderr: "", stdout: jsonl(
    { type: "thread.started", thread_id: "recovered-stream" },
    { type: "turn.started" },
    { type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion: Transport error: network error: error decoding response body)" },
    { type: "item.completed", item: { type: "agent_message", text: '{"type":"answer","answer":"Recovered."}' } },
    { type: "turn.completed", usage: counters },
  ) });
  const result = await makeProvider(exec).complete(config("planner"), "", [], READ_TOOLS);
  assert.equal(JSON.parse(result.text).answer, "Recovered.");
  assert.deepEqual(result.usage, { ...counters, total_tokens: 35093 });
});

test("unrecovered stream errors and terminal failed turns remain failures", async () => {
  for (const events of [
    [{ type: "error", message: "Stream disconnected" }],
    [{ type: "error", message: "Reconnecting..." }, { type: "turn.failed", error: { message: "Retries exhausted" } }],
    [{ type: "turn.completed", usage: { input_tokens: 8, cached_input_tokens: 3, output_tokens: 2 } }, { type: "turn.failed", error: { message: "Later turn failed" } }],
  ]) {
    const { exec } = makeExec({ code: 0, stderr: "", stdout: jsonl(...events) });
    await assert.rejects(makeProvider(exec).complete(config("planner"), "", [], READ_TOOLS), (error) => {
      assert.match(error.message, /Codex CLI turn failed/);
      if (events[0].type === "turn.completed") {
        assert.deepEqual(error.usage, { input_tokens: 8, cached_input_tokens: 3, output_tokens: 2, total_tokens: 10 });
      }
      return true;
    });
  }
});

test("canceling an in-flight Codex process aborts the injected exec", async () => {
  let observedSignal;
  const { exec } = makeExec((invocation) => new Promise((resolve, reject) => {
    observedSignal = invocation.signal;
    if (!observedSignal) return reject(new Error("Codex process must receive an AbortSignal"));
    observedSignal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  }));
  const controller = new AbortController();
  const pending = makeProvider(exec, { timeoutMs: 1_000 }).complete(config("executor"), "", [], WRITE_TOOLS, { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(observedSignal.aborted, true);
});

test("Codex process timeout is surfaced as a timeout error", async () => {
  const { exec } = makeExec((invocation) => new Promise((resolve, reject) => {
    invocation.signal?.addEventListener("abort", () => {
      const error = new Error("timed out");
      error.name = "AbortError";
      error.code = "ETIMEDOUT";
      reject(error);
    }, { once: true });
  }));

  await assert.rejects(
    makeProvider(exec, { timeoutMs: 10 }).complete(config("planner"), "", [], READ_TOOLS),
    (error) => error.name === "ProviderTimeoutError" || error.code === "ETIMEDOUT",
  );
});

test("malformed Codex output is rejected without exposing process internals", async () => {
  const secretLikeOutput = "not-json SECRET_RAW_OUTPUT";
  const { exec } = makeExec({ code: 0, stdout: `${secretLikeOutput}\n`, stderr: "" });
  await assert.rejects(
    makeProvider(exec).complete(config("planner"), "", [], READ_TOOLS),
    (error) => /JSONL|JSON|malformed|output/i.test(error.message) && !error.message.includes("SECRET_RAW_OUTPUT"),
  );
});

test("nonzero Codex process exit is returned as a structured provider error", async () => {
  const { exec } = makeExec({ code: 2, stdout: "", stderr: "codex failed" });
  await assert.rejects(
    makeProvider(exec).complete(config("executor"), "", [], WRITE_TOOLS),
    (error) => /Codex|exit|process/i.test(error.message) && error.name !== "TypeError",
  );
});
