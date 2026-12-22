import { expect, test } from "bun:test";
import { asksViewer, toTriage } from "../src/my-work.ts";

test("what waits on the viewer asks them something; a proposal is to triage, never both", () => {
  const rows = [
    { group: "wait", ask: "review" },
    { group: "wait", ask: "reply" },
    { group: "wait", ask: "mention" },
    { group: "wait", ask: "proposed" },
    { group: "doing" },
  ] as const;
  expect(rows.map((x) => asksViewer(x))).toStrictEqual([true, true, true, false, false]);
  expect(rows.map((x) => toTriage(x))).toStrictEqual([false, false, false, true, false]);
});
