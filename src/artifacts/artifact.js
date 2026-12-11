import { compactTranscript, createArtifact, summarizeDiff, updateStep, validatePlannerResult } from "./index.js";

const STEP_STATUSES = new Set(["pending", "in_progress", "completed", "blocked"]);

export { compactTranscript, createArtifact, summarizeDiff, updateStep, validatePlannerResult };

export function validateArtifact(artifact) {
  if (!artifact || typeof artifact !== "object" || !Array.isArray(artifact.steps) || artifact.steps.length === 0) return false;
  if (!Array.isArray(artifact.verification_commands ?? artifact.verification) || !(artifact.verification_commands ?? artifact.verification).length) return false;
  if (!Array.isArray(artifact.replan_triggers) || !artifact.replan_triggers.length) return false;
  if (!artifact.steps.every((step) => step && typeof step.id === "string" && typeof step.title === "string" && typeof step.details === "string" && STEP_STATUSES.has(step.status) && Array.isArray(step.verification))) return false;
  try {
    JSON.stringify(artifact);
    return true;
  } catch {
    return false;
  }
}

export function compactContext({ request, artifact, transcript = [], checks = [], changedFiles = [], diff = "", incident } = {}) {
  if (typeof request !== "string") throw new TypeError("compactContext request must be a string");
  if (!Array.isArray(transcript) || !Array.isArray(checks) || !Array.isArray(changedFiles)) {
    throw new TypeError("compactContext transcript, checks, and changedFiles must be arrays");
  }

  const messages = [{ role: "user", content: request }, ...transcript];
  const artifactWithChecks = {
    ...artifact,
    diff,
    verification_results: [...(Array.isArray(artifact.verification_results) ? artifact.verification_results : []), ...checks]
  };
  const compacted = compactTranscript(messages, artifactWithChecks, incident);
  return {
    request,
    progress: compacted,
    checks,
    changedFiles,
    diffDigest: summarizeDiff(diff)
  };
}
