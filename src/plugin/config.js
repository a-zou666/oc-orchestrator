const ROLES = ["planner", "executor"];
const ROLE_FIELDS = ["protocol", "base_url", "api_key", "model", "reasoning", "http_headers", "codex_bin", "codex_cwd", "agent_engine", "provider_id"];
export const CONFIG_FIELDS = [
  ...ROLES.flatMap((role) => ROLE_FIELDS.map((field) => `${role}_${field}`)),
  "max_tool_rounds",
  "planApprovalMode", "max_escalations", "max_tools_per_step",
  "auto_compact_enabled", "auto_compact_threshold", "context_window_tokens", "recent_interaction_rounds",
];

export function defaultConfig() {
  return {
    planner_protocol: "openai", planner_base_url: "https://api.openai.com/v1",
    planner_api_key: "", planner_model: "", planner_reasoning: { temperature: 0.2 }, planner_http_headers: {},
    planner_codex_bin: "codex", planner_codex_cwd: "",
    planner_agent_engine: "", planner_provider_id: "",
    executor_protocol: "openai", executor_base_url: "https://api.openai.com/v1",
    executor_api_key: "", executor_model: "", executor_reasoning: { temperature: 0.2 }, executor_http_headers: {},
    executor_codex_bin: "codex", executor_codex_cwd: "",
    executor_agent_engine: "", executor_provider_id: "",
    max_tool_rounds: 24,
    planApprovalMode: "auto", max_escalations: 3, max_tools_per_step: 40,
    auto_compact_enabled: true, auto_compact_threshold: 0.75, context_window_tokens: 128000,
    recent_interaction_rounds: 4,
  };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(field, detail) {
  throw new TypeError(`配置 ${field} ${detail}。`);
}

function baseURL(value, field) {
  if (typeof value !== "string" || !value || /[\x00-\x20\x7f\\]/.test(value)) {
    invalid(field, "必须是无空白字符的 API URL");
  }
  let url;
  try { url = new URL(value); }
  catch { invalid(field, "必须是绝对 HTTP(S) URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    invalid(field, "必须使用 HTTPS（仅回环地址允许 HTTP）");
  }
  if (url.username || url.password || value.includes("?") || value.includes("#")) {
    invalid(field, "不得包含凭证、查询参数或片段");
  }
}

const OPENAI_OPTIONS = new Set([
  "temperature", "top_p", "max_tokens", "maxTokens", "max_completion_tokens", "n", "stop",
  "presence_penalty", "frequency_penalty", "logit_bias", "user", "seed", "service_tier",
  "reasoning_effort", "effort", "response_format", "parallel_tool_calls", "logprobs", "top_logprobs", "verbosity",
]);
const ANTHROPIC_OPTIONS = new Set([
  "temperature", "max_tokens", "maxTokens", "top_p", "top_k", "stop_sequences", "thinking", "budget_tokens",
]);
const GEMINI_OPTIONS = new Set([
  "temperature", "topP", "topK", "candidateCount", "maxOutputTokens", "stopSequences",
  "responseMimeType", "responseSchema", "presencePenalty", "frequencyPenalty", "seed",
  "responseLogprobs", "logprobs", "thinkingConfig",
]);
const OPENAI_PROTOCOLS = new Set(["openai", "openai_responses", "codex_cli"]);
const PROTECTED_HEADERS = new Set([
  "accept", "authorization", "connection", "content-length", "content-type", "cookie",
  "expect", "host", "keep-alive", "proxy-authorization", "proxy-connection", "set-cookie",
  "te", "trailer", "transfer-encoding", "upgrade", "x-api-key", "x-goog-api-key",
  "anthropic-version", "__proto__", "constructor", "prototype",
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function reasoning(value, protocol, field) {
  if (!object(value)) invalid(field, "必须是 JSON object");
  const openAI = OPENAI_PROTOCOLS.has(protocol);
  const gemini = protocol === "gemini";
  const allowed = openAI ? OPENAI_OPTIONS : gemini ? GEMINI_OPTIONS : ANTHROPIC_OPTIONS;
  if (Object.keys(value).some((key) => !allowed.has(key))) invalid(field, "包含不支持或受保护的请求字段");
  for (const key of ["max_tokens", "maxTokens", "max_completion_tokens", "top_k", "topK", "maxOutputTokens"]) {
    if (value[key] !== undefined && (!Number.isInteger(value[key]) || value[key] < 1)) {
      invalid(field, `${key} 必须是正整数`);
    }
  }
  for (const [key, maximum] of [["temperature", protocol === "anthropic" ? 1 : 2], ["top_p", 1], ["topP", 1]]) {
    if (value[key] !== undefined &&
        (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < 0 || value[key] > maximum)) {
      invalid(field, `${key} 必须在 0 到 ${maximum} 之间`);
    }
  }
  if (openAI) {
    if (value.n !== undefined && value.n !== 1) invalid(field, "n 必须为 1");
    for (const key of ["parallel_tool_calls", "logprobs"]) {
      if (value[key] !== undefined && typeof value[key] !== "boolean") invalid(field, `${key} 必须是 boolean`);
    }
    for (const key of ["effort", "reasoning_effort", "verbosity", "service_tier", "user"]) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key].trim())) invalid(field, `${key} 必须是非空字符串`);
    }
    if (value.stop !== undefined && !(typeof value.stop === "string" ||
        (Array.isArray(value.stop) && value.stop.every((entry) => typeof entry === "string")))) invalid(field, "stop 必须是字符串或字符串数组");
    for (const key of ["presence_penalty", "frequency_penalty"]) {
      if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < -2 || value[key] > 2)) {
        invalid(field, `${key} 必须在 -2 到 2 之间`);
      }
    }
    if (value.seed !== undefined && !Number.isInteger(value.seed)) invalid(field, "seed 必须是整数");
    if (value.logit_bias !== undefined && (!object(value.logit_bias) ||
        Object.values(value.logit_bias).some((entry) => typeof entry !== "number" || !Number.isFinite(entry) || entry < -100 || entry > 100))) {
      invalid(field, "logit_bias 必须是 -100 到 100 数值 object");
    }
    if (value.response_format !== undefined && !object(value.response_format)) invalid(field, "response_format 必须是 object");
    if (value.top_logprobs !== undefined && (!Number.isInteger(value.top_logprobs) || value.top_logprobs < 0 || value.top_logprobs > 20)) {
      invalid(field, "top_logprobs 必须是 0 到 20 的整数");
    }
  } else if (gemini) {
    if (value.candidateCount !== undefined && value.candidateCount !== 1) invalid(field, "candidateCount 必须为 1");
    for (const key of ["topK", "seed"]) {
      if (value[key] !== undefined && !Number.isInteger(value[key])) invalid(field, `${key} 必须是整数`);
    }
    for (const key of ["presencePenalty", "frequencyPenalty"]) {
      if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < -2 || value[key] > 2)) {
        invalid(field, `${key} 必须在 -2 到 2 之间`);
      }
    }
    if (value.stopSequences !== undefined &&
        (!Array.isArray(value.stopSequences) || value.stopSequences.some((entry) => typeof entry !== "string"))) {
      invalid(field, "stopSequences 必须是字符串数组");
    }
    if (value.responseMimeType !== undefined && (typeof value.responseMimeType !== "string" || !value.responseMimeType.trim())) {
      invalid(field, "responseMimeType 必须是非空字符串");
    }
    for (const key of ["responseSchema", "thinkingConfig"]) {
      if (value[key] !== undefined && !object(value[key])) invalid(field, `${key} 必须是 object`);
    }
    if (value.responseLogprobs !== undefined && typeof value.responseLogprobs !== "boolean") {
      invalid(field, "responseLogprobs 必须是 boolean");
    }
    if (value.logprobs !== undefined && (!Number.isInteger(value.logprobs) || value.logprobs < 0 || value.logprobs > 20)) {
      invalid(field, "logprobs 必须是 0 到 20 的整数");
    }
  } else {
    if (value.stop_sequences !== undefined &&
        (!Array.isArray(value.stop_sequences) || value.stop_sequences.some((entry) => typeof entry !== "string"))) {
      invalid(field, "stop_sequences 必须是字符串数组");
    }
    const thinking = value.thinking ?? (value.budget_tokens === undefined ? undefined : { type: "enabled", budget_tokens: value.budget_tokens });
    if (thinking !== undefined) {
      if (!object(thinking) || !["enabled", "disabled", "adaptive"].includes(thinking.type)) invalid(field, "thinking 格式无效");
      if (thinking.type === "enabled" && (!Number.isInteger(thinking.budget_tokens) || thinking.budget_tokens < 1024 ||
          thinking.budget_tokens >= (value.max_tokens ?? value.maxTokens ?? 4096))) {
        invalid(field, "thinking.budget_tokens 必须至少为 1024 且小于 max_tokens");
      }
    }
  }
}

