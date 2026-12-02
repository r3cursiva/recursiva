import { expect, test } from "bun:test";
import { keyCaps } from "../src/lib/keys.ts";

test("a press is written with ⌘ ⇧ ⌥ on a Mac and with names elsewhere", () => {
  expect(keyCaps(true, ["mod", "shift", "."])).toStrictEqual(["⌘", "⇧", "."]);
  expect(keyCaps(false, ["mod", "shift", "."])).toStrictEqual(["Ctrl", "Shift", "."]);
  expect(keyCaps(true, ["mod", "alt", "0"])).toStrictEqual(["⌘", "⌥", "0"]);
  expect(keyCaps(false, ["mod", "alt", "0"])).toStrictEqual(["Ctrl", "Alt", "0"]);
});

test("a part that is not a modifier is shown as it is", () => {
  expect(keyCaps(false, ["mod", "⌫"])).toStrictEqual(["Ctrl", "⌫"]);
  expect(keyCaps(true, ["Tab"])).toStrictEqual(["Tab"]);
});
