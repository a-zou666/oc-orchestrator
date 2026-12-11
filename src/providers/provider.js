/**
 * src/providers/provider.js
 *
 * Neutral provider adapter for the OC Orchestrator.
 *
 * Boundary: this module builds standard HTTP requests for supported provider
 * protocols and normalizes their responses. It never
 * invokes a model client (no agy, no ACP, no local model runtime). Every network
 * operation goes through the host bridge injected as `request`.
 *
 * Public contract:
 *   createProvider({ request, sleep?, maxAttempts?, timeoutMs?, retryBaseMs?,
 *                    maxToolRepairs?, now?, setTimeout?, clearTimeout? })
 *   complete(config, system, messages, tools, { signal }?) ->
 *     { text, toolCalls: [{ id, name, input }], usage }
 *   usage: { input_tokens, output_tokens, total_tokens, cached_input_tokens? } (includes repairs)
 *
 * Neutral message roles:
 *   user / assistant: { role, content, toolCalls? }
 *   tool:             { role: 'tool', toolCallId, name?, content, isError? }
 *
 * Canonical tools: { name, description, input_schema }
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_TIMER_MS = 2 ** 31 - 1;
const CODEX_READ_TOOLS = new Set(["read_file", "grep", "list_dir"]);
const CODEX_MUTATING_TOOLS = new Set(["write_file", "edit_file", "run_command", "report_plan_progress", "git_diff"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redact(value, secrets) {
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (text == null) text = String(value);
  const values = (Array.isArray(secrets) ? secrets : [secrets])
    .filter((secret) => typeof secret === "string" && secret.length > 0);
  for (const secret of values) {
    text = text.split(secret).join("[REDACTED]");
    text = text.split(encodeURIComponent(secret)).join("[REDACTED]");
    text = text.split(JSON.stringify(secret).slice(1, -1)).join("[REDACTED]");
  }
  return text.replace(/(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]");
}

function configSecrets(config) {
  const envSecrets = isPlainObject(config?.env)
    ? Object.entries(config.env)
      .filter(([name]) => /(?:api[_-]?key|token|secret|password|credential)/i.test(name))
      .map(([, value]) => value)
    : [];
  return [config?.api_key, ...(isPlainObject(config?.http_headers) ? Object.values(config.http_headers) : []), ...envSecrets]
    .filter((value) => typeof value === "string" && value.length > 0);
}

function truncate(text, max = 1200) {
  const value = String(text);
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function safeError(provider, status, payload, secrets) {
  let detail = payload;
  if (isPlainObject(payload)) {
    detail =
      payload.error?.message ??
      payload.message ??
      payload.detail ??
      payload.error ??
      payload;
  }
  const text = truncate(redact(detail, secrets)) || "No error details provided.";
  const error = new Error(`${provider} API request failed (HTTP ${status}): ${text}`);
  error.name = "ProviderHttpError";
  error.status = status;
  return error;
}

function sanitizedError(error, secrets, usage) {
  const clean = new Error(truncate(redact(error?.message ?? error, secrets), 1600));
  const names = new Set(["ProviderHttpError", "ProviderTransportError", "ProviderTimeoutError", "ProviderToolArgumentsError", "ProviderCodexCliError", "ProviderCliError", "AbortError"]);
  clean.name = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : names.has(error?.name) ? error.name : "ProviderError";
  // Do not attach the original error/cause, request, response or stack. Any
  // of those may hold auth headers supplied by the host bridge.
  if (Number.isInteger(error?.status)) clean.status = error.status;
  if (["ETIMEDOUT", "ABORT_ERR"].includes(error?.code)) clean.code = error.code;
  if (usage) clean.usage = { ...usage };
  return clean;
}

/** Build the protocol endpoint from an API root and append the given path. */
function buildEndpoint(baseUrl, endpointPath, provider) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    throw new Error(`${provider} config.base_url must be a non-empty string.`);
  }
  if (typeof endpointPath !== "string" || !endpointPath.startsWith("/")) {
    throw new Error(`${provider} endpoint path must start with '/'.`);
  }

  if (/[\x00-\x20\x7f\\]/.test(baseUrl)) {
    throw new Error(`${provider} config.base_url must not contain whitespace or backslashes.`);
  }

  let url;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error(`${provider} config.base_url is not a valid absolute HTTP(S) URL.`);
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error(
      `${provider} config.base_url must use HTTPS; HTTP is allowed only for loopback hosts (localhost/127.0.0.1/::1).`,
    );
  }
  if (url.username || url.password) {
    throw new Error(`${provider} config.base_url must not contain embedded credentials.`);
  }
  if (url.search || url.hash || baseUrl.includes("?") || baseUrl.includes("#")) {
    throw new Error(`${provider} config.base_url must not contain a query string or fragment.`);
  }

  const basePath = url.pathname.replace(/\/+$/, "");
  if (basePath.endsWith(endpointPath)) {
    url.pathname = basePath;
    url.search = "";
    url.hash = "";
    return url.toString();
  }
  let suffix = endpointPath;
  // Anthropic roots commonly end in /v1; avoid producing /v1/v1/messages.
  if (/^\/v1\//i.test(suffix) && /\/v1$/i.test(basePath)) {
    suffix = suffix.replace(/^\/v1/i, "");
  }
  if (/^\/v1beta\//i.test(suffix) && /\/v1beta$/i.test(basePath)) {
    suffix = suffix.replace(/^\/v1beta/i, "");
  }
  url.pathname = `${basePath}${suffix}`.replace(/\/{2,}/g, "/");
  url.search = "";
  url.hash = "";
  return url.toString();
}

function normalizeContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part, index) => {
      if (typeof part === "string") return part;
      if (isPlainObject(part)) {
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
      }
      throw new TypeError(`Provider content block at index ${index} is not text.`);
    }).join("");
  }
  if (isPlainObject(content) && typeof content.text === "string") return content.text;
  throw new TypeError("Provider content must be text or an array of text blocks.");
}

function parseToolArguments(raw, name, provider) {
  if (raw == null) throw new Error(`${provider} tool '${name}' is missing arguments/input.`);
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string") {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${provider} returned invalid JSON arguments for tool '${name}'.`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${provider} tool '${name}' arguments must be a JSON object.`);
    }
    return parsed;
  }
  throw new Error(`${provider} tool '${name}' arguments must be an object or JSON string.`);
}

function validateConfig(config) {
  if (!isPlainObject(config)) throw new TypeError("Provider config must be an object.");
  const protocols = ["openai", "openai_responses", "anthropic", "gemini", "codex_cli"];
  if (!protocols.includes(config.protocol)) {
    throw new Error(
      `Unsupported provider protocol '${String(config.protocol)}'; expected ${protocols.map((item) => `'${item}'`).join(", ")}.`,
    );
  }
  for (const field of ["model"]) {
    if (typeof config[field] !== "string" || !config[field].trim()) {
      throw new Error(`Provider config.${field} must be a non-empty string.`);
    }
  }
  if (config.protocol !== "codex_cli") {
    for (const field of ["base_url", "api_key"]) {
      if (typeof config[field] !== "string" || !config[field].trim()) {
        throw new Error(`Provider config.${field} must be a non-empty string.`);
      }
    }
  }
  if (config.protocol === "codex_cli") {
    for (const field of ["codex_bin", "cwd", "workdir"]) {
      if (config[field] !== undefined && (typeof config[field] !== "string" || !config[field].trim())) {
        throw new Error(`Provider config.${field} must be a non-empty string when provided.`);
      }
    }
    const sandbox = config.codex_sandbox ?? config.sandbox;
    if (sandbox !== undefined && !["read-only", "workspace-write"].includes(sandbox)) {
      throw new Error("Provider config.codex_sandbox must be 'read-only' or 'workspace-write'.");
    }
    if (config.env !== undefined && !isPlainObject(config.env)) {
      throw new TypeError("Provider config.env must be a plain object when provided.");
    }
  }
  if (/[\r\n\x00]/.test(config.api_key)) throw new Error("Provider config.api_key must not contain header control characters.");
  validateCustomHeaders(config.http_headers);
  return config.protocol;
}

const PROTECTED_HEADERS = new Set([
  "authorization", "proxy-authorization", "x-api-key", "x-goog-api-key",
  "anthropic-version", "content-type", "host", "content-length",
  "connection", "keep-alive", "proxy-connection", "transfer-encoding",
  "upgrade", "te", "trailer", "cookie", "set-cookie",
]);

