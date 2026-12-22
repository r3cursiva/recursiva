import { expect, test } from "bun:test";
import type { DocNode } from "@rsva/editor/doc";
import { fromMarkdown } from "@rsva/editor/markdown";
import {
  attemptsOf,
  doneComment,
  doneCommentMax,
  fingerprint,
  leaseSeconds,
  LEASE_MAX,
  stopComment,
  stopReason,
  type RunFacts,
} from "./runs.ts";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const at = (hoursAgo = 1) => new Date(NOW - hoursAgo * 3600_000).toISOString();
const failed = (errorFingerprint: string | null = null, createdAt = at()): RunFacts => ({
  outcome: "failed",
  errorFingerprint,
  createdAt,
});
const expired: RunFacts = { outcome: "expired", errorFingerprint: null, createdAt: at() };
const done: RunFacts = { outcome: "done", errorFingerprint: null, createdAt: at() };
const blocked = (errorFingerprint: string | null = "env"): RunFacts => ({
  outcome: "blocked",
  errorFingerprint,
  createdAt: at(),
});

test("attempts count from the last stopped run, over the last day; a done run does not end the count", () => {
  expect(attemptsOf([failed(), failed()], NOW).length).toBe(2);
  expect(attemptsOf([failed(), failed(), done], NOW).length, "the agent saying done does not reset the cap").toBe(3);
  expect(
    stopReason(attemptsOf([failed("a"), failed("b"), done, failed("c")], NOW)),
    "fail, fail, done, fail stops",
  ).toBe("3 failed attempts");
  expect(
    attemptsOf([failed(), { outcome: "stopped", errorFingerprint: null, createdAt: at() }, expired], NOW).length,
  ).toBe(1);
  expect(
    attemptsOf([failed("a", at(30)), failed("b", at(25)), failed("c")], NOW).length,
    "older than a day: not counted",
  ).toBe(1);
});

test("three failed or expired attempts stop the loop", () => {
  expect(stopReason([failed("a"), failed("b")])).toBe(null);
  expect(stopReason([failed("a"), failed("b"), failed("c")])).toBe("3 failed attempts");
  expect(stopReason([failed("a"), expired, failed("b")]), "an expired lease is a failed attempt").toBe(
    "3 failed attempts",
  );
});

test("a run that asked a person is no attempt: it neither numbers the next one nor counts toward a stop (RSVA-644)", () => {
  const asked: RunFacts = { outcome: "asked", errorFingerprint: null, createdAt: at() };
  expect(
    attemptsOf([failed(), asked, asked, failed()], NOW).length,
    "two failures and two questions are two attempts",
  ).toBe(2);
  expect(stopReason(attemptsOf([asked, asked, asked, asked, asked], NOW))).toBe(null);
  expect(stopReason(attemptsOf([failed("a"), asked, failed("b")], NOW))).toBe(null);
});

test("the same error twice in a row stops; different errors, or an expiry between, do not", () => {
  expect(stopReason([failed("a"), failed("a")])).toBe("the same error twice in a row");
  expect(stopReason([failed("a"), failed("b")])).toBe(null);
  expect(stopReason([failed("a"), expired])).toBe(null);
  expect(stopReason([expired, expired]), "an expiry has no error to repeat").toBe(null);
  expect(stopReason([failed("a"), done, failed("a")]), "a done between them does not clear it").toBe(
    "the same error twice in a row",
  );
  expect(stopReason([failed("a"), expired, failed("a")]), "an expiry between them is a failure of its own").toBe(
    "3 failed attempts",
  );
  expect(stopReason([failed("a"), expired, done, failed("a")].slice(1))).toBe(null);
});

