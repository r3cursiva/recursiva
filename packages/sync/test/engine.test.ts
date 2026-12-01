import { expect, test } from "bun:test";
import {
  CLOSE_FORBIDDEN,
  CLOSE_TRY_AGAIN,
  CLOSE_UNAUTHORIZED,
  PROTOCOL_VERSION,
  type AccountSettings,
  type Action,
  type Fetch,
} from "@rsva/protocol";
import { autorun } from "mobx";
import { OTHER_PERSON } from "../src/client.ts";
import { lines } from "../src/lines.ts";
import { deleteCopy, DONE, editSaved, harness, ISSUE, ME, online, PROJECT, snapshot, TODO, until } from "./fake.ts";

const [A, B, C] = ISSUE;
const U = (id: number, mid: string, d: Record<string, unknown>): Action => ({ id, m: "Issue", mid, a: "U", d });

test("the viewer's own settings come with the snapshot; from a server that sends none, nothing is reported", async () => {
  const got: AccountSettings[] = [];
  const h = harness({ onAccount: (s) => got.push(s) });
  await h.store.start();
  expect(got).toStrictEqual([
    {
      timeZone: "Europe/Sofia",
      weekStart: 0,
      theme: { mode: "dark", light: "latte", dark: "mocha" },
      ui: { panes: "flat", density: "comfortable", start: "inbox", project: "issues", quiet: 7 },
    },
  ]);
  const old = harness({ onAccount: (s) => got.push(s) });
  old.settings = null;
  await old.store.start();
  expect(old.store.status).toBe("ready");
  expect(got.length).toBe(1);
  h.store.dispose();
  old.store.dispose();
});

test("cold start streams the snapshot, derives sorted lists, then subscribes from its number", async () => {
  const h = harness();
  const { store } = h;
  expect(store.status).toBe("loading");
  await store.start();
  expect(store.status).toBe("ready");
  expect(store.lastSyncId).toBe(10);
  expect(store.workspace?.slug).toBe("atlas");
  expect(store.me?.name).toBe("Robin");
  expect(store.role).toBe("owner");
  expect(store.issuesOf(PROJECT).map((i) => i.title)).toStrictEqual(["First", "Second", "Third"]);
  expect(store.issuesOf(PROJECT), "a cached list is the same array").toBe(store.issuesOf(PROJECT));
  expect(store.statesOf(PROJECT).map((s) => s.name)).toStrictEqual(["Todo", "Done"]);
  expect(store.labelsOf(PROJECT).map((l) => l.name)).toStrictEqual(["ws", "bug"]);
  expect(store.projectList().map((p) => p.key)).toStrictEqual(["PLANE"]);
  expect(store.issueByKey("PLANE-2")?.id).toBe(B);
  expect(store.issueKey(store.issues.get(C)!)).toBe("PLANE-3");
  expect(performance.getEntriesByName("rsva:data").length > 0).toBeTruthy();
  expect(h.requests[0]!.endsWith("/sync/bootstrap?ws=atlas&project=PLANE")).toBeTruthy();
  expect(h.socket().url).toBe("ws://planner.test/ws");

  expect(store.connection).toBe("connecting");
  h.socket().hello();
  expect(store.connection).toBe("online");
  // The inbox (PLNR-26) and the saved views (PLNR-74) ask for their first answer right after the subscription.
  expect(h.socket().sent).toStrictEqual([{ t: "sub", ws: "atlas", s: 10 }, { t: "inbox" }, { t: "views" }]);
  store.dispose();
});