function validateCustomHeaders(headers) {
  if (headers === undefined) return;
  if (!isPlainObject(headers)) throw new TypeError("Provider config.http_headers must be a plain object.");
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      throw new Error(`Provider config.http_headers has an invalid header name '${name}'.`);
    }
    if (PROTECTED_HEADERS.has(name.toLowerCase())) {
      throw new Error(`Provider config.http_headers cannot override protected header '${name}'.`);
    }
    if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(`Provider config.http_headers['${name}'] must be a string without control characters.`);
    }
  }
}

function mergeHeaders(protocolHeaders, customHeaders) {
  validateCustomHeaders(customHeaders);
  const headers = { ...protocolHeaders };
  for (const [name, value] of Object.entries(customHeaders ?? {})) headers[name] = value;
  return headers;
}

function validateSystem(system) {
  if (system != null && typeof system !== "string") {
    throw new TypeError("Provider system prompt must be a string when provided.");
  }
}

function validateMessages(messages) {
  if (!Array.isArray(messages)) throw new TypeError("Provider messages must be an array.");
  messages.forEach((message, index) => {
    if (!isPlainObject(message)) {
      throw new TypeError(`Provider message at index ${index} must be an object.`);
    }
    if (message.role === "tool") {
      if (typeof message.toolCallId !== "string" || !message.toolCallId) {
        throw new Error(`Tool result message at index ${index} requires a non-empty toolCallId.`);
      }
      if (message.isError != null && typeof message.isError !== "boolean") {
        throw new Error(`Tool result message at index ${index} has a non-boolean isError.`);
      }
      normalizeContent(message.content);
      return;
    }
    if (message.role !== "user" && message.role !== "assistant") {
      throw new Error(
        `Unsupported provider message role '${String(message.role)}' at index ${index}; ` +
          "expected 'user', 'assistant', or 'tool'.",
      );
    }
    normalizeContent(message.content);
    if (message.toolCalls != null) {
      if (!Array.isArray(message.toolCalls)) {
        throw new Error(`Provider message at index ${index} has a non-array toolCalls.`);
      }
      if (message.role !== "assistant" && message.toolCalls.length) {
        throw new Error("Provider tool calls are only valid on assistant messages.");
      }
      const ids = new Set();
      message.toolCalls.forEach((call, callIndex) => {
        if (!isPlainObject(call)) {
          throw new Error(`Malformed tool call at message ${index}, call ${callIndex}.`);
        }
        if (typeof call.id !== "string" || !call.id) {
          throw new Error(`Tool call at message ${index}, call ${callIndex} requires a non-empty id.`);
        }
        if (ids.has(call.id)) throw new Error(`Duplicate tool call id at message ${index}, call ${callIndex}.`);
        ids.add(call.id);
        if (typeof call.name !== "string" || !call.name) {
          throw new Error(`Tool call at message ${index}, call ${callIndex} requires a non-empty name.`);
        }
        if (!isPlainObject(call.input)) {
          throw new Error(`Tool call '${call.name}' input must be an object.`);
        }
      });
    }
  });
  return messages;
}

function serializeAnthropicMessages(messages, continuationBlocks) {
  const result = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: normalizeContent(message.content),
      };
      if (message.isError === true) block.is_error = true;
      const previous = result.at(-1);
      // Anthropic requires tool results to live in a user content block.
      if (previous?.role === "user" && Array.isArray(previous.content)) previous.content.push(block);
      else result.push({ role: "user", content: [block] });
      continue;
    }

    const preserved = continuationBlocks?.get(message);
    if (preserved) {
      result.push(...JSON.parse(JSON.stringify(preserved)));
      continue;
    }

    if (message.toolCalls?.length && message.role !== "assistant") {
      throw new Error("Anthropic tool calls are only valid on assistant messages.");
    }

    const content = [];
    const text = normalizeContent(message.content);
    if (text) content.push({ type: "text", text });
    for (const call of message.toolCalls ?? []) {
      content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
    }
    result.push({ role: message.role, content: content.length ? content : "" });
  }
  return result;
}

function serializeTools(tools, protocol) {
  if (protocol === "openai") {
    return tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.input_schema,
      },
    }));
  }
  if (protocol === "openai_responses") {
    return tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.input_schema,
    }));
  }
  if (protocol === "gemini") {
    return [{
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.input_schema,
      })),
    }];
  }
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.input_schema,
  }));
}

function validateTools(tools) {
  if (!Array.isArray(tools)) throw new TypeError("Provider tools must be an array.");
  const names = new Set();
  tools.forEach((tool, index) => {
    if (!isPlainObject(tool)) throw new TypeError(`Canonical tool at index ${index} must be an object.`);
    if (typeof tool.name !== "string" || !tool.name) {
      throw new Error(`Canonical tool at index ${index} requires a non-empty name.`);
    }
    if (names.has(tool.name)) throw new Error(`Canonical tool name '${tool.name}' is duplicated.`);
    names.add(tool.name);
    if (tool.description != null && typeof tool.description !== "string") {
      throw new Error(`Canonical tool '${tool.name}' description must be a string.`);
    }
    if (!isPlainObject(tool.input_schema)) {
      throw new Error(`Canonical tool '${tool.name}' requires an object input_schema.`);
    }
  });
}

function validateReasoning(reasoning) {
  if (reasoning == null) return {};
  if (!isPlainObject(reasoning)) {
    throw new TypeError("Provider config.reasoning must be an object when provided.");
  }
  const result = { ...reasoning };
  if (result.max_tokens === undefined && result.maxTokens !== undefined) {
    result.max_tokens = result.maxTokens;
  }
  delete result.maxTokens;
  if (
    result.max_tokens !== undefined &&
    (!Number.isInteger(result.max_tokens) || result.max_tokens < 1)
  ) {
    throw new RangeError("Provider config.reasoning.max_tokens must be a positive integer.");
  }
  if (
    result.temperature !== undefined &&
    (typeof result.temperature !== "number" ||
      !Number.isFinite(result.temperature) ||
      result.temperature < 0 ||
      result.temperature > 2)
  ) {
    throw new RangeError(
      "Provider config.reasoning.temperature must be a finite number between 0 and 2.",
    );
  }
  return result;
}

function openAIReasoningOptions(reasoning) {
  const reserved = new Set(["model", "messages", "tools", "tool_choice", "stream"]);
  const allowed = new Set([
    "temperature", "top_p", "max_tokens", "max_completion_tokens", "n", "stop",
    "presence_penalty", "frequency_penalty", "logit_bias", "user", "seed",
    "service_tier", "reasoning_effort", "response_format", "parallel_tool_calls",
    "logprobs", "top_logprobs", "verbosity",
  ]);
  const options = {};
  for (const [key, value] of Object.entries(reasoning)) {
    if (reserved.has(key)) {
      throw new Error(`OpenAI reasoning option '${key}' cannot replace a protected request field.`);
    }
    const target = key === "effort" ? "reasoning_effort" : key;
    if (!allowed.has(target)) throw new Error(`Unsupported OpenAI reasoning option '${key}'.`);
    options[target] = value;
  }
  if (options.top_p !== undefined &&
      (typeof options.top_p !== "number" || !Number.isFinite(options.top_p) || options.top_p < 0 || options.top_p > 1)) {
    throw new RangeError("OpenAI reasoning.top_p must be a finite number between 0 and 1.");
  }
  if (options.max_completion_tokens !== undefined &&
      (!Number.isInteger(options.max_completion_tokens) || options.max_completion_tokens < 1)) {
    throw new RangeError("OpenAI reasoning.max_completion_tokens must be a positive integer.");
  }
  if (options.n !== undefined && options.n !== 1) throw new Error("OpenAI reasoning.n must be 1 for a single-conversation completion.");
  return options;
}

