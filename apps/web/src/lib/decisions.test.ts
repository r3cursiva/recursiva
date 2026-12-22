import { expect, test } from "bun:test";
import type { Decision } from "@rsva/schema/models";
import {
  buildQueue,
  canRule,
  commandOf,
  evidenceOf,
  relationsOf,
  Sitting,
  UNDO_MS,
  unblockCounts,
  type Card,
  type Entry,
} from "./decisions.ts";

const ask = (n: number, extra: Partial<Decision> = {}): Decision => ({
  id: `c${n}`,
  issueId: `i${n}`,
  kind: "question",
  question: `Question ${n}?`,
  options: [
    { label: "Yes", detail: "", why: "" },
    { label: "No", detail: "", why: "" },
    { label: "Later", detail: "", why: "" },
  ],
  recommended: 0,
  evidence: [],
  topic: null,
  criteria: [],
  closeAs: null,
  askedById: "agent",
  status: "open",
  answer: null,
  answerOption: null,
  answeredById: null,
  answeredAt: null,
  commentId: null,
  answerCommentId: null,
  ruleId: null,
  createdAt: `2026-11-0${n}T10:00:00Z`,
  ...extra,
});
const none = () => 0;

test("the queue: most unblocking first, the oldest among equals; Oldest ignores what they unblock; skipped go last", () => {
  const open = [ask(1), ask(2), ask(3)];
  const unblocks = (id: string) => ({ i2: 2, i3: 2 })[id] ?? 0;
  expect(buildQueue(open, unblocks, "unblocks").map((c) => c.id)).toStrictEqual(["c2", "c3", "c1"]);
  expect(buildQueue(open, unblocks, "oldest").map((c) => c.id)).toStrictEqual(["c1", "c2", "c3"]);
  expect(buildQueue(open, unblocks, "unblocks", ["c2"]).map((c) => c.id)).toStrictEqual(["c3", "c1", "c2"]);
});

test("unblocks counts the open issues blocked by an issue", () => {
  const of = unblockCounts(
    [
      { id: "a", blockedByIds: ["x"] },
      { id: "b", blockedByIds: ["x", "y"] },
      { id: "done", blockedByIds: ["x"] },
    ],
    (i) => i.id !== "done",
  );
  expect([of("x"), of("y"), of("z")]).toStrictEqual([2, 1, 0]);
});

