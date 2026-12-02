import { expect, test } from "bun:test";
import { branchName } from "@rsva/schema/models";
import { branchKeys, commitKeys, commitsKeys, pullKeys, textKeys } from "./refs.ts";

const pr = (over: Partial<Parameters<typeof pullKeys>[0]>) =>
  Object.fromEntries(pullKeys({ head: "topic", title: "", body: "", commits: {}, ...over }));

test("a key touches no other letter or digit", () => {
  expect([...textKeys("LAS-1 (OPTO-22), xLAS-3 LAS-4a LAS-0 sha-256").keys()]).toStrictEqual(["LAS-1", "OPTO-22"]);
});

test("branches match in any case, text only in upper case", () => {
  expect(branchKeys("robin/las-123-fix-opto-7")).toStrictEqual(["LAS-123", "OPTO-7"]);
  expect(textKeys("see utf-8 and las-1").size).toBe(0);
});

test("closing words take a list, linking words win", () => {
  expect(Object.fromEntries(textKeys("Fixes A-1, A-2 and B-3. **Closes**: C-4. Part of D-5. E-6"))).toStrictEqual({
    "A-1": "closing",
    "A-2": "closing",
    "B-3": "closing",
    "C-4": "closing",
    "D-5": "linking",
    "E-6": "bare",
  });
  expect(textKeys("Fixes A-1\nRefs A-1").get("A-1")).toBe("linking");
  expect(textKeys("REFS: A-1").get("A-1")).toBe("linking");
});

test("a commit closes only with a closing word", () => {
  expect(Object.fromEntries(commitKeys("Resolve A-1, mention B-2\n\nRefs C-3"))).toStrictEqual({
    "A-1": true,
    "B-2": false,
    "C-3": false,
  });
  expect(commitsKeys(["A-1 start", "Fixes A-1", "Refs B-2"])).toStrictEqual({ "A-1": true, "B-2": false });
});

test("a pull request: the rules in order", () => {
  expect(pr({ head: "a-1-x" })).toStrictEqual({ "A-1": true });
  expect(pr({ title: "A-1 Rotate keys" })).toStrictEqual({ "A-1": true });
  expect(pr({ body: "Fixes A-1" })).toStrictEqual({ "A-1": true });
  expect(pr({ commits: { "A-1": true } })).toStrictEqual({ "A-1": true });
  expect(pr({ body: "about A-1" })).toStrictEqual({ "A-1": false });
  expect(pr({ commits: { "A-1": false } })).toStrictEqual({ "A-1": false });
  // "Refs" outweighs the branch: the author said this one does not close it.
  expect(pr({ head: "a-1-x", body: "Refs A-1" })).toStrictEqual({ "A-1": false });
  expect(pr({ title: "Refs A-1", body: "Fixes A-1" })).toStrictEqual({ "A-1": false });
});

test("a pasted list stops at fifty references", () => {
  const body = Array.from({ length: 80 }, (_, i) => `A-${i + 1}`).join(" ");
  expect(pullKeys({ head: "x", title: "", body, commits: {} }).size).toBe(50);
});

test("a revert links and closes nothing", () => {
  expect(pr({ head: "revert-44-a-1-x", title: 'Revert "A-1 x"' })).toStrictEqual({ "A-1": false });
  expect(pr({ title: 'Revert "Fixes A-1"', body: "Fixes A-1" })).toStrictEqual({ "A-1": false });
  expect(Object.fromEntries(commitKeys('Revert "Fixes A-1"\n\nThis reverts commit abc.'))).toStrictEqual({
    "A-1": false,
  });
});

test("a branch name: the key, then the title; Cyrillic reads, length is bounded", () => {
  expect(branchName("INFRA-246", "Rotate restic repository keys")).toBe("infra-246-rotate-restic-repository-keys");
  expect(branchName("LAS-1", "Краткое название: ёж и щука")).toBe("las-1-kratkoe-nazvanie-yozh-i-shchuka");
  expect(branchName("A-1", "!!!")).toBe("a-1");
  const long = branchName("PLNR-96", "GitHub App in the planner: replace the integration in a Plane server");
  expect(long.length <= 60 && !long.endsWith("-")).toBeTruthy();
  expect(branchName("A-1", "x".repeat(100)).length).toBe(60);
});

test("a branch name carries no other issue's key: it would close that issue on merge", () => {
  const name = branchName("LAS-50", "Follow-up to OPTO-12 for A-3");
  expect(name).toBe("las-50-follow-up-to-for");
  expect(branchKeys(name)).toStrictEqual(["LAS-50"]);
});