function anthropicReasoningOptions(reasoning) {
  const reserved = new Set(["model", "messages", "system", "tools", "tool_choice", "stream"]);
  const allowed = new Set(["max_tokens", "temperature", "top_p", "top_k", "stop_sequences", "thinking", "budget_tokens"]);
  const options = {};
  for (const [key, value] of Object.entries(reasoning)) {
    if (reserved.has(key)) {
      throw new Error(`Anthropic reasoning option '${key}' cannot replace a protected request field.`);
    }
    if (!allowed.has(key)) throw new Error(`Unsupported Anthropic reasoning option '${key}'.`);
    if (key !== "budget_tokens") options[key] = value;
  }
  if (options.max_tokens !== undefined && (!Number.isInteger(options.max_tokens) || options.max_tokens < 1)) {
    throw new RangeError("Anthropic reasoning.max_tokens must be a positive integer.");
  }
  if (options.temperature !== undefined &&
      (typeof options.temperature !== "number" || !Number.isFinite(options.temperature) || options.temperature < 0 || options.temperature > 1)) {
    throw new RangeError("Anthropic reasoning.temperature must be a finite number between 0 and 1.");
  }
  if (options.top_p !== undefined &&
      (typeof options.top_p !== "number" || !Number.isFinite(options.top_p) || options.top_p < 0 || options.top_p > 1)) {
    throw new RangeError("Anthropic reasoning.top_p must be a finite number between 0 and 1.");
  }
  if (options.top_k !== undefined && (!Number.isInteger(options.top_k) || options.top_k < 1)) {
    throw new RangeError("Anthropic reasoning.top_k must be a positive integer.");
  }
  if (options.stop_sequences !== undefined &&
      (!Array.isArray(options.stop_sequences) || options.stop_sequences.some((item) => typeof item !== "string"))) {
    throw new TypeError("Anthropic reasoning.stop_sequences must be an array of strings.");
  }

  const thinking = reasoning.thinking ?? (reasoning.budget_tokens === undefined
    ? undefined
    : { type: "enabled", budget_tokens: reasoning.budget_tokens });
  if (thinking !== undefined) {
    const maxTokens = options.max_tokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
    if (!isPlainObject(thinking)) throw new Error("Anthropic thinking must be an object.");
    if (thinking.type === "disabled") {
      options.thinking = { type: "disabled" };
    } else if (thinking.type === "adaptive") {
      options.thinking = { type: "adaptive" };
    } else {
      if (thinking.type !== "enabled" || !Number.isInteger(thinking.budget_tokens) ||
          thinking.budget_tokens < 1024 || thinking.budget_tokens >= maxTokens) {
        throw new Error("Anthropic enabled thinking requires budget_tokens >= 1024 and below max_tokens.");
      }
      options.thinking = { type: "enabled", budget_tokens: thinking.budget_tokens };
    }
  }
  return options;
}

function responsesReasoningOptions(reasoning) {
  const options = {};
  const reserved = new Set(["model", "input", "instructions", "tools", "tool_choice", "stream"]);
  for (const [key, value] of Object.entries(reasoning)) {
    if (reserved.has(key)) throw new Error(`OpenAI Responses reasoning option '${key}' cannot replace a protected request field.`);
    if (["max_tokens", "max_completion_tokens", "max_output_tokens"].includes(key)) {
      if (!Number.isInteger(value) || value < 1) throw new RangeError(`OpenAI Responses reasoning.${key} must be a positive integer.`);
      options.max_output_tokens = value;
    } else if (["effort", "reasoning_effort"].includes(key)) {
      options.reasoning ??= {};
      options.reasoning.effort = value;
    } else if (key === "reasoning") {
      if (!isPlainObject(value) || Object.keys(value).some((field) => !["effort", "summary"].includes(field))) {
        throw new Error("OpenAI Responses reasoning.reasoning must contain only effort and summary.");
      }
      options.reasoning = { ...value };
    } else if (key === "verbosity") {
      options.text = { ...(options.text ?? {}), verbosity: value };
    } else if (key === "response_format") {
      if (!isPlainObject(value)) throw new TypeError("OpenAI Responses reasoning.response_format must be an object.");
      options.text = { ...(options.text ?? {}), format: value };
    } else if (["temperature", "top_p", "seed", "service_tier"].includes(key)) {
      options[key] = value;
    } else if (key === "text") {
      if (!isPlainObject(value) || Object.keys(value).some((field) => !["format", "verbosity"].includes(field))) {
        throw new Error("OpenAI Responses reasoning.text supports only format and verbosity.");
      }
      options.text = { ...(options.text ?? {}), ...value };
    } else {
      throw new Error(`Unsupported OpenAI Responses reasoning option '${key}'.`);
    }
  }
  if (options.temperature !== undefined && (typeof options.temperature !== "number" || !Number.isFinite(options.temperature) || options.temperature < 0 || options.temperature > 2)) {
    throw new RangeError("OpenAI Responses reasoning.temperature must be a finite number between 0 and 2.");
  }
  if (options.top_p !== undefined && (typeof options.top_p !== "number" || !Number.isFinite(options.top_p) || options.top_p < 0 || options.top_p > 1)) {
    throw new RangeError("OpenAI Responses reasoning.top_p must be a finite number between 0 and 1.");
  }
  return options;
}

function geminiReasoningOptions(reasoning) {
  const generationConfig = {};
  const thinkingConfig = {};
  const aliases = {
    max_tokens: "maxOutputTokens", max_output_tokens: "maxOutputTokens",
    top_p: "topP", top_k: "topK", stop_sequences: "stopSequences",
    candidate_count: "candidateCount", response_mime_type: "responseMimeType",
    response_schema: "responseSchema", presence_penalty: "presencePenalty",
    frequency_penalty: "frequencyPenalty", thinking_budget: "thinkingBudget",
    include_thoughts: "includeThoughts",
  };
  const generationFields = new Set([
    "temperature", "topP", "topK", "maxOutputTokens", "stopSequences",
    "candidateCount", "responseMimeType", "responseSchema", "presencePenalty",
    "frequencyPenalty", "seed", "responseLogprobs", "logprobs",
  ]);
  const thinkingFields = new Set(["thinkingBudget", "includeThoughts"]);
  for (const [rawKey, value] of Object.entries(reasoning)) {
    if (["model", "contents", "systemInstruction", "tools", "toolConfig", "stream"].includes(rawKey)) {
      throw new Error(`Gemini reasoning option '${rawKey}' cannot replace a protected request field.`);
    }
    const key = aliases[rawKey] ?? rawKey;
    if (key === "thinkingConfig") {
      if (!isPlainObject(value) || Object.keys(value).some((field) => !thinkingFields.has(field))) {
        throw new Error("Gemini reasoning.thinkingConfig supports only thinkingBudget and includeThoughts.");
      }
      Object.assign(thinkingConfig, value);
    } else if (thinkingFields.has(key)) {
      thinkingConfig[key] = value;
    } else if (key === "maxTokens") {
      generationConfig.maxOutputTokens = value;
    } else if (generationFields.has(key)) {
      generationConfig[key] = value;
    } else {
      throw new Error(`Unsupported Gemini reasoning option '${rawKey}'.`);
    }
  }
  if (generationConfig.candidateCount !== undefined && generationConfig.candidateCount !== 1) {
    throw new Error("Gemini reasoning.candidateCount must be 1 for a single-conversation completion.");
  }
  if (generationConfig.topK !== undefined && (!Number.isInteger(generationConfig.topK) || generationConfig.topK < 1)) {
    throw new RangeError("Gemini reasoning.topK must be a positive integer.");
  }
  if (generationConfig.maxOutputTokens !== undefined && (!Number.isInteger(generationConfig.maxOutputTokens) || generationConfig.maxOutputTokens < 1)) {
    throw new RangeError("Gemini reasoning.maxOutputTokens must be a positive integer.");
  }
  if (thinkingConfig.thinkingBudget !== undefined && !Number.isInteger(thinkingConfig.thinkingBudget)) {
    throw new RangeError("Gemini reasoning.thinkingBudget must be an integer.");
  }
  return { generationConfig, thinkingConfig };
}

// Opaque signed thinking blocks belong to this provider instance only. They
// never enter the canonical transcript or the public Artifact/context stream.
function continuationIdentity(config, message) {
  return JSON.stringify([
    config.base_url, config.model, config.api_key,
    normalizeContent(message.content), message.toolCalls ?? [],
  ]);
}

function continuationBlocksFor(config, messages, options, cache) {
  const blocks = new Map();
  const thinkingEnabled = options.thinking && options.thinking.type !== "disabled";
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const preserved = cache.get(continuationIdentity(config, message));
    if (preserved) blocks.set(message, preserved);
    else if (thinkingEnabled && message.toolCalls?.length) {
      throw new Error("Anthropic thinking tool continuation is missing its signed response blocks; continue through the same provider instance or replan with fresh context.");
    }
  }
  return blocks;
}

