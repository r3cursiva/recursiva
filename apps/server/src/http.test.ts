// HTTP-level hardening (PLNR-32): error bodies, thrown refusals, NUL bytes, issue numbers, security headers, /healthz, request logs.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { buildApp } from "./app.ts";
import { serve, type Listening } from "./http/serve.ts";
import { guardConfig } from "./guard.ts";
import { contentSecurityPolicy, inlineScriptHashes, securityHeaders } from "./headers.ts";
import { HttpError, clientKey, redactUrl } from "./http.ts";
import type { StaticFile } from "./static.ts";
import { TxError } from "./sync/tx-error.ts";
import { asToken, asUser, importFixture, request, type Fixture } from "./test/helpers.ts";

const THEME = `\n      (() => { document.documentElement.classList.toggle("dark", true); })();\n    `;
const PAGE = `<!doctype html><html><head><script>${THEME}</script><script type="module" crossorigin src="/assets/index.js"></script></head><body></body></html>`;
const shell: StaticFile = {
  type: "text/html; charset=utf-8",
  etag: '"p"',
  cacheControl: "no-cache",
  variants: [{ encoding: null, body: Buffer.from(PAGE) }],
};
const files = new Map([["/index.html", shell]]);

let ws: Fixture;
let lines: string[] = [];
const app = buildApp({
  files,
  logLevel: "info",
  logStream: { write: (l) => void lines.push(l) },
  mailer: async () => {},
});
// A route that fails the way a query does: drizzle puts the SQL and its parameters in the message.
app.get("/test/fail", async () => {
  throw new Error('Failed query: select "secret" from "user" where "email" = $1\nparams: a@example.com');
});
// Refusals thrown out of a route: a route's own, and the write pipeline's by its code.
app.get("/test/refused", async () => {
  throw new HttpError(403, "forbidden", "not yours");
});
app.get<{ Params: { code: string } }>("/test/tx/:code", async (req) => {
  throw new TxError(req.params.code, `refused: ${req.params.code}`);
});
let server: Listening;
beforeAll(async () => {
  ws = await importFixture();
  server = serve(app, { port: 0, host: "127.0.0.1" });
});
afterAll(() => server.close());

const inject = (o: Parameters<typeof request>[1]) => request(server.url, o);

test("a 5xx says only 'internal'; the details go to the log", async () => {
  lines = [];
  const r = await inject("/test/fail");
  expect(r.statusCode).toBe(500);
  expect(r.json()).toStrictEqual({ error: "internal", message: "Something went wrong on the server." });
  expect(
    lines.some((l) => l.includes("Failed query")),
    "logged",
  ).toBeTruthy();
});

test("4xx from Fastify keep the app's { error, message } shape without internal codes", async () => {
  const post = (body: string, type: string) =>
    inject({ method: "POST", url: "/auth/code", headers: { "content-type": type }, body });
  const cases = [
    [await post("{nope", "application/json"), 400, "invalid"],
    [await post("<a/>", "application/xml"), 415, "unsupported_media_type"],
    [await post(JSON.stringify({ email: "x".repeat(1_100_000) }), "application/json"), 413, "payload_too_large"],
    [await inject({ method: "POST", url: "/no/such/route" }), 404, "not_found"],
  ] as const;
  for (const [r, status, error] of cases) {
    expect(r.statusCode, r.body).toBe(status);
    const body = r.json() as Record<string, unknown>;
    expect(body.error).toBe(error);
    expect(!("code" in body) && !("statusCode" in body), r.body).toBeTruthy();
  }
  // The default 404 echoed the method and URL.
  expect(!(await inject({ method: "POST", url: "/join/abc" })).body.includes("abc")).toBeTruthy();
});

