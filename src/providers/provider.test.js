import test from "node:test";
import assert from "node:assert/strict";
import { createProvider } from "./provider.js";

function makeProvider(handler, options = {}) {
  const calls = [];
  const request = async (req) => {
    calls.push(req);
    return handler(req);
  };
  return { provider: createProvider({ request, sleep: async () => {}, ...options }), calls };
}

const schema = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
};

test("OpenAI: builds Chat Completions request and normalizes text/tool calls", async () => {
  const { provider, calls } = makeProvider(() => ({
    status: 200,
    data: {
      choices: [
        {
          message: {
            content: "Reading the entry point.",
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"README.md"}' },
              },
            ],
          },
        },
      ],
    },
  }));

  const result = await provider.complete(
    {
      protocol: "openai",
      base_url: "https://api.example.test/v1/",
      api_key: "sk-offline-test-key",
      model: "planner-model",
      reasoning: { temperature: 0.1 },
    },
    "System instruction",
    [
      { role: "user", content: "Inspect this project" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-prev", name: "grep", input: { query: "TODO" } }],
      },
      {
        role: "tool",
        toolCallId: "call-prev",
        name: "grep",
        content: "no matches",
        isError: false,
      },
    ],
    [{ name: "read_file", description: "Read a file", input_schema: schema }],
  );

  assert.equal(calls.length, 1);
  const sent = calls[0];
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "https://api.example.test/v1/chat/completions");
  assert.equal(sent.headers["Content-Type"], "application/json");
  assert.equal(sent.headers.Authorization, "Bearer sk-offline-test-key");

  const body = JSON.parse(sent.body);
  assert.equal(body.model, "planner-model");
  assert.equal(body.temperature, 0.1);
  assert.deepEqual(body.tools, [
    {
      type: "function",
      function: { name: "read_file", description: "Read a file", parameters: schema },
    },
  ]);
  assert.deepEqual(body.messages, [
    { role: "system", content: "System instruction" },
    { role: "user", content: "Inspect this project" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call-prev",
          type: "function",
          function: { name: "grep", arguments: '{"query":"TODO"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call-prev", content: "no matches" },
  ]);
  assert.deepEqual(result, {
    text: "Reading the entry point.",
    toolCalls: [{ id: "call-1", name: "read_file", input: { path: "README.md" } }],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  });
});

test("Anthropic: builds Messages request, serializes tool results and normalizes blocks", async () => {
  const { provider, calls } = makeProvider(() => ({
    status: 200,
    data: {
      content: [
        { type: "text", text: "I will write the file." },
        {
          type: "tool_use",
          id: "tool-1",
          name: "write_file",
          input: { path: "a.txt", content: "ok" },
        },
      ],
    },
  }));

  const result = await provider.complete(
    {
      protocol: "anthropic",
      base_url: "https://gateway.example.test/v1",
      api_key: "sk-ant-offline-key",
      model: "executor-model",
      reasoning: { max_tokens: 1024, temperature: 0.2 },
    },
    "Execute the approved plan",
    [
      { role: "user", content: "Apply the change" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tool-prev", name: "read_file", input: { path: "a.txt" } }],
      },
      {
        role: "tool",
        toolCallId: "tool-prev",
        name: "read_file",
        content: "permission denied",
        isError: true,
      },
    ],
    [{ name: "write_file", description: "Write a file", input_schema: schema }],
  );

  const sent = calls[0];
  assert.equal(sent.url, "https://gateway.example.test/v1/messages");
  assert.equal(sent.headers["x-api-key"], "sk-ant-offline-key");
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  const body = JSON.parse(sent.body);
  assert.equal(body.model, "executor-model");
  assert.equal(body.system, "Execute the approved plan");
  assert.equal(body.max_tokens, 1024);
  assert.equal(body.temperature, 0.2);
  assert.deepEqual(body.tools, [
    { name: "write_file", description: "Write a file", input_schema: schema },
  ]);
  assert.deepEqual(body.messages, [
    { role: "user", content: [{ type: "text", text: "Apply the change" }] },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "tool-prev",
          name: "read_file",
          input: { path: "a.txt" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-prev",
          content: "permission denied",
          is_error: true,
        },
      ],
    },
  ]);
  assert.deepEqual(result, {
    text: "I will write the file.",
    toolCalls: [
      { id: "tool-1", name: "write_file", input: { path: "a.txt", content: "ok" } },
    ],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  });
});

