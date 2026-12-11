import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const output = resolve(root, "dist", "oc-orchestrator");
const expectedParent = resolve(root, "dist");
if (dirname(output) !== expectedParent || !output.startsWith(root + "\\")) {
  throw new Error("Refusing to write plugin package outside this workspace.");
}
await mkdir(output, { recursive: true });
for (const name of ["manifest.json", "main.js", "styles.css", "config.json", "README.md", "DESIGN.md"]) {
  if (name !== "config.json") {
    await copyFile(resolve(root, name), resolve(output, name));
    continue;
  }
  const config = JSON.parse(await readFile(resolve(root, name), "utf8"));
  for (const role of ["planner", "executor"]) config[`${role}_api_key`] = "";
  await writeFile(resolve(output, name), JSON.stringify(config, null, 2) + "\n", "utf8");
}
process.stdout.write(`Packaged installable CC GUI plugin at ${output}\n`);
