import { expect, test } from "bun:test";
import { pickVariant, type StaticFile } from "./static.ts";

const file: StaticFile = {
  type: "text/javascript",
  etag: '"x"',
  cacheControl: "no-cache",
  variants: [
    { encoding: "br", body: Buffer.alloc(10) },
    { encoding: "zstd", body: Buffer.alloc(12) },
    { encoding: "gzip", body: Buffer.alloc(14) },
    { encoding: null, body: Buffer.alloc(40) },
  ],
};

test("serves the smallest accepted variant", () => {
  expect(pickVariant(file, "gzip, deflate, br, zstd").encoding).toBe("br");
  expect(pickVariant(file, "gzip, zstd").encoding).toBe("zstd");
  expect(pickVariant(file, "gzip").encoding).toBe("gzip");
});

test("no Accept-Encoding or q=0 means uncompressed", () => {
  expect(pickVariant(file, undefined).encoding).toBe(null);
  expect(pickVariant(file, "br;q=0, gzip;q=0.0").encoding).toBe(null);
});
