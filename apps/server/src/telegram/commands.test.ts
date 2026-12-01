import { expect, test } from "bun:test";
import { NOTIFY_DEFAULTS, TELEGRAM_COMMANDS } from "@rsva/protocol";
import { ISSUE_KEY } from "@rsva/schema/models";
import { and, eq } from "drizzle-orm";
import { forgetRoles } from "../auth/access.ts";
import { db, schema } from "../db.ts";
import { setPrefs } from "../notify/fixture.ts";
import { addMember } from "../test/helpers.ts";
import { parseCommand } from "./commands.ts";
import { muteFor } from "./mute.ts";
import { chatHarness, type Answer } from "./test-chat.ts";

const { telegramChat, issue, attachment, blob, inboxMark, notifyOutbox } = schema;
const { answered, files, f, tx, newIssue, say, press, buttons, person, deliver } = chatHarness();
const stateOf = (group: string) => f.refs.states.find((s) => s.group === group)!.id;

test("a command and what follows it; a duration for /mute", () => {
  expect(parseCommand("/new  Fix the login ")).toStrictEqual({ name: "new", args: "Fix the login" });
  expect(parseCommand("/MY@plnr_test_bot")).toStrictEqual({ name: "my", args: "" });
  expect(parseCommand("hello /my")).toBe(null);
  expect(muteFor(""), "no default: /mute alone shows the state").toBe(null);
  expect(muteFor("30m")).toBe(30 * 60_000);
  expect(muteFor("1d")).toBe(86_400_000);
  expect(muteFor("8d"), "a week at most").toBe(null);
  expect(muteFor("soon")).toBe(null);
});

test("a chat nobody linked is told how to link it, /help with the commands", async () => {
  const help = await say(424_242, { text: "/help" });
  for (const c of TELEGRAM_COMMANDS) expect(help.text.includes(`/${c.command}`), c.command).toBeTruthy();
  expect(help.text).toMatch(/not connected to recursiva/);
  expect((await say(424_242, { text: "/my" })).text).toMatch(/not connected to recursiva/);
  expect((await say(424_242, { text: "/nope" })).text).toMatch(/not connected/);
});

test("/help and an unknown command in a linked chat", async () => {
  const { chatId } = await person();
  const help = await say(chatId, { text: "/help" });
  expect(help.text).not.toMatch(/not connected/);
  expect(help.text).toMatch(/\/new Title — New issue in your last project/);
  expect((await say(chatId, { text: "/what" })).text).toMatch(/No such command/);
});

test("/my: My work five at a time, More and Previous turn the page", async () => {
  const { me, chatId } = await person();
  for (let i = 0; i < 4; i++)
    await newIssue(f.ws.ownerId, { title: `Next ${i}`, stateId: stateOf("unstarted"), assigneeIds: [me.id] });
  for (let i = 0; i < 3; i++)
    await newIssue(f.ws.ownerId, { title: `Doing ${i}`, stateId: stateOf("started"), assigneeIds: [me.id] });
  await newIssue(f.ws.ownerId, { title: "Someone else's", stateId: stateOf("started") });
  const first = await say(chatId, { text: "/my" });
  expect(first.method).toBe("sendMessage");
  expect(first.text).toMatch(/<b>My work<\/b> · 1–5 of 7/);
  expect(first.text, "in the groups' order").toMatch(/<b>You’re doing<\/b>[\s\S]*<b>Up next<\/b>/);
  expect((first.text.match(/<code>/g) ?? []).length).toBe(5);
  expect(first.text).not.toMatch(/Someone else/);
  expect(buttons(first)).toStrictEqual([{ text: "More", callback_data: "my:5" }]);
  const second = await press(chatId, "my:5");
  expect(second.method).toBe("editMessageText");
  expect(second.message_id).toBe(40);
  expect(second.text).toMatch(/6–7 of 7/);
  expect(buttons(second)).toStrictEqual([{ text: "Previous", callback_data: "my:0" }]);
  expect(answered.at(-1)!.callbackId, "the button is answered").toBe("qmy:5");
});

