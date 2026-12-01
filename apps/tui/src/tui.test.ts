import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { issue, L, S, U } from "../../../packages/query/test/fixture.ts";
import { fileDisks } from "./disk.ts";
import { Grid, GridScreen } from "./grid.ts";
import { layoutDescription, READING_LOOK } from "./description.ts";
import { paintHome, type HomeView } from "./home.ts";
import { activityOf, cardOf, rowsOf, similarField, type HomeSource } from "./home-view.ts";
import { paintIssue, type ActivityRow, type CommentView, type IssueDetails, type IssueView } from "./issue.ts";
import { activityView } from "./activity-view.ts";
import { paintActivity } from "./activity.ts";
import { MY_WORK } from "@rsva/terminal/issues";
import { avatarTone, initials } from "@rsva/display/avatar";
import { checksName } from "@rsva/display/github";
import { clockTime, dayLabel } from "@rsva/display/time";
import { fitCells, imagesOn, Pictures, pngSize } from "./images.ts";
import { paintConfirm, paintStatePicker } from "./panels.ts";
import { fieldLines, fieldText } from "./widgets.ts";
import { edited, editField, hintKeys, keyOf, keyReader, screenOf, type Field } from "./terminal.ts";
import { remember, remembered } from "./state.ts";
import { contrast } from "@rsva/display/theme-css";
import { READS, themeColours, THEMES } from "./theme.ts";
import { cursorOn, listOf, START_QUERY, type Source } from "./view.ts";

const E = String.fromCharCode(27);
const P = "00000000-0000-4000-8000-000000000001";

/** The query fixture's workspace as the engine's store shows it. */
function source(issues: ReturnType<typeof issue>[], description?: string): Source {
  return {
    me: U.alex,
    issues: new Map(issues.map((i) => [i.id, i])),
    states: new Map(Object.values(S).map((s) => [s.id, s])),
    labels: new Map(),
    users: new Map(Object.values(U).map((u) => [u.id, u])),
    cycles: new Map(),
    projects: new Map([[P, { id: P, key: "PLNR", name: "Planner" } as never]]),
    issueKey: (i) => `PLNR-${i.number}`,
    issueByKey: (key) => issues.find((i) => `PLNR-${i.number}` === key),
    isBlocked: () => false,
    isBlocking: () => false,
    hasLink: () => false,
    relationsOf: () => ({ blockedBy: [], blocks: [], related: [], duplicateOf: null, duplicates: [] }),
    attachmentsOf: () => [],
    description: () =>
      description
        ? ({
            doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: description }] }] },
          } as never)
        : undefined,
  } as Source;
}

test("the list: a query's issues, what moves first (started, then Todo, then the backlog), newest change first within a state", () => {
  const mine = { assigneeIds: [U.alex.id] };
  const s = source([
    issue(1, { ...mine, stateId: S.progress.id, updatedAt: "2026-11-01 10:00:00+00" }),
    issue(2, { ...mine, stateId: S.backlog.id }),
    issue(3, { ...mine, stateId: S.progress.id, updatedAt: "2026-11-03 10:00:00+00" }),
    issue(4, { ...mine, stateId: S.done.id }),
    issue(5, { assigneeIds: [U.zoe.id], stateId: S.progress.id }),
    issue(6, { ...mine, stateId: S.todo.id, deletedAt: "2026-11-02 10:00:00+00" }),
    issue(7, { assigneeIds: [U.zoe.id], stateId: S.todo.id }),
  ]);
  const keys = (q: string) => listOf(s, q).items.map((i) => [i.row.key, i.row.state]);
  expect(keys(MY_WORK)).toStrictEqual([
    ["PLNR-3", "In Progress"],
    ["PLNR-1", "In Progress"],
    ["PLNR-2", "Backlog"],
  ]);
  expect(
    keys(START_QUERY).map(([k]) => k),
    "the start: every open issue, anyone's, closed and deleted ones left out",
  ).toStrictEqual(["PLNR-3", "PLNR-1", "PLNR-5", "PLNR-7", "PLNR-2"]);
  const bad = listOf(s, "colour:red");
  expect(bad.items).toStrictEqual([]);
  expect(bad.error).toBeTruthy();
});

test("the order within a state is the query's order: (PLNR-401); the groups keep theirs", () => {
  const s = source([
    issue(1, { stateId: S.progress.id, priority: 3, updatedAt: "2026-11-03 10:00:00+00", dueDate: null }),
    issue(2, { stateId: S.progress.id, priority: 1, updatedAt: "2026-11-01 10:00:00+00", dueDate: "2026-11-20" }),
    issue(3, { stateId: S.progress.id, priority: 0, updatedAt: "2026-11-02 10:00:00+00", dueDate: "2026-11-10" }),
    issue(4, { stateId: S.todo.id, priority: 1 }),
  ]);
  const keys = (order = "") => listOf(s, `${START_QUERY} ${order}`).items.map((i) => i.row.key);
  expect(keys(), "no order: the newest change first").toStrictEqual(["PLNR-1", "PLNR-3", "PLNR-2", "PLNR-4"]);
  expect(keys("order:priority"), "urgent first, none last, Todo still after In Progress").toStrictEqual([
    "PLNR-2",
    "PLNR-1",
    "PLNR-3",
    "PLNR-4",
  ]);
  expect(keys("sort:due"), "the earliest due first, no date last").toStrictEqual([
    "PLNR-3",
    "PLNR-2",
    "PLNR-1",
    "PLNR-4",
  ]);
  expect(listOf(s, "order:colour").error, "an order the language does not have is the query's error").toBeTruthy();
});

test("the cursor stays on its issue as the list moves, and on its place when the issue's state takes it to another group", () => {
  const s = source([issue(1, { stateId: S.progress.id }), issue(2), issue(3), issue(4), issue(5)]);
  const keys = (items: { row: { key: string } }[]) => items.map((i) => i.row.key);
  const list = () => listOf(s, START_QUERY).items;
  const prev = list();
  const was = prev.map((i) => i.issue.stateId);
  expect(keys(prev)).toStrictEqual(["PLNR-1", "PLNR-5", "PLNR-4", "PLNR-3", "PLNR-2"]);
  const stateOf = (id: string) => s.issues.get(id)?.stateId;
  const on = (at: number, next = list()) => {
    const c = cursorOn(prev, was, at, next, stateOf);
    return {
      on: next[c.at]?.row.key,
      left: c.left && [c.left.prev, c.left.next].map((id) => (id ? `PLNR-${s.issues.get(id)!.number}` : undefined)),
    };
  };
  expect(on(2), "nothing changed: on its issue").toStrictEqual({ on: "PLNR-4", left: null });
  // A newer change moves PLNR-3 to the top of Todo: the cursor goes with it.
  s.issues.get(prev[3]!.issue.id)!.updatedAt = "2026-11-06 12:00:00.000+00";
  expect(keys(list())).toStrictEqual(["PLNR-1", "PLNR-3", "PLNR-5", "PLNR-4", "PLNR-2"]);
  expect(on(3), "moved within its group: the cursor goes with it").toStrictEqual({ on: "PLNR-3", left: null });
  // Dispatched: PLNR-4 goes to In Progress, the cursor stays where it was, on the issue that came after it.
  s.issues.get(prev[2]!.issue.id)!.stateId = S.progress.id;
  expect(keys(list())[0]).toBe("PLNR-4");
  expect(on(2), "its state changed: the place kept, its old neighbours remembered").toStrictEqual({
    on: "PLNR-3",
    left: ["PLNR-5", "PLNR-3"],
  });
  // The last one: no issue after it, the cursor goes to the one before.
  s.issues.get(prev[4]!.issue.id)!.stateId = S.progress.id;
  expect(on(4)).toStrictEqual({ on: "PLNR-3", left: ["PLNR-3", undefined] });
});

test("a proposal's card lists up to three similar open issues, the proposal itself and closed ones left out (PLNR-295)", () => {
  const proposal = issue(1, { title: "Redirect after login goes to the wrong page", stateId: S.backlog.id });
  const s = source([
    proposal,
    issue(2, { title: "Redirect after login goes to a wrong page" }),
    issue(3, { title: "Login redirect goes to the wrong page", stateId: S.progress.id }),
    issue(4, { title: "Redirect after login goes to the wrong page", stateId: S.done.id }),
    issue(5, { title: "Redirect after sign-in goes to the wrong page" }),
    issue(6, { title: `Redirect after login ${E}]0;owned${String.fromCharCode(7)}goes to the wrong page, again` }),
    issue(7, { title: "Redirect after login goes to the wrong page", deletedAt: "2026-11-02 10:00:00+00" }),
    issue(8, { title: "Quartz clock drifts by a minute" }),
  ]);
  const field = similarField(s, proposal)!;
  expect(field.label).toBe("similar");
  expect(field.lines.length, "three at most").toBe(3);
  const text = field.lines.map((l) => l.map(([t]) => t).join(""));
  expect(text[0]!, "the best first").toMatch(/^PLNR-2  Redirect after login goes to a wrong page$/);
  expect(
    text.every((t) => !/PLNR-[1478] /.test(t)),
    "not itself, not a closed or deleted issue, not another subject",
  ).toBeTruthy();
  expect(
    text.every((t) => !t.includes(E)),
    "the server's text reaches a cell cleaned",
  ).toBeTruthy();
  expect(similarField(s, issue(8, { title: "Quartz clock drifts by a minute" })), "nothing similar: no field").toBe(
    null,
  );
});

const status = { connection: "online" as const, message: [], brief: "", session: "plnr", time: "14:32" };

