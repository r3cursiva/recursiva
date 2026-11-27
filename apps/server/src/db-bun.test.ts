// db.ts under Bun (RSVA-655): Bun.sql instead of postgres.js, with the two places where it would store or read values
// differently. Runs only where Bun is installed: the tests themselves run on Node, so the check is a Bun child process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
const script = `
const { db, sql, schema, dbDriver } = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).pathname)});
const jsonb = schema.syncAction.data;
const [mapped] = await sql.unsafe("select jsonb_typeof($1::jsonb) as t", [jsonb.mapToDriverValue({ a: [1] })]);
const [cast] = await sql\`select jsonb_typeof(\${JSON.stringify({ a: 1 })}::text::jsonb) as t\`;
const [row] = await sql\`select '2026-01-02 03:04:05.678+00'::timestamptz as at\`;
console.log(JSON.stringify({ dbDriver, mapped: mapped.t, cast: cast.t, at: schema.issue.createdAt.mapFromDriverValue(row.at) }));
await sql.end({ timeout: 1 });
`;

test("under Bun the server's client is Bun.sql: jsonb is stored as objects and timestamps read in UTC", { skip: bun.status !== 0 && "bun is not installed" }, () => {
  // A zone ahead of UTC: drizzle would label the UTC time with it.
  const out = spawnSync("bun", ["-e", script], { encoding: "utf8", env: { ...process.env, TZ: "Asia/Bangkok" } });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { dbDriver: "bun-sql", mapped: "object", cast: "object", at: "2026-01-02 03:04:05.678+00" });
});
