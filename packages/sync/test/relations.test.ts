// Relations and links in the engine (PLNR-49): both ends read through the pool's index, one transaction per change,
// a rejection puts the pair back; links are cleaned as the server stores them.
import { expect, test } from "bun:test";
import type { Action } from "@rsva/protocol";
import { DONE, ISSUE, online } from "./fake.ts";

const [A, B, C] = ISSUE;
const keys = (xs: { id: string }[]) => xs.map((x) => x.id);

test("both ends: blocked by / blocks, related from either side, duplicate of / duplicates; blocked only while the blocker is open", async () => {
  const { store, socket } = await online();
  store.addRelation(A, "blocks", B);
  store.addRelation(C, "related", A);
  store.addRelation(C, "duplicateOf", B);
  expect(socket().frames("tx").length, "one transaction per change").toBe(3);
  expect(store.issues.get(B)!.blockedByIds, "blocks is stored on the other end").toStrictEqual([A]);
  expect(keys(store.relationsOf(A).blocks)).toStrictEqual([B]);
  expect(keys(store.relationsOf(B).blockedBy)).toStrictEqual([A]);
  expect(keys(store.relationsOf(A).related)).toStrictEqual([C]);
  expect(keys(store.relationsOf(B).duplicates)).toStrictEqual([C]);
  expect(store.relationsOf(C).duplicateOf?.id).toBe(B);
  expect(store.isBlocked(store.issues.get(B)!)).toBeTruthy();
  expect(store.isBlocking(store.issues.get(A)!)).toBeTruthy();
  expect(!store.isBlocking(store.issues.get(C)!), "nobody waits on it").toBeTruthy();
  socket().push({ t: "d", a: [{ id: 11, m: "Issue", mid: A, a: "U", d: { stateId: DONE } } satisfies Action] });
  expect(!store.isBlocked(store.issues.get(B)!), "a closed blocker blocks no more").toBeTruthy();
  expect(!store.isBlocking(store.issues.get(A)!), "nor does it count as blocking").toBeTruthy();
  store.dispose();
});

test("another kind for the pair moves it in one transaction; a rejection restores the old relation", async () => {
  const { store, socket } = await online();
  store.addRelation(A, "related", B);
  store.addRelation(A, "blockedBy", B);
  const tx = socket().frames("tx").at(-1)!;
  expect(tx.ops.length, "related and blockedBy are both on A: one op").toBe(1);
  expect([store.issues.get(A)!.relatedIds, store.issues.get(A)!.blockedByIds]).toStrictEqual([[], [B]]);
  socket().push({ t: "rej", id: tx.id, code: "bad_ref", msg: "no" });
  expect([store.issues.get(A)!.relatedIds, store.issues.get(A)!.blockedByIds]).toStrictEqual([[B], []]);
  store.removeRelation(B, A);
  expect(store.issues.get(A)!.relatedIds, "removed from whichever end holds it").toStrictEqual([]);
  store.dispose();
});

test("links: the address is cleaned and typed at once; a bad one adds nothing", async () => {
  const { store, socket } = await online();
  expect(store.addLink(A, "javascript:alert(1)")).toBe(null);
  const l = store.addLink(A, " https://github.com/acme/app/pull/5 ", "  PR\n")!;
  expect([l.url, l.kind, l.title]).toStrictEqual(["https://github.com/acme/app/pull/5", "github_pr", "PR"]);
  store.updateLink(l.id, { url: "https://example.com/x" });
  expect(store.attachmentsOf(A)[0]!.kind).toBe("link");
  store.removeLink(l.id);
  expect(store.attachmentsOf(A)).toStrictEqual([]);
  expect(socket().frames("tx").length).toBe(3);
  store.dispose();
});

test("has a link: a link, a pull request or a commit counts, a file does not; live as links come and go (RSVA-174)", async () => {
  const { store, socket } = await online();
  const has = (id: string) => store.hasLink(store.issues.get(id)!);
  const at = (id: number, mid: string, issueId: string, kind: string) =>
    ({
      id,
      m: "Attachment",
      mid,
      a: "I",
      d: { issueId, url: `https://example.com/${mid}`, title: "", kind },
    }) satisfies Action;
  expect(!has(A)).toBeTruthy();
  socket().push({ t: "d", a: [at(11, "f1", A, "file"), at(12, "p1", B, "github_pr")] });
  expect(!has(A), "a file is not a link").toBeTruthy();
  expect(has(B)).toBeTruthy();
  socket().push({ t: "d", a: [at(13, "l1", A, "link")] });
  expect(has(A)).toBeTruthy();
  socket().push({ t: "d", a: [{ id: 14, m: "Attachment", mid: "l1", a: "D", d: { issueId: A } } satisfies Action] });
  expect(!has(A), "gone with its last link").toBeTruthy();
  store.dispose();
});
