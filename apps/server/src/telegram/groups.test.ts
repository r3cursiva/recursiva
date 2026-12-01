import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { NOTIFY_DEFAULTS, type Op, type TelegramGroupLink, type TelegramView } from "@rsva/protocol";
import { ISSUE_KEY } from "@rsva/schema/models";
import { and, eq } from "drizzle-orm";
import { forgetRoles } from "../auth/access.ts";
import type { Mail } from "../auth/mail.ts";
import { db, schema } from "../db.ts";
import { follow as followAll } from "../notify/follow.ts";
import { notifyFixture, setPrefs } from "../notify/fixture.ts";
import { sendGroupCycles } from "../notify/morning.ts";
import { sendDue } from "../notify/send.ts";
import { sendGroupsDue, sendTelegramDue } from "../notify/telegram.ts";
import { addMember, agedSession, asUser, fetchAs, startServer, tenThenLimited } from "../test/helpers.ts";
import { TelegramError, webhookSecret } from "./api.ts";
import { fakeTelegram } from "./fake.ts";

const { notifyOutbox, telegramGroup, telegramGroupCode, telegramChat, member } = schema;
const ORIGIN = "https://plan.example.test";
const SECRET = webhookSecret("123:test");
const { api, sent, left, refusing } = fakeTelegram();
const notices: Mail[] = [];

const { f, tx, newIssue, newCycle } = notifyFixture();
let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(
  async () =>
    void (server = await startServer({ telegram: { api, secret: SECRET }, mailer: async (m) => void notices.push(m) })),
);
afterAll(() => server.close());

