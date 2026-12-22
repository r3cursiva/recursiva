import { expect, test } from "bun:test";
import { welcomeLead } from "./welcome.ts";

test("Welcome leads with creating for a creator without invites, with the invites otherwise (RSVA-552)", () => {
  expect(welcomeLead(true, 0), "let in from the waitlist: nothing to join, one workspace to make").toBe("create");
  expect(welcomeLead(true, null), "while the invites load: most creators have none, no jump").toBe("create");
  expect(welcomeLead(true, 2), "invited too: the invites first, as today").toBe("invites");
  expect(welcomeLead(false, 0), "may not create: only the ways to join").toBe("invites");
  expect(welcomeLead(false, null)).toBe("invites");
});