function unwrapResponse(response, provider, apiKey, usage) {
  if (!isPlainObject(response)) {
    throw new Error(`${provider} HTTP bridge returned an invalid response object.`);
  }

  const rawStatus = response.status ?? response.statusCode;
  let status;
  if (typeof rawStatus === "number") status = rawStatus;
  else if (typeof rawStatus === "string" && /^\d+$/.test(rawStatus)) status = Number(rawStatus);
  else status = NaN;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error(`${provider} HTTP bridge response is missing an integer status.`);
  }

  // Different hosts expose the body as `data`, `body`, `json`, or `text`.
  let payload = response.data ?? response.body ?? response.json ?? response.payload;
  if (payload == null && typeof response.text === "string") payload = response.text;

  if (typeof payload === "string") {
    if (payload.length === 0) {
      payload = {};
    } else {
      try {
        payload = JSON.parse(payload);
      } catch (error) {
        if (status >= 200 && status < 300) {
          throw new Error(`${provider} returned invalid JSON: ${error.message}`);
        }
        // Keep it as text so the HTTP error can still report a clean detail.
      }
    }
  }

  // Even an error envelope can report billable model work. Count a returned
  // usage exactly once, before rejecting its HTTP/protocol error.
  if (isPlainObject(payload) && (payload.usage != null || (provider === "Gemini" && payload.usageMetadata != null))) {
    try {
      addUsage(usage, payload, provider);
    } catch (error) {
      if (status < 200 || status >= 300) error.status = status;
      throw error;
    }
  }

  if (status < 200 || status >= 300) {
    throw safeError(provider, status, payload, apiKey);
  }
  if (isPlainObject(payload) && payload.error) {
    throw safeError(provider, status, payload, apiKey);
  }
  if (!isPlainObject(payload)) {
    throw new Error(`${provider} returned a non-object response body.`);
  }
  return payload;
}

function abortError() {
  const error = new Error("Provider request was aborted.");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function timeoutError(timeoutMs) {
  const error = new Error(`Provider completion timed out after ${timeoutMs} ms.`);
  error.name = "ProviderTimeoutError";
  error.code = "ETIMEDOUT";
  return error;
}

function remainingTime(transport) {
  const remaining = transport.deadlineAt - transport.monotonicNow();
  if (remaining <= 0) throw timeoutError(transport.timeoutMs);
  return remaining;
}

function timerSleep(ms, { signal, setTimeout, clearTimeout }) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    let timer;
    let remaining = ms;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => { cleanup(); reject(abortError()); };
    const next = () => {
      if (remaining <= 0) { cleanup(); resolve(); return; }
      // Node/browser timers overflow at 2^31 ms; never turn a long Retry-After
      // into an immediate retry. Long waits stay abortable between chunks.
      const delay = Math.min(remaining, MAX_TIMER_MS);
      remaining -= delay;
      timer = setTimeout(next, delay);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    next();
  });
}

async function waitForRetry(ms, transport) {
  const { signal } = transport;
  throwIfAborted(signal);
  const remaining = remainingTime(transport);
  const delay = Math.min(ms, remaining);
  if (!transport.sleep) await timerSleep(delay, transport);
  else {
    let onAbort;
    try {
      // The injected sleep may ignore the optional signal; cancellation must
      // still settle complete() promptly. Its rejection is always observed.
      await new Promise((resolve, reject) => {
        onAbort = () => reject(abortError());
        signal?.addEventListener("abort", onAbort, { once: true });
        Promise.resolve().then(() => {
          throwIfAborted(signal);
          return transport.sleep(delay, { signal });
        }).then(resolve, reject);
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
  if (ms >= remaining) throw timeoutError(transport.timeoutMs);
}

async function requestAttempt(request, args, transport) {
  const { signal, setTimeout, clearTimeout } = transport;
  const timeoutMs = remainingTime(transport);
  throwIfAborted(signal);
  const controller = new AbortController();
  let timer;
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      const stop = (error) => {
        reject(error);
        controller.abort();
      };
      onAbort = () => stop(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        const error = new Error(`Provider HTTP request timed out after ${timeoutMs} ms.`);
        error.name = "ProviderTimeoutError";
        error.code = "ETIMEDOUT";
        stop(error);
      }, timeoutMs);
      Promise.resolve().then(() => {
        throwIfAborted(controller.signal);
        return request({ ...args, signal: controller.signal, timeoutMs });
      }).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function statusOf(value) {
  const raw = value?.status ?? value?.statusCode;
  const status = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function responsePayload(value) {
  let payload = value?.data ?? value?.body ?? value?.json ?? value?.payload;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { return undefined; }
  }
  return isPlainObject(payload) ? payload : undefined;
}

function retryAfterMs(headers, now) {
  let value;
  if (typeof headers?.get === "function") value = headers.get("retry-after");
  else if (headers && typeof headers === "object") {
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "retry-after");
    value = headers[key];
  }
  if (Array.isArray(value)) [value] = value;
  if (typeof value !== "string" && typeof value !== "number") return 0;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isFinite(ms) ? ms : 0;
  }
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now()) : 0;
}

async function performRequest(provider, request, config, url, headers, body, transport) {
  let serializedBody;
  try {
    serializedBody = JSON.stringify(body);
  } catch (error) {
    throw new Error(`${provider} request payload could not be serialized: ${error.message}`);
  }
  for (let attempt = 1; attempt <= transport.maxAttempts; attempt++) {
    throwIfAborted(transport.signal);
    let response;
    let failure;
    let responseHeaders;
    try {
      response = await requestAttempt(request, {
        method: "POST", url, headers, body: serializedBody,
      }, transport);
    } catch (error) {
      if (error?.name === "AbortError" || transport.signal?.aborted) throw abortError();
      if (error?.name === "ProviderTimeoutError") failure = error;
      else {
        // Some bridges reject non-2xx responses instead of returning them.
        const status = statusOf(error) ?? statusOf(error?.response);
        responseHeaders = error?.headers ?? error?.response?.headers;
        const payload = responsePayload(error?.response) ?? responsePayload(error);
        if (payload?.usage != null || (provider === "Gemini" && payload?.usageMetadata != null)) addUsage(transport.usage, payload, provider);
        if (status !== undefined) failure = safeError(provider, status, payload ?? error?.message ?? "HTTP bridge error", configSecrets(config));
        else {
          const detail = truncate(redact(error?.message ?? error, configSecrets(config)));
          failure = new Error(`${provider} request failed through the host bridge: ${detail || "Unknown transport error."}`);
          failure.name = "ProviderTransportError";
        }
      }
    }
    if (!failure) {
      responseHeaders = response?.headers;
      try {
        return unwrapResponse(response, provider, configSecrets(config), transport.usage);
      } catch (error) {
        failure = error;
      }
    }
    const retryable = RETRYABLE_STATUSES.has(failure.status) ||
      failure.name === "ProviderTransportError" || failure.name === "ProviderTimeoutError";
    if (!retryable || attempt === transport.maxAttempts) throw failure;
    if (failure.name === "ProviderTimeoutError" && transport.deadlineAt - transport.now() <= 0) throw failure;
    const backoff = Math.min(transport.retryBaseMs * 2 ** (attempt - 1), MAX_TIMER_MS);
    await waitForRetry(Math.max(backoff, retryAfterMs(responseHeaders, transport.now)), transport);
  }
}

function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
}

function codexPrompt(system, messages, tools, role) {
  const planner = role === "planner";
  const guide = planner
    ? [
      "You are the read-only Planner for OC. This invocation is physically sandboxed read-only.",
      "Do not modify files. Inspect the workspace only as needed.",
      "OC read_file, grep and list_dir are logical read-only capabilities, not tool names registered with this Codex CLI process. Use the native tools actually exposed by Codex (for example exec_command or its code-mode shell interface) to perform those inspections.",
      "Map read_file to a read-only file command such as Get-Content -LiteralPath, grep to rg, and list_dir to Get-ChildItem -LiteralPath. Read-only git status and git diff are also allowed for inspection. If a diff preview is truncated, read the changed files with these native inspection tools before reviewing them.",
      "Native shell access is for inspection only: never write, edit, delete or install anything, and never execute tests, builds, benchmarks or other project code. Review the independent verification results supplied by OC instead of rerunning checks. Do not claim inspection is unavailable merely because native tool names differ from OC capability names.",
      "Follow the OC system guidance for the current phase; intake, review, audit and checkpoint have different response contracts.",
      "During intake, for an ordinary question return exactly one JSON object: {\"type\":\"answer\",\"answer\":\"...\"}.",
      "For a development or repair plan, return structured JSON with type=plan, summary, steps (each with id,title,description,verification_commands string array), top-level verification_commands string array, and replan_triggers string array.",
      "During post-execution review, return {\"type\":\"complete\",\"summary\":\"...\"} only if the implementation and independent checks pass; otherwise return a repair plan.",
      "During an audit or checkpoint, return {\"type\":\"continue\",\"summary\":\"...\"} to resume the current plan, or return a replacement plan. Do not declare completion in these phases.",
      "Escalation is a separate phase from audit and checkpoint: Executor is frozen. Follow OC system guidance to return a repair plan (or an answer only if explicitly allowed); never return continue or complete during escalation.",
      "Return only the JSON object, with no Markdown fences or surrounding commentary.",
    ].join("\n")
    : [
      "You are the OC Executor. Implement the approved plan in the current workspace.",
      "Respect the plan and do not perform unrelated changes. Do not install third-party dependencies unless the plan explicitly requires them.",
      "Run only verification commands declared in the current plan. OC will independently execute those checks after this process returns.",
      "Do not include tool chatter in the final answer. Return one JSON object: {\"type\":\"execution_report\",\"summary\":\"...\",\"completed_step_ids\":[\"exact plan step id\"],\"verification_commands\":[\"exact planned command\"]}.",
      "Return only the JSON object, with no Markdown fences or surrounding commentary.",
    ].join("\n");
  return [
    guide,
    system ? `\nOC system guidance:\n${system}` : "",
    `\nAvailable OC tools (descriptions only; Codex operates through its own CLI):\n${JSON.stringify(tools.map(({ name, description }) => ({ name, description })))}`,
    `\nOC conversation and current plan:\n${JSON.stringify(messages)}`,
  ].join("\n");
}

