import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { NOTIFY_DEFAULTS, type NotifyPrefs, type NotifySettingsView } from "@rsva/protocol";
import { and, eq } from "drizzle-orm";
import type { Mail } from "../auth/mail.ts";
import { db, schema } from "../db.ts";
import { writeMarks } from "../sync/inbox.ts";
import { addMember, asUser, fetchAs } from "../test/helpers.ts";
import { follow } from "./follow.ts";
import { notifyFixture, quietAround, setPrefs } from "./fixture.ts";
import { sendDue } from "./send.ts";

const { notifyOutbox, accountSettings } = schema;
const ORIGIN = "https://plan.example.test";

const { f, tx, newIssue } = notifyFixture();
const started = () => f.refs.states.filter((s) => s.group === "started");
const outbox = (userId: string, issueId: string) =>
  db
    .select()
    .from(notifyOutbox)
    .where(and(eq(notifyOutbox.userId, userId), eq(notifyOutbox.issueId, issueId)));
const until = (now: Date, ms: number) => new Date(now.getTime() + ms);
/** A new member, an issue just assigned to them, and the notifier's pass over it. */
async function assignedToNewMember() {
  const me = await addMember(f.ws.workspaceId, "member");
  const id = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const now = new Date();
  await follow(f.ws.workspaceId, now);
  return { me, id, now };
}

test("an assignment is mailed ten minutes later, threaded under its issue", async () => {
  const { me, id, now } = await assignedToNewMember();
  const [row] = await outbox(me.id, id);
  expect(row!.kind).toBe("assigned");
  expect(row!.event).toBe("assigned");
  expect(Date.parse(row!.dueAt)).toBe(now.getTime() + 10 * 60_000);

  const mails: Mail[] = [];
  // Their mails only: sendDue sends whatever is due in the outbox, and test files running beside this one fill it too.
  const mine = () => mails.filter((m) => m.to === me.email);
  await sendDue(async (m) => void mails.push(m), ORIGIN, until(now, 60_000), f.ws.workspaceId);
  expect(mine().length, "not before it is due").toBe(0);
  await sendDue(async (m) => void mails.push(m), ORIGIN, until(now, 11 * 60_000), f.ws.workspaceId);
  expect(mine().length).toBe(1);
  expect(mine()[0]!.subject).toMatch(new RegExp(`^\\[${f.refs.project.key}-\\d+\\] Rotate the edge nodes$`));
  expect(mine()[0]!.text).toMatch(/assigned .* to you/);
  expect(mine()[0]!.headers!.References).toBe(`<rsva.issue.${id}@plan.example.test>`);
  expect(mine()[0]!.text).toMatch(new RegExp(`${ORIGIN}/${f.ws.slug}/browse/${f.refs.project.key}-\\d+`));
  expect((await outbox(me.id, id))[0]!.status).toBe("sent");
});

test("read in the app within the wait, it is not mailed", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const id = await newIssue(f.ws.ownerId);
  const r = await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const now = new Date();
  await follow(f.ws.workspaceId, now);
  await writeMarks(f.ws.workspaceId, me.id, [
    { issueId: id, readId: r.s, archivedId: 0, snoozedId: 0, snoozedUntil: null },
  ]);
  const mails: Mail[] = [];
  await sendDue(async (m) => void mails.push(m), ORIGIN, until(now, 11 * 60_000), f.ws.workspaceId);
  expect(mails.filter((m) => m.to === me.email).length).toBe(0);
  expect((await outbox(me.id, id))[0]!.status).toBe("seen");
});

test("a row turned off sends nothing; the actor, an agent and a guest get nothing", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const guest = await addMember(f.ws.workspaceId, "guest");
  await setPrefs(me.id, { ...NOTIFY_DEFAULTS, rules: { assigned: { email: "off" } } });
  const id = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [
    { op: "update", m: "Issue", id, set: { assigneeIds: [me.id, f.ws.ownerId, f.ws.agentId, guest.id] } },
  ]);
  await follow(f.ws.workspaceId);
  expect(await outbox(me.id, id)).toStrictEqual([]);
  expect(await outbox(guest.id, id)).toStrictEqual([]);
  expect(await outbox(f.ws.ownerId, id)).toStrictEqual([]);
  expect(await outbox(f.ws.agentId, id)).toStrictEqual([]);
});

test("a review asked by an agent is the plan row; quiet hours hold it, an urgent issue gets through", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const now = new Date();
  await setPrefs(me.id, { ...NOTIFY_DEFAULTS, seen: false, quiet: quietAround(now) }, "UTC");
  const quiet = await newIssue(me.id);
  const urgent = await newIssue(me.id, { priority: 1 });
  await tx(f.ws.agentId, [{ op: "update", m: "Issue", id: quiet, set: { stateId: started()[1]!.id } }]);
  await tx(f.ws.agentId, [{ op: "update", m: "Issue", id: urgent, set: { stateId: started()[1]!.id } }]);
  await follow(f.ws.workspaceId, now);
  const [held] = await outbox(me.id, quiet);
  const [through] = await outbox(me.id, urgent);
  expect(held!.event).toBe("plan");
  expect(Date.parse(held!.dueAt) > now.getTime() + 23 * 3_600_000, "held to the end of quiet hours").toBeTruthy();
  expect(Date.parse(through!.dueAt), "urgent goes at once").toBe(now.getTime());
});