function httpHeaders(value, field) {
  if (!object(value)) invalid(field, "必须是仅含字符串值的 JSON object");
  for (const [name, headerValue] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) invalid(field, `包含无效的 HTTP header 名称 ${JSON.stringify(name)}`);
    if (PROTECTED_HEADERS.has(name.toLowerCase())) invalid(field, `不得覆盖协议控制的 HTTP header ${name}`);
    if (typeof headerValue !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(headerValue)) {
      invalid(field, `HTTP header ${name} 的值必须是无控制字符的字符串`);
    }
  }
}

function validate(config) {
  for (const role of ROLES) {
    const prefix = `${role}_`;
    const protocol = config[prefix + "protocol"];
    if (!["openai", "openai_responses", "anthropic", "gemini", "codex_cli", "host_agent"].includes(protocol)) {
      invalid(prefix + "protocol", "仅支持 openai / openai_responses / anthropic / gemini / codex_cli / host_agent");
    }
    if (!["codex_cli", "host_agent"].includes(protocol)) baseURL(config[prefix + "base_url"], prefix + "base_url");
    for (const name of ["model", "api_key"]) {
      const value = config[prefix + name];
      if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || (value !== "" && !value.trim())) {
        invalid(prefix + name, "必须是字符串，且不得包含控制字符");
      }
    }
    if (protocol === "host_agent") {
      if (!object(config[prefix + "reasoning"]) || Object.keys(config[prefix + "reasoning"]).length) invalid(prefix + "reasoning", "宿主 agent.start 不支持思考强度参数，仅允许默认值");
      if (!config[prefix + "agent_engine"]) invalid(prefix + "agent_engine", "必须选择宿主渠道");
    } else reasoning(config[prefix + "reasoning"], config[prefix + "protocol"], prefix + "reasoning");
    httpHeaders(config[prefix + "http_headers"], prefix + "http_headers");
    const bin = config[prefix + "codex_bin"];
    if (typeof bin !== "string" || !bin.trim() || /[\x00-\x1f\x7f]/.test(bin)) invalid(prefix + "codex_bin", "必须是有效的可执行文件名或路径");
    const cwd = config[prefix + "codex_cwd"];
    if (typeof cwd !== "string" || /[\x00-\x1f\x7f]/.test(cwd)) invalid(prefix + "codex_cwd", "必须是无控制字符的路径字符串");
    for (const name of ["agent_engine", "provider_id"]) {
      const value = config[prefix + name];
      if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) invalid(prefix + name, "必须是无控制字符的字符串");
    }
  }
  if (!Number.isInteger(config.max_tool_rounds) || config.max_tool_rounds < 4 || config.max_tool_rounds > 60) {
    invalid("max_tool_rounds", "必须是 4 到 60 的整数");
  }
  if (!["auto", "review"].includes(config.planApprovalMode)) invalid("planApprovalMode", "仅支持 auto / review");
  if (!Number.isInteger(config.max_escalations) || config.max_escalations < 1 || config.max_escalations > 20) {
    invalid("max_escalations", "必须是 1 到 20 的整数");
  }
  if (!Number.isInteger(config.max_tools_per_step) || config.max_tools_per_step < 1 || config.max_tools_per_step > 1000) {
    invalid("max_tools_per_step", "必须是 1 到 1000 的整数");
  }
  if (typeof config.auto_compact_enabled !== "boolean") invalid("auto_compact_enabled", "必须是 boolean");
  if (typeof config.auto_compact_threshold !== "number" || !Number.isFinite(config.auto_compact_threshold) ||
      config.auto_compact_threshold < 0.4 || config.auto_compact_threshold > 0.95) {
    invalid("auto_compact_threshold", "必须是 0.4 到 0.95 之间的数字");
  }
  if (!Number.isSafeInteger(config.context_window_tokens) || config.context_window_tokens < 1024 || config.context_window_tokens > 2_000_000) {
    invalid("context_window_tokens", "必须是 1024 到 2000000 之间的整数");
  }
  if (!Number.isSafeInteger(config.recent_interaction_rounds) || config.recent_interaction_rounds < 1 || config.recent_interaction_rounds > 20) {
    invalid("recent_interaction_rounds", "必须是 1 到 20 之间的整数");
  }
  return config;
}

