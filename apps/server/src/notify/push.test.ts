import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type NotifySettingsView, type PushView } from "@rsva/protocol";
import { ISSUE_KEY } from "@rsva/schema/models";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../db.ts";
import { forgetSessions } from "../auth/sessions.ts";
import { asUser, fetchAs, startServer } from "../test/helpers.ts";
import { follow } from "./follow.ts";
import { notifyFixture, quietAround } from "./fixture.ts";
import { sendPushDue } from "./push.ts";
import type { PushApi, PushTarget } from "./web-push.ts";

const { notifyOutbox, pushDevice, session } = schema;
const ORIGIN = "https://plan.example.test";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1";

/** A push service that keeps what it is given and answers `status` (an endpoint's own answer first). */
function fakePush() {
  const pushed: { to: PushTarget; payload: { title: string; body: string; url: string; tag: string } }[] = [];
  const answers = new Map<string, number>();
  const api: PushApi = {
    publicKey: "BPublicKeyOfTheTestServer",
    async send(to, payload) {
      pushed.push({ to, payload: JSON.parse(payload) });
      return answers.get(to.endpoint) ?? 201;
    },
  };
  return { api, pushed, answers };
}

const { api, pushed, answers } = fakePush();
const { f, tx, newIssue, person } = notifyFixture();
let server: Awaited<ReturnType<typeof startServer>>;
let bare: Awaited<ReturnType<typeof startServer>>;
beforeAll(
  async () => void ([server, bare] = await Promise.all([startServer({ push: api }), startServer({ push: null })])),
);
afterAll(() => Promise.all([server.close(), bare.close()]));

/** What a browser's PushSubscription.toJSON() gives, at Apple's push service. */
const subscription = (host = "web.push.apple.com") => ({
  endpoint: `https://${host}/${randomBytes(24).toString("base64url")}`,
  keys: {
    p256dh: Buffer.concat([Buffer.of(4), randomBytes(64)]).toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  },
  expirationTime: null,
});

/** A person with push on one iPhone, and their browser's fetch. */
async function subscribed(prefs: Parameters<typeof person>[0] = {}) {
  const me = await person(prefs);
  const headers = await asUser(me.id);
  const as = fetchAs({ ...headers, "user-agent": IPHONE });
  const sub = subscription();
  const res = await as(`${server.url}/auth/push`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(sub),
  });
  expect(res.status).toBe(200);
  return { me, as, headers, sub, view: (await res.json()) as PushView };
}

/** The person is assigned a fresh issue, and the notifier of a server with push passes over it. */
async function assign(userId: string) {
  const id = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [userId] } }]);
  const now = new Date();
  await follow(f.ws.workspaceId, now, false, true);
  return { id, now };
}

const pushRow = async (userId: string, issueId: string) =>
  (
    await db
      .select()
      .from(notifyOutbox)
      .where(and(eq(notifyOutbox.userId, userId), eq(notifyOutbox.issueId, issueId), eq(notifyOutbox.channel, "push")))
  )[0];

test("turning push on keeps the device, named after its browser, and the settings list it with the key", async () => {
  const { as, sub, view } = await subscribed();
  expect(view.key).toBe(api.publicKey);
  expect(view.devices.map((d) => [d.name, d.endpoint])).toStrictEqual([["Safari on iOS", sub.endpoint]]);
  const settings = (await (await as(`${server.url}/auth/notifications`)).json()) as NotifySettingsView;
  expect(settings.push).toStrictEqual(view);
});

test("only a push service's address is taken: the server posts to it", async () => {
  const me = await person({});
  const as = fetchAs(await asUser(me.id));
  for (const sub of [
    subscription("evil.example.test"),
    subscription("127.0.0.1"),
    { ...subscription(), endpoint: "http://web.push.apple.com/x" },
    { ...subscription(), keys: { p256dh: "AAAA", auth: "AAAA" } },
  ]) {
    const res = await as(`${server.url}/auth/push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sub),
    });
    expect(res.status, sub.endpoint).toBe(400);
  }
  expect(await db.select().from(pushDevice).where(eq(pushDevice.userId, me.id))).toStrictEqual([]);
});

test("a server without VAPID keys offers no push", async () => {
  const me = await person({});
  const as = fetchAs(await asUser(me.id));
  expect(((await (await as(`${bare.url}/auth/notifications`)).json()) as NotifySettingsView).push).toStrictEqual({
    key: null,
    devices: [],
  });
  const res = await as(`${bare.url}/auth/push`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(subscription()),
  });
  expect(res.status).toBe(404);
});

test("what the rules push goes to the device: what happened, the issue, and a link to it", async () => {
  const { me, sub } = await subscribed({ rules: { assigned: { push: "now" } } });
  const { id, now } = await assign(me.id);
  await sendPushDue(api, ORIGIN, now, f.ws.workspaceId);
  const got = pushed.filter((p) => p.to.endpoint === sub.endpoint);
  expect(got.length).toBe(1);
  expect(got[0]!.payload.title).toMatch(new RegExp(`^Owner assigned ${ISSUE_KEY} to you$`));
  expect(got[0]!.payload.body).toBe("Rotate the edge nodes");
  expect(got[0]!.payload.url).toMatch(new RegExp(`^https://plan\\.example\\.test/.+/browse/${ISSUE_KEY}$`));
  expect(got[0]!.payload.tag).toBe(id);
  expect((await pushRow(me.id, id))!.status).toBe("sent");
  const [d] = await db.select().from(pushDevice).where(eq(pushDevice.endpoint, sub.endpoint));
  expect(d!.sentAt).toBeTruthy();
});

test("a cell left Off pushes nothing, and a server that does not push writes no push rows", async () => {
  const { me } = await subscribed({ rules: { assigned: { push: "off" } } });
  const { id } = await assign(me.id);
  expect(await pushRow(me.id, id)).toBe(undefined);
  const { me: other } = await subscribed({ rules: { assigned: { push: "now" } } });
  const issue = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id: issue, set: { assigneeIds: [other.id] } }]);
  await follow(f.ws.workspaceId, new Date());
  expect(await pushRow(other.id, issue)).toBe(undefined);
});

