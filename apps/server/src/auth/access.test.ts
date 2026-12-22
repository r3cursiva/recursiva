// Which of a person's workspaces each list shows, by role (RSVA-428: one query, auth/access.ts workspacesOf, behind
// the switcher, the notification settings, the bot's writable workspaces and the mails' readable ones).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { WorkspaceListItem } from "@rsva/protocol";
import { eq } from "drizzle-orm";
import { db, schema } from "../db.ts";
import { workspacesOf } from "./access.ts";
import { addMember, asToken, asUser, fetchAs, importFixture, startServer, type Fixture } from "../test/helpers.ts";
import { writable } from "../telegram/fields.ts";

let server: Awaited<ReturnType<typeof startServer>>;
/** The person is owner, member, guest, and something no role is ("boss": bad data), of workspaces named A, B, C, D. */
const ws: Record<"owner" | "member" | "guest" | "boss", Fixture> = {} as never;
let me: string;
beforeAll(async () => {
  const [s, ...made] = await Promise.all([
    startServer(),
    importFixture(),
    importFixture(),
    importFixture(),
    importFixture(),
  ]);
  server = s;
  (["owner", "member", "guest", "boss"] as const).forEach((role, i) => (ws[role] = made[i]!));
  me = (await addMember(ws.member.workspaceId, "member")).id;
  for (const role of ["owner", "guest", "boss"] as const)
    await db.insert(schema.member).values({ workspaceId: ws[role].workspaceId, userId: me, role });
  for (const [role, name] of [
    ["owner", "A"],
    ["member", "B"],
    ["guest", "C"],
    ["boss", "D"],
  ] as const)
    await db
      .update(schema.workspace)
      .set({ name: `${name} ${ws[role].slug}` })
      .where(eq(schema.workspace.id, ws[role].workspaceId));
});
afterAll(() => server.close());

const slugs = (list: { slug: string }[]) =>
  list.map((w) => w.slug).filter((s) => Object.values(ws).some((w) => w.slug === s));

test("the switcher lists what the person may open: owner and member, not guest or a row with no known role; a token its one workspace", async () => {
  const list = (await (await fetchAs(await asUser(me))(`${server.url}/sync/workspaces`)).json()) as WorkspaceListItem[];
  expect(slugs(list)).toStrictEqual([ws.owner.slug, ws.member.slug]);
  expect(list.map((w) => w.role)).toStrictEqual(["owner", "member"]);
  const token = (await (
    await fetchAs(await asToken(ws.member.workspaceId, me, "read"))(`${server.url}/sync/workspaces`)
  ).json()) as WorkspaceListItem[];
  expect(slugs(token)).toStrictEqual([ws.member.slug]);
});

test("notification settings list every membership, a guest's too, by name; a row with no known role is none", async () => {
  const r = (await (await fetchAs(await asUser(me))(`${server.url}/auth/notifications`)).json()) as {
    workspaces: { slug: string; role: string }[];
  };
  expect(slugs(r.workspaces)).toStrictEqual([ws.owner.slug, ws.member.slug, ws.guest.slug]);
  expect(r.workspaces.map((w) => w.role)).toStrictEqual(["owner", "member", "guest"]);
});

test("the bot creates issues where the role writes issues: owner and member, the given one first", async () => {
  expect(slugs(await writable(me))).toStrictEqual([ws.owner.slug, ws.member.slug]);
  expect(slugs(await writable(me, ws.member.workspaceId))).toStrictEqual([ws.member.slug, ws.owner.slug]);
  expect((await writable(me)).map((w) => [w.workspaceId, w.role])).toStrictEqual([
    [ws.owner.workspaceId, "owner"],
    [ws.member.workspaceId, "member"],
  ]);
});

test("what the person may read (mails, the bot's /my, /inbox and cards): owner and member; with a capability, by the role alone", async () => {
  expect(slugs(await workspacesOf(me, "read"))).toStrictEqual([ws.owner.slug, ws.member.slug]);
  expect(slugs(await workspacesOf(me, "members.manage"))).toStrictEqual([ws.owner.slug]);
  // A workspace may open labels to members (member rights); the role alone, which is what this reads, does not reach them.
  expect(slugs(await workspacesOf(me, "labels.write"))).toStrictEqual([ws.owner.slug]);
});