test("a field change re-runs only the observers that read it", async () => {
  const { store, socket } = await online();
  let titleA = 0;
  let titleB = 0;
  let list = 0;
  const stop = [
    autorun(() => void (store.issues.get(A)!.title, titleA++)),
    autorun(() => void (store.issues.get(B)!.title, titleB++)),
    autorun(() => void (store.issuesOf(PROJECT), list++)),
  ];
  socket().push({ t: "d", a: [U(11, B, { title: "B2" })] });
  socket().push({ t: "d", a: [U(12, A, { priority: 2, labelIds: [] })] }); // equal array: no change
  expect([titleA, titleB, list]).toStrictEqual([1, 2, 1]);
  socket().push({ t: "d", a: [U(13, A, { sortOrder: "a9" })] });
  expect([titleA, titleB, list]).toStrictEqual([1, 2, 2]);
  expect(store.issuesOf(PROJECT).map((i) => i.id)).toStrictEqual([B, C, A]);
  stop.forEach((s) => s());
  store.dispose();
});

test("deltas apply in order; a gap re-subscribes and the gapped frame is ignored", async () => {
  const { store, socket } = await online();
  socket().push({ t: "d", a: [U(11, A, { title: "A11" }), U(12, A, { title: "A12" })] });
  expect(store.lastSyncId).toBe(12);
  socket().push({ t: "d", a: [U(14, A, { title: "A14" })] });
  expect(store.issues.get(A)!.title).toBe("A12");
  expect(store.lastSyncId).toBe(12);
  expect(socket().frames("sub").at(-1)).toStrictEqual({ t: "sub", ws: "atlas", s: 12 });
  socket().push({ t: "d", a: [U(15, A, { title: "A15" })] }); // still waiting: no second sub
  expect(socket().frames("sub").length).toBe(2);
  // Catch-up overlaps what was applied: old numbers are skipped.
  socket().push({ t: "d", a: [U(12, A, { title: "old" }), U(13, A, { title: "A13" }), U(14, A, { title: "A14" })] });
  expect(store.issues.get(A)!.title).toBe("A14");
  expect(store.lastSyncId).toBe(14);
  store.dispose();
});

test("someone else's live change to an issue is reported once per frame; a catch-up, the viewer's own and a no-cell change are not", async () => {
  const seen: string[][] = [];
  const { store, socket } = await online({ onOthersChange: (ids) => seen.push([...ids]) });
  const OTHER = "00000000-0000-7000-8000-0000000000a2";
  const by = (a: Action, who: string): Action => ({ ...a, by: who });
  // Before caught-up the frames bring the copy up to date: nothing happened now.
  socket().push({ t: "d", a: [by(U(11, A, { title: "caught up" }), OTHER)] });
  socket().push({ t: "caught-up" });
  socket().push({
    t: "d",
    a: [
      by(U(12, A, { title: "mine" }), ME),
      by(U(13, B, { updatedAt: "2026-11-05T10:00:00Z", gh: {} }), OTHER),
      U(14, B, { title: "import" }),
    ],
  });
  expect(seen).toStrictEqual([]);
  socket().push({
    t: "d",
    a: [
      by(U(15, A, { stateId: DONE }), OTHER),
      by(U(16, A, { priority: 1 }), OTHER),
      by(U(17, C, { title: "C17" }), OTHER),
    ],
  });
  expect(seen).toStrictEqual([[A, C]]);
  expect(store.issues.get(A)!.stateId, "reported after the pool has it").toBe(DONE);
  // A gap re-subscribes: what the answer brings is a catch-up again.
  socket().push({ t: "d", a: [by(U(19, A, { title: "gapped" }), OTHER)] });
  socket().push({ t: "d", a: [by(U(18, B, { title: "B18" }), OTHER), by(U(19, A, { title: "A19" }), OTHER)] });
  expect(seen.length).toBe(1);
  store.dispose();
});

