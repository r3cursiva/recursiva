// Compression for responses built per request (snapshot, descriptions, the agent API). Static files are precompressed
// (static.ts).
// brotli 5: on our snapshot it is within 1% of brotli 9 at half the CPU; brotli 11 is 16% smaller but 70x slower
// (docs/research/snapshot-2026-10-27.md). Brotli is node:zlib's: Bun has no brotli function of its own.
import { promisify } from "node:util";
import { brotliCompress, brotliCompressSync, constants, gzip } from "node:zlib";

export type Encoding = "br" | "gzip" | null;

/** The encodings a client accepts: names lower-cased, those with q=0 left out. */
export function parseAcceptEncoding(header: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    if (params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p))) continue;
    out.add(name.toLowerCase());
  }
  return out;
}

export function pickEncoding(accept: string | undefined): Encoding {
  const accepted = parseAcceptEncoding(accept);
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return null;
}

const BR = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };

/**
 * A brotli body for a client that does not take brotli: decompressed as a stream, and gzipped if it takes that. The web
 * streams work in steps of 64 KiB (Bun's highWaterMark), so even a large snapshot holds the event loop for about a
 * millisecond at a time.
 */
export function fromBrotli(body: Uint8Array, enc: Exclude<Encoding, "br">): ReadableStream<Uint8Array> {
  const plain = new Blob([body]).stream().pipeThrough(new DecompressionStream("brotli"));
  return enc === "gzip" ? plain.pipeThrough(new CompressionStream("gzip", { level: 6 })) : plain;
}

const brotliOffLoop = promisify(brotliCompress);
const gzipOffLoop = promisify(gzip);

/**
 * From this size a body is compressed on libuv's thread pool instead of the event loop. Measured on a copy of our
 * workspace (2026-12-03): brotli 5 took 4.5 ms of the loop for POST /sync/feeds (1 MB, 10-18 ms in all) and 7.5 ms at
 * 23k issues (2.5 MB); 86 KB took 0.1 ms, less than the hop to another thread.
 */
const OFF_LOOP_FROM = 64 * 1024;

/**
 * A body over 1 KB in the encoding asked for; a smaller one gains less than its headers cost. gzip is for clients that do
 * not ask for brotli. The one compression path for JSON built per request: http/reply.ts `finish`.
 */
export async function compressBody(body: string, enc: Encoding): Promise<Uint8Array | string> {
  if (!enc || body.length <= 1024) return body;
  if (body.length < OFF_LOOP_FROM)
    return enc === "br" ? brotliCompressSync(body, BR) : Bun.gzipSync(body, { level: 6 });
  return enc === "br" ? brotliOffLoop(body, BR) : gzipOffLoop(body, { level: 6 });
}