test("the home view from the copy: groups by state with their colours, the card's fields, agents on rows", () => {
  const i = issue(7, { assigneeIds: [U.alex.id], stateId: S.progress.id, priority: 2 });
  const s = {
    ...source([i], "Read the logs first."),
    statesOf: () => Object.values(S),
    githubOf: () => [],
  } as unknown as HomeSource & Source;
  const items = listOf(s, START_QUERY).items;
  const groups = rowsOf(
    s,
    items,
    new Map([["PLNR-7", { state: "running", model: "opus", startedAt: "2026-11-05T10:00:00Z" } as const]]),
    Date.parse("2026-11-05T10:04:00Z"),
  );
  expect(groups[0]!.state).toStrictEqual({ name: "In Progress", glyph: "◐", tone: "status-progress" });
  expect(groups[0]!.rows[0]!.agent).toStrictEqual({ state: "running", text: "opus 4m", short: "4m" });
  const card = cardOf(s, i, Date.now());
  expect([card.key, card.priority, card.description]).toStrictEqual(["PLNR-7", 2, "Read the logs first.\n"]);
  expect(card.fields.find((f) => f.label === "assignees")!.lines).toStrictEqual([[[U.alex.email, { fg: "ink" }]]]);
  // PLNR-398: an empty field is left out, the delegate's stays with how to dispatch; a project named by its key, once.
  const text = (c: typeof card, label: string) =>
    c.fields.find((f) => f.label === label)?.lines.map((l) => l.map(([t]) => t).join(""));
  const alone = cardOf(
    { ...s, projects: new Map([[P, { id: P, key: "PLNR", name: "PLNR" } as never]]) } as HomeSource,
    { ...i, assigneeIds: [] },
    Date.now(),
  );
  expect(text(alone, "assignees")).toBe(undefined);
  expect(text(alone, "delegate")).toStrictEqual(["—   d dispatches to an agent"]);
  expect([text(alone, "project"), text(card, "project")]).toStrictEqual([["PLNR"], ["PLNR  Planner"]]);
});

test("text from the server cannot drive the terminal: no control character reaches a cell", () => {
  const evil = `Title${E}]52;c;cHduZWQ=${String.fromCharCode(7)}${E}[2J${E}[H\u009b31m\tend\r\nPLNR-1 Fake row`;
  const i = issue(9, { assigneeIds: [U.alex.id], stateId: S.todo.id, title: evil });
  const s = {
    ...source([i], `Body${E}]0;owned${String.fromCharCode(7)}`),
    statesOf: () => Object.values(S),
    githubOf: () => [],
  } as unknown as HomeSource & Source;
  const items = listOf(s, START_QUERY).items;
  const v: HomeView = {
    head: { view: "My issues", workspace: `ws${E}[2J`, count: 1, query: START_QUERY, running: 0, waiting: 0 },
    groups: rowsOf(s, items, new Map(), Date.now()),
    selected: 0,
    top: 0,
    card: cardOf(s, i, Date.now()),
    status: { ...status, message: [[`refused${E}]52;c;eA==${String.fromCharCode(7)}`, { fg: "error" }]] },
    keys: [],
    keysNarrow: [],
  };
  const { grid } = paintHome(v, { columns: 120, rows: 36 });
  const bad = grid.cells.filter((c) => /[\u0000-\u001f\u007f-\u009f]/.test(c.ch));
  expect(bad).toStrictEqual([]);
});

test("the screen writes only the rows that changed, in 24-bit colour, in one synchronized write", async () => {
  const writes: string[] = [];
  const screen = new GridScreen({ write: (d, done) => (writes.push(d), done?.(), true) }, themeColours("graphite"));
  const g = new Grid(4, 2);
  g.text(0, 0, "ab", { fg: "ink" });
  expect((await screen.draw(g)) > 0).toBeTruthy();
  expect(await screen.draw(g), "nothing changed: nothing written").toBe(0);
  g.text(0, 1, "c", { fg: "accent", at: "B" });
  await screen.draw(g);
  expect(writes.at(-1)!).toMatch(new RegExp(`^${E}\\[\\?2026h${E}\\[2;1H${E}\\[0;1;38;2;217;70;28;48;2;22;22;21mc`));
  expect(!writes.at(-1)!.includes(`${E}[1;1H`), "the first row is not written again").toBeTruthy();
});

test("a picker with more states than the screen has rows stays on the screen, the chosen state in view", () => {
  const g = new Grid(80, 12);
  const states = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    name: `State ${i}`,
    glyph: "○",
    tone: "status-todo" as const,
  }));
  paintStatePicker(g, { states, current: "0", filter: "", at: 30 }, "PLNR-1", { x: 3, y: 5 });
  expect(
    g.cells.some(
      (c, n) =>
        c.ch === "▌" &&
        g.cells
          .slice(n, n + 20)
          .map((x) => x.ch)
          .join("")
          .includes("State 30"),
    ),
  ).toBeTruthy();
  expect(g.cells.length).toBe(80 * 12);
});

test("a field shows the text as typed: spaces kept, a trailing one too; lines broken at the field's end", () => {
  expect(fieldLines("домен  будет rsva.dev, ", 40)).toStrictEqual(["домен  будет rsva.dev, "]);
  expect(fieldLines("one two three", 8)).toStrictEqual(["one two ", "three"]);
  expect(fieldLines("abcdefghij", 4)).toStrictEqual(["abcd", "efgh", "ij"]);
  expect(fieldLines("a\n\nb", 10)).toStrictEqual(["a", "", "b"]);
});

test("a field's moves as Rex sends them (RSVA-465): ⌥ and Ctrl with an arrow by words, ⌘ with one to an end; ⌘ with a letter is never typed", () => {
  const seqs = [
    `${E}[1;3D`,
    `${E}[1;3C`,
    `${E}[1;5D`,
    `${E}[1;9D`,
    `${E}[1;9C`,
    `${E}[1;9A`,
    `${E}[1;9B`,
    `${E}[1;2H`,
    `${E}[127;3u`,
    `${E}[127;9u`,
    `${E}b`,
    `${E}f`,
    `${E}\x7f`,
    `${E}[107;9u`,
    `${E}[97;2u`,
  ];
  const names = [
    "alt-left",
    "alt-right",
    "ctrl-left",
    "super-left",
    "super-right",
    "super-up",
    "super-down",
    "shift-home",
    "alt-backspace",
    "super-backspace",
    "alt-left",
    "alt-right",
    "alt-backspace",
    "super-k",
    "A",
  ];
  expect(seqs.map(keyOf)).toStrictEqual(names);
});

test("a field of lines edits at its cursor (RSVA-465): moves by characters, words, lines and to the ends; deletes and types there", () => {
  const run = (f: Field, ...keys: string[]) => keys.reduce((x, k) => editField(x, k, true, 40) ?? x, f);
  const f = { text: "one two\nthree four", at: 18 };
  expect(run(f, "left", "left", "X")).toStrictEqual({ text: "one two\nthree foXur", at: 17 });
  expect(run(f, "alt-left", "alt-left", "backspace")).toStrictEqual({ text: "one twothree four", at: 7 });
  expect(run(f, "home").at, "Home: the start of the line, not of the text").toStrictEqual(8);
  expect(run(f, "super-up").at).toStrictEqual(0);
  expect(run({ ...f, at: 13 }, "up").at, "↑ keeps the column").toStrictEqual(5);
  expect(run({ ...f, at: 3 }, "down", "end").at).toStrictEqual(18);
  expect(run({ ...f, at: 3 }, "shift-enter")).toStrictEqual({ text: "one\n two\nthree four", at: 4 });
  expect(run({ ...f, at: 3 }, "delete", "alt-right", "super-backspace")).toStrictEqual({ text: "\nthree four", at: 0 });
  expect(run({ text: "ab😀c", at: 4 }, "left", "delete"), "an emoji is one character").toStrictEqual({
    text: "abc",
    at: 2,
  });
  expect(
    run({ text: "x".repeat(38), at: 0 }, `${E}[200~abcdef`).text.length,
    "past the field's most nothing goes in",
  ).toStrictEqual(40);
  expect(editField(f, "tab", true)).toBe(null);
  // A one-line field keeps its cursor at the end: moves are not its keys there.
  expect(edited("plnr", "alt-backspace")).toBe("");
});

test("a field draws its cursor where it is: the character under it in the field's colour on ink; lines scroll to keep it in view", () => {
  const g = new Grid(12, 2);
  fieldText(g, 0, 0, 10, 2, "abc", 1, "", "panel", 12);
  expect([g.cells[1]!.ch, g.cells[1]!.bg, g.cells[1]!.fg]).toStrictEqual(["b", "ink", "panel"]);
  const h = new Grid(12, 2);
  fieldText(h, 0, 0, 10, 2, "one\ntwo\nthree\nfour", 0, "", "panel", 12);
  expect(
    h.cells
      .slice(0, 3)
      .map((c) => c.ch)
      .join(""),
    "the cursor on the first line shows it",
  ).toBe("one");
  const k = new Grid(12, 2);
  fieldText(k, 0, 0, 10, 2, "one\ntwo\nthree\nfour", 18, "", "panel", 12);
  expect(
    k.cells
      .slice(12, 16)
      .map((c) => c.ch)
      .join(""),
    "at the end the last lines show",
  ).toBe("four");
});

test("a cut keeps a wide character whole and ends with an ellipsis at the edge", () => {
  const g = new Grid(6, 1);
  g.text(0, 0, "ab通知cd", { fg: "ink" }, 6);
  expect(g.cells.map((c) => c.ch)).toStrictEqual(["a", "b", "通", "", " ", "…"]);
});

test("keys of the kitty protocol: Shift+Enter, Esc, Ctrl with a letter; Alt+Enter without it", () => {
  expect(
    [`${E}[13u`, `${E}[13;2u`, `${E}[13;3u`, `${E}[13;5u`, `${E}[27u`, `${E}[99;5u`, `${E}[107;5u`, `${E}\r`].map(
      keyOf,
    ),
  ).toStrictEqual(["enter", "shift-enter", "alt-enter", "ctrl-enter", "esc", "ctrl-c", "ctrl-k", "alt-enter"]);
});

test("in Rex the screen says it is recursiva and clears that when it leaves; elsewhere nothing is said (PLNR-452)", () => {
  const rex = screenOf({ TERM_PROGRAM: "rex" });
  expect(rex.on.endsWith(`${E}]7501;state=idle:app=recursiva${E}\\`)).toBeTruthy();
  expect(rex.off.startsWith(`${E}]7501;state=clear${E}\\`)).toBeTruthy();
  const other = screenOf({ TERM_PROGRAM: "ghostty" });
  expect(!other.on.includes("7501") && !other.off.includes("7501")).toBeTruthy();
  expect(rex.on.replace(`${E}]7501;state=idle:app=recursiva${E}\\`, "")).toBe(other.on);
});

