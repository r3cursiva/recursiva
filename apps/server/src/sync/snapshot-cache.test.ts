import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { importFixture, issueWithRefs, lastSyncId, rejection, type Fixture } from "../test/helpers.ts";
import { snapshot } from "./bootstrap.ts";
import { brotliSnapshot, cachedEntries, MAX_UPGRADES, settled, snapshotCacheStats } from "./snapshot-cache.ts";
import { applyTx } from "./write.ts";

let ws: Fixture;
beforeAll(async () => (ws = await importFixture()));

async function plain(project: string): Promise<string> {
  const lines = [];
  for await (const l of snapshot(ws.slug, project)) lines.push(JSON.stringify(l));
  return lines.join("\n") + "\n";
}

test("served from cache at the same number, upgraded to brotli 11 in the background, rebuilt after a write", async () => {
  const { issue } = await issueWithRefs(ws.workspaceId, "CORE");
  const first = await brotliSnapshot(ws.slug, "CORE");
  expect(first.quality).toBe(5);
  expect(brotliDecompressSync(first.body).toString()).toBe(await plain("CORE"));

  await settled();
  const hits = snapshotCacheStats.hits;
  const second = await brotliSnapshot(ws.slug, "CORE");
  expect(snapshotCacheStats.hits).toBe(hits + 1);
  expect(second.quality).toBe(11);
  expect(
    second.body.length < first.body.length * 0.9,
    `brotli 11 ${second.body.length} B vs brotli 5 ${first.body.length} B`,
  ).toBeTruthy();
  expect(brotliDecompressSync(second.body).toString()).toBe(await plain("CORE"));
  console.log(`sample snapshot: brotli 5 ${first.body.length} B, brotli 11 ${second.body.length} B`);

  // Another open project is another entry.
  expect(brotliDecompressSync((await brotliSnapshot(ws.slug, "WEB")).body).toString()).not.toBe(
    brotliDecompressSync(second.body).toString(),
  );

  await applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [
    { op: "update", m: "Issue", id: issue.id, set: { title: `cache ${randomUUID()}` } },
  ]);
  const third = await brotliSnapshot(ws.slug, "CORE");
  expect(third.s).toBe(await lastSyncId(ws.workspaceId));
  expect(brotliDecompressSync(third.body).toString()).toBe(await plain("CORE"));
  await settled();
});

test("bogus project keys neither grow the cache nor start more brotli 11 jobs", async () => {
  await settled();
  const plainNone = await plain("");
  const before = cachedEntries();
  const bodies = await Promise.all(Array.from({ length: 200 }, (_, i) => brotliSnapshot(ws.slug, `NOPE${i}`)));
  // An unknown key is no key: one entry for the workspace, the same body as without a project.
  expect(cachedEntries() <= before + 1, `${cachedEntries()} entries`).toBeTruthy();
  for (const b of bodies) expect(brotliDecompressSync(b.body).toString()).toBe(plainNone);
  expect(
    snapshotCacheStats.maxInFlight <= MAX_UPGRADES,
    `${snapshotCacheStats.maxInFlight} upgrades at once`,
  ).toBeTruthy();
  await settled();
});

test("concurrent misses across workspaces run at most MAX_UPGRADES brotli 11 jobs", async () => {
  await settled();
  const others = await Promise.all([1, 2, 3, 4].map((seed) => importFixture("sample", undefined, seed + 20)));
  await Promise.all(others.map((o) => brotliSnapshot(o.slug, "CORE")));
  expect(snapshotCacheStats.skippedUpgrades > 0).toBeTruthy();
  expect(snapshotCacheStats.maxInFlight <= MAX_UPGRADES).toBeTruthy();
  await settled();
});

test("a write drops the workspace's older entries", async () => {
  await brotliSnapshot(ws.slug, "CORE");
  await brotliSnapshot(ws.slug, "WEB");
  const { issue } = await issueWithRefs(ws.workspaceId, "CORE");
  const n = cachedEntries();
  await applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [
    { op: "update", m: "Issue", id: issue.id, set: { title: `drop ${randomUUID()}` } },
  ]);
  await brotliSnapshot(ws.slug, "CORE");
  expect(cachedEntries() < n, `${cachedEntries()} entries, was ${n}`).toBeTruthy();
  await settled();
});

test("concurrent misses of one snapshot build it once: a burst of requests is one read of the workspace", async () => {
  await settled();
  const { issue } = await issueWithRefs(ws.workspaceId, "CORE");
  await applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [
    { op: "update", m: "Issue", id: issue.id, set: { title: `burst ${randomUUID()}` } },
  ]);
  const builds = snapshotCacheStats.builds;
  const bodies = await Promise.all(Array.from({ length: 20 }, () => brotliSnapshot(ws.slug, "CORE")));
  expect(snapshotCacheStats.builds).toBe(builds + 1);
  for (const b of bodies) expect<unknown>(b).toBe(bodies[0]);
  await settled();
});

test("an unknown workspace is a 404", async () => {
  expect(await rejection(brotliSnapshot("no-such-workspace", undefined))).toSatisfy(
    (e) => (e as { statusCode?: number }).statusCode === 404,
  );
});
