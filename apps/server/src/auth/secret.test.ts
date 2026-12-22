// The hashes stored in place of secrets (secret.ts) must not change: every session, token and code in the database is
// found by them. node:crypto computed them before Bun.CryptoHasher (RSVA-654).
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { randomSecret, sameBytes, sameSecret, sha256 } from "./secret.ts";

test("sha256 is node:crypto's base64url SHA-256 of the text or bytes; randomSecret is base64url of its bytes", () => {
  for (const s of ["", "rsva_abc", "ключ — ü", randomSecret()])
    expect(sha256(s), s).toBe(createHash("sha256").update(s).digest("base64url"));
  const bytes = Buffer.from([0, 255, 1, 254]);
  expect(sha256(bytes)).toBe(createHash("sha256").update(bytes).digest("base64url"));
  expect(randomSecret()).toMatch(/^[\w-]{43}$/);
  expect(randomSecret(9)).toMatch(/^[\w-]{12}$/);
  expect(randomSecret()).not.toBe(randomSecret());
});

test("sameSecret and sameBytes: equal only with the same length and content", () => {
  expect(sameSecret("abc", "abc")).toBeTruthy();
  expect(!sameSecret("abc", "abd")).toBeTruthy();
  expect(!sameSecret("abc", "abcd")).toBeTruthy();
  expect(sameBytes(new Uint8Array([1, 2]), Buffer.from([1, 2]))).toBeTruthy();
  expect(!sameBytes(new Uint8Array([1, 2]), new Uint8Array([1]))).toBeTruthy();
});
