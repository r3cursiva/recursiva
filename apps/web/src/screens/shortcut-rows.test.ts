import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { type Press, SECTIONS } from "./shortcut-rows.ts";

const presses = (section: string, label: RegExp): string[] => {
  const row = SECTIONS.find((s) => s.title === section)?.rows.find((r) => label.test(r[0]));
  if (!row) expect.unreachable(`no row ${label} in ${section}`);
  return row.slice(1).map((p) => (typeof p === "string" ? p : (p as Press).keys.join("+")));
};
const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

test("My work: 1–9 jump to a section, 0 switches to All workspaces, as the handler does", () => {
  expect(presses("My work", /^A section$/)).toStrictEqual(["1 – 9"]);
  expect(presses("My work", /^All workspaces$/)).toStrictEqual(["0"]);
  const code = source("./my-work.tsx");
  expect(code).toMatch(/k === "0"\) view\.setScope\("all"\)/);
  expect(code).toMatch(/k >= "1" && k <= "9"/);
});

test("History: the level keys are the ASCII - and =, which the handler compares with", () => {
  const keys = presses("History", /^Level$/);
  expect(keys.includes("-") && keys.includes("=")).toBeTruthy();
  expect(!keys.some((k) => k.includes("−"))).toBeTruthy();
  expect(source("./project-history.tsx")).toMatch(/k === "-" \? at - 1/);
});

test("Lists: E opens the View panel and Shift with the arrows marks, as the handlers do", () => {
  expect(presses("Lists and boards", /View panel/).sort()).toStrictEqual(["E", "F"]);
  expect(source("./view-tabs.tsx")).toMatch(/key === "e" \|\| key === "f"/);
  const marks = presses("Lists and boards", /^Mark while moving$/);
  expect(marks.includes("Shift+↑") || marks.includes("⇧+↑"), marks.join()).toBeTruthy();
  expect(source("./issue-list.tsx")).toMatch(/e\.shiftKey && by/);
});

test("Decisions: the sheet lists the keys the screen's commandOf takes, and G D goes there", () => {
  expect(presses("Go to", /^Decisions$/)).toStrictEqual(["G+D"]);
  expect(source("../shortcuts.ts")).toMatch(/chord === "g" && key === "d"/);
  const code = source("../lib/decisions.ts");
  for (const [label, key] of [
    [/^Skip, open/, "s"],
    [/own words/, "r"],
    [/same way/, "a"],
    [/^Undo/, "z"],
    [/leave an issue/i, "x"],
  ] as const) {
    expect(
      presses("Decisions", label).some((p) => p.toLowerCase() === key),
      `${label} lists ${key}`,
    ).toBeTruthy();
    expect(code).toMatch(new RegExp(`k === "${key}"`));
  }
});
