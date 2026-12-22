// Production build: the server and its dependencies in one ES module for Bun, dist/main.js (Bun.build).
//
// One file starts faster and uses less memory than src/main.ts with its several hundred files (measured on Node,
// docs/research/server-memory-2026-10-27.md). dist/ sits at the same depth as src/, so the relative paths to the
// migrations and to the web build resolve the same way from both. The CLIs a deployed server needs (sign-in tokens and
// sessions, import, …) are bundled beside it as dist/<name>-cli.js: the image has no node_modules.
import { readdirSync } from "node:fs";

const started = performance.now();
const src = new URL("src/", import.meta.url).pathname;
const outdir = new URL("dist", import.meta.url).pathname;
const common = {
  outdir,
  target: "bun",
  format: "esm",
  minify: { syntax: true },
  sourcemap: "none",
  throw: true,
} as const;

const main = await Bun.build({ ...common, entrypoints: [`${src}main.ts`], metafile: true });
const clis = readdirSync(`${src}cli`).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
await Bun.build({ ...common, entrypoints: clis.map((f) => `${src}cli/${f}`), naming: "[name]-cli.[ext]" });

const out = main.outputs.find((o) => o.path.endsWith("main.js"))!;
const modules = Object.keys(main.metafile?.inputs ?? {}).length;
console.log(
  `dist/main.js: ${(out.size / 1024).toFixed(0)} KB, ${modules} modules, ${Math.round(performance.now() - started)} ms (with ${clis.length} CLIs)`,
);
