import { expect, test } from "bun:test";
import { DEFAULT_DISPLAY, type QueryContext } from "@rsva/query";
import type { SavedView } from "@rsva/protocol";
import { boardable, displayOf, draftState, ProjectView, WS_SCOPE, type ListSource } from "./list-state.ts";

const ctx = { states: new Map(), labels: new Map(), users: new Map(), me: null, issueKey: () => "" } as QueryContext;

/** A workspace whose saved views the test changes and deletes, as the sync store would. */
function workspace(...list: Pick<SavedView, "id" | "query" | "display">[]) {
  const views = new Map(list.map((v) => [v.id, v as SavedView]));
  const source: ListSource = { view: (id) => views.get(id) ?? null, context: () => ctx };
  return {
    views,
    all: () => new ProjectView("p1", "p1", null, source),
    view: (id: string) => new ProjectView(`v:${id}`, WS_SCOPE, id, source),
  };
}

const urgent = { id: "urgent", query: "priority:urgent", display: { groupBy: "priority", properties: ["key"] } };

test("All issues: Clear drops the filter only, Reset the display only, and the layout survives both", () => {
  const list = workspace().all();
  list.setFilter({ priority: [1] });
  list.setDisplay({ groupBy: "assignee" });
  list.setLayout("board");
  expect(list.edited).toBe(true);

  list.revert();
  expect(list.filter).toStrictEqual({});
  expect(list.display.groupBy).toBe("assignee");
  expect(list.layout).toBe("board");
  expect(list.edited, "a display other than the default is still an edit").toBe(true);

  list.setFilter({ text: "bug" });
  list.resetDisplay();
  expect(list.display).toStrictEqual(DEFAULT_DISPLAY);
  expect(list.filter).toStrictEqual({ text: "bug" });
  list.revert();
  expect(list.edited).toBe(false);
  expect(list.layout).toBe("board");
});

test("the query line carries the order (PLNR-401): order: sets Display's, its absence the default, a half-typed one keeps it", () => {
  const list = workspace().all();
  expect(list.setQuery("priority:high order:due bug")).toStrictEqual([]);
  expect(list.filter).toStrictEqual({ priority: [2], text: "bug" });
  expect(list.display.orderBy).toBe("dueDate");
  expect(list.query).toBe("priority:high order:due bug");
  list.setQuery("priority:high order:pri");
  expect(list.display.orderBy, "still being typed: the order stays").toBe("dueDate");
  list.setQuery("priority:high");
  expect(list.display.orderBy).toBe(DEFAULT_DISPLAY.orderBy);
  expect(list.query, "the default order is not written").toBe("priority:high");
  list.setDisplay({ orderBy: "createdAt" });
  expect(list.query, "Display's order shows in the line").toBe("priority:high order:created");
});

test("the query line reads the short forms (RSVA-368): a sign is its key, a quoted one is text, the line shows the long keys", () => {
  const list = workspace().all();
  expect(list.setQuery("!high @me fix")).toStrictEqual([]);
  expect(list.filter).toStrictEqual({ priority: [2], assignee: ["me"], text: "fix" });
  expect(list.query).toBe("priority:high assignee:me fix");
  list.setQuery('"!high" fix');
  expect(list.filter).toStrictEqual({ text: '"!high" fix' });
  list.setFilter({ text: "+1 fix" });
  expect(list.fields.query, "saved so that it reads back as text").toBe('"+1" fix');
});

test("a saved view whose query names an order takes it into its display", () => {
  const list = workspace({ id: "v", query: "label:none sort:priority", display: {} }).view("v");
  list.load(list.saved);
  expect(list.display.orderBy).toBe("priority");
  expect(list.filter).toStrictEqual({ label: ["none"] });
  expect(list.edited, "as saved: not an edit").toBe(false);
  list.setDisplay({ orderBy: "manual" });
  list.resetDisplay();
  expect(list.display.orderBy, "Reset brings back the query's order").toBe("priority");
});

test("All issues: the layout alone is no edit", () => {
  const list = workspace().all();
  list.setLayout("board");
  expect(list.edited).toBe(false);
  expect(list.filtered).toBe(false);
});

test("a saved view: loaded as saved it is not edited, even if its query text was written otherwise", () => {
  const ws = workspace({ id: "v", query: "PRIORITY:high  bug", display: {} });
  const list = ws.view("v");
  list.load(list.saved);
  expect(list.filter).toStrictEqual({ priority: [2], text: "bug" });
  expect(list.edited).toBe(false);
  expect(list.displayEdited).toBe(false);
});

test("a saved view: Revert brings back its filter and display, not the viewer's layout", () => {
  const list = workspace(urgent).view("urgent");
  list.load(list.saved);
  list.setFilter({ text: "crash" });
  list.setDisplay({ groupBy: "label" });
  list.setLayout("board");
  expect(list.edited).toBe(true);

  list.revert();
  expect(list.filter).toStrictEqual({ priority: [1] });
  expect(list.display.groupBy).toBe("priority");
  expect(list.display.properties).toStrictEqual(["key"]);
  expect(list.layout).toBe("board");
  expect(list.edited).toBe(false);
});

