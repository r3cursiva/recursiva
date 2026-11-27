// A test worker refuses to start without a test database (preload.ts): it never falls back to the working one.
import assert from "node:assert/strict";
import { test } from "bun:test";

const preload = new URL("./preload.ts", import.meta.url).pathname;
const start = (databaseUrl: string | undefined) => {
  const { DATABASE_URL: _, ...env } = process.env;
  return Bun.spawnSync([process.execPath, "--preload", preload, "-e", "console.log('started')"], { env: databaseUrl ? { ...env, DATABASE_URL: databaseUrl } : env });
};

test("a worker without DATABASE_URL, or with one not ending in _test, stops before any test file runs", () => {
  for (const url of [undefined, "postgres://rsva:rsva@127.0.0.1:5438/rsva"]) {
    const r = start(url);
    assert.notEqual(r.exitCode, 0, String(url));
    assert.match(r.stderr.toString(), /refusing to run server tests/);
    assert.doesNotMatch(r.stdout.toString(), /started/);
  }
  const ok = start("postgres://rsva:rsva@127.0.0.1:5438/rsva_x_test");
  assert.equal(ok.exitCode, 0, ok.stderr.toString());
  assert.match(ok.stdout.toString(), /started/);
});
