import { expect, test } from "bun:test";
import { shortDate } from "@rsva/display/time";
import { shortTime } from "./time.ts";

// Late in a local day, so "earlier today" has room whatever zone the tests run in.
const now = new Date(2026, 9, 30, 23, 0).getTime();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

test("shortTime: minutes, hours, the clock earlier today, then the date", () => {
  expect(shortTime(ago(0), now)).toBe("now");
  expect(shortTime(ago(40), now)).toBe("40m");
  expect(shortTime(ago(59), now)).toBe("59m");
  expect(shortTime(ago(60), now)).toBe("1h");
  expect(shortTime(ago(11 * 60 + 59), now)).toBe("11h");
  expect(shortTime(ago(12 * 60), now)).toBe("11:00");
  expect(shortTime(new Date(2026, 9, 29, 10, 0).toISOString(), now)).toBe("Oct 29");
});

test("shortDate", () => {
  expect(shortDate(new Date(2026, 9, 29, 10, 0).toISOString())).toBe("Oct 29");
});
