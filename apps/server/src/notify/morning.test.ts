import { expect, test } from "bun:test";
import { NOTIFY_DEFAULTS } from "@rsva/protocol";
import { eq } from "drizzle-orm";
import { db, schema } from "../db.ts";
import { TelegramError } from "../telegram/api.ts";
import { fakeTelegram } from "../telegram/fake.ts";
import { addMember } from "../test/helpers.ts";
import { collect, notifyFixture } from "./fixture.ts";
import { sendMornings } from "./morning.ts";

const { accountSettings, telegramChat } = schema;
const ORIGIN = "https://plan.example.test";
const log = { error: (e: unknown) => expect.unreachable(String(e)) };

const { f, newIssue, person, newCycle } = notifyFixture();
const { api, sent, refusing } = fakeTelegram();

test("due today and the cycles of the day set to Instantly: one mail at the digest time, once a day", async () => {
  const me = await person({ rules: { due: { email: "now" } } });
  const other = await addMember(f.ws.workspaceId, "member");
  await newIssue(f.ws.ownerId, { title: "Renew the certificate", assigneeIds: [me.id], dueDate: "2026-11-10" });
  await newIssue(f.ws.ownerId, { title: "Not yet", assigneeIds: [me.id], dueDate: "2026-11-11" });
  const done = f.refs.states.find((s) => s.group === "completed")!;
  await newIssue(f.ws.ownerId, {
    title: "Already done",
    assigneeIds: [me.id],
    dueDate: "2026-11-10",
    stateId: done.id,
  });
  const starts = await newCycle({ leadId: me.id, startDate: "2026-11-10", endDate: "2026-11-23" });
  const ends = await newCycle({ leadId: me.id, startDate: "2026-10-27", endDate: "2026-11-10" });
  const notMine = await newCycle({ leadId: other.id, startDate: "2026-11-10", endDate: "2026-11-23" });
  const completed = await newCycle({
    leadId: me.id,
    startDate: "2026-10-27",
    endDate: "2026-11-10",
    completedAt: "2026-11-09T18:00:00Z",
  });

  const { mails, mailer } = collect();
  const mine = () => mails.filter((m) => m.to === me.email);
  await sendMornings(mailer, ORIGIN, log, null, new Date("2026-11-10T07:59:00Z"));
  expect(mine().length, "not before the digest time").toBe(0);
  await sendMornings(mailer, ORIGIN, log, null, new Date("2026-11-10T08:00:00Z"));
  expect(mine().length).toBe(1);
  const m = mine()[0]!;
  expect(m.subject).toBe("Tuesday, Nov 10: 1 issue due today, 2 cycles starting or ending");
  expect(m.text).toMatch(/Due today\n- \S+ Renew the certificate\n/);
  expect(m.text).not.toMatch(/Not yet|Already done/);
  expect(m.text).toMatch(
    new RegExp(
      `- ${starts} Sprint \\d+ \\(Starts today, ends Nov 23\\)\n  ${ORIGIN}/${f.ws.slug}/projects/${f.refs.project.key}/cycles/\\d+`,
    ),
  );
  expect(m.text).toMatch(new RegExp(`- ${ends} Sprint \\d+ \\(Ends today\\)`));
  expect(
    !m.text.includes(`${notMine} `) && !m.text.includes(`${completed} `),
    "only cycles the person leads and not completed",
  ).toBeTruthy();
  expect(m.headers!["List-Unsubscribe"]!).toMatch(/\/notify\/unsubscribe\?u=/);

  await sendMornings(mailer, ORIGIN, log, null, new Date("2026-11-10T15:00:00Z"));
  expect(mine().length, "once a day").toBe(1);
});

test("Telegram set to Instantly gets one message; a chat that refuses for good is marked and its part goes by email", async () => {
  const me = await person({ rules: { due: { telegram: "now" } } });
  const chatId = 700_000_000 + Math.floor(Math.random() * 1_000_000);
  await db.insert(telegramChat).values({ userId: me.id, chatId, name: "Ann" });
  await newIssue(f.ws.ownerId, { title: "Call the registrar", assigneeIds: [me.id], dueDate: "2026-11-13" });

  const { mails, mailer } = collect();
  await sendMornings(mailer, ORIGIN, log, api, new Date("2026-11-13T09:00:00Z"));
  const msg = sent.filter((s) => s.chatId === chatId);
  expect(msg.length).toBe(1);
  expect(msg[0]!.html).toMatch(
    /^<b>Due today<\/b>\n<code>\S+<\/code> <a href="[^"]+\/browse\/\S+">Call the registrar<\/a>$/,
  );
  expect(mails.filter((m) => m.to === me.email).length, "email stays Digest").toBe(0);

  // The next day the person has blocked the bot.
  await newIssue(f.ws.ownerId, { title: "Sign the lease", assigneeIds: [me.id], dueDate: "2026-11-14" });
  await refusing(new TelegramError(403, "Forbidden: bot was blocked by the user"), () =>
    sendMornings(mailer, ORIGIN, log, api, new Date("2026-11-14T09:00:00Z")),
  );
  const [chat] = await db
    .select({ error: telegramChat.error })
    .from(telegramChat)
    .where(eq(telegramChat.userId, me.id));
  expect(chat!.error).toBe("Bot blocked");
  const mine = mails.filter((m) => m.to === me.email);
  expect(mine.length).toBe(1);
  expect(mine[0]!.text).toMatch(/Due today\n- \S+ Sign the lease/);
});

test("a workspace on Only about me, or a person met for the first time, gets no morning notice", async () => {
  const me = await person({ rules: { due: { email: "now" } }, workspaces: { [f.ws.workspaceId]: "me" } });
  const fresh = await addMember(f.ws.workspaceId, "member");
  await db.insert(accountSettings).values({
    userId: fresh.id,
    timeZone: "UTC",
    notifications: { ...NOTIFY_DEFAULTS, rules: { due: { email: "now" } } },
  });
  await newIssue(f.ws.ownerId, { title: "Rotate the keys", assigneeIds: [me.id, fresh.id], dueDate: "2026-11-15" });
  const { mails, mailer } = collect();
  await sendMornings(mailer, ORIGIN, log, null, new Date("2026-11-15T08:30:00Z"));
  expect(mails.filter((m) => m.to === me.email).length).toBe(0);
  expect(mails.filter((m) => m.to === fresh.email).length, "first meeting: today counts as sent").toBe(0);
});
