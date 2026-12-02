import { expect, test } from "bun:test";
import { parseNdjson, toNdjson } from "../src/bundle.ts";

test("NDJSON: one object per line, a newline after the last; parsing skips empty lines and gives the objects back", () => {
  const lines = [
    { m: "Bundle", version: 1 },
    { m: "User", ext: "u1", name: "Line\nbreak" },
  ];
  const text = toNdjson(lines);
  expect(text).toBe('{"m":"Bundle","version":1}\n{"m":"User","ext":"u1","name":"Line\\nbreak"}\n');
  expect(parseNdjson(text)).toStrictEqual(lines);
  expect(parseNdjson(`\n${text}\n`)).toStrictEqual(lines);
  expect(parseNdjson("")).toStrictEqual([]);
});