test("a fingerprint ignores digits, paths, ids, whitespace and case", () => {
  const a = fingerprint(
    "\n  TypeError at /Users/x/app/src/a.ts:12:5 cannot read id 3f2a9b1c of run 0192a1b2-0000-7000-8000-000000000001 after 30s\nstack one",
  );
  const b = fingerprint(
    "typeerror at /home/ci/work/src/b.ts:40:1   cannot read id 99aa77bb of run 0192a1b2-0000-7000-8000-00000000abcd after 2s\nother stack",
  );
  expect(a, "the first non-blank line only").toBe(b);
  expect(fingerprint("tests failed")).not.toBe(fingerprint("lint failed"));
  expect(a).toMatch(/^[0-9a-f]{16}$/);
});

test("a lease: an hour by default, held to its bounds, refused when not whole seconds", () => {
  expect(leaseSeconds(undefined)).toBe(3600);
  expect(leaseSeconds(5)).toBe(60);
  expect(leaseSeconds(10 ** 6)).toBe(LEASE_MAX);
  for (const bad of [0, -1, 1.5, "1h", null]) expect(leaseSeconds(bad), String(bad)).toBe(null);
});

test("the stop comment lists each attempt and keeps Markdown out of what agents wrote", () => {
  const text = stopComment(
    "work",
    "3 failed attempts",
    [
      { outcome: "failed", note: "tried *bold*", error: "\n  boom [x](mention:me)\nstack" },
      { outcome: "expired", note: null, error: null },
    ],
    { moved: true },
  );
  expect(text).toMatch(/^Stopped the work loop: 3 failed attempts\./);
  expect(text).toMatch(/1\. failed — tried \\\*bold\\\* — error: boom \\\[x\\\]\(mention:me\)\n2\. expired\n/);
  expect(text).toMatch(/until a person moves the issue out of review/);
});

test("a fingerprint takes linear time on hostile lines, and reads 500 characters of one at most", () => {
  // Each of these 4000-character lines took the old patterns about 10 ms (quadratic backtracking); ten of them, 100 ms.
  const hostile = ["a", "~", "0", "-"]
    .flatMap((c) => [c.repeat(4000), `${c.repeat(3999)} `])
    .concat(["a/".repeat(2000), `${"-".repeat(2000)}${"a".repeat(2000)}`]);
  const t0 = performance.now();
  for (const line of hostile) fingerprint(line);
  expect(performance.now() - t0 < 20, `took ${performance.now() - t0} ms`).toBeTruthy();
  expect(fingerprint(`${"x".repeat(500)}tail one`)).toBe(fingerprint(`${"x".repeat(500)}tail two`));
});

test("a refused move to review is said in the stop comment, with the refusal as plain text", () => {
  const text = stopComment("work", "3 failed attempts", [], {
    moved: false,
    refused: "only people move issues to *Review*",
  });
  expect(text).toMatch(
    /The move to review was refused \(only people move issues to \\\*Review\\\*\), so the issue stays where it is; agents cannot claim the work stage again until a person changes its state\./,
  );
  expect(stopComment("work", "x", [], { moved: false })).toMatch(/The project has no review state/);
});

/** The inline nodes of a block, flattened: what a comment shows of it. */
const inlineOf = (n: DocNode): DocNode[] =>
  n.type === "text" || n.type === "mention" ? [n] : (n.content ?? []).flatMap(inlineOf);