const post = (body: unknown) =>
  fetch(`${server.url}/api/telegram/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
    body: JSON.stringify(body),
  });
const inGroup = async (chatId: number, text: string, title = "Ops alerts") =>
  (await (
    await post({
      message: {
        message_id: 7,
        text,
        chat: { id: chatId, type: "group", title },
        from: { id: 5, is_bot: false, first_name: "Ann" },
      },
    })
  ).json()) as { text?: string; chat_id?: number };
const json = <T>(r: Response) => r.json() as Promise<T>;
const follow = (now = new Date()) => followAll(f.ws.workspaceId, now, true);
let chats = -1000;
const started = () => f.refs.states.filter((s) => s.group === "started");

/** A member who links a new group through the page's flow: a code, the code in the group, the page's wait answered. */
async function linkedGroup(
  role = "member",
  send = (chatId: number, code: string) => inGroup(chatId, `/start@plnr_test_bot ${code}`),
) {
  const me = await addMember(f.ws.workspaceId, role);
  const headers = await asUser(me.id);
  const as = fetchAs(headers);
  const link = await json<TelegramGroupLink>(await askCode(as));
  const chatId = --chats;
  const waited = as(`${server.url}/auth/telegram/groups/wait`).then((r) => json<TelegramView>(r));
  const answer = await send(chatId, link.code);
  const view = await waited;
  const group = view.groups.find((g) => g.linkedByMe && Date.parse(g.linkedAt) >= Date.parse(link.createdAt))!;
  const patch = (body: unknown, by = as) =>
    by(`${server.url}/auth/telegram/groups/${group.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { me, headers, as, link, chatId, answer, view, group, patch };
}

const askCode = (as: ReturnType<typeof fetchAs>) =>
  as(`${server.url}/auth/telegram/groups/link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: f.ws.workspaceId }),
  });

/** The workspace's only group, given its first project and both events: the groups of earlier tests would get its events too. */
async function deliveringGroup() {
  await db.delete(telegramGroup).where(eq(telegramGroup.workspaceId, f.ws.workspaceId));
  const g = await linkedGroup();
  expect((await g.patch({ projectIds: [f.refs.project.id], events: ["urgent", "plan"] })).status).toBe(204);
  return g;
}
const toGroup = (chatId: number) => sent.filter((s) => s.chatId === chatId);

test("a group code: the startgroup link and the /link command, ten minutes", async () => {
  const { link } = await linkedGroup();
  expect(link.url).toMatch(/^https:\/\/t\.me\/plnr_test_bot\?startgroup=[2-9a-zA-Z]{10}$/);
  expect(link.command).toBe(`/link@plnr_test_bot ${link.code}`);
  expect(Date.parse(link.expiresAt) - Date.now() > 9 * 60_000).toBeTruthy();
});

test("the code in the group links it with nothing picked, says so there, and wakes the waiting page", async () => {
  const { chatId, answer, group } = await linkedGroup();
  expect(answer.chat_id).toBe(chatId);
  expect(answer.text!).toMatch(/recursiva is connected/);
  expect({ ...group, id: "", linkedAt: "", linkedBy: "" }).toStrictEqual({
    id: "",
    workspaceId: f.ws.workspaceId,
    title: "Ops alerts",
    members: 4,
    linkedBy: "",
    linkedByMe: true,
    linkedAt: "",
    projectIds: [],
    events: [],
    error: null,
    errorAt: null,
  });
});

test("/link works too; a used code, another bot's command or no code links nothing", async () => {
  const { link, chatId, group } = await linkedGroup("member", (id, code) => inGroup(id, `/link ${code}`));
  expect(group, "linked by /link").toBeTruthy();
  expect((await inGroup(chatId - 500, `/link ${link.code}`)).text!).toMatch(/expired or was already used/);
  expect(await inGroup(chatId - 501, `/link@other_bot ${link.code}`), "not ours").toStrictEqual({});
  expect((await inGroup(chatId - 502, "/link")).text!).toMatch(/Add a group chat/);
  expect(await inGroup(chatId - 503, "hello all"), "talk in the group is not for the bot").toStrictEqual({});
});

test("a group code and a wider group need a fresh sign-in; narrowing does not (PLNR-246)", async () => {
  const old = await addMember(f.ws.workspaceId, "member");
  const refused = await askCode(fetchAs(await agedSession(await asUser(old.id))));
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: string }).error).toBe("reauth_required");
  expect(
    await db.select().from(telegramGroupCode).where(eq(telegramGroupCode.userId, old.id)),
    "no code was made",
  ).toStrictEqual([]);

  // Linked and set up from a fresh session, as after "Confirm it's you"; then the cookie grows old.
  const { headers, group, patch } = await linkedGroup();
  expect(
    (await patch({ projectIds: [f.refs.project.id], events: ["urgent", "plan"] })).status,
    "a fresh session widens",
  ).toBe(204);
  await agedSession(headers);
  const read = async () => (await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id)))[0]!;
  for (const body of [
    { events: ["urgent", "plan", "cycle"] },
    { projectIds: [f.refs.project.id, f.refs.other.id] },
    { projectIds: [f.refs.other.id], events: ["urgent"] },
  ]) {
    const res = await patch(body);
    expect(res.status, JSON.stringify(body)).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("reauth_required");
  }
  expect((await read()).events, "nothing was widened").toStrictEqual(["urgent", "plan"]);
  expect((await patch({ events: ["plan"] })).status, "an old session may narrow").toBe(204);
  expect(
    (await patch({ projectIds: [], events: ["urgent", "plan", "cycle"] })).status,
    "more events of no project reach nothing more",
  ).toBe(204);
  expect([(await read()).projectIds, (await read()).events]).toStrictEqual([[], ["urgent", "plan", "cycle"]]);
  const admin = fetchAs(await agedSession(await asUser((await addMember(f.ws.workspaceId, "admin")).id)));
  expect(
    (await patch({ projectIds: [f.refs.project.id] }, admin)).status,
    "an admin's old session widens no one's group",
  ).toBe(403);
});

test("a linked group is mailed to its linker, naming the group and the workspace (PLNR-246)", async () => {
  const { me } = await linkedGroup("member", (id, code) => inGroup(id, `/link ${code}`, "Night shift"));
  const [ws] = await db
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, f.ws.workspaceId));
  const mine = notices.filter((m) => m.to === me.email);
  expect(mine.map((m) => m.subject)).toStrictEqual([`A Telegram group was linked to "${ws!.name}"`]);
  expect(
    mine[0]!.text.startsWith(
      `The Telegram group "Night shift" was linked to "${ws!.name}" from your recursiva account`,
    ),
    mine[0]!.text,
  ).toBeTruthy();
  expect(mine[0]!.text).toMatch(
    /remove the group in Settings › Notifications › Telegram, sign out your other devices in Settings › Security/,
  );
});

test("ten group links a person may ask for in an hour; the last one under the limit still links and is mailed (RSVA-249)", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const as = fetchAs(await asUser(me.id));
  const link = await json<TelegramGroupLink>(await tenThenLimited(() => askCode(as)));

  // The code in the group is never limited: the group is linked and its linker hears of it, once.
  await inGroup(--chats, `/start@plnr_test_bot ${link.code}`);
  expect((await db.select().from(telegramGroup).where(eq(telegramGroup.linkedBy, me.id))).length).toBe(1);
  expect(notices.filter((m) => m.to === me.email).length).toBe(1);
});

test("only its linker or an admin changes a group; projects must be the workspace's", async () => {
  const { patch } = await linkedGroup();
  const other = fetchAs(await asUser((await addMember(f.ws.workspaceId, "member")).id));
  expect((await patch({ events: ["plan"] }, other)).status).toBe(404);
  const admin = fetchAs(await asUser((await addMember(f.ws.workspaceId, "admin")).id));
  expect((await patch({ events: ["plan"] }, admin)).status).toBe(204);
  expect((await patch({ projectIds: [randomUUID()] })).status).toBe(400);
  expect((await patch({ events: ["stuck"] })).status, "no such event yet").toBe(400);
});

test("an urgent issue, a priority raised to urgent and an agent's plan reach the group; other projects do not", async () => {
  const { chatId } = await deliveringGroup();
  const created = await newIssue(f.ws.ownerId, { priority: 1 });
  const raised = await newIssue(f.ws.ownerId, { priority: 3 });
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id: raised, set: { priority: 1 } }]);
  const plan = await newIssue(f.ws.ownerId);
  await tx(f.ws.agentId, [{ op: "update", m: "Issue", id: plan, set: { stateId: started()[1]!.id } }]);
  const human = await newIssue(f.ws.ownerId);
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id: human, set: { stateId: started()[1]!.id } }]);
  await tx(f.ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id: randomUUID(),
      projectId: f.refs.other.id,
      set: { title: "Elsewhere", stateId: f.refs.otherStates[0]!.id, priority: 1 },
    } as Op,
  ]);
  const now = new Date();
  await follow(now);
  await sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId);
  const lines = toGroup(chatId).map((s) =>
    s.html.split("\n")[0]!.replace(new RegExp(`<code>${ISSUE_KEY}</code> · `), ""),
  );
  expect(lines, "at once, in order; a person's review and another project are not the group's").toStrictEqual([
    "New urgent issue",
    "Raised to urgent",
    "Plan waiting for approval",
  ]);
  const { number } = (
    await db.select({ number: schema.issue.number }).from(schema.issue).where(eq(schema.issue.id, created))
  )[0]!;
  const key = `${f.refs.project.key}-${number}`;
  expect(toGroup(chatId)[0]!.html, "the created issue's own key").toMatch(
    new RegExp(
      `<b>.+ created ${key} as urgent</b>\\n<a href="https://plan\\.example\\.test/[^"]+/browse/${key}">Rotate the edge nodes</a>`,
    ),
  );
  expect(toGroup(chatId)[0]!.opts.silent, "a group has no quiet hours").toBe(undefined);
});

