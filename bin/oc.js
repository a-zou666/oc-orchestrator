#!/usr/bin/env node
import { resolve } from "node:path";
import { watchFile, unwatchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createRuntime } from "../src/plugin/runtime.js";
import { createNodeHost, settingsPath } from "./host.js";
import { renderStatus } from "./status.js";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("npm run cli -- [--status] [--workspace PATH] [--prompt TASK] [--yes]\n共享设置: ~/.oc-orchestrator/settings.json (OC_SETTINGS_PATH 可覆盖)\n--status 仅显示设置与初始状态；--yes 明确自动批准本次任务的 OC 操作。CLI 内部工具使用 CLI 自身权限。");
} else {
  let runtime, controller, rl;
  const path = settingsPath();
  let latest = "", approvalQueue = Promise.resolve();
  try {
    for (let i = 0; i < args.length; i++) {
      if (["--status", "--yes"].includes(args[i])) continue;
      if (["--workspace", "--prompt"].includes(args[i])) { i++; continue; }
      throw new Error(`未知参数 ${args[i]}；使用 --help 查看用法。`);
    }
    const valueOf = (flag) => { const i = args.indexOf(flag); if (i < 0) return undefined; if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${flag} 缺少参数。`); return args[i + 1]; };
    await readFile(path, "utf8");
    const ctx = createNodeHost({ path });
    runtime = createRuntime(ctx);
    controller = runtime.createController({ workspacePath: resolve(valueOf("--workspace") || process.cwd()) });
    await controller.ready();
    const show = (state) => {
      const text = renderStatus(state);
      if (text !== latest) { latest = text; stdout.write(`${stdout.isTTY ? "\x1b[2J\x1b[H" : ""}${text}\n`); }
    };
    console.log(`共享设置: ${path}`);
    show(controller.engine.snapshot());
    if (!args.includes("--status")) {
      if (stdin.isTTY) rl = createInterface({ input: stdin, output: stdout });
      const requested = new Set();
      controller.engine.subscribe((state) => {
        show(state);
        const operation = state.pendingApproval;
        const plan = state.pendingPlanApproval;
        const pending = operation || plan;
        if (!pending || requested.has(pending.id)) return;
        requested.add(pending.id);
        approvalQueue = approvalQueue.then(async () => {
          const question = operation ? `批准 ${operation.name} ${JSON.stringify(operation.input)}? [y/N] ` : `批准计划 ${state.artifact?.summary ?? ""}? [y/N] `;
          const approved = args.includes("--yes") || (rl ? /^y(es)?$/i.test((await rl.question(question)).trim()) : false);
          if (operation) controller.engine.approve(pending.id, approved); else controller.approvePlan(pending.id, approved);
        }).catch((error) => { console.error(error.message); controller.engine.cancel(); });
      });
      watchFile(path, { interval: 1000 }, (current, previous) => {
        if (current.mtimeMs !== previous.mtimeMs) void ctx.events.emit("plugin-config://changed", { pluginId: ctx.pluginId, source: "cli-file-watch" }).catch((error) => console.error(`配置同步失败: ${error.message}`));
      });
      process.once("SIGINT", () => { controller.engine.cancel(); rl?.close(); process.exitCode = 130; });
      const submit = async (task) => { const result = await controller.engine.submit(task); if (result.answer) console.log(result.answer); if (result.error) { console.error(result.error.message); process.exitCode = 1; } };
      const task = valueOf("--prompt");
      if (task) await submit(task);
      else if (rl) {
        while (!rl.closed) {
          const task = await rl.question("\nOC 任务 (/compact 压缩，/quit 退出): ");
          if (task.trim() === "/quit") break;
          if (task.trim() === "/compact") { await controller.compress(); show(controller.engine.snapshot()); continue; }
          if (task.trim()) await submit(task);
        }
      } else throw new Error("非交互终端请提供 --prompt TASK 或 --status。");
      await approvalQueue;
    }
  } catch (error) {
    console.error(error.code === "ENOENT" ? `未找到共享设置 ${path}；请先在 GUI 保存设置。` : error.message);
    process.exitCode = 1;
  } finally {
    unwatchFile(path); rl?.close(); controller?.dispose(); runtime?.dispose();
  }
}