test("in quiet hours a push waits for their end", async () => {
  const now = new Date();
  const { me } = await subscribed({ rules: { assigned: { push: "now" } }, quiet: quietAround(now), urgent: true });
  const { id } = await assign(me.id);
  const row = await pushRow(me.id, id);
  expect(Date.parse(row!.dueAt) > now.getTime() + 60 * 60_000).toBeTruthy();
});

test("a device its push service forgot (410) is removed, and the row with no device left is dropped", async () => {
  const { me, sub } = await subscribed({ rules: { assigned: { push: "now" } } });
  answers.set(sub.endpoint, 410);
  const { id, now } = await assign(me.id);
  await sendPushDue(api, ORIGIN, now, f.ws.workspaceId);
  expect(await db.select().from(pushDevice).where(eq(pushDevice.userId, me.id))).toStrictEqual([]);
  expect((await pushRow(me.id, id))!.status).toBe("dropped");
});

test("a push service that refuses for now leaves the row to try again", async () => {
  const { me, sub } = await subscribed({ rules: { assigned: { push: "now" } } });
  answers.set(sub.endpoint, 503);
  const { id, now } = await assign(me.id);
  await sendPushDue(api, ORIGIN, now, f.ws.workspaceId);
  const row = await pushRow(me.id, id);
  expect(row!.status).toBe("pending");
  expect(Date.parse(row!.dueAt) > now.getTime()).toBeTruthy();
  expect((await db.select().from(pushDevice).where(eq(pushDevice.userId, me.id))).length).toBe(1);
});

test("signing out ends the device's pushes with its session", async () => {
  const { me, headers } = await subscribed();
  const res = await fetchAs(headers)(`${server.url}/auth/sign-out`, { method: "POST" });
  expect(res.status < 400, `logout: ${res.status}`).toBe(true);
  forgetSessions();
  expect(await db.select().from(pushDevice).where(eq(pushDevice.userId, me.id))).toStrictEqual([]);
  expect(await db.select().from(session).where(eq(session.userId, me.id))).toStrictEqual([]);
});

test("the same browser subscribing in another sign-in moves the device to it", async () => {
  const { sub } = await subscribed();
  const other = await person({});
  const as = fetchAs({ ...(await asUser(other.id)), "user-agent": IPHONE });
  const view = (await (
    await as(`${server.url}/auth/push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sub),
    })
  ).json()) as PushView;
  expect(view.devices.map((d) => d.endpoint)).toStrictEqual([sub.endpoint]);
  const rows = await db.select().from(pushDevice).where(eq(pushDevice.endpoint, sub.endpoint));
  expect(rows.map((r) => r.userId)).toStrictEqual([other.id]);
});

test("Send a test reaches the device; Remove deletes it; another person's device is neither", async () => {
  const { as, sub, view } = await subscribed();
  const id = view.devices[0]!.id;
  const test = (await (await as(`${server.url}/auth/push/${id}/test`, { method: "POST" })).json()) as { sent: boolean };
  expect(test.sent).toBe(true);
  expect(pushed.filter((p) => p.to.endpoint === sub.endpoint).at(-1)!.payload.title).toBe("Push works");
  const stranger = fetchAs(await asUser((await person({})).id));
  expect((await stranger(`${server.url}/auth/push/${id}/test`, { method: "POST" })).status).toBe(404);
  await stranger(`${server.url}/auth/push/${id}`, { method: "DELETE" });
  expect((await db.select().from(pushDevice).where(eq(pushDevice.id, id))).length).toBe(1);
  const after = (await (await as(`${server.url}/auth/push/${id}`, { method: "DELETE" })).json()) as PushView;
  expect(after.devices).toStrictEqual([]);
  expect((await as(`${server.url}/auth/push/${randomUUID()}/test`, { method: "POST" })).status).toBe(404);
});
