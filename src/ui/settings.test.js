import assert from "node:assert/strict";
import test from "node:test";
import { changeReasoning, reasonLabel } from "./settings.js";

test("visual reasoning maps role choices to native protocol fields and valid Anthropic budget", () => {
  const cli = changeReasoning("codex_cli", { temperature: .2 }, "medium");
  assert.deepEqual(cli, { temperature: .2, effort: "medium" });
  assert.equal(reasonLabel(cli), "medium");
  assert.deepEqual(changeReasoning("openai_responses", { effort: "high" }, "low"), { reasoning_effort: "low" });
  const anthropic = changeReasoning("anthropic", { max_tokens: 4096 }, "budget", 8192);
  assert.deepEqual(anthropic, { max_tokens: 9216, thinking: { type: "enabled", budget_tokens: 8192 } });
  assert.equal(reasonLabel(anthropic), 8192);
  assert.deepEqual(changeReasoning("anthropic", anthropic, "none"), { max_tokens: 9216, thinking: { type: "disabled" } });
  assert.deepEqual(changeReasoning("gemini", {}, "none"), { thinkingConfig: { thinkingBudget: 0 } });
  assert.deepEqual(changeReasoning("gemini", {}, "high"), { thinkingConfig: { thinkingLevel: "high" } });
});
