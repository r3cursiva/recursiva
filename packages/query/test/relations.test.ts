// parent:, is: and has: over the other issues of the workspace, grouping by parent (PLNR-51, PLNR-173, RSVA-174).
import { describe, expect, test } from "bun:test";
import type { Issue } from "@rsva/schema/models";
import {
  formatQuery,
  needsIssueIndex,
  parseQuery,
  runQuery,
  runQueryRows,
  type Filter,
  type IssueIndex,
} from "../src/index.ts";
import { ctx as baseCtx, display, issue, S } from "./fixture.ts";

/** An index over `rows` with the rule the pool and the API share: closed and deleted issues hold nobody up. */
function indexOf(rows: Issue[], linked: readonly Issue[] = []): IssueIndex {
  const open = (i: Issue) => !i.deletedAt && !i.archivedAt && i.stateId !== S.done.id;
  const byId = new Map(rows.filter((i) => !i.deletedAt).map((i) => [i.id, i]));
  return {
    get: (id) => byId.get(id),
    byKey: (key) => [...byId.values()].find((i) => `PLNR-${i.number}` === key),
    isBlocked: (i) => i.blockedByIds.some((id) => !!byId.get(id) && open(byId.get(id)!)),
    isBlocking: (i) => open(i) && rows.some((x) => open(x) && x.blockedByIds.includes(i.id)),
    hasLink: (i) => linked.some((x) => x.id === i.id),
  };
}

const epic = issue(1, { title: "Secrets", sortOrder: "b" });
const other = issue(2, { title: "Reboots", sortOrder: "a" });
const child = issue(3, { parentId: epic.id });
const childOfOther = issue(4, { parentId: other.id });
const free = issue(5);
const rows = [epic, other, child, childOfOther, free];
const ctx = baseCtx({ issues: indexOf(rows) });
const numbers = (list: Issue[], filter: Filter) =>
  runQueryRows(list, filter, display(), ctx)
    .map((i) => i.number)
    .sort((a, b) => a - b);

describe("parent:", () => {
  test("a key takes its direct children; none and any are the words", () => {
    const p = parseQuery("parent:plnr-1", ctx);
    expect(p).toStrictEqual({ filter: { parent: [epic.id] }, errors: [] });
    expect(numbers(rows, p.filter)).toStrictEqual([3]);
    expect(numbers(rows, parseQuery("parent:none", ctx).filter)).toStrictEqual([1, 2, 5]);
    expect(numbers(rows, parseQuery("parent:any", ctx).filter)).toStrictEqual([3, 4]);
    expect(numbers(rows, parseQuery("parent:PLNR-1,PLNR-2", ctx).filter)).toStrictEqual([3, 4]);
  });

  test("not a parent, and not nested", () => {
    expect(numbers(rows, parseQuery("-parent:PLNR-1", ctx).filter)).toStrictEqual([1, 2, 4, 5]);
    const grand = issue(6, { parentId: child.id });
    expect(numbers([...rows, grand], { parent: [epic.id] })).toStrictEqual([3]);
  });

  test("an unknown key is an error that keeps the rest of the query", () => {
    const { filter, errors } = parseQuery("parent:PLNR-99 priority:high", ctx);
    expect(errors[0]!.message).toBe('No issue named "PLNR-99"');
    expect(filter).toStrictEqual({ priority: [2] });
    expect(parseQuery("parent:PLNR-1", baseCtx()).errors.length, "without an index a key names nothing").toBe(1);
  });

  test("written back as keys", () => {
    const f: Filter = { parent: [epic.id, "none"], not: { parent: [other.id] }, is: ["blocked"] };
    const text = formatQuery(f, ctx);
    expect(text).toBe("parent:PLNR-1,none -parent:PLNR-2 is:blocked");
    expect(parseQuery(text, ctx).filter).toStrictEqual(f);
  });

  test("hiding sub-issues does not empty a list that asks for them", () => {
    const hidden = display({ showSubIssues: false });
    expect(
      runQueryRows(rows, {}, hidden, ctx)
        .map((i) => i.number)
        .sort(),
    ).toStrictEqual([1, 2, 5]);
    expect(runQueryRows(rows, { parent: [epic.id] }, hidden, ctx).length).toBe(1);
    expect(runQueryRows(rows, {}, { ...hidden, groupBy: "parent" }, ctx).length).toBe(5);
  });
});