test("Endpoint normalization avoids duplicated paths and honors HTTPS/loopback rules", async () => {
  const seen = [];
  const { provider } = makeProvider((req) => {
    seen.push(req.url);
    return req.url.includes("chat/completions")
      ? { status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }) }
      : { status: 200, body: { content: [] } };
  });
  const base = { api_key: "key", model: "m" };

  await provider.complete({ ...base, protocol: "openai", base_url: "https://openai.example.test/v1" }, "", [], []);
  await provider.complete({ ...base, protocol: "anthropic", base_url: "https://anthropic.example.test/v1/" }, "", [], []);
  await provider.complete({ ...base, protocol: "anthropic", base_url: "https://anthropic.example.test" }, "", [], []);
  await provider.complete({ ...base, protocol: "openai", base_url: "http://localhost:11434/v1" }, "", [], []);

  assert.deepEqual(seen, [
    "https://openai.example.test/v1/chat/completions",
    "https://anthropic.example.test/v1/messages",
    "https://anthropic.example.test/v1/messages",
    "http://localhost:11434/v1/chat/completions",
  ]);

  await assert.rejects(
    provider.complete({ ...base, protocol: "openai", base_url: "http://api.example.test/v1" }, "", [], []),
    /must use HTTPS/,
  );
  await assert.rejects(
    provider.complete({ ...base, protocol: "openai", base_url: "https://user:pass@api.example.test/v1" }, "", [], []),
    /embedded credentials/,
  );
  await assert.rejects(
    provider.complete({ ...base, protocol: "openai", base_url: "https://api.example.test/v1?x=1" }, "", [], []),
    /query string or fragment/,
  );
});

test("Invalid configuration, messages, tools and reasoning fail with clear errors", async () => {
  assert.throws(() => createProvider(), /request bridge/);
  assert.throws(() => createProvider({ request: "nope" }), /request bridge/);

  const { provider } = makeProvider(() => ({ status: 200, data: {} }));
  const ok = { protocol: "openai", base_url: "https://api.example.test/v1", api_key: "key", model: "m" };

  await assert.rejects(provider.complete({ ...ok, protocol: "unknown_protocol" }, "", [], []), /Unsupported provider protocol/);
  await assert.rejects(provider.complete({ ...ok, api_key: "" }, "", [], []), /api_key/);
  await assert.rejects(provider.complete(ok, "", "not an array", []), /messages must be an array/);
  await assert.rejects(provider.complete(ok, "", [{ role: "system", content: "x" }], []), /Unsupported provider message role/);
  await assert.rejects(provider.complete(ok, "", [{ role: "tool", content: "x" }], []), /toolCallId/);
  await assert.rejects(provider.complete(ok, "", [], "not an array"), /tools must be an array/);
  await assert.rejects(provider.complete(ok, "", [], [{ name: "x" }]), /input_schema/);
  await assert.rejects(
    provider.complete(ok, "", [{ role: "assistant", content: "", toolCalls: [{ name: "x" }] }], []),
    /requires a non-empty id/,
  );
  await assert.rejects(provider.complete({ ...ok, reasoning: { max_tokens: 0 } }, "", [], []), /positive integer/);
  await assert.rejects(provider.complete({ ...ok, reasoning: { temperature: "hot" } }, "", [], []), /temperature/);
});

test("HTTP failures and bridge exceptions are explicit and never expose the API key", async () => {
  const key = "sk-super-secret-value";
  const config = { protocol: "openai", base_url: "https://api.example.test/v1", api_key: key, model: "m" };

  const httpFailure = makeProvider(() => ({
    status: 401,
    data: { error: { message: `Invalid API key ${key}` } },
  }));
  await assert.rejects(
    httpFailure.provider.complete(config, "", [{ role: "user", content: "hi" }], []),
    (error) => {
      assert.match(error.message, /OpenAI API request failed \(HTTP 401\)/);
      assert.match(error.message, /\[REDACTED\]/);
      assert.equal(error.message.includes(key), false);
      return true;
    },
  );

  const transportFailure = makeProvider(() => {
    throw new Error(`connect ECONNREFUSED with ${key}`);
  });
  await assert.rejects(
    transportFailure.provider.complete(config, "", [{ role: "user", content: "hi" }], []),
    (error) => {
      assert.match(error.message, /request failed through the host bridge/);
      assert.equal(error.message.includes(key), false);
      return true;
    },
  );

  const badStatus = makeProvider(() => ({ data: {} }));
  await assert.rejects(
    badStatus.provider.complete(config, "", [{ role: "user", content: "hi" }], []),
    /missing an integer status/,
  );
});