test("a saved view: Reset takes its saved display and keeps the edited filter", () => {
  const list = workspace(urgent).view("urgent");
  list.load(list.saved);
  list.setFilter({ text: "crash" });
  list.setDisplay({ groupBy: "label", showEmptyGroups: false });
  expect(list.displayEdited).toBe(true);

  list.resetDisplay();
  expect(list.display).toStrictEqual(displayOf(urgent.display));
  expect(list.displayEdited).toBe(false);
  expect(list.filter).toStrictEqual({ text: "crash" });
  expect(list.edited).toBe(true);
});

test("Save stores the filter as query text and a copy of the display; once saved the list is not edited", () => {
  const ws = workspace(urgent);
  const list = ws.view("urgent");
  list.load(list.saved);
  list.setFilter({ priority: [1, 2], text: "crash" });
  const fields = list.fields;
  expect(fields.query).toBe("priority:urgent,high crash");
  expect(fields.display, "the saved display is no live reference").not.toBe(list.display);
  expect<unknown>(fields.display).toStrictEqual(list.display);

  ws.views.set("urgent", { ...urgent, ...fields } as SavedView);
  expect(list.edited).toBe(false);
});

test("a deleted view: no longer edited, and Revert falls back to every issue by default", () => {
  const ws = workspace(urgent);
  const list = ws.view("urgent");
  list.load(list.saved);
  list.setFilter({ text: "crash" });
  ws.views.delete("urgent");
  expect(list.saved).toBe(null);
  expect(list.edited).toBe(false);
  list.revert();
  expect(list.filter).toStrictEqual({});
  expect(list.display).toStrictEqual(DEFAULT_DISPLAY);
});

test("a new view's draft copies the list as on screen, with the panel's extra query first", () => {
  const list = workspace().all();
  list.setFilter({ text: "crash" });
  list.setDisplay({ groupBy: "assignee" });
  list.setLayout("board");
  const draft = draftState(list, "priority:high");
  expect(draft.key).toBe("draft:p1");
  expect(draft.scope).toBe(WS_SCOPE);
  expect(draft.viewId).toBe(null);
  expect(draft.filter).toStrictEqual({ priority: [2], text: "crash" });
  expect(draft.display.groupBy).toBe("assignee");
  expect(draft.layout).toBe("board");
  // The draft is a copy: the list behind the panel does not change with it.
  draft.setFilter({});
  expect(list.filter).toStrictEqual({ text: "crash" });
});

test("restore takes what storage kept and leaves out what is not valid", () => {
  const list = workspace().all();
  list.restore({
    layout: "board",
    display: { groupBy: "assignee", orderBy: "nonsense", properties: ["key", "nope"] },
    filter: { text: "crash" },
  });
  expect(list.layout).toBe("board");
  expect(list.display.groupBy).toBe("assignee");
  expect(list.display.orderBy).toBe(DEFAULT_DISPLAY.orderBy);
  expect(list.display.properties).toStrictEqual(["key"]);
  expect(list.filter).toStrictEqual({ text: "crash" });

  list.restore({ layout: "table", filter: ["text"] });
  expect(list.layout, "an unknown layout keeps the current one").toBe("board");
  expect(list.filter, "a filter that is no object is ignored").toStrictEqual({ text: "crash" });
  expect(list.display).toStrictEqual(DEFAULT_DISPLAY);

  list.restore("garbage");
  list.restore(null);
  expect(list.layout).toBe("board");
});

test("displayOf: valid fields over the defaults; null sub-grouping is valid", () => {
  expect(displayOf(undefined)).toStrictEqual(DEFAULT_DISPLAY);
  expect(displayOf(undefined).properties, "the defaults are not shared").not.toBe(DEFAULT_DISPLAY.properties);
  const d = displayOf({ groupBy: 3, subGroupBy: null, showSubIssues: false, showEmptyGroups: "no", properties: "key" });
  expect(d).toStrictEqual({ ...DEFAULT_DISPLAY, subGroupBy: null, showSubIssues: false });
  expect(displayOf({ subGroupBy: "label" }).subGroupBy).toBe("label");
});

test("boardable: in a project, or a view whose Project filter names one project", () => {
  const ws = workspace(urgent);
  const view = ws.view("urgent");
  expect(boardable(ws.all(), { id: "p1" })).toBe(true);
  expect(boardable(view, null)).toBe(false);
  view.setFilter({ project: ["p1"] });
  expect(boardable(view, null)).toBe(true);
  view.setFilter({ project: ["p1", "p2"] });
  expect(boardable(view, null)).toBe(false);
});
