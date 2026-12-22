import { expect, test } from "bun:test";
import {
  feedHolds,
  feedReaches,
  foldEdits,
  joinActs,
  layOut,
  type Edit,
  type FeedItem,
} from "@rsva/display/activity-rows";

const NOW = Date.parse("2026-11-01T18:00:00");
const at = (t: string) => new Date(`2026-11-${t}`).toISOString();
const move = (t: string, by = "a"): FeedItem => ({ at: at(t), by, move: {} });
const note = (t: string, by = "a"): FeedItem => ({ at: at(t), by });
const shape = (rows: ReturnType<typeof layOut>) =>
  rows.map((r) =>
    r.kind === "day"
      ? r.label
      : r.kind === "new"
        ? `new ${r.count}`
        : r.kind === "fold"
          ? `fold ${r.items.length}`
          : "item",
  );

test("a notification's comment: found in a thread or a reply, given up once the pages reach its time", () => {
  const thread = (id: string, createdAt: string, replies: string[] = []) => ({
    comment: { id, createdAt },
    replies: replies.map((id) => ({ id })),
  });
  const feed = {
    threads: [thread("c2", at("02T10:00:00"), ["r1"]), thread("c1", at("01T10:00:00"))],
    history: [{ at: at("01T12:00:00") }],
  };
  expect(feedHolds(feed, "c1")).toBe(true);
  expect(feedHolds(feed, "r1")).toBe(true);
  expect(feedHolds(feed, "gone")).toBe(false);
  expect(feedReaches(feed, at("01T11:00:00")), "the oldest thread is earlier").toBe(true);
  expect(feedReaches(feed, at("01T09:00:00")), "older than anything loaded: keep paging").toBe(false);
  expect(feedReaches({ threads: [], history: [] }, at("01T09:00:00"))).toBe(false);
});

test("a day mark before the first item of each day", () => {
  expect(shape(layOut([note("01T09:00:00"), note("01T10:00:00")], NOW, null, "me"))).toStrictEqual([
    "Today",
    "item",
    "item",
  ]);
  expect(shape(layOut([note("01T09:00:00")].slice(0, 0), NOW, null, "me"))).toStrictEqual([]);
  expect(
    shape(
      layOut(
        [{ ...note("01T09:00:00"), at: new Date(NOW - 86_400_000).toISOString() }, note("01T09:00:00")],
        NOW,
        null,
        "me",
      ),
    ),
  ).toStrictEqual(["Yesterday", "item", "Today", "item"]);
});

test("the new mark counts what others did since the visit, and stands before the first of it", () => {
  const items = [note("01T09:00:00"), note("01T10:00:00", "me"), note("01T11:00:00")];
  expect(shape(layOut(items, NOW, at("01T09:30:00"), "me"))).toStrictEqual(["Today", "item", "new 1", "item", "item"]);
  expect(
    shape(layOut(items.slice(0, 2), NOW, at("01T09:30:00"), "me")),
    "only the viewer's own: no mark",
  ).toStrictEqual(["Today", "item", "item"]);
});

test("state changes fold from three in a run, by one person, minutes apart", () => {
  const run = [move("01T16:58:00"), move("01T16:59:00"), move("01T17:02:00")];
  expect(shape(layOut(run, NOW, null, "me"))).toStrictEqual(["Today", "fold 3"]);
  expect(shape(layOut(run.slice(0, 2), NOW, null, "me"))).toStrictEqual(["Today", "item", "item"]);
  expect(
    shape(layOut([move("01T10:00:00"), move("01T10:05:00", "b"), move("01T10:06:00")], NOW, null, "me")),
    "two people",
  ).toStrictEqual(["Today", "item", "item", "item"]);
  expect(
    shape(layOut([move("01T09:00:00"), move("01T11:00:00"), move("01T13:00:00")], NOW, null, "me")),
    "hours apart is real progress",
  ).toStrictEqual(["Today", "item", "item", "item"]);
  expect(
    shape(
      layOut([move("01T10:00:00"), move("01T10:01:00"), note("01T10:02:00"), move("01T10:03:00")], NOW, null, "me"),
    ),
    "a comment breaks the run",
  ).toStrictEqual(["Today", "item", "item", "item", "item"]);
});

