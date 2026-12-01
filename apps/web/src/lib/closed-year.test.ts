import { expect, test } from "bun:test";
import { addDays } from "@rsva/schema/days";
import { closedYear, yearBegan, yearDays, yearStep } from "./closed-year.ts";

/** Days from `first`, each with what people and agents closed on it; the rest of `n` days are empty. */
const days = (first: string, n: number, closed: Record<string, [people: number, agents: number]> = {}) =>
  Array.from({ length: n }, (_, k) => {
    const day = addDays(first, k);
    const [people, agents] = closed[day] ?? [0, 0];
    return { day, people, agents };
  });

test("the grid begins on the first day of a week and ends today", () => {
  // 2026-11-10 is a Tuesday.
  expect(yearDays("2026-11-10", 1)).toBe(52 * 7 + 2);
  expect(yearDays("2026-11-10", 0)).toBe(52 * 7 + 3);
  expect(yearDays("2026-11-09", 1)).toBe(52 * 7 + 1);
  expect(addDays("2026-11-10", 1 - yearDays("2026-11-10", 1))).toBe("2025-11-10");
});

test("a cell counts whose closes were asked for; the share by agents is of all", () => {
  const y = (who: "all" | "people" | "agents") =>
    closedYear(days("2026-11-02", 9, { "2026-11-03": [2, 1], "2026-11-10": [0, 3] }), who);
  expect([y("all").total, y("all").agents]).toStrictEqual([6, 4]);
  expect([y("people").total, y("people").cells[1]!.n, y("people").cells[8]!.n]).toStrictEqual([2, 2, 0]);
  expect(y("agents").total).toBe(4);
});

test("one day far above the rest does not dim them: the top level is where a tenth of the working days are", () => {
  const closed: Record<string, [number, number]> = { "2026-06-01": [40, 0] };
  for (let k = 1; k <= 20; k++) closed[addDays("2026-06-01", k)] = [k % 4 === 0 ? 4 : 2, 0];
  const { cells } = closedYear(days("2026-06-01", 28, closed), "all");
  expect(cells.slice(0, 5).map((c) => c.level)).toStrictEqual([4, 2, 2, 2, 4]);
  expect(cells[25]!.level).toBe(0);
});

test("a month is named over the week it begins in, the first only with room for it", () => {
  // Weeks of Oct 26, Nov 2, …: October has one week before November, so it is not named.
  const y = closedYear(days("2026-10-26", 49), "all");
  expect(y.months).toStrictEqual([
    { week: 1, day: "2026-11-02" },
    { week: 6, day: "2026-12-07" },
  ]);
  expect(closedYear(days("2026-10-05", 42), "all").months.map((m) => m.week)).toStrictEqual([0, 4]);
});

test("the longest pause is a week or more with nothing closed after the first close; the busiest week is named by its first day", () => {
  const y = closedYear(
    days("2026-10-05", 35, { "2026-10-06": [1, 0], "2026-10-20": [2, 2], "2026-10-23": [1, 0], "2026-10-30": [1, 0] }),
    "all",
  );
  expect(y.pause).toStrictEqual({ days: 13, from: "2026-10-07", to: "2026-10-19" });
  // The days before the first close are no pause, the days since the last one are.
  const late = closedYear(days("2026-10-05", 35, { "2026-10-28": [1, 0] }), "all");
  expect(late.pause).toStrictEqual({ days: 11, from: "2026-10-29", to: "2026-11-08" });
  expect(y.busiest).toStrictEqual({ from: "2026-10-19", n: 5 });
  const none = closedYear(days("2026-10-05", 6), "all");
  expect([none.pause, none.busiest]).toStrictEqual([null, null]);
});

test("the days before a project began are no days of its year; an imported close moves the beginning back", () => {
  const noon = (day: string) => new Date(`${day}T12:00:00`).toISOString();
  expect(yearBegan(noon("2026-10-27"), [null, noon("2026-11-02")])).toBe("2026-10-27");
  expect(yearBegan(noon("2026-10-27"), [noon("2026-11-02"), noon("2026-09-30")])).toBe("2026-09-30");
  const y = closedYear(days("2026-10-19", 21), "all", "2026-10-27");
  expect([y.since, y.cells.filter((c) => c.before).length, y.cells[8]!.before]).toStrictEqual(["2026-10-27", 8, false]);
  // Older than the grid: every day counts, and there is nothing to say.
  expect(closedYear(days("2026-10-19", 21), "all", "2025-01-01").since).toBe(null);
  expect(yearStep(10, 21, "ArrowLeft", 8)).toBe(-1);
  expect(yearStep(9, 21, "ArrowUp", 8)).toBe(8);
});

test("arrows step a day within the week and a week across", () => {
  expect(yearStep(8, 30, "ArrowUp")).toBe(7);
  expect(yearStep(7, 30, "ArrowUp")).toBe(-1);
  expect(yearStep(13, 30, "ArrowDown")).toBe(-1);
  expect(yearStep(8, 30, "ArrowLeft")).toBe(1);
  expect(yearStep(25, 30, "ArrowRight")).toBe(-1);
  expect(yearStep(8, 30, "Enter")).toBe(-1);
});
