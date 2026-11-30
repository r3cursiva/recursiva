#!/usr/bin/env bun
// `rsva` (src/main.ts). A launcher at the path people link to (~/.local/bin/rsva): Bun runs the TypeScript as it is, with
// no build step. `bun run --filter @rsva/cli binary` makes the same CLI one file instead, dist/rsva (`bun build --compile
// --bytecode`): 91 MB, about half the start time and three quarters of the memory. Not part of `bun run build`, so a
// clone or worktree does not carry 91 MB it never runs; rebuild it after a pull by the same command (RSVA-654).
await import("../src/main.ts");
