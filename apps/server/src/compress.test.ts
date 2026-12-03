import { expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { compressBody, pickEncoding } from "./compress.ts";

test("pickEncoding: brotli over gzip, q=0 means not accepted (PLNR-409)", () => {
  expect(pickEncoding("gzip, deflate, br")).toBe("br");
  expect(pickEncoding("gzip, deflate")).toBe("gzip");
  expect(pickEncoding("br;q=0, gzip")).toBe("gzip");
  expect(pickEncoding("br;q=0")).toBe(null);
  expect(pickEncoding("br;q=0.0, gzip;q=0")).toBe(null);
  expect(pickEncoding("BR;q=0.5")).toBe("br");
  expect(pickEncoding("identity")).toBe(null);
  expect(pickEncoding(undefined)).toBe(null);
});

test("a large body is compressed off the event loop: other work runs meanwhile, and the bytes decompress to the body", async () => {
  // 4 MB of JSON-like text: about 18 ms of brotli 5, which held every other request when it ran on the loop.
  const body = JSON.stringify(
    Array.from({ length: 40_000 }, (_, i) => ({ id: i, title: `Issue number ${i} of the feed`, at: i * 7919 })),
  );
  for (const enc of ["br", "gzip"] as const) {
    let ran = false;
    setImmediate(() => (ran = true));
    const packed = await compressBody(body, enc);
    expect(ran, enc).toBe(true);
    const plain = enc === "br" ? brotliDecompressSync(packed) : gunzipSync(packed);
    expect(new TextDecoder().decode(plain)).toBe(body);
  }
  // A small one stays a string, sent as is.
  expect(await compressBody("{}", "br")).toBe("{}");
});
