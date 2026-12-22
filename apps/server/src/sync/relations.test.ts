// Relations between issues and links on an issue: the write pipeline's rules (PLNR-49).
import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "bun:test";
import type { Op } from "@rsva/protocol";
import { relationPatches, type IssuePatch } from "@rsva/schema/models";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../db.ts";
import { importFixture, issueWithRefs, rejects, type Fixture } from "../test/helpers.ts";
import { applyTx } from "./write.ts";

const { issue, attachment, syncAction } = schema;

let ws: Fixture;
let refs: Awaited<ReturnType<typeof issueWithRefs>>;
beforeAll(async () => {
  ws = await importFixture();
  refs = await issueWithRefs(ws.workspaceId);
});

const as = (actor: string, ops: Op[]) => applyTx(ws.workspaceId, actor, randomUUID(), ops);
const update = (id: string, set: IssuePatch & { deletedAt?: string | null }) =>
  as(ws.ownerId, [{ op: "update", m: "Issue", id, set }]);
const row = async (id: string) => (await db.select().from(issue).where(eq(issue.id, id)))[0]!;

async function newIssue(set: IssuePatch = {}): Promise<string> {
  const id = randomUUID();
  await as(ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id,
      projectId: refs.project.id,
      set: { title: "rel", stateId: refs.states[0]!.id, ...set },
    },
  ]);
  return id;
}

/** The ops the browser and the API send for a relation, from the rows as stored. */
async function relate(a: string, type: Parameters<typeof relationPatches>[2], b: string) {
  const ops: Op[] = relationPatches(await row(a), await row(b), type).map(({ id, set }) => ({
    op: "update",
    m: "Issue",
    id,
    set,
  }));
  return as(ws.ownerId, ops);
}

test("relations are fields of the issue: history from → to, read back from the row", async () => {
  const [a, b, c] = [await newIssue(), await newIssue(), await newIssue()];
  const r = await update(a, { blockedByIds: [b], relatedIds: [c] });
  expect(r.actions[0]!.d!.blockedByIds).toStrictEqual([b]);
  const [logged] = await db
    .select({ prev: syncAction.prev })
    .from(syncAction)
    .where(and(eq(syncAction.workspaceId, ws.workspaceId), eq(syncAction.id, r.s)));
  expect(logged!.prev).toStrictEqual({ blockedByIds: [], relatedIds: [] });
  expect([(await row(a)).blockedByIds, (await row(a)).relatedIds]).toStrictEqual([[b], [c]]);
  // Created with relations too.
  const d = await newIssue({ duplicateOfId: a });
  expect((await row(d)).duplicateOfId).toBe(a);
});

test("refused: itself, the same pair twice from either end, an issue elsewhere or deleted", async () => {
  const [a, b] = [await newIssue(), await newIssue()];
  await rejects(update(a, { blockedByIds: [a] }), "bad_ref", /itself/);
  await rejects(update(a, { blockedByIds: [b], relatedIds: [b] }), "bad_ref", /one relation/);
  await rejects(update(a, { blockedByIds: [b, b] }), "invalid", /listed twice/);
  await update(a, { blockedByIds: [b] });
  await rejects(update(b, { blockedByIds: [a] }), "bad_ref", /other way round/);
  await rejects(update(b, { duplicateOfId: a }), "bad_ref", /other way round/);
  await rejects(update(a, { relatedIds: [randomUUID()] }), "bad_ref", /not in the workspace/);
  const gone = await newIssue();
  await update(gone, { deletedAt: new Date().toISOString() });
  await rejects(update(a, { relatedIds: [gone] }), "bad_ref", /deleted/);
});

test("a blocker deleted later stays in the list: other relation edits still pass", async () => {
  const [a, b, c] = [await newIssue(), await newIssue(), await newIssue()];
  await update(a, { blockedByIds: [b] });
  await update(b, { deletedAt: new Date().toISOString() });
  await update(a, { blockedByIds: [b, c] });
  expect((await row(a)).blockedByIds).toStrictEqual([b, c]);
});

test("relationPatches: changing the kind moves the pair to the end that stores the new one, in one transaction", async () => {
  const [a, b] = [await newIssue(), await newIssue()];
  await relate(a, "related", b);
  expect((await row(a)).relatedIds).toStrictEqual([b]);
  // "a blocks b" is stored on b; the old relation on a goes in the same transaction, before the new one is checked.
  const r = await relate(a, "blocks", b);
  expect(r.actions.length).toBe(2);
  expect([(await row(a)).relatedIds, (await row(b)).blockedByIds]).toStrictEqual([[], [a]]);
  await relate(b, "duplicates", a);
  expect([(await row(b)).blockedByIds, (await row(a)).duplicateOfId]).toStrictEqual([[], b]);
  await relate(a, null, b);
  expect((await row(a)).duplicateOfId).toBe(null);
  // Nothing to remove: no ops, no transaction.
  expect(relationPatches(await row(a), await row(b), null)).toStrictEqual([]);
});

test("links: cleaned address, kind from the address, title cleaned; edit and remove; a deleted issue takes none", async () => {
  const a = await newIssue();
  const id = randomUUID();
  const r = await as(ws.ownerId, [
    {
      op: "create",
      m: "Attachment",
      id,
      set: { issueId: a, url: "  https://github.com/acme/app/pull/12/files ", title: "Fix\nlogin " },
    },
  ]);
  expect({ kind: r.actions[0]!.d!.kind, url: r.actions[0]!.d!.url, title: r.actions[0]!.d!.title }).toStrictEqual({
    kind: "github_pr",
    url: "https://github.com/acme/app/pull/12/files",
    title: "Fix login",
  });
  const e = await as(ws.agentId, [
    { op: "update", m: "Attachment", id, set: { url: "https://github.com/acme/app/commit/0123456789abcdef" } },
  ]);
  expect(e.actions[0]!.d).toStrictEqual({
    url: "https://github.com/acme/app/commit/0123456789abcdef",
    kind: "github_commit",
  });
  for (const url of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pw@example.com/",
    "not a url",
    `https://e.com/${"x".repeat(2100)}`,
  ]) {
    await rejects(
      as(ws.ownerId, [{ op: "create", m: "Attachment", id: randomUUID(), set: { issueId: a, url, title: "" } }]),
      "invalid",
    );
  }
  const d = await as(ws.ownerId, [{ op: "delete", m: "Attachment", id }]);
  expect(d.actions[0]!.d).toStrictEqual({ issueId: a });
  expect((await db.select().from(attachment).where(eq(attachment.id, id))).length).toBe(0);
  // Removing again is a no-op, as for reactions.
  expect((await as(ws.ownerId, [{ op: "delete", m: "Attachment", id }])).actions).toStrictEqual([]);
  await update(a, { deletedAt: new Date().toISOString() });
  await rejects(
    as(ws.ownerId, [
      { op: "create", m: "Attachment", id: randomUUID(), set: { issueId: a, url: "https://e.com", title: "" } },
    ]),
    "bad_ref",
  );
});