test("keys by name", () => {
  expect(
    [`${E}[A`, `${E}[B`, `${E}[5~`, `${E}[6~`, "\r", E, "\x7f", String.fromCharCode(3), "j", " "].map(keyOf),
  ).toStrictEqual(["up", "down", "pageup", "pagedown", "enter", "esc", "backspace", "ctrl-c", "j", " "]);
});

test("a read with several keys in it is each of them: a held arrow, Ctrl+K and a letter, a typist", () => {
  const keysOf = keyReader();
  expect(keysOf(`${E}[B${E}[B${E}[B`)).toStrictEqual(["down", "down", "down"]);
  expect(keysOf(`jjk`)).toStrictEqual(["j", "j", "k"]);
  expect(keysOf(`${E}[107;5ua\t${E}`)).toStrictEqual(["ctrl-k", "a", "tab", "esc"]);
  expect(keysOf(`${E}OA${E}[5~${E}\rй😀`)).toStrictEqual(["up", "pageup", "alt-enter", "й", "😀"]);
});

test("the mouse (PLNR-383): a left press is a click on its cell from 0, the wheel ↑ and ↓; a release, another button, the old encoding nothing", () => {
  const keysOf = keyReader();
  expect(keysOf(`${E}[<0;12;5M${E}[<0;12;5m`), "the release is no key").toStrictEqual(["click:11:4"]);
  expect(keysOf(`${E}[<64;3;3M${E}[<65;3;3M${E}[<69;3;3M`), "Shift with the wheel is still the wheel").toStrictEqual([
    "up",
    "down",
    "down",
  ]);
  expect(
    keysOf(`${E}[<2;1;1M${E}[<1;1;1M${E}[<16;4;2M`),
    "the right and the middle buttons: nothing; Ctrl with the left: a click",
  ).toStrictEqual(["click:3:1"]);
  expect(keysOf(`${E}[M !!j`), "the old encoding's three bytes are not typed").toStrictEqual(["j"]);
  expect(edited("plnr", "click:1:1")).toBe(null);
  expect(edited("plnr", "at:3")).toBe(null);
  expect(["↵", "Esc", "s", "g q", "⌃K", "→", "?", "j/k", "↑↓", "1–7", "q  ⌃C"].map(hintKeys)).toStrictEqual([
    ["enter"],
    ["esc"],
    ["s"],
    ["g", "q"],
    ["ctrl-k"],
    ["right"],
    ["?"],
    [],
    [],
    [],
    [],
  ]);
});

test("a field takes characters, Backspace and Ctrl+U; a key's name is never typed into it", () => {
  for (const key of [
    "tab",
    "left",
    "right",
    "home",
    "pageup",
    "shift-enter",
    "ctrl-k",
    "ctrl-e",
    "alt-enter",
    `${E}[Z`,
    `${E}[15~`,
  ])
    expect(edited("plnr", key), key).toBe(null);
  expect(edited("plnr", "x")).toBe("plnrx");
  expect(edited("plnr", "T")).toBe("plnrT");
  expect(edited("ok😀", "backspace")).toBe("ok");
  expect(edited("plnr", "ctrl-u")).toBe("");
});

test("a paste is one key, its text, across reads; its Enters and keys' names are text, never keys", () => {
  const keysOf = keyReader();
  const paste = `${E}[200~one\r\r${E}[Bq\ttwo${E}[201~`;
  expect(keysOf(`j${paste}k`)).toStrictEqual(["j", `${E}[200~one\r\r${E}[Bq\ttwo`, "k"]);
  // Split anywhere, the closing bytes too: the keys after it are keys again.
  expect([`${E}[200~ab`, `c${E}[20`, `1~${E}[A`].flatMap(keysOf)).toStrictEqual([`${E}[200~abc`, "up"]);
  const key = keysOf(paste)[0]!;
  // Only the control bytes go: an arrow's bytes in a paste leave their letters.
  expect(edited("", key, true)).toBe("one\n\n[Bq two");
  expect(edited("x ", key)).toBe("x one  [Bq two");
  // C1 controls and the marks that reorder text go as well, as from the server's text.
  expect(edited("", `${E}[200~a\u009b2Jb\u202ec\u2066d`)).toBe("a2Jbcd");
});

test("the disk: what goes in comes back with its Maps, files 0600 in folders 0700, a later feed is kept, remove takes all", async () => {
  const root = await mkdtemp(join(tmpdir(), "plnr-disk-"));
  try {
    const disks = fileDisks(root);
    const d = await disks.open("rsva:atlas");
    expect(await d.loadSnapshot()).toBe(undefined);
    await d.saveSnapshot({ s: 5, m: new Map([["a", 1]]) });
    expect(await d.loadSnapshot()).toStrictEqual({ s: 5, m: new Map([["a", 1]]) });
    await d.putTx("t1", { id: "t1" });
    await d.putTx("t2", { id: "t2" });
    await d.delTx("t1");
    await d.delTx("missing");
    expect(await d.pendingTxs()).toStrictEqual([{ id: "t2" }]);
    const feed = (id: string, s: number) => ({ id, s }) as never;
    await d.putFeeds([feed("i1", 10), feed("i2", 3)]);
    await d.putFeeds([feed("i1", 4)]);
    expect((await d.getFeed("i1"))?.s, "an older answer does not overwrite a later copy").toBe(10);
    await d.putFeeds([feed("i2", 6)], true);
    expect(
      [(await d.getFeed("i1")) ?? null, (await d.getFeed("i2"))?.s],
      "replace drops the feeds the answer has not",
    ).toStrictEqual([null, 6]);
    await d.delFeeds(["i2"]);
    expect(await d.getFeed("i2")).toBe(undefined);
    const dir = join(root, "rsva%3Aatlas");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "snapshot.bin"))).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).sort(), "no temporary file left").toStrictEqual([
      "feeds",
      "format",
      "snapshot.bin",
      "tx",
    ]);
    await disks.remove("rsva:atlas");
    expect(await readdir(root)).toStrictEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A painted row's characters, without the trailing blanks. */
const row = (g: Grid, y: number) =>
  Array.from({ length: g.w }, (_, x) => g.at(x, y).ch)
    .join("")
    .trimEnd();

/** An issue screen of PLNR-7: forty lines of description, two comments on two days, the second with a reply. */
function reading(top = 0): IssueView {
  const i = issue(7, {
    assigneeIds: [U.alex.id],
    stateId: S.progress.id,
    priority: 2,
    title: "Read the logs before the release",
  });
  const text = Array.from({ length: 40 }, (_, n) => `Line ${n + 1} of the description.`).join("\n\n");
  const s = { ...source([i], "x"), statesOf: () => Object.values(S), githubOf: () => [] } as unknown as HomeSource &
    Source;
  const card = { ...cardOf(s, i, Date.now()), description: text };
  const by = (n: string, more: Partial<CommentView> = {}): CommentView => ({
    author: n,
    name: n,
    initials: n.slice(0, 2).toUpperCase(),
    tone: "sage",
    agent: false,
    at: "2026-11-06T07:44:00.000Z",
    time: "14:44",
    edited: false,
    via: null,
    deleted: false,
    body: `${n} says hello`,
    reactions: [],
    ...more,
  });
  const agent = by("bot", { agent: true, reactions: [{ emoji: "+1", count: 1 }] });
  const rows: ActivityRow[] = [
    { kind: "day", label: "Wed, Oct 28" },
    { kind: "thread", thread: { ...by("ann", { at: "2026-10-28T05:01:00.000Z", time: "12:01" }), replies: [] } },
    { kind: "day", label: "Today" },
    { kind: "thread", thread: { ...by("bob"), replies: [agent] } },
  ];
  return {
    source: "Open issues",
    place: { at: 3, of: 41 },
    card,
    activity: { status: "ready", comments: 3, older: false, rows },
    top,
    status,
    keys: [
      ["↑↓", "scroll"],
      ["j/k ←→", "next"],
      ["Tab", "heading"],
      ["s", "state"],
      ["d", "dispatch"],
      ["Esc", "back"],
    ],
  };
}

test("the issue screen at 80×24, as TuiIssue80: the head, the key, the title, its chips, the properties folded into a line, the text with its scrollbar", () => {
  const g = new Grid(80, 24);
  const { top, page } = paintIssue(g, reading());
  expect(top).toBe(0);
  expect(row(g, 0)).toMatch(/recursiva {2}Open issues › PLNR-7 +3 of 41$/);
  expect(row(g, 2)).toMatch(/^ {3}PLNR-7$/);
  expect(row(g, 3)).toMatch(/^ {2}Read the logs before the release$/);
  expect(row(g, 5)).toMatch(/^ {3}◐ In Progress {3}▂▄▆ High/);
  expect(row(g, 6)).toMatch(new RegExp(`^ {2}i all properties · ${U.alex.email}`));
  expect(row(g, 8), "the text, its scrollbar's thumb at the top").toMatch(/^ {2}Line 1 of the description\. +┃$/);
  expect(row(g, 21), "the scrollbar's track below the thumb").toMatch(/│$/);
  expect(row(g, 23)).toMatch(
    /^ ↑↓ scroll {2}j\/k ←→ next {2}Tab heading {2}s state {2}d dispatch {2}Esc back +\? keys$/,
  );
  expect(page).toBe(22 - 8);
});

