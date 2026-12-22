import { expect, test } from "bun:test";
import type { Cycle } from "@rsva/schema/models";
import { cycleEnd, datePresets, daysToNext } from "../src/date-presets.ts";

const days = (today: string, weekStart = 1, end: string | null = null) =>
  datePresets(today, weekStart, end).map((p) => `${p.label} ${p.day}`);

test("today, the coming Friday and next week from a Wednesday", () => {
  expect(days("2026-11-04")).toStrictEqual(["Today 2026-11-04", "Fri 2026-11-06", "Next week 2026-11-09"]);
});

test("on a Friday or a Saturday, Fri is the next week's: today is Today", () => {
  expect(days("2026-11-06").slice(0, 2)).toStrictEqual(["Today 2026-11-06", "Fri 2026-11-13"]);
  expect(days("2026-11-07").slice(0, 2)).toStrictEqual(["Today 2026-11-07", "Fri 2026-11-13"]);
});

test("next week starts on the person's first day of the week, a week on when that is today", () => {
  expect(days("2026-11-09")[2]).toBe("Next week 2026-11-16"); // Monday
  expect(days("2026-11-04", 0)[2]).toBe("Next week 2026-11-08"); // Sunday first
  expect(days("2026-11-04", 6)[2]).toBe("Next week 2026-11-07"); // Saturday first
  expect(days("2026-12-30")[2]).toBe("Next week 2027-01-04"); // across a year
});

test("End of cycle only with an end", () => {
  expect(days("2026-11-04", 1, "2026-11-15")[3]).toBe("End of cycle 2026-11-15");
  expect(days("2026-11-04").length).toBe(3);
});

test("the cycle's end: the issue's cycle, else the one in progress, never a past day", () => {
  const cycle = (id: string, startDate: string | null, endDate: string | null, completedAt: string | null = null) =>
    ({ id, startDate, endDate, completedAt }) as Cycle;
  const running = cycle("a", "2026-11-01", "2026-11-14");
  const next = cycle("b", "2026-11-15", "2026-11-28");
  const today = "2026-11-04";
  expect(cycleEnd(undefined, [next, running], today)).toBe("2026-11-14");
  expect(cycleEnd(next, [next, running], today)).toBe("2026-11-28");
  expect(cycleEnd(cycle("c", null, null), [running], today)).toBe(null); // a draft: not the running one's end
  expect(cycleEnd(cycle("d", "2026-10-01", "2026-10-14"), [running], today)).toBe(null);
  expect(cycleEnd(undefined, [next, cycle("e", "2026-11-01", "2026-11-14", "2026-11-03T10:00:00Z")], today)).toBe(null);
  expect(cycleEnd(cycle("f", "2026-11-01", "2026-11-14", "2026-11-03T10:00:00Z"), [running], today)).toBe(null); // its own, completed early
});

test("a cycle that ends today offers today", () => {
  const ending = { id: "a", startDate: "2026-10-22", endDate: "2026-11-04", completedAt: null } as Cycle;
  expect(cycleEnd(ending, [ending], "2026-11-04")).toBe("2026-11-04");
  expect(cycleEnd(undefined, [ending], "2026-11-04")).toBe("2026-11-04");
  expect(
    datePresets("2026-11-04", 1, "2026-11-04")
      .map((p) => `${p.label} ${p.day}`)
      .filter((p) => p.endsWith("2026-11-04")),
  ).toStrictEqual(["Today 2026-11-04", "End of cycle 2026-11-04"]);
});

test("days to the next weekday: 1 to 7", () => {
  expect(daysToNext(3, 5)).toBe(2);
  expect(daysToNext(5, 5)).toBe(7);
  expect(daysToNext(0, 1)).toBe(1);
});
