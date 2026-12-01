import { expect, test } from "bun:test";
import { fromMarkdown, toMarkdown } from "@rsva/editor/markdown";
import { doneWhen, proofOf } from "./done-when.ts";

test("a Done when heading: its first list, checkboxes off, nested items ignored, text before the list allowed", () => {
  const md = [
    "Intro.",
    "",
    "## Done when",
    "",
    "Everything below, checked by hand.",
    "",
    "- [ ] `pnpm check` passes",
    "- [x] a test fails without the change",
    "  - details of the second",
    "    1. deeper still",
    "- the third, wrapped",
    "  onto a second line",
    "",
    "## Notes",
    "",
    "- not a criterion",
  ].join("\n");
  expect(doneWhen(md)).toStrictEqual([
    "`pnpm check` passes",
    "a test fails without the change",
    "the third, wrapped onto a second line",
  ]);
});

test("a Done when: paragraph followed by a list, bold or not, any case; ordered items too", () => {
  expect(doneWhen("Text.\n\nDone when:\n\n1. first\n2. second\n\nAfter.")).toStrictEqual(["first", "second"]);
  expect(doneWhen("**DONE WHEN:**\n* alpha\n* beta")).toStrictEqual(["alpha", "beta"]);
  expect(doneWhen("### done when\n- one")).toStrictEqual(["one"]);
  expect(doneWhen("Done when:\n\nnot a list\n\n- later list"), "after a paragraph the list comes next").toStrictEqual(
    [],
  );
});

test("no section, a section without a list, or one only in a code block: no criteria", () => {
  expect(doneWhen("")).toStrictEqual([]);
  expect(doneWhen("- a list\n- but no heading")).toStrictEqual([]);
  expect(doneWhen("## Done when\n\nWhen it feels right.\n\n## Next\n\n- x")).toStrictEqual([]);
  expect(doneWhen("Done when: the build is green"), "a sentence is not the section").toStrictEqual([]);
  expect(doneWhen("```md\n## Done when\n- example\n```\n\n- outside")).toStrictEqual([]);
  expect(
    doneWhen("````\n```\n## Done when\n````\n## Done when\n- real"),
    "a fence closes on its own length",
  ).toStrictEqual(["real"]);
});

test("the description as the server holds it: a mixed list the editor splits in two reads as one", () => {
  const md = toMarkdown(fromMarkdown("## Done when\n\n- [ ] checked one\n- plain one\n  - nested\n\nAfter."));
  expect(doneWhen(md)).toStrictEqual(["checked one", "plain one"]);
});

test("a marker followed by a long run of spaces is rejected at once: user text costs linear time", () => {
  const md = `done when${" ".repeat(50_000)}x\n- item`;
  const t0 = performance.now();
  expect(doneWhen(md)).toStrictEqual([]);
  expect(performance.now() - t0 < 50, `took ${performance.now() - t0} ms`).toBeTruthy();
  expect(doneWhen("**Done when**:\n- a"), "a colon after the emphasis").toStrictEqual(["a"]);
  expect(doneWhen("_done when_\n- a")).toStrictEqual(["a"]);
  expect(doneWhen("done whenever\n- a")).toStrictEqual([]);
});

test("evidence: one non-blank text per criterion, in order; the first missing one named by number and text", () => {
  const criteria = ["tests pass", "docs updated"];
  expect(proofOf(criteria, [" CI run 12 ", "docs/x.md"])).toStrictEqual({
    proof: [
      { criterion: "tests pass", evidence: "CI run 12" },
      { criterion: "docs updated", evidence: "docs/x.md" },
    ],
  });
  expect(proofOf(criteria, ["CI"])).toStrictEqual({ refused: "no evidence for criterion 2 of 2: docs updated" });
  expect(proofOf(criteria, ["", "x"])).toStrictEqual({ refused: "no evidence for criterion 1 of 2: tests pass" });
  expect(proofOf(criteria, undefined)).toStrictEqual({ refused: "no evidence for criterion 1 of 2: tests pass" });
  expect((proofOf(criteria, ["a", "b", "c"]) as { refused: string }).refused).toMatch(/3 given for 2 criteria/);
  expect((proofOf(criteria, "a") as { refused: string }).refused).toMatch(/a list of text/);
  expect(proofOf([], undefined), "no criteria, nothing to prove").toStrictEqual({ proof: [] });
});