test("from 120 columns the properties sit in a panel on the right, as TuiIssue: state, priority, cycle and its progress, people, labels, project, parent, relations, pull request, links", () => {
  const v = reading();
  const details: IssueDetails = {
    project: { key: "PLNR", name: "Recursiva", tile: ["#ffffff", "#7a5c34"] },
    parent: { key: "PLNR-290", title: "Views: saved, shared and docked" },
    assignees: [{ email: "a@acme.test", initials: "AV", tone: "slate" }],
    delegate: { email: "bot@example.com", agent: true },
    cycle: { name: "C7", dates: "Nov 3 – 16", done: 9, total: 14 },
    relations: [{ kind: "blocks", key: "PLNR-307", mark: { name: "Todo", glyph: "○", tone: "status-todo" } }],
    pulls: [
      {
        number: 412,
        title: "Dock the view panel",
        state: "draft",
        checks: "pass",
        failing: 0,
        url: "https://github.com/r3cursiva/recursiva/pull/412",
      },
    ],
    links: [{ site: "Figma", title: "View panel", url: "https://www.figma.com/file/view-panel" }],
    children: [],
    created: { day: "Oct 28", by: "a@acme.test" },
    updated: "2m ago",
  };
  const g = new Grid(120, 36);
  paintIssue(g, { ...v, place: { at: 2, of: 7, prev: "PLNR-306", next: "PLNR-304" }, details });
  const rows = [...Array(g.h).keys()].map((y) => row(g, y));
  expect(rows[0]!, "the issues [ and ] go to").toMatch(/\[ PLNR-306 {4}2 of 7 {4}PLNR-304 \]$/);
  expect(rows[2]!).toMatch(/^ {3}PLNR {2}PLNR-7 {2}in PLNR-290 Views: saved, shared and docked +│ PROPERTIES +e edit$/);
  expect([g.at(3, 2).bg, g.at(3, 2).fg], "the project's tile").toStrictEqual(["#7a5c34", "#ffffff"]);
  const at = (t: string) => rows.findIndex((r) => r.includes(t));
  for (const [label, value] of [
    ["State", "◐ In Progress"],
    ["Priority", "▂▄▆ High"],
    ["Cycle", "C7 Nov 3 – 16"],
    ["Assignee", "AV a@acme.test"],
    ["Delegate", "◈ bot@example.com"],
    ["Project", "PLNR  Recursiva"],
    ["Parent", "PLNR-290"],
    ["blocks", "○ PLNR-307"],
    ["Created", "Oct 28 · a@acme.test"],
    ["Updated", "2m ago"],
  ] as const)
    expect(rows[at(`│ ${label}`)]!, label).toMatch(
      new RegExp(`│ ${label} +${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
  expect(rows[at("Cycle") + 1]!, "the cycle's progress").toMatch(/│ {12}█{6}█{4} 9\/14$/);
  expect(
    at("RELATIONS") > at("Parent") && at("PULL REQUEST") > at("RELATIONS") && at("LINKS") > at("PULL REQUEST"),
  ).toBeTruthy();
  expect(rows[at("│ #412")]!).toMatch(/│ #412 Dock the view panel$/);
  expect(rows[at("│ #412") + 1]!).toMatch(/│ {2}draft {3}✓ Passing$/);
  expect(g.at(84, 10).ch, "the panel's rule").toBe("│");
  expect(!rows[5]!.includes("│ assignees"), "no fields above the text when the panel shows them").toBeTruthy();
  const tall = new Grid(160, 60);
  paintIssue(tall, { ...v, details });
  const lines = [...Array(tall.h).keys()].map((y) => row(tall, y));
  const state = lines.findIndex((r) => r.includes("│ State"));
  expect(lines[state + 1]!, "one property a line, no blank line between them, however tall the window").toMatch(
    /│ Priority/,
  );
});

test("a click (RSVA-479): a pull request or a link opens its address, an issue's key the issue, a property its picker", () => {
  const v = reading();
  const kid = {
    key: "PLNR-11",
    title: "Child 11",
    mark: { name: "Todo", glyph: "○", tone: "status-todo" as const },
    done: false,
    who: null,
    when: "Oct 30",
  };
  const details: IssueDetails = {
    project: { key: "PLNR", name: "Recursiva", tile: ["#ffffff", "#7a5c34"] },
    parent: { key: "PLNR-290", title: "Views" },
    assignees: [{ email: "a@acme.test", initials: "AV", tone: "slate" }],
    delegate: null,
    cycle: null,
    relations: [{ kind: "blocks", key: "PLNR-307", mark: { name: "Todo", glyph: "○", tone: "status-todo" } }],
    pulls: [
      {
        number: 412,
        title: "Dock the view panel",
        state: "draft",
        checks: "pass",
        failing: 0,
        url: "https://github.com/r3cursiva/recursiva/pull/412",
      },
    ],
    links: [{ site: "Figma", title: "View panel", url: "https://www.figma.com/file/view-panel" }],
    children: [kid],
    created: { day: "Oct 28", by: null },
    updated: "now",
  };
  const card = { ...v.card, description: "See [the spec](https://example.com/spec) and PLNR-5." };
  const g = new Grid(120, 40);
  paintIssue(g, { ...v, card, activity: { status: "ready", comments: 0, older: false, rows: [] }, details });
  const rows = [...Array(g.h).keys()].map((y) => row(g, y));
  // On the text's last cell: a panel's line starts after its rule.
  const click = (text: string) => {
    const y = rows.findIndex((r) => r.includes(text));
    expect(y >= 0, text).toBeTruthy();
    return g.keysAt(rows[y]!.indexOf(text) + text.length - 1, y);
  };
  const pr = ["open:https://github.com/r3cursiva/recursiva/pull/412"];
  expect(click("#412")).toStrictEqual(pr);
  expect(click("draft"), "its second line too").toStrictEqual(pr);
  expect(click("Figma")).toStrictEqual(["open:https://www.figma.com/file/view-panel"]);
  expect(click("the spec"), "a link in the text").toStrictEqual(["open:https://example.com/spec"]);
  expect(click("and PLNR-5"), "an issue's key in the text").toStrictEqual(["issue:PLNR-5"]);
  expect(click("Child 11"), "a sub-issue's row").toStrictEqual(["issue:PLNR-11"]);
  expect(click("○ PLNR-307"), "a relation").toStrictEqual(["issue:PLNR-307"]);
  expect(click("in PLNR-290"), "the parent over the title").toStrictEqual(["issue:PLNR-290"]);
  expect(click("Open issues"), "where it was opened from").toStrictEqual(["esc"]);
  for (const [label, key] of [
    ["│ State", "s"],
    ["│ Priority", "p"],
    ["│ Assignee", "a"],
    ["│ Delegate", "d"],
    ["│ Project", "m"],
  ] as const)
    expect(click(label), label).toStrictEqual([key]);
  expect(click("◐ In Progress"), "the state's chip").toStrictEqual(["s"]);
  expect(click("Created"), "a line with nothing to do takes no click").toStrictEqual([]);
});

test("the panel's pull request says one failing check in the singular, the same words as the web", () => {
  const pull = (failing: number): IssueDetails["pulls"][number] => ({
    number: 412,
    title: "Dock the view panel",
    state: "open",
    checks: "fail",
    failing,
    url: "https://github.com/r3cursiva/recursiva/pull/412",
  });
  const panel = (failing: number) => {
    const g = new Grid(120, 36);
    paintIssue(g, {
      ...reading(),
      details: {
        project: null,
        parent: null,
        assignees: [],
        delegate: null,
        cycle: null,
        relations: [],
        pulls: [pull(failing)],
        links: [],
        children: [],
        created: { day: "Oct 28", by: null },
        updated: "now",
      },
    });
    return [...Array(g.h).keys()].map((y) => row(g, y)).join("\n");
  };
  expect(panel(1)).toMatch(/✗ 1 failing/);
  expect(panel(3)).toMatch(/✗ 3 failing/);
  expect(checksName("fail", 1)).toStrictEqual({ full: "1 check failing", short: "1 failing" });
});

test("the issue screen at any size from 60×12 to 212×50: nothing crosses into the panel or past the window, the panel only from 120 columns, its end said when cut", () => {
  const v = reading();
  const details: IssueDetails = {
    project: { key: "PLNR", name: "Recursiva", tile: ["#ffffff", "#7a5c34"] },
    parent: { key: "PLNR-290", title: "Views: saved, shared and docked with a long title that does not fit" },
    assignees: [
      { email: "a@acme.test", initials: "AV", tone: "slate" },
      { email: "someone.with.a.long.address@example.com", initials: "SL", tone: "sand" },
    ],
    delegate: { email: "bot@example.com", agent: true },
    cycle: { name: "C7", dates: "Nov 3 – 16", done: 3, total: 14 },
    relations: Array.from({ length: 6 }, (_, n) => ({
      kind: "related",
      key: `PLNR-${300 + n}`,
      mark: { name: "Todo", glyph: "○", tone: "status-todo" as const },
    })),
    pulls: [
      {
        number: 412,
        title: "Dock the view panel beside the list on every wide screen we have",
        state: "open",
        checks: "fail",
        failing: 2,
        url: "https://github.com/r3cursiva/recursiva/pull/412",
      },
    ],
    links: [{ site: "Figma", title: "View panel", url: "https://www.figma.com/file/view-panel" }],
    children: [],
    created: { day: "Oct 28", by: "a@acme.test" },
    updated: "2m ago",
  };
  const long = {
    ...v,
    source: "label:feature state:open assignee:me a query long enough to reach the place",
    place: { at: 12, of: 340, prev: "PLNR-1000", next: "PLNR-1002" },
    details,
  };
  for (const w of [60, 80, 100, 119, 120, 121, 160, 212])
    for (const h of [12, 16, 24, 36, 50]) {
      const g = new Grid(w, h);
      const { page } = paintIssue(g, long);
      const at = `${w}×${h}`;
      expect(page >= 1, at).toBeTruthy();
      expect(row(g, h - 1), `${at}: the keys line`).toMatch(/keys$/);
      expect(row(g, 0), `${at}: the key stays in the head`).toMatch(/PLNR-7/);
      if (w >= 120) {
        const rule = w - (w >= 160 ? 46 : 36);
        for (let y = 2; y < h - 2; y++) {
          expect(g.at(rule, y).ch, `${at}: the panel's rule at ${y}`).toBe("│");
          expect(g.at(rule - 1, y).ch, `${at}: nothing touches the rule at ${y}`).toBe(" ");
        }
        const rows = [...Array(h).keys()].map((y) => row(g, y));
        if (h <= 24)
          expect(
            rows.some((r) => /… \d+ more lines?: i opens them all$/.test(r)),
            `${at}: a cut panel says so`,
          ).toBeTruthy();
      } else
        expect(![...Array(h).keys()].some((y) => row(g, y).includes("PROPERTIES")), `${at}: no panel`).toBeTruthy();
    }
});

