// Archive, delete and restore in the engine (PLNR-33): plain field edits, so the shelves follow at once and a rejection
// puts the issue back; the sub-issue index hides what is archived or deleted.
import { expect, test } from "bun:test";
import type { Action } from "@rsva/protocol";
import { DONE, ISSUE, online, PROJECT } from "./fake.ts";

const [A, B] = ISSUE;
const U = (id: number, mid: string, d: Record<string, unknown>): Action => ({ id, m: "Issue", mid, a: "U", d });
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

test("archive moves the issue to its shelf at once; archiving it again sends nothing; a rejection puts it back", async () => {
  const { store, socket } = await online();
  store.updateIssue(A, { archivedAt: "2026-10-29T10:00:00Z" });
  expect(!ids(store.issuesOf(PROJECT)).includes(A)).toBeTruthy();
  expect(ids(store.issuesOf(PROJECT, "archived"))).toStrictEqual([A]);
  store.updateIssue(A, { archivedAt: "2026-10-29T11:00:00Z" });
  const sent = socket().frames("tx");
  expect(sent.length, "already archived: not a change").toBe(1);
  socket().push({
    t: "rej",
    id: sent[0]!.id,
    code: "invalid",
    msg: "only completed or cancelled issues can be archived",
  });
  expect(ids(store.issuesOf(PROJECT)).includes(A)).toBeTruthy();
  expect(store.issuesOf(PROJECT, "archived")).toStrictEqual([]);
  store.dispose();
});

test("a deleted sub-issue leaves its parent's list and the lists, stays in the trash and in the whole tree", async () => {
  const { store, socket } = await online();
  socket().push({ t: "d", a: [U(11, B, { parentId: A })] });
  expect(ids(store.subIssuesOf(A))).toStrictEqual([B]);
  expect(store.mayDelete(store.issues.get(B)!), "the owner, who created it").toBeTruthy();
  store.updateIssue(B, { deletedAt: "2026-10-29T10:00:00Z" });
  expect(store.subIssuesOf(A)).toStrictEqual([]);
  expect(ids(store.subIssuesOf(A, true))).toStrictEqual([B]);
  expect(ids(store.issuesOf(PROJECT, "deleted"))).toStrictEqual([B]);
  expect(!ids(store.issuesOf(PROJECT)).includes(B)).toBeTruthy();
  // Restoring is the same field back to null.
  store.updateIssue(B, { deletedAt: null });
  expect(ids(store.subIssuesOf(A))).toStrictEqual([B]);
  expect(store.issuesOf(PROJECT, "deleted")).toStrictEqual([]);
  store.dispose();
});

test("an urgent project counts only active issues and follows edits", async () => {
  const { store } = await online();
  expect(store.hasUrgent(PROJECT)).toBe(false);
  store.updateIssue(A, { priority: 1 });
  expect(store.hasUrgent(PROJECT)).toBe(true);
  store.updateIssue(A, { stateId: DONE });
  expect(store.hasUrgent(PROJECT), "completed").toBe(false);
  store.dispose();
});

test("the active count leaves out closed, archived and deleted issues, and follows edits and rejections", async () => {
  const { store, socket } = await online();
  expect(store.activeCount(PROJECT)).toBe(3);
  store.updateIssue(A, { stateId: DONE });
  expect(store.activeCount(PROJECT), "completed").toBe(2);
  store.updateIssue(A, { archivedAt: "2026-10-29T10:00:00Z" });
  store.updateIssue(B, { deletedAt: "2026-10-29T10:00:00Z" });
  expect(store.activeCount(PROJECT), "archived and deleted").toBe(1);
  const sent = socket().frames("tx");
  socket().push({ t: "rej", id: sent.at(-1)!.id, code: "forbidden", msg: "not yours" });
  expect(store.activeCount(PROJECT), "the deletion was rejected").toBe(2);
  store.dispose();
});

test("Delete permanently (RSVA-457): a live issue sends nothing; one in the trash goes at once, and a refusal puts it back there", async () => {
  const { store, socket } = await online();
  store.purgeIssue(A);
  expect(socket().frames("tx"), "only an issue in the trash is deleted for good").toStrictEqual([]);
  store.updateIssue(A, { deletedAt: "2026-11-07T10:00:00Z" });
  store.purgeIssue(A);
  const sent = socket().frames("tx");
  expect(sent.at(-1)!.ops).toStrictEqual([{ op: "delete", m: "Issue", id: A }]);
  expect(store.issues.get(A)).toBe(undefined);
  expect(store.issuesOf(PROJECT, "deleted")).toStrictEqual([]);
  socket().push({
    t: "rej",
    id: sent.at(-1)!.id,
    code: "forbidden",
    msg: "only the issue's creator or an admin deletes it permanently",
  });
  expect(ids(store.issuesOf(PROJECT, "deleted"))).toStrictEqual([A]);
  store.dispose();
});

test("an issue deleted for good elsewhere goes from the copy with its links", async () => {
  const { store, socket } = await online();
  socket().push({
    t: "d",
    a: [
      {
        id: 11,
        m: "Attachment",
        mid: "a1",
        a: "I",
        d: { issueId: A, url: "https://example.com/a", title: "a link", kind: "link" },
      },
    ],
  });
  expect(store.attachmentsOf(A).length).toBe(1);
  socket().push({ t: "d", a: [{ id: 12, m: "Issue", mid: A, a: "D", d: { projectId: PROJECT } }] });
  expect(store.issues.get(A)).toBe(undefined);
  expect(store.attachmentsOf(A)).toStrictEqual([]);
  store.dispose();
});
