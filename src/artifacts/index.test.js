import test from "node:test";
import assert from "node:assert/strict";
import {
  compactTranscript,
  createArtifact,
  summarizeDiff,
  updateStep,
  validatePlannerResult
} from "./index.js";

const validPlan = {
  type: "plan",
  summary: "Add a focused feature",
  steps: [
    {
      id: "step-1",
      title: "Implement the feature",
      details: "Update the implementation and cover its behavior.",
      status: "pending",
      verification: ["npm test"]
    }
  ],
  replan_triggers: ["The planned verification fails twice", "An unresolved design decision appears"]
};

test("Planner results validate all supported types and reject incomplete plans", () => {
  const plan = validatePlannerResult(JSON.stringify(validPlan), { mode: "planning" });
  assert.equal(plan.type, "plan");
  assert.deepEqual(plan.verification, ["npm test"]);
  assert.equal(validatePlannerResult('{"type":"answer","answer":"A concise answer."}', { mode: "planning" }).answer, "A concise answer.");
  assert.equal(validatePlannerResult('```json\n{"type":"complete","summary":"Reviewed successfully."}\n```', { mode: "review" }).type, "complete");
  assert.throws(() => validatePlannerResult('{"type":"plan","steps":[],"verification":["npm test"],"replan_triggers":["failure"]}'), /at least one step/);
  assert.throws(() => validatePlannerResult('{"type":"plan","steps":[{"title":"Implement","details":"Change code"}],"replan_triggers":["failure"]}'), /verification command/);
  assert.throws(() => validatePlannerResult('{"type":"plan","steps":[{"title":"Implement","details":"Change code","verification":["npm test"]}]}'), /replan_triggers/);
  assert.throws(() => validatePlannerResult('{"type":"answer","answer":"x"}', { mode: "review" }), /does not allow/);
  assert.throws(() => validatePlannerResult("not JSON"), /Invalid Planner result JSON/);
});

test("Artifact creation and step updates stay JSON-only and do not mutate the source", () => {
  const artifact = createArtifact(validPlan);
  const updated = updateStep(artifact, "step-1", "completed", "npm test passed");
  assert.equal(artifact.steps[0].status, "pending");
  assert.equal(updated.steps[0].status, "completed");
  assert.equal(updated.steps[0].note, "npm test passed");
  assert.doesNotThrow(() => JSON.stringify(updated));
  assert.throws(() => updateStep(updated, "missing", "blocked"), /Unknown implementation step/);
  assert.throws(() => updateStep(updated, "step-1", "failed"), /status must be one of/);
});

test("transcript compaction retains goal, progress, checks, latest error and diff, and is idempotent", () => {
  const artifact = {
    ...updateStep(createArtifact(validPlan), "step-1", "in_progress", "Editing implementation"),
    verification_results: [{ command: "npm test", status: "failed", attempt: 2 }]
  };
  const diff = [
    "diff --git a/src/feature.js b/src/feature.js",
    "index 123..456 100644",
    "--- a/src/feature.js",
    "+++ b/src/feature.js",
    "@@ -1 +1,2 @@",
    "-old behavior",
    "+new behavior",
    "+additional guard",
    ""
  ].join("\n");
  const messages = [
    { role: "user", content: "Implement the original request." },
    { role: "tool", content: "repeated diagnostic output ".repeat(100) },
    { role: "tool", kind: "verification_result", content: "npm test failed with exit code 1" },
    { role: "tool", isError: true, content: "Latest actionable error: missing export" },
    { role: "tool", content: JSON.stringify({ diff }) },
    { role: "user", content: "Also preserve this new requirement." }
  ];

  const compacted = compactTranscript(messages, artifact, { reason: "verification_failed_twice", attempts: 2 });
  const progress = JSON.parse(compacted.at(-1).content);
  assert.equal(compacted[0].content, "Implement the original request.");
  assert.equal(compacted[1].content, "Also preserve this new requirement.");
  assert.equal(progress.steps[0].status, "in_progress");
  assert.match(progress.verification_results.at(-1).content, /npm test failed/);
  assert.ok(progress.verification_results.some((result) => result.command === "npm test" && result.attempt === 2));
  assert.match(progress.latest_key_error.content, /missing export/);
  assert.equal(progress.incident.reason, "verification_failed_twice");
  assert.match(progress.diff_summary, /src\/feature.js/);
  assert.match(progress.diff_summary, /\+2\/-1/);
  assert.ok(!JSON.stringify(compacted).includes("repeated diagnostic output"));

  const compactedAgain = compactTranscript(compacted, artifact);
  const repeatedProgress = JSON.parse(compactedAgain.at(-1).content);
  assert.deepEqual(repeatedProgress.verification_results, progress.verification_results);
  assert.deepEqual(repeatedProgress.latest_key_error, progress.latest_key_error);
  assert.equal(repeatedProgress.diff_summary, progress.diff_summary);
});

test("diff summary reports exact file status and change counts", () => {
  const diff = "diff --git a/new.js b/new.js\nnew file mode 100644\n--- /dev/null\n+++ b/new.js\n@@ -0,0 +1 @@\n+export const value = 1;\n";
  const summary = summarizeDiff(diff);
  assert.ok(summary.includes("Files changed: 1"));
  assert.ok(summary.includes("A new.js (+1/-0, 1 hunks)"));
  assert.throws(() => summarizeDiff(null), /diff text must be a string/);
});
