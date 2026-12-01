import { expect, test } from "bun:test";
import { ISSUE_KEY, branchName, issueKey, issuePath, parseIssueKey, projectsByKey } from "../src/models.ts";

test("an issue key parses in any case, to the project key in upper case", () => {
  expect(parseIssueKey("PLNR-27")).toStrictEqual({ projectKey: "PLNR", number: 27 });
  expect(parseIssueKey("plnr-27")).toStrictEqual({ projectKey: "PLNR", number: 27 });
  expect(parseIssueKey("Infra2-3")).toStrictEqual({ projectKey: "INFRA2", number: 3 });
  expect(issueKey("PLNR", 27)).toBe("PLNR-27");
});

test("an issue key's number goes up to what an int4 column holds", () => {
  expect(parseIssueKey("LAS-2147483647")).toStrictEqual({ projectKey: "LAS", number: 2147483647 });
  for (const s of ["LAS-2147483648", "LAS-9999999999", "LAS-12345678901", "LAS-0", "LAS-027"])
    expect(parseIssueKey(s), s).toBe(null);
});

test("only a whole key parses: a project key as PROJECT_KEY has it, one dash, a number", () => {
  expect(parseIssueKey("ABCDEFGHIJKL-1")).toStrictEqual({ projectKey: "ABCDEFGHIJKL", number: 1 });
  for (const s of [
    "ABCDEFGHIJKLM-1",
    "2PLNR-1",
    "PLNR-1-2",
    "PLNR_X-1",
    "PLNR-",
    "-1",
    "PLNR 1",
    " PLNR-1",
    "PLNR-1 ",
    "a/PLNR-1",
    "PLNR-1x",
    "",
  ])
    expect(parseIssueKey(s), JSON.stringify(s)).toBe(null);
  // The source is for larger patterns: a branch name builds on it.
  expect(new RegExp(`^${ISSUE_KEY}$`).test("PLNR-27")).toBe(true);
  expect(branchName("PLNR-414", "Follow-up to opto-12 and plnr-9")).toBe("plnr-414-follow-up-to-and");
});

test("an issue's path is its workspace and key", () => {
  expect(issuePath("arsen", "PLNR-27")).toBe("/arsen/browse/PLNR-27");
});

test("projects by key: a former key finds its project, a current key wins", () => {
  const a = { key: "NEW", formerKeys: ["OLD"] };
  const b = { key: "OLD2", formerKeys: [] };
  const byKey = projectsByKey([a, b]);
  expect(byKey.get("NEW")).toBe(a);
  expect(byKey.get("OLD")).toBe(a);
  expect(byKey.get("OLD2")).toBe(b);
  expect(
    projectsByKey([
      { key: "X", formerKeys: [] },
      { key: "Y", formerKeys: ["X"] },
    ]).get("X")?.key,
  ).toBe("X");
});
