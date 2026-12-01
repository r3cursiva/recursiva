// The public demo (demo.ts): the instance seeds Lumen itself, lets a visitor in with no sign-up and takes no files.
// The mode is read when the modules load, so they are loaded after it is set.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { DEMO } from "@rsva/protocol";

process.env.RSVA_DEMO = "on";
const { sql } = await import("../db.ts");
const { buildApp } = await import("../app.ts");
const { checkDemo, keepDemoDay, seedDemo } = await import("./demo.ts");
const { importFixture, request } = await import("../test/helpers.ts");
const { serve } = await import("../http/serve.ts");
const { takeWrite } = await import("../sync/limits.ts");

const server = serve(buildApp({ logLevel: "warn", mailer: async () => {} }), { port: 0, host: "127.0.0.1" });
afterAll(() => server.close());
const inject = (o: Parameters<typeof request>[1]) => request(server.url, o);

const lumen = async () => (await sql<{ id: string }[]>`select id from workspace where slug = ${DEMO.slug}`)[0]!.id;
const count = async (q: Promise<{ n: number }[]>) => (await q)[0]!.n;

test("a demo instance seeds Lumen once: cycles under way, finished issues, delegations and the agents' questions", async () => {
  expect(await seedDemo(server.url)).toBe(true);
  expect(await seedDemo(server.url), "a second start finds it").toBe(false);
  const ws = await lumen();
  expect(
    await count(
      sql`select count(*)::int as n from cycle c join project p on p.id = c.project_id where p.workspace_id = ${ws}`,
    ),
  ).toBe(4);
  expect(
    await count(sql`select count(*)::int as n from issue where workspace_id = ${ws} and delegate_id is not null`),
  ).toBe(7);
  // The burn-up has a past: the finished issues are dated over the last days, not all today.
  const days = await count(
    sql`select count(distinct completed_at::date)::int as n from issue where workspace_id = ${ws} and completed_at > now() - interval '6 days'`,
  );
  expect(days >= 4, `finished on ${days} days`).toBeTruthy();
  const asks = await count(
    sql`select count(*)::int as n from comment c join "user" u on u.id = c.author_id where c.workspace_id = ${ws} and u.email = 'atlas@example.com' and c.body like '%mention:%'`,
  );
  expect(asks).toBe(2);
  expect(
    await count(sql`select count(*)::int as n from api_token where workspace_id = ${ws} and revoked_at is null`),
    "the seed's tokens are revoked",
  ).toBe(0);
});

test("a visitor walks in with no sign-up, as a member of their own, and may upload nothing", async () => {
  await seedDemo(server.url);
  expect((await inject({ method: "GET", url: "/auth/demo" })).json()).toStrictEqual({ workspace: DEMO.slug });
  const r = await inject({ method: "POST", url: "/auth/demo", payload: {} });
  expect(r.statusCode, r.body).toBe(200);
  const me = r.json<{ user: { id: string; email: string; name: string }; mayCreateWorkspaces: boolean }>();
  expect(me.user.email.endsWith(`@${DEMO.emailDomain}`)).toBeTruthy();
  expect(me.user.name).toMatch(/^Visitor \d{4}$/);
  expect(me.mayCreateWorkspaces).toBe(false);
  const [m] = await sql<
    { role: string }[]
  >`select role from member where user_id = ${me.user.id} and workspace_id = ${await lumen()}`;
  expect(m?.role).toBe("member");
  const cookie = r.cookies.map((c) => c.split(";")[0]).join("; ");
  const bytes = Buffer.from("hello");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const up = await inject({
    method: "PUT",
    url: `/files/${DEMO.slug}/${sha}`,
    headers: { cookie, origin: "http://localhost", "content-type": "text/plain" },
    payload: bytes,
  });
  expect(up.json<{ message: string }>().message, up.body).toMatch(/in the demo/);
  const pic = await inject({
    method: "PUT",
    url: "/auth/me/picture",
    headers: { cookie, origin: "http://localhost", "content-type": "image/png" },
    payload: bytes,
  });
  expect(pic.json<{ message: string }>().message, pic.body).toMatch(/in the demo/);
});

test("the day is kept before the reset: who walked in, how many changed something, and how many changes", async () => {
  await seedDemo(server.url);
  const enter = async () => {
    const r = await inject({ method: "POST", url: "/auth/demo", payload: {} });
    return r.cookies.map((c) => c.split(";")[0]).join("; ");
  };
  const busy = await enter();
  await enter(); // walks in and does nothing
  const change = await inject({
    method: "PATCH",
    url: `/api/v1/workspaces/${DEMO.slug}/issues/WEB-4`,
    headers: { cookie: busy, origin: "http://localhost" },
    payload: { title: "Changed by a visitor" },
  });
  expect(change.statusCode, change.body).toBe(200);
  const dir = mkdtempSync(join(tmpdir(), "rsva-demo-"));
  const logged: object[] = [];
  await keepDemoDay(dir, { info: (o) => logged.push(o) });
  const day = JSON.parse(readFileSync(join(dir, "demo-days.jsonl"), "utf8").trim()) as {
    visitors: number;
    active: number;
    changes: number;
    since: string;
  };
  expect(day.visitors >= 2, `${day.visitors} visitors`).toBeTruthy();
  expect(day.active, "only the one who changed something").toBe(1);
  expect(day.changes).toBe(1);
  expect(Date.parse(day.since) <= Date.now()).toBeTruthy();
  expect(logged).toStrictEqual([day]);
});

test("the demo refuses a database with anything else in it, and mail or Telegram set up", async () => {
  await importFixture();
  await expect(checkDemo({})).rejects.toThrow(/a database of its own/);
  await expect(checkDemo({ RESEND_API_KEY: "re_x" })).rejects.toThrow(/sends no mail/);
  await expect(checkDemo({ TELEGRAM_BOT_TOKEN: "1:x" })).rejects.toThrow(/sends no messages/);
});

test("in the demo email sign-in is off: its codes would be in the log", async () => {
  for (const url of ["/auth/code", "/auth/verify", "/auth/link"]) {
    const r = await inject({
      method: "POST",
      url,
      payload: { email: "maya@example.com", code: "123456", secret: "x".repeat(43) },
    });
    expect(r.statusCode, `${url}: ${r.body}`).toBe(404);
  }
});

test("a visitor writes 512 KiB a minute, and all visitors together 2 MiB: a flood fills the demo, not the disk", async () => {
  const KiB = 1024;
  expect(takeWrite("visitor-a", 1, 600 * KiB), "over a visitor's minute at once").toBe(false);
  expect(takeWrite("visitor-a", 1, 400 * KiB)).toBe(true);
  expect(takeWrite("visitor-a", 1, 200 * KiB), "the visitor's minute is spent").toBe(false);
  // New visitors, as a script that walks in again and again: the demo's minute runs out after four more.
  let passed = 0;
  for (let i = 0; i < 10; i++) if (takeWrite(`visitor-${i}`, 1, 400 * KiB)) passed++;
  expect(passed <= 4, `${passed} visitors wrote 400 KiB each`).toBeTruthy();
});
