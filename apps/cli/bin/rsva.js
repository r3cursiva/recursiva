#!/usr/bin/env bun
// `rsva` (src/main.ts). A launcher at the path people link to (~/.local/bin/rsva): Bun runs the TypeScript as it is, with
// no build step. `bun run build` makes the same CLI one file instead, dist/rsva (`bun build --compile --bytecode`): 91 MB,
// about half the start time and three quarters of the memory, rebuilt by the post-merge hook once it exists (RSVA-654).
await import("../src/main.ts");