test("/inbox: unread lines with Read buttons; Read marks the line, Mark all read only what the message showed", async () => {
  const { me, chatId } = await person();
  const a = await newIssue(f.ws.ownerId, { title: "Assigned A" });
  const b = await newIssue(f.ws.ownerId, { title: "Assigned B" });
  for (const id of [a, b]) await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const list = await say(chatId, { text: "/inbox" });
  expect(list.text).toMatch(/<b>Inbox<\/b> · 2 unread/);
  expect(list.text).toMatch(new RegExp(`assigned ${ISSUE_KEY} to you`));
  const read = buttons(list).filter((x) => x.text.startsWith("Read "));
  expect(read.length).toBe(2);
  expect(buttons(list).some((x) => x.callback_data === "ra")).toBeTruthy();

  const one = await press(chatId, read[0]!.callback_data);
  expect(one.text).toMatch(/1 unread/);
  expect(answered.at(-1)!.text).toBe("Marked as read");
  const [mark] = await db
    .select()
    .from(inboxMark)
    .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, b)));
  expect(mark && mark.readId > 0, "the newest line was the first").toBeTruthy();

  // Drawn before anything happened: nothing on it to mark.
  const stale = await press(chatId, "ra", new Date(Date.now() - 3_600_000));
  expect(stale.text).toMatch(/1 unread/);
  expect(answered.at(-1)!.text).toBe("Nothing new to mark");
  const all = await press(chatId, "ra");
  expect(all.text).toMatch(/Nothing unread/);
});

test("Read marks a line up to the message's time: what came after keeps it unread", async () => {
  const { me, chatId } = await person();
  const id = await newIssue(f.ws.ownerId, { title: "Twice" });
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  // The message was last redrawn before the second event: `edit_date` is the cut.
  const drawn = new Date();
  await new Promise((r) => setTimeout(r, 1100));
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { stateId: stateOf("started") } }]);
  const answer = await press(chatId, `r:0:${id}`, drawn, true);
  expect(answer.text, "the newer event keeps the line").toMatch(/1 unread/);
  const [mark] = await db
    .select()
    .from(inboxMark)
    .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id)));
  expect(mark && mark.readId > 0, "read up to the first event").toBeTruthy();
  const now = await press(chatId, `r:0:${id}`);
  expect(now.text).toMatch(/Nothing unread/);
});

test("a chat linked to two accounts takes no commands and no buttons", async () => {
  const { chatId } = await person();
  const other = await addMember(f.ws.workspaceId, "member");
  await db.insert(telegramChat).values({ userId: other.id, chatId, name: "Ann", actions: true });
  await newIssue(other.id, { title: "Theirs" });
  expect((await say(chatId, { text: "/new Whose is it" })).text).toMatch(/more than one recursiva account/);
  expect(await db.select().from(issue).where(eq(issue.title, "Whose is it"))).toStrictEqual([]);
  expect<unknown>(await press(chatId, "my:0")).toStrictEqual({});
  expect(answered.at(-1)!.text!).toMatch(/more than one recursiva account/);
});

