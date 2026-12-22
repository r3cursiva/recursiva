import { expect, test } from "bun:test";
import type { Issue } from "@rsva/schema/models";
import { changeLists, mixedList, mixedOne, onAll, setAll, shared, undoOf } from "./bulk.ts";

const issue = (id: string, set: Partial<Issue> = {}) =>
  ({ id, stateId: "todo", priority: 0, cycleId: null, parentId: null, assigneeIds: [], labelIds: [], ...set }) as Issue;

test("a shared value only when every issue has it", () => {
  expect(shared([issue("a"), issue("b")], "stateId")).toBe("todo");
  expect(shared([issue("a"), issue("b", { stateId: "done" })], "stateId")).toBe(undefined);
  expect(shared([issue("a"), issue("b")], "cycleId")).toBe(null);
});

test("a list picker shows as checked what is on every issue", () => {
  expect(
    onAll([issue("a", { labelIds: ["bug", "ui"] }), issue("b", { labelIds: ["ui", "api"] })], "labelIds"),
  ).toStrictEqual(["ui"]);
  expect(onAll([], "labelIds")).toStrictEqual([]);
});

test("one value for all leaves out the issues that have it", () => {
  expect(setAll([issue("a"), issue("b", { priority: 1 })], "priority", 1)).toStrictEqual([
    { id: "a", patch: { priority: 1 } },
  ]);
});

test("ticking adds to every list and unticking takes off, each issue keeping the rest of its own", () => {
  const issues = [
    issue("a", { labelIds: ["bug", "ui"] }),
    issue("b", { labelIds: ["ui"] }),
    issue("c", { labelIds: ["ui", "api"] }),
  ];
  // "ui" was on all; untick it, tick "api"
  expect(changeLists(issues, "labelIds", ["ui"], ["api"])).toStrictEqual([
    { id: "a", patch: { labelIds: ["bug", "api"] } },
    { id: "b", patch: { labelIds: ["api"] } },
    { id: "c", patch: { labelIds: ["api"] } },
  ]);
  // nothing changed for an issue: no patch for it
  expect(changeLists(issues, "labelIds", ["ui"], ["ui", "bug"])).toStrictEqual([
    { id: "b", patch: { labelIds: ["ui", "bug"] } },
    { id: "c", patch: { labelIds: ["ui", "api", "bug"] } },
  ]);
});

test("undo writes back each issue's own values of the fields the act changed", () => {
  const issues = [issue("a", { labelIds: ["bug"], priority: 2 }), issue("b", { labelIds: [] })];
  const act = changeLists(issues, "labelIds", [], ["ui"]);
  expect(undoOf(issues, act)).toStrictEqual([
    { id: "a", patch: { labelIds: ["bug"] } },
    { id: "b", patch: { labelIds: [] } },
  ]);
  expect(undoOf(issues, [{ id: "a", patch: { archivedAt: "2026-11-05T00:00:00Z" } }])).toStrictEqual([
    { id: "a", patch: { archivedAt: null } },
  ]);
});

test("the values only some issues have are mixed: a dash in the picker, none when they agree (RSVA-303)", () => {
  expect([...mixedOne([issue("a"), issue("b", { cycleId: "c1" })], "cycleId")].sort()).toStrictEqual(["", "c1"]);
  expect([...mixedOne([issue("a", { priority: 2 }), issue("b", { priority: 2 })], "priority")]).toStrictEqual([]);
  expect([...mixedOne([issue("a", { priority: 0 }), issue("b", { priority: 3 })], "priority")].sort()).toStrictEqual([
    "0",
    "3",
  ]);
  const issues = [issue("a", { labelIds: ["bug", "ui"] }), issue("b", { labelIds: ["ui", "api"] })];
  expect([...mixedList(issues, "labelIds")].sort()).toStrictEqual(["api", "bug"]);
  expect([...mixedList([issue("a")], "labelIds")]).toStrictEqual([]);
});
