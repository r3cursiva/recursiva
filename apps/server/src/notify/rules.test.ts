import { expect, test } from "bun:test";
import {
  NOTIFY_DEFAULTS,
  NOTIFY_PRESETS,
  NOTIFY_ROWS,
  TELEGRAM_STARTS,
  afterQuiet,
  delivery,
  notifyEvent,
  unsubscribed,
  withCell,
  withPreset,
  workspaceAllows,
} from "@rsva/protocol";

test("a cell set back to its default leaves the person's changes", () => {
  const p = withCell(NOTIFY_DEFAULTS, "comment", "email", "now");
  expect(p.rules).toStrictEqual({ comment: { email: "now" } });
  expect(delivery(p, "comment", "email")).toBe("now");
  expect(withCell(p, "comment", "email", "digest").rules, "digest is the comment's default").toStrictEqual({});
});

test("a preset sets one channel's every cell", () => {
  const all = withPreset(NOTIFY_DEFAULTS, "email", NOTIFY_PRESETS[1].pick);
  expect(delivery(all, "state", "email")).toBe("now");
  expect(delivery(all, "state", "telegram")).toBe("off");
  const waiting = withPreset(all, "email", NOTIFY_PRESETS[0].pick);
  expect(delivery(waiting, "assigned", "email")).toBe("digest");
  expect(delivery(waiting, "mention", "email")).toBe("now");
  const digest = withPreset(all, "email", NOTIFY_PRESETS[2].pick);
  expect(delivery(digest, "mention", "email")).toBe("digest");
});

test("what should come to Telegram: no digest there, so the same as email takes only email's Instantly", () => {
  const start = (id: (typeof TELEGRAM_STARTS)[number]["id"], p = NOTIFY_DEFAULTS) =>
    withPreset(p, "telegram", (r) => TELEGRAM_STARTS.find((s) => s.id === id)!.pick(r, p));
  const waiting = start("waiting");
  expect(NOTIFY_ROWS.filter((r) => delivery(waiting, r.id, "telegram") === "now").map((r) => r.id)).toStrictEqual([
    "plan",
    "review",
    "mention",
  ]);
  const asEmail = start("email");
  // Email: assigned now, reply and comment in the digest, state off.
  expect(delivery(asEmail, "assigned", "telegram")).toBe("now");
  expect(delivery(asEmail, "reply", "telegram")).toBe("off");
  expect(delivery(asEmail, "comment", "telegram")).toBe("off");
  const all = start("everything");
  for (const r of NOTIFY_ROWS) expect(delivery(all, r.id, "telegram"), r.id).toBe("now");
  for (const r of NOTIFY_ROWS)
    expect(delivery(all, r.id, "email"), "email untouched").toBe(delivery(NOTIFY_DEFAULTS, r.id, "email"));
});

test("unsubscribing turns every email cell, the digest and the weekly summary off", () => {
  const p = unsubscribed({ ...NOTIFY_DEFAULTS, weekly: true });
  for (const r of NOTIFY_ROWS) expect(delivery(p, r.id, "email"), r.id).toBe("off");
  expect(delivery(p, "mention", "telegram"), "Telegram is not email").toBe("now");
  expect(p.digest.on).toBe(false);
  expect(p.weekly).toBe(false);
});

test("an inbox kind maps to its row; a review by an agent is a plan", () => {
  expect(notifyEvent("review", true)).toBe("plan");
  expect(notifyEvent("review", false)).toBe("review");
  expect(notifyEvent("approved", false)).toBe("state");
  expect(notifyEvent("mention", true)).toBe("mention");
});

test("only about me keeps what is addressed to the person", () => {
  const p = { ...NOTIFY_DEFAULTS, workspaces: { w: "me" as const, x: "off" as const } };
  expect(workspaceAllows(p, "w", "mention")).toBe(true);
  expect(workspaceAllows(p, "w", "comment")).toBe(false);
  expect(workspaceAllows(p, "x", "mention")).toBe(false);
  expect(workspaceAllows(p, "other", "comment")).toBe(true);
});

test("quiet hours across midnight hold a message until they end, in the person's zone", () => {
  const quiet = { from: "22:00", to: "08:00" };
  // 23:30 in Sofia (UTC+2 in November) is 21:30 UTC: held until 08:00 Sofia, 06:00 UTC.
  expect(afterQuiet(new Date("2026-11-03T21:30:20Z"), quiet, "Europe/Sofia").toISOString()).toBe(
    "2026-11-04T06:00:00.000Z",
  );
  // 07:59 Sofia: one minute.
  expect(afterQuiet(new Date("2026-11-04T05:59:00Z"), quiet, "Europe/Sofia").toISOString()).toBe(
    "2026-11-04T06:00:00.000Z",
  );
  // 12:00 Sofia: at once.
  const noon = new Date("2026-11-04T10:00:00Z");
  expect(afterQuiet(noon, quiet, "Europe/Sofia")).toBe(noon);
  expect(afterQuiet(noon, null, "Europe/Sofia")).toBe(noon);
});

test("quiet hours end on the wall clock across a change to and from daylight saving; no zone, no quiet hours", () => {
  const quiet = { from: "22:00", to: "08:00" };
  // Berlin, 2026-10-24 23:00 CEST (21:00 UTC): clocks go back that night, 08:00 CET is 07:00 UTC.
  expect(afterQuiet(new Date("2026-10-24T21:00:00Z"), quiet, "Europe/Berlin").toISOString()).toBe(
    "2026-10-25T07:00:00.000Z",
  );
  // Berlin, 2027-03-27 23:00 CET (22:00 UTC): clocks go forward, 08:00 CEST is 06:00 UTC.
  expect(afterQuiet(new Date("2027-03-27T22:00:00Z"), quiet, "Europe/Berlin").toISOString()).toBe(
    "2027-03-28T06:00:00.000Z",
  );
  const night = new Date("2026-11-03T23:30:00Z");
  expect(afterQuiet(night, quiet, null)).toBe(night);
});
