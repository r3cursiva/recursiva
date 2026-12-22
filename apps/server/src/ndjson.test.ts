import { expect, test } from "bun:test";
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
  for (let cut = 0; cut <= bytes.length; cut++)
    expect(await readNdjson(streamOf(bytes, [cut])), `cut at ${cut}`).toStrictEqual(want);
  expect(await readNdjson(streamOf(bytes, [...bytes.keys()].slice(1))), "a byte per chunk").toStrictEqual(want);
  expect(await read("")).toStrictEqual([]);
});

test("a bad line or a last line cut short fails the whole read, as parseNdjson did", async () => {
  await expect(read('{"a":1}\n{bad}\n{"c":3}\n')).rejects.toThrow(/not NDJSON after byte 7/);
  await expect(read('{"a":1}\n{"b":')).rejects.toThrow(/not NDJSON/);
  await expect(read('{"a":1}{"b":2}\n')).rejects.toThrow(/not NDJSON/);
});
