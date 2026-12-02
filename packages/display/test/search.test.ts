import { expect, test } from "bun:test";
import { buildIndex, byKey, search } from "../src/search.ts";

const issues = [
  { key: "INFRA-12", title: "Rotate the backup key" },
  { key: "INFRA-1", title: "Caddy: rate-limit the login route" },
  { key: "LAS-3", title: "Backup of uploads" },
  { key: "LAS-4", title: "Review caddy logs for INFRA-1 probes" },
];
const docs = buildIndex(
  issues,
  (i) => i.key,
  (i) => i.title,
);
const keys = (q: string) => search(docs, q).map((i) => i.key);

test("exact key first, then key prefix, then title matches", () => {
  expect(keys("infra-1")).toStrictEqual(["INFRA-1", "INFRA-12", "LAS-4"]);
});

test("title start beats a word start beats anywhere", () => {
  expect(keys("backup")).toStrictEqual(["LAS-3", "INFRA-12"]);
  expect(keys("cad")).toStrictEqual(["INFRA-1", "LAS-4"]);
});

test("every word must match; empty query finds nothing", () => {
  expect(keys("caddy logs")).toStrictEqual(["LAS-4"]);
  expect(keys("  ")).toStrictEqual([]);
  expect(keys("nothing like this")).toStrictEqual([]);
});

test("a word starts after any character that is not a letter or a digit, not only a space (RSVA-430)", () => {
  const q = buildIndex(
    [
      { key: "Q-1", title: "Dispatch queue: project:PLNR order:due" },
      { key: "Q-2", title: "Reorder projects" },
    ],
    (i) => i.key,
    (i) => i.title,
  );
  expect(search(q, "plnr").map((i) => i.key)).toStrictEqual(["Q-1"]);
  expect(search(q, "order").map((i) => i.key)).toStrictEqual(["Q-1", "Q-2"]);
});

test("limit", () => {
  expect(search(docs, "a", 2).length).toBe(2);
});

test("byKey: the exact key, then keys starting with the query when asked; never a title", () => {
  const projects = buildIndex(
    [
      { key: "PLANE", name: "Plane fork" },
      { key: "PLNR", name: "recursiva" },
      { key: "INFRA", name: "Plnr infrastructure" },
    ],
    (p) => p.key,
    (p) => p.name,
  );
  const at = (q: string, prefix: boolean) => byKey(projects, q, prefix).map((p) => p.key);
  expect(at("plnr", false)).toStrictEqual(["PLNR"]);
  expect(at(" PLNR ", true)).toStrictEqual(["PLNR"]);
  expect(at("pl", true)).toStrictEqual(["PLANE", "PLNR"]);
  expect(at("pl", false)).toStrictEqual([]);
  expect(at("pl nr", true)).toStrictEqual([]);
  expect(byKey(docs, "infra-1", false).map((i) => i.key)).toStrictEqual(["INFRA-1"]);
});
