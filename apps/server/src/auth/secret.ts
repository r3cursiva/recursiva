// Random secrets and the hashes stored in their place.
import { timingSafeEqual } from "node:crypto";

/** Random bytes as base64url; 32 by default: 256 bits, nothing to guess. */
export const randomSecret = (bytes = 32): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

export const sha256 = (s: string | Buffer): string => Bun.CryptoHasher.hash("sha256", s, "base64url");

/** Constant-time comparison of two byte strings of any length (node:crypto's: Bun has none of its own). */
export const sameBytes = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && timingSafeEqual(x, y);

/** Constant-time comparison of two strings of any length. */
export const sameSecret = (a: string, b: string): boolean => sameBytes(Buffer.from(a), Buffer.from(b));
