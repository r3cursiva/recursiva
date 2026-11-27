import { expect, test } from "bun:test";
import { gallery, opensImage } from "./image-view.ts";

test("a click opens a picture in text being read; in an editor only a double click does", () => {
  expect(opensImage(false, 1)).toBe(true);
  expect(opensImage(true, 1)).toBe(false);
  expect(opensImage(true, 2)).toBe(true);
  // The third click of a triple one selects the block: it does not open the picture again.
  expect(opensImage(true, 3)).toBe(false);
});

test("the viewer steps through the page's pictures once each, from the clicked one", () => {
  const a = { src: "/files/w/a", alt: "a" };
  const b = { src: "/files/w/b", alt: "b" };
  expect(gallery([a, b, { ...a, alt: "quoted" }], b.src)).toStrictEqual({ images: [a, b], index: 1 });
  expect(gallery([a], a.src)).toStrictEqual({ images: [a], index: 0 });
});
