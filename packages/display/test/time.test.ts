import { expect, test } from "bun:test";
import { compactAge, dayRange } from "../src/time.ts";

const MIN = 60_000;

test("compactAge: whole units rounded down, under a minute is now", () => {
  expect(compactAge(-5 * MIN), "a clock ahead of ours is not a negative age").toBe("now");
  expect(compactAge(59_999)).toBe("now");
  expect(compactAge(MIN)).toBe("1m");
  expect(compactAge(59 * MIN + 59_999)).toBe("59m");
  expect(compactAge(60 * MIN)).toBe("1h");
  expect(compactAge(100 * MIN)).toBe("1h");
  expect(compactAge(24 * 60 * MIN - 1)).toBe("23h");
  expect(compactAge(24 * 60 * MIN)).toBe("1d");
  expect(compactAge(47 * 60 * MIN)).toBe("1d");
});

test("dayRange: both ends as date fields; collapsed, one month is written once", () => {
  const y = new Date().getFullYear();
  expect(dayRange(`${y}-10-27`, `${y}-11-09`)).toBe("Oct 27 – Nov 9");
  expect(dayRange(`${y}-11-03`, `${y}-11-16`)).toBe("Nov 3 – Nov 16");
  expect(dayRange(`${y}-11-03`, `${y}-11-16`, true)).toBe("Nov 3 – 16");
  expect(dayRange(`${y}-10-28`, `${y}-11-03`, true)).toBe("Oct 28 – Nov 3");
  expect(dayRange(`${y - 1}-11-03`, `${y - 1}-11-16`, true)).toBe(`Nov 3 – 16, ${y - 1}`);
  expect(dayRange(`${y - 1}-12-29`, `${y}-01-04`)).toBe(`Dec 29, ${y - 1} – Jan 4`);
});
