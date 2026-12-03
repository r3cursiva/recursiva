import { expect, test } from "bun:test";
import {
  jaccard,
  OTHER_PROJECT,
  SHOWN,
  similarIssues,
  STRONG,
  trigramCodes,
  trigrams,
  type SimilarCandidate,
} from "../src/similar.ts";

let n = 0;
const issue = (title: string, over: Partial<SimilarCandidate> = {}): SimilarCandidate => ({
  id: `i${++n}`,
  title,
  projectId: "p1",
  stateId: "todo",
  archivedAt: null,
  deletedAt: null,
  ...over,
});
const group = (i: SimilarCandidate) =>
  i.stateId === "done" ? "completed" : i.stateId === "no" ? "cancelled" : "unstarted";
const scores = (probe: string, issues: SimilarCandidate[], opts = {}): [string, number][] =>
  similarIssues(probe, issues, group, opts).map((m) => [m.issue.title, Math.round(m.score * 100) / 100]);

test("trigrams are pg_trgm's: each word padded with two spaces before and one after, in lower case", () => {
  expect([...trigrams("Cat")].sort()).toStrictEqual(["  c", " ca", "at ", "cat"]);
  expect([...trigrams("a-b")].sort()).toStrictEqual(["  a", "  b", " a ", " b "]);
  expect(trigrams("--- !!!").size).toBe(0);
  // A letter outside the BMP is one character.
  expect([...trigrams("𝒜")].sort()).toStrictEqual(["  𝒜", " 𝒜 "]);
});

test("jaccard: |A ∩ B| / |A ∪ B|, 0 for an empty side", () => {
  expect(jaccard(trigramCodes("cat"), trigramCodes("cat"))).toBe(1);
  expect(jaccard(trigramCodes("cat"), trigramCodes("dog"))).toBe(0);
  expect(jaccard(trigramCodes(""), trigramCodes("cat"))).toBe(0);
  expect(jaccard(Uint32Array.of(1, 2, 3), Uint32Array.of(2, 3, 4))).toBe(0.5);
});

test("trigram codes: one per distinct trigram, sorted", () => {
  const c = trigramCodes("Cat cat at");
  expect(c.length).toBe(trigrams("Cat cat at").size);
  expect([...c]).toStrictEqual([...c].sort((x, y) => x - y));
});

test("an exact title scores 1, reordered words and another case too", () => {
  const pool = [issue("Fix the login redirect"), issue("Update the billing page")];
  expect(scores("Fix the login redirect", pool)).toStrictEqual([["Fix the login redirect", 1]]);
  expect(scores("redirect login the fix", pool)).toStrictEqual([["Fix the login redirect", 1]]);
  expect(scores("FIX THE LOGIN REDIRECT", pool)).toStrictEqual([["Fix the login redirect", 1]]);
});

test("a typo costs a few trigrams, a different subject scores nothing", () => {
  const pool = [
    issue("Notifications: reply by email posts a comment"),
    issue("Resize the list and issue columns with the mouse"),
  ];
  const [typo] = similarIssues("Notificatons: reply by emial posts a comment", pool, group);
  expect(typo!.issue.title).toBe("Notifications: reply by email posts a comment");
  expect(typo!.score >= SHOWN && typo!.score < 1, String(typo!.score)).toBeTruthy();
  expect(scores("Rotate the Caddy access logs weekly", pool)).toStrictEqual([]);
});

test("Cyrillic and digits take part; punctuation and key-like words only split", () => {
  const pool = [issue("Бэкап почты на NAS1 не завершился"), issue("PLNR-12 backup of mail")];
  expect(scores("бэкап ПОЧТЫ на nas1 не завершился", pool)).toStrictEqual([["Бэкап почты на NAS1 не завершился", 1]]);
  expect(scores("backup of mail PLNR 12", pool)).toStrictEqual([["PLNR-12 backup of mail", 1]]);
});

test("the shown floor and the strong threshold: a near-duplicate is strong, a related title is only shown", () => {
  const original = issue("perf:net fails main at random: issue page, warm sits at the budget on CI");
  const near = scores("perf:net fails main at random: issue page warm sits at the budget on CI", [original]);
  expect(near[0]![1] >= STRONG, String(near[0]![1])).toBeTruthy();
  const related = similarIssues(
    "perf:net fails on main: kept activity, first fill over the baseline",
    [original],
    group,
    { floor: 0 },
  )[0]!;
  expect(related.score < STRONG).toBeTruthy();
});

test("closed, archived and deleted issues never match", () => {
  const title = "Same words everywhere";
  const pool = [
    issue(title),
    issue(title, { stateId: "done" }),
    issue(title, { stateId: "no" }),
    issue(title, { archivedAt: "2026-11-01 00:00:00+00" }),
    issue(title, { deletedAt: "2026-11-01 00:00:00+00" }),
  ];
  const found = similarIssues(title, pool, group);
  expect(found.map((m) => m.issue.id)).toStrictEqual([pool[0]!.id]);
});

test("the issue itself is not its own match", () => {
  const a = issue("Delegate an issue to an agent from the UI");
  const b = issue("Delegate an issue to an agent from the UI, with its state");
  expect(similarIssues(a.title, [a, b], group, { exclude: a.id }).map((m) => m.issue.id)).toStrictEqual([b.id]);
});

test("best first, at most `limit`, nothing under the floor", () => {
  const pool = [
    issue("Sign-in code by email"),
    issue("Sign-in code by email is slow"),
    issue("Sign-in code"),
    issue("Sign-in"),
    issue("Billing"),
  ];
  const found = similarIssues("Sign-in code by email", pool, group, { limit: 2 });
  expect(found.map((m) => m.issue.title)).toStrictEqual(["Sign-in code by email", "Sign-in code by email is slow"]);
  expect(found[0]!.score >= found[1]!.score).toBeTruthy();
  expect(similarIssues("Sign-in code by email", pool, group, { floor: 0.99 }).length).toBe(1);
});

test("a candidate in another project counts at OTHER_PROJECT of its score: per-site twins stay under STRONG", () => {
  const title = "Check whether upload files are served by Next as static files";
  const mine = issue(title);
  const other = issue(title, { projectId: "p2" });
  const found = similarIssues(title, [other, mine], group, { projectId: "p1" });
  expect(found.map((m) => [m.issue.id, m.score])).toStrictEqual([
    [mine.id, 1],
    [other.id, OTHER_PROJECT],
  ]);
  // The twin of another site: the same sentence with one word changed scores about 0.86 raw, under STRONG there.
  const twin = issue("Check whether upload files are served by Express as static files", { projectId: "p2" });
  const raw = similarIssues(title, [twin], group)[0]!.score;
  expect(raw > STRONG && raw * OTHER_PROJECT < STRONG, String(raw)).toBeTruthy();
  expect(similarIssues(title, [twin], group, { projectId: "p1" })[0]!.score >= SHOWN).toBeTruthy();
  // Without a project every candidate counts in full.
  expect(similarIssues(title, [other], group)[0]!.score).toBe(1);
});
