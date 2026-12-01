// A new issue's fields from one line (PLNR-359, PLNR-438): what Telegram's /new and the TUI's `c` both read.
import { expect, test } from "bun:test";
import { errorSentence, issueFields, parseQuery } from "../src/index.ts";
import { ctx, L, projectMap, S, U } from "./fixture.ts";

const P = "00000000-0000-4000-8000-000000000001";
const c = ctx({ projects: projectMap([{ id: P, key: "PLNR", name: "Planner" }]) });
const read = (text: string, guard = {}) => {
  const { filter, errors } = parseQuery(text, c);
  return errors.length ? { error: errorSentence(text, errors[0]!) } : issueFields(filter, c, P, guard);
};

test("the short forms and the long keys set fields; the free text is the title", () => {
  expect(read('#plnr Fix the "sign-in" page @me @zoe !high +bug state:"In Progress" due:2026-11-20')).toStrictEqual({
    set: {
      stateId: S.progress.id,
      priority: 2,
      assigneeIds: [U.alex.id, U.zoe.id],
      labelIds: [L.bug.id],
      dueDate: "2026-11-20",
    },
    title: "Fix the sign-in page",
  });
  expect(read("Nothing named")).toStrictEqual({ set: {}, title: "Nothing named" });
  expect(read("Unassigned @none")).toStrictEqual({ set: { assigneeIds: [] }, title: "Unassigned" });
  expect(read("Someday due:none start:none")).toStrictEqual({
    set: { dueDate: null, startDate: null },
    title: "Someday",
  });
});

test("what sets no field, two values for one, a range for a day and a typo are errors that name the token", () => {
  expect(read("Typo group:started")).toStrictEqual({ error: '"group:" narrows a list; it sets no field.' });
  expect(read("Typo !high !low")).toStrictEqual({ error: "One priority only." });
  expect(read("Typo due:this-week")).toStrictEqual({ error: '"due:" takes one day: today, tomorrow or 2026-11-20.' });
  expect((read("Typo !urgnt") as { error: string }).error).toMatch(/Did you mean !urgent\?/);
  expect((read("Typo priority:urgnt") as { error: string }).error).toMatch(/Did you mean priority:urgent\?/);
});

test("a guard refuses what its caller does not set: Telegram's states and labels only people set", () => {
  const guard = {
    state: (s: { onlyPeople: boolean; name: string }) => (s.onlyPeople ? `${s.name} is not for bots.` : null),
  };
  expect(read("Ready state:Todo", guard)).toStrictEqual({ error: "Todo is not for bots." });
  // Without one, the line sets it: the TUI goes as the person.
  expect(read("Ready state:Todo")).toStrictEqual({ set: { stateId: S.todo.id }, title: "Ready" });
});
