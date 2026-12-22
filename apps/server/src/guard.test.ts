import { request } from "node:http";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { guardConfig, hostAllowed, originAllowed } from "./guard.ts";
import { startServer, upgradeStatus } from "./test/helpers.ts";

const cfg = guardConfig({});

test("loopback hosts on any port pass, others and missing do not", () => {
  for (const h of ["localhost:5173", "127.0.0.1:3800", "[::1]:3800", "localhost", "LOCALHOST:1"])
    expect(hostAllowed(h, cfg), h).toBeTruthy();
  for (const h of ["evil.example:3800", "127.0.0.1.nip.io:3800", "localhost.evil.example", undefined])
    expect(!hostAllowed(h, cfg), String(h)).toBeTruthy();
  expect(
    hostAllowed("planner.example.com", guardConfig({ RSVA_ALLOWED_HOSTS: "planner.example.com, other:8080" })),
  ).toBeTruthy();
});

test("loopback origins pass, a missing origin passes, foreign ones do not", () => {
  for (const o of [
    "http://localhost:5173",
    "http://127.0.0.1:3800",
    "https://localhost",
    "http://[::1]:5174",
    undefined,
  ])
    expect(originAllowed(o, cfg), String(o)).toBeTruthy();
  for (const o of [
    "https://evil.example",
    "http://localhost.evil.example",
    "null",
    "file://",
    "chrome-extension://abc",
  ])
    expect(!originAllowed(o, cfg), o).toBeTruthy();
  expect(
    originAllowed("https://planner.example.com", guardConfig({ RSVA_ALLOWED_ORIGINS: "https://planner.example.com" })),
  ).toBeTruthy();
});

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => (server = await startServer()));
afterAll(() => server.close());

function get(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(server.url + path, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("error", reject).end();
  });
}

const upgrade = (headers: Record<string, string>) => upgradeStatus(server.url, headers);

test("HTTP: a rebinding Host is rejected, a foreign Origin too", async () => {
  const port = new URL(server.url).port;
  // /auth/me answers 401 without a session once the guard lets the request through.
  expect(await get("/auth/me", {})).toBe(401);
  expect(await get("/auth/me", { host: `localhost:${port}`, origin: "http://localhost:5173" })).toBe(401);
  expect(await get("/auth/me", { host: `rebind.evil.example:${port}` })).toBe(421);
  expect(await get("/auth/me", { origin: "https://evil.example" })).toBe(403);
  // Health checks skip the guard: they call the server by address, and the answer is only {ok:true}.
  expect(await get("/healthz", { host: `rebind.evil.example:${port}` })).toBe(200);
});

test("WebSocket: the dev proxy and non-browser clients connect, a foreign page or Host does not", async () => {
  const port = new URL(server.url).port;
  expect(await upgrade({})).toBe(101);
  // What the Vite dev proxy forwards: the browser's Host and Origin of the dev server.
  expect(await upgrade({ host: "localhost:5173", origin: "http://localhost:5173" })).toBe(101);
  expect(await upgrade({ origin: "https://evil.example" })).toBe(403);
  expect(await upgrade({ host: `rebind.evil.example:${port}`, origin: `http://rebind.evil.example:${port}` })).toBe(
    421,
  );
});

const STAND = {
  HOST: "0.0.0.0",
  RSVA_ALLOWED_HOSTS: "plan.example.com",
  RSVA_ALLOWED_ORIGINS: "https://plan.example.com",
};

test("a deployment (https origin, not on loopback) takes no loopback Host or Origin; local dev keeps them", () => {
  const stand = guardConfig(STAND);
  expect(stand.loopback).toBe(false);
  for (const h of ["127.0.0.1:3820", "localhost", "[::1]:3800"]) expect(!hostAllowed(h, stand), h).toBeTruthy();
  for (const o of ["http://localhost:5173", "https://localhost", "http://127.0.0.1:3820"])
    expect(!originAllowed(o, stand), o).toBeTruthy();
  expect(hostAllowed("plan.example.com", stand)).toBeTruthy();
  expect(originAllowed("https://plan.example.com", stand)).toBeTruthy();
  expect(originAllowed(undefined, stand), "non-browser clients send no Origin").toBeTruthy();
  // `pnpm dev` (https://rsva.localhost) and `pnpm dev:ts` (https origins of the tailnet) listen on loopback.
  for (const env of [
    { RSVA_ALLOWED_ORIGINS: "https://rsva.localhost" },
    { RSVA_ALLOWED_ORIGINS: "https://dev.example.ts.net:8443", HOST: "127.0.0.1" },
  ]) {
    const dev = guardConfig(env);
    expect(
      dev.loopback && hostAllowed("127.0.0.1:3800", dev) && originAllowed("http://localhost:5173", dev),
      JSON.stringify(env),
    ).toBeTruthy();
  }
  // An http origin alone is not a deployment.
  expect(guardConfig({ HOST: "0.0.0.0", RSVA_ALLOWED_ORIGINS: "http://10.0.0.5:3800" }).loopback).toBeTruthy();
});

test("a deployment refuses a loopback Host and Origin over HTTP and WebSocket; health checks by address still pass", async () => {
  const stand = await startServer({ guard: guardConfig(STAND) });
  try {
    const port = new URL(stand.url).port;
    const status = (path: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        request(stand.url + path, { headers }, (res) => (res.resume(), resolve(res.statusCode!)))
          .on("error", reject)
          .end();
      });
    expect(await status("/healthz"), "rsva-deploy and the compose healthcheck call 127.0.0.1").toBe(200);
    expect(await status("/auth/me")).toBe(421);
    expect(await status("/auth/me", { host: "plan.example.com", origin: "http://localhost:5173" })).toBe(403);
    expect(await status("/auth/me", { host: "plan.example.com" })).toBe(401);
    const ws = (headers: Record<string, string>) => upgradeStatus(`http://127.0.0.1:${port}`, headers);
    expect(await ws({})).toBe(421);
    expect(await ws({ host: "plan.example.com", origin: "http://localhost:5173" })).toBe(403);
  } finally {
    await stand.close();
  }
});
