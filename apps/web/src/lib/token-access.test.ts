import { expect, test } from "bun:test";
import { accessReady, changeScope, startAccess } from "./token-access.ts";

const agent = { role: "member", rights: ["labels.write"] } as const;

test("Write to Custom keeps every row Write reached: a save narrows nothing", () => {
  expect(changeScope({ scope: "write" }, "custom", agent)).toStrictEqual({
    scope: "custom",
    grants: ["issues.write", "comments.write", "cycles.write", "views.write", "labels.write"],
  });
  expect(changeScope({ scope: "read" }, "custom", agent), "from Read: nothing yet").toStrictEqual({
    scope: "custom",
    grants: [],
  });
  expect(changeScope({ scope: "custom", grants: ["labels.write"] }, "custom", agent)).toStrictEqual({
    scope: "custom",
    grants: ["labels.write"],
  });
  expect(changeScope({ scope: "custom", grants: ["labels.write"] }, "write", agent)).toStrictEqual({ scope: "write" });
  expect(accessReady(changeScope({ scope: "read" }, "custom", agent))).toBe(false);
});

test("the dialog starts from what the token can change now", () => {
  expect(startAccess({ scope: "write", grants: [] }, agent)).toStrictEqual({ scope: "write" });
  // Labels closed to members: the stored grant is held back, so the dialog starts it at Read.
  expect(
    startAccess({ scope: "custom", grants: ["issues.write", "labels.write"] }, { role: "member", rights: [] }),
  ).toStrictEqual({ scope: "custom", grants: ["issues.write"] });
  expect(startAccess({ scope: "custom", grants: ["issues.write"] }, null)).toStrictEqual({
    scope: "custom",
    grants: [],
  });
});
