#!/usr/bin/env bun
// `rsva` (src/main.ts). A launcher at the path people link to (~/.local/bin/rsva): Bun runs the TypeScript as it is, with
// no build step and no cache to turn on. Measured 2026-11-27 (`rsva --help`, hyperfine, 30 runs): 15 ms and 30 MiB, against
// 32 ms and 60 MiB on Node with its compile cache. A `bun build --compile --bytecode` binary starts in 9 ms but is 91 MB
// and needs a build after every pull: not worth 6 ms (RSVA-663).
await import("../src/main.ts");
