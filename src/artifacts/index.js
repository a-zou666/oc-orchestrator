const STEP_STATUSES = new Set(["pending", "in_progress", "completed", "blocked"]);
const RESULT_TYPES = new Set(["answer", "plan", "complete"]);

function requireText(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function stringList(value, label) {
  if (typeof value === "string") value = [value];
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty array of strings`);
  }
  return value.map((entry, index) => requireText(entry, `${label}[${index}]`));
}

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new TypeError("Planner result must be a non-empty JSON string");
  }

  const trimmed = text.trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const source = fence ? fence[1] : trimmed;
  try {
    const value = JSON.parse(source);
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      throw new TypeError("Planner result JSON must be an object");
    }
    return value;
  } catch (error) {
    if (error instanceof TypeError && error.message === "Planner result JSON must be an object") throw error;
    throw new SyntaxError(`Invalid Planner result JSON: ${error.message}`, { cause: error });
  }
}

function plannerResultType(value) {
  const type = value.type ?? value.kind ?? value.mode;
  if (!RESULT_TYPES.has(type)) {
    throw new TypeError('Planner result type must be "answer", "plan", or "complete"');
  }
  return type;
}

function expectedTypes(mode) {
  if (mode === undefined) return RESULT_TYPES;
  if (["planning", "planner", "initial"].includes(mode)) return new Set(["answer", "plan"]);
  if (["review", "final_review"].includes(mode)) return new Set(["complete", "plan"]);
  if (RESULT_TYPES.has(mode)) return new Set([mode]);
  throw new TypeError(`Unsupported Planner validation mode: ${String(mode)}`);
}

function normalizePlan(value) {
  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    throw new TypeError("Implementation plan must contain at least one step");
  }

  const ids = new Set();
  const steps = value.steps.map((step, index) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new TypeError(`steps[${index}] must be an object`);
    }
    const id = step.id === undefined ? `step-${index + 1}` : requireText(step.id, `steps[${index}].id`);
    if (ids.has(id)) throw new TypeError(`Duplicate implementation step id: ${id}`);
    ids.add(id);

    const status = step.status ?? "pending";
    if (!STEP_STATUSES.has(status)) {
      throw new TypeError(`steps[${index}].status must be one of: ${[...STEP_STATUSES].join(", ")}`);
    }

    const verification = step.verification === undefined || step.verification === null || step.verification === ""
      ? []
      : stringList(step.verification, `steps[${index}].verification`);

    const title = step.title ?? step.description;
    return {
      id,
      title: requireText(title, `steps[${index}].title`),
      details: requireText(step.details ?? step.description, `steps[${index}].details`),
      status,
      verification
    };
  });

  const stepCommands = steps.flatMap((step) => step.verification);
  const planVerification = value.verification ?? value.verification_commands;
  const verification = planVerification === undefined
    ? stepCommands
    : stringList(planVerification, "verification");
  const allCommands = [...new Set([...verification, ...stepCommands])];
  if (allCommands.length === 0) {
    throw new TypeError("Implementation plan must contain at least one verification command");
  }

  const replanTriggers = stringList(value.replan_triggers, "replan_triggers");
  return {
    type: "plan",
    ...(typeof (value.summary ?? value.title) === "string" && (value.summary ?? value.title).trim() ? { summary: (value.summary ?? value.title).trim() } : {}),
    steps,
    verification: allCommands,
    replan_triggers: replanTriggers
  };
}

/** Parse and validate a structured Planner response. `mode` may constrain the result type. */
export function validatePlannerResult(text, { mode } = {}) {
  const value = parseJson(text);
  const type = plannerResultType(value);
  if (!expectedTypes(mode).has(type)) {
    throw new TypeError(`Planner returned "${type}" where mode "${mode}" does not allow it`);
  }

  if (type === "plan") return normalizePlan(value);
  if (type === "answer") {
    return { type, answer: requireText(value.answer, "answer") };
  }
  return { type, summary: requireText(value.summary ?? value.answer, "summary") };
}

/** Create a JSON-only progress Artifact from a validated plan or plan-shaped object. */
export function createArtifact(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw new TypeError("createArtifact requires a plan object");
  }
  const normalized = normalizePlan(plan);
  return {
    type: "implementation_plan",
    kind: "implementation_plan",
    ...(normalized.summary ? { summary: normalized.summary } : {}),
    status: "planned",
    steps: normalized.steps.map((step) => ({ ...step, verification: [...step.verification] })),
    verification: [...normalized.verification],
    verification_commands: [...normalized.verification],
    replan_triggers: [...normalized.replan_triggers],
    verification_results: [],
    diff_summary: ""
  };
}

/** Return a new Artifact with one step updated; the input Artifact is not mutated. */
export function updateStep(artifact, stepId, status, note) {
  if (!artifact || typeof artifact !== "object" || !Array.isArray(artifact.steps)) {
    throw new TypeError("updateStep requires an Artifact with a steps array");
  }
  requireText(stepId, "stepId");
  if (!STEP_STATUSES.has(status)) {
    throw new TypeError(`status must be one of: ${[...STEP_STATUSES].join(", ")}`);
  }
  if (note !== undefined && typeof note !== "string") {
    throw new TypeError("note must be a string when provided");
  }

  const index = artifact.steps.findIndex((step) => step.id === stepId);
  if (index < 0) throw new RangeError(`Unknown implementation step: ${stepId}`);

  const steps = artifact.steps.map((step, stepIndex) => {
    if (stepIndex !== index) return { ...step, verification: [...(step.verification ?? [])] };
    const updated = { ...step, status, verification: [...(step.verification ?? [])] };
    if (note !== undefined) updated.note = note;
    return updated;
  });
  return { ...artifact, steps };
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      return JSON.stringify(part);
    }).join("\n");
  }
  return JSON.stringify(content);
}

function boundedExactText(text, limit = 1800) {
  if (text.length <= limit) return text;
  const headLength = Math.floor(limit * 0.65);
  const tailLength = limit - headLength;
  const omitted = text.length - headLength - tailLength;
  return `${text.slice(0, headLength)}\n[${omitted} characters omitted]\n${text.slice(-tailLength)}`;
}

function isVerificationResult(message, text) {
  if (message.verification === true || message.kind === "verification_result") return true;
  if (message.role !== "tool") return false;
  if (Number.isInteger(message.exitCode) && message.command) return true;
  if (message.role === "tool" && /"exitCode"\s*:\s*-?\d+/.test(text) && /"(?:command|cmd)"\s*:/.test(text)) return true;
  return /\b(?:verification|verify|tests?|build|compile|typecheck|lint)\b.{0,80}\b(?:pass(?:ed)?|fail(?:ed|ure)?|exit(?:\s+code)?|success|error)\b|\b(?:pass(?:ed)?|fail(?:ed|ure)?|exit(?:\s+code)?|success|error)\b.{0,80}\b(?:verification|verify|tests?|build|compile|typecheck|lint)\b/i.test(text);
}

function isKeyError(message, text) {
  if (message.isError === true || message.error === true) return true;
  if (message.role !== "tool") return false;
  if (message.role === "tool" && message.name === "run_command" && /"exitCode"\s*:\s*-?[1-9]\d*/.test(text)) return true;
  return /\b(?:error|exception|failed|failure|traceback|fatal)\b/i.test(text);
}

function isCompactMessage(message) {
  if (message?.role !== "assistant") return false;
  try {
    return JSON.parse(contentText(message.content))?.kind === "oc_compact_context";
  } catch {
    return false;
  }
}

function latestRelevant(messages, predicate, limit = 6) {
  const matches = [];
  for (const message of messages) {
    if (isCompactMessage(message)) continue;
    const text = contentText(message?.content);
    if (text && predicate(message ?? {}, text)) {
      matches.push({ role: message.role ?? "tool", content: boundedExactText(text) });
    }
  }
  return matches.slice(-limit);
}

function previousCompactSummaries(messages) {
  const summaries = [];
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    try {
      const value = JSON.parse(contentText(message.content));
      if (value?.kind === "oc_compact_context") summaries.push(value);
    } catch {
      continue;
    }
  }
  return summaries;
}

function uniqueJsonValues(values) {
  const seen = new Set();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function diffFromMessage(message) {
  const text = contentText(message?.content);
  if (/(?:^|\n)diff --git /m.test(text)) return text;
  try {
    const value = JSON.parse(text);
    return typeof value?.diff === "string" ? value.diff : undefined;
  } catch {
    return undefined;
  }
}

function jsonValue(value, label) {
  try {
    if (value === undefined) throw new TypeError("undefined is not JSON data");
    const seen = new Set();
    const inspect = (entry) => {
      if (entry === null || typeof entry === "string" || typeof entry === "boolean") return;
      if (typeof entry === "number") {
        if (!Number.isFinite(entry)) throw new TypeError("numbers must be finite");
        return;
      }
      if (typeof entry !== "object") throw new TypeError(`unsupported ${typeof entry} value`);
      if (seen.has(entry)) throw new TypeError("circular references are not supported");
      const prototype = Object.getPrototypeOf(entry);
      if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("only plain objects and arrays are supported");
      }
      seen.add(entry);
      for (const child of Array.isArray(entry) ? entry : Object.values(entry)) inspect(child);
      seen.delete(entry);
    };
    inspect(value);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError("value is not JSON-serializable");
    return JSON.parse(serialized);
  } catch (error) {
    throw new TypeError(`${label} must be JSON-serializable: ${error.message}`, { cause: error });
  }
}

function compactJson(value, label, limit = 1800) {
  const cloned = jsonValue(value, label);
  const visit = (entry) => {
    if (typeof entry === "string") return boundedExactText(entry, limit);
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === "object") {
      return Object.fromEntries(Object.entries(entry).map(([key, child]) => [key, visit(child)]));
    }
    return entry;
  };
  return visit(cloned);
}

/** Fold a noisy stage transcript into the original request and a factual progress handoff. */
export function compactTranscript(messages, artifact, incident) {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  if (!artifact || typeof artifact !== "object" || !Array.isArray(artifact.steps)) {
    throw new TypeError("artifact must contain a steps array");
  }

  const userMessages = messages.filter((message) => message?.role === "user");
  const compacted = [];
  for (const message of userMessages) compacted.push({ role: "user", content: contentText(message.content) });

  const previous = previousCompactSummaries(messages);
  const artifactVerification = Array.isArray(artifact.verification_results)
    ? artifact.verification_results.map((result) => jsonValue(result, "artifact verification result"))
    : [];
  const retainedVerification = previous.flatMap((summary) => Array.isArray(summary.verification_results) ? summary.verification_results : []);
  const transcriptVerification = latestRelevant(messages, isVerificationResult);
  const verificationResults = uniqueJsonValues([...artifactVerification, ...retainedVerification, ...transcriptVerification]).slice(-6);
  const retainedErrors = previous.map((summary) => summary.latest_key_error).filter(Boolean);
  const errors = [...retainedErrors, ...latestRelevant(messages, isKeyError, 1)];
  const diffText = artifact.diff ?? artifact.git_diff ?? artifact.diff_text;
  const diffMessages = messages.map(diffFromMessage).filter((diff) => diff !== undefined);
  const latestDiff = diffMessages.at(-1);
  const previousDiff = [...previous].reverse().find((summary) => typeof summary.diff_summary === "string")?.diff_summary;
  const diffSummary = typeof artifact.diff_summary === "string" && artifact.diff_summary
    ? artifact.diff_summary
    : typeof diffText === "string"
      ? summarizeDiff(diffText)
      : latestDiff !== undefined
        ? summarizeDiff(latestDiff)
        : previousDiff ?? "Diff unavailable.";

  const progress = {
    kind: "oc_compact_context",
    ...(typeof artifact.summary === "string" ? { plan_summary: artifact.summary } : {}),
    steps: artifact.steps.map((step) => ({
      id: step.id,
      title: step.title,
      status: step.status,
      ...(typeof step.note === "string" ? { note: step.note } : {}),
      verification: Array.isArray(step.verification) ? [...step.verification] : []
    })),
    verification_results: verificationResults,
    latest_key_error: errors[errors.length - 1] ?? null,
    ...(incident !== undefined ? { incident: compactJson(incident, "incident") } : {}),
    diff_summary: diffSummary
  };
  compacted.push({ role: "assistant", content: JSON.stringify(progress) });
  return compacted;
}

function diffPath(header) {
  const quoted = header.match(/^diff --git "(?:\\.|[^"\\])*" "((?:\\.|[^"\\])*)"$/);
  if (quoted) return quoted[1].replace(/\\([\\"])/g, "$1");
  const separator = header.lastIndexOf(" b/");
  if (!header.startsWith("diff --git a/") || separator < "diff --git a/".length) return null;
  return header.slice(separator + 3);
}

/** Summarize unified git diff files, change counts, hunk locations, and short exact excerpts. */
export function summarizeDiff(text) {
  if (typeof text !== "string") throw new TypeError("diff text must be a string");
  if (text.length === 0) return "Diff is empty.";

  const lines = text.split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("diff --git ")) starts.push(i);
  }
  if (starts.length === 0) return `Unrecognized diff format; raw output retained:\n${boundedExactText(text, 2400)}`;

  const chunks = starts.map((start, index) => lines.slice(start, starts[index + 1] ?? lines.length));
  const paths = chunks.map((chunk) => diffPath(chunk[0]));
  if (paths.some((path) => path === null || path === "")) {
    return `Unrecognized diff format; raw output retained:\n${boundedExactText(text, 2400)}`;
  }
  const files = chunks.map((chunk, index) => {
    const header = chunk[0];
    let path = paths[index];
    let status = "M";
    if (chunk.some((line) => line.startsWith("new file mode "))) status = "A";
    else if (chunk.some((line) => line.startsWith("deleted file mode "))) status = "D";
    else if (chunk.some((line) => line.startsWith("rename from "))) {
      status = "R";
      const destination = chunk.find((line) => line.startsWith("rename to "));
      if (destination) path = destination.slice("rename to ".length);
    }

    let additions = 0;
    let deletions = 0;
    const hunks = [];
    const excerptAdds = [];
    const excerptDeletes = [];
    for (const line of chunk) {
      if (line.startsWith("@@")) hunks.push(line);
      else if (line.startsWith("+++") || line.startsWith("---")) continue;
      else if (line.startsWith("+")) {
        additions += 1;
        if (excerptAdds.length < 2) excerptAdds.push(line);
      } else if (line.startsWith("-")) {
        deletions += 1;
        if (excerptDeletes.length < 2) excerptDeletes.push(line);
      }
    }
    return { path, status, additions, deletions, hunks, excerptAdds, excerptDeletes, binary: chunk.some((line) => line.startsWith("Binary files ")) };
  });

  const output = [`Files changed: ${files.length}`];
  for (const file of files.slice(0, 30)) {
    const change = file.binary ? "binary" : `+${file.additions}/-${file.deletions}`;
    output.push(`${file.status} ${file.path} (${change}, ${file.hunks.length} hunks)`);
  }
  if (files.length > 30) output.push(`... ${files.length - 30} additional files omitted`);

  const excerpts = files.slice(0, 12).flatMap((file) => {
    const changed = [...file.excerptDeletes, ...file.excerptAdds].map((line) => boundedExactText(line, 200));
    return changed.length ? [`${file.path}:`, ...changed] : [];
  });
  if (excerpts.length) output.push("Changed-line excerpts:", ...excerpts);
  if (files.length > 12) output.push(`Excerpts omitted for ${files.length - 12} additional files`);
  return output.join("\n");
}
