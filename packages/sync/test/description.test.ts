import { expect, test } from "bun:test";
import type { Action, IssueHistory } from "@rsva/protocol";
import type { DocJSON } from "@rsva/schema/models";
import { ISSUE, ME, online, openedFeed, PROJECT, TODO, until } from "./fake.ts";

const [A] = ISSUE;
const OTHER = "00000000-0000-7000-8000-0000000000a2";
const T1 = "2026-10-27T11:00:00.000Z";
const T2 = "2026-10-27T12:00:00.000Z";
const doc = (text: string): DocJSON => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});
const saved = (id: number, text: string | null, at = T1, by = OTHER): Action => ({
  id,
  m: "Document",
  mid: A,
  a: "U",
  d: { issueId: A, ...(text === null ? {} : { doc: doc(text) }), updatedAt: at },
  by,
});

const opened = (h: Partial<IssueHistory> = {}) =>
  openedFeed(A, { doc: { id: A, doc: doc("server v1"), updatedAt: T1 }, ...h });

test("the description loads with the feed and follows deltas; the issue's updatedAt moves with it; history says only that it changed", async () => {
  const { store, feed, socket } = await opened();
  expect(store.description(A)?.doc).toStrictEqual(doc("server v1"));
  socket().push({ t: "d", a: [saved(11, "from an agent", T2)] });
  expect(store.description(A)?.doc).toStrictEqual(doc("from an agent"));
  expect(store.issues.get(A)!.updatedAt).toBe(T2);
  expect(feed.history.map((e) => [e.id, e.d])).toStrictEqual([[11, { description: true }]]);
  // A compacted (older) action without the document changes nothing but the time.
  socket().push({ t: "d", a: [saved(12, null, T2)] });
  expect(store.description(A)?.doc).toStrictEqual(doc("from an agent"));
  store.dispose();
});

test("an edit shows at once, stays over others' saves while pending, and a rejection returns the latest server copy", async () => {
  const { store, socket } = await opened();
  store.updateDescription(A, doc("mine"));
  expect(store.description(A)?.doc).toStrictEqual(doc("mine"));
  expect(store.isPending(A, "Document")).toBeTruthy();
  expect(store.isPending(A), "the issue itself has nothing pending").toBe(false);
  const tx = socket().frames("tx")[0]!;
  expect(tx.ops).toStrictEqual([{ op: "update", m: "Document", id: A, set: { doc: doc("mine") } }]);
  socket().push({ t: "d", a: [saved(11, "theirs")] });
  expect(store.description(A)?.doc, "the pending edit stays on top").toStrictEqual(doc("mine"));
  socket().push({ t: "rej", id: tx.id, code: "invalid", msg: "no" });
  expect(store.description(A)?.doc).toStrictEqual(doc("theirs"));
  expect(store.isPending(A, "Document")).toBe(false);

  store.updateDescription(A, doc("again"));
  const tx2 = socket().frames("tx")[1]!;
  socket().push({ t: "d", a: [saved(12, "again", T2, ME)] });
  socket().push({ t: "ack", id: tx2.id, s: 12 });
  expect(store.description(A)?.doc).toStrictEqual(doc("again"));
  expect(store.isPending(A, "Document")).toBe(false);
  store.updateDescription(A, doc("again"));
  expect(socket().frames("tx").length, "an unchanged description sends nothing").toBe(2);
  store.dispose();
});

test("a new issue with a description: one transaction, shown at once, gone with the issue if rejected", async () => {
  const h = await online();
  const issue = h.store.createIssue(PROJECT, { title: "New", stateId: TODO }, doc("details"));
  expect(h.store.description(issue.id)?.doc).toStrictEqual(doc("details"));
  const tx = h.socket().frames("tx")[0]!;
  expect(tx.ops.map((o) => `${o.op}:${o.m}`)).toStrictEqual(["create:Issue", "update:Document"]);
  h.socket().push({ t: "rej", id: tx.id, code: "invalid", msg: "no" });
  expect(h.store.issues.get(issue.id)).toBe(undefined);
  expect(h.store.description(issue.id)).toBe(undefined);
  h.store.dispose();
});

test("an edit made offline survives a reload and is sent when the socket is back", async () => {
  const h = await opened();
  h.store.updateDescription(A, doc("offline"));
  await h.store.persist();
  h.store.dispose();
  const again = await online({ idb: h.idb });
  again.history.set(A, {
    s: 10,
    history: [],
    comments: [],
    reactions: [],
    github: [],
    doc: { id: A, doc: doc("server v1"), updatedAt: T1 },
  });
  const tx = again
    .socket()
    .frames("tx")
    .find((f) => f.ops[0]!.m === "Document");
  expect(tx?.ops[0]).toStrictEqual({ op: "update", m: "Document", id: A, set: { doc: doc("offline") } });
  const feed = again.store.feed(A);
  await until(() => feed.status === "ready", "feed");
  expect(again.store.description(A)?.doc, "the server copy goes under the pending edit").toStrictEqual(doc("offline"));
  again.store.dispose();
});

test("a failed first load leaves the description unknown (no document, status error); retry loads it", async () => {
  const h = await online();
  // A thenable rather than a rejected promise: it fails only when the fetch awaits it.
  const offline = {
    then: (_: unknown, reject: (e: Error) => void) => reject(new Error("offline")),
  } as unknown as Promise<IssueHistory>;
  h.history.set(A, offline);
  const feed = h.store.feed(A);
  await until(() => feed.status === "error", "the failed load");
  expect(h.store.description(A)).toBe(undefined);
  h.history.set(A, {
    s: 10,
    history: [],
    comments: [],
    reactions: [],
    github: [],
    doc: { id: A, doc: doc("server v1"), updatedAt: T1 },
  });
  feed.retry();
  expect(feed.status).toBe("loading");
  await until(() => feed.status === "ready", "the retry");
  expect(h.store.description(A)?.doc).toStrictEqual(doc("server v1"));
  // Only a failed load is retried.
  const requests = h.requests.length;
  feed.retry();
  expect(h.requests.length).toBe(requests);
  h.store.dispose();
});