test("beside the open issue the card keeps a digit and Z; the other keys are the issue's", () => {
  const card = buildQueue([ask(1)], () => 0, "oldest")[0]!;
  const key = (k: string) =>
    commandOf({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, card, false, true);
  expect(key("2")).toStrictEqual({ t: "answer", option: 1 });
  expect(key("z")).toStrictEqual({ t: "undo" });
  for (const k of ["Enter", "s", "o", "r", "a", "j", "k"]) expect(key(k), k).toBe(null);
});

test("a card's issue shows what blocks it, what it duplicates and what is related from either side, each once", () => {
  const i = (
    id: string,
    extra: Partial<{ blockedByIds: string[]; relatedIds: string[]; duplicateOfId: string | null }> = {},
  ) => ({ id, blockedByIds: [], relatedIds: [], duplicateOfId: null, ...extra });
  const all = [
    i("a", { blockedByIds: ["b"], relatedIds: ["b", "c", "gone"], duplicateOfId: "d" }),
    i("b"),
    i("c"),
    i("d"),
    i("e", { relatedIds: ["a"] }),
    i("f"),
  ];
  expect(relationsOf(all[0]!, all).map((r) => `${r.rel} ${r.issue.id}`)).toStrictEqual([
    "blocked by b",
    "duplicate of d",
    "related c",
    "related e",
  ]);
  expect(relationsOf(all[5]!, all)).toStrictEqual([]);
});

test("questions of one kind and topic with the same options are one card; a lone one, other options or another kind stay apart", () => {
  const close = (n: number, topic: string | null, options = ask(n).options) =>
    ask(n, { kind: "close", topic, options, question: `Close CORE-${n}?` });
  const open = [
    close(1, "Already shipped"),
    close(2, "Already shipped"),
    close(3, "Already shipped", [
      { label: "Close", detail: "", why: "" },
      { label: "Keep", detail: "", why: "" },
    ]),
    close(4, "Duplicates"),
    close(5, null),
    ask(6, { topic: "Already shipped" }),
  ];
  const q = buildQueue(open, (id) => (id === "i2" ? 3 : 0), "unblocks");
  const group = q.find((c) => c.members.length > 1)!;
  expect(group.members.map((m) => m.id)).toStrictEqual(["c1", "c2"]);
  expect(group.question).toBe("Already shipped: close 2 issues?");
  expect(group.unblocks).toBe(3);
  expect(group.each).toStrictEqual([0, 3]);
  expect(q.length, "c3, c4, c5 and the question c6 are cards of their own").toBe(5);
});

test("issues moved counts what the answers changed: a close's close and a hand-over, not a kept issue or a question", () => {
  const s = new Sitting(() => {}, clock());
  const close = buildQueue([ask(1, { kind: "close", closeAs: "done" })], none, "oldest")[0]!;
  const keep = buildQueue([ask(2, { kind: "close", closeAs: "done" })], none, "oldest")[0]!;
  const hand = buildQueue([ask(3, { kind: "handoff", criteria: ["x"] })], none, "oldest")[0]!;
  s.answer(close, { option: 0, label: "Close" }, false);
  s.answer(keep, { option: 1, label: "Keep" }, false);
  s.answer(hand, { option: 0, label: "Hand it over" }, false);
  s.answer(card(), { option: 0, label: "Yes" }, false);
  expect(s.summary.moved).toBe(2);
});

test("hand-offs never group and offer no rule: each one's Done when is read before it is handed over", () => {
  const hand = (n: number) => ask(n, { kind: "handoff", topic: "small fixes", criteria: [`Fix ${n} works`] });
  const q = buildQueue([hand(1), hand(2)], none, "oldest");
  expect(q.map((c) => c.members.length)).toStrictEqual([1, 1]);
  expect(canRule(q[0]!)).toBe(false);
  expect(
    canRule(buildQueue([ask(4, { kind: "close", closeAs: "done", topic: "shipped" })], none, "oldest")[0]!),
    "nor a close: both act on the issue",
  ).toBe(false);
  expect(canRule(buildQueue([ask(3, { topic: "courier" })], none, "oldest")[0]!)).toBe(true);
});

const card = (options = 3, members = 1): Card =>
  buildQueue(
    [
      ask(1, { options: ask(1).options.slice(0, options) }),
      ...Array.from({ length: members - 1 }, (_, i) => ask(i + 2)),
    ],
    none,
    "oldest",
  )[0]!;
const key = (key: string, mods: Partial<KeyboardEvent> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test("keys: a digit answers with its option, Enter the recommendation, S skips, O opens; a digit past the options does nothing", () => {
  const c = { ...card(), recommended: 2 };
  expect(commandOf(key("2"), c)).toStrictEqual({ t: "answer", option: 1 });
  expect(commandOf(key("4"), c)).toBe(null);
  expect(commandOf(key("Enter"), c)).toStrictEqual({ t: "answer", option: 2 });
  expect(commandOf(key("s"), c)).toStrictEqual({ t: "skip" });
  expect(commandOf(key("S", { shiftKey: true }), c)).toStrictEqual({ t: "skip" });
  expect(commandOf(key("o"), c)).toStrictEqual({ t: "open" });
  expect(commandOf(key("z"), c)).toStrictEqual({ t: "undo" });
  expect(commandOf(key("z"), null), "Z undoes on the empty queue too").toStrictEqual({ t: "undo" });
  expect(commandOf(key("1"), null)).toBe(null);
  expect(commandOf(key("1", { metaKey: true }), c), "⌘1 is the browser's").toBe(null);
  expect([commandOf(key("j"), c), commandOf(key("k"), c)]).toStrictEqual([
    { t: "move", by: 1 },
    { t: "move", by: -1 },
  ]);
  expect(commandOf(key("x"), c), "X checks in a group only").toBe(null);
  expect(commandOf(key("Enter"), c, true), "Enter on a focused button presses that button").toBe(null);
  expect(commandOf(key(" "), c, true)).toBe(null);
  expect(commandOf(key("2"), c, true), "a digit still answers").toStrictEqual({ t: "answer", option: 1 });
});

function clock() {
  let now = 0;
  const due: { at: number; f: () => void; id: number }[] = [];
  let n = 0;
  return {
    now: () => now,
    set: (f: () => void, ms: number) => {
      due.push({ at: now + ms, f, id: ++n });
      return n as unknown as ReturnType<typeof setTimeout>;
    },
    clear: (t: ReturnType<typeof setTimeout>) => {
      const i = due.findIndex((d) => d.id === (t as unknown as number));
      if (i >= 0) due.splice(i, 1);
    },
    tick(ms: number) {
      now += ms;
      for (const d of due.filter((x) => x.at <= now)) {
        due.splice(due.indexOf(d), 1);
        d.f();
      }
    },
  };
}

test("an answer is held for the undo window, then posted; Z within it takes the last one back and nothing is posted", () => {
  const posted: Entry[] = [];
  const c = clock();
  const s = new Sitting((e) => posted.push(e), c);
  const a = card();
  s.answer(a, { option: 0, label: "Yes" }, false);
  expect(s.answered.has("c1"), "it leaves the queue at once").toBeTruthy();
  c.tick(UNDO_MS - 1);
  expect(posted.length).toBe(0);
  expect(s.undo()?.card.id).toBe("c1");
  expect(s.answered.size, "back in the queue").toBe(0);
  c.tick(UNDO_MS);
  expect(posted.length, "taken back: never posted").toBe(0);

  s.answer(a, { option: 1, label: "No" }, false);
  c.tick(UNDO_MS);
  expect(posted.map((e) => e.answer)).toStrictEqual([{ option: 1, label: "No" }]);
  expect(s.undo(), "posted: past undoing").toBe(null);
  expect(s.canUndo).toBe(false);
});

test("leaving the page posts what is held", () => {
  const posted: Entry[] = [];
  const s = new Sitting((e) => posted.push(e), clock());
  s.answer(card(), { text: "Ship with Speedy, but not to the islands" }, false);
  s.flush();
  expect(posted.length).toBe(1);
  s.flush();
  expect(posted.length, "once").toBe(1);
});

test("a group's unchecked members are left out of the answer and of the summary", () => {
  const s = new Sitting(() => {}, clock());
  const g = buildQueue(
    [1, 2, 3].map((n) => ask(n, { kind: "close", topic: "Duplicates", askedById: n === 3 ? "other" : "agent" })),
    (id) => (id === "i3" ? 4 : 1),
    "oldest",
  )[0]!;
  const e = s.answer(g, { option: 0, label: "Yes" }, true, g.members.slice(0, 2));
  expect(e.members.map((m) => m.id)).toStrictEqual(["c1", "c2"]);
  expect(e.rule, "a group saves no rule").toBe(false);
  expect(s.summary).toStrictEqual({ decisions: 2, moved: 2, unblocked: 2, askers: 1, minutes: 0, rules: [] });
  expect(!s.answered.has("c3"), "the unchecked one stays in the queue").toBeTruthy();
});

test("the summary counts what was answered and the rules saved, and the time from the first answer to the last", () => {
  const c = clock();
  const s = new Sitting(() => {}, c);
  s.answer(buildQueue([ask(1, { topic: "courier" })], none, "oldest")[0]!, { option: 0, label: "Yes" }, true);
  c.tick(3 * 60_000);
  const e = s.answer(buildQueue([ask(2)], () => 2, "oldest")[0]!, { text: "Not now" }, true);
  expect(e.rule, "no topic, no rule: a rule answers a topic, never a question's words").toBe(false);
  const sum = s.summary;
  expect(sum).toStrictEqual({
    decisions: 2,
    moved: 0,
    unblocked: 2,
    askers: 1,
    minutes: 3,
    rules: ["“courier” is answered “Yes”"],
  });
});

test("evidence lines: a path in backticks, an issue's key, a pull request, else a fact", () => {
  expect(evidenceOf("`backup/retention.yml:12`")).toStrictEqual({ t: "code", text: "backup/retention.yml:12" });
  expect(evidenceOf("OBASE-80")).toStrictEqual({ t: "issue", key: "OBASE-80" });
  expect(evidenceOf("#412 restic: forget policy")).toStrictEqual({ t: "pr", text: "#412 restic: forget policy" });
  expect(evidenceOf("41 orders · median €48")).toStrictEqual({ t: "fact", text: "41 orders · median €48" });
});
