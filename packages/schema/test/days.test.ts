import { expect, test } from "bun:test";
import { addDays, dayIn, dayStart, daysBetween, localDay } from "../src/days.ts";

test("addDays crosses months, years and leap days; daysBetween is its inverse", () => {
  expect(addDays("2026-10-31", 1)).toBe("2026-11-01");
  expect(addDays("2026-03-29", 1), "a European DST night is an ordinary day").toBe("2026-03-30");
  expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
  expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  expect(daysBetween("2026-10-27", "2026-11-09")).toBe(13);
  expect(daysBetween("2026-11-09", "2026-10-27")).toBe(-13);
  for (const n of [-400, -1, 0, 1, 31, 366]) expect(daysBetween("2026-11-07", addDays("2026-11-07", n))).toBe(n);
});

test("localDay reads the runtime's zone", () => {
  expect(localDay(new Date(2026, 10, 7, 0, 5))).toBe("2026-11-07");
  expect(localDay(new Date(2026, 10, 7, 23, 55))).toBe("2026-11-07");
});

test("dayIn and dayStart read a named zone, across clock changes (RSVA-13)", () => {
  const at = new Date("2026-11-07T23:30:00Z");
  expect(dayIn(at, "Europe/Sofia")).toBe("2026-11-08");
  expect(dayIn(at, "America/Los_Angeles")).toBe("2026-11-07");
  expect(dayStart("2026-11-08", "Europe/Sofia").toISOString()).toBe("2026-11-07T22:00:00.000Z");
  expect(dayStart("2026-10-25", "Europe/Sofia").toISOString(), "summer time until 04:00").toBe(
    "2026-10-24T21:00:00.000Z",
  );
  expect(dayStart("2026-11-08", "Asia/Kolkata").toISOString()).toBe("2026-11-07T18:30:00.000Z");
  expect(dayStart("2026-11-01", "America/Los_Angeles").toISOString()).toBe("2026-11-01T07:00:00.000Z");
  expect(dayStart("2026-09-06", "America/Santiago").toISOString(), "midnight skipped: 01:00 starts the day").toBe(
    "2026-09-06T04:00:00.000Z",
  );
  expect(dayStart("2026-11-07").getTime(), "no zone: the runtime's").toBe(new Date(2026, 10, 7).getTime());
});