test("a client is counted by its IPv4 address, or by the /64 of its IPv6 one", () => {
  expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
  expect(clientKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  for (const ip of [
    "2001:db8:1:2::1",
    "2001:0db8:0001:0002:ffff:ffff:ffff:ffff",
    "2001:db8:1:2:0:0:0.0.0.9",
    "2001:DB8:1:2::1%eth0",
  ])
    expect(clientKey(ip), ip).toBe("2001:db8:1:2::/64");
  expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(clientKey("::1")).toBe("0:0:0:0::/64");
  expect(clientKey("2001::2:3:4:5:6")).toBe("2001:0:0:2::/64");
  expect(clientKey("2001:db8:1:3::1")).not.toBe(clientKey("2001:db8:1:2::1"));
});

test("a thrown refusal answers its status with { error, message }; the pipeline's by its code, as everywhere (PLNR-411)", async () => {
  const refused = await inject("/test/refused");
  expect([refused.statusCode, refused.json()]).toStrictEqual([403, { error: "forbidden", message: "not yours" }]);
  for (const [code, status] of [
    ["not_found", 404],
    ["forbidden", 403],
    ["wrong_account", 403],
    ["conflict", 409],
    ["invalid", 400],
    ["bad_ref", 400],
  ] as const) {
    const r = await inject(`/test/tx/${code}`);
    expect([r.statusCode, r.json()], code).toStrictEqual([status, { error: code, message: `refused: ${code}` }]);
  }
});

test("NUL bytes in the path or the query are refused with 400 before any route runs", async () => {
  const headers = await asUser(ws.ownerId);
  for (const url of [
    `/sync/bootstrap?ws=a%00b`,
    `/sync/bootstrap?ws=${ws.slug}%00`,
    `/api/v1/workspaces/${ws.slug}%00/issues`,
    "/join/a%00",
  ]) {
    const r = await inject({ url, headers });
    expect(r.statusCode, url).toBe(400);
    expect(r.json().error).toBe("invalid");
  }
});

test("a URL the router cannot decode is a 400 in the same shape, with the headers and without the URL", async () => {
  lines = [];
  for (const url of ["/%E0", `/join/pli_secret%E0`, "/api/v1/workspaces/%E0/issues"]) {
    const r = await inject(url);
    expect(r.statusCode, url).toBe(400);
    expect(r.json().error).toBe("invalid");
    expect(!r.body.includes("%E0") && !r.body.includes("secret"), r.body).toBeTruthy();
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["content-security-policy"]).toBeTruthy();
  }
  expect(!lines.some((l) => l.includes("pli_secret")), "the log has no secret").toBeTruthy();
});

test("issue numbers above int4 name no issue, and the query does not fail", async () => {
  const headers = await asToken(ws.workspaceId, ws.agentId);
  const get = (key: string) => inject({ url: `/api/v1/workspaces/${ws.slug}/issues/${key}`, headers });
  expect((await get("CORE-2147483648")).statusCode).toBe(404);
  expect((await get("CORE-99999999999999999999")).statusCode).toBe(404);
  expect((await get("CORE-2147483647")).statusCode).toBe(404);
  // A key in any case finds the issue: its project key is upper case, as stored.
  const lower = await get("core-1");
  expect(lower.statusCode, lower.body).toBe(200);
  expect(lower.json().key).toBe("CORE-1");
  // The same through a parent key.
  const r = await inject({
    method: "PATCH",
    url: `/api/v1/workspaces/${ws.slug}/issues/CORE-1`,
    headers,
    payload: { parent: "CORE-99999999999" },
  });
  expect(r.statusCode, r.body).toBe(400);
});