test("an event the group was not given, or a group whose linker lost access, gets nothing", async () => {
  const { me, chatId, patch } = await deliveringGroup();
  await patch({ events: ["plan"] });
  await newIssue(f.ws.ownerId, { priority: 1 });
  const now = new Date();
  await follow(now);
  await sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId);
  expect(toGroup(chatId).length, "urgent is not this group's").toBe(0);

  await patch({ events: ["urgent"] });
  await newIssue(f.ws.ownerId, { priority: 1 });
  await follow(now);
  await db
    .update(member)
    .set({ role: "guest" })
    .where(and(eq(member.workspaceId, f.ws.workspaceId), eq(member.userId, me.id)));
  forgetRoles();
  await sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId);
  expect(toGroup(chatId).length, "the group reads only what its linker may").toBe(0);
});

test("removed from the group, the bot marks it; linked again, it keeps what it was given", async () => {
  const { as, link, chatId, group } = await deliveringGroup();
  await post({ my_chat_member: { chat: { id: chatId, type: "group" }, new_chat_member: { status: "kicked" } } });
  const [marked] = await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id));
  expect(marked!.error).toBe("Bot removed");
  await newIssue(f.ws.ownerId, { priority: 1 });
  await follow();
  expect(
    await db.select().from(notifyOutbox).where(eq(notifyOutbox.groupId, group.id)),
    "no rows for a group that stopped",
  ).toStrictEqual([]);

  const again = await json<TelegramGroupLink>(await askCode(as));
  expect(again.code).not.toBe(link.code);
  await inGroup(chatId, `/start ${again.code}`);
  const [back] = await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id));
  expect(back!.error).toBe(null);
  expect(back!.events).toStrictEqual(["urgent", "plan"]);
});

