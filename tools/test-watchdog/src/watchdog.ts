// Preloaded into every test run (--preload in each package's `test` script, with --isolate). `bun test --timeout` names
// a test stuck on a promise, but a blocked event loop, promises that never yield to a timer and a file that never
// reaches its first test run for ever and print nothing (PLNR-166). A worker thread is not blocked by any of that.
//
// --isolate makes Bun run this file again for each test file, with Bun.main naming it, and stop the worker with the
// file: one watchdog per file (watchdog.test.ts checks that a finished file's watchdog does not end the next one). Bun gives a hook neither the test's name nor a way to pause the main thread for its stack
// (node:inspector needs an open inspector), so the watchdog names the file and the test's number: Bun's report has
// printed the tests before it.
import { beforeEach } from "bun:test";

/** Past the 60 s of --timeout, which speaks first whenever it can. Seconds counted here stop while the machine sleeps. */
const LIMIT_S = Number(process.env.TEST_STALL_S ?? 90);
/** Ends the watchdog worker's argv, before the file it watches: what tells it from a worker a test starts. */
const MARK = "--test-watchdog";

function watch(file: string): void {
  let started = 0;
  let quiet = 0;
  addEventListener("message", () => {
    started++;
    quiet = 0;
  });
  setInterval(() => {
    if (++quiet !== LIMIT_S) return;
    const where =
      started === 0 ? "before its first test" : `in its test number ${started}, the one after the last test reported`;
    // Not console.error: a worker's console goes through the main thread, the one that is stuck. Bun.write is this
    // thread's own, so the kill waits for it, and comes when the write fails too: under --parallel stderr is a socket
    // to the runner, and a runner that died takes it along (watchdog.test.ts).
    void Bun.write(Bun.stderr, `\ntest watchdog: ${file} is stuck ${where}, no new test for ${LIMIT_S} s\n`).finally(
      () => process.kill(process.pid, "SIGKILL"),
    );
  }, 1000);
}

const [mark, file] = Bun.argv.slice(-2);
if (!Bun.isMainThread) {
  if (mark === MARK && file) watch(file);
} else {
  const watchdog = new Worker(new URL(import.meta.url), { argv: [MARK, Bun.main] });
  watchdog.unref();
  beforeEach(() => watchdog.postMessage(null));
}
