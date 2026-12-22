import { expect, test } from "bun:test";
import { neighbour, normKey, stepIn, stepKey } from "./step-keys.ts";

test("J and ↓ step down, K and ↑ up, nothing else steps", () => {
  expect(["j", "ArrowDown", "k", "ArrowUp", "J", "h", "Enter"].map(stepKey)).toStrictEqual([1, 1, -1, -1, 0, 0, 0]);
});

test("a step stays at the ends and starts at the first row", () => {
  const rows = ["a", "b", "c"];
  expect(stepIn(rows, 1, 1)).toBe("c");
  expect(stepIn(rows, 2, 1)).toBe("c");
  expect(stepIn(rows, 0, -1)).toBe("a");
  expect(stepIn(rows, -1, 1)).toBe("a");
  expect(stepIn(rows, -1, -1)).toBe("a");
  expect(stepIn([], -1, 1)).toBe(undefined);
});

test("a letter is read in lower case, a named key as it is", () => {
  const e = (key: string) => ({ key }) as KeyboardEvent;
  expect(["J", "j", "Enter", "ArrowDown"].map((k) => normKey(e(k)))).toStrictEqual(["j", "j", "Enter", "ArrowDown"]);
});

test("a leaving row hands the selection to the next row, else the one before", () => {
  const rows = ["a", "b", "c"];
  expect(neighbour(rows, "b")).toBe("c");
  expect(neighbour(rows, "c")).toBe("b");
  expect(neighbour(["a"], "a")).toBe(undefined);
  expect(neighbour(rows, "gone")).toBe("a");
});