test("another member who links a set-up group takes it over with nothing picked; an admin keeps what it had", async () => {
  const { chatId, group } = await deliveringGroup();
  const codeOf = async (role: string) => {
    const as = fetchAs(await asUser((await addMember(f.ws.workspaceId, role)).id));
    return (await json<TelegramGroupLink>(await askCode(as))).code;
  };
  const read = async () => (await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id)))[0]!;
  await inGroup(chatId, `/link ${await codeOf("admin")}`);
  expect((await read()).events, "an admin keeps its projects and events").toStrictEqual(["urgent", "plan"]);
  await inGroup(chatId, `/link ${await codeOf("member")}`);
  const taken = await read();
  expect([taken.projectIds, taken.events], "a member starts from nothing").toStrictEqual([[], []]);
});

test("a group that became a supergroup is followed to its new id", async () => {
  const { chatId, group } = await deliveringGroup();
  await newIssue(f.ws.ownerId, { priority: 1 });
  const now = new Date();
  await follow(now);
  const moved = chatId - 1_000_000;
  await refusing(
    new TelegramError(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: moved }),
    () => sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId),
    true,
  );
  expect(toGroup(moved).length, "sent to the supergroup").toBe(1);
  const [row] = await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id));
  expect(row!.chatId).toBe(moved);
  // The service message in the old group says the same.
  const other = await linkedGroup();
  await post({
    message: {
      message_id: 8,
      chat: { id: other.chatId, type: "group" },
      migrate_to_chat_id: other.chatId - 5,
      from: { id: 5, first_name: "Ann" },
    },
  });
  const [followed] = await db.select().from(telegramGroup).where(eq(telegramGroup.id, other.group.id));
  expect(followed!.chatId).toBe(other.chatId - 5);
});

test("a 429 holds the group for its retry_after without spending a try (RSVA-212)", async () => {
  const { chatId, group } = await deliveringGroup();
  await newIssue(f.ws.ownerId, { priority: 1 });
  await newIssue(f.ws.ownerId, { priority: 1 });
  const now = new Date();
  await follow(now);
  await refusing(
    new TelegramError(429, "Too Many Requests: retry after 7", { retry_after: 7 }),
    () => sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId),
    true,
  );
  expect(toGroup(chatId).length, "the second is not sent to a group that asked to wait").toBe(0);
  const rows = await db.select().from(notifyOutbox).where(eq(notifyOutbox.groupId, group.id));
  expect(rows.length).toBe(2);
  expect(rows.map((r) => [r.status, Date.parse(r.dueAt), r.attempts])).toStrictEqual(
    rows.map(() => ["pending", now.getTime() + 7000, 0]),
  );
  await sendGroupsDue(api, ORIGIN, new Date(now.getTime() + 7000), f.ws.workspaceId);
  expect(toGroup(chatId).length, "both go once the wait is over").toBe(2);
});

test("Remove: the group is gone with what was on its way, and the bot leaves it", async () => {
  const { as, chatId, group } = await deliveringGroup();
  await newIssue(f.ws.ownerId, { priority: 1 });
  await follow();
  expect((await as(`${server.url}/auth/telegram/groups/${group.id}`, { method: "DELETE" })).status).toBe(204);
  expect(await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id))).toStrictEqual([]);
  expect(await db.select().from(notifyOutbox).where(eq(notifyOutbox.groupId, group.id))).toStrictEqual([]);
  expect(left.includes(chatId)).toBeTruthy();
});

// ── Cycle starts or ends (PLNR-253) ───────────────────────────────────────────────────────────────────────────────

const log = { error: (e: unknown) => expect.unreachable(String(e)) };
/** The cycles pass at that moment, for this file's workspace only. */
const cyclesAt = (iso: string) => sendGroupCycles(api, ORIGIN, log, new Date(iso), f.ws.workspaceId);

