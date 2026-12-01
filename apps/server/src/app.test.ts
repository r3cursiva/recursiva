import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { freezeTime } from "./test/mock.ts";
import type { IssueHistory, WorkspaceListItem, Fetch } from "@rsva/protocol";
import { SERVER_PATHS } from "@rsva/schema/models";
import { buildApp } from "./app.ts";
import {
  addMember,
  asUser,
  fetchAs,
  importFixture,
  issueWithRefs,
  limited,
  startServer,
  type Fixture,
} from "./test/helpers.ts";
import { snapshotCacheStats } from "./sync/snapshot-cache.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let ws: Fixture;
let owner: Fetch;
beforeAll(async () => {
  [server, ws] = await Promise.all([startServer(), importFixture()]);
  owner = fetchAs(await asUser(ws.ownerId));
});
afterAll(() => server.close());

test("GET /sync/history: 404 for a malformed or unknown id; the description comes with the history", async () => {
  expect((await owner(`${server.url}/sync/history/not-a-uuid`)).status).toBe(404);
  expect((await owner(`${server.url}/sync/history/${randomUUID()}`)).status).toBe(404);
  const { issue } = await issueWithRefs(ws.workspaceId);
  const r = await owner(`${server.url}/sync/history/${issue.id}`);
  expect(r.status).toBe(200);
  const h = (await r.json()) as IssueHistory;
  expect(h.doc?.id).toBe(issue.id);
  expect(h.doc?.doc?.type).toBe("doc");
});

test("POST /sync/feeds: over 1 KB it comes compressed as asked, with q=0 honoured (the one compression hook, PLNR-409)", async () => {
  const get = (accept: string) =>
    owner(`${server.url}/sync/feeds?ws=${ws.slug}`, {
      method: "POST",
      headers: { "accept-encoding": accept, "content-type": "application/json" },
      body: "{}",
    });
  const plain = await (await get("identity")).text();
  expect(plain.length > 1024, `${plain.length} B is too small to prove compression`).toBeTruthy();
  const br = await get("br, gzip");
  expect(br.headers.get("content-encoding")).toBe("br");
  expect(br.headers.get("vary")).toBe("accept-encoding");
  expect(await br.text()).toBe(plain);
  expect((await get("br;q=0, gzip")).headers.get("content-encoding")).toBe("gzip");
  expect((await get("br;q=0")).headers.get("content-encoding")).toBe(null);
});

test("GET /sync/bootstrap: 404 for an unknown workspace, NDJSON from meta to end, the viewer in headers", async () => {
  expect((await owner(`${server.url}/sync/bootstrap?ws=no-such-workspace`)).status).toBe(404);
  const r = await owner(`${server.url}/sync/bootstrap?ws=${ws.slug}&project=CORE`, {
    headers: { "accept-encoding": "br" },
  });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-encoding")).toBe("br");
  expect(r.headers.get("x-rsva-me")).toBe(ws.ownerId);
  expect(r.headers.get("x-rsva-role")).toBe("owner");
  // Their own settings too (PLNR-210): the defaults, and no zone header while they have none.
  expect(r.headers.get("x-rsva-week-start")).toBe("1");
  expect(r.headers.get("x-rsva-time-zone")).toBe(null);
  const lines = (await r.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { t: string });
  expect(lines[0]!.t).toBe("meta");
  expect(lines.at(-1)!.t).toBe("end");
});

test("GET /sync/bootstrap without brotli is the cached snapshot too, the same NDJSON, not a new read of the workspace", async () => {
  const bootstrap = (accept: string) =>
    owner(`${server.url}/sync/bootstrap?ws=${ws.slug}&project=CORE`, { headers: { "accept-encoding": accept } });
  // fetch decodes the body as its content-encoding says.
  const br = await bootstrap("br");
  expect(br.headers.get("content-encoding")).toBe("br");
  const text = await br.text();
  const { builds, hits } = snapshotCacheStats;
  for (const accept of ["identity", "gzip"]) {
    const r = await bootstrap(accept);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-encoding")).toBe(accept === "gzip" ? "gzip" : null);
    expect(await r.text()).toBe(text);
  }
  expect([snapshotCacheStats.builds, snapshotCacheStats.hits]).toStrictEqual([builds, hits + 2]);
});

test("GET /sync/bootstrap is held to a budget per person: past a minute's worth, 429 with retry-after", async () => {
  freezeTime();
  const m = await addMember(ws.workspaceId, "member");
  const member = fetchAs(await asUser(m.id));
  const bootstrap = () =>
    member(`${server.url}/sync/bootstrap?ws=${ws.slug}`, { headers: { "accept-encoding": "br" } });
  for (let i = 0; i < 60; i++) {
    const r = await bootstrap();
    expect(r.status, `request ${i + 1}`).toBe(200);
    await r.arrayBuffer();
  }
  await limited(await bootstrap());
  // Someone else's budget is their own.
  expect(
    (await owner(`${server.url}/sync/bootstrap?ws=${ws.slug}`, { headers: { "accept-encoding": "br" } })).status,
  ).toBe(200);
});

test("GET /sync/workspaces: the viewer's workspaces with their role and member count", async () => {
  const list = (await (await owner(`${server.url}/sync/workspaces`)).json()) as WorkspaceListItem[];
  const mine = list.find((w) => w.slug === ws.slug);
  if (!mine) expect.unreachable();
  expect(mine.role).toBe("owner");
  expect(mine.members > 0).toBeTruthy();
});

test("close() returns while a WebSocket client is connected", async () => {
  const s = await startServer({ logLevel: "silent" });
  const socket = new WebSocket(`${s.url.replace(/^http/, "ws")}/ws`, { headers: await asUser(ws.ownerId) });
  await new Promise((r) => socket.addEventListener("open", r, { once: true }));
  const closed = await Promise.race([s.close().then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
  expect(closed, "close() hung with an open socket").toBe(true);
});

test("every route the server registers starts with a SERVER_PATHS segment, or the Service Worker serves the shell for it (RSVA-619)", async () => {
  const urls = Object.keys(buildApp({ logLevel: "silent", mailer: async () => {} }).table);
  expect(urls.length > 50, `${urls.length} routes seen: the hook missed some`).toBeTruthy();
  // "/*" is the shell itself.
  const outside = [...new Set(urls.filter((u) => u !== "/*").map((u) => u.split("/")[1]!))].filter(
    (seg) => !(SERVER_PATHS as readonly string[]).includes(seg),
  );
  expect(
    outside,
    "add these first segments to SERVER_PATHS (packages/schema/src/models.ts): the Service Worker answers a navigation to them with the app shell",
  ).toStrictEqual([]);
});
