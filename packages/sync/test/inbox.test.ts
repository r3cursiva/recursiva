import { expect, test } from "bun:test";
import type { Action, InboxFrame } from "@rsva/protocol";
import { DONE, ISSUE, ME, online, until } from "./fake.ts";

const [A, B] = ISSUE;
const OTHER = "00000000-0000-7000-8000-0000000000a2";
const T0 = new Date().toISOString();
const cid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const commentBy = (id: number, issueId: string, by: string, parentId: string | null = null): Action => ({
  id,
  m: "Comment",
  mid: cid(id),
  a: "I",
  by,
  d: { id: cid(id), issueId, parentId, authorId: by, body: "hi", createdAt: T0, editedAt: null, deletedAt: null },
});
const inbox = (over: Partial<InboxFrame> = {}): InboxFrame => ({
  t: "inbox",
  s: 10,
  e: [{ id: 5, issueId: B, kind: "assigned", by: OTHER, at: T0 }],
  m: [],
  c: [],
  th: [],
  at: null,
  ...over,
});

test("the first connection asks for the whole inbox; deltas after its cut are classified here and kept", async () => {
  const { store, socket } = await online();
  expect(socket().frames("inbox")).toStrictEqual([{ t: "inbox" }]);
  expect(store.inbox.status).toBe("loading");
  // A comment on an issue the viewer created arrives before the answer cut at 10: it stays.
  socket().push({ t: "d", a: [commentBy(11, A, OTHER)] });
  socket().push(inbox());
  expect(store.inbox.status).toBe("ready");
  expect(store.inbox.rows.map((r) => [r.issue.id, r.latest.kind, r.unread])).toStrictEqual([
    [A, "comment", true],
    [B, "assigned", true],
  ]);
  expect(store.inbox.unread).toBe(2);
  // The viewer's own comment: no event, but replies in that thread now concern them.
  socket().push({ t: "d", a: [commentBy(12, B, ME)] });
  socket().push({ t: "d", a: [commentBy(13, B, OTHER, cid(12))] });
  expect(store.inbox.rows[0]!.events.map((e) => e.kind)).toStrictEqual(["assigned", "reply"]);
  store.dispose();
});

test("mentions in deltas: a comment, an edit and a description reach the viewer", async () => {
  const { store, socket } = await online();
  socket().push(inbox({ e: [] }));
  const mention = { ...commentBy(11, B, OTHER), d: { ...commentBy(11, B, OTHER).d, mentionIds: [ME] } };
  socket().push({ t: "d", a: [mention] });
  socket().push({
    t: "d",
    a: [
      {
        id: 12,
        m: "Comment",
        mid: cid(11),
        a: "U",
        by: OTHER,
        d: { issueId: B, body: "edited", editedAt: T0, mentionIds: [OTHER] },
      },
    ],
  });
  socket().push({
    t: "d",
    a: [
      {
        id: 13,
        m: "Document",
        mid: A,
        a: "U",
        by: OTHER,
        d: { issueId: A, doc: { type: "doc", content: [{ type: "paragraph" }] }, updatedAt: T0, mentionIds: [ME] },
      },
    ],
  });
  const kinds = store.inbox.rows.map((r) => [r.issue.id, r.events.map((e) => [e.kind, e.commentId ?? null])]);
  expect(kinds, "the edit mentions someone else").toStrictEqual([
    [A, [["mention", null]]],
    [B, [["mention", cid(11)]]],
  ]);
  store.dispose();
});

test("marks apply at once, settle on the echo, and a newer event brings an archived issue back", async () => {
  const { store, socket } = await online();
  socket().push(inbox());
  store.inbox.read([B]);
  expect(store.inbox.unread).toBe(0);
  expect(store.unconfirmedOutbox, "a reload for a new version waits for the echo (PLNR-261)").toBe(true);
  const sent = socket().frames("mark")[0]!.m[0]!;
  expect(sent).toStrictEqual({ issueId: B, readId: 5, archivedId: 0, snoozedId: 0, snoozedUntil: null });
  socket().push({ t: "marks", m: [sent], at: "2026-10-28 10:00:00.000001+00" });
  expect(store.unconfirmedOutbox).toBe(false);

  const before = store.inbox.marksOf([B]);
  store.inbox.archive([B]);
  expect(store.inbox.rows.length).toBe(0);
  store.inbox.restore(before);
  expect(store.inbox.rows.length, "undo").toBe(1);
  store.inbox.archive([B]);
  socket().push({ t: "d", a: [{ id: 11, m: "Issue", mid: B, a: "U", by: OTHER, d: { assigneeIds: [ME] } }] });
  // The pool row had no assignees: a new assignment, newer than the archive.
  expect(store.inbox.rows.map((r) => [r.issue.id, r.events.map((e) => e.id), r.unread])).toStrictEqual([
    [B, [11], true],
  ]);
  store.dispose();
});