test("a workspace set to Only about me drops what is not addressed to the person", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  await setPrefs(me.id, {
    ...NOTIFY_DEFAULTS,
    rules: { comment: { email: "now" } },
    workspaces: { [f.ws.workspaceId]: "me" },
  });
  const id = await newIssue(me.id);
  await tx(f.ws.ownerId, [{ op: "create", m: "Comment", id: randomUUID(), set: { issueId: id, body: "Looks fine" } }]);
  await follow(f.ws.workspaceId);
  expect(await outbox(me.id, id)).toStrictEqual([]);
  // The same comment with the workspace on Everything is mailed.
  await setPrefs(me.id, { ...NOTIFY_DEFAULTS, rules: { comment: { email: "now" } } });
  await tx(f.ws.ownerId, [
    { op: "create", m: "Comment", id: randomUUID(), set: { issueId: id, body: "And this one" } },
  ]);
  await follow(f.ws.workspaceId);
  expect((await outbox(me.id, id)).map((r) => r.kind)).toStrictEqual(["comment"]);
});

test("settings saved before the Email page read as they were, with its defaults", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const {
    email: _e,
    digest: _d,
    weekly: _w,
    ...before
  } = { ...NOTIFY_DEFAULTS, rules: { assigned: { email: "off" as const } } };
  await db.insert(accountSettings).values({ userId: me.id, notifications: before });
  const view = (await (
    await fetchAs(await asUser(me.id))(`${f.server.url}/auth/notifications`)
  ).json()) as NotifySettingsView;
  expect(view.prefs.rules).toStrictEqual({ assigned: { email: "off" } });
  expect(view.prefs.digest).toStrictEqual(NOTIFY_DEFAULTS.digest);
});

test("the settings round-trip and are checked", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const put = (body: unknown) =>
    fetchAs({})(`${f.server.url}/auth/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const as = async (body: unknown) =>
    fetchAs(await asUser(me.id))(`${f.server.url}/auth/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await put(NOTIFY_DEFAULTS)).status).toBe(401);
  const prefs: NotifyPrefs = {
    ...NOTIFY_DEFAULTS,
    rules: { comment: { email: "now" } },
    quiet: { from: "23:00", to: "07:30" },
  };
  expect((await as(prefs)).status).toBe(200);
  const view = (await (
    await fetchAs(await asUser(me.id))(`${f.server.url}/auth/notifications`)
  ).json()) as NotifySettingsView;
  expect(view.prefs).toStrictEqual(prefs);
  expect(view.workspaces.map((w) => w.slug)).toStrictEqual([f.ws.slug]);
  for (const bad of [
    { ...prefs, quiet: { from: "25:00", to: "07:00" } },
    { ...prefs, rules: { nope: { email: "now" } } },
    { ...prefs, rules: { comment: { email: "later" } } },
    { ...prefs, digest: { ...NOTIFY_DEFAULTS.digest, days: [1, 1] } },
  ]) {
    expect((await as(bad)).status, JSON.stringify(bad)).toBe(400);
  }
});

test("assigned and moved on before the notifier reads it, the first assignee still hears of it, as in the inbox", async () => {
  const [z, w] = [await addMember(f.ws.workspaceId, "member"), await addMember(f.ws.workspaceId, "member")];
  const id = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [z.id] } }]);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [w.id] } }]);
  await follow(f.ws.workspaceId);
  expect((await outbox(z.id, id)).map((r) => r.kind)).toStrictEqual(["assigned"]);
  expect((await outbox(w.id, id)).map((r) => r.kind)).toStrictEqual(["assigned"]);
});

test("a failing mail service is tried again later and later, then given up; a stale row is dropped", async () => {
  const { me, id, now } = await assignedToNewMember();
  const down = async () => {
    throw new Error("Resend answered HTTP 503");
  };
  let at = until(now, 11 * 60_000);
  await sendDue(down, ORIGIN, at, f.ws.workspaceId);
  const [first] = await outbox(me.id, id);
  expect(first!.status).toBe("pending");
  expect(first!.attempts).toBe(1);
  expect(Date.parse(first!.dueAt)).toBe(at.getTime() + 5 * 60_000);
  at = new Date(Date.parse(first!.dueAt));
  await sendDue(down, ORIGIN, at, f.ws.workspaceId);
  const [second] = await outbox(me.id, id);
  expect(Date.parse(second!.dueAt), "the wait doubles").toBe(at.getTime() + 10 * 60_000);
  // The last try gives up.
  await db.update(notifyOutbox).set({ attempts: 7 }).where(eq(notifyOutbox.id, second!.id));
  await sendDue(down, ORIGIN, until(at, 3 * 3_600_000), f.ws.workspaceId);
  expect((await outbox(me.id, id))[0]!.status).toBe("failed");

  // A row two days old (a restored copy, a long stop) is not sent.
  const other = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id: other, set: { assigneeIds: [me.id] } }]);
  await follow(f.ws.workspaceId, now);
  const mails: Mail[] = [];
  await sendDue(async (m) => void mails.push(m), ORIGIN, until(now, 49 * 3_600_000), f.ws.workspaceId);
  expect(mails.filter((m) => m.to === me.email).length).toBe(0);
  expect((await outbox(me.id, other))[0]!.status).toBe("dropped");
});