test("OpenAI marks error tool results and Anthropic rejects tool calls on user messages", async () => {
  const openai = makeProvider(() => ({
    status: 200,
    data: { choices: [{ message: { content: "ok" } }] },
  }));
  await openai.provider.complete(
    { protocol: "openai", base_url: "https://api.example.test/v1", api_key: "key", model: "m" },
    "",
    [{ role: "tool", toolCallId: "c1", name: "shell", content: "exit 1", isError: true }],
    [],
  );
  assert.equal(JSON.parse(openai.calls[0].body).messages[0].content, "Error: exit 1");

  const anthropic = makeProvider(() => ({ status: 200, data: { content: [] } }));
  await assert.rejects(
    anthropic.provider.complete(
      { protocol: "anthropic", base_url: "https://api.example.test", api_key: "key", model: "m" },
      "",
      [{ role: "user", content: "hi", toolCalls: [{ id: "c1", name: "x", input: {} }] }],
      [],
    ),
    /only valid on assistant messages/,
  );
});

test("reasoning options cannot override protocol control fields", async () => {
  let requested = false;
  const { provider } = makeProvider(() => {
    requested = true;
    return { status: 200, data: { choices: [{ message: { content: "ok" } }] } };
  });
  const base = { base_url: "https://api.example.test/v1", api_key: "key", model: "m" };

  await assert.rejects(
    provider.complete({ ...base, protocol: "openai", reasoning: { messages: [] } }, "", [], []),
    /protected request field/,
  );
  await assert.rejects(
    provider.complete({ ...base, protocol: "anthropic", reasoning: { system: "override" } }, "", [], []),
    /protected request field/,
  );
  assert.equal(requested, false);
});

test("Base URLs that embed complete endpoints are not duplicated and bridge error stacks are not retained", async () => {
  const { provider } = makeProvider((req) => {
    assert.equal(req.url, "https://api.example.test/v1/chat/completions");
    const error = new Error("transport failed");
    error.stack = "Authorization: Bearer sk-hidden-in-stack";
    error.request = { headers: { Authorization: "Bearer sk-hidden-in-stack" } };
    throw error;
  });

  await assert.rejects(
    provider.complete({
      protocol: "openai", base_url: "https://api.example.test/v1/chat/completions",
      api_key: "sk-hidden-in-stack", model: "m",
    }, "", [], []),
    (error) => {
      assert.doesNotMatch(error.message, /sk-hidden-in-stack/);
      assert.equal(error.request, undefined);
      assert.doesNotMatch(error.stack, /sk-hidden-in-stack/);
      return true;
    },
  );
});

