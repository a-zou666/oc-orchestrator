import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createToolbox } from "./index.js";
import { bridgeRequest } from "./powershell.js";

const toolsDirectory = dirname(fileURLToPath(import.meta.url));

// A host-bridge substitute for tests only. Runtime code never imports Node APIs.
function testBridge(command, request) {
  assert.equal(command, "plugin_exec_run");
  assert.equal(request.bin, "powershell.exe");
  return new Promise((resolveResult, reject) => {
    const child = spawn(request.bin, request.args, {
      env: { ...process.env, ...request.env },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (value) => stdout.push(value));
    child.stderr.on("data", (value) => stderr.push(value));
    child.on("error", reject);
    child.on("close", (code) => resolveResult({
      code,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    }));
  });
}

test("Windows PowerShell bridge performs real file operations, rejects links and preserves command failures", {
  skip: process.platform !== "win32",
  timeout: 60000,
}, async () => {
  const fixture = mkdtempSync(join(tmpdir(), "oc-test-tools-"));
  const workspace = join(fixture, "workspace");
  const outside = join(fixture, "outside");
  mkdirSync(workspace);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "outside data");
  const toolbox = createToolbox({
    ctx: { bridge: { invoke: testBridge } },
    workspacePath: workspace,
    requestApproval: async () => true,
  });
  try {
    // Literal names/content must not be interpolated into executable PowerShell.
    const filename = "dir/name;literal.txt";
    const content = "第一行\nliteral $(Get-Location) and 'quotes'\n";
    const write = await toolbox.dispatch("executing", "write_file", { path: filename, content });
    assert.equal(write.written, true);
    assert.equal(readFileSync(join(workspace, filename), "utf8"), content);
    const read = await toolbox.dispatch("planning", "read_file", { path: filename });
    assert.equal(read.content, content);
    const listing = await toolbox.dispatch("planning", "list_dir", { path: "dir" });
    assert.equal(listing.entries[0].name, "name;literal.txt");
    const grep = await toolbox.dispatch("planning", "grep", { pattern: "literal" });
    assert.equal(grep.matches[0].line, 2);
    await assert.rejects(toolbox.dispatch("planning", "grep", { pattern: "[" }), /failed/);

    const largeContent = "中文💡".repeat(10000);
    await toolbox.dispatch("executing", "write_file", { path: "large.txt", content: largeContent });
    assert.equal((await toolbox.dispatch("planning", "read_file", { path: "large.txt" })).content, largeContent);

    const noGit = await toolbox.dispatch("executing", "git_diff", {});
    assert.equal(noGit.nonGit, true);
    assert.match(noGit.summary.message, /not inside a Git repository/);
    assert.equal(noGit.diff, "");

    const initialized = await toolbox.dispatch("executing", "run_command", {
      command: "git init --quiet; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git add -- 'dir/name;literal.txt'",
    });
    assert.equal(initialized.exitCode, 0);
    await toolbox.dispatch("executing", "write_file", { path: filename, content: content + "unstaged change\n" });
    const untrackedPath = "目录/新增 [special]; note.md";
    mkdirSync(join(workspace, "目录"));
    writeFileSync(join(workspace, untrackedPath), "未跟踪 Unicode 内容\nsecond line\n");
    writeFileSync(join(workspace, "binary.dat"), Buffer.from([0, 1, 2, 255, 10]));
    symlinkSync(outside, join(workspace, "escape"), "junction");
    const diff = await toolbox.dispatch("executing", "git_diff", {});
    assert.match(diff.staged, /new file mode/);
    assert.match(diff.unstaged, /\+unstaged change/);
    assert.equal(diff.nonGit, false);
    assert.equal(diff.includesUntracked, true);
    assert.match(diff.untracked, /未跟踪 Unicode 内容/);
    assert.match(diff.untracked, /Binary files/);
    assert.match(diff.untracked, /新增 \[special\]; note\.md/);
    assert.equal(diff.summary.stagedFiles, 1);
    assert.equal(diff.summary.unstagedFiles, 1);
    assert.ok(diff.summary.includedUntrackedFiles >= 2);
    assert.ok(diff.summary.binaryFiles >= 1);
    assert.ok(diff.summary.skippedLinkFiles >= 1);
    assert.equal(diff.diff.includes("secret"), false);
    assert.ok(diff.summary.previewBytes <= 150000);

    writeFileSync(join(workspace, "large-untracked.md"), "large preview line\n".repeat(12000));
    const boundedDiff = await toolbox.dispatch("executing", "git_diff", {});
    assert.equal(boundedDiff.truncated, true);
    assert.ok(Buffer.byteLength(boundedDiff.diff, "utf8") <= 150000);

    const failed = await toolbox.dispatch("executing", "run_command", { command: "Write-Output '编译失败'; exit 7" });
    assert.equal(failed.exitCode, 7);
    assert.match(failed.stdout, /编译失败/);
    const thrown = await toolbox.dispatch("executing", "run_command", { command: "throw 'intentional failure'" });
    assert.equal(thrown.exitCode, 1);
    assert.match(thrown.stderr, /intentional failure/);
    const timedOut = await toolbox.dispatch("executing", "run_command", { command: "Start-Sleep -Seconds 20", timeout_ms: 1000 });
    assert.equal(timedOut.exitCode, 124);
    assert.equal(timedOut.timedOut, true);

    await assert.rejects(toolbox.dispatch("planning", "read_file", { path: "escape/secret.txt" }), /reparse/);
    await assert.rejects(toolbox.dispatch("executing", "write_file", { path: "escape/secret.txt", content: "bad" }), /reparse/);
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "outside data");
    const afterLink = await toolbox.dispatch("planning", "grep", { pattern: "outside data" });
    assert.equal(afterLink.matches.length, 0);

    // Bypass JavaScript validation to exercise the independent script boundary.
    const forbidden = await testBridge("plugin_exec_run", bridgeRequest("planning", "write_file", workspace, {
      path: join(workspace, "denied.txt"), content: "denied",
    }));
    assert.equal(forbidden.code, 1);
    assert.match(forbidden.stderr, /Planner tool permission denied/);
    const escaped = await testBridge("plugin_exec_run", bridgeRequest("executing", "read_file", workspace, {
      path: join(outside, "secret.txt"),
    }));
    assert.equal(escaped.code, 1);
    assert.match(escaped.stderr, /escapes/);
  } finally {
    const absolute = resolve(fixture);
    assert.ok(absolute.startsWith(resolve(tmpdir()) + sep) && basename(absolute).startsWith("oc-test-tools-"));
    rmSync(absolute, { recursive: true, force: true });
  }
});
