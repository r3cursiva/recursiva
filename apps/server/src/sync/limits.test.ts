import { expect, test } from "bun:test";
import { Budget } from "./limits.ts";

test("a budget lets a minute's worth through at once, refills at its rate, and gives back what a read did not use", () => {
  const b = new Budget(600);
  const t = 1_000_000;
  expect(b.take("a", 600, t), "a burst of a whole minute").toBe(true);
  expect(b.take("a", 1, t)).toBe(false);
  expect(b.take("b", 600, t), "keys are independent").toBe(true);
  expect(b.retryAfter("a", 60, t), "60 units at 10 a second").toBe(6);
  expect(b.take("a", 60, t + 5_000), "not yet: 50 back").toBe(false);
  expect(b.take("a", 60, t + 6_000)).toBe(true);
  expect(b.available("a", t + 600_000), "never more than a minute's worth").toBe(600);
  // A reservation: take the most, refund the rest.
  expect(b.take("c", 500, t)).toBe(true);
  b.refund("c", 450, t);
  expect(b.available("c", t)).toBe(550);
  expect(b.take("c", 601, t), "more than a bucket holds never passes").toBe(false);
});
