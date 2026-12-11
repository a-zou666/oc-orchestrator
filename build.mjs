import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const outfile = resolve(root, "main.js");

const result = await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, "src/plugin/activate.js")],
  outfile,
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  legalComments: "none",
  metafile: true,
});

const outputPath = Object.keys(result.metafile.outputs).find((path) =>
  path.endsWith("main.js"),
);
if (!outputPath) {
  throw new Error("esbuild did not produce the main.js bundle");
}

const imports = result.metafile.outputs[outputPath].imports;
if (imports.length > 0) {
  const unresolved = imports.map(({ path }) => path).join(", ");
  throw new Error(`The plugin bundle must be self-contained; external imports remain: ${unresolved}`);
}

const bundle = result.outputFiles.find((file) => resolve(file.path) === outfile);
if (!bundle) {
  throw new Error("esbuild output does not match the requested main.js path");
}

if (process.argv.includes("--check")) {
  process.stdout.write(`Checked ${outfile}: ${bundle.contents.length} bytes, no external imports (no files written)\n`);
} else {
  await writeFile(outfile, bundle.contents);
  process.stdout.write(`Bundled ${outfile}\n`);
}