test("the issue screen is one feed: the sub-issues with their bar and rows, headings for Tab, and Tab said only where there is somewhere to go", () => {
  const v = reading();
  const kid = (n: number, done: boolean): IssueDetails["children"][number] => ({
    key: `PLNR-${n}`,
    title: `Child ${n}`,
    mark: done ? { name: "Done", glyph: "●", tone: "status-done" } : { name: "Todo", glyph: "○", tone: "status-todo" },
    done,
    who: done ? { initials: "AV", tone: "slate" } : "agent",
    when: "Oct 30",
  });
  const details = {
    project: null,
    parent: null,
    assignees: [],
    delegate: null,
    cycle: null,
    relations: [],
    pulls: [],
    links: [],
    children: [kid(11, true), kid(12, false)],
    created: { day: "Oct 28", by: null },
    updated: "now",
  } satisfies IssueDetails;
  const short: IssueView = {
    ...v,
    card: { ...v.card, description: "Short." },
    activity: { status: "ready", comments: 0, older: false, rows: [] },
    details,
  };
  const g = new Grid(80, 30);
  const { heads } = paintIssue(g, short);
  const rows = [...Array(30).keys()].map((y) => row(g, y));
  expect(!rows.some((r) => /1 Description/.test(r)), "no tabs").toBeTruthy();
  expect(rows[8]!, "the text right under the title area").toMatch(/^ {2}Short\.$/);
  expect(rows.find((r) => r.includes("SUB-ISSUES"))!).toMatch(/SUB-ISSUES {2}1 of 2 ─+ █{5}█{5} *$/);
  expect(rows.find((r) => r.includes("PLNR-11"))!).toMatch(/^ {3}● PLNR-11 +Child 11 +AV {3}Oct 30/);
  expect(rows.find((r) => r.includes("PLNR-12"))!).toMatch(/^ {3}○ PLNR-12 +Child 12 +◈ {4}Oct 30/);
  expect(heads.length, "the sub-issues' and the activity's headings").toBe(2);
  expect(!rows[29]!.includes("Tab"), "it all fits: no Tab in the keys line").toBeTruthy();
  const long = paintIssue(new Grid(80, 24), {
    ...short,
    card: { ...short.card, description: Array.from({ length: 40 }, (_, n) => `Line ${n}.`).join("\n\n") },
  });
  expect(long.heads[0]! > 40).toBeTruthy();
});

test("the issue screen scrolls to its end: the conversation, days marked, the name in the person's colour, the time at the right and faint, a reply indented", () => {
  const g = new Grid(80, 24);
  const { top } = paintIssue(g, reading(Number.MAX_SAFE_INTEGER));
  expect(top > 0).toBeTruthy();
  const rows = [...Array(g.h).keys()].map((y) => row(g, y));
  const at = (t: string) => rows.findIndex((r) => r.includes(t));
  expect(rows[at("Today")]!, "a day's mark").toMatch(/^ {2}── Today ─+ +[│┃]$/);
  expect(rows[at("Today") + 1]!.trim(), "a blank line under it").toBe("│");
  expect(rows[at("  ann ")]!, "the avatar, the name, the time at the right").toMatch(/^ {2}AN {2}ann +12:01 [│┃]$/);
  expect(rows[at("ann says hello")]!, "the text under the name").toMatch(/^ {6}ann says hello/);
  expect(rows[at("bot agent")]!, "a reply indented under its comment's text").toMatch(
    /^ {9}◈ {2}bot agent +14:44 [│┃]$/,
  );
  expect(rows[at("bot says hello")]!).toMatch(/^ {12}bot says hello/);
  expect(rows[at("+1 1")]!, "its reactions under it").toMatch(/^ {13}\+1 1/);
  const y = at("  ann ");
  expect([
    g.at(2, y).bg,
    g.at(2, y).at,
    g.at(6, y).at,
    g.at(6, y).fg,
    g.at(6, y + 1).fg,
    g.at(rows[y]!.indexOf("12:01"), y).fg,
  ]).toStrictEqual(["avatar-sage", "B", "B", "lb-moss", "ink-2", "faint"]);
  const a = at("bot agent");
  expect([g.at(9, a).fg, g.at(9, a).bg, g.at(12, a).fg]).toStrictEqual(["status-done", "tint-done", "status-done"]);
  expect(g.at(78, 21).ch, "the scrollbar's thumb at the bottom").toBe("┃");
});

test("a person's comments within ten minutes read under one head, each with its time at the right; an event or a reply between starts a new head", () => {
  const v = reading();
  const cm = (at: string, time: string, body: string): CommentView => ({
    author: "u-ann",
    name: "ann",
    initials: "AN",
    tone: "sage",
    agent: false,
    at,
    time,
    edited: false,
    via: null,
    deleted: false,
    body,
    reactions: [],
  });
  const rows: ActivityRow[] = [
    { kind: "day", label: "Today" },
    { kind: "thread", thread: { ...cm("2026-11-06T07:00:00Z", "14:00", "first"), replies: [] } },
    { kind: "thread", thread: { ...cm("2026-11-06T07:05:00Z", "14:05", "second"), replies: [] } },
    {
      kind: "event",
      mark: ["·", { fg: "faint" }],
      who: "ann",
      text: [["added label", { fg: "ink-3" }]],
      when: "14:06",
    },
    { kind: "thread", thread: { ...cm("2026-11-06T07:07:00Z", "14:07", "third"), replies: [] } },
    { kind: "thread", thread: { ...cm("2026-11-06T07:30:00Z", "14:30", "later"), replies: [] } },
  ];
  const g = new Grid(80, 30);
  paintIssue(g, {
    ...v,
    card: { ...v.card, description: "Short." },
    activity: { status: "ready", comments: 4, older: false, rows },
  });
  const lines = [...Array(30).keys()].map((y) => row(g, y));
  const heads = lines.filter((r) => /^ {2}AN {2}ann/.test(r)).length;
  expect(heads, "first and second under one head; the third after an event; the last after half an hour").toBe(3);
  const third = lines.findIndex((r) => r.includes("third"));
  expect(lines[third + 1]!, "the next head right under a comment's text, no blank line").toMatch(
    /^ {2}AN {2}ann +14:30$/,
  );
  expect(
    lines[lines.findIndex((r) => r.includes("added label")) + 1]!,
    "a blank line between history and a comment",
  ).toBe("");
  expect(
    lines.find((r) => r.includes("second"))!,
    "a grouped comment's time on its first line",
  ).toMatch(/^ {6}second +14:05$/);
  expect(
    lines.find((r) => r.includes("added label"))!,
    "an event: its mark, who, what, the time at the right",
  ).toMatch(/^ {3}· ann added label +14:06$/);
});

test("the issue screen reads Markdown as the artboards: ink-2 text, links underlined in ink, keys in ink-3, bold mentions, emphasis, quotes, done items quieter", () => {
  const v = reading();
  const g = new Grid(100, 24);
  paintIssue(g, {
    ...v,
    card: {
      ...v.card,
      description:
        "## Why\nSee [@ann](mention:u1), PLNR-9 and <https://e.com/x>, **bold** _it_.\n\n> said once\n\n- [x] shipped",
    },
  });
  const rows = [...Array(g.h).keys()].map((y) => row(g, y));
  const y = rows.findIndex((r) => r.includes("See @ann"));
  expect(rows[y]!).toMatch(/See @ann, PLNR-9 and https:\/\/e\.com\/x, bold it\./);
  const cell = (t: string, yy = y) => g.at(rows[yy]!.indexOf(t), yy);
  expect([
    cell("See").fg,
    cell("@ann").fg,
    cell("@ann").at,
    cell("PLNR-9").fg,
    cell("https").fg,
    cell("https").at,
    cell("bold").at,
    cell("it.").at,
  ]).toStrictEqual(["ink-2", "ink", "B", "ink-3", "ink", "U", "B", "I"]);
  const h = rows.findIndex((r) => r.includes("## Why"));
  expect([cell("##", h).fg, cell("Why", h).fg, cell("Why", h).at]).toStrictEqual(["faint", "ink", "B"]);
  expect(
    rows.some((r) => /^ {2}│ said once/.test(r)),
    "a quote under its bar",
  ).toBeTruthy();
  const d = rows.findIndex((r) => r.includes("shipped"));
  expect(cell("shipped", d).fg, "a done item reads quieter").toBe("ink-3");
});

test("code on the issue screen: numbered lines on the code ground; a diff's added and removed lines on their own grounds", () => {
  const code = layoutDescription(
    "```ts\nconst a = 1;\nconst b = 2;\n```\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n same\n```",
    40,
    READING_LOOK,
  );
  const text = (l: (typeof code)[number]) => l.segs.map(([t]) => t).join("");
  expect(code.map(text)).toStrictEqual([
    "  1  const a = 1;",
    "  2  const b = 2;",
    "",
    "   @@ -1 +1 @@",
    " − old",
    " + new",
    "    same",
  ]);
  expect(code.map((l) => l.ground ?? null)).toStrictEqual(["code", "code", null, "code", "del-bg", "add-bg", "code"]);
  expect([code[0]!.segs[0]![1].fg, code[4]!.segs[0]![1].fg, code[5]!.segs[0]![1].fg]).toStrictEqual([
    "faint",
    "error",
    "success",
  ]);
  // The card keeps its code as the TuiHome artboard has it.
  expect(layoutDescription("```\nx\n```", 40).map(text)).toStrictEqual([" x"]);
});

test("under 120 columns `i` opens the properties above the text; on a dispatch's steps the keys line has no ?", () => {
  const g = new Grid(80, 24);
  const v = reading();
  paintIssue(g, { ...v, properties: true }, "");
  expect(row(g, 6)).toMatch(/^ {2}i hide properties/);
  expect(row(g, 8)).toMatch(new RegExp(`^ {2}assignees +${U.alex.email}`));
  expect(!row(g, 23).includes("?")).toBeTruthy();
});

