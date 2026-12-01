import { expect, test } from "bun:test";
import { DEFAULT_FOLDED, myWorkFolds, sectionTitle } from "../src/my-work.ts";

test("nothing stored is Later and Done this week folded", () => {
  expect(myWorkFolds(null)).toStrictEqual(["later", "done"]);
  expect(myWorkFolds("nonsense")).toStrictEqual(["later", "done"]);
  expect(DEFAULT_FOLDED).toStrictEqual(["later", "done"]);
});

test("read back: group ids in their order, each once, junk dropped; an empty list is nothing folded", () => {
  expect(myWorkFolds(["done", "wait", "wait", "brief", 7, null])).toStrictEqual(["wait", "done"]);
  expect(myWorkFolds([])).toStrictEqual([]);
});

test("a list from before the sections went is read for the groups it folded", () => {
  const old = [
    { id: "wait", kind: "wait", title: "", query: "", rows: 0, folded: false, hidden: false, hideEmpty: false },
    { id: "next", kind: "next", title: "", query: "", rows: 5, folded: true, hidden: true, hideEmpty: false },
    {
      id: "q1",
      kind: "query",
      title: "Mine",
      query: "assignee:me",
      rows: 10,
      folded: true,
      hidden: false,
      hideEmpty: false,
    },
    { id: "later", kind: "later", folded: true },
  ];
  expect(myWorkFolds(old)).toStrictEqual(["next", "later"]);
});

test("a section's name: its title, else a group's name", () => {
  expect(sectionTitle({ kind: "doing", title: "" })).toBe("You’re doing");
  expect(sectionTitle({ kind: "lane", title: "Urgent" })).toBe("Urgent");
  expect(sectionTitle({ kind: "lane", title: "" })).toBe("");
});
