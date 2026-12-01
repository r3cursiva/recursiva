// The screens' key tables (PLNR-424): the keys lines are the artboards', every key a line says is one the screen takes,
// chords wait for their second key, and the lists' cursors move alike.
import { expect, test } from "bun:test";
import type { App } from "./app.ts";
import { ACTIVITY_KEYS, cursorKey, helpOf, hintsOf, ISSUE_KEYS, LIST_KEYS, press, type Binding } from "./keys.ts";
import { QUEUE_HINTS, QUEUE_KEYS } from "./queue.ts";

const on = (from: "list" | "queue" | null) => ({ reading: () => (from ? { from } : null) }) as unknown as App;

test("the keys lines: the list's (the artboard's and . more), the issue screen's with the issue's actions (PLNR-439)", () => {
  expect(hintsOf(LIST_KEYS, false, on(null))).toStrictEqual([
    ["j/k", "move"],
    ["↵", "open"],
    ["f", "filter"],
    ["s", "state"],
    ["d", "dispatch"],
    [".", "more"],
    ["g q", "queue"],
    ["o", "browser"],
    ["q", "quit"],
  ]);
  expect(hintsOf(LIST_KEYS, true, on(null))).toStrictEqual(hintsOf(LIST_KEYS, false, on(null)).slice(0, 6));
  expect(hintsOf(ISSUE_KEYS, false, on("list")).map(([k]) => k)).toStrictEqual([
    "↑↓",
    "j/k ←→",
    "s",
    "p",
    "a",
    "r",
    "d",
    ".",
    "Esc",
  ]);
  // At 80 columns p and a go: the menu and the sheet have them.
  expect(hintsOf(ISSUE_KEYS, true, on("list")).map(([k]) => k)).toStrictEqual([
    "↑↓",
    "j/k ←→",
    "s",
    "r",
    "d",
    ".",
    "Esc",
  ]);
  // From the queue j, k, ← and → are the queue's: the line does not offer them.
  expect(hintsOf(ISSUE_KEYS, false, on("queue")).map(([k]) => k)).toStrictEqual([
    "↑↓",
    "s",
    "p",
    "a",
    "r",
    "d",
    ".",
    "Esc",
  ]);
  expect(QUEUE_HINTS.map(([k]) => k)).toStrictEqual(["↵", "d", "→", "←", "c", "o", "u", "Esc"]);
});

test("every key a line or the sheet names is one its screen takes, and every key it takes is in its sheet", () => {
  for (const table of [LIST_KEYS, ISSUE_KEYS, QUEUE_KEYS, ACTIVITY_KEYS] as unknown as Binding<unknown>[][]) {
    // An entry with a line of its own runs, or says a key taken before the screen's (q, ⌃K, the mouse).
    for (const b of table)
      if (b.hint || b.help)
        expect(b.run || b.keys.length === 0, `${b.help?.[0] ?? b.hint?.[0]} does nothing`).toBeTruthy();
    // A key taken with no line of its own is the pair of the entry right before it (k of j, end of home), which names both.
    table.forEach((b, i) => {
      if (b.run && !b.help) expect(table[i - 1]?.help, `${b.keys.join(" ")} is in no sheet`).toBeTruthy();
    });
  }
  expect(helpOf(LIST_KEYS).at(-1)?.[0]).toBe("q  ⌃C");
});

test("a chord waits for its second key; a second key that ends none is dropped", () => {
  const ran: string[] = [];
  const table: Binding<null>[] = [
    { keys: ["g q"], run: () => ran.push("queue") },
    { keys: ["q"], run: () => ran.push("q") },
  ];
  const held = { chord: "" };
  expect(press(table, null, "g", held)).toBe(true);
  expect(held.chord).toBe("g");
  expect(press(table, null, "q", held)).toBe(true);
  expect(ran).toStrictEqual(["queue"]);
  press(table, null, "g", held);
  expect(press(table, null, "x", held), "taken by the chord").toBe(true);
  expect(held.chord).toBe("");
  expect(press(table, null, "x", held)).toBe(false);
  expect(ran).toStrictEqual(["queue"]);
});

test("an entry not there now takes nothing: j and k on the issue screen opened from the queue", () => {
  let stepped = 0;
  const app = { ...on("queue"), step: () => stepped++ } as unknown as App;
  expect(press(ISSUE_KEYS, app, "j", { chord: "" })).toBe(false);
  expect(press(ISSUE_KEYS, { ...on("list"), step: () => stepped++ } as unknown as App, "j", { chord: "" })).toBe(true);
  expect(stepped).toBe(1);
});

test("a list's cursor: a click on a row, the arrows, j and k only where they are not letters, never past the ends", () => {
  expect(cursorKey(0, "at:7", 5)).toBe(4);
  expect(cursorKey(0, "down", 5)).toBe(1);
  expect(cursorKey(4, "down", 5)).toBe(4);
  expect(cursorKey(0, "up", 5)).toBe(0);
  expect(cursorKey(0, "j", 5)).toBe(null);
  expect(cursorKey(0, "j", 5, true)).toBe(1);
  expect(cursorKey(0, "down", 0)).toBe(0);
  expect(cursorKey(2, "x", 5)).toBe(null);
});

test("a key does one thing on a screen; A is free (the web's assignees, archive is in the menu)", () => {
  for (const table of [LIST_KEYS, ISSUE_KEYS, ACTIVITY_KEYS]) {
    const keys = table.flatMap((b) => b.keys);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toStrictEqual([]);
    expect(!keys.includes("A")).toBeTruthy();
  }
});

test("the Activity (RSVA-643): g a opens it from the list; its cursor moves by rows and pages, ↵ opens the issue over it, Esc goes back", () => {
  const did: string[] = [];
  let at = 0;
  const app = {
    ...on(null),
    openActivity: () => did.push("open"),
    closeActivity: () => did.push("close"),
    watching: () => ({ selected: at, top: 0 }),
    selectActivity: (n: number) => (at = n),
    activityRows: () => 11,
    target: () => ({ id: "i1" }),
    read: (id: string, from: string) => did.push(`read ${id} ${from}`),
  } as unknown as App;
  const held = { chord: "" };
  press(LIST_KEYS, app, "g", held);
  press(LIST_KEYS, app, "a", held);
  press(ACTIVITY_KEYS, app, "j", held);
  expect(at).toBe(1);
  press(ACTIVITY_KEYS, app, "pagedown", held);
  expect(at, "a page is the rows on screen less one").toBe(11);
  press(ACTIVITY_KEYS, app, "home", held);
  expect(at).toBe(0);
  press(ACTIVITY_KEYS, app, "enter", held);
  press(ACTIVITY_KEYS, app, "esc", held);
  expect(did).toStrictEqual(["open", "read i1 activity", "close"]);
  expect(hintsOf(ACTIVITY_KEYS, false, app).map(([k]) => k)).toStrictEqual(["j/k", "↵", "s", ".", "o", "Esc", "q"]);
});
