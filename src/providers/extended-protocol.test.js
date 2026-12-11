import test from "node:test";
import assert from "node:assert/strict";
import { createProvider } from "./provider.js";

const schema = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
};

function makeProvider(handler, options = {}) {
  const requests = [];
  const provider = createProvider({
    request: async (request) => {
      requests.push(request);
      return handler(request, requests);
    },
    sleep: async () => {},
    retryBaseMs: 0,
    ...options,
  });
  return { provider, requests };
}

function responsesConfig(overrides = {}) {
  return {
    protocol: "openai_responses",
    base_url: "https://responses.example.test/v1",
    api_key: "offline-responses-test-key",
    model: "responses-test-model",
    ...overrides,
  };
}

function openAIConfig(overrides = {}) {
  return {
    protocol: "openai",
    base_url: "https://chat.example.test/v1",
    api_key: "offline-chat-test-key",
    model: "chat-test-model",
    ...overrides,
  };
}

function anthropicConfig(overrides = {}) {
  return {
    protocol: "anthropic",
    base_url: "https://anthropic.example.test",
    api_key: "offline-anthropic-test-key",
    model: "anthropic-test-model",
    ...overrides,
  };
}

function geminiConfig(overrides = {}) {
  return {
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com/v1beta",
    api_key: "offline-gemini-test-key",
    model: "gemini-test-model",
    ...overrides,
  };
}

function header(request, name) {
  const key = Object.keys(request.headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : request.headers[key];
}

function responseMessage(text) {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
}

function successResponse(protocol, text = "ok") {
  if (protocol === "openai") {
    return { choices: [{ message: { role: "assistant", content: text } }], usage: { prompt_tokens: 2, completion_tokens: 3 } };
  }
  if (protocol === "openai_responses") {
    return { output: [responseMessage(text)], usage: { input_tokens: 2, output_tokens: 3 } };
  }
  if (protocol === "anthropic") {
    return { content: [{ type: "text", text }], usage: { input_tokens: 2, output_tokens: 3 } };
  }
  return {
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 },
  };
}

function configFor(protocol, overrides = {}) {
  if (protocol === "openai") return openAIConfig(overrides);
  if (protocol === "openai_responses") return responsesConfig(overrides);
  if (protocol === "anthropic") return anthropicConfig(overrides);
  return geminiConfig(overrides);
}

test("OpenAI Responses uses native function-call history and normalizes usage", async () => {
  const replies = [
    {
      id: "resp-first",
      output: [
        { type: "function_call", id: "fc_item_1", call_id: "call_native_1", name: "lookup", arguments: '{"query":"status"}' },
        responseMessage("Checking status."),
      ],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    },
    {
      id: "resp-second",
      output: [responseMessage("The service is healthy.")],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    },
  ];
  const { provider, requests } = makeProvider(() => ({ status: 200, data: replies.shift() }));
  const config = responsesConfig({
    reasoning: { effort: "high" },
    http_headers: { "X-Role-Route": "planner" },
  });
  const tools = [{ name: "lookup", description: "Look up a status", input_schema: schema }];
  const initialMessages = [{ role: "user", content: "Check the service" }];

  const first = await provider.complete(config, "Use available tools.", initialMessages, tools);
  assert.deepEqual(first, {
    text: "Checking status.",
    toolCalls: [{ id: "call_native_1", name: "lookup", input: { query: "status" } }],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
  });

  const completed = await provider.complete(config, "Use available tools.", [
    ...initialMessages,
    { role: "assistant", content: first.text, toolCalls: first.toolCalls },
    { role: "tool", toolCallId: first.toolCalls[0].id, name: "lookup", content: "healthy" },
  ], tools);
  assert.equal(completed.text, "The service is healthy.");

  assert.equal(requests[0].url, "https://responses.example.test/v1/responses");
  assert.equal(header(requests[0], "authorization"), "Bearer offline-responses-test-key");
  assert.equal(header(requests[0], "x-role-route"), "planner");
  const firstBody = JSON.parse(requests[0].body);
  assert.equal(firstBody.model, "responses-test-model");
  assert.equal(firstBody.instructions, "Use available tools.");
  assert.deepEqual(firstBody.reasoning, { effort: "high" });
  assert.deepEqual(firstBody.tools, [{ type: "function", name: "lookup", description: "Look up a status", parameters: schema }]);
  assert.deepEqual(firstBody.input, [{ role: "user", content: "Check the service" }]);

  const secondInput = JSON.parse(requests[1].body).input;
  assert.deepEqual(secondInput.filter((item) => item.type === "function_call" || item.type === "function_call_output"), [
    {
      type: "function_call",
      id: "fc_item_1",
      call_id: "call_native_1",
      name: "lookup",
      arguments: '{"query":"status"}',
    },
    { type: "function_call_output", call_id: "call_native_1", output: "healthy" },
  ]);
  assert.deepEqual(completed.usage, { input_tokens: 7, output_tokens: 3, total_tokens: 10 });
});