test("/new: an issue in the project of the person's last one; a photo as its caption is attached", async () => {
  const { me, chatId } = await person();
  expect((await say(chatId, { text: "/new Something" })).text).toMatch(/Which project\? Name it with #: #/);
  await newIssue(me.id, { title: "Mine" });
  expect((await say(chatId, { text: "/new" })).text).toMatch(/Write the title/);

  const made = await say(chatId, { text: "/new Fix the sign-in page" });
  const key = new RegExp(`<code>(${ISSUE_KEY})</code>`).exec(made.text)![1]!;
  expect(key.startsWith(`${f.refs.project.key}-`)).toBeTruthy();
  const [row] = await db
    .select()
    .from(issue)
    .where(and(eq(issue.createdById, me.id), eq(issue.title, "Fix the sign-in page")));
  expect(row!.projectId).toBe(f.refs.project.id);

  expect(
    (await say(chatId, { caption: "/new Lost photo", photo: [{ file_id: "missing", file_size: 30 }] })).text,
  ).toMatch(/did not give the file/);
  expect(await db.select().from(issue).where(eq(issue.title, "Lost photo")), "no issue without its file").toStrictEqual(
    [],
  );

  files.set("ph-1", Buffer.from("\x89PNG\r\n\x1a\n not really a picture"));
  const withPhoto = await say(chatId, {
    caption: "/new Broken button",
    photo: [
      { file_id: "ph-0", file_size: 10 },
      { file_id: "ph-1", file_size: 30 },
    ],
  });
  expect(withPhoto.text).toMatch(/with the file attached/);
  const [p] = await db
    .select()
    .from(issue)
    .where(and(eq(issue.createdById, me.id), eq(issue.title, "Broken button")));
  const [att] = await db.select().from(attachment).where(eq(attachment.issueId, p!.id));
  expect(att!.kind).toBe("file");
  expect(att!.title).toBe("photo.jpg");
  const [stored] = await db
    .select()
    .from(blob)
    .where(and(eq(blob.workspaceId, f.ws.workspaceId), eq(blob.sha256, att!.sha256!)));
  expect(stored!.size).toBe(30);

  await db
    .update(schema.member)
    .set({ role: "guest" })
    .where(and(eq(schema.member.workspaceId, f.ws.workspaceId), eq(schema.member.userId, me.id)));
  forgetRoles();
  expect((await say(chatId, { text: "/new Not allowed" })).text, "no project the person may write in").toMatch(
    /cannot create issues in any project/,
  );
});

test("/mute: only urgent issues come until then; /mute off ends it", async () => {
  const { me, chatId } = await person();
  await setPrefs(
    me.id,
    { ...NOTIFY_DEFAULTS, seen: false, quiet: null, rules: { assigned: { telegram: "now" } } },
    "UTC",
  );
  expect((await say(chatId, { text: "/mute 2h" })).text).toMatch(/Muted until \d\d:\d\d|Muted until \w{3} \d\d:\d\d/);
  const [c] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(Math.abs(Date.parse(c!.mutedUntil!) - Date.now() - 2 * 3_600_000) < 60_000).toBeTruthy();
  expect((await say(chatId, { text: "/mute forever" })).text).toMatch(/how long/);

  const quiet = await newIssue(f.ws.ownerId, { title: "Quiet one" });
  const loud = await newIssue(f.ws.ownerId, { title: "Loud one", priority: 1 });
  for (const id of [quiet, loud])
    await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const got = await deliver(chatId);
  expect(got.length).toBe(1);
  expect(got[0]!.html).toMatch(/urgent/);
  const [dropped] = await db
    .select()
    .from(notifyOutbox)
    .where(and(eq(notifyOutbox.userId, me.id), eq(notifyOutbox.issueId, quiet), eq(notifyOutbox.channel, "telegram")));
  expect(dropped!.status).toBe("dropped");

  expect((await say(chatId, { text: "/mute off" })).text).toMatch(/on again/);
  const [after] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(after!.mutedUntil).toBe(null);
});

test("/new reads #project @who !priority +label and long keys; lines after the first are the description (PLNR-359)", async () => {
  const { me, chatId } = await person();
  await newIssue(me.id, { title: "Mine" });
  const { other, otherLabels } = f.refs;
  const made = async (title: string) =>
    (
      await db
        .select()
        .from(issue)
        .where(and(eq(issue.createdById, me.id), eq(issue.title, title)))
    )[0];

  const one = await say(chatId, {
    text: `/new Rotate the keys #${other.key.toLowerCase()} !high +"${otherLabels[0]!.name}" due:tomorrow\nOld ones expire on Friday.\nCheck the backups too.`,
  });
  expect(one.text).toMatch(new RegExp(`<code>${other.key}-\\d+</code>`));
  const row = (await made("Rotate the keys"))!;
  expect(row.projectId).toBe(other.id);
  expect(row.priority).toBe(2);
  expect(row.labelIds).toStrictEqual([otherLabels[0]!.id]);
  expect(row.assigneeIds, "the author when no @").toStrictEqual([me.id]);
  expect(row.dueDate).toBeTruthy();
  const [doc] = await db.select().from(schema.document).where(eq(schema.document.id, row.id));
  expect(JSON.stringify(doc!.doc)).toMatch(/Old ones expire on Friday/);

  await say(chatId, { text: '/new "Fix !important handling" @none' });
  expect(
    (await made("Fix !important handling"))!.assigneeIds,
    "@none leaves it unassigned; quotes keep text",
  ).toStrictEqual([]);
  expect((await made("Fix !important handling"))!.projectId, "no #: the project of the person's last issue").toBe(
    other.id,
  );

  const typo = await say(chatId, { text: "/new Typo !urgnt" });
  expect(typo.text).toBe("No priority named &quot;urgnt&quot;. Did you mean !urgent? Nothing was created.");
  expect((await say(chatId, { text: "/new Typo priority:urgnt" })).text).toMatch(/Did you mean priority:urgent\?/);
  expect((await say(chatId, { text: "/new Typo group:started" })).text).toMatch(/narrows a list/);
  expect((await say(chatId, { text: "/new Typo #nope" })).text).toMatch(/No project &quot;nope&quot;\. Name it with #/);
  expect((await say(chatId, { text: "/new Typo !high !low" })).text).toMatch(/One priority only/);
  expect(await made("Typo"), "nothing created on an error").toBe(undefined);
});

test("/mute alone: the state, and buttons that change it", async () => {
  const { me, chatId } = await person();
  await setPrefs(me.id, { ...NOTIFY_DEFAULTS, seen: false, quiet: null, rules: {} }, "UTC");
  const mutedUntil = async () =>
    (await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id)))[0]!.mutedUntil;

  const on = await say(chatId, { text: "/mute" });
  expect(on.text).toBe("Notifications are on.");
  expect(
    buttons(on).map((b) => [b.text, b.callback_data]),
    "no Off while on",
  ).toStrictEqual([
    ["1h", "mu:60"],
    ["2h", "mu:120"],
    ["Until 09:00", "mu:am"],
  ]);
  expect(await mutedUntil(), "asking does not mute").toBe(null);

  const hour = await press(chatId, "mu:60");
  expect(hour.method).toBe("editMessageText");
  expect(hour.message_id).toBe(40);
  expect(hour.text).toMatch(/Muted until \d\d:\d\d|Muted until \w{3} \d\d:\d\d/);
  expect(hour.text).toMatch(/Urgent issues still come/);
  expect(Math.abs(Date.parse((await mutedUntil())!) - Date.now() - 3_600_000) < 60_000).toBeTruthy();
  expect(buttons(hour).map((b) => b.callback_data)).toStrictEqual(["mu:60", "mu:120", "mu:am", "mu:off"]);
  expect((await say(chatId, { text: "/mute" })).text).toMatch(/^Muted until/);

  await press(chatId, "mu:120");
  expect(Math.abs(Date.parse((await mutedUntil())!) - Date.now() - 2 * 3_600_000) < 60_000).toBeTruthy();

  const morning = await press(chatId, "mu:am");
  const until = new Date((await mutedUntil())!);
  expect(until.getUTCHours()).toBe(9);
  expect(until.getUTCMinutes()).toBe(0);
  expect(until.getTime() > Date.now() && until.getTime() - Date.now() <= 86_400_000, "the next 09:00").toBeTruthy();
  expect(morning.text).toMatch(/Muted until/);

  const off = await press(chatId, "mu:off");
  expect(off.text).toBe("Notifications are on.");
  expect(buttons(off).some((b) => b.callback_data === "mu:off")).toBe(false);
  expect(await mutedUntil()).toBe(null);

  await press(chatId, "mu:30");
  expect(Math.abs(Date.parse((await mutedUntil())!) - Date.now() - 30 * 60_000) < 60_000).toBeTruthy();
  await press(chatId, "mu:99999");
  expect(
    Math.abs(Date.parse((await mutedUntil())!) - Date.now() - 30 * 60_000) < 60_000,
    "an out-of-range choice changes nothing",
  ).toBeTruthy();
  expect((await say(chatId, { text: "/mute off" })).text).toMatch(/on again/);
  expect(await mutedUntil()).toBe(null);
});