/** PLNR-7's activity: created on Oct 28, moved, a comment; today a label, a run of state changes, a comment, a move by someone gone. */
function activityStore(hasOlder = false) {
  const i = issue(7, { createdById: U.zoe.id, createdAt: "2026-10-28T09:00:00.000Z" });
  let id = 0;
  const h = (at: string, by: string | null, d: Record<string, unknown>, p: Record<string, unknown>) => ({
    id: ++id,
    a: "U" as const,
    by,
    at,
    d,
    p,
  });
  const c = (cid: string, at: string, body: string, more = {}) => ({
    id: cid,
    authorId: U.zoe.id,
    body,
    createdAt: at,
    editedAt: null,
    deletedAt: null,
    ...more,
  });
  const history = [
    h("2026-10-28T09:05:00.000Z", U.alex.id, { stateId: S.todo.id }, { stateId: S.backlog.id }),
    h("2026-11-06T08:00:00.000Z", U.alex.id, { labelIds: [L.bug.id] }, { labelIds: [] }),
    h("2026-11-06T08:30:00.000Z", U.alex.id, { stateId: S.progress.id }, { stateId: S.todo.id }),
    h("2026-11-06T08:31:00.000Z", U.alex.id, { stateId: S.review.id }, { stateId: S.progress.id }),
    h("2026-11-06T08:33:00.000Z", U.alex.id, { stateId: S.done.id }, { stateId: S.review.id }),
    h("2026-11-06T09:30:00.000Z", "gone", { stateId: "removed" }, { stateId: S.done.id }),
  ];
  const threads = [
    {
      comment: c("a", "2026-10-28T10:00:00.000Z", "gone", { deletedAt: "2026-11-06" }),
      replies: [c("b", "2026-11-06T07:44:00.000Z", `hi${E}[2J`, { editedAt: "2026-11-06T07:50:00.000Z" })],
    },
    { comment: c("d", "2026-11-06T09:00:00.000Z", "done, thanks"), replies: [] },
  ];
  const feed = {
    status: "ready",
    history,
    threads,
    hasOlder,
    reactions: (cid: string) => (cid === "b" ? [{ emoji: "👍", userIds: ["x", "y"], mine: false }] : []),
  };
  const s = {
    ...source([i]),
    labels: new Map([[L.bug.id, L.bug]]),
    statesOf: () => Object.values(S),
    githubOf: () => [],
    feed: () => feed,
  } as unknown as Parameters<typeof activityOf>[0];
  return { s, i };
}

const NOW = Date.parse("2026-11-06T12:00:00Z");
const words = (r: ActivityRow) =>
  r.kind === "day"
    ? `[${r.label}]`
    : r.kind === "thread"
      ? `thread ${r.thread.body || "(deleted)"}`
      : `${r.mark[0]} ${r.who ?? ""} ${r.text.map(([t]) => t).join("")} · ${r.when}`;

test("an issue's activity is the web's: history and threads in time order, the web's words with people by name, day marks, a run of state changes folded", () => {
  const { s, i } = activityStore();
  const a = activityOf(s, i, NOW);
  expect([a.status, a.comments, a.older], "a deleted comment kept for its reply is not counted").toStrictEqual([
    "ready",
    2,
    false,
  ]);
  expect(a.rows.map(words)).toStrictEqual([
    `[${dayLabel("2026-10-28T09:00:00.000Z", NOW)}]`,
    `· ${U.zoe.name} created the issue · ${clockTime("2026-10-28T09:00:00.000Z")}`,
    `○ ${U.alex.name} moved from ◌ Backlog to ○ Todo · ${clockTime("2026-10-28T09:05:00.000Z")}`,
    "thread (deleted)",
    "[Today]",
    `· ${U.alex.name} added label ▪ bug · ${clockTime("2026-11-06T08:00:00.000Z")}`,
    `● ${U.alex.name} changed the state 3 times in 3 min: ○ Todo → ● Done · ${clockTime("2026-11-06T08:33:00.000Z")}`,
    "thread done, thanks",
    `· someone moved from ● Done to a removed state · ${clockTime("2026-11-06T09:30:00.000Z")}`,
  ]);
  const ev = (n: number) => a.rows[n] as Extract<ActivityRow, { kind: "event" }>;
  expect(ev(2).mark, "a state change's mark: the new state's glyph in its tone").toStrictEqual([
    "○",
    { fg: "status-todo" },
  ]);
  const pen = (n: number, t: string) => ev(n).text.find(([x]) => x === t)?.[1].fg;
  expect<unknown>([
    pen(2, "moved from "),
    pen(2, "◌ "),
    pen(2, "Backlog"),
    pen(5, "▪"),
    pen(5, " bug"),
    pen(6, "3 times"),
  ]).toStrictEqual(["ink-3", "status-backlog", "ink-2", L.bug.color, "ink-2", "ink-2"]);
  const thread = a.rows[3] as Extract<ActivityRow, { kind: "thread" }>;
  const view = {
    author: U.zoe.id,
    name: U.zoe.name,
    initials: initials(U.zoe.name),
    tone: avatarTone(U.zoe.name),
    agent: false,
  };
  expect(
    thread.thread,
    "a comment: cleaned, by name with the web's avatar, its time, a deleted one kept for its replies",
  ).toStrictEqual({
    ...view,
    at: "2026-10-28T10:00:00.000Z",
    time: clockTime("2026-10-28T10:00:00.000Z"),
    edited: false,
    via: null,
    deleted: true,
    body: "",
    reactions: [],
    replies: [
      {
        ...view,
        at: "2026-11-06T07:44:00.000Z",
        time: clockTime("2026-11-06T07:44:00.000Z"),
        edited: true,
        via: null,
        deleted: false,
        body: "hi[2J",
        reactions: [{ emoji: "👍", count: 2 }],
      },
    ],
  });
});

test("the Activity (RSVA-643): the workspace's history by day, newest first, an issue's day one row, what an open issue waits on", () => {
  const a = issue(1, { title: "Fix the greeting", stateId: S.done.id, createdAt: "2026-10-01T10:00:00.000Z" });
  const b = issue(2, {
    title: "Review the fix",
    stateId: S.todo.id,
    createdAt: "2026-11-06T09:00:00.000Z",
    blockedByIds: [],
  });
  const c = issue(3, { title: "Ship it", stateId: S.progress.id, createdAt: "2026-10-01T10:00:00.000Z" });
  let id = 0;
  const e = (i: string, at: string, by: string, d: Record<string, unknown>, p: Record<string, unknown>) => ({
    id: ++id,
    i,
    a: "U" as const,
    by,
    at,
    d,
    p,
  });
  const feed = {
    status: "ready" as const,
    entries: [
      e(c.id, "2026-11-05T15:00:00.000Z", U.alex.id, { priority: 2 }, { priority: 0 }),
      e(a.id, "2026-11-06T08:00:00.000Z", U.bot.id, { stateId: S.progress.id }, { stateId: S.todo.id }),
      e(a.id, "2026-11-06T09:30:00.000Z", U.bot.id, { stateId: S.done.id }, { stateId: S.progress.id }),
    ],
    comments: [
      { id: "m1", i: b.id, by: U.zoe.id, at: "2026-11-06T10:00:00.000Z", x: "**Looks** [good](https://x)", r: null },
      { id: "m2", i: c.id, by: U.zoe.id, at: "2026-11-06T07:00:00.000Z", x: "on it", r: null },
    ],
    settings: [],
    // The loaded history starts on Nov 1: issues created before it are not created in it.
    older: "2026-11-01T00:00:00.000Z",
    hasOlder: true,
    loadingOlder: false,
    loadOlder() {},
  };
  const asked: (string | null)[] = [];
  const s = {
    ...source([a, b, c]),
    statesOf: () => Object.values(S),
    githubOf: () => [],
    projectHistory: (p: string | null) => (asked.push(p), feed),
    // Ship it waits on Review the fix, which is open; Fix the greeting, done, waits on nothing.
    relationsOf: (i: string) => ({
      blockedBy: i === c.id ? [b, a] : [],
      blocks: [],
      related: [],
      duplicateOf: null,
      duplicates: [],
    }),
  } as unknown as Parameters<typeof activityView>[0];
  const v = activityView(s, "Atlas", NOW);
  expect(asked, "the whole workspace's history").toStrictEqual([null]);
  expect(v.days.map((d) => [d.label, d.totals])).toStrictEqual([
    ["Today", "1 closed · 1 created"],
    [dayLabel("2026-11-05T15:00:00.000Z", NOW), ""],
  ]);
  expect(new Set(v.days.flatMap((d) => d.items.map((x) => x.id))).size, "each row its own key, for the cursor").toBe(4);
  const text = (x: { what: [string, unknown][] }) => x.what.map(([t]) => t).join("");
  const row = (x: (typeof v.days)[number]["items"][number]) => [
    x.key,
    x.title,
    x.mark[0],
    text(x),
    x.who,
    x.when,
    x.waiting?.map(([t]) => t).join("") ?? null,
  ];
  expect(v.days.map((d) => d.items.map(row))).toStrictEqual([
    [
      // A day of a creation and a comment says its last step, the comment as one plain line; its mark is the state it is in.
      [
        "PLNR-2",
        "Review the fix",
        "○",
        "commented Looks good · 2 steps",
        `${U.alex.name}, ${U.zoe.name}`,
        clockTime("2026-11-06T10:00:00.000Z"),
        null,
      ],
      // An issue's day is the states it went through; it is done, so it waits on nothing.
      [
        "PLNR-1",
        "Fix the greeting",
        "●",
        "○ → ◐ → ● · 2 steps",
        U.bot.name,
        clockTime("2026-11-06T09:30:00.000Z"),
        null,
      ],
      // Only the open blocker, with its state; said on the issue's newest row, not again on the day before.
      [
        "PLNR-3",
        "Ship it",
        "“",
        "commented on it",
        U.zoe.name,
        clockTime("2026-11-06T07:00:00.000Z"),
        "◌ waiting · needs PLNR-2 ○ Todo",
      ],
    ],
    [["PLNR-3", "Ship it", "·", "set the priority to High", U.alex.name, clockTime("2026-11-05T15:00:00.000Z"), null]],
  ]);
  const g = paintActivity(
    {
      ...v,
      selected: 1,
      top: 0,
      statusLine: { connection: "online", message: [], session: "s", time: "12:00", brief: "" },
      keys: [["↵", "open"]],
    },
    { columns: 120, rows: 20 },
  ).grid;
  const rows = Array.from({ length: g.h }, (_, y) => Array.from({ length: g.w }, (_, x) => g.at(x, y).ch).join(""));
  expect(rows[0]!).toMatch(/Activity {2}Atlas · every project/);
  expect(rows[2]!).toMatch(/^ {2}Today {2}1 closed · 1 created {2}─+/);
  expect(rows[4]!, "the cursor's row, its states and who").toMatch(
    /^▌.*PLNR-1 +Fix the greeting +○ → ◐ → ● · 2 steps +bot/,
  );
  expect(
    rows.some((r) => /waiting · needs PLNR-2 ○ Todo/.test(r)),
    "the wait under its row",
  ).toBeTruthy();
  expect(
    rows.some((r) => /earlier days load at the end/.test(r)),
    "more before what is loaded",
  ).toBeTruthy();
  // On a wide screen the columns fit the rows: a long title is whole, who stands next to what happened, not at the far edge.
  const long = {
    ...v,
    days: v.days.map((d, n) =>
      n
        ? d
        : {
            ...d,
            items: d.items.map((x, i) =>
              i ? x : { ...x, title: "A title long enough to be cut at forty-eight cells before" },
            ),
          },
    ),
  };
  const wide = paintActivity(
    {
      ...long,
      selected: 0,
      top: 0,
      statusLine: { connection: "online", message: [], session: "s", time: "12:00", brief: "" },
      keys: [],
    },
    { columns: 212, rows: 20 },
  ).grid;
  const wideRows = Array.from({ length: wide.h }, (_, y) =>
    Array.from({ length: wide.w }, (_, x) => wide.at(x, y).ch)
      .join("")
      .trimEnd(),
  );
  expect(
    wideRows.some((r) => r.includes("A title long enough to be cut at forty-eight cells before  commented")),
    "the title whole",
  ).toBeTruthy();
  for (const r of wideRows.filter((r) => /PLNR-\d/.test(r)))
    expect(r.length < 150, `who next to what happened: ${r}`).toBeTruthy();
});

