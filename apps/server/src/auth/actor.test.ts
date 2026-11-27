// The cookies actor.ts sets and reads, attribute by attribute: Bun.Cookie writes them and Bun.CookieMap reads them
// (RSVA-654), and neither may loosen what the hand-written ones did.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { clearedCookies, deviceCookie, deviceToken, sessionCookies } from "./actor.ts";
import { DEVICE_MS } from "./devices.ts";
import { MAX_MS } from "./sessions.ts";

/** A Set-Cookie value as its name=value and the set of its attributes, order aside. */
function parts(setCookie: string): { pair: string; attrs: Set<string> } {
  const [pair, ...attrs] = setCookie.split("; ");
  return { pair: pair!, attrs: new Set(attrs) };
}

const far = () => new Date(Date.now() + 2 * MAX_MS);
const maxAge = `Max-Age=${MAX_MS / 1000}`;

test("on https the session and device cookies are __Host-: Secure, HttpOnly, whole site, no Domain or Expires", () => {
  const [sid, marker] = sessionCookies("tok", far(), "https://app.example.com").map(parts);
  assert.deepEqual(sid, { pair: "__Host-rsva_sid=tok", attrs: new Set(["Path=/", maxAge, "Secure", "HttpOnly", "SameSite=Lax"]) });
  // The marker the page reads: everything but HttpOnly.
  assert.deepEqual(marker, { pair: "rsva_in=1", attrs: new Set(["Path=/", maxAge, "Secure", "SameSite=Lax"]) });
  assert.deepEqual(parts(deviceCookie("dev", "https://app.example.com")), {
    pair: "__Host-rsva_device=dev",
    attrs: new Set(["Path=/", `Max-Age=${DEVICE_MS / 1000}`, "Secure", "HttpOnly", "SameSite=Lax"]),
  });
});

test("on plain http the cookies drop Secure and the prefix, nothing else", () => {
  const [sid, marker] = sessionCookies("tok", far(), "http://127.0.0.1:5173").map(parts);
  assert.deepEqual(sid, { pair: "rsva_sid=tok", attrs: new Set(["Path=/", maxAge, "HttpOnly", "SameSite=Lax"]) });
  assert.deepEqual(marker, { pair: "rsva_in=1", attrs: new Set(["Path=/", maxAge, "SameSite=Lax"]) });
});

test("signing out clears both session variants and the marker with Max-Age=0; the device cookie stays", () => {
  assert.deepEqual(clearedCookies("https://app.example.com").map(parts), [
    { pair: "__Host-rsva_sid=", attrs: new Set(["Path=/", "Max-Age=0", "Secure", "HttpOnly", "SameSite=Lax"]) },
    { pair: "rsva_sid=", attrs: new Set(["Path=/", "Max-Age=0", "HttpOnly", "SameSite=Lax"]) },
    { pair: "rsva_in=", attrs: new Set(["Path=/", "Max-Age=0", "Secure", "SameSite=Lax"]) },
  ]);
});

test("reading: the __Host- cookie wins in any order, the first of duplicates wins, an empty first one is not skipped", () => {
  const read = (cookie: string) => deviceToken({ cookie });
  assert.equal(read("rsva_device=plain; __Host-rsva_device=host"), "host");
  assert.equal(read("rsva_device=first; rsva_device=second"), "first");
  assert.equal(read("rsva_device=; rsva_device=second"), undefined);
  assert.equal(read("__Host-rsva_device=; rsva_device=plain"), "plain");
  assert.equal(read(" rsva_device = spaced ;x=1"), "spaced");
  assert.equal(read("Rsva_device=case; rsva_device"), undefined);
  assert.equal(deviceToken({}), undefined);
});
