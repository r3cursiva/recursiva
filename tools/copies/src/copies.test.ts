import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { ALLOWED } from "./allowed.ts";
import { constantOf, findCopies, MENU, report, rules, type Allowed } from "./copies.ts";

const menu = readFileSync(join(import.meta.dirname, "../../..", MENU), "utf8");
const all = rules(menu);
const SURFACE = constantOf(menu, "POPUP_SURFACE");
const MOTION = constantOf(menu, "POPUP_MOTION");
const SIDES = constantOf(menu, "POPUP_SIDES");

/** The rules a line breaks, in a file that is no rule's home. */
function broken(line: string, path = "apps/web/src/screens/x.tsx"): string[] {
  return findCopies([{ path, text: line }], all, []).copies.map((c) => c.rule.id);
}

test("issue key: a key spelled out as a regex is a copy", () => {
  expect(broken("const KEY = /([A-Z][A-Z0-9]*-\\d+)/g;")).toStrictEqual(["issue-key"]);
  expect(broken("assert.match(t, /assigned [A-Z]+-\\d+ to you/);")).toStrictEqual(["issue-key"]);
  expect(broken('new RegExp("^[A-Z][A-Z0-9]{0,11}-[1-9][0-9]*$")')).toStrictEqual(["issue-key"]);
  expect(broken("const k = /^[a-z][a-z0-9]*-\\d*$/;")).toStrictEqual(["issue-key"]);
});

test("issue key: the shared pattern and other dashes are not", () => {
  expect(broken("const REF = new RegExp(`(?<!/)${ISSUE_KEY}`, 'gu');")).toStrictEqual([]);
  expect(broken("const DAY = /^\\d{4}-\\d{2}-\\d{2}$/;")).toStrictEqual([]);
  expect(broken("if (!/[A-Z0-9]-[1-9]/.test(text)) return [];")).toStrictEqual([]);
  expect(broken("assert.match(key, /^CORE-\\d+$/);")).toStrictEqual([]);
});

test("plural: an s or a word chosen by hand is a copy", () => {
  expect(broken('`${n} issue${n === 1 ? "" : "s"}`')).toStrictEqual(["plural"]);
  expect(broken("`${n} issue${n !== 1 ? 's' : ''}`")).toStrictEqual(["plural"]);
  expect(broken('`${done} ${done === 1 ? "issue" : "issues"} done`')).toStrictEqual(["plural"]);
  expect(broken('{w.members} {w.members === 1 ? "member" : "members"}')).toStrictEqual(["plural"]);
  expect(broken('`Move its ${count} work ${count === 1 ? "item" : "items"} to`')).toStrictEqual(["plural"]);
});

test("plural: other choices on one are not", () => {
  expect(broken('`${plural(n, "issue")} match`')).toStrictEqual([]);
  // A verb agreeing with its count, and a word without its count.
  expect(broken('`${n} stay${n === 1 ? "s" : ""} unfinished`')).toStrictEqual([]);
  expect(broken('head(d.pulls.length === 1 ? "PULL REQUEST" : "PULL REQUESTS");')).toStrictEqual([]);
  // A different count on each side.
  expect(broken('`${a} ${b === 1 ? "issue" : "issues"}`')).toStrictEqual([]);
});

test("popup classes: a line holding every class of a constant is a copy, in any order", () => {
  expect(broken(`className="sheet fixed ${SURFACE} outline-none"`)).toStrictEqual(["popup-surface"]);
  expect(broken(`cn("z-50", "${SURFACE.split(" ").reverse().join(" ")}")`)).toStrictEqual(["popup-surface"]);
  expect(broken(`"duration-100 ${MOTION}"`)).toStrictEqual(["popup-motion"]);
  expect(broken(`"${SIDES} origin-(--transform-origin)"`)).toStrictEqual(["popup-sides"]);
});

test("popup classes: the constants themselves and a part of them are not", () => {
  expect(broken("className={cn('sheet z-50', POPUP_SURFACE, POPUP_MOTION, POPUP_SIDES)}")).toStrictEqual([]);
  expect(
    broken('"rounded-(--float-radius) bg-popover text-popover-foreground ring-1 ring-foreground/10"'),
  ).toStrictEqual([]);
  expect(broken('"data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2"')).toStrictEqual([]);
  expect(broken(`const POPUP_SURFACE = "${SURFACE}";`, MENU)).toStrictEqual([]);
});

test("a rule's scope limits the files it reads (the shape RSVA-124's raw <select> would take)", () => {
  const select = {
    id: "raw-select",
    what: "a raw <select>",
    use: "Select from @rsva/ui",
    home: [],
    scope: ["apps/web/src/"],
    matches: (l: string) => /<select\b/.test(l),
  };
  const at = (path: string) => findCopies([{ path, text: "<select>" }], [select], []).copies.length;
  expect(at("apps/web/src/screens/x.tsx")).toBe(1);
  expect(at("packages/ui/src/components/select.tsx")).toBe(0);
});

test("an allowance takes exactly its count: one more fails, one fewer is out of date", () => {
  const file = "apps/web/src/a.ts";
  const two = "/[A-Z]+-\\d+/\n/[A-Z]+-\\d+/";
  const allow = (count: number): Allowed[] => [{ rule: "issue-key", file, count, reason: "test" }];
  const run = (text: string, count: number) => findCopies([{ path: file, text }], all, allow(count));
  expect(run(two, 2)).toStrictEqual({ copies: [], stale: [] });
  const over = run(two, 1);
  expect(over.copies.map((c) => c.line)).toStrictEqual([1, 2]);
  expect(report(over.copies, over.stale, allow(1))[0]!).toMatch(
    /^apps\/web\/src\/a\.ts:1: an issue key pattern \(allowed 1 here\); use ISSUE_KEY/,
  );
  const under = run(two, 3);
  expect(under.stale.map((s) => s.found)).toStrictEqual([2]);
  expect(report(under.copies, under.stale, allow(3))[0]!).toMatch(/lower the count to 2/);
  expect(report([], run("", 1).stale, allow(1))[0]!).toMatch(/remove the entry/);
});

test("every allowance names a rule that exists and gives a reason", () => {
  const ids = new Set(all.map((r) => r.id));
  for (const a of ALLOWED) {
    expect(ids.has(a.rule), `${a.file}: no rule ${a.rule}`).toBeTruthy();
    expect(a.reason && a.count > 0, `${a.file}: reason and a positive count`).toBeTruthy();
  }
});
