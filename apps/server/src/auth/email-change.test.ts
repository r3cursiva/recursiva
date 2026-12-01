import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DeltaFrame, TerminalCode } from "@rsva/protocol";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema, sql } from "../db.ts";
import {
  addMember,
  agedSession,
  asToken,
  asUser,
  Client,
  delay,
  fetchAs,
  importFixture,
  startServer,
  type Fixture,
} from "../test/helpers.ts";
import type { Mail } from "./mail.ts";
import { sha256 } from "./secret.ts";
import { setTokenGrants } from "./tokens.ts";

const { invite, user } = schema;

const mails: Mail[] = [];
let server: Awaited<ReturnType<typeof startServer>>;
let a: Fixture;
let b: Fixture;
beforeAll(async () => {
  [server, a, b] = await Promise.all([
    startServer({ mailer: async (m) => void mails.push(m) }),
    importFixture(),
    importFixture(),
  ]);
});
afterAll(() => server.close());

const post = (headers: Record<string, string>, path: string, body: unknown) =>
  fetchAs(headers)(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1" },
    body: JSON.stringify(body),
  });
const error = async (r: Response) => ((await r.json()) as { error: string }).error;
const newAddress = () => `new-${randomUUID().slice(0, 8)}@example.test`;

/** The mail to this address whose subject matches, waiting for it: mail goes out after the answer. */
async function mailTo(to: string, subject: RegExp): Promise<Mail> {
  for (let i = 0; i < 100; i++) {
    const m = mails.findLast((x) => x.to === to && subject.test(x.subject));
    if (m) return m;
    await delay(20);
  }
  throw new Error(`no mail to ${to} matching ${subject}`);
}
const codeIn = (m: Mail) => /code: (\d{6})/.exec(m.text)![1]!;
const revertIn = (m: Mail) => new URLSearchParams(/#(email-revert=[^\s]+)/.exec(m.text)![1]!).get("email-revert")!;

/** A member of both workspaces, signed in just now. */
async function person() {
  const p = await addMember(a.workspaceId, "member");
  await db.insert(schema.member).values({ workspaceId: b.workspaceId, userId: p.id, role: "member" });
  return { ...p, headers: await asUser(p.id) };
}

async function emailOf(id: string): Promise<string> {
  return (await db.select({ email: user.email }).from(user).where(eq(user.id, id)))[0]!.email;
}

/** Asks for the change and types the code; returns the mail to the old address. */
async function change(p: { email: string; headers: Record<string, string> }, to: string): Promise<Mail> {
  expect((await post(p.headers, "/auth/email", { email: to })).status).toBe(204);
  const r = await post(p.headers, "/auth/email/confirm", {
    code: codeIn(await mailTo(to.toLowerCase(), /confirms your new recursiva email/)),
  });
  expect(r.status).toBe(200);
  return mailTo(p.email, /email was changed$/);
}

test("only a fresh session asks for a change; a token, a stale session and the same address are refused", async () => {
  const p = await person();
  expect((await post(await asToken(a.workspaceId, p.id), "/auth/email", { email: newAddress() })).status).toBe(403);
  expect((await post({}, "/auth/email", { email: newAddress() })).status).toBe(401);
  expect(await error(await post(p.headers, "/auth/email", { email: ` ${p.email.toUpperCase()} ` }))).toBe("same_email");
  const stale = await post(await agedSession(p.headers), "/auth/email", { email: newAddress() });
  expect(stale.status).toBe(403);
  expect(await error(stale)).toBe("reauth_required");
});

test("the code to the new address changes it in every workspace, live, and the old one hears of it", async () => {
  const p = await person();
  const to = newAddress();
  const [ca, cb] = await Promise.all([
    (await Client.open(server.url, await asUser(a.ownerId))).subscribe(a),
    (await Client.open(server.url, await asUser(b.ownerId))).subscribe(b),
  ]);
  const changed = (f: { t: string }) =>
    f.t === "d" && (f as DeltaFrame).a.some((x) => x.m === "User" && x.mid === p.id && x.d?.email === to);
  const seen = [ca.next(changed), cb.next(changed)];

  expect((await post(p.headers, "/auth/email", { email: to.toUpperCase() })).status).toBe(204);
  const code = codeIn(await mailTo(to, /confirms your new recursiva email/));
  expect(
    await error(await post(p.headers, "/auth/email/confirm", { code: code === "000000" ? "000001" : "000000" })),
  ).toBe("invalid_code");
  expect(await emailOf(p.id)).toBe(p.email);

  const r = await post(p.headers, "/auth/email/confirm", { code });
  expect(r.status).toBe(200);
  expect(((await r.json()) as { user: { email: string } }).user.email).toBe(to);
  await Promise.all(seen);
  expect(await emailOf(p.id)).toBe(to);
  const notice = await mailTo(p.email, /email was changed$/);
  expect(notice.text).toMatch(new RegExp(`to ${to}`));
  expect(revertIn(notice)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // The code is used up, and the session that made the change goes on.
  expect(await error(await post(p.headers, "/auth/email/confirm", { code }))).toBe("expired_code");
  expect((await fetchAs(p.headers)(`${server.url}/auth/me`)).status).toBe(200);
  ca.close();
  cb.close();
});

test("an address with an account gets a notice instead of a code, and the answer is the same", async () => {
  const p = await person();
  const other = await addMember(a.workspaceId, "member");
  const r = await post(p.headers, "/auth/email", { email: other.email });
  expect(r.status).toBe(204);
  const notice = await mailTo(other.email, /was not changed/);
  expect(notice.text).not.toMatch(/\d{6}/);
  expect(notice.text).not.toMatch(new RegExp(p.email));
  for (const code of ["000000", "123456"])
    expect(await error(await post(p.headers, "/auth/email/confirm", { code }))).toBe("invalid_code");
  expect(await emailOf(p.id)).toBe(p.email);
});

test("five wrong codes end the change", async () => {
  const p = await person();
  const to = newAddress();
  await post(p.headers, "/auth/email", { email: to });
  const code = codeIn(await mailTo(to, /confirms/));
  const wrong = code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++)
    expect(await error(await post(p.headers, "/auth/email/confirm", { code: wrong }))).toBe("invalid_code");
  expect(await error(await post(p.headers, "/auth/email/confirm", { code }))).toBe("expired_code");
  expect(await emailOf(p.id)).toBe(p.email);
});

test("open invites move to the new address; one the new address has already stays", async () => {
  const p = await addMember(a.workspaceId, "member");
  const headers = await asUser(p.id);
  const to = newAddress();
  const third = await importFixture();
  const row = (workspaceId: string, email: string) => ({
    workspaceId,
    email,
    role: "member",
    hash: randomUUID(),
    invitedById: a.ownerId,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await db
    .insert(invite)
    .values([row(b.workspaceId, p.email), row(third.workspaceId, p.email), row(third.workspaceId, to)]);

  await change({ email: p.email, headers }, to);
  const open = await db
    .select({ ws: invite.workspaceId, email: invite.email })
    .from(invite)
    .where(and(eq(invite.email, to), isNull(invite.revokedAt), isNull(invite.acceptedAt)));
  expect(open.map((i) => i.ws).sort()).toStrictEqual([b.workspaceId, third.workspaceId].sort());
  const left = await db
    .select({ id: invite.id })
    .from(invite)
    .where(and(eq(invite.email, p.email), isNull(invite.revokedAt)));
  expect(left.length).toBe(0);
});

test("the link back restores the old address, ends every session, and voids later links", async () => {
  const p = await person();
  const mid = newAddress();
  const last = newAddress();
  const first = revertIn(await change(p, mid));
  // A second change: its link goes to `mid`.
  const second = revertIn(await change({ email: mid, headers: p.headers }, last));
  const elsewhere = await asUser(p.id);
  // A terminal code the thief keeps unused: no session left to show it, so it no longer works (RSVA-598).
  const { code } = (await (await post(p.headers, "/auth/terminal/code", {})).json()) as TerminalCode;

  const r = await post({}, "/auth/email/revert", { secret: first });
  expect(r.status).toBe(200);
  expect(await r.json()).toStrictEqual({ email: p.email, removed: { passkeys: 0, tokens: 0, telegram: 0 } });
  expect(await emailOf(p.id)).toBe(p.email);
  for (const h of [p.headers, elsewhere]) expect((await fetchAs(h)(`${server.url}/auth/me`)).status).toBe(401);
  expect(await error(await post({}, "/auth/terminal", { code }))).toBe("invalid_code");
  await mailTo(last, /changed back/);

  expect(await error(await post({}, "/auth/email/revert", { secret: first }))).toBe("invalid_link");
  expect(await error(await post({}, "/auth/email/revert", { secret: second }))).toBe("invalid_link");
  expect(await error(await post({}, "/auth/email/revert", { secret: "x".repeat(43) }))).toBe("invalid_link");
});

test("a link back to an address that has another account now is refused and keeps working", async () => {
  const p = await person();
  const to = newAddress();
  const secret = revertIn(await change(p, to));
  const [squatter] = await db
    .insert(user)
    .values({ email: p.email.toUpperCase(), name: "x" })
    .returning({ id: user.id });
  expect(await error(await post({}, "/auth/email/revert", { secret }))).toBe("email_taken");
  expect(await emailOf(p.id)).toBe(to);
  await db.delete(user).where(eq(user.id, squatter!.id));
  expect((await post({}, "/auth/email/revert", { secret })).status).toBe(200);
});

test("a later link used first does not void an earlier one: whoever changed the address twice cannot lock its owner out", async () => {
  const p = await person();
  const stolen = newAddress();
  const again = newAddress();
  const owners = revertIn(await change(p, stolen));
  const thiefs = revertIn(await change({ email: stolen, headers: await asUser(p.id) }, again));

  expect((await post({}, "/auth/email/revert", { secret: thiefs })).status).toBe(200);
  expect(await emailOf(p.id)).toBe(stolen);
  const r = await post({}, "/auth/email/revert", { secret: owners });
  expect(r.status).toBe(200);
  expect(await emailOf(p.id)).toBe(p.email);
});

test("the link back removes the passkeys, tokens and Telegram links made or widened since the change's sign-in, and keeps older ones", async () => {
  const p = await person();
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const key = (id: string, createdAt: string) => ({
    id,
    userId: p.id,
    publicKey: "x",
    algorithm: -7,
    name: id,
    createdAt,
  });
  const [oldKey, newKey] = [randomUUID(), randomUUID()];
  await db.insert(schema.passkey).values([key(oldKey, ago(60)), key(newKey, ago(1))]);
  const oldToken = await asToken(a.workspaceId, p.id);
  await db
    .update(schema.apiToken)
    .set({ createdAt: ago(60) })
    .where(eq(schema.apiToken.userId, p.id));

  // An agent's tokens made an hour ago by someone else: one the person widened an hour ago, one they widen after the change.
  const agentToken = async (grantedAt: string) => {
    const t = await asToken(a.workspaceId, a.agentId);
    await db
      .update(schema.apiToken)
      .set({ createdAt: ago(60), scope: "custom", grants: ["issues.write"], grantedById: p.id, grantedAt })
      .where(eq(schema.apiToken.hash, sha256(t.authorization!.slice(7))));
    return t;
  };
  const keptAgent = await agentToken(ago(60));

  const secret = revertIn(await change(p, newAddress()));
  const newToken = await asToken(a.workspaceId, p.id);
  const widened = await agentToken(new Date().toISOString());
  // Read to write is a widening too: whoever changed the access is recorded whatever the scope.
  const readOne = await asToken(a.workspaceId, a.agentId, "read");
  const readHash = sha256(readOne.authorization!.slice(7));
  await db
    .update(schema.apiToken)
    .set({ createdAt: ago(60) })
    .where(eq(schema.apiToken.hash, readHash));
  const [row] = await db
    .select({ id: schema.apiToken.id })
    .from(schema.apiToken)
    .where(eq(schema.apiToken.hash, readHash));
  expect(await setTokenGrants(a.workspaceId, row!.id, "write", [], p.id)).toBeTruthy();
  const issues = (h: Record<string, string>) => fetchAs(h)(`${server.url}/api/v1/workspaces/${a.slug}/issues?limit=1`);
  expect((await issues(newToken)).status).toBe(200);
  // Linked an hour ago: the personal chat, where sign-in codes go, goes whenever it was linked.
  await db.insert(schema.telegramChat).values({ userId: p.id, chatId: 42, name: "x", linkedAt: ago(60) });

  const r = await post({}, "/auth/email/revert", { secret });
  expect(((await r.json()) as { removed: unknown }).removed).toStrictEqual({ passkeys: 1, tokens: 3, telegram: 1 });
  const keys = await db.select({ id: schema.passkey.id }).from(schema.passkey).where(eq(schema.passkey.userId, p.id));
  expect(keys.map((k) => k.id)).toStrictEqual([oldKey]);
  expect((await issues(newToken)).status).toBe(401);
  expect((await issues(oldToken)).status).toBe(200);
  expect((await issues(widened)).status, "widened since the change: the change's grants go with it").toBe(401);
  expect((await issues(readOne)).status, "turned from read to write since the change").toBe(401);
  expect((await issues(keptAgent)).status).toBe(200);
  expect((await db.select().from(schema.telegramChat).where(eq(schema.telegramChat.userId, p.id))).length).toBe(0);
});

test("a code confirmed while the owner takes the address back changes nothing", async () => {
  const p = await person();
  const [stolen, next] = [newAddress(), newAddress()];
  const secret = revertIn(await change(p, stolen));
  expect((await post(p.headers, "/auth/email", { email: next })).status).toBe(204);
  const code = codeIn(await mailTo(next, /confirms/));

  // The person's row held from another connection: the link back takes it first, the code waits behind it.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const lock = sql.begin(async (t) => {
    await t`select 1 from "user" where id = ${p.id} for update`;
    locked();
    await held;
  });
  await isLocked;
  const back = post({}, "/auth/email/revert", { secret });
  await delay(200);
  const confirmed = post(p.headers, "/auth/email/confirm", { code });
  await delay(200);
  release();
  await lock;
  expect((await back).status).toBe(200);
  expect((await confirmed).status).not.toBe(200);
  expect(await emailOf(p.id)).toBe(p.email);
});
