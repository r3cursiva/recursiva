// The hashes stored in place of secrets (secret.ts) must not change: every session, token and code in the database is
// found by them. node:crypto computed them before Bun.CryptoHasher (RSVA-654).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { randomSecret, sameBytes, sameSecret, sha256 } from "./secret.ts";

test("sha256 is node:crypto's base64url SHA-256 of the text or bytes; randomSecret is base64url of its bytes", () => {
  for (const s of ["", "rsva_abc", "ключ — ü", randomSecret()]) assert.equal(sha256(s), createHash("sha256").update(s).digest("base64url"), s);
  const bytes = Buffer.from([0, 255, 1, 254]);
  assert.equal(sha256(bytes), createHash("sha256").update(bytes).digest("base64url"));
  assert.match(randomSecret(), /^[\w-]{43}$/);
  assert.match(randomSecret(9), /^[\w-]{12}$/);
  assert.notEqual(randomSecret(), randomSecret());
});

test("sameSecret and sameBytes: equal only with the same length and content", () => {
  assert.ok(sameSecret("abc", "abc"));
  assert.ok(!sameSecret("abc", "abd"));
  assert.ok(!sameSecret("abc", "abcd"));
  assert.ok(sameBytes(new Uint8Array([1, 2]), Buffer.from([1, 2])));
  assert.ok(!sameBytes(new Uint8Array([1, 2]), new Uint8Array([1])));
});
