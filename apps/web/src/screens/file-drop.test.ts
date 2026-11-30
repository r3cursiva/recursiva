import { expect, test } from "bun:test";
import { PAGE_DRAG, droppableFiles } from "@rsva/editor/drag";
import { strayFiles, takesDrop } from "./file-drop.ts";

test("a file drag no drop target took is cancelled", () => {
  expect(strayFiles(["Files"], false)).toBe(true);
  expect(strayFiles(["text/uri-list", "Files"], false)).toBe(true);
});

test("a drop target's drag and drags without files are left alone", () => {
  expect(strayFiles(["Files"], true)).toBe(false);
  expect(strayFiles(["text/plain"], false)).toBe(false);
  expect(strayFiles(["text/uri-list", "text/html"], false)).toBe(false);
  expect(strayFiles([], false)).toBe(false);
});

test("a drop target takes files from outside the page, not an image dragged from the page (PLNR-352)", () => {
  expect(droppableFiles(["Files"])).toBe(true);
  expect(droppableFiles(["text/uri-list", "text/html", "Files"])).toBe(true);
  expect(droppableFiles(["text/plain", "text/html", PAGE_DRAG, "Files"])).toBe(false);
  expect(droppableFiles(["text/plain"])).toBe(false);
  // The guard still cancels the page's own image when nothing took it: the browser would open it.
  expect(strayFiles(["text/html", PAGE_DRAG, "Files"], false)).toBe(true);
});

test("a drop target leaves a drop to the editor inside it that took it", () => {
  expect(takesDrop(["Files"], false)).toBe(true);
  // The composer around its editor: the editor uploaded the files, a second take would upload them again.
  expect(takesDrop(["Files"], true)).toBe(false);
  expect(takesDrop(["text/html", PAGE_DRAG, "Files"], false)).toBe(false);
});
