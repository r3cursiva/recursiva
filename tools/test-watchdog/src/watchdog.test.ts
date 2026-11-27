import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "bun:test";

const watchdog = fileURLToPath(new URL("./watchdog.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "test-watchdog-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Run {
  /** The runner's exit code, or null when a signal ended it. */
  status: number | null;
  out: string;
  seconds: number;
}

/** The real runner with the flags of the packages' scripts, as a run of its own on test files written here. */
function run(name: string, sources: string[], extra: string[] = []): Promise<Run> {
  const files = sources.map((source, i) => {
    const file = join(dir, `${name}${i || ""}.test.ts`);
    writeFileSync(file, `import { test } from "bun:test";\n${source}`);
    return file;
  });
  const started = Date.now();
  const args = ["test", "--isolate", "--timeout=60000", `--preload=${watchdog}`, ...extra, ...files];
  const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, TEST_STALL_S: "2" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, out, seconds: (Date.now() - started) / 1000 })));
}

describe.concurrent("the watchdog", () => {
  test("names a blocked event loop by its file and test, and the run ends", async () => {
    const r = await run("blocked", [`test("fine", () => {});\ntest("spins", () => {\n  while (true);\n});\n`]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /blocked\.test\.ts is stuck in its test number 2, the one after the last test reported, no new test for 2 s/);
  });

  test("names promises that never yield to a timer", async () => {
    const r = await run("microtasks", [`test("awaits", async () => {\n  for (;;) await null;\n});\n`]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /microtasks\.test\.ts is stuck in its test number 1/);
  });

  test("names a file that never reaches its first test", async () => {
    const r = await run("import", [`setInterval(() => {}, 1000);\nawait new Promise(() => {});\ntest("never", () => {});\n`]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /import\.test\.ts is stuck before its first test/);
  });

  test("lets a file of slow tests live as long as new ones start", async () => {
    const slow = (n: number) => `test("slow ${n}", () => new Promise((r) => setTimeout(r, 600)));\n`;
    const r = await run("slow", [[1, 2, 3, 4, 5].map(slow).join("")]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /test watchdog/);
    assert.ok(r.seconds > 2, "longer than the limit");
  });

  test("watches each file on its own: a finished file's watchdog does not end a later one", async () => {
    const slow = (n: number) => `test("later ${n}", () => new Promise((r) => setTimeout(r, 600)));\n`;
    const r = await run("files", [`test("quick", () => {});\n`, [1, 2, 3, 4, 5].map(slow).join("")]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /test watchdog/);
  });

  test("names the stuck file under --parallel too", async () => {
    const r = await run("parallel", [`test("fine", () => {});\n`, `test("spins", () => {\n  while (true);\n});\n`], ["--parallel=2", "--parallel-delay=0"]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /parallel1\.test\.ts is stuck in its test number 1/);
  });
});
