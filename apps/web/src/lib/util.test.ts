import { assignable } from "@rsva/schema/models";
import { capCount, errorText, groupBy, plural, seeded, shortCount, toggled } from "@rsva/schema/util";
import { avatarTone } from "@rsva/display/avatar";
import { tileTone } from "@rsva/display/tile";
import { expect, test } from "bun:test";

// The small helpers of packages/schema/src/util.ts and the name hash behind the avatar and tile tones (packages/ui).

test("plural counts with the word, in the singular only for one", () => {
  expect(plural(1, "issue")).toBe("1 issue");
  expect(plural(0, "issue")).toBe("0 issues");
  expect(plural(3, "issue")).toBe("3 issues");
  expect(plural(1, "repository", "repositories")).toBe("1 repository");
  expect(plural(2, "repository", "repositories")).toBe("2 repositories");
});

test("errorText is an Error's message or the value as text", () => {
  expect(errorText(new TypeError("no"))).toBe("no");
  expect(errorText("plain")).toBe("plain");
  expect(errorText(404)).toBe("404");
});

test("groupBy keeps first-seen key order and item order", () => {
  const groups = groupBy([3, 1, 4, 1, 5, 9, 2, 6], (n) => n % 2);
  expect([...groups]).toStrictEqual([
    [1, [3, 1, 1, 5, 9]],
    [0, [4, 2, 6]],
  ]);
  expect([...groupBy(new Set(["a", "bb", "c"]), (s) => s.length)]).toStrictEqual([
    [1, ["a", "c"]],
    [2, ["bb"]],
  ]);
});

test("a name keeps the avatar and tile tones it always had", () => {
  expect(["Robin Vale", "bot", "Arsen", "Recursiva"].map(avatarTone)).toStrictEqual([
    "mauve",
    "slate",
    "slate",
    "mauve",
  ]);
  expect(["Robin Vale", "bot", "Arsen", "Recursiva"].map(tileTone)).toStrictEqual([
    "teal",
    "indigo",
    "indigo",
    "umber",
  ]);
});

// Values taken from the hand-written copies (fixtures, perf, sync-lab) before they were merged: saved fuzz seeds, the generated
// fixtures and the perf:net base depend on them.
test("seeded keeps the sequences the old copies gave", () => {
  const first = (seed: number) => {
    const next = seeded(seed);
    return [next(), next(), next(), next(), next()];
  };
  expect(first(1)).toStrictEqual([
    0.6270739405881613, 0.002735721180215478, 0.5274470399599522, 0.9810509674716741, 0.9683778982143849,
  ]);
  expect(first(295)).toStrictEqual([
    0.8721918421797454, 0.6876641470007598, 0.11171024828217924, 0.9564049707259983, 0.3032616195268929,
  ]);
  expect(first(42)).toStrictEqual([
    0.6011037519201636, 0.44829055899754167, 0.8524657934904099, 0.6697340414393693, 0.17481389874592423,
  ]);
});

test("the sync-lab fuzz draw (word modulo n) is the same through seeded", () => {
  for (const [seed, want] of [
    [1, [7, 3, 787, 1, 3]],
    [295, [8, 2, 863, 6, 38]],
    [42, [6, 0, 704, 4, 78]],
  ] as const) {
    const next = seeded(seed);
    const rand = (n: number) => (next() * 4294967296) % n;
    expect<unknown>([rand(10), rand(10), rand(1000), rand(7), rand(100)]).toStrictEqual(want);
  }
});

test("toggled takes an item off a list it is on, else adds it at the end, and leaves the list as it was (RSVA-430)", () => {
  const ids = ["a", "b"] as const;
  expect(toggled(ids, "a")).toStrictEqual(["b"]);
  expect(toggled(ids, "c")).toStrictEqual(["a", "b", "c"]);
  expect(ids).toStrictEqual(["a", "b"]);
});

test("assignable: people and agents by name, no bots (RSVA-430)", () => {
  const users = [
    { name: "Zoe", kind: "human" },
    { name: "CI", kind: "bot" },
    { name: "Ann", kind: "agent" },
  ] as const;
  expect(assignable(users).map((u) => u.name)).toStrictEqual(["Ann", "Zoe"]);
});

test("capCount stops at 99+", () => {
  expect([0, 7, 99, 100, 1234].map(capCount)).toStrictEqual(["0", "7", "99", "99+", "99+"]);
});

test("shortCount: whole up to 999, then thousands in k rounded down", () => {
  expect([0, 99, 100, 999, 1000, 1050, 1299, 9999, 10_000, 12_999, 999_999].map(shortCount)).toStrictEqual([
    "0",
    "99",
    "100",
    "999",
    "1k",
    "1k",
    "1.2k",
    "9.9k",
    "10k",
    "12k",
    "999k",
  ]);
});