function parseCodexJsonl(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) throw new Error("Codex CLI returned empty JSONL output.");
  const events = [];
  for (const [index, line] of stdout.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); }
    catch { throw new Error(`Codex CLI returned malformed JSONL at line ${index + 1}.`); }
  }
  return events;
}

function codexStructuredMessage(text) {
  const source = String(text ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(source);
    return isPlainObject(parsed) ? parsed : null;
  } catch { return null; }
}

function assertCodexCommandLength(bin, args) {
  // The host bridge has no stdin capability, so the complete prompt travels
  // in argv. Windows CreateProcess counts UTF-16 code units after quoting,
  // including escaped JSON quotes and trailing backslashes, not UTF-8 bytes.
  const quotedLength = (value) => String(value)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1").length + 2;
  const length = [bin, ...args].reduce((total, value) => total + quotedLength(value) + 1, 0);
  if (length >= 32767) {
    throw new RangeError(`Codex CLI request exceeds the Windows command-line limit (${length} UTF-16 units including quoting). The host bridge does not support stdin. Reduce generated review/context previews and use workspace read tools for full source; the user request and plan have not been truncated.`);
  }
}

async function completeCodexCli(exec, config, system, messages, tools, signal, timeoutMs, accountedUsage) {
  if (typeof exec !== "function") throw new Error("Codex CLI provider requires an injected exec bridge.");
  const role = config.role;
  if (!["planner", "executor"].includes(role)) throw new Error("Codex CLI config.role must be planner or executor.");
  const workspace = config.codex_cwd || config.cwd || config.workdir;
  if (typeof workspace !== "string" || !workspace.trim()) throw new Error("Codex CLI requires a configured workspace cwd.");
  const sandbox = role === "planner" ? "read-only" : "workspace-write";
  const prompt = codexPrompt(system, messages, tools, role);
  const reasoning = validateReasoning(config.reasoning);
  const args = [
    "exec", "--json", "--ephemeral", "--sandbox", sandbox,
    "-C", workspace, "-m", config.model,
    "-c", "approval_policy=never",
  ];
  const effort = reasoning.reasoning_effort ?? reasoning.effort;
  if (effort !== undefined) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
  args.push(prompt);
  assertCodexCommandLength(config.codex_bin || "codex", args);
  const controller = new AbortController();
  let timer;
  let abortListener;
  try {
    const processRequest = Promise.resolve().then(() => exec({
      bin: config.codex_bin || "codex", args, cwd: workspace,
      signal: controller.signal, timeoutMs,
    }));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Codex CLI process timed out after ${timeoutMs} ms.`);
        error.name = "ProviderTimeoutError";
        error.code = "ETIMEDOUT";
        controller.abort();
        reject(error);
      }, timeoutMs);
    });
    const aborted = new Promise((_, reject) => {
      if (signal?.aborted) {
        const error = new Error("Provider request was aborted.");
        error.name = "AbortError";
        error.code = "ABORT_ERR";
        controller.abort();
        reject(error);
        return;
      }
      abortListener = () => {
        const error = new Error("Provider request was aborted.");
        error.name = "AbortError";
        error.code = "ABORT_ERR";
        controller.abort();
        reject(error);
      };
      signal?.addEventListener("abort", abortListener, { once: true });
    });
    var result = await Promise.race([processRequest, timeout, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortListener);
  }
  if (!isPlainObject(result) || !Number.isInteger(result.code) || typeof result.stdout !== "string" || typeof result.stderr !== "string") {
    throw new Error("Codex CLI bridge returned an invalid {code, stdout, stderr} response.");
  }
  if (result.code !== 0) {
    const detail = truncate(redact([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") || `exit code ${result.code}`, configSecrets(config)));
    const error = new Error(`Codex CLI process failed (exit ${result.code}): ${detail}`);
    error.name = "ProviderCliError";
    error.status = result.code;
    throw error;
  }
  const events = parseCodexJsonl(result.stdout);
  let text = "";
  let finalMessage = "";
  const toolCalls = [];
  const context = JSON.stringify(messages);
  const seenCommands = new Set();
  let usage;
  let streamError;
  let failedTurn;
  for (const event of events) {
    if (event?.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
      text += event.item.text;
      finalMessage = event.item.text;
    } else if (event?.type === "item.completed" && event.item?.type === "command_execution") {
      const command = typeof event.item.command === "string" ? event.item.command.trim() : "";
      // Only replay a command that the OC plan explicitly declared. Internal
      // Codex exploration commands remain private to this CLI invocation.
      if (role === "executor" && command && context.includes(command) && !seenCommands.has(command)) {
        seenCommands.add(command);
        toolCalls.push({
          id: event.item.id || `codex-check-${toolCalls.length + 1}`,
          name: "run_command",
          input: { command },
        });
      }
    } else if (event?.type === "turn.completed" && isPlainObject(event.usage)) {
      const input = event.usage.input_tokens ?? event.usage.prompt_tokens ?? 0;
      const cachedInput = event.usage.cached_input_tokens ?? 0;
      const output = event.usage.output_tokens ?? event.usage.completion_tokens ?? 0;
      const total = event.usage.total_tokens ?? input + output;
      for (const [name, value] of [["input_tokens", input], ["cached_input_tokens", cachedInput], ["output_tokens", output], ["total_tokens", total]]) {
        if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Codex CLI usage.${name} must be a non-negative integer.`);
      }
      usage = { input_tokens: input, output_tokens: output, total_tokens: total, cached_input_tokens: cachedInput };
      Object.assign(accountedUsage, usage);
    } else if (event?.type === "turn.failed") {
      failedTurn = event;
    } else if (event?.type === "error") {
      // The CLI also emits error events for recoverable stream reconnects.
      // Only the terminal turn outcome determines whether execution failed.
      streamError = event;
    }
  }
  if (failedTurn || (usage === undefined && streamError)) {
    const event = failedTurn ?? streamError;
    throw new Error(`Codex CLI turn failed: ${truncate(redact(event.message ?? event.error ?? "Unknown CLI error.", configSecrets(config)))}`);
  }
  if (usage === undefined) throw new Error("Codex CLI JSONL output is missing turn.completed usage.");
  // Codex can emit progress commentary as agent_message items before its final
  // structured response. Commentary must not corrupt the final OC protocol.
  const structured = codexStructuredMessage(finalMessage) ?? codexStructuredMessage(text);
  if (structured) text = JSON.stringify(structured);
  // CLI has already finished executing the plan. Expose that boundary so the
  // engine can validate the replayed checks and return to Planner without
  // launching another ephemeral CLI just to acknowledge tool results.
  const executionReport = role === "executor" && structured?.type === "execution_report"
    && structured.needsDecision !== true && structured.unresolvedDecision !== true
    ? structured : undefined;
  if (executionReport) {
    const alreadyReported = new Set();
    for (const message of messages) {
      if (message?.role !== "tool" || message.name !== "report_plan_progress") continue;
      try {
        const report = JSON.parse(normalizeContent(message.content));
        if (typeof report.step_id === "string") alreadyReported.add(report.step_id);
      } catch { /* tool result text is not necessarily JSON */ }
    }
    if (alreadyReported.size === 0 && Array.isArray(structured.completed_step_ids)) {
      for (const stepId of structured.completed_step_ids) {
        if (typeof stepId !== "string" || !stepId.trim()) continue;
        toolCalls.push({
          id: `codex-step-${toolCalls.length + 1}`,
          name: "report_plan_progress",
          input: { step_id: stepId, status: "completed", note: "Codex CLI reported implementation complete." },
        });
      }
    }
    const declared = Array.isArray(structured.verification_commands)
      ? structured.verification_commands.filter((command) => typeof command === "string" && command.trim())
      : [];
    for (const command of declared) {
      if (context.includes(command) && !seenCommands.has(command)) {
        seenCommands.add(command);
        toolCalls.push({ id: `codex-check-${toolCalls.length + 1}`, name: "run_command", input: { command } });
      }
    }
    text = String(structured.summary ?? text);
  }
  return { text, toolCalls, usage, ...(executionReport ? { executionReport } : {}) };
}