test("OpenAI Responses repairs malformed function arguments without losing native IDs", async () => {
  const { provider, requests } = makeProvider((_request, seen) => {
    if (seen.length === 1) {
      return { status: 200, data: {
        id: "resp-malformed",
        output: [
          { type: "function_call", id: "fc_bad_item", call_id: "call_bad", name: "lookup", arguments: '{"query":' },
          { type: "function_call", id: "fc_peer_item", call_id: "call_peer", name: "lookup", arguments: '{"query":"peer"}' },
          responseMessage("I need valid arguments."),
        ],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      } };
    }
    return { status: 200, data: {
      id: "resp-repaired",
      output: [
        { type: "function_call", id: "fc_fixed_item", call_id: "call_fixed", name: "lookup", arguments: '{"query":"fixed"}' },
        responseMessage("Repaired."),
      ],
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    } };
  });

  const result = await provider.complete(responsesConfig(), "", [{ role: "user", content: "Look it up" }], []);
  assert.deepEqual(result, {
    text: "Repaired.",
    toolCalls: [{ id: "call_fixed", name: "lookup", input: { query: "fixed" } }],
    usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
  });
  assert.equal(requests.length, 2);

  const repairInput = JSON.parse(requests[1].body).input;
  const functionCalls = repairInput.filter((item) => item.type === "function_call");
  assert.deepEqual(functionCalls.map(({ id, call_id }) => ({ id, call_id })), [
    { id: "fc_bad_item", call_id: "call_bad" },
    { id: "fc_peer_item", call_id: "call_peer" },
  ]);
  const feedback = repairInput.filter((item) => item.type === "function_call_output");
  assert.deepEqual(feedback.map((item) => item.call_id), ["call_bad", "call_peer"]);
  assert.ok(feedback.every((item) => typeof item.output === "string" && /not executed/i.test(item.output)));
});