test("an edit applies at once, is sent, and is dropped once acked and its number applied", async () => {
  const { store, socket } = await online();
  store.updateIssue(A, { title: "Mine", priority: 0 }); // priority is unchanged: not sent
  expect(store.issues.get(A)!.title).toBe("Mine");
  expect(store.pendingCount).toBe(1);
  expect(store.isPending(A)).toBeTruthy();
  const [tx] = socket().frames("tx");
  expect(tx!.ops).toStrictEqual([{ op: "update", m: "Issue", id: A, set: { title: "Mine" } }]);

  // The ack overtakes its delta: the edit stays pending until number 11 is applied.
  socket().push({ t: "ack", id: tx!.id, s: 11 });
  expect(store.pendingCount).toBe(1);
  socket().push({ t: "d", a: [U(11, A, { title: "Mine", updatedAt: "2026-10-27T01:00:00Z" })] });
  expect(store.pendingCount).toBe(0);
  expect(store.isPending(A)).toBe(false);
  expect(store.issues.get(A)!.title).toBe("Mine");

  // Ack after the delta: dropped at once.
  store.updateIssue(B, { priority: 1 });
  const tx2 = socket().frames("tx")[1]!;
  socket().push({ t: "d", a: [U(12, B, { priority: 1 })] });
  expect(store.pendingCount).toBe(1);
  socket().push({ t: "ack", id: tx2.id, s: 12 });
  expect(store.pendingCount).toBe(0);

  store.updateIssue(B, { priority: 1 }); // no-op: nothing queued
  expect(store.pendingCount).toBe(0);
  store.dispose();
});

test("a concurrent server delta is applied under the pending patch (rebase)", async () => {
  const { store, socket } = await online();
  store.updateIssue(A, { title: "Mine" });
  const tx = socket().frames("tx")[0]!;
  // Someone else changed the title and the priority before our transaction reached the server.
  socket().push({ t: "d", a: [U(11, A, { title: "Theirs", priority: 3 })] });
  expect(store.issues.get(A)!.title, "the local edit stays on top").toBe("Mine");
  expect(store.issues.get(A)!.priority, "other fields take the server value").toBe(3);
  socket().push({ t: "d", a: [U(12, A, { title: "Mine" })] });
  socket().push({ t: "ack", id: tx.id, s: 12 });
  expect(store.pendingCount).toBe(0);
  expect(store.issues.get(A)!.title).toBe("Mine");
  store.dispose();
});

test("after the ack the server's normalised value wins over the local one", async () => {
  const { store, socket } = await online();
  store.updateIssue(A, { title: "  Mine  " });
  const tx = socket().frames("tx")[0]!;
  socket().push({ t: "d", a: [U(11, A, { title: "Mine" })] });
  expect(store.issues.get(A)!.title, "still pending: the local value shows").toBe("  Mine  ");
  socket().push({ t: "ack", id: tx.id, s: 11 });
  expect(store.issues.get(A)!.title).toBe("Mine");
  store.dispose();
});

test("a rejection reverts to the latest server value and reports it", async () => {
  const { store, socket } = await online();
  store.updateIssue(A, { title: "Mine", stateId: DONE });
  store.updateIssue(A, { priority: 2 });
  const [tx1, tx2] = socket().frames("tx");
  socket().push({ t: "d", a: [U(11, A, { title: "Theirs" })] });
  socket().push({ t: "rej", id: tx1!.id, code: "bad_ref", msg: "state is not in the issue's project" });
  const a = store.issues.get(A)!;
  expect(a.title, "not the title from before the edit").toBe("Theirs");
  expect(a.stateId).toBe(TODO);
  expect(a.priority, "the other pending edit stays").toBe(2);
  expect(store.lastRejection).toStrictEqual({
    code: "bad_ref",
    message: "state is not in the issue's project",
    count: 1,
    lost: [{ text: "Mine", doc: null }],
  });
  expect(store.pendingCount).toBe(1);
  store.clearRejection();
  expect(store.lastRejection).toBe(null);
  socket().push({ t: "d", a: [U(12, A, { priority: 2 })] });
  socket().push({ t: "ack", id: tx2!.id, s: 12 });
  expect(store.isPending(A)).toBe(false);
  store.dispose();
});

