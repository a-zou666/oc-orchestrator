import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { renderStatus, reasoningLabel } from "../bin/status.js";
import { createNodeHost } from "../bin/host.js";

const run = promisify(execFile);

test("CLI status renders independent configured models, context and cumulative cached token usage", () => {
  const state = {
    phase: "executing", providers: {
      planner: { protocol: "codex_cli", model: "planner-model", reasoning: { effort: "medium" } },
      executor: { protocol: "openai", model: "executor-model", reasoning: { reasoning_effort: "low" } },
    },
    contextMetrics: {
      shared: { characters: 4000, estimatedTokens: 1000, actualTokens: null, limitCharacters: 40000, ratio: .1 },
      planner: { characters: 8000, estimatedTokens: 2000, actualTokens: 1900, ratio: .2 },
      executor: { characters: 12000, windowCharacters: 9000, estimatedTokens: 3000, ratio: .3, pruneCount: 2 },
    }, usage: { executor: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 30 } },
  };
  const rendered = renderStatus(state);
  for (const text of ["planner-model [medium]", "executor-model [low]", "executing", "Shared Context: 4000/40000", "估算 1000", "最近请求实际输入 1900", "剪枝窗口: 9000/40000", "已剪枝 2 次", "总计 120", "缓存 30 (30.00%)"]) assert.ok(rendered.includes(text), text);
  assert.equal(reasoningLabel({ reasoning: { thinking: { budget_tokens: 2048 } } }), "budget 2048");
});

test("Node host uses the same flat persistent settings and preserves argv without a shell", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-cli-test-"));
  try {
    const path = join(dir, "settings.json");
    await writeFile(path, JSON.stringify({ planner_model: "initial", planner_api_key: "private-fixture" }));
    let capture;
    const host = createNodeHost({ path, run: async (...args) => { capture = args; return { stdout: "ok", stderr: "" }; } });
    assert.equal(await host.storage.get("config.planner_model"), "initial");
    await host.storage.set("config.planner_model", "updated");
    const secondHost = createNodeHost({ path });
    assert.equal(await secondHost.storage.get("config.planner_model"), "updated");
    assert.equal(JSON.parse(await readFile(path, "utf8")).planner_api_key, "private-fixture");
    const args = ["--json", "quotes \" and $(literal)"];
    await host.bridge.invoke("plugin_exec_run", { bin: "codex.exe", args, cwd: dir });
    assert.deepEqual(capture[1], args);
    assert.equal(capture[2].shell, false);
    assert.deepEqual(await readdir(dir), ["settings.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI --status reads shared settings and exits without launching providers or exposing credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-cli-status-"));
  try {
    const path = join(dir, "settings.json");
    await writeFile(path, JSON.stringify({ planner_model: "gpt-6.1-sol", executor_model: "executor-demo", planner_protocol: "codex_cli", executor_protocol: "codex_cli", planner_reasoning: { effort: "medium" }, executor_reasoning: { effort: "low" }, planner_api_key: "SECRET-STATUS-FIXTURE", planner_codex_bin: "nonexistent-should-never-launch", executor_codex_bin: "nonexistent-should-never-launch" }));
    const result = await run(process.execPath, [resolve("bin/oc.js"), "--status"], { env: { ...process.env, OC_SETTINGS_PATH: path }, timeout: 10000 });
    assert.match(result.stdout, /Planner: gpt-6\.1-sol/);
    assert.match(result.stdout, /Shared Context/);
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET-STATUS-FIXTURE/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI missing shared settings surfaces an explicit setup error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-cli-missing-"));
  try {
    await assert.rejects(run(process.execPath, [resolve("bin/oc.js"), "--status"], { env: { ...process.env, OC_SETTINGS_PATH: join(dir, "missing.json") } }), (error) => error.code === 1 && /未找到共享设置/.test(error.stderr));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("CLI prompt traverses real HTTP bridge and renders live context and reported tokens", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-cli-http-"));
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ type: "answer", answer: "CLI loopback answer: 42." }) }, finish_reason: "stop" }], usage: { prompt_tokens: 128, completion_tokens: 12, total_tokens: 140, prompt_tokens_details: { cached_tokens: 64 } } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const path = join(dir, "settings.json");
    await writeFile(path, JSON.stringify({ planner_model: "planner-loopback", executor_model: "must-not-launch", planner_protocol: "openai", planner_base_url: `http://127.0.0.1:${server.address().port}`, planner_api_key: "fixture-secret", planner_reasoning: { reasoning_effort: "medium" } }));
    const result = await run(process.execPath, [resolve("bin/oc.js"), "--prompt", "What is 6 times 7?"], { env: { ...process.env, OC_SETTINGS_PATH: path }, timeout: 10000 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, "planner-loopback");
    assert.match(result.stdout, /阶段: planning/);
    assert.match(result.stdout, /阶段: complete/);
    assert.match(result.stdout, /总计 140 Token · 缓存 64 \(50\.00%\)/);
    assert.match(result.stdout, /CLI loopback answer: 42/);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  }
});