test("public entry exports the same factory and role configs remain independent", async () => {
  const module = await import("./index.js");
  assert.equal(module.createProvider, createProvider);
  const { provider, calls } = makeProvider(() => ({
    status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
  }));
  await Promise.all([
    provider.complete({ protocol: "openai", base_url: "https://planner.example.test/p/v1", api_key: "planner-secret", model: "p", reasoning: { effort: "high" } }, "", [], []),
    provider.complete({ protocol: "openai", base_url: "https://executor.example.test/v1", api_key: "executor-secret", model: "e", reasoning: { max_completion_tokens: 200 } }, "", [], []),
  ]);
  assert.equal(calls[0].url, "https://planner.example.test/p/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, "Bearer planner-secret");
  assert.equal(JSON.parse(calls[0].body).reasoning_effort, "high");
  assert.equal(JSON.parse(calls[1].body).max_completion_tokens, 200);
  assert.equal(calls[1].headers.Authorization, "Bearer executor-secret");
});

test("Anthropic preserves signed thinking blocks across canonical tool turns", async () => {
  const blocks = [
    { type: "thinking", thinking: "Opaque reasoning", signature: "signature-from-server" },
    { type: "text", text: "Inspecting" },
    { type: "tool_use", id: "think-call", name: "read_file", input: { path: "a.txt" } },
  ];
  let count = 0;
  const { provider, calls } = makeProvider(() => ({
    status: 200, body: { content: ++count === 1 ? blocks : [{ type: "text", text: "Done" }] },
  }));
  const config = { protocol: "anthropic", base_url: "https://api.example.test", api_key: "secret", model: "m", reasoning: { max_tokens: 4096, budget_tokens: 1024 } };
  const messages = [{ role: "user", content: "Inspect" }];
  const result = await provider.complete(config, "", messages, []);
  assert.deepEqual(Object.keys(result).sort(), ["text", "toolCalls", "usage"]);
  await provider.complete(config, "", [
    ...messages,
    { role: "assistant", content: result.text, toolCalls: result.toolCalls },
    { role: "tool", toolCallId: "think-call", name: "read_file", content: "file data" },
  ], []);
  assert.deepEqual(JSON.parse(calls[1].body).messages[1].content, blocks);
  assert.deepEqual(JSON.parse(calls[0].body).thinking, { type: "enabled", budget_tokens: 1024 });
});

test("incomplete completions, malformed tool calls and error envelopes fail explicitly", async () => {
  const config = { protocol: "openai", base_url: "https://api.example.test/v1", api_key: "secret", model: "m" };
  const cases = [
    [{ choices: [{ finish_reason: "length", message: { content: "partial" } }] }, /incomplete/],
    [{ choices: [{ message: { tool_calls: [{ id: "x", type: "function", function: { name: "read_file", arguments: "not json" } }] } }] }, /invalid JSON arguments/],
    [{ choices: [{ message: { tool_calls: [{ id: "x", type: "function", function: { name: "read_file" } }] } }] }, /missing arguments/],
    [{ error: { message: "failure" } }, /HTTP 200/],
  ];
  for (const [body, pattern] of cases) {
    const { provider } = makeProvider(() => ({ status: 200, body }));
    await assert.rejects(provider.complete(config, "", [], []), pattern);
  }
});

test("retries transient HTTP and transport failures with bounded exponential backoff", async () => {
  let attempt = 0;
  const delays = [];
  const { provider } = makeProvider(() => {
    attempt++;
    if (attempt < 4) return { status: [429, 502, 503][attempt - 1], body: { error: { message: "retry" } } };
    return { status: 200, body: { choices: [{ message: { content: "ok" } }] } };
  }, { maxAttempts: 4, retryBaseMs: 7, sleep: async (ms) => delays.push(ms) });
  const result = await provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []);
  assert.equal(result.text, "ok");
  assert.equal(attempt, 4);
  assert.deepEqual(delays, [7, 14, 28]);
});

test("retries network exceptions and 504, while ordinary HTTP failures remain terminal", async () => {
  let attempts = 0;
  const delays = [];
  const { provider } = makeProvider(() => {
    attempts++;
    if (attempts === 1) throw new TypeError("fetch failed");
    if (attempts === 2) return { status: 504, body: {} };
    if (attempts === 3) return { status: 200, body: { choices: [{ message: { content: "ok" } }] } };
  }, { retryBaseMs: 3, sleep: async (ms) => delays.push(ms) });
  await provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [3, 6]);

  let terminalAttempts = 0;
  const terminal = makeProvider(() => { terminalAttempts++; return { status: 403, body: {} }; }, {
    sleep: async () => assert.fail("non-retryable response slept"),
  });
  await assert.rejects(terminal.provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []), (error) => error.status === 403);
  assert.equal(terminalAttempts, 1);
});

test("retry exhaustion keeps HTTP status and redacts credentials", async () => {
  let attempt = 0;
  const delays = [];
  const { provider } = makeProvider(() => {
    attempt++;
    return { status: 503, body: { error: { message: "unavailable sk-secret" } } };
  }, { maxAttempts: 4, retryBaseMs: 10, sleep: async (ms) => delays.push(ms) });
  await assert.rejects(
    provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "sk-secret", model: "m" }, "", [], []),
    (error) => {
      assert.equal(error.name, "ProviderHttpError");
      assert.equal(error.status, 503);
      assert.doesNotMatch(error.message, /sk-secret/);
      assert.deepEqual(error.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
      return true;
    },
  );
  assert.equal(attempt, 4);
  assert.deepEqual(delays, [10, 20, 40]);
});

test("Retry-After seconds and HTTP dates override exponential backoff", async () => {
  const delays = [];
  let attempt = 0;
  const { provider } = makeProvider(() => {
    attempt++;
    if (attempt === 1) return { status: 429, headers: { "Retry-After": "2" }, body: {} };
    if (attempt === 2) return { status: 503, headers: { "retry-after": "Wed, 21 Oct 2015 07:28:02 GMT" }, body: {} };
    return { status: 200, body: { choices: [{ message: { content: "ok" } }] } };
  }, {
    retryBaseMs: 5,
    now: () => Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
    sleep: async (ms) => delays.push(ms),
  });
  await provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []);
  assert.deepEqual(delays, [2000, 2000]);
});

