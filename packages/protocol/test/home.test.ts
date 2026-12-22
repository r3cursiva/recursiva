import { expect, test } from "bun:test";
import {
  HOME_PRESETS,
  HOME_TEMPLATES,
  HOME_WIDGETS_MAX,
  homeWidgets,
  isDefaultHome,
  newWidget,
  pickHome,
  presetWidget,
  templateWidgets,
  widgetTitle,
} from "../src/home.ts";

test("a stored home is read back into widgets: unknown kinds and values dropped, the rest filled in", () => {
  const got = homeWidgets({
    widgets: [
      { id: "a", kind: "list", query: "group:started", width: 8, rows: 10 },
      { id: "b", kind: "brief" },
      { id: "a", kind: "count", width: 5, rows: 7, by: "label", title: 42 },
      "nonsense",
      null,
    ],
  });
  expect(got).toStrictEqual([
    { id: "a", kind: "list", title: "", query: "group:started", width: 8, rows: 10, by: "state" },
    { id: "a_", kind: "count", title: "", query: "", width: 3, rows: 5, by: "state" },
  ]);
  expect(homeWidgets(undefined)).toStrictEqual([]);
  expect(homeWidgets({ widgets: "x" })).toStrictEqual([]);
});

test("a home holds at most HOME_WIDGETS_MAX widgets", () => {
  const many = Array.from({ length: HOME_WIDGETS_MAX + 5 }, (_, i) => newWidget(`w${i}`, "count"));
  expect(homeWidgets({ widgets: many }).length).toBe(HOME_WIDGETS_MAX);
});

test("templates: widgets with unique ids and a title for each", () => {
  for (const t of HOME_TEMPLATES) {
    const ws = templateWidgets(t);
    expect(ws.length > 0).toBeTruthy();
    expect(new Set(ws.map((w) => w.id)).size).toBe(ws.length);
    expect(homeWidgets({ widgets: ws }), "a template survives the round trip").toStrictEqual(ws);
    for (const w of ws) expect(widgetTitle(w)).toBeTruthy();
  }
  expect(widgetTitle(newWidget("c", "chart", { by: "priority" }))).toBe("By priority");
  expect(widgetTitle(newWidget("c", "chart"))).toBe("By status");
});

test("ready queries: distinct, each a titled widget of its kind that survives the round trip (RSVA-523)", () => {
  expect(new Set(HOME_PRESETS.map((p) => p.id)).size).toBe(HOME_PRESETS.length);
  expect(new Set(HOME_PRESETS.map((p) => p.query)).size).toBe(HOME_PRESETS.length);
  for (const p of HOME_PRESETS) {
    const w = presetWidget("x", p);
    expect([w.kind, w.title, w.query]).toStrictEqual([p.kind, p.name, p.query]);
    expect(homeWidgets({ widgets: [w] })).toStrictEqual([w]);
  }
});

test("the default home (RSVA-577): a home with no project in its query; a project shows its own before the default, and a private home is not read", () => {
  const home = (id: string, query: string, shared = true) => ({ id, layout: "home", query, shared });
  expect(isDefaultHome(home("d", " "))).toBeTruthy();
  expect(!isDefaultHome(home("p", "project:RSVA"))).toBeTruthy();
  expect(!isDefaultHome({ ...home("v", ""), layout: "list" })).toBeTruthy();
  const here = home("here", "project:RSVA");
  const all = home("all", "");
  const seen = (project: (typeof here)[], defaults: (typeof here)[]) => {
    const got = pickHome({ project, all: defaults });
    return got && [got.view.id, got.scope];
  };
  expect(seen([here], [all])).toStrictEqual(["here", "project"]);
  expect(seen([home("mine", "project:RSVA", false)], [all])).toStrictEqual(["all", "all"]);
  expect(seen([], [home("mine", "", false)])).toBe(undefined);
});
