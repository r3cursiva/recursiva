import { expect, test } from "bun:test";
import type { BundleIssue } from "@rsva/schema/bundle";
import { toNdjson } from "@rsva/schema/bundle";
import { generate } from "./generate.ts";

const issuesOf = (lines: ReturnType<typeof generate>) => lines.filter((l): l is BundleIssue => l.m === "Issue");
const count = <T>(xs: T[]) => {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
};

test("same seed gives the same bundle, another seed a different one", () => {
  expect(toNdjson(generate("sample", { seed: 7 }))).toBe(toNdjson(generate("sample", { seed: 7 })));
  expect(toNdjson(generate("sample", { seed: 7 }))).not.toBe(toNdjson(generate("sample", { seed: 8 })));
});

test("sample has the shape of our workspace", () => {
  const lines = generate("sample");
  const issues = issuesOf(lines);
  expect(issues.length).toBe(427);
  expect(lines.filter((l) => l.m === "Project").length).toBe(10);
  expect(lines.filter((l) => l.m === "State").length).toBe(70);
  expect(lines.filter((l) => l.m === "Label").length).toBe(40);
  const users = lines.filter((l) => l.m === "User");
  expect(users.map((u) => u.kind)).toStrictEqual(["human", "agent"]);

  // Label counts 0:46/1:198/2:164/3:7 per 415, scaled to 427.
  const labels = count(issues.map((i) => i.labels?.length ?? 0));
  expect([0, 1, 2, 3].map((n) => labels.get(n))).toStrictEqual([47, 204, 169, 7]);
  // Priorities high 134 / none 133 / low 89 / medium 53 / urgent 6 per 415.
  const prio = count<number>(issues.map((i) => i.priority));
  expect([2, 0, 4, 3, 1].map((n) => prio.get(n))).toStrictEqual([138, 137, 92, 54, 6]);

  const lengths = issues.map((i) => i.descriptionHtml!.length).sort((a, b) => a - b);
  const median = lengths[Math.floor(lengths.length / 2)]!;
  expect(median > 200 && median < 300, `median description ${median}`).toBeTruthy();
  expect(lengths.at(-1)! <= 3700, `max description ${lengths.at(-1)}`).toBeTruthy();
});

test("references point at objects in the bundle and numbers are unique per project", () => {
  const lines = generate("10k", { seed: 3 });
  const issues = issuesOf(lines);
  expect(issues.length).toBe(10_000);
  const exts = new Set(lines.map((l) => ("ext" in l ? l.ext : "")));
  const keys = new Set<string>();
  for (const i of issues) {
    for (const r of [i.project, i.state, ...(i.labels ?? []), ...(i.assignees ?? []), ...(i.parent ? [i.parent] : [])])
      expect(exts.has(r.ext), r.ext).toBeTruthy();
    expect(
      i.state.ext.startsWith(i.project.ext + "-") &&
        (i.labels ?? []).every((l) => l.ext.startsWith(i.project.ext + "-")),
    ).toBeTruthy();
    const k = `${i.project.ext}#${i.number}`;
    expect(!keys.has(k), k).toBeTruthy();
    keys.add(k);
  }
});