test("a mute button in a chat nobody linked is refused", async () => {
  const res = await press(987_654, "mu:60");
  expect<unknown>(res.method).toBe(undefined);
  expect(answered.at(-1)?.text ?? "").toMatch(/not connected/);
});

/** A notification of an issue assigned to a new member, sent to their chat; the message with its buttons. */
async function notified(actions = true) {
  const { me, chatId } = await person("member", actions);
  await setPrefs(
    me.id,
    { ...NOTIFY_DEFAULTS, seen: false, quiet: null, rules: { assigned: { telegram: "now" } } },
    "UTC",
  );
  const id = await newIssue(f.ws.ownerId, { title: "Snooze me" });
  await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const message = (await deliver(chatId))[0]!;
  return { me, chatId, id, message };
}
type Shown = { text: string; url?: string; callback_data?: string };
const shown = (a: unknown) => ((a as Answer).reply_markup?.inline_keyboard.flat() ?? []) as Shown[];

test("a notification carries Open and Snooze 2h; Snooze 2h snoozes the line, says until when, and keeps Open", async () => {
  const { me, chatId, id, message } = await notified();
  const [open, snooze, more] = message.opts.buttons![0]!;
  expect(more).toStrictEqual({ text: "⋯", data: `c:x:${id}` });
  expect(snooze).toStrictEqual({ text: "Snooze 2h", data: `sn:${id}` });
  expect(message.opts.buttons!.length).toBe(1);
  expect((open as { url: string }).url).toMatch(new RegExp(`^https://plan\\.example\\.test/.+/browse/${ISSUE_KEY}$`));

  const at = Date.now();
  const answer = await press(chatId, `sn:${id}`);
  const [mark] = await db
    .select()
    .from(inboxMark)
    .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id)));
  expect(
    mark && Math.abs(Date.parse(mark.snoozedUntil!) - at - 2 * 3_600_000) < 60_000,
    "snoozed for two hours",
  ).toBeTruthy();
  expect(mark!.snoozedId > 0).toBeTruthy();
  const toast = answered.findLast((x) => x.callbackId === `qsn:${id}`)!.text!;
  expect(toast).toMatch(/^Snoozed until \d\d:\d\d$/);
  expect(answer.method).toBe("editMessageReplyMarkup");
  // Open links to the server's public address; the tests have none, so the redrawn message leaves it out (replyMarkup).
  expect(shown(answer).map((b) => b.text)).toStrictEqual([toast, "⋯"]);

  // Again: a word, nothing changes.
  const again = await press(chatId, `sn:${id}`);
  const [same] = await db
    .select()
    .from(inboxMark)
    .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id)));
  expect(same!.snoozedUntil).toBe(mark!.snoozedUntil);
  expect(answered.findLast((x) => x.callbackId === `qsn:${id}`)!.text!).toMatch(/^Already snoozed until \d\d:\d\d$/);
  expect(shown(again).map((b) => b.text)).toStrictEqual([toast, "⋯"]);
});