/** The workspace's only group, given its first project and the cycles; its linker's zone is Bangkok (UTC+7). */
async function cyclesGroup(timeZone: string | null = "Asia/Bangkok") {
  const g = await deliveringGroup();
  expect((await g.patch({ events: ["cycle"] })).status).toBe(204);
  await setPrefs(g.me.id, NOTIFY_DEFAULTS, timeZone);
  return g;
}

test("Cycle starts or ends: the cycles of the group's projects on their first and last day, once, at 09:00 its linker's time", async () => {
  const { chatId } = await cyclesGroup();
  const starts = await newCycle({ startDate: "2026-12-01", endDate: "2026-12-14" });
  const ends = await newCycle({ startDate: "2026-11-17", endDate: "2026-12-01" });
  const later = await newCycle({ startDate: "2026-12-02", endDate: "2026-12-15" });
  const completed = await newCycle({
    startDate: "2026-11-17",
    endDate: "2026-12-01",
    completedAt: "2026-11-30T18:00:00Z",
  });
  const elsewhere = await newCycle({ projectId: f.refs.other.id, startDate: "2026-12-01", endDate: "2026-12-14" });

  // 08:59 and 09:00 in Bangkok on Dec 1.
  expect(await cyclesAt("2026-12-01T01:59:00Z"), "not before 09:00 in the linker's zone").toBe(0);
  expect(await cyclesAt("2026-12-01T02:00:00Z")).toBe(1);
  const msg = toGroup(chatId);
  expect(msg.length).toBe(1);
  const [head, ...lines] = msg[0]!.html.split("\n");
  expect(head).toBe("<b>Cycles</b>");
  const line = (key: string) => lines.find((l) => l.startsWith(`<code>${key}</code> `));
  expect(line(starts)!).toMatch(
    new RegExp(
      `<a href="${ORIGIN}/${f.ws.slug}/projects/${f.refs.project.key}/cycles/\\d+">Sprint \\d+</a> · Starts today, ends Dec 14$`,
    ),
  );
  expect(line(ends)!).toMatch(/ · Ends today$/);
  expect(
    lines.length,
    `only the group's project, not completed, on the day: not ${[later, completed, elsewhere].join(", ")}`,
  ).toBe(2);
  expect(msg[0]!.opts.silent, "a group has no quiet hours").toBe(undefined);

  expect(await cyclesAt("2026-12-01T10:00:00Z"), "once a day").toBe(0);
  expect(await cyclesAt("2026-12-01T17:30:00Z"), "Dec 2 in Bangkok, before 09:00").toBe(0);
  expect(await cyclesAt("2026-12-03T02:00:00Z"), "a day without cycles sends nothing").toBe(0);
  expect(toGroup(chatId).length).toBe(1);
});

test("Cycle starts or ends: a group not given it, whose linker has no zone or lost access, or that stopped, gets nothing", async () => {
  await newCycle({ startDate: "2026-12-05", endDate: "2026-12-18" });
  const urgentOnly = await deliveringGroup();
  await setPrefs(urgentOnly.me.id, NOTIFY_DEFAULTS, "UTC");
  expect(await cyclesAt("2026-12-05T09:00:00Z"), "the event is not this group's").toBe(0);

  await cyclesGroup(null);
  expect(await cyclesAt("2026-12-05T09:00:00Z"), "a linker without a zone has no morning yet").toBe(0);

  const { me } = await cyclesGroup("UTC");
  await db
    .update(member)
    .set({ role: "guest" })
    .where(and(eq(member.workspaceId, f.ws.workspaceId), eq(member.userId, me.id)));
  expect(await cyclesAt("2026-12-05T09:00:00Z"), "the group reads only what its linker may").toBe(0);

  const { chatId, group } = await cyclesGroup("UTC");
  await refusing(new TelegramError(403, "Forbidden: bot was kicked from the group chat"), () =>
    cyclesAt("2026-12-05T09:00:00Z"),
  );
  const [row] = await db.select().from(telegramGroup).where(eq(telegramGroup.id, group.id));
  expect(row!.error, "a group that refuses is marked").toBe("Bot removed");
  expect(toGroup(chatId).length).toBe(0);
});

// ── The personal chat stops (NotifTgError) ───────────────────────────────────────────────────────────────────────────