test("timeout aborts the bridge signal and clears its timer", async () => {
  let fireTimeout;
  let cleared = 0;
  let requestSignal;
  const { provider } = makeProvider((request) => {
    requestSignal = request.signal;
    return new Promise(() => {});
  }, {
    timeoutMs: 100,
    maxAttempts: 1,
    setTimeout(callback) { fireTimeout = callback; return 42; },
    clearTimeout(id) { assert.equal(id, 42); cleared++; },
  });
  const pending = provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(typeof fireTimeout, "function");
  fireTimeout();
  await assert.rejects(pending, (error) => error.name === "ProviderTimeoutError" && error.code === "ETIMEDOUT");
  assert.equal(requestSignal.aborted, true);
  assert.equal(cleared, 1);
});

test("caller cancellation aborts the bridge and cancels retry backoff", async () => {
  let cleared = 0;
  let seenSignal;
  const controller = new AbortController();
  const { provider } = makeProvider((request) => {
    seenSignal = request.signal;
    return new Promise(() => {});
  }, {
    maxAttempts: 1,
    setTimeout() { return 7; },
    clearTimeout(id) { assert.equal(id, 7); cleared++; },
  });
  const pending = provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], [], { signal: controller.signal });
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError" && error.usage.total_tokens === 0);
  assert.equal(seenSignal.aborted, true);
  assert.equal(cleared, 1);
});

test("completion deadline bounds Retry-After longer than the remaining budget", async () => {
  let requests = 0;
  const delays = [];
  const { provider } = makeProvider(() => {
    requests++;
    return { status: 429, headers: { "retry-after": "10" }, body: {} };
  }, {
    timeoutMs: 100,
    maxAttempts: 4,
    retryBaseMs: 1,
    now: () => 1_000,
    monotonicNow: () => 1_000,
    sleep: async (ms) => delays.push(ms),
  });
  await assert.rejects(provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []), (error) => {
    assert.equal(error.name, "ProviderTimeoutError");
    assert.equal(error.code, "ETIMEDOUT");
    assert.equal(error.status, undefined);
    return true;
  });
  assert.equal(requests, 1);
  assert.deepEqual(delays, [100]);
});

test("caller cancellation during default retry timer clears the timer and prevents another request", async () => {
  let requests = 0;
  let clearCount = 0;
  const controller = new AbortController();
  const provider = createProvider({
    request: async () => { requests++; return { status: 429, body: {} }; },
    maxAttempts: 4,
    retryBaseMs: 50,
    setTimeout: () => 9,
    clearTimeout: (id) => { assert.equal(id, 9); clearCount++; },
  });
  const pending = provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], [], { signal: controller.signal });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(requests, 1);
  assert.equal(clearCount, 1);
});