test("evidence keeps inline code and bare URLs; agent text cannot change the comment's structure", () => {
  const hostile = [
    "# heading",
    "- item",
    "> quote",
    "```js",
    "1. two",
    "line\nbreak",
    "[@Ann](mention:0192a1b2-0000-7000-8000-000000000001)",
    "<img src=x onerror=y>",
    "| a | b |",
    "---",
    "@ann",
    "*bold*",
  ];
  const md = doneComment(
    "work",
    [
      { criterion: "`pnpm check` passes", evidence: "green in apps/server/src/runs.test.ts, ``a`b`` c" },
      ...hostile.map((h) => ({ criterion: h, evidence: h })),
    ],
    "PR https://github.com/r3cursiva/recursiva/pull/21.",
  )!;
  const doc = fromMarkdown(md);
  expect(
    doc.content!.map((b) => b.type),
    md,
  ).toStrictEqual(["paragraph", "ordered_list", "paragraph"]);
  const items = doc.content![1]!.content!;
  expect(items.length).toBe(hostile.length + 1);
  for (const item of items)
    expect(
      item.content!.map((b) => b.type),
      "each item one paragraph: no heading, list, quote or fence inside",
    ).toStrictEqual(["paragraph"]);
  const all = inlineOf(doc);
  expect(!all.some((n) => n.type === "mention"), "no mention").toBeTruthy();
  expect(
    all.filter((n) => n.marks?.some((m) => m.type === "code")).map((n) => n.text),
    "code spans stay code",
  ).toStrictEqual(["pnpm check", "a`b"]);
  expect(
    all.flatMap((n) => n.marks?.filter((m) => m.type === "link").map((m) => m.attrs!.href) ?? []),
    "the URL links, nothing else does",
  ).toStrictEqual(["https://github.com/r3cursiva/recursiva/pull/21"]);
  expect(!all.some((n) => n.marks?.some((m) => m.type === "bold" || m.type === "italic")), "no emphasis").toBeTruthy();
  for (const h of hostile)
    expect(
      all
        .map((n) => n.text)
        .join("")
        .includes(h.replace("\n", " ")),
      `${h} reads as it was written`,
    ).toBeTruthy();
  expect(md, "harmless punctuation is not escaped").toMatch(
    /^1\.\s+`pnpm check` passes — green in apps\/server\/src\/runs\.test\.ts, ``a`b`` c$/m,
  );
});

test("the environment's failures do not count as the agent's, and stop the loop at a cap of their own", () => {
  expect(
    stopReason([failed("a"), blocked(), failed("b"), blocked()]),
    "two failures of the agent, two of the environment",
  ).toBe(null);
  expect(
    stopReason([blocked("x"), blocked("x")]),
    "the same error twice: the environment's is not the agent's repeat",
  ).toBe(null);
  expect(
    stopReason([failed("a"), blocked("a"), failed("b")]),
    "a blocked run between does not make a repeat either",
  ).toBe(null);
  expect(stopReason([failed("a"), blocked("a"), failed("a")]), "nor clear one").toBe("the same error twice in a row");
  expect(stopReason([blocked(), failed("a"), blocked(), blocked()])!).toMatch(
    /^3 failures of the environment, not of the agent/,
  );
  // An agent that calls every failure the environment's is still stopped: at most 3 + 3 failures in a window.
  expect(stopReason([failed("a"), failed("b"), blocked(), blocked()])).toBe(null);
  expect(stopReason([failed("a"), failed("b"), blocked(), blocked(), blocked()])).toBeTruthy();
  expect(stopReason([blocked(), blocked(), failed("a"), failed("b"), failed("c")])).toBeTruthy();
});

test("code spans in agent text pair as the Markdown parser pairs them, an escaped backtick included", () => {
  const codes = (n: DocNode) =>
    inlineOf(n)
      .filter((x) => x.marks?.some((m) => m.type === "code"))
      .map((x) => x.text);
  for (const s of ["say \\`a` and `b`", "``a`b`` c", "`a`` b` `c`", "\\``x``"]) {
    const md = doneComment("work", [{ criterion: "c", evidence: s }], null)!;
    expect(codes(fromMarkdown(md)), s).toStrictEqual(codes(fromMarkdown(s)));
  }
});

test("a done comment's longest form bounds every refusal it can quote", () => {
  const proof = [{ criterion: "c", evidence: "e" }];
  for (const unit of ["*", "\\", "<a", "&a;", "https://x ", "_ ", "`", "[x](mention:me)", "a"]) {
    const refused = unit.repeat(Math.ceil(1000 / unit.length));
    expect(
      doneComment("work", proof, "n", { moved: false, refused })!.length <= doneCommentMax("work", proof, "n"),
      unit,
    ).toBeTruthy();
  }
});