function engineOptions(config) {
  return {
    maxRounds: config.max_tool_rounds,
    planApprovalMode: config.planApprovalMode,
    maxEscalations: config.max_escalations,
    maxToolsPerStep: config.max_tools_per_step,
    autoCompactEnabled: config.auto_compact_enabled,
    autoCompactThreshold: config.auto_compact_threshold,
    contextWindowTokens: config.context_window_tokens,
    recentInteractionRounds: config.recent_interaction_rounds,
  };
}

export function roleConfig(config, role) {
  return Object.fromEntries(ROLE_FIELDS.map((field) => [field, config[`${role}_${field}`]]));
}

/** Private credential store. Only redacted text and nonsecret receipts cross into views. */
export function createConfigStore(ctx, { onChange = () => {}, onError = () => {}, settings } = {}) {
  let config = defaultConfig();
  let pending = Promise.resolve();
  let disposed = false;
  let loadError = null;
  const eventSource = `oc-config-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const secrets = new Set();
  const remember = (candidate) => {
    for (const role of ROLES) {
      const key = candidate[`${role}_api_key`];
      if (typeof key === "string" && key) {
        secrets.add(key);
        secrets.add(encodeURIComponent(key));
        secrets.add(JSON.stringify(key).slice(1, -1));
      }
    }
  };
  const redact = (text) => {
    let clean = String(text);
    for (const key of [...secrets].sort((a, b) => b.length - a.length)) clean = clean.split(key).join("[REDACTED]");
    return clean;
  };
  const safeError = (error) => new Error(redact(error?.message ?? "配置操作失败"));
  function sanitize(value) {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
        redact(key), /(?:api[_-]?key|authorization|x-api-key)/i.test(key) ? "[REDACTED]" : sanitize(entry),
      ]));
    }
    return value;
  }
  function assertActive() {
    if (disposed) throw new Error("插件配置已释放。");
  }
  function enqueue(operation) {
    const run = async () => {
      assertActive();
      try { return await operation(); }
      catch (error) { throw safeError(error); }
    };
    const result = pending.then(run);
    pending = result.then(() => {}, (error) => { if (!disposed) onError(safeError(error)); });
    return result;
  }
  async function read() {
    if (settings) {
      let raw = await settings.read();
      if (raw === null) {
        const values = await Promise.all(CONFIG_FIELDS.map((field) => ctx.storage.get(`config.${field}`)));
        raw = Object.fromEntries(CONFIG_FIELDS.flatMap((field, i) => values[i] == null ? [] : [[field, values[i]]]));
        await settings.write(validate({ ...defaultConfig(), ...raw }));
      }
      remember(raw);
      const next = validate({ ...defaultConfig(), ...raw });
      await syncHostConfig(next);
      return { raw, next };
    }
    const values = await Promise.all(CONFIG_FIELDS.map((field) => ctx.storage.get(`config.${field}`)));
    assertActive();
    const raw = Object.fromEntries(CONFIG_FIELDS.map((field, index) => [field, values[index]]));
    remember(raw);
    const next = defaultConfig();
    for (const field of CONFIG_FIELDS) if (raw[field] != null) next[field] = raw[field];
    return { raw, next };
  }
  async function syncHostConfig(next) {
    const values = await Promise.all(CONFIG_FIELDS.map((field) => ctx.storage.get(`config.${field}`)));
    assertActive();
    const changed = CONFIG_FIELDS.filter((field, index) =>
      JSON.stringify(values[index] ?? null) !== JSON.stringify(next[field] ?? null));
    if (changed.length) await writeHostConfig(next, changed);
  }
  async function writeHostConfig(next, fields) {
    const values = await Promise.all(fields.map((field) => ctx.storage.get(`config.${field}`)));
    const previous = Object.fromEntries(fields.map((field, index) => [field, values[index]]));
    const written = [];
    try {
      for (const field of fields) {
        assertActive();
        written.push(field);
        await ctx.storage.set(`config.${field}`, next[field]);
      }
    } catch (error) {
      const rollback = await Promise.allSettled(written.map((field) => previous[field] == null
        ? ctx.storage.delete(`config.${field}`)
        : ctx.storage.set(`config.${field}`, previous[field])));
      const failed = rollback.filter((result) => result.status === "rejected").length;
      throw new Error(`宿主配置同步失败${failed ? `，${failed} 项回滚失败` : "，已回滚"}：${redact(error?.message ?? "存储错误")}`);
    }
    return async () => {
      const rollback = await Promise.allSettled(written.map((field) => previous[field] == null
        ? ctx.storage.delete(`config.${field}`)
        : ctx.storage.set(`config.${field}`, previous[field])));
      const failed = rollback.filter((result) => result.status === "rejected").length;
      if (failed) throw new Error(`宿主配置回滚失败，${failed} 项未能恢复。`);
    };
  }
  function commit(next) {
    assertActive();
    const changed = loadError !== null || JSON.stringify(config) !== JSON.stringify(next);
    config = next;
    loadError = null;
    remember(config);
    if (changed) onChange(engineOptions(config));
  }
  const refresh = () => {
    const result = enqueue(async () => {
      try {
        const next = validate((await read()).next);
        commit(next);
      }
      catch (error) { loadError = safeError(error); throw error; }
    });
    // Event emitters may ignore listener promises; ready still surfaces this failure.
    void result.catch(() => {});
    return result;
  };
  refresh();

  const api = {
    refresh,
    ownsEvent: (event) => event?.source === eventSource,
    async ready() {
      while (true) {
        const current = pending;
        await current;
        if (current === pending) { if (loadError) throw loadError; return; }
      }
    },
    role(role) { assertActive(); return structuredClone(roleConfig(config, role)); },
    get maxRounds() { return config.max_tool_rounds; },
    get engineOptions() { return engineOptions(config); },
    sanitize,
    async exportConfig() {
      await api.ready();
      assertActive();
      return redact(JSON.stringify({ ...config, planner_api_key: "", executor_api_key: "" }, null, 2));
    },
    async importConfig(text, { assertAllowed = () => {} } = {}) {
      if (typeof text !== "string") throw new TypeError("配置必须是 JSON 文本。");
      let patch;
      try { patch = JSON.parse(text); }
      catch { throw new TypeError("配置 JSON 格式不正确。"); }
      if (!object(patch) || !Object.keys(patch).length || Object.keys(patch).some((field) => !CONFIG_FIELDS.includes(field))) {
        throw new TypeError("配置必须是仅含 config.json 扁平字段的非空 JSON object。");
      }
      remember(patch);
      return enqueue(async () => {
        assertAllowed();
        const { raw, next: previous } = await read();
        assertAllowed();
        const next = { ...previous, ...patch };
        for (const role of ROLES) if (patch[`${role}_api_key`] === "") next[`${role}_api_key`] = previous[`${role}_api_key`];
        validate(next);
        const fields = Object.keys(patch).filter((field) => !(field.endsWith("_api_key") && patch[field] === ""));
        if (settings) {
          assertAllowed();
          const rollbackHost = await writeHostConfig(next, fields);
          try {
            await settings.write(next);
            commit(next);
          } catch (error) {
            try { await rollbackHost(); }
            catch (rollbackError) {
              throw new Error(`共享配置保存失败：${redact(error?.message ?? "文件写入错误")}；${redact(rollbackError.message)}`);
            }
            throw error;
          }
          await ctx.events.emit("plugin-config://changed", { pluginId: ctx.pluginId, source: eventSource });
          return { updatedFields: fields, message: "配置已保存，GUI 与 CLI 共用此设置。" };
        }
        const written = [];
        try {
          for (const field of fields) {
            assertActive();
            assertAllowed();
            written.push(field);
            await ctx.storage.set(`config.${field}`, next[field]);
          }
          assertActive();
          assertAllowed();
        } catch (error) {
          const rollback = await Promise.allSettled(written.map((field) => raw[field] == null
            ? ctx.storage.delete(`config.${field}`)
            : ctx.storage.set(`config.${field}`, raw[field])));
          const failed = rollback.filter((result) => result.status === "rejected").length;
          throw new Error(`配置保存失败${failed ? `，${failed} 项回滚失败，请检查宿主存储` : "，已回滚"}：${redact(error?.message ?? "宿主存储错误")}`);
        }
        commit(validate((await read()).next));
        try {
          await ctx.events.emit("plugin-config://changed", { pluginId: ctx.pluginId, source: eventSource });
        } catch (error) {
          throw new Error(`配置已保存，但宿主配置变更通知失败：${redact(error?.message ?? "事件发送错误")}`);
        }
        return { updatedFields: fields, message: "配置已导入；API Key 留空时保留已存值。" };
      });
    },
    dispose() { disposed = true; },
  };
  return api;
}