test("one act: neighbours within a minute by one person", () => {
  type T = FeedItem & { n: string[]; plain: boolean };
  const it = (t: string, n: string, by = "a", plain = true): T => ({ at: at(t), by, n: [n], plain });
  const join = (xs: T[]) =>
    joinActs(
      xs,
      (x) => x.plain,
      (run) => ({ ...run[0]!, n: run.flatMap((r) => r.n) }),
    ).map((x) => x.n.join("+"));
  expect(join([it("01T10:00:00", "p"), it("01T10:00:00", "c"), it("01T10:00:30", "d")])).toStrictEqual(["p+c+d"]);
  expect(join([it("01T10:00:00", "p"), it("01T10:02:00", "c")]), "two acts").toStrictEqual(["p", "c"]);
  expect(join([it("01T10:00:00", "p"), it("01T10:00:10", "c", "b")]), "two people").toStrictEqual(["p", "c"]);
  expect(
    join([it("01T10:00:00", "p"), it("01T10:00:10", "s", "a", false), it("01T10:00:20", "c")]),
    "a state change stands alone",
  ).toStrictEqual(["p", "s", "c"]);
});

type Change = FeedItem & { edit?: Edit };
const edit = (t: string, from: unknown, to: unknown, field = "priority", by = "a"): Change => ({
  at: at(t),
  by,
  edit: { field, from, to },
});
const clock = (t: string) => new Date(`2026-11-${t}`).toISOString().slice(11, 19);
const fold = (items: Change[]) =>
  foldEdits(items, (first, e) => ({ ...first, edit: e })).map((x) =>
    x.edit ? `${x.edit.field} ${String(x.edit.from)}>${String(x.edit.to)} ${x.at.slice(11, 19)}` : "note",
  );

test("a run of one field reads from its first value to its last, at the time of the last change", () => {
  expect(fold([edit("01T10:00:00", 1, 2), edit("01T10:00:20", 2, 3), edit("01T10:00:40", 3, 4)])).toStrictEqual([
    `priority 1>4 ${clock("01T10:00:40")}`,
  ]);
  expect(fold([edit("01T10:00:00", 1, 2)]), "one change stands as it is").toStrictEqual([
    `priority 1>2 ${clock("01T10:00:00")}`,
  ]);
});

test("a run that ends where it started shows nothing", () => {
  expect(fold([edit("01T10:00:00", 1, 2), edit("01T10:00:20", 2, 1)])).toStrictEqual([]);
  expect(
    fold([edit("01T10:00:00", null, "2026-11-03", "dueDate"), edit("01T10:00:20", "2026-11-03", undefined, "dueDate")]),
    "no value is no value",
  ).toStrictEqual([]);
  expect(
    fold([edit("01T10:00:00", 1, 2), edit("01T10:00:20", 2, 1), edit("01T10:00:40", 1, 3)]),
    "it went on",
  ).toStrictEqual([`priority 1>3 ${clock("01T10:00:40")}`]);
});

test("the minute is measured between neighbours, so a slow run stays whole", () => {
  expect(fold([edit("01T10:00:00", 1, 2), edit("01T10:00:50", 2, 3), edit("01T10:01:40", 3, 4)])).toStrictEqual([
    `priority 1>4 ${clock("01T10:01:40")}`,
  ]);
  expect(
    fold([edit("01T10:00:00", 1, 2), edit("01T10:01:00", 2, 3)]).length,
    "a full minute is a second decision",
  ).toBe(2);
});

test("another field, another person or anything else between them ends the run", () => {
  expect(
    fold([edit("01T10:00:00", 1, 2), edit("01T10:00:10", "a", "b", "title"), edit("01T10:00:20", 2, 3)]).length,
  ).toBe(3);
  expect(fold([edit("01T10:00:00", 1, 2), edit("01T10:00:10", 2, 3, "priority", "b")]).length).toBe(2);
  expect(fold([edit("01T10:00:00", 1, 2), note("01T10:00:10"), edit("01T10:00:20", 2, 1)]).length).toBe(3);
  expect(fold([note("01T10:00:00"), note("01T10:00:10")])).toStrictEqual(["note", "note"]);
});