test("the issue's creation shows only once the first page is in, as on the web", () => {
  const { s, i } = activityStore(true);
  const a = activityOf(s, i, NOW);
  expect(a.older).toBe(true);
  expect(!a.rows.some((r) => r.kind === "event" && r.text.some(([t]) => t === "created the issue"))).toBeTruthy();
  expect(words(a.rows[1]!)).toMatch(/moved from ◌ Backlog to ○ Todo/);
});

test("the issue screen draws the activity: its heading for Tab, day marks, a quiet line for each change between the comments, the time cut last", () => {
  const { s, i } = activityStore();
  const v: IssueView = {
    ...reading(),
    card: { ...reading().card, description: "Short." },
    activity: activityOf(s, i, NOW),
  };
  const g = new Grid(80, 40);
  const { heads } = paintIssue(g, v);
  const rows = [...Array(g.h).keys()].map((y) => row(g, y));
  const at = (t: string) => rows.findIndex((r) => r.includes(t));
  expect(heads.length, "the activity's heading is Tab's").toBe(1);
  expect(rows[at("ACTIVITY")]!).toMatch(/^ {2}ACTIVITY {2}2 comments ─+$/);
  expect(rows[at("Today ")]!).toMatch(/^ {2}── Today ─+$/);
  expect(rows[at("added label")]!).toMatch(
    new RegExp(`^ {3}· ${U.alex.name} added label ▪ bug +${clockTime("2026-11-06T08:00:00.000Z")}$`),
  );
  const fold = at("changed the state");
  expect(rows[fold]!).toMatch(
    new RegExp(
      `^ {3}● ${U.alex.name} changed the state 3 times in 3 min: ○ Todo → ● Done +${clockTime("2026-11-06T08:33:00.000Z")}$`,
    ),
  );
  expect(
    at("hi[2J") < at("added label") && fold < at("done, thanks"),
    "the changes between the two comments",
  ).toBeTruthy();
  expect(
    [g.at(3, fold).ch, g.at(3, fold).fg, g.at(5, fold).fg],
    "the mark in the state's tone, the actor in ink-2",
  ).toStrictEqual(["●", "status-done", "ink-2"]);
  expect(rows[at("done, thanks") - 2], "a blank between a line of history and a thread").toBe("");
  const narrow = new Grid(60, 40);
  paintIssue(narrow, v);
  const cut = [...Array(narrow.h).keys()].map((y) => row(narrow, y)).find((r) => r.includes("changed the state"))!;
  expect(
    cut.length <= 58 && cut.endsWith(clockTime("2026-11-06T08:33:00.000Z")) && cut.includes("…"),
    "a long line is cut before its time, which stays whole at the right",
  ).toBeTruthy();
});

test("a description wraps its items under their text, on the card too (PLNR-397)", () => {
  const md = "- one two three four five six";
  const text = (l: { segs: [string, unknown][] }) => l.segs.map(([t]) => t).join("");
  const full = layoutDescription(md, 14);
  expect(full.map(text)).toStrictEqual(["• one two", "  three four", "  five six"]);
  expect(
    full.every((l) => l.segs.every(([, pen]) => pen.fg)),
    "every piece has a colour: the screen cannot write one without",
  ).toBeTruthy();
  expect(
    layoutDescription("aaaa bbbb cccc", 9).map(text),
    "a line as wide as the room, without its space, is not cut",
  ).toStrictEqual(["aaaa bbbb", "cccc"]);
});

test("what the TUI remembers: the workspace last open, each workspace's own query, the theme; an unreadable file is a first start", () => {
  const dir = mkdtempSync(join(tmpdir(), "rsva-tui-state-"));
  const file = join(dir, "tui.json");
  expect(remembered(file)).toStrictEqual({ queries: {} });
  remember(file, (r) => ((r.workspace = "arsen"), (r.queries.arsen = "project:PLNR")));
  remember(file, (r) => ((r.workspace = "acme"), (r.queries.acme = "assignee:me")));
  expect(remembered(file)).toStrictEqual({
    workspace: "acme",
    queries: { arsen: "project:PLNR", acme: "assignee:me" },
  });
  // The theme picked in the palette (PLNR-380) is kept beside them.
  remember(file, (r) => (r.theme = "ledger"));
  expect(remembered(file).theme).toBe("ledger");
  writeFileSync(file, "{not json");
  expect(remembered(file)).toStrictEqual({ queries: {} });
  expect(remembered(null)).toStrictEqual({ queries: {} });
  rmSync(dir, { recursive: true });
});

