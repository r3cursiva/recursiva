import { expect, test } from "bun:test";
import { drafts } from "./drafts.ts";

test("a draft handed over a reload reopens its composer once", () => {
  const d = drafts([
    ["reply:c1", "half a reply"],
    ["edit:c2", "a better wording"],
  ]);
  expect(d.texts.get("reply:c1")).toBe("half a reply");
  expect(d.reopens("reply:c1")).toBeTruthy();
  expect(d.reopens("edit:c2")).toBeTruthy();
  expect(!d.reopens("reply:c3"), "nothing was handed over for it").toBeTruthy();

  d.opened("reply:c1");
  expect(!d.reopens("reply:c1"), "open once: cancelled after that, it stays closed").toBeTruthy();
  expect(d.texts.get("reply:c1"), "the draft itself stays").toBe("half a reply");

  d.texts.delete("edit:c2");
  expect(!d.reopens("edit:c2"), "sent before its composer opened again").toBeTruthy();
});

test("a draft typed on this page reopens nothing", () => {
  const d = drafts(null);
  d.texts.set("reply:c1", "typed, then cancelled");
  expect(!d.reopens("reply:c1")).toBeTruthy();
});

test("junk in session storage gives no drafts", () => {
  for (const junk of [null, "x", { a: 1 }, [["reply:c1"]], [[1, "x"]], [["reply:c1", 2]]])
    expect(drafts(junk).texts.size).toBe(0);
});
