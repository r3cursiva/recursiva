// Three-way merge of descriptions (merge.ts): two edits of one text both stay.
import { expect, test } from "bun:test";
import { assertLinear } from "@rsva/test-kit";
import { fromMarkdown, toMarkdown } from "../src/markdown.ts";
import { mergeDocs } from "../src/merge.ts";

/** The merge of three Markdown texts, as Markdown. */
function merge(base: string, mine: string, theirs: string): string | null {
  const doc = mergeDocs(fromMarkdown(base), fromMarkdown(mine), fromMarkdown(theirs));
  return doc && toMarkdown(doc).trimEnd();
}

test("edits of different paragraphs both stay", () => {
  expect(merge("One\n\nTwo\n\nThree", "One!\n\nTwo\n\nThree", "One\n\nTwo\n\nThree?")).toBe("One!\n\nTwo\n\nThree?");
});

test("edits of neighbouring paragraphs both stay", () => {
  expect(merge("One\n\nTwo", "One mine\n\nTwo", "One\n\nTwo theirs")).toBe("One mine\n\nTwo theirs");
});

test("edits of different words of one paragraph both stay", () => {
  expect(merge("The quick brown fox", "The slow brown fox", "The quick brown cat")).toBe("The slow brown cat");
});

test("one side's edit is taken whole when the other changed nothing", () => {
  expect(merge("Text", "Text", "Other text")).toBe("Other text");
  expect(merge("Text", "Mine", "Text")).toBe("Mine");
});

test("the same edit on both sides appears once", () => {
  expect(merge("A\n\nB", "A\n\nB\n\nC", "A\n\nB\n\nC")).toBe("A\n\nB\n\nC");
});

test("what both wrote at the same place keeps both, theirs first", () => {
  expect(merge("A", "A\n\nmine", "A\n\ntheirs")).toBe("A\n\ntheirs\n\nmine");
  expect(merge("The cat", "The dog", "The cow")).toBe("The cow\n\nThe dog");
});

test("text one side took from a third and typed next to merges with the third's", () => {
  // Mine took "X" from someone else's save and typed after it; theirs is that save. Both "inserted" X: once.
  expect(merge("a b", "a X more b", "a X b")).toBe("a X more b");
});

test("an edit wins over a deletion of the same paragraph", () => {
  expect(merge("Keep\n\nGone\n\nEnd", "Keep\n\nEnd", "Keep\n\nGone, edited\n\nEnd")).toBe(
    "Keep\n\nGone, edited\n\nEnd",
  );
});

test("a deletion and an edit elsewhere both happen", () => {
  expect(merge("Keep\n\nGone\n\nEnd", "Keep\n\nEnd", "Keep\n\nGone\n\nEnd!")).toBe("Keep\n\nEnd!");
});

test("marks merge as text: a bold word and an edited word", () => {
  expect(merge("one two three", "one **two** three", "one two four")).toBe("one **two** four");
});

test("list items added on both sides both stay", () => {
  expect(merge("- a\n- b", "- a\n- b\n- mine", "- a\n- theirs\n- b")).toBe("- a\n- theirs\n- b\n- mine");
});

test("a checkbox ticked on one side and its text edited on the other", () => {
  expect(merge("- [ ] task", "- [x] task", "- [ ] task, edited")).toBe("- [x] task, edited");
});

test("table cells edited on both sides", () => {
  const base = "| A | B |\n| --- | --- |\n| 1 | 2 |";
  expect(merge(base, base.replace("1", "one"), base.replace("2", "two"))).toBe(
    "| A | B |\n| --- | --- |\n| one | two |",
  );
});

test("a column added on one side and a cell edited on the other gives a valid table", () => {
  const base = "| A | B |\n| --- | --- |\n| 1 | 2 |";
  const mine = "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |";
  const merged = merge(base, mine, base.replace("1", "one"));
  expect(merged?.includes("one") && merged.includes("3"), merged ?? "null").toBeTruthy();
});

test("a heading's level and its text change apart", () => {
  expect(merge("# Title", "## Title", "# New title")).toBe("## New title");
});

test("mentions and line breaks are units of their own", () => {
  const who = "[@Ann](mention:018f4c1e-0000-7000-8000-000000000001)";
  expect(merge(`hi ${who} there`, `hi ${who} there!`, `oh hi ${who} there`)).toBe(`oh hi ${who} there!`);
});

test("an emoji is not split", () => {
  expect(merge("a 😀 b", "a 😀 b c", "z a 😀 b")).toBe("z a 😀 b c");
});

test("from an empty description both texts stay", () => {
  expect(merge("", "mine", "theirs")).toBe("theirs\n\nmine");
});

test("a merge that would be too long is no merge", () => {
  const para = (text: string) => ({
    type: "doc" as const,
    content: [{ type: "paragraph" as const, content: [{ type: "text" as const, text }] }],
  });
  const big = "x".repeat(250_000);
  expect(mergeDocs(fromMarkdown(""), para(`${big}a`), para(`${big}b`)) === null).toBeTruthy();
});

test("merging stays linear on long and on wholly rewritten paragraphs", () => {
  const words = (n: number, w: string) => Array.from({ length: n }, (_, i) => `${w}${i % 10}`).join(" ");
  const edited = (n: number) =>
    [
      fromMarkdown(words(n, "w")),
      fromMarkdown(`${words(n, "w")} mine`),
      fromMarkdown(`theirs ${words(n, "w")}`),
    ] as const;
  const rewritten = (n: number) =>
    [fromMarkdown(words(n, "a")), fromMarkdown(words(n, "b")), fromMarkdown(words(n, "c"))] as const;
  const blocks = (n: number) => {
    const md = Array.from({ length: n }, (_, i) => `p${i}`).join("\n\n");
    return [
      fromMarkdown(md),
      fromMarkdown(md.replace("p1\n", "p1 mine\n")),
      fromMarkdown(md.replace(`p${n - 2}\n`, `p${n - 2} theirs\n`)),
    ] as const;
  };
  for (const [name, shape, n] of [
    ["edited", edited, 4000],
    ["rewritten", rewritten, 4000],
    ["blocks", blocks, 4000],
  ] as const) {
    assertLinear(name, shape, ([o, a, b]) => expect(mergeDocs(o, a, b)).toBeTruthy(), n);
  }
});