test("Snooze 2h from a chat that is not linked, or for an issue the person cannot read any more, changes nothing", async () => {
  const { me, chatId, id } = await notified();
  const stranger = await press(777_001, `sn:${id}`);
  expect<unknown>(stranger).toStrictEqual({});
  expect(answered.findLast((x) => x.callbackId === `qsn:${id}`)!.text!).toMatch(/not connected/);
  expect(
    await db
      .select()
      .from(inboxMark)
      .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id))),
  ).toStrictEqual([]);

  await db
    .delete(schema.member)
    .where(and(eq(schema.member.workspaceId, f.ws.workspaceId), eq(schema.member.userId, me.id)));
  forgetRoles();
  expect<unknown>(await press(chatId, `sn:${id}`)).toStrictEqual({});
  expect(answered.findLast((x) => x.callbackId === `qsn:${id}`)!.text).toBe("You cannot see this issue any more");
  expect<unknown>(await press(chatId, "sn:not-an-id")).toStrictEqual({});
  expect(
    await db
      .select()
      .from(inboxMark)
      .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id))),
  ).toStrictEqual([]);
});

/** A button pressed on a message whose text Telegram sends along, as it does for every callback. */
const pressOn = (chatId: number, data: string, text: string) => press(chatId, data, new Date(), false, text);
/** The plain text of an answer: what Telegram sends back as the message's `text`. */
const plain = (a: Answer) => a.text.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");