test("after a reconnect the engine re-subscribes and resends unconfirmed transactions in order", async () => {
  const h = await online();
  const { store } = h;
  store.updateIssue(A, { title: "one" });
  const first = h.socket();
  first.push({ t: "ack", id: first.frames("tx")[0]!.id, s: 11 }); // acked, delta not yet here
  first.close();
  await until(() => store.connection === "offline", "offline");
  store.updateIssue(B, { title: "two" });
  store.updateIssue(C, { title: "three" });
  expect(store.pendingCount).toBe(3);
  await until(() => h.sockets.length === 2, "reconnect");
  expect(store.connection).toBe("connecting");
  h.socket().hello();
  const sent = h.socket().sent;
  expect(sent[0]).toStrictEqual({ t: "sub", ws: "atlas", s: 10 });
  expect(
    sent.slice(1).map((f) => (f.t === "tx" ? f.ops[0]!.id : f.t)),
    "the acked transaction is not resent; the rest go in order, then the inbox and views requests",
  ).toStrictEqual([B, C, "inbox", "views"]);
  h.socket().push({ t: "d", a: [U(11, A, { title: "one" })] });
  expect(store.pendingCount).toBe(2);
  store.dispose();
});

test("a server that closes to have a write sent again (database unavailable) keeps the edit and gets it after reconnecting", async () => {
  const h = await online();
  const { store } = h;
  store.updateIssue(A, { title: "kept" });
  const [tx] = h.socket().frames("tx");
  h.socket().closeBy(CLOSE_TRY_AGAIN);
  expect(store.issues.get(A)!.title, "not rolled back, as a rejection would").toBe("kept");
  expect(store.pendingCount).toBe(1);
  await until(() => h.sockets.length === 2, "reconnect");
  h.socket().hello();
  expect<unknown>(h.socket().frames("tx"), "the same transaction, so the server can tell a repeat").toStrictEqual([tx]);
  store.dispose();
});

test("action R and a resync frame replace the pool with a new snapshot, keeping pending edits", async () => {
  const h = await online();
  const { store } = h;
  store.updateIssue(A, { title: "Mine" });
  h.serve = snapshot(40, ["Imported A", "Imported B", "Imported C"]);
  h.socket().push({ t: "d", a: [{ id: 11, m: "Workspace", mid: "x", a: "R" }] });
  await until(() => store.lastSyncId === 40, "new snapshot");
  expect(h.requests.filter((u) => u.includes("bootstrap")).length).toBe(2);
  expect(store.issues.get(B)!.title).toBe("Imported B");
  expect(store.issues.get(A)!.title, "the pending edit is re-applied on the new data").toBe("Mine");
  const subs = h.socket().frames("sub");
  expect(subs.at(-1)).toStrictEqual({ t: "sub", ws: "atlas", s: 40 });

  h.serve = snapshot(50);
  h.socket().push({ t: "resync" });
  await until(() => store.lastSyncId === 50, "resync");
  expect(store.issues.get(B)!.title).toBe("Second");
  store.dispose();
});

test("an edit acked before its delta survives a resync: the new snapshot's value stays, not the one before the edit", async () => {
  const h = await online();
  const { store } = h;
  store.updateIssue(A, { title: "Edited" });
  const [tx] = h.socket().frames("tx");
  h.socket().push({ t: "ack", id: tx!.id, s: 11 });
  expect(store.pendingCount, "its number is not applied yet").toBe(1);
  // The resync comes first; the new snapshot already holds the edit.
  h.serve = snapshot(20, ["Edited", "Second", "Third"]);
  h.socket().push({ t: "resync" });
  await until(() => store.lastSyncId === 20, "resync");
  expect(store.pendingCount).toBe(0);
  expect(store.issues.get(A)!.title).toBe("Edited");
  // A later rejection elsewhere has nothing of this edit left to roll back to.
  store.updateIssue(A, { title: "Again" });
  const [, again] = h.socket().frames("tx");
  h.socket().push({ t: "rej", id: again!.id, code: "invalid", msg: "no" });
  expect(store.issues.get(A)!.title).toBe("Edited");
  store.dispose();
});

