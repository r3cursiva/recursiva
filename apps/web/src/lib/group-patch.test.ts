import { expect, test } from "bun:test";
import type { Issue, Label, User, WorkflowState } from "@rsva/schema/models";
import { groupDefaults, movePatch, presetFor, type GroupTarget } from "./group-patch.ts";

const state = (id: string, group: string, position: number) => ({ id, group, position, name: id }) as WorkflowState;
const STATES = [
  state("backlog", "backlog", 0),
  state("todo", "unstarted", 1),
  state("doing", "started", 2),
  state("review", "started", 3),
  state("done", "completed", 4),
];
const user = (id: string) => ({ id, name: id }) as User;
const label = (id: string) => ({ id, name: id }) as Label;
const issue = (set: Partial<Issue>) =>
  ({ id: "x", stateId: "todo", priority: 0, assigneeIds: [], labelIds: [], ...set }) as Issue;

const byState = (id: string): GroupTarget => ({ groupBy: "state", ref: { state: STATES.find((s) => s.id === id)! } });
const byUser = (id: string | null): GroupTarget => ({ groupBy: "assignee", ref: id ? { user: user(id) } : null });
const byLabel = (id: string | null): GroupTarget => ({ groupBy: "label", ref: id ? { label: label(id) } : null });

test("quick add defaults per grouping", () => {
  expect(groupDefaults(byState("doing"), STATES)).toStrictEqual({ stateId: "doing" });
  expect(groupDefaults({ groupBy: "stateGroup", ref: { stateGroup: "started" } }, STATES)).toStrictEqual({
    stateId: "doing",
  });
  expect(groupDefaults({ groupBy: "priority", ref: { priority: 2 } }, STATES)).toStrictEqual({ priority: 2 });
  expect(groupDefaults(byUser("anna"), STATES)).toStrictEqual({ assigneeIds: ["anna"] });
  expect(groupDefaults(byUser(null), STATES)).toStrictEqual({});
  expect(groupDefaults(byLabel("bug"), STATES)).toStrictEqual({ labelIds: ["bug"] });
  expect(groupDefaults({ groupBy: "none", ref: null }, STATES)).toStrictEqual({});
});

test("drop between states and priorities sets the field", () => {
  expect(movePatch(issue({}), byState("todo"), byState("done"), STATES)).toStrictEqual({ stateId: "done" });
  expect(movePatch(issue({}), byState("todo"), byState("todo"), STATES)).toStrictEqual({});
  expect(
    movePatch(
      issue({ priority: 4 }),
      { groupBy: "priority", ref: { priority: 4 } },
      { groupBy: "priority", ref: { priority: 1 } },
      STATES,
    ),
  ).toStrictEqual({ priority: 1 });
});

test("drop between state groups keeps the state when it is already in the group", () => {
  const started = { groupBy: "stateGroup", ref: { stateGroup: "started" } } as const;
  const completed = { groupBy: "stateGroup", ref: { stateGroup: "completed" } } as const;
  expect(movePatch(issue({ stateId: "review" }), completed, started, STATES)).toStrictEqual({});
  expect(movePatch(issue({ stateId: "review" }), started, completed, STATES)).toStrictEqual({ stateId: "done" });
});

test("drop between assignees swaps the source person for the target and keeps the others", () => {
  const i = issue({ assigneeIds: ["anna", "vera"] });
  expect(movePatch(i, byUser("anna"), byUser("boris"), STATES)).toStrictEqual({ assigneeIds: ["vera", "boris"] });
  expect(movePatch(i, byUser("anna"), byUser("vera"), STATES)).toStrictEqual({ assigneeIds: ["vera"] });
  expect(movePatch(i, byUser("anna"), byUser(null), STATES)).toStrictEqual({ assigneeIds: [] });
  expect(movePatch(issue({}), byUser(null), byUser("boris"), STATES)).toStrictEqual({ assigneeIds: ["boris"] });
});

test("drop between labels works like assignees", () => {
  const i = issue({ labelIds: ["bug", "ui"] });
  expect(movePatch(i, byLabel("bug"), byLabel("perf"), STATES)).toStrictEqual({ labelIds: ["ui", "perf"] });
  expect(movePatch(i, byLabel("bug"), byLabel(null), STATES)).toStrictEqual({ labelIds: [] });
});

test("drop between parents sets or clears the parent; an issue does not go under itself", () => {
  const byParent = (id: string | null): GroupTarget => ({
    groupBy: "parent",
    ref: id ? { parent: issue({ id }) } : null,
  });
  expect(groupDefaults(byParent("epic"), STATES)).toStrictEqual({ parentId: "epic" });
  expect(groupDefaults(byParent(null), STATES)).toStrictEqual({});
  expect(movePatch(issue({}), byParent(null), byParent("epic"), STATES)).toStrictEqual({ parentId: "epic" });
  expect(movePatch(issue({ parentId: "epic" }), byParent("epic"), byParent(null), STATES)).toStrictEqual({
    parentId: null,
  });
  expect(movePatch(issue({ parentId: "epic" }), byParent("epic"), byParent("epic"), STATES)).toStrictEqual({});
  expect(movePatch(issue({ id: "epic" }), byParent(null), byParent("epic"), STATES)).toBe(null);
});

test("author grouping cannot be changed by a drop", () => {
  const a: GroupTarget = { groupBy: "createdBy", ref: { user: user("anna") } };
  const b: GroupTarget = { groupBy: "createdBy", ref: { user: user("boris") } };
  expect(movePatch(issue({}), a, b, STATES)).toBe(null);
  expect(movePatch(issue({}), a, a, STATES)).toStrictEqual({});
});

test("a column and a swimlane together preset both fields; without a state group the default state", () => {
  const withDefault = STATES.map((s) => ({ ...s, isDefault: s.id === "todo" }));
  expect(presetFor([byState("doing"), { groupBy: "priority", ref: { priority: 1 } }], withDefault)).toStrictEqual({
    stateId: "doing",
    priority: 1,
  });
  expect(presetFor([byUser("anna")], withDefault)).toStrictEqual({ assigneeIds: ["anna"], stateId: "todo" });
  expect(presetFor([], STATES)).toStrictEqual({ stateId: "backlog" });
});
