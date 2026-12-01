import { expect, test } from "bun:test";
import type { HistoryEntry } from "@rsva/protocol";
import { priorityName, type GithubEvent } from "@rsva/schema/models";
import {
  createdWith,
  fieldLine,
  foldParts,
  historyEvents,
  historyLines,
  REMOVED,
  type HistoryPart,
} from "@rsva/display/history";

// The shared history words (packages/display history.ts), which the web's activity and the TUI both draw. Read here as
// plain text: names from small maps, as a screen resolves them from its store; anything else reads as REMOVED says.
const names: Record<string, Record<string, string>> = {
  state: { s1: "Backlog", s2: "Done" },
  label: { l1: "bug", l9: "ui" },
  user: { u1: "Robin" },
  issue: { i1: "PLNR-9 Parent" },
  cycle: { c1: "Cycle 7" },
  project: { p1: "Sites", p2: "Shop" },
};
const word = (p: HistoryPart): string => {
  if (typeof p === "string") return p;
  if ("em" in p) return p.em;
  if ("aside" in p) return p.aside;
  if ("priority" in p) return priorityName(p.priority);
  if ("cycle" in p && typeof p.cycle !== "string") return "";
  const [kind, id] = Object.entries(p)[0] as [keyof typeof REMOVED, unknown];
  return names[kind]![id as string] ?? REMOVED[kind];
};
const say = (parts: readonly HistoryPart[]) => parts.map(word).join("");
const line = (field: string, before: unknown, after: unknown) => {
  const l = fieldLine("k", field, before, after);
  return l && say(l.parts);
};

test("one field's change in the web's words, removed ids as the web reads them", () => {
  expect(line("stateId", "s1", "gone")).toBe("moved from Backlog to a removed state");
  expect(line("stateId", null, "s2")).toBe("moved to Done");
  expect(line("labelIds", ["lx"], ["l1", "l2"])).toBe(
    "added labels bug and a removed label and removed label a removed label",
  );
  expect(line("assigneeIds", [], ["u1", "u9", "u8"])).toBe("added assignees Robin, someone and someone");
  expect(line("assigneeIds", ["u1"], ["u1"]), "equal sets say nothing").toBe(null);
  expect(line("relatedIds", ["i1", "i2"], [])).toBe("removed related issues PLNR-9 Parent and a removed issue");
  expect(line("cycleId", "c1", "c2")).toBe("moved the issue from Cycle 7 to a removed cycle");
  expect(line("cycleId", null, null)).toBe("removed the issue from ");
  expect(line("dueDate", null, "2026-11-20")).toBe("set the due date to Nov 20");
  expect(line("priority", 3, 0)).toBe("removed the priority");
  expect(line("deletedAt", "x", null)).toBe("restored the issue from the trash");
  expect(line("sortOrder", "a", "b"), "a field history does not show").toBe(null);
});

test("the icon: a state change's new state, one assignee added their face, else the field's kind", () => {
  expect(fieldLine("k", "stateId", "s1", "s2")!.icon).toStrictEqual({ kind: "state", state: "s2" });
  expect(fieldLine("k", "assigneeIds", [], ["u1"])!.icon).toStrictEqual({ kind: "person", user: "u1" });
  expect(fieldLine("k", "assigneeIds", [], ["u1", "u2"])!.icon).toStrictEqual({ kind: "assignees" });
  expect(fieldLine("k", "priority", 0, 2)!.icon).toStrictEqual({ kind: "priority", priority: 2 });
});

test("an entry: one line per field; GitHub's carries the entry; an archive entry says so", () => {
  const e: HistoryEntry = {
    id: 4,
    a: "U",
    by: "u1",
    at: "2026-11-01T10:00:00Z",
    d: { title: "New", priority: 1 },
    p: { title: "Old", priority: 0 },
  };
  expect(historyLines(e).map((l) => [l.key, say(l.parts)])).toStrictEqual([
    ["4:title", "renamed the issue to New"],
    ["4:priority", "set the priority to Urgent"],
  ]);
  const gh = { ...e, gh: { verb: "merged" } as GithubEvent };
  expect(historyLines(gh)[0]!.github).toBe(gh);
  expect(historyLines({ ...e, a: "A", d: {}, p: {} }).map((l) => say(l.parts))).toStrictEqual(["archived the issue"]);
});

