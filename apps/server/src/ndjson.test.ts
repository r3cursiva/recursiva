import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseNdjson } from "@rsva/schema/bundle";
import { readNdjson } from "./ndjson.ts";

/** A stream of `bytes` cut at `cuts`. */
function streamOf(bytes: Uint8Array, cuts: number[] = []): ReadableStream<Uint8Array> {
  const at = [0, ...cuts, bytes.length];
  return new ReadableStream({
    start(c) {
      for (let i = 1; i < at.length; i++) c.enqueue(bytes.subarray(at[i - 1], at[i]));
      c.close();
    },
  });
}

const read = (text: string, cuts?: number[]) => readNdjson(streamOf(new TextEncoder().encode(text), cuts));

test("reads what parseNdjson reads, wherever the chunks are cut, inside a number or a UTF-8 character too", async () => {
  const text = '{"m":"Bundle","n":12345}\n\n{"m":"Issue","title":"Привет — ✓"}\r\n[1,2]\n{"last":true}';
  const bytes = new TextEncoder().encode(text);
  const want = parseNdjson(text);
  for (let cut = 0; cut <= bytes.length; cut++) assert.deepEqual(await readNdjson(streamOf(bytes, [cut])), want, `cut at ${cut}`);
  assert.deepEqual(await readNdjson(streamOf(bytes, [...bytes.keys()].slice(1))), want, "a byte per chunk");
  assert.deepEqual(await read(""), []);
});

test("a bad line or a last line cut short fails the whole read, as parseNdjson did", async () => {
  await assert.rejects(read('{"a":1}\n{bad}\n{"c":3}\n'), /not NDJSON after byte 7/);
  await assert.rejects(read('{"a":1}\n{"b":'), /not NDJSON/);
  await assert.rejects(read('{"a":1}{"b":2}\n'), /not NDJSON/);
});
