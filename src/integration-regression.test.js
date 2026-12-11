import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createProvider } from "./providers/index.js";
import {
  createHarness, deferred, planArtifact, reply, tool, toolsReply,
} from "../tests/harness.js";

const options = { timeout: 10000 };

test("Supervisor regression: sequential successful checks both remain passed and complete", options, async (t) => {
  const artifact = planArtifact({
    steps: [{ id: "step-1", title: "Implement", description: "Run both independent checks", verification: ["check-a", "check-b"] }],
    verification: ["check-a", "check-b"],
  });
  const h = await createHarness(t, {
    loopback: true,
    planner: [reply({ type: "plan", artifact }), reply({ type: "complete", summary: "Both checks passed." })],
    executor: [
      toolsReply(tool("check-a", "run_command", { command: "check-a" })),
      toolsReply(tool("check-b", "run_command", { command: "check-b" })),
      toolsReply(tool("progress", "report_plan_progress", { step_id: "step-1", status: "completed" }), tool("diff", "git_diff", {})),
      reply("Ready for review"),
    ],
  });
  const state = await h.engine.submit("Implement and run check-a and check-b");
  assert.equal(state.phase, "complete", JSON.stringify(state.error));
  assert.deepEqual(state.checks.map(({ command, status }) => [command, status]), [["check-a", "passed"], ["check-b", "passed"]]);
  h.assertConsumed();
});

test("Supervisor regression: physical write finishes and dirty workspace refreshes before Planner audit", options, async (t) => {
  const started = deferred();
  const release = deferred();
  const order = [];
  const h = await createHarness(t, {
    loopback: true,
    planner: [reply({ type: "plan", artifact: planArtifact() }), (request) => {
      order.push("planner_audit_started");
      assert.ok(order.includes("physical_write_finished"));
      assert.match(JSON.stringify(request.body.messages), /src\/feature\.js/);
      return reply({ type: "answer", answer: "New requirement audited after the committed write." });
    }],
    executor: [toolsReply(tool("physical-write", "write_file", { path: "src/feature.js", content: "export const value = 1;\n" }))],
    toolHandler: async (payload, files) => {
      if (payload.action !== "write_file") return undefined;
      order.push("physical_write_started");
      started.resolve();
      await release.promise;
      files.set(payload.input.path, payload.input.content);
      order.push("physical_write_finished");
      return { written: true, path: payload.input.path };
    },
  });
  t.after(() => release.resolve());
  const original = h.engine.submit("Implement the feature");
  await started.promise;
  const interrupted = h.engine.submit("Pause and audit a new requirement");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!order.includes("planner_audit_started"), "Planner cannot race a pending physical write");
  release.resolve();
  const state = await interrupted;
  await original;
  assert.deepEqual(order, ["physical_write_started", "physical_write_finished", "planner_audit_started"]);
  assert.ok(h.states.some((snapshot) => snapshot.diffDirty === true), "the committed stale-generation write must mark shared workspace dirty");
  assert.ok(h.execCalls.some((call) => call.action === "git_diff"), "audit must refresh workspace diff after the old write");
  assert.match(state.diffDigest, /feature\.js/);
  h.assertConsumed();
});

async function loopback(t, handler) {
  const failures = [];
  const server = http.createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const response = await handler(JSON.parse(body), req);
      res.writeHead(response.status ?? 200, { "content-type": "application/json", ...response.headers });
      res.end(JSON.stringify(response.body));
    } catch (error) {
      failures.push(error);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const request = (args) => new Promise((resolve, reject) => {
    const req = http.request(args.url, { method: args.method, headers: args.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("Regression HTTP timeout")));
    req.end(args.body);
  });
  return { request, base_url: `http://127.0.0.1:${server.address().port}/v1`, assertClean: () => assert.deepEqual(failures, []) };
}

test("Supervisor regression: real HTTP 429 responses back off exponentially then succeed", options, async (t) => {
  let requests = 0;
  const delays = [];
  const wire = await loopback(t, () => ++requests < 3
    ? { status: 429, body: { error: { message: "Rate limited" } } }
    : { body: { choices: [{ message: { content: "Recovered" } }], usage: { prompt_tokens: 7, completion_tokens: 5 } } });
  const provider = createProvider({ request: wire.request, sleep: async (delay) => { delays.push(delay); }, retryBaseMs: 10 });
  const result = await provider.complete({ protocol: "openai", base_url: wire.base_url, api_key: "offline", model: "regression" }, "", [], []);
  assert.equal(requests, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.equal(result.text, "Recovered");
  assert.equal(result.usage.total_tokens, 12);
  wire.assertClean();
});

for (const protocol of ["openai", "anthropic"]) {
  test(`Supervisor regression: malformed ${protocol} tool arguments return the same call id and self-repair`, options, async (t) => {
    let requests = 0;
    const id = "malformed-call-17";
    const wire = await loopback(t, (body) => {
      requests += 1;
      if (requests === 1) return { body: protocol === "openai"
        ? { choices: [{ message: { content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{broken" } }] } }], usage: { prompt_tokens: 2, completion_tokens: 3 } }
        : { content: [{ type: "tool_use", id, name: "read_file", input: "{broken" }], usage: { input_tokens: 2, output_tokens: 3 } } };
      const error = protocol === "openai"
        ? body.messages.find((message) => message.role === "tool" && message.tool_call_id === id)
        : body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((block) => block.type === "tool_result" && block.tool_use_id === id);
      assert.ok(error, "format error must retain the original tool call identity");
      if (protocol === "anthropic") assert.equal(error.is_error, true);
      assert.match(error.content, /JSON|argument|input/i);
      return { body: protocol === "openai"
        ? { choices: [{ message: { content: "", tool_calls: [{ id: "fixed-call", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] } }], usage: { prompt_tokens: 4, completion_tokens: 1 } }
        : { content: [{ type: "tool_use", id: "fixed-call", name: "read_file", input: { path: "README.md" } }], usage: { input_tokens: 4, output_tokens: 1 } } };
    });
    const provider = createProvider({ request: wire.request });
    const result = await provider.complete({ protocol, base_url: wire.base_url, api_key: "offline", model: "repair" }, "", [{ role: "user", content: "Read README" }], [{ name: "read_file", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }]);
    assert.equal(requests, 2);
    assert.deepEqual(result.toolCalls.map(({ id, input }) => ({ id, input })), [{ id: "fixed-call", input: { path: "README.md" } }]);
    assert.equal(result.usage.total_tokens, 10, "usage includes both the malformed response and repair");
    wire.assertClean();
  });
}