test("a move to another project is one line: the projects, the key it left, the labels it dropped, the cycle it left (PLNR-448)", () => {
  const e: HistoryEntry = {
    id: 9,
    a: "U",
    by: "u1",
    at: "2026-11-07T10:00:00Z",
    d: { projectId: "p2", stateId: "s2", labelIds: [], cycleId: null },
    p: { projectId: "p1", stateId: "s1", labelIds: ["l1", "l9"], cycleId: "c1" },
    was: "RSVA-3",
    dropped: ["l1", "l9"],
  };
  const [line, ...rest] = historyLines(e);
  expect(rest.length, "the mapped state and labels are part of the move").toBe(0);
  expect(line!.icon).toStrictEqual({ kind: "move" });
  expect(say(line!.parts)).toBe(
    "moved the issue from Sites to Shop (was RSVA-3), dropping labels bug and ui and out of Cycle 7",
  );
  const { was: _, dropped: __, ...bare } = e;
  expect(say(historyLines({ ...bare, d: { projectId: "p2" }, p: { projectId: "p1" } })[0]!.parts)).toBe(
    "moved the issue from Sites to Shop",
  );
  expect(say(historyLines({ ...bare, was: "RSVA-3" })[0]!.parts)).toBe(
    "moved the issue from Sites to Shop (was RSVA-3), out of Cycle 7",
  );
  expect(say(historyLines({ ...e, d: { projectId: "nope" } })[0]!.parts).includes(REMOVED.project)).toBe(true);
});

test("what an issue started with, and a folded run", () => {
  expect(
    say(createdWith({ stateId: "s1", labelIds: ["l1", "lx"], assigneeIds: ["u1"], delegateId: "u9", priority: 2 })),
  ).toBe(" in Backlog · bug and a removed label · for Robin · delegated to someone · High");
  expect(say(createdWith({ priority: 0 }))).toBe("");
  const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 10, m)).toISOString();
  const run = [
    { at: at(0), move: { from: "s1", to: "x" } },
    { at: at(1), move: { from: "x", to: "y" } },
    { at: at(4), move: { from: "y", to: "s2" } },
  ];
  expect(say(foldParts(run))).toBe("changed the state 3 times in 4 min: Backlog → Done");
  expect(say(foldParts(run.map((r) => ({ ...r, at: at(0) }))))).toBe("changed the state 3 times: Backlog → Done");
});

test("the events: creation first when the first page is in, a sitting's description saves as one, one act as one line", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, m)).toISOString();
  const e = (id: number, m: number, d: Record<string, unknown>, p: Record<string, unknown> = {}): HistoryEntry => ({
    id,
    a: "U",
    by: "u1",
    at: at(m),
    d,
    p,
  });
  const history = [
    e(1, 0, { description: true }),
    e(2, 20, { description: true }),
    e(3, 100, { priority: 2 }, { priority: 0 }),
    e(4, 110, { dueDate: "2026-11-20" }, { dueDate: null }),
    e(5, 120, { stateId: "s2" }, { stateId: "s1" }),
  ];
  const issue = { createdAt: at(-60), createdById: "u1" };
  const shown = (created: boolean) =>
    historyEvents(issue, history, created).map((x) => `${say(x.line.parts)} @${x.at.slice(17, 19)}`);
  expect(shown(true)).toStrictEqual([
    "created the issue @00",
    "updated the description @20",
    "set the priority to High and set the due date to Nov 20 @50",
    "moved from Backlog to Done @00",
  ]);
  expect(shown(false).slice(0, 1)).toStrictEqual(["updated the description @20"]);
  expect(historyEvents(issue, history, false).at(-1)!.move).toStrictEqual({ from: "s1", to: "s2" });
});

test("a change made in the Telegram chat or by an email reply ends with where it was made (PLNR-369)", () => {
  const issue = { createdAt: "2026-11-06T10:00:00.000Z", createdById: "u1" };
  const at = (m: number) => `2026-11-06T10:0${m}:00.000Z`;
  const ev = historyEvents(
    issue,
    [
      { id: 1, a: "U", by: "u1", at: at(1), d: { priority: 2 }, p: { priority: 0 }, via: "telegram" },
      { id: 2, a: "U", by: "u2", at: at(5), d: { title: "New" }, p: { title: "Old" } },
    ],
    false,
  );
  expect(ev[0]!.line.parts.at(-1)).toBe(" · from Telegram");
  expect(ev[1]!.line.parts.at(-1)).not.toBe(" · from Telegram");
});
