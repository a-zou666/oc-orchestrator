import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const runFile = promisify(execFile);
export const settingsPath = () => process.env.OC_SETTINGS_PATH || join(homedir(), ".oc-orchestrator", "settings.json");

export function createNodeHost({ path = settingsPath(), run = runFile, fetcher = fetch } = {}) {
  const listeners = new Map();
  let writes = Promise.resolve();
  async function read() {
    const config = JSON.parse(await readFile(path, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new TypeError("共享设置必须是 JSON object。");
    return config;
  }
  async function update(key, value, remove = false) {
    const next = writes.then(async () => {
      const config = await read();
      const field = key.replace(/^config\./, "");
      if (remove) delete config[field]; else config[field] = value;
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
      }
    });
    writes = next.catch(() => {});
    return next;
  }
  return {
    pluginId: "oc-orchestrator",
    storage: {
      async get(key) { return (await read())[key.replace(/^config\./, "")]; },
      set: (key, value) => update(key, value),
      delete: (key) => update(key, undefined, true),
    },
    events: {
      on(name, listener) {
        const set = listeners.get(name) ?? new Set(); set.add(listener); listeners.set(name, set);
        return () => set.delete(listener);
      },
      async emit(name, value) { await Promise.all([...(listeners.get(name) ?? [])].map((listener) => listener(value))); },
    },
    bridge: {
      async invoke(command, spec) {
        if (command === "plugin_http_request") {
          const response = await fetcher(spec.url, { method: spec.method, headers: spec.headers, body: spec.body, signal: spec.signal });
          return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
        }
        if (command !== "plugin_exec_run") throw new Error(`Unsupported bridge command: ${command}`);
        try {
          const pending = run(spec.bin, spec.args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, shell: false, windowsHide: true,
            timeout: spec.timeoutMs ?? 300000, maxBuffer: 32 * 1024 * 1024, signal: spec.signal });
          pending.child?.stdin?.end();
          const result = await pending;
          return { code: 0, stdout: result.stdout, stderr: result.stderr };
        } catch (error) {
          return { code: Number.isInteger(error.code) ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message };
        }
      },
    },
  };
}