test("Gemini native function calls map to model/user turns without invented response IDs", async () => {
  const replies = [
    {
      candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "lookup", args: { query: "status" } } }] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
    },
    {
      candidates: [{ content: { role: "model", parts: [{ text: "The service is healthy." }] } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
    },
  ];
  const { provider, requests } = makeProvider(() => ({ status: 200, data: replies.shift() }));
  const config = geminiConfig({
    reasoning: { temperature: 0.25, thinkingBudget: 1024 },
    http_headers: { "X-Role-Route": "executor" },
  });
  const tools = [{ name: "lookup", description: "Look up a status", input_schema: schema }];
  const original = [{ role: "user", content: "Check the service" }];

  const first = await provider.complete(config, "Use available tools.", original, tools);
  assert.equal(first.toolCalls.length, 1);
  assert.equal(typeof first.toolCalls[0].id, "string");
  assert.notEqual(first.toolCalls[0].id, "");
  assert.equal(first.toolCalls[0].name, "lookup");
  assert.deepEqual(first.toolCalls[0].input, { query: "status" });
  assert.deepEqual(first.usage, { input_tokens: 4, output_tokens: 2, total_tokens: 6 });

  const completed = await provider.complete(config, "Use available tools.", [
    ...original,
    { role: "assistant", content: first.text, toolCalls: first.toolCalls },
    { role: "tool", toolCallId: first.toolCalls[0].id, name: "lookup", content: "healthy" },
  ], tools);
  assert.equal(completed.text, "The service is healthy.");
  assert.deepEqual(completed.usage, { input_tokens: 7, output_tokens: 3, total_tokens: 10 });

  assert.equal(requests[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent");
  assert.equal(header(requests[0], "x-goog-api-key"), "offline-gemini-test-key");
  assert.equal(header(requests[0], "x-role-route"), "executor");
  const firstBody = JSON.parse(requests[0].body);
  assert.deepEqual(firstBody.systemInstruction, { parts: [{ text: "Use available tools." }] });
  assert.deepEqual(firstBody.tools, [{ functionDeclarations: [{ name: "lookup", description: "Look up a status", parameters: schema }] }]);
  assert.deepEqual(firstBody.generationConfig, {
    temperature: 0.25,
    thinkingConfig: { thinkingBudget: 1024 },
  });

  const secondContents = JSON.parse(requests[1].body).contents;
  assert.deepEqual(secondContents.slice(-2), [
    { role: "model", parts: [{ functionCall: { name: "lookup", args: { query: "status" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: { result: "healthy" } } }] },
  ]);
  assert.equal("id" in secondContents.at(-1).parts[0].functionResponse, false);
});

test("Gemini repairs malformed function arguments and aggregates native usage metadata", async () => {
  const { provider, requests } = makeProvider((_request, seen) => seen.length === 1
    ? { status: 200, data: {
      candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "lookup", args: "not-an-object" } }] } }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
    } }
    : { status: 200, data: {
      candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "lookup", args: { query: "fixed" } } }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
    } });

  const result = await provider.complete(geminiConfig(), "", [{ role: "user", content: "Look it up" }], []);
  assert.equal(result.toolCalls[0].name, "lookup");
  assert.deepEqual(result.toolCalls[0].input, { query: "fixed" });
  assert.deepEqual(result.usage, { input_tokens: 7, output_tokens: 3, total_tokens: 10 });
  assert.equal(requests.length, 2);

  const repairParts = JSON.parse(requests[1].body).contents.flatMap((content) => content.parts);
  const originalCall = repairParts.find((part) => part.functionCall)?.functionCall;
  const repairResponse = repairParts.find((part) => part.functionResponse)?.functionResponse;
  assert.deepEqual(originalCall, { name: "lookup", args: "not-an-object" });
  assert.equal(repairResponse.name, "lookup");
  assert.match(JSON.stringify(repairResponse.response), /not executed/i);
  assert.equal("id" in originalCall, false);
  assert.equal("id" in repairResponse, false);
});

test("all four native protocols preserve isolated custom headers and expected endpoints", async () => {
  const protocols = ["openai", "openai_responses", "anthropic", "gemini"];
  const expectedPaths = [
    "https://chat.example.test/v1/chat/completions",
    "https://responses.example.test/v1/responses",
    "https://anthropic.example.test/v1/messages",
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent",
  ];
  const { provider, requests } = makeProvider((request) => ({ status: 200, data: successResponse(
    protocols[requests.length === 0 ? 0 : requests.length - 1], "ok",
  ) }));

  for (let index = 0; index < protocols.length; index++) {
    const protocol = protocols[index];
    const role = index % 2 === 0 ? "planner" : "executor";
    const result = await provider.complete(configFor(protocol, {
      http_headers: { "X-Role-Route": role, [`X-Only-${role}`]: "yes" },
    }), "system", [{ role: "user", content: "hello" }], []);
    assert.equal(result.text, "ok");
    assert.equal(requests[index].url, expectedPaths[index]);
    assert.equal(header(requests[index], "x-role-route"), role);
    assert.equal(header(requests[index], `x-only-${role}`), "yes");
    assert.equal(header(requests[index], `x-only-${role === "planner" ? "executor" : "planner"}`), undefined);
  }

  assert.equal(header(requests[2], "anthropic-version"), "2023-06-01");
  assert.equal(header(requests[3], "x-goog-api-key"), "offline-gemini-test-key");
  assert.equal(JSON.parse(requests[0].body).messages[0].role, "system");
  assert.equal(JSON.parse(requests[1].body).instructions, "system");
  assert.equal(JSON.parse(requests[2].body).system, "system");
  assert.deepEqual(JSON.parse(requests[3].body).systemInstruction, { parts: [{ text: "system" }] });
});