describe("is:", () => {
  const blocker = issue(11);
  const waiting = issue(12, { blockedByIds: [blocker.id] });
  const doneBlocker = issue(13, { stateId: S.done.id });
  const free2 = issue(14, { blockedByIds: [doneBlocker.id] });
  const gone = issue(15, { deletedAt: "2026-10-20 10:00:00+00" });
  const orphan = issue(16, { blockedByIds: [gone.id] });
  const doneWaiter = issue(17, { stateId: S.done.id, blockedByIds: [issue(18).id] });
  const quiet = issue(18);
  const all = [blocker, waiting, doneBlocker, free2, gone, orphan, doneWaiter, quiet];
  const c = baseCtx({ issues: indexOf(all) });
  const run = (q: string, list = all) => {
    const p = parseQuery(q, c);
    expect(p.errors).toStrictEqual([]);
    return runQueryRows(list, p.filter, display(), c)
      .map((i) => i.number)
      .sort((a, b) => a - b);
  };

  test("blocked waits on a live open issue; blocking is what an open issue waits on", () => {
    expect(run("is:blocked")).toStrictEqual([12, 17]);
    expect(run("is:blocking")).toStrictEqual([11]);
    expect(run("is:blocked,blocking")).toStrictEqual([11, 12, 17]);
    expect(run("-is:blocked state:Todo").includes(12)).toStrictEqual(false);
  });

  test("a blocker out of the list's scope still counts", () => {
    expect(run("is:blocked", [waiting])).toStrictEqual([12]);
  });

  test("a typo gets a suggestion", () => {
    const { errors } = parseQuery("is:blockd", c);
    expect(errors[0]!.message).toBe('No condition named "blockd"');
    expect(errors[0]!.suggestions).toStrictEqual(["blocked"]);
  });

  test("duplicate reads the issue's own field, with or without an index", () => {
    const original = issue(21);
    const copy = issue(22, { duplicateOfId: original.id });
    const list = [original, copy, quiet];
    expect(run("is:duplicate", list)).toStrictEqual([22]);
    expect(run("-is:duplicate", list)).toStrictEqual([18, 21]);
    expect(run("is:duplicate,blocking", [...list, blocker])).toStrictEqual([11, 22]);
    const bare = baseCtx();
    expect(
      runQueryRows(list, parseQuery("is:duplicate", bare).filter, display(), bare).map((i) => i.number),
    ).toStrictEqual([22]);
  });
});

describe("is:ready (RSVA-636)", () => {
  const blocker = issue(41);
  const waiting = issue(42, { blockedByIds: [blocker.id] });
  const claimed = issue(43);
  const closed = issue(44, { stateId: S.done.id });
  const freed = issue(45, { blockedByIds: [closed.id] });
  const reviewed = issue(46, { stateId: S.review.id });
  const all = [blocker, waiting, claimed, closed, freed, reviewed];
  const live = new Set([claimed.id]);
  const c = baseCtx({ issues: { ...indexOf(all), hasLiveRun: (i) => live.has(i.id) } });
  const run = (q: string) => {
    const p = parseQuery(q, c);
    expect(p.errors).toStrictEqual([]);
    return runQueryRows(all, p.filter, display(), c)
      .map((i) => i.number)
      .sort((a, b) => a - b);
  };

  test("open, no open blocker, not waiting for review, no live run", () => {
    expect(run("is:ready")).toStrictEqual([41, 45]);
    expect(run("-is:ready")).toStrictEqual([42, 43, 44, 46]);
    expect(run("is:ready,blocked")).toStrictEqual([41, 42, 45]);
  });

  test("an index that cannot see runs refuses it instead of calling a claimed issue ready", () => {
    const { errors, filter } = parseQuery("is:ready priority:high", baseCtx({ issues: indexOf(all) }));
    expect(errors[0]!.message).toMatch(/only the server has/);
    expect(filter).toStrictEqual({ priority: [2] });
  });

  test("it is suggested only where an index can answer it", () => {
    const suggested = (ctx: typeof c) => parseQuery("is:rea", ctx).errors[0]!.suggestions;
    expect(suggested(c).includes("ready")).toBeTruthy();
    expect(
      !suggested(baseCtx({ issues: indexOf(all) })).includes("ready"),
      "the browser's and the TUI's index have no runs",
    ).toBeTruthy();
  });
});