test("/find: short forms, a key, free text; the list is five at a time, newest update first", async () => {
  const { chatId } = await person();
  const word = `zebra${Date.now()}`;
  const label = f.refs.labels[0]!;
  const key = f.refs.project.key;
  const urgent = await newIssue(f.ws.ownerId, { title: `${word} urgent`, priority: 1, labelIds: [label.id] });
  for (let i = 0; i < 6; i++) await newIssue(f.ws.ownerId, { title: `${word} plain ${i}`, priority: 3 });

  const text = await say(chatId, { text: `/find ${word}` });
  expect(text.method).toBe("sendMessage");
  expect(text.text).toMatch(new RegExp(`<b>Find</b> · ${word} · 1–5 of 7`));
  expect((text.text.match(/<code>/g) ?? []).length).toBe(5);
  expect(text.text).toMatch(new RegExp(`<code>${key}-\\d+</code> · `));
  expect(text.text, "the newest first").toMatch(/plain 5/);
  expect(buttons(text)).toStrictEqual([{ text: "More", callback_data: "f:5" }]);

  const one = await say(chatId, { text: `/find !urgent ${word}` });
  expect(one.text).toMatch(/urgent<\/a>/);
  expect((one.text.match(/<code>/g) ?? []).length).toBe(1);
  expect(buttons(one)).toStrictEqual([]);
  expect((await say(chatId, { text: `/find +${label.name} #${key} ${word}` })).text.includes("urgent</a>")).toBe(true);
  expect(
    (await say(chatId, { text: `/find #${key} ${word} @me` })).text.includes("Nothing found."),
    "nobody assigned me",
  ).toBe(true);
  const [row] = await db.select({ number: issue.number }).from(issue).where(eq(issue.id, urgent));
  expect((await say(chatId, { text: `/find ${key}-${row!.number}` })).text, "a long key").toMatch(/urgent<\/a>/);
});

test("/find: More and Previous read the query back from the message being redrawn", async () => {
  const { chatId } = await person();
  const word = `quokka${Date.now()}`;
  for (let i = 0; i < 7; i++) await newIssue(f.ws.ownerId, { title: `${word} ${i}` });
  const first = await say(chatId, { text: `/find ${word}` });
  const more = await pressOn(chatId, "f:5", plain(first));
  expect(more.method).toBe("editMessageText");
  expect(more.message_id).toBe(40);
  expect(more.text).toMatch(new RegExp(`${word} · 6–7 of 7`));
  expect(buttons(more)).toStrictEqual([{ text: "Previous", callback_data: "f:0" }]);
  const back = await pressOn(chatId, "f:0", plain(more));
  expect(back.text).toMatch(new RegExp(`${word} · 1–5 of 7`));
  expect(buttons(back).length === 1 && buttons(back)[0]!.text === "More").toBeTruthy();
  expect(Buffer.byteLength(buttons(back)[0]!.callback_data) <= 64).toBeTruthy();
  expect((await pressOn(chatId, "f:5", "Something else")).text, "a message that is not a /find answer").toMatch(
    /Search issues/,
  );
});