test("an open tab lets another delete its database (sign-in as someone else) and keeps working from memory", async () => {
  const h = await online();
  await h.store.persist();
  await deleteCopy(h.idb);
  // Writes to the closed database fail quietly instead of throwing out of the engine.
  h.store.updateIssue(A, { title: "After" });
  h.socket().push({ t: "d", a: [U(11, B, { title: "B11" })] });
  await h.store.persist();
  expect(h.store.issues.get(A)!.title).toBe("After");
  h.store.dispose();
});

test("warm start loads IndexedDB before any network call; the stored copy holds server values only", async () => {
  const cold = await online();
  cold.store.updateIssue(A, { title: "Mine" }); // pending, not acked
  cold.socket().push({ t: "d", a: [U(11, B, { title: "B11" })] });
  await cold.store.persist();
  cold.store.dispose();

  const warm = harness({ idb: cold.idb, fetch: () => Promise.reject(new Error("offline")) });
  const ready = warm.store.start();
  await ready;
  const { store } = warm;
  expect(store.status).toBe("ready");
  expect(store.lastSyncId).toBe(11);
  expect(store.issues.get(B)!.title).toBe("B11");
  expect(store.issues.get(A)!.title, "the queue is replayed").toBe("Mine");
  expect(store.isPending(A)).toBeTruthy();
  expect(warm.requests.length).toBe(0);
  warm.socket().hello();
  expect(warm.socket().sent[0]).toStrictEqual({ t: "sub", ws: "atlas", s: 11 });
  const tx = warm.socket().frames("tx")[0]!;
  // The stored snapshot kept the server title, so a rejection after reload still reverts correctly.
  warm.socket().push({ t: "rej", id: tx.id, code: "x", msg: "no" });
  expect(store.issues.get(A)!.title).toBe("First");
  store.dispose();
});

test("a stored snapshot of another protocol version is ignored", async () => {
  const cold = await online();
  await cold.store.persist();
  cold.store.dispose();
  await editSaved(cold.idb, (v) => ({ ...v, v: PROTOCOL_VERSION - 1 }));
  const warm = harness({ idb: cold.idb });
  await warm.store.start();
  expect(warm.requests.length, "went to the network").toBe(1);
  warm.store.dispose();
});

test("createIssue shows KEY-? until the server's insert assigns the number", async () => {
  const { store, socket } = await online();
  const issue = store.createIssue(PROJECT, { title: "New", stateId: TODO });
  expect(store.issueKey(issue)).toBe("PLANE-?");
  expect(store.issuesOf(PROJECT)[0], "on top").toBe(issue);
  expect(store.isPending(issue.id)).toBeTruthy();
  const tx = socket().frames("tx")[0]!;
  expect(tx.ops).toStrictEqual([
    { op: "create", m: "Issue", id: issue.id, projectId: PROJECT, set: { title: "New", stateId: TODO } },
  ]);
  socket().push({
    t: "d",
    a: [{ id: 11, m: "Issue", mid: issue.id, a: "I", d: { ...issue, number: 4, sortOrder: "a0" } }],
  });
  socket().push({ t: "ack", id: tx.id, s: 11 });
  expect(store.issueKey(issue)).toBe("PLANE-4");
  expect(store.issueByKey("PLANE-4")).toBe(issue);
  expect(store.pendingCount).toBe(0);

  const lost = store.createIssue(PROJECT, { title: "Lost", stateId: TODO });
  socket().push({ t: "rej", id: socket().frames("tx")[1]!.id, code: "invalid", msg: "bad" });
  expect(store.issues.has(lost.id)).toBe(false);
  store.dispose();
});