describe("has:", () => {
  const linked = issue(31);
  const plain = issue(32);
  const c = baseCtx({ issues: indexOf([linked, plain], [linked]) });
  const run = (q: string) => {
    const p = parseQuery(q, c);
    expect(p.errors).toStrictEqual([]);
    return runQueryRows([linked, plain], p.filter, display(), c)
      .map((i) => i.number)
      .sort((a, b) => a - b);
  };

  test("link and its negation", () => {
    expect(run("has:link")).toStrictEqual([31]);
    expect(run("-has:link")).toStrictEqual([32]);
    expect(run("HAS:Link")).toStrictEqual([31]);
  });

  test("without an index nothing has a link, as is:blocked finds nothing", () => {
    const bare = baseCtx();
    expect(runQueryRows([linked, plain], parseQuery("has:link", bare).filter, display(), bare)).toStrictEqual([]);
  });

  test("written back, and an unknown word is an error with a suggestion", () => {
    const f: Filter = { is: ["duplicate"], has: ["link"], not: { has: ["link"] } };
    const text = formatQuery(f, c);
    expect(text).toBe("is:duplicate has:link -has:link");
    expect(parseQuery(text, c).filter).toStrictEqual(f);
    const { errors } = parseQuery("has:lnk", c);
    expect(errors[0]!.message).toBe('No attachment kind named "lnk"');
    expect(errors[0]!.suggestions).toStrictEqual(["link"]);
  });
});

describe("group by parent", () => {
  test("parents in their manual order, each named by its key and title; no parent last", () => {
    const g = runQuery(rows, {}, display({ groupBy: "parent" }), ctx);
    expect(g.map((x) => [x.name, x.issues.map((i) => i.number)])).toStrictEqual([
      ["PLNR-2 Reboots", [4]],
      ["PLNR-1 Secrets", [3]],
      ["No parent", [2, 5, 1]],
    ]);
    expect(g[0]!.ref).toStrictEqual({ parent: other });
  });

  test("a deleted parent leaves its sub-issues with no parent", () => {
    const list = [issue(1, { deletedAt: "2026-10-20 10:00:00+00" }), child];
    const g = runQuery([child], {}, display({ groupBy: "parent" }), baseCtx({ issues: indexOf(list) }));
    expect(g.map((x) => x.key)).toStrictEqual(["parent:none"]);
  });

  test("sub-groups on a board; a parent with no rows gets no group", () => {
    const g = runQuery([child], {}, display({ groupBy: "state", subGroupBy: "parent", showEmptyGroups: true }), ctx);
    const todo = g.find((x) => x.name === "Todo")!;
    expect(todo.subGroups!.map((x) => x.name)).toStrictEqual(["PLNR-1 Secrets", "No parent"]);
  });
});

test("needsIssueIndex: only a query that reads other issues pays for them", () => {
  expect(needsIssueIndex("parent:INFRA-1")).toBe(true);
  expect(needsIssueIndex("state:Todo -is:blocked")).toBe(true);
  expect(needsIssueIndex("IS:blocked")).toBe(true);
  expect(needsIssueIndex("has:link")).toBe(true);
  expect(needsIssueIndex("-has:link")).toBe(true);
  expect(needsIssueIndex("is:duplicate,blocked")).toBe(true);
  expect(needsIssueIndex("is:duplicate"), "a field of the issue itself").toBe(false);
  expect(needsIssueIndex("-IS:Duplicate")).toBe(false);
  expect(needsIssueIndex("state:Todo parent text")).toBe(false);
  expect(needsIssueIndex("")).toBe(false);
});