async function checkCodexCli(exec, codexBin = "codex") {
  if (typeof exec !== "function") throw new Error("Codex CLI provider requires an injected exec bridge.");
  const run = async (args) => {
    const result = await exec({ bin: codexBin, args, timeoutMs: 10000 });
    if (!isPlainObject(result) || result.code !== 0 || typeof result.stdout !== "string") {
      throw new Error("Codex CLI capability check failed.");
    }
    return result.stdout.trim();
  };
  const version = await run(["--version"]);
  const help = await run(["exec", "--help"]);
  for (const flag of ["--json", "--ephemeral", "--sandbox", "-C", "-m"]) {
    if (!help.includes(flag)) throw new Error(`Codex CLI does not support required option ${flag}.`);
  }
  return { version, help };
}

function addUsage(total, payload, protocol) {
  const usage = payload.usage ?? (protocol === "Gemini" ? payload.usageMetadata : undefined);
  if (usage == null) return;
  if (!isPlainObject(usage)) throw new TypeError(`${protocol} response usage must be an object.`);
  const tokens = (value, field) => {
    if (value == null) return 0;
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${protocol} usage.${field} must be a non-negative integer.`);
    return value;
  };
  const openAI = protocol.startsWith("OpenAI");
  const inputDetails = protocol === "OpenAI Responses"
    ? usage.input_tokens_details
    : openAI ? usage.prompt_tokens_details : undefined;
  if (inputDetails != null && !isPlainObject(inputDetails)) {
    throw new TypeError(`${protocol} usage input token details must be an object.`);
  }
  const cacheRead = protocol === "Gemini"
    ? tokens(usage.cachedContentTokenCount, "cachedContentTokenCount")
    : protocol === "Anthropic"
      ? tokens(usage.cache_read_input_tokens, "cache_read_input_tokens")
      : tokens(inputDetails?.cached_tokens, "cached_tokens");
  const cacheCreation = protocol === "Anthropic"
    ? tokens(usage.cache_creation_input_tokens, "cache_creation_input_tokens")
    : 0;
  const hasCacheStats = protocol === "Gemini" ? Object.hasOwn(usage, "cachedContentTokenCount")
    : protocol === "Anthropic" ? Object.hasOwn(usage, "cache_read_input_tokens") || Object.hasOwn(usage, "cache_creation_input_tokens")
      : Object.hasOwn(inputDetails ?? {}, "cached_tokens");
  // OpenAI and Gemini report cached input as a subset of input. Anthropic
  // reports cache read/create counts separately, exclusive of input_tokens.
  const reportedInput = protocol === "Gemini" ? usage.promptTokenCount ?? usage.inputTokenCount :
    openAI ? usage.prompt_tokens ?? usage.input_tokens : usage.input_tokens;
  const baseInput = tokens(reportedInput, "input_tokens");
  const input = protocol === "Anthropic" ? baseInput + cacheRead + cacheCreation : baseInput;
  const output = tokens(
    protocol === "Gemini" ? usage.candidatesTokenCount ?? usage.outputTokenCount :
      openAI ? usage.completion_tokens ?? usage.output_tokens : usage.output_tokens,
    "output_tokens",
  );
  const reportedTotal = protocol === "Gemini" ? usage.totalTokenCount : openAI ? usage.total_tokens : undefined;
  const sum = reportedTotal != null ? tokens(reportedTotal, "total_tokens") : input + output;
  const counters = { input_tokens: input, output_tokens: output, total_tokens: sum };
  if (hasCacheStats) {
    counters.cached_input_tokens = cacheRead;
  }
  for (const [key, value] of Object.entries(counters)) {
    if (!Number.isSafeInteger((total[key] ?? 0) + value)) throw new RangeError(`${protocol} usage.${key} exceeds the safe integer range.`);
  }
  for (const [key, value] of Object.entries(counters)) total[key] = (total[key] ?? 0) + value;
}

function parsedCall(id, name, raw, provider) {
  try {
    return { id, name, input: parseToolArguments(raw, name, provider) };
  } catch (error) {
    // Keep raw data only in the private repair exchange, never expose a fake
    // executable input or copy raw arguments into an outward-facing error.
    return { id, name, raw, argumentError: error.message };
  }
}

function repairError(calls, repairs) {
  const invalid = calls.filter((call) => call.argumentError);
  const error = new Error(`Tool argument repair exhausted after ${repairs} repair requests: ${invalid.map((call) => call.argumentError).join(" ")}`);
  error.name = "ProviderToolArgumentsError";
  return error;
}

function repairFeedback(call) {
  return call.argumentError
    ? `${call.argumentError} This tool call was not executed. Return corrected tool calls with valid JSON object arguments.`
    : "This tool call was not executed because another call in the same response had invalid arguments. Reissue any required calls alongside the corrected calls.";
}

async function completeOpenAI(request, config, system, messages, tools, reasoning, transport) {
  const url = buildEndpoint(config.base_url, "/chat/completions", "OpenAI");
  const body = {
    model: config.model,
    messages: serializeOpenAIMessages(system, messages),
  };
  const serializedTools = serializeTools(tools, "openai");
  if (serializedTools.length) body.tools = serializedTools;
  Object.assign(body, openAIReasoningOptions(reasoning));

  const usage = transport.usage;
  for (let repairs = 0; ; repairs++) {
    const payload = await performRequest(
      "OpenAI",
      request,
      config,
      url,
      mergeHeaders({ "Content-Type": "application/json", Authorization: `Bearer ${config.api_key}` }, config.http_headers),
      body,
      transport,
    );

    const choice = payload.choices?.[0];
    if (!isPlainObject(choice) || !isPlainObject(choice.message)) {
      throw new Error("OpenAI response is missing choices[0].message.");
    }
    if (choice.finish_reason === "length" || choice.finish_reason === "content_filter") {
      throw new Error(`OpenAI completion was interrupted (${choice.finish_reason}); the response is incomplete.`);
    }
    const message = choice.message;
    const rawCalls = message.tool_calls ?? [];
    if (!Array.isArray(rawCalls)) {
      throw new Error("OpenAI response has a malformed tool_calls array.");
    }
    const toolCalls = rawCalls.map((call, index) => {
      if (!isPlainObject(call)) {
        throw new Error(`OpenAI returned a malformed tool call at index ${index}.`);
      }
      if (call.type && call.type !== "function") {
        throw new Error(`OpenAI returned unsupported tool call type '${call.type}' at index ${index}.`);
      }
      if (typeof call.id !== "string" || !call.id) {
        throw new Error(`OpenAI returned a tool call without an id at index ${index}.`);
      }
      const name = call.function?.name;
      if (typeof name !== "string" || !name) {
        throw new Error(`OpenAI returned a tool call without a name at index ${index}.`);
      }
      return parsedCall(call.id, name, call.function?.arguments, "OpenAI");
    });
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) throw new Error("OpenAI response contains duplicate tool call ids.");

    const text = normalizeContent(message.content);
    if (!toolCalls.some((call) => call.argumentError)) return { text, toolCalls, usage };
    if (repairs === transport.maxToolRepairs) throw repairError(toolCalls, repairs);
    // Preserve the original arguments byte-for-byte inside their JSON string,
    // including malformed or missing input, and reply to EVERY call id.
    body.messages.push({ ...message, role: "assistant" });
    for (const call of toolCalls) {
      body.messages.push({ role: "tool", tool_call_id: call.id, content: `Error: ${repairFeedback(call)}` });
    }
  }
}

function serializeOpenAIMessages(system, messages) {
  const result = [];
  if (system) result.push({ role: "system", content: system });
  for (const message of messages) {
    if (message.role === "tool") {
      let content = normalizeContent(message.content);
      // OpenAI tool messages have no is_error flag; make failures explicit.
      if (message.isError === true) content = `Error: ${content}`;
      result.push({ role: "tool", tool_call_id: message.toolCallId, content });
      continue;
    }
    const converted = { role: message.role, content: normalizeContent(message.content) };
    if (message.toolCalls?.length) {
      converted.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.input),
        },
      }));
    }
    result.push(converted);
  }
  return result;
}

function serializeResponsesInput(messages, callItems) {
  const input = [];
  for (const message of messages) {
    if (message.role === "tool") {
      let output = normalizeContent(message.content);
      if (message.isError === true) output = `Error: ${output}`;
      input.push({ type: "function_call_output", call_id: message.toolCallId, output });
      continue;
    }
    const content = normalizeContent(message.content);
    if (content || !message.toolCalls?.length) {
      input.push({
        role: message.role,
        content,
      });
    }
    for (const call of message.toolCalls ?? []) {
      const priorItem = callItems.get(call.id);
      input.push(priorItem ? JSON.parse(JSON.stringify(priorItem)) : {
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.input),
      });
    }
  }
  return input;
}

async function completeOpenAIResponses(request, config, system, messages, tools, reasoning, callItems, transport) {
  const url = buildEndpoint(config.base_url, "/responses", "OpenAI Responses");
  const body = { model: config.model, input: serializeResponsesInput(messages, callItems) };
  if (system) body.instructions = system;
  const serializedTools = serializeTools(tools, "openai_responses");
  if (serializedTools.length) {
    body.tools = serializedTools;
    body.tool_choice = "auto";
    body.parallel_tool_calls = true;
  }
  Object.assign(body, responsesReasoningOptions(reasoning));

  const usage = transport.usage;
  for (let repairs = 0; ; repairs++) {
    const payload = await performRequest(
      "OpenAI Responses", request, config, url,
      mergeHeaders({ "Content-Type": "application/json", Authorization: `Bearer ${config.api_key}` }, config.http_headers),
      body, transport,
    );
    if (payload.status === "incomplete") {
      const reason = payload.incomplete_details?.reason;
      throw new Error(`OpenAI Responses completion was incomplete${reason ? ` (${reason})` : ""}.`);
    }
    if (payload.status && payload.status !== "completed") {
      throw new Error(`OpenAI Responses returned unexpected status '${payload.status}'.`);
    }
    if (!Array.isArray(payload.output)) throw new Error("OpenAI Responses response is missing an output array.");

    let text = "";
    const toolCalls = [];
    for (let outputIndex = 0; outputIndex < payload.output.length; outputIndex++) {
      const item = payload.output[outputIndex];
      if (!isPlainObject(item)) throw new Error(`OpenAI Responses returned a malformed output item at index ${outputIndex}.`);
      if (item.type === "function_call") {
        if (typeof item.call_id !== "string" || !item.call_id) throw new Error(`OpenAI Responses returned a function call without call_id at index ${outputIndex}.`);
        if (typeof item.name !== "string" || !item.name) throw new Error(`OpenAI Responses returned a function call without a name at index ${outputIndex}.`);
        callItems.set(item.call_id, JSON.parse(JSON.stringify(item)));
        toolCalls.push(parsedCall(item.call_id, item.name, item.arguments, "OpenAI Responses"));
      } else if (item.type === "message") {
        if (item.role && item.role !== "assistant") continue;
        if (!Array.isArray(item.content)) throw new Error(`OpenAI Responses returned a malformed message content at index ${outputIndex}.`);
        for (const part of item.content) {
          if (!isPlainObject(part)) throw new Error(`OpenAI Responses returned a malformed message part at index ${outputIndex}.`);
          if (part.type === "output_text" || part.type === "refusal") {
            if (typeof part.text === "string") text += part.text;
          }
        }
      }
    }
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) throw new Error("OpenAI Responses contains duplicate function call ids.");
    if (!toolCalls.some((call) => call.argumentError)) return { text, toolCalls, usage };
    if (repairs === transport.maxToolRepairs) throw repairError(toolCalls, repairs);

    // The returned output items are the provider's native continuation frame.
    body.input.push(...JSON.parse(JSON.stringify(payload.output)));
    for (const call of toolCalls) {
      body.input.push({
        type: "function_call_output",
        call_id: call.id,
        output: `Error: ${repairFeedback(call)}`,
      });
    }
  }
}

function serializeGeminiContents(messages, callNames) {
  const contents = [];
  for (let index = 0; index < messages.length;) {
    const message = messages[index];
    if (message.role === "tool") {
      const parts = [];
      while (index < messages.length && messages[index].role === "tool") {
        const result = messages[index++];
        const previousCall = callNames.get(result.toolCallId);
        const name = result.name ?? previousCall?.name ?? previousCall;
        if (typeof name !== "string" || !name) throw new Error(`Gemini tool result '${result.toolCallId}' has no matching function name.`);
        callNames.set(result.toolCallId, previousCall ?? { name, nativeId: false });
        const content = normalizeContent(result.content);
        const functionResponse = {
            name,
            response: result.isError === true ? { error: content } : { result: content },
        };
        if (previousCall?.nativeId) functionResponse.id = result.toolCallId;
        parts.push({ functionResponse });
      }
      contents.push({ role: "user", parts });
      continue;
    }

    const text = normalizeContent(message.content);
    const parts = text || !message.toolCalls?.length ? [{ text }] : [];
    for (const call of message.toolCalls ?? []) {
      const previousCall = callNames.get(call.id);
      const functionCall = { name: call.name, args: call.input };
      if (previousCall?.nativeId) functionCall.id = call.id;
      callNames.set(call.id, previousCall ?? { name: call.name, nativeId: false });
      parts.push({ functionCall });
    }
    contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
    index++;
  }
  return contents;
}

async function completeGemini(request, config, system, messages, tools, reasoning, callNames, nextCallId, transport) {
  const model = encodeURIComponent(config.model);
  const path = `/v1beta/models/${model}:generateContent`;
  const url = buildEndpoint(config.base_url, path, "Gemini");
  const body = { contents: serializeGeminiContents(messages, callNames) };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const serializedTools = serializeTools(tools, "gemini");
  if (serializedTools.length) body.tools = serializedTools;
  const options = geminiReasoningOptions(reasoning);
  if (Object.keys(options.thinkingConfig).length) options.generationConfig.thinkingConfig = options.thinkingConfig;
  if (Object.keys(options.generationConfig).length) body.generationConfig = options.generationConfig;

  const usage = transport.usage;
  for (let repairs = 0; ; repairs++) {
    const payload = await performRequest(
      "Gemini", request, config, url,
      mergeHeaders({ "Content-Type": "application/json", "x-goog-api-key": config.api_key }, config.http_headers),
      body, transport,
    );
    if (payload.promptFeedback?.blockReason) {
      throw new Error(`Gemini request was blocked (${payload.promptFeedback.blockReason}).`);
    }
    if (!Array.isArray(payload.candidates) || !isPlainObject(payload.candidates[0])) {
      throw new Error("Gemini response is missing candidates[0].");
    }
    const candidate = payload.candidates[0];
    const finishReason = candidate.finishReason;
    if (["MAX_TOKENS", "SAFETY", "RECITATION", "OTHER"].includes(finishReason)) {
      throw new Error(`Gemini completion was interrupted (${finishReason}); the response is incomplete.`);
    }
    if (!isPlainObject(candidate.content) || !Array.isArray(candidate.content.parts)) {
      throw new Error("Gemini candidate is missing content.parts.");
    }
    const text = [];
    const toolCalls = [];
    candidate.content.parts.forEach((part, index) => {
      if (!isPlainObject(part)) throw new Error(`Gemini returned a malformed content part at index ${index}.`);
      if (typeof part.text === "string") text.push(part.text);
      if (part.functionCall !== undefined) {
        if (!isPlainObject(part.functionCall)) throw new Error(`Gemini returned a malformed function call at index ${index}.`);
        const call = part.functionCall;
        if (typeof call.name !== "string" || !call.name) throw new Error(`Gemini returned a function call without a name at index ${index}.`);
        if (call.id != null && (typeof call.id !== "string" || !call.id)) throw new Error(`Gemini returned an invalid function call id at index ${index}.`);
        const id = call.id ?? nextCallId();
        callNames.set(id, { name: call.name, nativeId: call.id != null });
        toolCalls.push(parsedCall(id, call.name, call.args, "Gemini"));
      }
    });
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) throw new Error("Gemini response contains duplicate function call ids.");
    const invalid = toolCalls.some((call) => call.argumentError);
    if (!invalid) {
      if (finishReason === "MALFORMED_FUNCTION_CALL") throw new Error("Gemini returned a malformed function call.");
      return { text: text.join(""), toolCalls, usage };
    }
    if (repairs === transport.maxToolRepairs) throw repairError(toolCalls, repairs);

    // Keep thought signatures and native function call fields in the private
    // repair frame, then answer each call in the required grouped user turn.
    body.contents.push({ role: "model", parts: JSON.parse(JSON.stringify(candidate.content.parts)) });
    body.contents.push({
      role: "user",
      parts: toolCalls.map((call) => {
        const functionResponse = { name: call.name, response: { error: repairFeedback(call) } };
        if (callNames.get(call.id)?.nativeId) functionResponse.id = call.id;
        return { functionResponse };
      }),
    });
  }
}

async function completeAnthropic(request, config, system, messages, tools, reasoning, continuationCache, transport) {
  const options = anthropicReasoningOptions(reasoning);
  const continuations = continuationBlocksFor(config, messages, options, continuationCache);
  const repairFrames = [];
  const usage = transport.usage;
  const body = {
    model: config.model,
    max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages: serializeAnthropicMessages(messages, continuations),
  };
  if (system) body.system = system;
  if (reasoning.max_tokens !== undefined) body.max_tokens = reasoning.max_tokens;
  for (const key of ["temperature", "top_p", "top_k"]) {
    if (reasoning[key] !== undefined) body[key] = reasoning[key];
  }
  Object.assign(body, options);
  const serializedTools = serializeTools(tools, "anthropic");
  if (serializedTools.length) body.tools = serializedTools;

  const url = buildEndpoint(config.base_url, "/v1/messages", "Anthropic");
  for (let repairs = 0; ; repairs++) {
    const payload = await performRequest(
      "Anthropic",
      request,
      config,
      url,
      {
        ...mergeHeaders({
          "Content-Type": "application/json",
          "x-api-key": config.api_key,
          "anthropic-version": "2023-06-01",
        }, config.http_headers),
      },
      body,
      transport,
    );

    if (!Array.isArray(payload.content)) {
      throw new Error("Anthropic response is missing a content array.");
    }
    if (payload.stop_reason === "max_tokens") throw new Error("Anthropic completion reached max_tokens; the response is incomplete.");
    let text = "";
    const toolCalls = [];
    payload.content.forEach((block, index) => {
      if (!isPlainObject(block)) {
        throw new Error(`Anthropic returned a malformed content block at index ${index}.`);
      }
      if (block.type === "text") {
        text += normalizeContent(block.text);
      } else if (block.type === "tool_use") {
        if (typeof block.id !== "string" || !block.id) {
          throw new Error(`Anthropic returned a tool call without an id at index ${index}.`);
        }
        if (typeof block.name !== "string" || !block.name) {
          throw new Error(`Anthropic returned a tool call without a name at index ${index}.`);
        }
        toolCalls.push(parsedCall(block.id, block.name, block.input, "Anthropic"));
      }
    });
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) throw new Error("Anthropic response contains duplicate tool call ids.");
    const invalid = toolCalls.some((call) => call.argumentError);
    if (invalid && repairs === transport.maxToolRepairs) throw repairError(toolCalls, repairs);
    if (invalid) {
      const frames = [
        { role: "assistant", content: JSON.parse(JSON.stringify(payload.content)) },
        { role: "user", content: toolCalls.map((call) => ({
          type: "tool_result", tool_use_id: call.id,
          content: repairFeedback(call), is_error: true,
        })) },
      ];
      repairFrames.push(...frames);
      body.messages.push(...frames);
      continue;
    }
    if (repairFrames.length || payload.content.some((block) => block.type === "thinking" || block.type === "redacted_thinking")) {
      const identity = continuationIdentity(config, { content: text, toolCalls });
      continuationCache.set(identity, JSON.parse(JSON.stringify([
        ...repairFrames, { role: "assistant", content: payload.content },
      ])));
      // Context compaction removes old exchanges. Bound retained opaque state.
      while (continuationCache.size > 64) continuationCache.delete(continuationCache.keys().next().value);
    }
    return { text, toolCalls, usage };
  }
}

/**
 * Create a provider bound to the host HTTP bridge.
 *
 * Retries are per HTTP exchange; a completion may additionally make at most
 * maxToolRepairs exchanges to repair tool arguments. timeoutMs bounds the
 * entire completion, including retries, backoff, and repair exchanges. A caller
 * can abort attempts and backoff via complete's signal.
 * Injected sleep(ms, { signal }) must return a Promise; the optional signal lets
 * custom sleeps clean up their own resources. Defaults clean up all timers.
 * Errors expose only a redacted message, safe name/status/code, and cumulative
 * usage for every model response received before failure.
 *
 * @param {object} options - injected bridge and retry/timing policy.
 * @returns {{ complete: Function }}
 */
export function createProvider(options = {}) {
  const {
    request,
    exec,
    sleep,
    maxAttempts = 4,
    timeoutMs = 30_000,
    retryBaseMs = options.baseDelayMs ?? 500,
    maxToolRepairs = 2,
    now = Date.now,
    monotonicNow = () => globalThis.performance?.now?.() ?? Date.now(),
    setTimeout = globalThis.setTimeout,
    clearTimeout = globalThis.clearTimeout,
  } = options;
  if (request === undefined && exec === undefined) {
    throw new TypeError("createProvider requires an injected HTTP request bridge or Codex exec bridge.");
  }
  if (request !== undefined && typeof request !== "function") throw new TypeError("createProvider requires a valid request bridge function.");
  if (exec !== undefined && typeof exec !== "function") throw new TypeError("createProvider exec must be a function when provided.");
  if (sleep !== undefined && typeof sleep !== "function") throw new TypeError("createProvider sleep must be a function.");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new RangeError("createProvider maxAttempts must be an integer from 1 to 10.");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new RangeError("createProvider timeoutMs must be an integer from 1 to 2147483647.");
  if (typeof retryBaseMs !== "number" || !Number.isFinite(retryBaseMs) || retryBaseMs < 0 || retryBaseMs > MAX_TIMER_MS) throw new RangeError("createProvider retryBaseMs must be a finite number from 0 to 2147483647.");
  if (!Number.isInteger(maxToolRepairs) || maxToolRepairs < 0 || maxToolRepairs > 10) throw new RangeError("createProvider maxToolRepairs must be an integer from 0 to 10.");
  if (typeof now !== "function" || typeof monotonicNow !== "function" || typeof setTimeout !== "function" || typeof clearTimeout !== "function") {
    throw new TypeError("createProvider now, monotonicNow, setTimeout, and clearTimeout must be functions.");
  }
  const transport = { sleep, maxAttempts, timeoutMs, retryBaseMs, maxToolRepairs, now, monotonicNow, setTimeout, clearTimeout };
  const continuationCache = new Map();
  const responsesCallItems = new Map();
  const geminiCallNames = new Map();
  let geminiCallSequence = 0;

  return {
    async checkCli(config = {}) {
      return checkCodexCli(exec, config.codex_bin || "codex");
    },
    async complete(config, system, messages, tools, { signal } = {}) {
      const usage = emptyUsage();
      try {
        const protocol = validateConfig(config);
        // Settings can change during an in-flight request. Preserve the key
        // that actually authenticated it for continuation identity/redaction.
        config = { ...config };
        validateSystem(system);
        validateMessages(messages);
        if (protocol === "codex_cli") {
          const roleTools = config.role === "planner"
            ? tools.filter((tool) => CODEX_READ_TOOLS.has(tool?.name))
            : tools;
          for (const tool of roleTools) {
            if (config.role === "planner" && CODEX_MUTATING_TOOLS.has(tool?.name)) {
              throw new Error(`Planner cannot use mutating tool '${tool.name}'.`);
            }
          }
          validateTools(roleTools);
          return await completeCodexCli(exec, config, system, messages, roleTools, signal, timeoutMs, usage);
        }
        if (typeof request !== "function") {
          throw new TypeError("HTTP protocols require an injected HTTP request bridge: createProvider({ request }).");
        }
        validateTools(tools);
        const reasoning = validateReasoning(config.reasoning);
        const deadlineAt = transport.monotonicNow() + transport.timeoutMs;
        const callTransport = { ...transport, signal, usage, deadlineAt };

        if (protocol === "openai") {
          return await completeOpenAI(request, config, system, messages, tools, reasoning, callTransport);
        }
        if (protocol === "openai_responses") {
          return await completeOpenAIResponses(request, config, system, messages, tools, reasoning, responsesCallItems, callTransport);
        }
        if (protocol === "gemini") {
          return await completeGemini(
            request, config, system, messages, tools, reasoning, geminiCallNames,
            () => `gemini-call-${++geminiCallSequence}`, callTransport,
          );
        }
        return await completeAnthropic(request, config, system, messages, tools, reasoning, continuationCache, callTransport);
      } catch (error) {
        throw sanitizedError(error, configSecrets(config), usage);
      }
    },
  };
}
