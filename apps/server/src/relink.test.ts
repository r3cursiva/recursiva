import { randomUUID } from "node:crypto";
import { afterAll, expect, test } from "bun:test";
import type { Op } from "@rsva/protocol";
import { eq } from "drizzle-orm";
import { db, schema, sql } from "./db.ts";
import { moveLink, relink } from "./relink.ts";
import { applyTx } from "./sync/write.ts";
import { addMember, importFixture, issueWithRefs, lastSyncId } from "./test/helpers.ts";

afterAll(() => sql.end({ timeout: 1 }));
const { attachment, user } = schema;

test("only an address under the old repository moves, whatever its case", () => {
  expect(moveLink("https://github.com/r3cursiva/recursiva/pull/12")).toBe(
    "https://github.com/r3cursiva/recursiva-archive/pull/12",
  );
  expect(moveLink("https://GitHub.com/R3cursiva/Recursiva/commit/abc1234")).toBe(
    "https://github.com/r3cursiva/recursiva-archive/commit/abc1234",
  );
  for (const kept of [
    "https://github.com/r3cursiva/recursiva-archive/pull/12",
    "https://github.com/r3cursiva/recursiva",
    "https://github.com/r3cursiva/recursiva-internal/pull/1",
    "https://example.com/r3cursiva/recursiva/pull/1",
  ])
    expect(moveLink(kept), kept).toBe(null);
});

test("relink: a dry run counts; a run rewrites through the log what was made before the switch, and nothing else", async () => {
  const ws = await importFixture();
  const { issue: i } = await issueWithRefs(ws.workspaceId);
  const tx = (ops: Op[]) => applyTx(ws.workspaceId, ws.ownerId, randomUUID(), ops);
  const add = (url: string) => {
    const id = randomUUID();
    return tx([{ op: "create", m: "Attachment", id, set: { issueId: i.id, url, title: "" } } as Op]).then(() => id);
  };
  const old = await add("https://github.com/r3cursiva/recursiva/pull/12");
  const commit = await add("https://github.com/r3cursiva/recursiva/commit/0123456789abcdef");
  const archive = await add("https://github.com/r3cursiva/recursiva-archive/pull/3");
  const other = await add("https://example.com/r3cursiva/recursiva/pull/1");
  await new Promise((r) => setTimeout(r, 20));
  const before = new Date();
  await new Promise((r) => setTimeout(r, 20));
  const after_ = await add("https://github.com/r3cursiva/recursiva/pull/99");
  const url = async (id: string) =>
    (await db.select({ url: attachment.url, kind: attachment.kind }).from(attachment).where(eq(attachment.id, id)))[0]!;

  const mine = (found: Awaited<ReturnType<typeof relink>>) => found.filter((f) => f.ws === ws.slug);
  const seen = mine(await relink({ before }));
  expect(seen.map((f) => f.to).sort()).toStrictEqual([
    "https://github.com/r3cursiva/recursiva-archive/commit/0123456789abcdef",
    "https://github.com/r3cursiva/recursiva-archive/pull/12",
  ]);
  const logged = await lastSyncId(ws.workspaceId);

  const outsider = await addMember((await importFixture()).workspaceId, "member");
  await expect(relink({ before, as: outsider.email })).rejects.toThrow(/not a member/);
  await expect(relink({ before, as: "nobody@example.test" })).rejects.toThrow(/no user/);
  expect((await url(old)).url, "nothing written yet").toBe("https://github.com/r3cursiva/recursiva/pull/12");

  const [owner] = await db.select({ email: user.email }).from(user).where(eq(user.id, ws.ownerId));
  await relink({ before, as: owner!.email });
  expect(await url(old)).toStrictEqual({
    url: "https://github.com/r3cursiva/recursiva-archive/pull/12",
    kind: "github_pr",
  });
  expect((await url(commit)).url).toBe("https://github.com/r3cursiva/recursiva-archive/commit/0123456789abcdef");
  expect((await url(archive)).url).toBe("https://github.com/r3cursiva/recursiva-archive/pull/3");
  expect((await url(other)).url).toBe("https://example.com/r3cursiva/recursiva/pull/1");
  expect((await url(after_)).url, "made after the switch: the new repository's").toBe(
    "https://github.com/r3cursiva/recursiva/pull/99",
  );
  expect(await lastSyncId(ws.workspaceId), "one action per link").toBe(logged + 2);
  expect(mine(await relink({ before })).length, "run again: nothing left").toBe(0);
});
