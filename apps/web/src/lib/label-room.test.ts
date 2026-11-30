import { expect, test } from "bun:test";
import { fitLabels, labelRoom } from "./label-room.ts";

test("the room is 40% of the list, in steps", () => {
  expect(labelRoom(1000)).toBe(400);
  expect(labelRoom(1039), "under a step: the same room").toBe(400);
  expect(labelRoom(1040)).toBe(416);
});

test("as many tags as fit, with the count of the rest", () => {
  expect(fitLabels([60, 60, 60], 149), "two tags and their +1 are 149.2 wide").toBe(1);
  expect(fitLabels([60, 60, 60], 150)).toBe(2);
  expect(fitLabels([60, 60, 60], 195)).toBe(2);
  expect(fitLabels([60, 60, 60], 196), "the last tag needs no count").toBe(3);
});

test("the count's room grows with its digits", () => {
  const tags = (n: number) => Array.from({ length: n }, () => 60);
  expect(fitLabels(tags(10), 150), "two tags and +8 are 149.2 wide").toBe(2);
  expect(fitLabels(tags(12), 150), "two tags and +10 are 155.8 wide").toBe(1);
  expect(fitLabels(tags(12), 156)).toBe(2);
});

test("one tag at least, none without labels", () => {
  expect(fitLabels([200, 60], 100)).toBe(1);
  expect(fitLabels([], 100)).toBe(0);
});
