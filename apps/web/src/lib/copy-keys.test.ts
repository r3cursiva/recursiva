import { expect, test } from "bun:test";
import { copyKeys } from "./copy-keys.ts";

const press = (over: Partial<Parameters<typeof copyKeys>[0]>) =>
  copyKeys({ metaKey: false, ctrlKey: false, shiftKey: false, key: "", code: "", ...over });

test("⌘. copies the key, ⌘⇧. the branch, on Ctrl too", () => {
  expect(press({ metaKey: true, key: ".", code: "Period" })).toBe("key");
  expect(press({ ctrlKey: true, key: ".", code: "Period" })).toBe("key");
  expect(press({ metaKey: true, shiftKey: true, key: ">", code: "Period" })).toBe("branch");
  expect(press({ ctrlKey: true, shiftKey: true, key: ".", code: "Period" })).toBe("branch");
});

test("the physical key counts on another layout", () => {
  expect(press({ metaKey: true, shiftKey: true, key: "Ю", code: "Period" })).toBe("branch");
});

test("no modifier or another key copies nothing", () => {
  expect(press({ key: ".", code: "Period" })).toBe(null);
  expect(press({ shiftKey: true, key: ">", code: "Period" })).toBe(null);
  expect(press({ metaKey: true, key: "k", code: "KeyK" })).toBe(null);
});
