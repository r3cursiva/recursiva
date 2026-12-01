import { expect, test } from "bun:test";
import type { GithubEvent, GithubLink } from "@rsva/schema/models";
import { checksName, githubWords, pullLive } from "@rsva/display/github";
import { githubRows, pullLabel, pullRef } from "./github.ts";

const link = (over: Partial<GithubLink>): GithubLink => ({
  id: "x",
  issueId: "i",
  kind: "pull",
  repo: "acme/infra",
  number: 1,
  sha: null,
  title: "T",
  state: "open",
  head: "h",
  base: "main",
  review: null,
  checks: null,
  failing: 0,
  author: "a",
  authorBot: false,
  at: "2026-10-30T10:00:00Z",
  closing: true,
  ...over,
});

test("pull requests go by state, the latest first; commits newest first, apart", () => {
  const rows = githubRows([
    link({ id: "closed", state: "closed", at: "2026-10-31T10:00:00Z" }),
    link({ id: "merged", state: "merged" }),
    link({ id: "open old", at: "2026-10-29T10:00:00Z" }),
    link({ id: "c old", kind: "commit", state: null, at: "2026-10-29T10:00:00Z" }),
    link({ id: "draft", state: "draft" }),
    link({ id: "open new" }),
    link({ id: "c new", kind: "commit", state: null }),
  ]);
  expect(rows.pulls.map((l) => l.id)).toStrictEqual(["open new", "open old", "draft", "merged", "closed"]);
  expect(rows.commits.map((l) => l.id)).toStrictEqual(["c new", "c old"]);
});

test("a row's words", () => {
  expect(pullRef({ repo: "acme/obase", number: 57 })).toBe("obase#57");
  expect(checksName("fail", 2)).toStrictEqual({ full: "2 checks failing", short: "2 failing" });
  expect(checksName("fail", 1)).toStrictEqual({ full: "1 check failing", short: "1 failing" });
  expect(checksName("pass", 0)).toStrictEqual({ full: "Checks passing", short: "Passing" });
});

const event = (over: Partial<GithubEvent>): GithubEvent => ({
  verb: "merged",
  repo: "o/r",
  number: 1,
  sha: null,
  title: "T",
  state: "merged",
  by: "dan",
  closing: true,
  at: "2026-10-30T10:00:00Z",
  ...over,
});

test("a state move is GitHub's line, with what moved it", () => {
  expect(githubWords(event({ verb: "opened" }), true)).toStrictEqual({
    line: "moved",
    who: "GitHub",
    verb: "opened",
    stays: false,
  });
  expect(githubWords(event({ verb: "ready" }), true).verb).toBe("marked ready");
  expect(githubWords(event({ verb: "branch" }), true).verb).toBe("created");
  expect(githubWords(event({ verb: "pushed" }), true).verb).toBe("pushed");
  expect(githubWords(event({ closing: false }), true).stays).toBe(false);
});

test("a merge without a move names nobody first; only a Linked one says the state stays", () => {
  expect(githubWords(event({}), false)).toStrictEqual({ line: "merged", who: null, verb: "merged", stays: false });
  expect(githubWords(event({ closing: false }), false)).toStrictEqual({
    line: "merged",
    who: null,
    verb: "merged",
    stays: true,
  });
});

test("a commit without a move is its author's line", () => {
  expect(githubWords(event({ verb: "pushed", number: null, sha: "abc", state: null }), false)).toStrictEqual({
    line: "pushed",
    who: "dan",
    verb: "pushed",
    stays: false,
  });
});

test("a pull request is named by its number alone while every one shown is of one repository", () => {
  const a = link({ repo: "r3cursiva/recursiva", number: 387 });
  const b = link({ repo: "r3cursiva/infra", number: 5 });
  expect(pullLabel(a, [a, link({ repo: a.repo, number: 1 })])).toBe("#387");
  expect(pullLabel(a, [a, b])).toBe("recursiva#387");
});

test("a merged or closed pull request has no live checks or review to show, on any screen", () => {
  expect(pullLive("merged")).toBe(false);
  expect(pullLive("closed")).toBe(false);
  for (const state of ["open", "draft", null, undefined]) expect(pullLive(state)).toBe(true);
});
