// db.ts on Bun.sql (RSVA-655): the two places where it would store or read values differently from what drizzle expects.
// The time zone is checked in a process of its own started in a zone ahead of UTC, where drizzle would label the UTC
// time with it; db.ts puts the process in UTC before anything reads a time.
import assert from "node:assert/strict";
import { test } from "bun:test";

const script = `
const { sql, schema } = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).pathname)});
const jsonb = schema.syncAction.data;
const [mapped] = await sql.unsafe("select jsonb_typeof($1::jsonb) as t", [jsonb.mapToDriverValue({ a: [1] })]);
const [cast] = await sql\`select jsonb_typeof(\${JSON.stringify({ a: 1 })}::text::jsonb) as t\`;
const [row] = await sql\`select '2026-01-02 03:04:05.678+00'::timestamptz as at\`;
console.log(JSON.stringify({ mapped: mapped.t, cast: cast.t, at: schema.issue.createdAt.mapFromDriverValue(row.at) }));
await sql.close({ timeout: 1 });
`;

test("jsonb is stored as objects and timestamps read in UTC", () => {
  const out = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, TZ: "Asia/Bangkok" } });
  assert.equal(out.exitCode, 0, out.stderr.toString());
  assert.deepEqual(JSON.parse(out.stdout.toString()), { mapped: "object", cast: "object", at: "2026-01-02 03:04:05.678+00" });
});
