import { expect, test } from "bun:test";
import { editsFrom, parseActions, refusal } from "./plane-sync-plan.ts";

test("a workspace that moved here for good, or a slug that is not one, is refused", () => {
  expect(refusal("arsen")!).toMatch(/lives in recursiva/);
  expect(refusal("a'; drop")!).toMatch(/not a workspace slug/);
  expect(refusal("acme")).toBe(null);
});

test("edits since the import: what it would overwrite counts, a project's colour and its own mark do not", () => {
  const actions = parseActions(
    "Project|color\nProject|key,name\nProject|archivedAt\nWorkspace|\nWorkspace|name\nIssue|title\nComment|\n",
  );
  expect(actions[0]).toStrictEqual({ model: "Project", fields: ["color"] });
  expect(editsFrom(actions)).toStrictEqual({ Project: 2, Workspace: 1, Issue: 1, Comment: 1 });
  expect(editsFrom(parseActions("Project|color\nWorkspace|\n"))).toStrictEqual({});
});
