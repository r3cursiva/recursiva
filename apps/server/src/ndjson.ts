// An NDJSON bundle read from a stream with Bun.JSONL (RSVA-654): the import holds the parsed lines, but never the
// whole file as one string next to them, nor that string split into lines (parseNdjson in packages/schema, which the
// browser and the perf tools keep).

const NEWLINE = 0x0a;

/**
 * The values of an NDJSON stream; blank lines are skipped. Any line that is not JSON, or a last line cut short, throws:
 * Bun.JSONL.parse would return the lines before it and drop the rest, and an import must not take half a bundle.
 */
export async function readNdjson<T = unknown>(stream: ReadableStream<Uint8Array>): Promise<T[]> {
  const out: T[] = [];
  // Bytes of the line that has not ended yet, and where the buffer starts in the stream: an error names the end of the
  // last good value.
  let rest: Uint8Array = new Uint8Array(0);
  let offset = 0;
  const take = (buf: Uint8Array, end: number) => {
    const r = Bun.JSONL.parseChunk(buf, 0, end);
    if (r.error || !r.done) throw new SyntaxError(`not NDJSON after byte ${offset + r.read}`);
    for (const v of r.values) out.push(v as T);
  };
  for await (const chunk of stream) {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    // Parsed up to the last newline only: a chunk can end inside a value that is itself JSON ("12" of "123"). A newline
    // byte never falls inside a UTF-8 character, so the cut is safe for any text.
    const end = buf.lastIndexOf(NEWLINE) + 1;
    if (end) take(buf, end);
    rest = buf.subarray(end);
    offset += end;
  }
  if (rest.length) take(rest, rest.length);
  return out;
}