/** The head of a PNG `w` × `h`: all images.ts reads of one it sends as it is. */
const pngHead = (w: number, h: number) => {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

test("images: a line of its own is an image with its caption; in running text, and where none is drawn, the caption, never '!' and a link", () => {
  const lines = layoutDescription(
    "before\n\n![shot.png](/files/acme/abc)\n\nsee ![x](/files/acme/d) and [a link](https://e.com)\n\n![](https://elsewhere/x.png)",
    60,
  );
  expect(lines[2]).toStrictEqual({ segs: [["▣ shot.png", { fg: "ink-3" }]], image: { src: "/files/acme/abc" } });
  const text = (n: number) => lines[n]!.segs.map(([t]) => t).join("");
  expect(text(4)).toBe("see ▣ x and a link");
  // Not a file of the workspace: as the editor has it, not an image.
  expect(!lines.some((l) => l.image?.src.startsWith("https"))).toBeTruthy();
  expect(imagesOn({ TERM_PROGRAM: "rex" })).toBe(true);
  expect(imagesOn({ TERM_PROGRAM: "rex", TMUX: "/tmp/x" })).toBe(false);
  expect(imagesOn({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);
  expect(imagesOn({ TERM_PROGRAM: "Apple_Terminal", RSVA_TUI_IMAGES: "1" })).toBe(true);
});

test("images: as wide as they are up to the room, at most 24 rows, a tall one narrowed to keep its shape", () => {
  expect(fitCells(110, 110, 74)).toStrictEqual({ cols: 14, rows: 7 });
  expect(fitCells(1542, 400, 74)).toStrictEqual({ cols: 74, rows: 10 });
  expect(fitCells(1542, 1328, 74)).toStrictEqual({ cols: 56, rows: 24 });
  expect(pngSize(pngHead(300, 200))).toStrictEqual({ w: 300, h: 200 });
  expect(pngSize(new Uint8Array(30))).toBe(null);
});

test("images: sent once in chunks, placed where they are, cropped when the scroll cuts them, placed again over rows written again, gone under a panel", async () => {
  let ready = () => {};
  const loaded = new Promise<void>((r) => (ready = r));
  const big = new Uint8Array(6000);
  big.set(pngHead(160, 64));
  const p = new Pictures(
    async () => big,
    () => ready(),
  );
  expect(p.size("/files/acme/a", 74), "loading: the caption").toBe(null);
  await loaded;
  expect(p.size("/files/acme/a", 74)).toStrictEqual({ cols: 20, rows: 4 });
  const at = { src: "/files/acme/a", x: 5, y: 10, cols: 20, rows: 4, skip: 0, shown: 4 };
  const first = p.frame([at]);
  // 6000 bytes are 8000 in base64: two chunks, the first with the image's keys and m=1.
  expect(first).toMatch(/^\x1b_Ga=t,f=100,t=d,i=1,q=2,m=1;[^\x1b]{4096}\x1b\\\x1b_Gm=0;[^\x1b]+\x1b\\/);
  expect(first.endsWith("\x1b[11;6H\x1b_Ga=p,i=1,p=1,c=20,r=4,C=1,q=2\x1b\\")).toBeTruthy();
  expect(p.frame([at]), "nothing moved").toBe("");
  expect(p.frame([at], new Set([12])), "a row under it was written again").toBe(
    "\x1b[11;6H\x1b_Ga=p,i=1,p=1,c=20,r=4,C=1,q=2\x1b\\",
  );
  // Scrolled one row: its first row is above the view.
  expect(p.frame([{ ...at, y: 9, skip: 1, shown: 3 }])).toBe(
    "\x1b[10;6H\x1b_Ga=p,i=1,p=1,c=20,r=3,x=0,y=16,w=160,h=48,C=1,q=2\x1b\\",
  );
  expect(p.frame([])).toBe("\x1b_Ga=d,d=i,i=1,p=1,q=2\x1b\\");
  expect(p.free()).toBe("\x1b_Ga=d,d=I,i=1,q=2\x1b\\");
});

test("images: a WebP larger than 1200 px is sent as a PNG of 1200 px a side with no program to run, so on Linux too; bytes that are no image, the caption (RSVA-654)", async () => {
  const webp = await new Bun.Image(Bun.file(new URL("../../../assets/screenshot.png", import.meta.url)))
    .resize(2000, 1000)
    .webp()
    .bytes();
  const path = process.env.PATH;
  // A `sips` that fails comes first, as none is there on Linux: the conversion must not need it.
  const bin = mkdtempSync(join(tmpdir(), "rsva-no-sips-"));
  writeFileSync(join(bin, "sips"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  try {
    let ready = () => {};
    let loaded = new Promise<void>((r) => (ready = r));
    const p = new Pictures(
      async (src) => (src.endsWith("a") ? webp : new Uint8Array(500).fill(7)),
      () => ready(),
    );
    p.size("/files/acme/a", 300);
    await loaded;
    // The layout has the original's size: 2000 × 1000 at most 24 rows high.
    expect(p.size("/files/acme/a", 300)).toStrictEqual({ cols: 96, rows: 24 });
    const sent = Buffer.from(
      [
        ...p
          .frame([{ src: "/files/acme/a", x: 0, y: 0, cols: 96, rows: 24, skip: 0, shown: 24 }])
          .matchAll(/\x1b_G[^;]*;([^\x1b]*)/g),
      ]
        .map((m) => m[1])
        .join(""),
      "base64",
    );
    expect(pngSize(sent)).toStrictEqual({ w: 1200, h: 600 });
    expect(await new Bun.Image(sent).metadata().then((m) => [m.format, m.width, m.height])).toStrictEqual([
      "png",
      1200,
      600,
    ]);
    loaded = new Promise<void>((r) => (ready = r));
    p.size("/files/acme/b", 300);
    await loaded;
    expect(p.size("/files/acme/b", 300), "failed: the caption").toBe(null);
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true });
  }
});

/** A grey PNG `w` × `h` that decodes, its rows zeros: `rows` of them, so a big one is a few KB. */
function greyPng(w: number, h: number, rows = h): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    new DataView(out.buffer).setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  // Width, height, 8 bits of grey.
  const ihdr = new Uint8Array(13);
  ihdr.set(pngHead(w, h).subarray(16, 24));
  ihdr[8] = 8;
  return new Uint8Array(
    Bun.concatArrayBuffers([
      pngHead(0, 0).subarray(0, 8),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(new Uint8Array((w + 1) * rows))),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

test("images: one that says it has more than 50 MP is refused at its header, the caption, not decoded into hundreds of MB (RSVA-654)", async () => {
  let ready = () => {};
  let loaded = new Promise<void>((r) => (ready = r));
  const files: Record<string, Uint8Array> = {
    "/files/acme/small": greyPng(1600, 900),
    "/files/acme/big": greyPng(8000, 8000),
    "/files/acme/huge": greyPng(20000, 20000, 1),
  };
  const p = new Pictures(
    async (src) => files[src]!,
    () => ready(),
  );
  for (const src of Object.keys(files)) {
    p.size(src, 300);
    await loaded;
    loaded = new Promise<void>((r) => (ready = r));
  }
  expect(p.size("/files/acme/small", 300), "one under the limit is drawn").toStrictEqual({ cols: 85, rows: 24 });
  // 64 MP in 62 KB: decoded, it is 256 MB.
  expect(p.size("/files/acme/big", 300)).toBe(null);
  expect(p.size("/files/acme/huge", 300)).toBe(null);
});

test("the issue screen keeps an image's rows and says where it is; scrolled, the rows above are cut from it", () => {
  const v = reading();
  const withImage: IssueView = {
    ...v,
    card: { ...v.card, description: `Intro.\n\n![shot](/files/acme/a)\n\nAfter.${"\n\nmore".repeat(30)}` },
    picture: () => ({ cols: 20, rows: 6 }),
  };
  const g = new Grid(80, 24);
  const { pictures } = paintIssue(g, withImage);
  expect(pictures.length).toBe(1);
  const [p] = pictures;
  expect({ ...p, y: 0 }).toStrictEqual({ src: "/files/acme/a", x: 2, y: 0, cols: 20, rows: 6, skip: 0, shown: 6 });
  expect(row(g, p!.y - 2).includes("Intro.")).toBe(true);
  expect(row(g, p!.y + 6).includes("After."), "a blank line between blocks").toBe(false);
  expect(row(g, p!.y + 7).includes("After.")).toBeTruthy();
  for (let y = p!.y; y < p!.y + 6; y++) expect(row(g, y), "the image's rows are blank under it").toMatch(/^ +[│┃]$/);
  const scrolled = paintIssue(new Grid(80, 24), { ...withImage, top: p!.y - 8 + 2 });
  expect(scrolled.pictures.map((x) => [x.skip, x.shown, x.y])).toStrictEqual([[2, 4, 8]]);
  // Not drawn here: its caption.
  const plain = new Grid(80, 24);
  paintIssue(plain, { ...withImage, picture: () => null });
  expect([...Array(plain.h).keys()].some((y) => row(plain, y).includes("▣ shot"))).toBeTruthy();
});

test("escapes are the characters themselves and start no markup; nothing a text holds becomes a control character", () => {
  const text = (md: string) => layoutDescription(md, 80, READING_LOOK).flatMap((l) => l.segs);
  const segs = text("\\*not italic\\* and **a\\*b** and `\\*`");
  expect(segs.map(([t]) => t).join("")).toBe("*not italic* and a*b and \\*");
  expect(segs.every(([, p]) => p.at !== "I")).toBeTruthy();
  expect(segs.find(([t]) => t === "a*b")?.[1].at).toStrictEqual("B");
  // A character of the private use area stays itself: never mapped onto ESC or any other control.
  for (const md of ["x[2J", "**[2J**", "\\", "[](https://e.com)"])
    expect(
      !/[\x00-\x1f\x7f]/.test(
        text(md)
          .map(([t]) => t)
          .join(""),
      ),
      JSON.stringify(md),
    ).toBeTruthy();
});

test("Home and End in every form terminals send them, PgUp and PgDn as before: fn with the arrows on a Mac", () => {
  for (const seq of [`${E}[H`, `${E}OH`, `${E}[1~`, `${E}[7~`]) expect(keyOf(seq), JSON.stringify(seq)).toBe("home");
  for (const seq of [`${E}[F`, `${E}OF`, `${E}[4~`, `${E}[8~`]) expect(keyOf(seq), JSON.stringify(seq)).toBe("end");
  expect([keyOf(`${E}[5~`), keyOf(`${E}[6~`)]).toStrictEqual(["pageup", "pagedown"]);
  expect(keyReader()(`${E}[6~${E}[F${E}[H`)).toStrictEqual(["pagedown", "end", "home"]);
});

test("the web's twenty-eight themes (PLNR-381, RSVA-632): every token a colour, the web's own where it has one, chips, diffs and notices readable", () => {
  expect(THEMES.length).toBe(28);
  expect(themeColours("graphite")).toBe(themeColours("no such theme"));
  // Mocha's ground and signal as themes.css has them.
  expect(themeColours("mocha").ground).toBe("#1e1e2e");
  expect<unknown>(themeColours("mocha").accent).toBe(
    readFileSync(new URL("../../../packages/display/src/themes.css", import.meta.url), "utf8").match(
      /\[data-theme="mocha"\] \{[\s\S]*?--ql-signal: (#[0-9a-f]{6});/,
    )?.[1],
  );
  const fails: string[] = [];
  for (const { id } of THEMES) {
    const t = themeColours(id);
    for (const [token, value] of Object.entries(t))
      if (!/^#[0-9a-f]{6}$/.test(value)) fails.push(`${id}: ${token} is ${value}`);
    const pairs: [string, string, number][] = [
      ...(["approved", "backlog", "canceled", "done", "progress", "review", "todo"] as const).flatMap(
        (st): [string, string, number][] => [
          [`status-${st}`, `tint-${st}`, READS.glyph],
          ["ink-2", `tint-${st}`, READS.text],
        ],
      ),
      ["ink-2", "add-bg", READS.text],
      ["ink-2", "del-bg", READS.text],
      ["success", "success-bg", READS.text],
      ["warning", "warning-bg", READS.text],
    ];
    for (const [f, b, least] of pairs) {
      const c = contrast(t[f as keyof typeof t], t[b as keyof typeof t]);
      if (c < least) fails.push(`${id}: ${f} on ${b} ${c.toFixed(2)} < ${least}`);
    }
  }
  expect(fails).toStrictEqual([]);
});

test("the question before the trash (RSVA-456): the question in the border, the issue under it, y and Esc in the bottom border and clickable", () => {
  const g = new Grid(80, 20);
  paintConfirm(
    g,
    "Delete RSVA-1?",
    [
      ["A title", { fg: "ink" }],
      ["It goes to the project's trash; u brings it back.", { fg: "ink-3" }],
    ],
    "delete",
  );
  const row = (y: number) =>
    g.cells
      .slice(y * 80, y * 80 + 80)
      .map((c) => c.ch)
      .join("");
  const rows = Array.from({ length: 20 }, (_, y) => row(y));
  const top = rows.findIndex((r) => r.includes("Delete RSVA-1?"));
  expect(top > 0, "the question is in the top border").toBeTruthy();
  expect(rows[top + 2]!).toMatch(/A title/);
  expect(rows[top + 3]!).toMatch(/u brings it back/);
  const bottom = rows[top + 5]!;
  expect(bottom).toMatch(/y delete {2}Esc cancel/);
  expect(g.keysAt(bottom.indexOf("y delete"), top + 5)).toStrictEqual(["y"]);
});