test("a protocol mismatch on hello calls the reload hook", async () => {
  const h = harness();
  await h.store.start();
  h.socket().hello(PROTOCOL_VERSION + 1);
  expect(h.reloads).toBe(1);
  expect(h.socket().sent.length).toBe(0);
  h.store.dispose();
});

test("the reconnect hook runs on the hello of every socket but the first: a deploy restarts the server", async () => {
  let reconnects = 0;
  const h = await online({ onReconnect: () => void reconnects++ });
  expect(reconnects).toBe(0);
  h.socket().closeBy(1006);
  await until(() => h.sockets.length === 2, "a second socket");
  expect(reconnects, "no hello on it yet").toBe(0);
  h.socket().hello();
  expect(reconnects).toBe(1);
  h.store.dispose();
});

test("a failed cold snapshot reports an error, then retries", async () => {
  let calls = 0;
  const body = snapshot(10)
    .map((l) => JSON.stringify(l))
    .join("\n");
  const h = harness({
    fetch: (async () => (calls++ === 0 ? new Response(null, { status: 503 }) : new Response(body))) as Fetch,
  });
  await h.store.start();
  expect(h.store.status).toBe("error");
  expect(h.store.error!).toMatch(/503/);
  await until(() => h.store.status === "ready", "retry");
  expect(h.store.error).toBe(null);
  h.store.dispose();
});

test("lines() reassembles lines split across chunks and multi-byte characters", async () => {
  const bytes = new TextEncoder().encode('{"a":"привет"}\n\n{"b":1}\n{"c":2}');
  const chunks = [bytes.slice(0, 7), bytes.slice(7, 8), bytes.slice(8, 20), bytes.slice(20)];
  const body = new ReadableStream<Uint8Array>({ start: (c) => (chunks.forEach((x) => c.enqueue(x)), c.close()) });
  const out = [];
  for await (const l of lines(body)) out.push(l);
  expect(out).toStrictEqual(['{"a":"привет"}', '{"b":1}', '{"c":2}']);
});

test("an ended session stops the engine: no retries, no reconnects, local data kept for the same person", async () => {
  const h = harness();
  h.refuse = 401;
  await h.store.start();
  expect(h.store.errorCode).toBe("unauthorized");
  expect(h.store.status).toBe("error");
  await new Promise((r) => setTimeout(r, 20));
  expect(h.requests.filter((u) => u.includes("/sync/bootstrap")).length, "no retry").toBe(1);
  h.store.dispose();

  // Signed out elsewhere while the data is on screen: the live socket closes with CLOSE_UNAUTHORIZED, and the one more
  // that tells whether the browser holds a newer session is refused while opening.
  const o = await online();
  o.store.updateIssue(A, { title: "unsent" });
  const sockets = o.sockets.length;
  o.socket().closeBy(CLOSE_UNAUTHORIZED);
  expect(o.store.errorCode, "not yet: the session may have been replaced").toBe(null);
  await until(() => o.sockets.length === sockets + 1);
  o.socket().closeBy(CLOSE_UNAUTHORIZED);
  expect(o.store.errorCode).toBe("unauthorized");
  await new Promise((r) => setTimeout(r, 20));
  expect(o.sockets.length, "no more sockets").toBe(sockets + 1);
  await o.store.persist();
  o.store.dispose();
  // The queue survives: the same person signing in again sends it.
  const again = await online({ idb: o.idb });
  expect(again.store.issues.get(A)?.title).toBe("unsent");
  expect(again.socket().frames("tx").length > 0).toBeTruthy();
  again.store.dispose();
});