test("all four native protocols share retry, timeout, and usage normalization", async (t) => {
  const cases = [
    {
      protocol: "OpenAI Chat Completions",
      config: openAIConfig(),
      success: successResponse("openai"),
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
    {
      protocol: "OpenAI Responses",
      config: responsesConfig(),
      success: successResponse("openai_responses"),
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
    {
      protocol: "Anthropic Messages",
      config: anthropicConfig(),
      success: successResponse("anthropic"),
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
    {
      protocol: "Gemini",
      config: geminiConfig(),
      success: successResponse("gemini"),
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
  ];

  for (const entry of cases) {
    await t.test(`${entry.protocol} retries transient HTTP failures`, async () => {
      const delays = [];
      const { provider, requests } = makeProvider((_request, seen) => seen.length === 1
        ? { status: 503, data: { error: { message: "temporary outage" } } }
        : { status: 200, data: entry.success }, {
        maxAttempts: 2,
        retryBaseMs: 5,
        sleep: async (milliseconds) => delays.push(milliseconds),
      });

      const result = await provider.complete(entry.config, "", [{ role: "user", content: "hello" }], []);
      assert.equal(result.text, "ok");
      assert.deepEqual(result.usage, entry.usage);
      assert.equal(requests.length, 2);
      assert.deepEqual(delays, [5]);
    });

    await t.test(`${entry.protocol} timeout aborts the bridge request`, async () => {
      let fireTimeout;
      let bridgeSignal;
      let markStarted;
      const started = new Promise((resolve) => { markStarted = resolve; });
      const provider = createProvider({
        request: ({ signal }) => {
          bridgeSignal = signal;
          markStarted();
          return new Promise(() => {});
        },
        maxAttempts: 1,
        timeoutMs: 25,
        setTimeout(callback) { fireTimeout = callback; return 27; },
        clearTimeout(id) { assert.equal(id, 27); },
      });
      const pending = provider.complete(entry.config, "", [{ role: "user", content: "hello" }], []);
      await started;
      fireTimeout();
      await assert.rejects(pending, (error) => error.name === "ProviderTimeoutError" && error.code === "ETIMEDOUT");
      assert.equal(bridgeSignal.aborted, true);
    });
  }
});

test("malformed native tool arguments retain toolCallId and are repaired on the next model turn", async (t) => {
  const cases = [
    {
      protocol: "OpenAI Chat Completions",
      config: openAIConfig(),
      bad: { choices: [{ message: { role: "assistant", content: null, tool_calls: [
        { id: "chat-call-bad", type: "function", function: { name: "lookup", arguments: '{"query":' } },
      ] } }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
      fixed: { choices: [{ message: { role: "assistant", content: "Repaired." } }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
      inspectRepair(request) {
        const messages = JSON.parse(request.body).messages;
        assert.ok(messages.some((message) => message.role === "tool" && message.tool_call_id === "chat-call-bad" && /invalid JSON/i.test(message.content)));
      },
    },
    {
      protocol: "OpenAI Responses",
      config: responsesConfig(),
      bad: { id: "resp-bad", output: [
        { type: "function_call", id: "fc-bad-item", call_id: "responses-call-bad", name: "lookup", arguments: '{"query":' },
      ], usage: { input_tokens: 2, output_tokens: 1 } },
      fixed: { output: [responseMessage("Repaired.")], usage: { input_tokens: 4, output_tokens: 2 } },
      inspectRepair(request) {
        const input = JSON.parse(request.body).input;
        assert.ok(input.some((item) => item.type === "function_call_output" && item.call_id === "responses-call-bad" && /invalid JSON/i.test(item.output)));
      },
    },
    {
      protocol: "Anthropic Messages",
      config: anthropicConfig(),
      bad: { content: [{ type: "tool_use", id: "anthropic-call-bad", name: "lookup", input: '{"query":' }], usage: { input_tokens: 2, output_tokens: 1 } },
      fixed: { content: [{ type: "text", text: "Repaired." }], usage: { input_tokens: 4, output_tokens: 2 } },
      inspectRepair(request) {
        const messages = JSON.parse(request.body).messages;
        assert.ok(messages.some((message) => message.role === "user" && message.content.some((block) =>
          block.type === "tool_result" && block.tool_use_id === "anthropic-call-bad" && block.is_error === true && /invalid JSON/i.test(block.content))));
      },
    },
    {
      protocol: "Gemini",
      config: geminiConfig(),
      bad: { candidates: [{ content: { role: "model", parts: [
        { functionCall: { id: "gemini-call-bad", name: "lookup", args: "not-an-object" } },
      ] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } },
      fixed: { candidates: [{ content: { role: "model", parts: [{ text: "Repaired." }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } },
      inspectRepair(request) {
        const parts = JSON.parse(request.body).contents.flatMap((content) => content.parts);
        assert.ok(parts.some((part) => part.functionResponse?.id === "gemini-call-bad" && /not executed/i.test(JSON.stringify(part.functionResponse.response))));
      },
    },
  ];

  for (const entry of cases) {
    await t.test(entry.protocol, async () => {
      const { provider, requests } = makeProvider((_request, seen) => ({
        status: 200,
        data: seen.length === 1 ? entry.bad : entry.fixed,
      }));
      const result = await provider.complete(entry.config, "", [{ role: "user", content: "Look it up" }], []);
      assert.equal(result.text, "Repaired.");
      assert.deepEqual(result.toolCalls, []);
      assert.deepEqual(result.usage, { input_tokens: 6, output_tokens: 3, total_tokens: 9 });
      assert.equal(requests.length, 2);
      entry.inspectRepair(requests[1]);
    });
  }
});


test("HTTP adapters preserve provider cache usage without double-counting cached input", async (t) => {
  const cases = [
    {
      name: "OpenAI Chat Completions", protocol: "openai", config: openAIConfig(),
      payload: { choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 6 } } },
      expected: { input_tokens: 10, output_tokens: 2, total_tokens: 12, cached_input_tokens: 6 }
    },
    {
      name: "OpenAI Responses", protocol: "openai_responses", config: responsesConfig(),
      payload: { output: [responseMessage("ok")],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 6 } } },
      expected: { input_tokens: 10, output_tokens: 2, total_tokens: 12, cached_input_tokens: 6 }
    },
    {
      name: "Gemini", protocol: "gemini", config: geminiConfig(),
      payload: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12, cachedContentTokenCount: 6 } },
      expected: { input_tokens: 10, output_tokens: 2, total_tokens: 12, cached_input_tokens: 6 }
    },
    {
      name: "Anthropic Messages", protocol: "anthropic", config: anthropicConfig(),
      payload: { content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 5 } },
      expected: { input_tokens: 12, output_tokens: 2, total_tokens: 14, cached_input_tokens: 3 }
    }
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const { provider } = makeProvider(() => ({ status: 200, data: entry.payload }));
      const result = await provider.complete(entry.config, "system", [{ role: "user", content: "hello" }], []);
      assert.deepEqual(result.usage, entry.expected);
    });
  }
});

test("cache aggregation accumulates across native argument repair and leaves uncached usage shape unchanged", async () => {
  const replies = [
    { choices: [{ message: { role: "assistant", content: null, tool_calls: [
      { id: "cache-call", type: "function", function: { name: "lookup", arguments: '{"query":' } }
    ] } }], usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } } },
    { choices: [{ message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 7, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } }
  ];
  const { provider } = makeProvider(() => ({ status: 200, data: replies.shift() }));
  const result = await provider.complete(openAIConfig(), "", [{ role: "user", content: "hello" }], []);
  assert.deepEqual(result.usage, { input_tokens: 17, output_tokens: 3, total_tokens: 20, cached_input_tokens: 7 });
  const uncached = makeProvider(() => ({ status: 200, data: successResponse("openai") }));
  const noCache = await uncached.provider.complete(openAIConfig(), "", [{ role: "user", content: "hello" }], []);
  assert.deepEqual(noCache.usage, { input_tokens: 2, output_tokens: 3, total_tokens: 5 });
});