test("security headers on the page, the API and errors; the CSP hashes the inline script", async () => {
  const hash = `'sha256-${createHash("sha256").update(THEME).digest("base64")}'`;
  expect(inlineScriptHashes(PAGE)).toStrictEqual([hash]);
  for (const url of ["/", "/atlas/projects/CORE/issues", "/healthz", "/test/fail", "/missing.js"]) {
    const r = await inject(url);
    expect(r.headers["x-content-type-options"], url).toBe("nosniff");
    expect(r.headers["referrer-policy"], url).toBe("strict-origin-when-cross-origin");
    const csp = String(r.headers["content-security-policy"]);
    expect(csp.includes(`script-src 'self' ${hash}`), csp).toBeTruthy();
    for (const d of [
      "default-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'self'",
    ])
      expect(csp.includes(d), `${url}: ${d}`).toBeTruthy();
    // Only style attributes may be inline (pasted formatting in the editor); no inline scripts or <style>.
    expect(
      csp.split("; ").filter((d) => d.includes("unsafe")),
      csp,
    ).toStrictEqual(["style-src-attr 'unsafe-inline'"]);
  }
  // The WebSocket of a configured https origin is listed explicitly, for browsers whose 'self' does not match wss:.
  const stand = contentSecurityPolicy(files, guardConfig({ RSVA_ALLOWED_ORIGINS: "https://plan.example.com" }));
  expect(stand).toMatch(/connect-src 'self' wss:\/\/plan\.example\.com;/);
});

test("HSTS only on a deployment: an https origin and a non-loopback bind, never on local dev (RSVA-618)", () => {
  const hsts = (env: NodeJS.ProcessEnv) => securityHeaders(files, guardConfig(env))["strict-transport-security"];
  expect(hsts({ RSVA_ALLOWED_ORIGINS: "https://plan.example.com", HOST: "0.0.0.0" })).toBe("max-age=31536000");
  expect(hsts({ RSVA_ALLOWED_ORIGINS: "http://plan.example.com", HOST: "0.0.0.0" }), "plain http").toBe(undefined);
  expect(hsts({}), "nothing configured").toBe(undefined);
  expect(hsts({ RSVA_ALLOWED_ORIGINS: "https://rsva.localhost" }), "portless dev on loopback").toBe(undefined);
  expect(hsts({ RSVA_ALLOWED_ORIGINS: "https://rsva.localhost", HOST: "127.0.0.1" }), "loopback bind").toBe(undefined);
});

test("/healthz says only that the server is up", async () => {
  expect((await inject("/healthz")).json()).toStrictEqual({ ok: true });
});

test("invite secrets are cut out of request logs", async () => {
  expect(redactUrl("/join/s3cret")).toBe("/join/[secret]");
  expect(redactUrl("/api/v1/invites/s3cret/accept?x=1")).toBe("/api/v1/invites/[secret]/accept?x=1");
  expect(redactUrl("//join//s3cret")).toBe("//join//[secret]");
  expect(redactUrl("/api/v1/me/invites/123/accept")).toBe("/api/v1/me/invites/123/accept");
  lines = [];
  const secret = "pli_" + "Q".repeat(32);
  await inject(`/join/${secret}`);
  await inject(`/api/v1/invites/${secret}`);
  await inject({ method: "POST", url: `/api/v1/invites/${secret}/accept` });
  await inject({ method: "POST", url: `/join/${secret}` });
  expect(lines.length >= 4, "requests were logged").toBeTruthy();
  expect(
    lines.some((l) => l.includes("/api/v1/invites/[secret]/accept")),
    lines.join(""),
  ).toBeTruthy();
  expect(!lines.some((l) => l.includes(secret)), lines.filter((l) => l.includes(secret)).join("")).toBeTruthy();
});

test("HEAD answers what GET would, its length included, without the body", async () => {
  for (const url of ["/", "/healthz"]) {
    const get = await fetch(server.url + url);
    const head = await fetch(server.url + url, { method: "HEAD" });
    expect(head.status, url).toBe(get.status);
    expect(head.headers.get("content-length"), url).toBe(String((await get.arrayBuffer()).byteLength));
    expect(head.headers.get("content-type"), url).toBe(get.headers.get("content-type"));
    expect((await head.arrayBuffer()).byteLength, url).toBe(0);
  }
});