test("a blocked bot: what was set to Telegram goes by email, counted on the page; unblocked, Telegram again", async () => {
  const me = await addMember(f.ws.workspaceId, "member");
  const as = fetchAs(await asUser(me.id));
  const chatId = 777_000 + Math.floor(Math.random() * 1000);
  await db.insert(telegramChat).values({ userId: me.id, chatId, name: "Ann" });
  // A mention: Telegram at once, email off.
  await setPrefs(me.id, {
    ...NOTIFY_DEFAULTS,
    seen: false,
    quiet: null,
    rules: { mention: { email: "off", telegram: "now" } },
  });
  const mention = async () => {
    const id = await newIssue(f.ws.ownerId);
    await tx(f.ws.ownerId, [
      { op: "create", m: "Comment", id: randomUUID(), set: { issueId: id, body: `Look [@x](mention:${me.id})` } },
    ]);
    return id;
  };
  const mails: Mail[] = [];
  const mailer = async (m: Mail) => void mails.push(m);
  const now = new Date();

  // Refused while sending: that message is mailed in its place.
  const first = await mention();
  await follow(now);
  await refusing(new TelegramError(403, "Forbidden: bot was blocked by the user"), () =>
    sendTelegramDue(api, ORIGIN, now, f.ws.workspaceId),
  );
  const [chat] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(chat!.error).toBe("Bot blocked");
  // Blocked since: the next is written as an email straight away.
  const second = await mention();
  await follow(now);
  const rows = await db
    .select()
    .from(notifyOutbox)
    .where(and(eq(notifyOutbox.userId, me.id), eq(notifyOutbox.issueId, second)));
  expect(rows.map((r) => [r.channel, r.fallback])).toStrictEqual([["email", true]]);
  await sendDue(mailer, ORIGIN, now, f.ws.workspaceId);
  expect(mails.filter((m) => m.to === me.email).length, "both by email").toBe(2);
  expect(mails.at(-1)!.text).toMatch(/Telegram stopped delivering to your chat/);
  const view = await json<{ telegram: TelegramView }>(await as(`${server.url}/auth/notifications`));
  expect(view.telegram.chat!.fallbacks).toBe(2);
  expect(view.telegram.chat!.errorAt).toBeTruthy();
  expect(first).toBeTruthy();

  await post({ my_chat_member: { chat: { id: chatId, type: "private" }, new_chat_member: { status: "member" } } });
  const [healed] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(healed!.error, "unblocking the bot heals the chat").toBe(null);
  await post({ my_chat_member: { chat: { id: chatId, type: "private" }, new_chat_member: { status: "kicked" } } });
  const [blocked] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(blocked!.error, "blocking is known at once, not at the next message").toBe("Bot blocked");
});

test("a group's message carries Open alone, no Snooze (PLNR-361)", async () => {
  const { chatId } = await deliveringGroup();
  await newIssue(f.ws.ownerId, { priority: 1 });
  const now = new Date();
  await follow(now);
  await sendGroupsDue(api, ORIGIN, now, f.ws.workspaceId);
  const [m] = toGroup(chatId);
  expect(m!.opts.buttons!.length).toBe(1);
  expect(m!.opts.buttons![0]!.length).toBe(1);
  expect((m!.opts.buttons![0]![0] as { text: string; url: string }).url).toMatch(
    new RegExp(`^https://plan\\.example\\.test/.+/browse/${ISSUE_KEY}$`),
  );
  expect(m!.opts.buttons![0]![0]!.text).toBe("Open");
});

test("/help in a group: what it gets and who linked it; not linked, how to; another bot's /help is not ours", async () => {
  const { chatId, patch } = await linkedGroup();
  expect((await inGroup(chatId, "/help")).text!).toMatch(
    /nothing is picked for it yet[\s\S]*your own chat with the bot/,
  );
  expect((await patch({ projectIds: [f.refs.project.id], events: ["urgent"] })).status).toBe(204);
  expect((await inGroup(chatId, "/help@plnr_test_bot")).text!).toMatch(
    new RegExp(`gets New urgent issue of ${f.refs.project.key}\\. Linked by`),
  );
  expect((await inGroup(chatId - 700, "/help")).text!).toMatch(/not linked to recursiva/);
  expect(await inGroup(chatId, "/help@other_bot")).toStrictEqual({});
});
