// The server's tests: the test database recreated once (global-setup.ts), then every file under `bun test --parallel`,
// each in a process of its own as they were written for (a file's server, pool and module state are its own). Extra
// arguments go to `bun test`: a file or a name filter.
import { globalSetup, globalTeardown } from "./global-setup.ts";

/**
 * Workers at once: each file holds a pool of DB_POOL connections and a server; past six the local Postgres runs out of
 * connections (max_connections 100).
 */
const WORKERS = process.env.TEST_WORKERS ?? "6";

/** Stops a worker that has no test database (preload.ts). */
const GUARD = new URL("./preload.ts", import.meta.url).pathname;
/** Names a file stuck past the timeouts and where it waits (tools/test-watchdog). */
const WATCHDOG = new URL("../../../../tools/test-watchdog/src/watchdog.ts", import.meta.url).pathname;

await globalSetup();
let code = 1;
try {
  // The environment passed on explicitly: Bun.spawn's default is the one the process started with, without the
  // DATABASE_URL globalSetup set, and the workers would fall back to db.ts's default, the local working database.
  const proc = Bun.spawn(
    [
      process.execPath,
      "test",
      `--parallel=${WORKERS}`,
      "--timeout=60000",
      `--preload=${GUARD}`,
      `--preload=${WATCHDOG}`,
      ...process.argv.slice(2),
    ],
    {
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env },
    },
  );
  code = await proc.exited;
} finally {
  await globalTeardown();
}
process.exit(code);