test("/find: an error with a suggestion in the form typed; nothing found; no query", async () => {
  const { chatId } = await person();
  const word = `ocelot${Date.now()}`;
  await newIssue(f.ws.ownerId, { title: word, priority: 1 });
  const typo = await say(chatId, { text: `/find ${word} !urgnt` });
  expect(typo.text).toMatch(/<b>Find<\/b> · \S+ !urgnt\n.*urgnt.*Did you mean !urgent\?/);
  expect(typo.text, "the valid part still applies").toMatch(new RegExp(`${word}</a>`));
  expect((await say(chatId, { text: `/find ${word} priority:urgnt` })).text).toMatch(/Did you mean priority:urgent\?/);
  expect((await say(chatId, { text: `/find ${word} #NOSUCH` })).text).toMatch(/No project named &quot;NOSUCH&quot;/);
  expect((await say(chatId, { text: `/find nothing${word}` })).text).toMatch(/Nothing found\./);
  const none = await say(chatId, { text: "/find" });
  expect(none.text).toMatch(/Search issues/);
  expect(none.text).toMatch(/#INFRA/);
  expect(TELEGRAM_COMMANDS.some((c) => c.command === "find")).toBeTruthy();
});

test("/inbox: tabs Unread and All; Read buttons stay on Unread; a Waiting on you button of an old message opens All", async () => {
  const { me, chatId } = await person();
  const assigned = await newIssue(f.ws.ownerId, { title: "Waiting one", stateId: stateOf("unstarted") });
  const mentioned = await newIssue(f.ws.ownerId, { title: "Just assigned and started", stateId: stateOf("started") });
  for (const id of [assigned, mentioned])
    await tx(f.ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [me.id] } }]);
  const unread = await say(chatId, { text: "/inbox" });
  expect(unread.text).toMatch(/<b>Inbox<\/b> · 2 unread/);
  expect(buttons(unread).filter((b) => /Unread|Waiting|All/.test(b.text))).toStrictEqual([
    { text: "• Unread", callback_data: "i:0" },
    { text: "All", callback_data: "ia:0" },
  ]);
  expect(buttons(unread).some((b) => b.text === "Mark all read")).toBeTruthy();

  // The tab went (RSVA-572: what waits is /my); its button on a message drawn before opens All.
  const old = await press(chatId, "iw:0");
  expect(old.text).toMatch(/<b>Inbox<\/b> · All · 2/);
  expect(!buttons(old).some((b) => b.text.startsWith("Read ") || b.callback_data === "ra")).toBeTruthy();

  // Read lines leave Unread but stay in All.
  await press(chatId, "ra");
  const all = await press(chatId, "ia:0");
  expect(all.text).toMatch(/<b>Inbox<\/b> · All · 2/);
  expect(buttons(all).some((b) => b.text === "• All")).toBeTruthy();
  expect((await press(chatId, "i:0")).text).toMatch(/Nothing unread/);
  expect(
    buttons(await press(chatId, "i:0")).some((b) => b.callback_data === "ia:0"),
    "the tabs stay on an empty tab",
  ).toBeTruthy();
});

test("notifications only: a notification has Open alone, and the chat takes no commands but /mute and /help (RSVA-496)", async () => {
  const { me, chatId, id, message } = await notified(false);
  expect(message.opts.buttons).toStrictEqual([
    [{ text: "Open", url: (message.opts.buttons![0]![0] as { url: string }).url }],
  ]);
  for (const text of ["/my", "/inbox", "/find snooze", "/triage", "/new Not from here", "PLNR-1", "just words"])
    expect((await say(chatId, { text })).text, text).toMatch(/notifications only/);
  expect(
    (
      await say(chatId, {
        caption: "/new From a photo",
        photo: [{ file_id: "p1", file_unique_id: "u1", width: 1, height: 1 }],
      })
    ).text,
  ).toMatch(/notifications only/);
  expect<unknown>(
    await say(chatId, { media_group_id: "a1", photo: [{ file_id: "p2", file_unique_id: "u2", width: 1, height: 1 }] }),
    "an album's photo without a caption is not answered",
  ).toStrictEqual({});
  expect(
    await db
      .select()
      .from(issue)
      .where(and(eq(issue.workspaceId, f.ws.workspaceId), eq(issue.title, "Not from here"))),
  ).toStrictEqual([]);
  const help = await say(chatId, { text: "/help" });
  expect(help.text).toMatch(/\/mute 2h/);
  expect(help.text).toMatch(/notifications only/);
  expect((await say(chatId, { text: "/mute 1h" })).text).toMatch(/urgent/i);
  const [chat] = await db.select().from(telegramChat).where(eq(telegramChat.userId, me.id));
  expect(chat!.mutedUntil, "/mute still works").toBeTruthy();

  // A button drawn while actions were on: refused when pressed, and nothing changes.
  for (const data of [`sn:${id}`, `c:x:${id}`, "my:0", "ra:0"]) {
    expect<unknown>(await press(chatId, data), data).toStrictEqual({});
    expect(answered.findLast((x) => x.callbackId === `q${data}`)!.text!, data).toMatch(/notifications only/);
  }
  expect(
    await db
      .select()
      .from(inboxMark)
      .where(and(eq(inboxMark.userId, me.id), eq(inboxMark.issueId, id))),
    "not snoozed, not read",
  ).toStrictEqual([]);
});