test("OpenAI repairs invalid arguments natively, preserves all call ids, and accumulates usage", async () => {
  const { provider, calls } = makeProvider(() => {
    const attempt = calls.length;
    if (attempt === 1) return { status: 200, body: {
      choices: [{ message: { content: "", tool_calls: [
        { id: "bad-id", type: "function", function: { name: "read_file", arguments: '{"path":' } },
        { id: "valid-id", type: "function", function: { name: "grep", arguments: '{"query":"x"}' } },
      ] } }], usage: { prompt_tokens: 4, completion_tokens: 2 },
    } };
    const repairedRequest = JSON.parse(calls.at(-1).body);
    assert.deepEqual(repairedRequest.messages.at(-2), {
      role: "tool", tool_call_id: "bad-id", content: "Error: OpenAI returned invalid JSON arguments for tool 'read_file'. This tool call was not executed. Return corrected tool calls with valid JSON object arguments.",
    });
    assert.equal(repairedRequest.messages.at(-1).tool_call_id, "valid-id");
    assert.deepEqual(repairedRequest.messages.at(-3).tool_calls[0], {
      id: "bad-id", type: "function", function: { name: "read_file", arguments: '{"path":' },
    });
    return { status: 200, body: {
      choices: [{ message: { content: "done", tool_calls: [{ id: "fixed-id", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] } }],
      usage: { prompt_tokens: 6, completion_tokens: 3 },
    } };
  }, { retryBaseMs: 0 });
  const result = await provider.complete({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" }, "", [], []);
  assert.deepEqual(result.toolCalls, [{ id: "fixed-id", name: "read_file", input: { path: "a" } }]);
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  assert.equal(calls.length, 2);
});

test("repair exhaustion and later HTTP failure retain usage without leaking raw arguments", async () => {
  let count = 0;
  const invalid = (usage) => ({ status: 200, body: {
    choices: [{ message: { content: "", tool_calls: [
      { id: `bad-${count}`, type: "function", function: { name: "read_file", arguments: `SECRET_RAW_${count}` } },
      { id: `peer-${count}`, type: "function", function: { name: "grep", arguments: "{}" } },
    ] } }], usage,
  } });
  const makeConfig = () => ({ protocol: "openai", base_url: "https://api.example.test/v1", api_key: "k", model: "m" });
  const exhausted = makeProvider(() => invalid((++count, { prompt_tokens: 2, completion_tokens: 1 })), { maxToolRepairs: 2 });
  await assert.rejects(exhausted.provider.complete(makeConfig(), "", [], []), (error) => {
    assert.equal(error.name, "ProviderToolArgumentsError");
    assert.deepEqual(error.usage, { input_tokens: 6, output_tokens: 3, total_tokens: 9 });
    assert.doesNotMatch(error.message, /SECRET_RAW/);
    return true;
  });
  assert.equal(exhausted.calls.length, 3);
  for (const [index, request] of exhausted.calls.slice(1).entries()) {
    const wire = JSON.parse(request.body);
    const ids = wire.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    assert.equal(ids.length, (index + 1) * 2);
    assert.equal(new Set(ids).size, ids.length);
  }

  count = 0;
  const secondFailure = makeProvider(() => {
    count++;
    return count === 1 ? invalid({ prompt_tokens: 5, completion_tokens: 3 }) : { status: 401, body: { error: { message: "denied" } } };
  });
  await assert.rejects(secondFailure.provider.complete(makeConfig(), "", [], []), (error) => {
    assert.equal(error.status, 401);
    assert.deepEqual(error.usage, { input_tokens: 5, output_tokens: 3, total_tokens: 8 });
    return true;
  });

  const failedResponse = makeProvider(() => ({ status: 503, body: {
    error: { message: "temporary overload" }, usage: { prompt_tokens: 4, completion_tokens: 2 },
  } }), { maxAttempts: 1 });
  await assert.rejects(failedResponse.provider.complete(makeConfig(), "", [], []), (error) => {
    assert.equal(error.status, 503);
    assert.deepEqual(error.usage, { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
    return true;
  });
});

test("Anthropic repairs invalid tool input while preserving signed thinking and usage", async () => {
  const signed = [
    { type: "thinking", thinking: "private", signature: "signed-original" },
    { type: "tool_use", id: "bad-ant", name: "read_file", input: "invalid-shape" },
    { type: "tool_use", id: "peer-ant", name: "grep", input: {} },
  ];
  const { provider, calls } = makeProvider(() => calls.length === 1
    ? { status: 200, body: { content: signed, usage: { input_tokens: 3, output_tokens: 1 } } }
    : { status: 200, body: { content: [{ type: "thinking", thinking: "fixed", signature: "signed-fixed" }, { type: "tool_use", id: "fixed-ant", name: "read_file", input: { path: "a" } }], usage: { input_tokens: 7, output_tokens: 2 } } });
  const config = { protocol: "anthropic", base_url: "https://api.example.test", api_key: "k", model: "m", reasoning: { max_tokens: 4096, budget_tokens: 1024 } };
  const result = await provider.complete(config, "", [{ role: "user", content: "read" }], []);
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 3, total_tokens: 13 });
  assert.deepEqual(result.toolCalls, [{ id: "fixed-ant", name: "read_file", input: { path: "a" } }]);
  const repairMessages = JSON.parse(calls[1].body).messages;
  assert.deepEqual(repairMessages[1].content, signed);
  assert.deepEqual(repairMessages[2].content.map((block) => block.tool_use_id), ["bad-ant", "peer-ant"]);
  await provider.complete(config, "", [
    { role: "user", content: "read" },
    { role: "assistant", content: result.text, toolCalls: result.toolCalls },
    { role: "tool", toolCallId: "fixed-ant", name: "read_file", content: "file" },
  ], []);
  assert.deepEqual(JSON.parse(calls[2].body).messages.at(-2).content, [
    { type: "thinking", thinking: "fixed", signature: "signed-fixed" },
    { type: "tool_use", id: "fixed-ant", name: "read_file", input: { path: "a" } },
  ]);
});
