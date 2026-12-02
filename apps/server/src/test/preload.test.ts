// A test worker refuses to start without a test database (preload.ts): it never falls back to the working one.
import { expect, test } from "bun:test";

const preload = new URL("./preload.ts", import.meta.url).pathname;
const start = (databaseUrl: string | undefined) => {
  const { DATABASE_URL: _, ...env } = process.env;
  return Bun.spawnSync([process.execPath, "--preload", preload, "-e", "console.log('started')"], {
    env: databaseUrl ? { ...env, DATABASE_URL: databaseUrl } : env,
  });
};

test("a worker without DATABASE_URL, or with one not ending in _test, stops before any test file runs", () => {
  for (const url of [undefined, "postgres://rsva:rsva@127.0.0.1:5438/rsva"]) {
    const r = start(url);
    expect(r.exitCode, String(url)).not.toBe(0);
    expect(r.stderr.toString()).toMatch(/refusing to run server tests/);
    expect(r.stdout.toString()).not.toMatch(/started/);
  }
  const ok = start("postgres://rsva:rsva@127.0.0.1:5438/rsva_x_test");
  expect(ok.exitCode, ok.stderr.toString()).toBe(0);
  expect(ok.stdout.toString()).toMatch(/started/);
});
