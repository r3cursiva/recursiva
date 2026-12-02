import { expect, test } from "bun:test";
import { withoutPictures } from "./words.ts";

test("pictures in a quoted comment are counted where they stood, and their addresses kept in order (RSVA-652)", () => {
  expect(
    withoutPictures(
      'See the header\n\n![image](/files/acme/aa)\n\n![shot](/files/acme/bb "After")\n\nand the footer ![](https://x.test/c.png) too',
    ),
  ).toStrictEqual({
    text: "See the header\n\n[2 images]\n\nand the footer [image] too",
    pictures: ["/files/acme/aa", "/files/acme/bb", "https://x.test/c.png"],
  });
  expect(withoutPictures(")\n\n![image](/files/acme/aa)")).toStrictEqual({
    text: ")\n\n[image]",
    pictures: ["/files/acme/aa"],
  });
  expect(withoutPictures("A [link](https://x.test) and `code`")).toStrictEqual({
    text: "A [link](https://x.test) and `code`",
    pictures: [],
  });
});
