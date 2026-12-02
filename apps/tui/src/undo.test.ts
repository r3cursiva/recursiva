// Undo of what this TUI changed (PLNR-440): last change first, and a field someone changed since is left as they set it.
import { expect, test } from "bun:test";
import type { IssueUpdate } from "@rsva/schema/models";
import { beforeOf, Undo } from "./undo.ts";

test("u puts back the last change, then the one before; then there is nothing", () => {
  const rows = new Map<string, IssueUpdate>([["a", { stateId: "todo", priority: 0, assigneeIds: [] }]]);
  const undo = new Undo();
  const change = (patch: IssueUpdate, said: string) => {
    undo.record({ id: "a", before: beforeOf(rows.get("a")!, patch), after: patch, said });
    rows.set("a", { ...rows.get("a"), ...patch });
  };
  change({ stateId: "done" }, "→ Done");
  change({ priority: 1, assigneeIds: ["ann"] }, "!urgent +ann");
  const take = () => undo.take((id) => rows.get(id));
  expect(take()?.patch).toStrictEqual({ priority: 0, assigneeIds: [] });
  expect(take()?.patch).toStrictEqual({ stateId: "todo" });
  expect(take()).toBe(null);
});

test("a field changed elsewhere since is left as it is; a time the server stamped counts as set", () => {
  const undo = new Undo();
  undo.record({
    id: "a",
    before: { stateId: "todo", priority: 0 },
    after: { stateId: "done", priority: 2 },
    said: "x",
  });
  // Someone set the priority again in the web; the state is still ours.
  expect(undo.take(() => ({ stateId: "done", priority: 1 }))?.patch).toStrictEqual({ stateId: "todo" });
  // Deleted here at one time, echoed by the server with its own: still ours to undo.
  undo.record({
    id: "a",
    before: { deletedAt: null },
    after: { deletedAt: "2026-11-07T10:00:00.000Z" },
    said: "trash",
  });
  expect(undo.take(() => ({ deletedAt: "2026-11-07T10:00:00.420Z" }))?.patch).toStrictEqual({ deletedAt: null });
  // Restored by someone else meanwhile: nothing to put back.
  undo.record({
    id: "a",
    before: { deletedAt: null },
    after: { deletedAt: "2026-11-07T10:00:00.000Z" },
    said: "trash",
  });
  expect(undo.take(() => ({ deletedAt: null }))?.patch).toStrictEqual({});
});
