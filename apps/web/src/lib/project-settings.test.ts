import { expect, test } from "bun:test";
import type { Label, Project } from "@rsva/schema/models";
import { labelTree, positionAt } from "@rsva/schema/settings";
import { keyFrom, keyProblem } from "./project-settings.ts";

test("a dropped row lands between its neighbours, past the edges, or at 0 alone", () => {
  expect(positionAt([], 0)).toBe(0);
  expect(positionAt([1, 2, 3], 0)).toBe(0);
  expect(positionAt([1, 2, 3], 1)).toBe(1.5);
  expect(positionAt([1, 2, 3], 3)).toBe(4);
});

const project = (id: string, key: string, formerKeys: string[] = []) =>
  ({ id, key, name: `P ${key}`, formerKeys }) as unknown as Project;

test("a key must be well formed and free of other projects' keys and old keys", () => {
  const me = project("1", "WEB", ["SITE"]);
  const all = [me, project("2", "INFRA", ["OPS"])];
  expect(keyProblem("", me, all)).toBe("Enter a key");
  expect(keyProblem("9AB", me, all)).toBe("A letter, then up to 11 letters or digits");
  expect(keyProblem("INFRA", me, all)).toBe("P INFRA has this key");
  expect(keyProblem("OPS", me, all)).toBe("Old links of P INFRA use OPS");
  expect(keyProblem("SITE", me, all), "taking back its own old key").toBe(null);
  expect(keyProblem("WEB2", me, all)).toBe(null);
  expect(keyProblem("WEB", null, all), "a new project has no key of its own").toBe("P WEB has this key");
});

test("a key from a name: three letters from the first one, longer or numbered when taken", () => {
  expect(keyFrom("Engineering")).toBe("ENG");
  expect(keyFrom("Сайт компании")).toBe("SAY");
  expect(keyFrom("2026 roadmap")).toBe("ROA");
  expect(keyFrom("  !! ")).toBe("");
  const all = [project("1", "INF", ["INFR"]), project("2", "INFRA"), project("3", "OPS")];
  expect(keyFrom("Infrastructure", all), "INF, INFR and INFRA are taken, former keys too").toBe("INF2");
  expect(keyFrom("Opsgenie", all)).toBe("OPSG");
  expect(keyFrom("Ops", all), "a short name gets a number").toBe("OPS2");
});

const label = (id: string, position: number, parentId: string | null = null) =>
  ({ id, name: id, position, parentId }) as Label;

test("labels read parent first, then the labels inside it; an unknown parent counts as none", () => {
  const tree = labelTree([
    label("b", 2),
    label("a", 1),
    label("a2", 2, "a"),
    label("a1", 1, "a"),
    label("x", 0, "gone"),
  ]);
  expect(tree.map((t) => `${"-".repeat(t.depth)}${t.label.id}`)).toStrictEqual(["x", "a", "-a1", "-a2", "b"]);
});
