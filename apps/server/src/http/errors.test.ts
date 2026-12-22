// A refusal's name (errors.ts): the status's reason phrase in snake_case, from a table that must match node:http's.
import { STATUS_CODES } from "node:http";
import { expect, test } from "bun:test";
import { errorAnswer } from "./errors.ts";
import { createLog } from "./log.ts";

const log = createLog({ level: "silent" });
const refusal = (status: number) =>
  (errorAnswer(Object.assign(new Error("no"), { statusCode: status }), log).body as { error: string }).error;

test("a thrown 4xx is named by its reason phrase, as node:http's STATUS_CODES spells it; 400 is invalid, 5xx internal", () => {
  for (let status = 401; status < 500; status++) {
    const phrase = STATUS_CODES[status];
    expect(refusal(status), String(status)).toBe(phrase ? phrase.toLowerCase().replace(/\W+/g, "_") : "error");
  }
  expect(refusal(400)).toBe("invalid");
  expect(refusal(503)).toBe("internal");
});
