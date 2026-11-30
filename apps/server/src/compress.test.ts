import { expect, test } from "bun:test";
import { pickEncoding } from "./compress.ts";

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
