import { expect, test } from "bun:test";
import { lineage, subtree } from "./issue-tree.ts";

const rows = [
  { id: "a", parentId: null },
  { id: "b", parentId: "a" },
  { id: "c", parentId: "b" },
  { id: "d", parentId: "a" },
  { id: "e", parentId: null },
];
const get = (id: string) => rows.find((r) => r.id === id);
const subs = (id: string) => rows.filter((r) => r.parentId === id);

test("subtree: the issue and every sub-issue below it", () => {
  expect([...subtree("a", subs)].sort()).toStrictEqual(["a", "b", "c", "d"]);
  expect([...subtree("e", subs)]).toStrictEqual(["e"]);
});

test("lineage: the issue and its parents; a loop in stale data ends the walk", () => {
  expect([...lineage("c", get)]).toStrictEqual(["c", "b", "a"]);
  const loop = [
    { id: "x", parentId: "y" },
    { id: "y", parentId: "x" },
  ];
  expect([...lineage("x", (id) => loop.find((r) => r.id === id))]).toStrictEqual(["x", "y"]);
});
