import { afterEach, expect, test } from "bun:test";
import { copyName, notice } from "./notice.ts";

const stubClipboard = (writeText: (text: string) => Promise<void>) =>
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

afterEach(() => notice.clear());

test("a copied name shows in the toast", async () => {
  const written: string[] = [];
  stubClipboard(async (text) => void written.push(text));
  await copyName("infra-246-rotate", "Branch name", "unused");
  expect(written).toStrictEqual(["infra-246-rotate"]);
  expect(notice.text).toBe("Branch name copied");
  expect(notice.code).toBe("infra-246-rotate");
  expect(notice.failed).toBe(null);
});

test("a refused copy names what failed and hands over the name", async () => {
  stubClipboard(() => Promise.reject(new Error("blocked")));
  await copyName("infra-246-rotate", "Branch name", "Press and hold the name to copy it.");
  expect(notice.text).toBe("Couldn’t copy the branch name");
  expect(notice.failed).toStrictEqual({
    detail: "Press and hold the name to copy it.",
    label: "Branch name",
    value: "infra-246-rotate",
  });
  expect(notice.code).toBe(null);
});

test("a browser without a clipboard fails the same way", async () => {
  stubClipboard(() => {
    throw new TypeError("no clipboard");
  });
  await copyName("x", "Branch name", "d");
  expect(notice.failed?.value).toBe("x");
});

test("the next toast leaves nothing of the last one", () => {
  notice.showFailed("Failed", { detail: "d", label: "l", value: "v" });
  const n = notice.n;
  notice.show("Link copied");
  expect(notice.failed).toBe(null);
  expect(notice.n).toBe(n + 1);
  notice.showCode("Copied", "name");
  notice.show("Done", () => {});
  expect(notice.code).toBe(null);
  expect(notice.undo).toBeTruthy();
});
