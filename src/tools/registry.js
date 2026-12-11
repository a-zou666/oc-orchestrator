const objectSchema = (properties, required = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const path = { type: "string", minLength: 1, description: "Path relative to the workspace, or an absolute path inside it." };

const registry = [
  {
    name: "read_file",
    description: "Read a UTF-8 workspace file. Large files return a truncated prefix.",
    input_schema: objectSchema({ path }, ["path"]),
  },
  {
    name: "grep",
    description: "Search UTF-8 workspace files using a regular expression; skips links, binary and oversized files and reports limits.",
    input_schema: objectSchema({
      pattern: { type: "string", minLength: 1, maxLength: 10000 },
      path,
      max_results: { type: "integer", minimum: 1, maximum: 500 },
    }, ["pattern"]),
  },
  {
    name: "list_dir",
    description: "List a workspace directory without following symbolic links or junctions.",
    input_schema: objectSchema({ path }),
  },
  {
    name: "write_file",
    description: "Write UTF-8 text inside the workspace after explicit approval; creates missing parent directories.",
    input_schema: objectSchema({ path, content: { type: "string", maxLength: 1048576 } }, ["path", "content"]),
  },
  {
    name: "run_command",
    description: "Run an explicitly approved PowerShell command in a validated workspace directory. Arbitrary approved shell code has host-user privileges; cwd is not an OS sandbox. Nonzero exit codes are returned for verification tracking.",
    input_schema: objectSchema({
      command: { type: "string", minLength: 1, maxLength: 65536 },
      cwd: path,
      timeout_ms: { type: "integer", minimum: 1000, maximum: 600000 },
    }, ["command"]),
  },
  {
    name: "report_plan_progress",
    description: "Report the status of an Implementation Plan step without filesystem access.",
    input_schema: objectSchema({
      step_id: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["in_progress", "completed", "blocked"] },
      note: { type: "string", maxLength: 8000 },
    }, ["step_id", "status"]),
  },
  {
    name: "git_diff",
    description: "Read tracked staged and unstaged git changes scoped to the workspace, without external diff/textconv helpers.",
    input_schema: objectSchema({}),
  },
];

const readOnly = new Set(["read_file", "grep", "list_dir"]);
export function allowedNames(phase) {
  if (phase === "planning") return [...readOnly];
  if (phase === "executing") return registry.map((tool) => tool.name);
  throw new Error("Unknown toolbox phase: " + String(phase));
}

export function definitions(phase) {
  const allowed = allowedNames(phase);
  return JSON.parse(JSON.stringify(registry.filter((tool) => allowed.includes(tool.name))));
}

export function validateInput(name, input) {
  const tool = registry.find((entry) => entry.name === name);
  if (!tool) throw new Error("Unknown tool: " + String(name));
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(name + " input must be an object.");
  }
  const schema = tool.input_schema;
  for (const field of schema.required) {
    if (!Object.hasOwn(input, field)) throw new TypeError(name + " requires " + field + ".");
  }
  for (const [field, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, field)) throw new TypeError(name + " has unknown argument: " + field);
    const spec = schema.properties[field];
    if (spec.type === "string") {
      if (typeof value !== "string") throw new TypeError(field + " must be a string.");
      if (spec.minLength && value.trim().length < spec.minLength) throw new TypeError(field + " must not be empty.");
      if (spec.maxLength && value.length > spec.maxLength) throw new TypeError(field + " exceeds its size limit.");
      if (spec.enum && !spec.enum.includes(value)) throw new TypeError("Invalid " + field + ": " + value);
    } else if (!Number.isInteger(value) || value < spec.minimum || value > spec.maximum) {
      throw new TypeError(field + " must be an integer between " + spec.minimum + " and " + spec.maximum + ".");
    }
  }
  return { ...input };
}
