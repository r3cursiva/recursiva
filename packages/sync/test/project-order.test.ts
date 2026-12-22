import { expect, test } from "bun:test";
import type { Project } from "@rsva/schema/models";
import { movedOrder, orderProjects } from "../src/project-order.ts";

const projects = (...ids: string[]) => ids.map((id) => ({ id, key: id.toUpperCase() })) as Project[];
const ids = (list: Project[]) => list.map((p) => p.id);

test("the order names projects first; the rest follow by key, and no order leaves the list as it is", () => {
  const byKey = projects("a", "b", "c", "d");
  expect(orderProjects(byKey, [])).toBe(byKey);
  expect(ids(orderProjects(byKey, ["c", "a"]))).toStrictEqual(["c", "a", "b", "d"]);
  expect(ids(orderProjects(byKey, ["gone", "d"])), "an id of nothing sorts nowhere").toStrictEqual([
    "d",
    "a",
    "b",
    "c",
  ]);
});

test("a move lands before its new neighbour, or last", () => {
  expect(movedOrder(["a", "b", "c"], ["a", "b", "c"], "c", "a")).toStrictEqual(["c", "a", "b"]);
  expect(movedOrder(["a", "b", "c"], ["a", "b", "c"], "a", undefined)).toStrictEqual(["b", "c", "a"]);
});

test("the first move holds the whole list as shown, so later projects come after it", () => {
  expect(movedOrder([], ["a", "b", "c"], "c", "b")).toStrictEqual(["a", "c", "b"]);
  expect(movedOrder(["b"], ["b", "a", "c"], "c", "b")).toStrictEqual(["c", "b", "a"]);
});

test("an archived project keeps its place through moves of the others", () => {
  expect(movedOrder(["a", "x", "b", "c"], ["a", "b", "c"], "c", "b")).toStrictEqual(["a", "x", "c", "b"]);
});