test("someone else signed in in this browser: the queue is not sent in their name, on a socket or after a resync", async () => {
  const OTHER = "00000000-0000-7000-8000-0000000000a2";
  // Offline, then back with another person's credential: the socket says whose it is.
  const h = await online();
  h.store.updateIssue(A, { title: "mine" });
  h.socket().close();
  await until(() => h.sockets.length === 2, "reconnect");
  h.socket().hello(PROTOCOL_VERSION, OTHER);
  expect(h.socket().sent, "no sub, no transaction").toStrictEqual([]);
  expect(h.store.errorCode).toBe("unauthorized");
  expect(h.store.pendingCount, "kept for its own person").toBe(1);
  await new Promise((r) => setTimeout(r, 20));
  expect(h.sockets.length, "no more sockets").toBe(2);
  h.store.dispose();

  // A resync under the other credential would make the queue theirs: refused before the snapshot replaces anything.
  const r = await online();
  r.store.updateIssue(A, { title: "mine" });
  const sent = r.socket().sent.length;
  r.me = OTHER;
  r.socket().push({ t: "resync" });
  await until(() => r.store.errorCode !== null, "stopped");
  expect(r.store.errorCode).toBe("unauthorized");
  expect(r.store.me?.id).toBe(ME);
  expect(r.store.issues.get(A)!.title).toBe("mine");
  expect(r.store.pendingCount).toBe(1);
  expect(r.socket().sent.length, "nothing more went out").toBe(sent);
  await r.store.persist();
  r.store.dispose();

  // The queue outlives a saved copy of another protocol version: its own owner is what the next snapshot is checked against.
  await editSaved(r.idb, (v) => ({ ...v, v: PROTOCOL_VERSION - 1 }));
  const cold = harness({ idb: r.idb });
  cold.me = OTHER;
  void cold.store.start();
  await until(() => cold.store.errorCode !== null, "stopped");
  expect(cold.store.errorCode).toBe("unauthorized");
  expect(cold.store.pendingCount).toBe(1);
  cold.socket().hello(PROTOCOL_VERSION, OTHER);
  expect(cold.socket().sent).toStrictEqual([]);
  cold.store.dispose();
});

test("PLNR-254: the person whose database another's sign-in deleted gets their queue back on disk by signing in again", async () => {
  const OTHER = "00000000-0000-7000-8000-0000000000a2";
  const h = await online();
  await h.store.persist();
  await deleteCopy(h.idb);
  h.store.updateIssue(A, { title: "unsent" });
  h.socket().close();
  await until(() => h.sockets.length === 2, "reconnect");
  h.socket().hello(PROTOCOL_VERSION, OTHER);
  expect(h.store.errorCode).toBe("unauthorized");
  expect(h.store.error).toBe(OTHER_PERSON);
  expect(h.store.pendingCount).toBe(1);
  expect(h.store.belongsTo(ME)).toBe(true);
  expect(h.store.belongsTo(OTHER)).toBe(false);
  h.store.dispose();

  // Without the rewrite the change is on no disk: a reload would lose it.
  const lost = harness({ idb: h.idb, fetch: () => Promise.reject(new Error("offline")) });
  await lost.store.start();
  expect(lost.store.pendingCount).toBe(0);
  lost.store.dispose();

  await h.store.rewrite();
  const warm = harness({ idb: h.idb, fetch: () => Promise.reject(new Error("offline")) });
  await warm.store.start();
  expect(warm.store.pendingCount).toBe(1);
  expect(warm.store.issues.get(A)!.title).toBe("unsent");
  warm.store.dispose();

  // The same person signed in again: the rewritten queue goes out under their name.
  const again = await online({ idb: h.idb });
  expect(again.store.issues.get(A)!.title).toBe("unsent");
  expect(again.store.pendingCount).toBe(1);
  expect(again.socket().frames("tx").length).toBe(1);
  again.store.dispose();
});

test("a workspace the viewer may not open: forbidden, not retried", async () => {
  const h = harness();
  h.refuse = 403;
  await h.store.start();
  expect(h.store.errorCode).toBe("forbidden");
  const o = await online();
  o.socket().closeBy(CLOSE_FORBIDDEN);
  expect(o.store.errorCode).toBe("forbidden");
  h.store.dispose();
  o.store.dispose();
});