test("a snoozed issue hides until a newer event; a warm start shows the saved inbox and asks only for newer marks", async () => {
  const h = await online();
  h.socket().push(inbox({ at: "2026-10-28 09:00:00+00" }));
  h.store.inbox.snooze(B, new Date(Date.now() + 3_600_000));
  expect(h.store.inbox.rows[0]!.snoozedUntil).toBeTruthy();
  expect(h.store.inbox.unread).toBe(0);
  // A state change of an issue the viewer created: a state event, newer than the snooze.
  h.socket().push({ t: "d", a: [{ id: 11, m: "Issue", mid: B, a: "U", by: OTHER, d: { stateId: DONE } }] });
  expect(h.store.inbox.rows[0]!.snoozedUntil).toBe(null);
  await h.store.persist();
  h.store.dispose();

  const warm = await online({ idb: h.idb });
  expect(warm.store.inbox.status, "from IndexedDB, before any answer").toBe("ready");
  expect(warm.store.inbox.rows[0]!.events.map((e) => e.id)).toStrictEqual([5, 11]);
  await until(() => warm.socket().frames("inbox").length > 0, "inbox request");
  expect(warm.socket().frames("inbox")).toStrictEqual([{ t: "inbox", at: "2026-10-28 09:00:00+00" }]);
  // The snooze was never echoed: it goes again.
  expect(warm.socket().frames("mark").length).toBe(1);
  warm.store.dispose();
});

test("a delta inside the answer's cut is not counted twice; a reply that came before the answer is still a reply", async () => {
  const { store, socket } = await online();
  // Before the answer: a reply to the viewer's thread, which the client only learns about from the answer.
  socket().push({ t: "d", a: [commentBy(11, B, OTHER, cid(3))] });
  socket().push(inbox({ s: 10, th: [cid(3)], c: [B] }));
  expect(store.inbox.rows[0]!.events.map((e) => [e.id, e.kind])).toStrictEqual([
    [5, "assigned"],
    [11, "reply"],
  ]);
  // The fan-out may deliver an action the answer already holds after the answer: it is in, not new.
  const h = await online();
  h.socket().push(
    inbox({ s: 12, e: [{ id: 12, issueId: A, kind: "comment", by: OTHER, at: T0, commentId: cid(12) }] }),
  );
  h.socket().push({ t: "d", a: [commentBy(11, A, OTHER), commentBy(12, A, OTHER)] });
  expect(h.store.inbox.rows.find((r) => r.issue.id === A)!.events.map((e) => e.id)).toStrictEqual([12]);
  store.dispose();
  h.store.dispose();
});

test("saved before the answer's own deltas arrived: the warm start does not count them again", async () => {
  const h = await online();
  h.socket().push(
    inbox({ s: 12, e: [{ id: 12, issueId: A, kind: "comment", by: OTHER, at: T0, commentId: cid(12) }] }),
  );
  await h.store.persist(); // the snapshot is still at 10
  h.store.dispose();
  const warm = await online({ idb: h.idb });
  warm.socket().push({ t: "d", a: [commentBy(11, A, OTHER), commentBy(12, A, OTHER)] });
  expect(warm.store.inbox.rows.find((r) => r.issue.id === A)!.events.map((e) => e.id)).toStrictEqual([12]);
  warm.store.dispose();
});

test("Unsubscribe and Subscribe are marks from the engine's lastSyncId: the classifier reads them, undo keeps them", async () => {
  const { store, socket } = await online();
  socket().push(inbox({ e: [] }));
  const issue = store.issues.get(A)!;
  const before = store.inbox.marksOf([A]);
  expect(store.inbox.subscription(issue)).toStrictEqual({ following: true, chosen: false, involved: "creator" });
  store.inbox.subscribe(A, false);
  expect(store.inbox.subscription(issue)).toStrictEqual({ following: false, chosen: true, involved: "creator" });
  const s = store.lastSyncId;
  const sent = socket().frames("mark")[0]!.m[0]!;
  expect([sent.subscribed, sent.subscribedId]).toStrictEqual([false, s]);

  // Comments stop; a mention still comes.
  const mention = { ...commentBy(s + 2, A, OTHER), d: { ...commentBy(s + 2, A, OTHER).d, mentionIds: [ME] } };
  socket().push({ t: "d", a: [commentBy(s + 1, A, OTHER), mention] });
  expect(store.inbox.rows.map((r) => r.events.map((e) => [e.id, e.kind]))).toStrictEqual([[[s + 2, "mention"]]]);

  // Undoing an archive puts back the inbox marks from before the choice, not the choice.
  store.inbox.archive([A]);
  store.inbox.restore(before);
  expect(store.inbox.marksOf([A]).map((m) => [m.archivedId, m.subscribed, m.subscribedId])).toStrictEqual([
    [0, false, s],
  ]);

  store.inbox.subscribe(A, true);
  socket().push({ t: "d", a: [commentBy(s + 3, A, OTHER)] });
  expect(store.inbox.rows[0]!.events.map((e) => e.kind)).toStrictEqual(["mention", "comment"]);
  store.dispose();
});
