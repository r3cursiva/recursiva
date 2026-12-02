import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "bun:test";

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
  const child = spawn(process.execPath, args, {
    cwd: dir,
    env: { ...process.env, TEST_STALL_S: "2" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((resolve) =>
    child.on("close", (status) => resolve({ status, out, seconds: (Date.now() - started) / 1000 })),
  );
}

describe.concurrent("the watchdog", () => {
  test("names a blocked event loop by its file and test, and the run ends", async () => {
    const r = await run("blocked", [`test("fine", () => {});\ntest("spins", () => {\n  while (true);\n});\n`]);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(
      /blocked\.test\.ts is stuck in its test number 2, the one after the last test reported, no new test for 2 s/,
    );
  });

  test("names promises that never yield to a timer", async () => {
    const r = await run("microtasks", [`test("awaits", async () => {\n  for (;;) await null;\n});\n`]);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/microtasks\.test\.ts is stuck in its test number 1/);
  });

  test("names a file that never reaches its first test", async () => {
    const r = await run("import", [
      `setInterval(() => {}, 1000);\nawait new Promise(() => {});\ntest("never", () => {});\n`,
    ]);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/import\.test\.ts is stuck before its first test/);
  });

  test("lets a file of slow tests live as long as new ones start", async () => {
    const slow = (n: number) => `test("slow ${n}", () => new Promise((r) => setTimeout(r, 600)));\n`;
    const r = await run("slow", [[1, 2, 3, 4, 5].map(slow).join("")]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/test watchdog/);
    expect(r.seconds > 2, "longer than the limit").toBeTruthy();
  });

  test("watches each file on its own: a finished file's watchdog does not end a later one", async () => {
    const slow = (n: number) => `test("later ${n}", () => new Promise((r) => setTimeout(r, 600)));\n`;
    const r = await run("files", [`test("quick", () => {});\n`, [1, 2, 3, 4, 5].map(slow).join("")]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/test watchdog/);
  });

  test("ends a stuck --parallel worker whose runner died, though its stderr then leads nowhere", async () => {
    // A worker's stdio is a socket to the runner: with the runner gone, writing the line fails, and a watchdog that
    // killed only after a successful write left the worker spinning for good.
    const pidFile = join(dir, "orphan.pid");
    const stuck = join(dir, "orphan.test.ts");
    const fine = join(dir, "orphan1.test.ts");
    writeFileSync(
      stuck,
      `import { writeFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("spins", () => {\n  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n  while (true);\n});\n`,
    );
    writeFileSync(fine, `import { test } from "bun:test";\ntest("fine", () => {});\n`);
    const args = ["test", "--isolate", "--parallel=2", "--parallel-delay=0", `--preload=${watchdog}`, stuck, fine];
    const runner = spawn(process.execPath, args, {
      cwd: dir,
      env: { ...process.env, TEST_STALL_S: "2" },
      stdio: "ignore",
    });
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      await Bun.sleep(100);
      pid = Number(
        await Bun.file(pidFile)
          .text()
          .catch(() => "0"),
      );
    }
    expect(pid, "the stuck test started").toBeTruthy();
    runner.kill("SIGKILL");
    try {
      for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(100);
      expect(alive(pid), "the worker is gone within 10 s").toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  test("names the stuck file under --parallel too", async () => {
    const r = await run(
      "parallel",
      [`test("fine", () => {});\n`, `test("spins", () => {\n  while (true);\n});\n`],
      ["--parallel=2", "--parallel-delay=0"],
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/parallel1\.test\.ts is stuck in its test number 1/);
  });
});
