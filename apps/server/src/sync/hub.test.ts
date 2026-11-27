import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Action, DeltaFrame } from "@rsva/protocol";
import type { WebSocket } from "ws";
import { db, schema } from "../db.ts";
import "../test/helpers.ts";
import type { SyncSocket } from "./conn.ts";
import { broadcast, catchUp, goLive, prime, sendToUser, subscribe, usePublish, type Subscriber } from "./hub.ts";

const batch = (from: number, n = 1): Action[] => Array.from({ length: n }, (_, i) => ({ id: from + i, m: "Issue", mid: randomUUID(), a: "U", d: { n: from + i } }));

/** Commits actions to the log the way a writer does (here or in another process). */
async function commit(workspaceId: string, actions: Action[]): Promise<Action[]> {
  await db.insert(schema.syncAction).values(actions.map((a) => ({ workspaceId, id: a.id, model: a.m, modelId: a.mid, action: a.a, data: a.d ?? null })));
  return actions;
}

/** A subscriber that records the log numbers it receives and when. */
function listen(workspaceId: string) {
  const ids: number[] = [];
  const ws = { send: (frame: string) => ids.push(...(JSON.parse(frame) as DeltaFrame).a.map((a) => a.id)) } as unknown as WebSocket;
  subscribe(workspaceId, { ws, userId: "u", buffer: null });
  return ids;
}

test("a gap left by another process is filled from the log at once, not after a timeout", async (ctx) => {
  const w = randomUUID();
  const ids = listen(w);
  await prime(w, async () => 0);
  await broadcast(w, await commit(w, batch(1)));
  await commit(w, batch(2, 3)); // another server or the CLI import took 2..4
  const mine = await commit(w, batch(5));
  const t = performance.now();
  await broadcast(w, mine);
  const ms = performance.now() - t;
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  // The old in-memory reorder waited for a 1 s stall timer here.
  assert.ok(ms < 200, `delivered in ${ms} ms`);
  ctx.diagnostic(`gap of 3 filled and delivered in ${ms.toFixed(1)} ms`);
});

test("batches that overtake each other in this process go out in order, each number once", async () => {
  const w = randomUUID();
  const ids = listen(w);
  await prime(w, async () => 0);
  const [b12, b3, b4, b5] = [await commit(w, batch(1, 2)), await commit(w, batch(3)), await commit(w, batch(4)), await commit(w, batch(5))];
  await Promise.all([broadcast(w, b12), broadcast(w, b5), broadcast(w, b4), broadcast(w, b3)]);
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
});

test("after priming, the first batch after a restart does not jump the queue", async () => {
  const w = randomUUID();
  const ids = listen(w);
  await prime(w, async () => 10);
  const [b11, b12] = [await commit(w, batch(11)), await commit(w, batch(12))];
  await broadcast(w, b12);
  await broadcast(w, b11);
  assert.deepEqual(ids, [11, 12]);
});

test("catchUp pushes another process's writes without a local write", async () => {
  const w = randomUUID();
  const ids = listen(w);
  await prime(w, async () => 0);
  await commit(w, batch(1, 2));
  await catchUp(w, 2);
  await catchUp(w, 2);
  assert.deepEqual(ids, [1, 2]);
});

test("a socket that stopped reading is dropped, not fed: the server's memory is not its buffer", () => {
  const w = randomUUID();
  let ended = 0;
  let sent = 0;
  const ws = { bufferedAmount: 2 ** 30, send: () => sent++, terminate: () => ended++ } as unknown as WebSocket;
  subscribe(w, { ws, userId: "u", buffer: null });
  sendToUser(w, "u", "{}");
  assert.deepEqual([sent, ended], [0, 1]);
});

test("with a publisher, live sockets that can join take a delta by one publish; a catching-up one only after goLive", async () => {
  const w = randomUUID();
  const published: number[][] = [];
  usePublish((topic, frame) => {
    assert.equal(topic, `ws:${w}`);
    published.push((JSON.parse(frame) as DeltaFrame).a.map((a) => a.id));
  });
  try {
    /** Sockets in the topic, by user. */
    const inTopic = new Set<string>();
    const joining = (user: string, sent: number[]) =>
      ({
        send: (frame: string) => sent.push(...(JSON.parse(frame) as DeltaFrame).a.map((a) => a.id)),
        join: () => inTopic.add(user),
        leave: () => inTopic.delete(user),
      }) as unknown as SyncSocket;
    const direct: number[] = [];
    const live: Subscriber = { ws: joining("u", direct), userId: "u", buffer: null };
    const late: Subscriber = { ws: joining("v", direct), userId: "v", buffer: [] };
    const plain = listen(w); // a `ws` socket: no join, a send of its own
    subscribe(w, live);
    const leave = subscribe(w, late);
    await prime(w, async () => 0);
    await broadcast(w, await commit(w, batch(1)));
    assert.deepEqual(published, [[1]]);
    assert.deepEqual(late.buffer!.flat().map((a) => a.id), [1], "the catching-up socket buffers, it is not in the topic yet");
    assert.deepEqual([...inTopic], ["u"]);
    goLive(w, late);
    await broadcast(w, await commit(w, batch(2)));
    assert.deepEqual(published, [[1], [2]], "one publish per batch, however many sockets joined");
    assert.deepEqual(plain, [1, 2]);
    assert.deepEqual(direct, [], "nothing to the joined sockets one by one");
    assert.deepEqual([...inTopic].sort(), ["u", "v"]);
    leave();
    assert.deepEqual([...inTopic], ["u"]);
  } finally {
    usePublish(null);
  }
});
