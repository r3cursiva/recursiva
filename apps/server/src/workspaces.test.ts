import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { CLOSE_FORBIDDEN, newProjectOps, type InviteResult, type InviteView, type PendingInvite } from "@rsva/protocol";
import { and, eq, isNull } from "drizzle-orm";
import type { Mail } from "./auth/mail.ts";
import { db, schema } from "./db.ts";
import { snapshot } from "./sync/bootstrap.ts";
import { addMember as join } from "./sync/members.ts";
import { applyServerChange, applyTx } from "./sync/write.ts";
import { forgetSessions, sweepSessions } from "./auth/sessions.ts";
import {
  addMember,
  asToken,
  asUser,
  Client,
  delay,
  fetchAs,
  importFixture,
  mailbox,
  ORIGIN,
  rejects,
  slug,
  startServer,
  type Fixture,
} from "./test/helpers.ts";

const { member, user, workflowState, project, syncAction } = schema;

let server: Awaited<ReturnType<typeof startServer>>;
let ws: Fixture;
const { mails, mailer, mailTo } = mailbox();
beforeAll(async () => {
  [server, ws] = await Promise.all([startServer({ mailer }), importFixture()]);
});
afterAll(() => server.close());

const json = { "content-type": "application/json" };
const post = async (headers: Record<string, string>, path: string, body?: unknown) =>
  fetchAs(headers)(`${server.url}${path}`, { method: "POST", headers: json, body: JSON.stringify(body ?? {}) });

const linkSecret = (m: Mail) => /\/join\/([A-Za-z0-9_-]+)/.exec(m.text)![1]!;
const roleIn = async (workspaceId: string, userId: string) =>
  (
    await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)))
  )[0]?.role ?? null;

async function invite(email: string, role = "member", as = ws.ownerId): Promise<string> {
  const r = await post(await asUser(as), `/api/v1/workspaces/${ws.slug}/invites`, { emails: [email], role });
  expect(r.status).toBe(201);
  return linkSecret(await mailTo(email.toLowerCase()));
}

test("an invited address without an account signs in with a code, gets an account and joins", async () => {
  const email = `New.Person-${randomUUID().slice(0, 6)}@example.test`;
  const lower = email.toLowerCase();
  const secret = await invite(email);

  // The link shows the invite to anyone holding it; a made-up one says nothing.
  const view = (await (await fetch(`${server.url}/api/v1/invites/${secret}`)).json()) as InviteView;
  expect(view.email).toBe(lower);
  expect(view.workspace.slug).toBe(ws.slug);
  expect(view.role).toBe("member");
  expect((await fetch(`${server.url}/api/v1/invites/nope`)).status).toBe(404);

  // The code goes out although the address has no account yet; the account comes with the first sign-in.
  expect((await post({ origin: ORIGIN }, "/auth/code", { email })).status).toBe(204);
  const code = /(\d{6})/.exec((await mailTo(lower)).text)![1]!;
  const signed = await post({ origin: ORIGIN }, "/auth/verify", { email, code });
  expect(signed.status).toBe(200);
  const me = ((await signed.json()) as { user: { id: string; name: string } }).user;
  expect(me.name.split(" ")[0]).toBe("New");
  const cookie = signed.headers
    .getSetCookie()
    .find((c) => c.startsWith("rsva_sid="))!
    .split(";")[0]!;
  const asNew = { cookie, origin: ORIGIN };

  // Before joining, the person sees the invite in their own list.
  const mine = (await (await fetchAs(asNew)(`${server.url}/api/v1/me/invites`)).json()) as { invites: InviteView[] };
  expect(mine.invites.map((i) => i.workspace.slug)).toStrictEqual([ws.slug]);

  const joined = await post(asNew, `/api/v1/invites/${secret}/accept`);
  expect(joined.status).toBe(200);
  expect(await joined.json()).toStrictEqual({ slug: ws.slug });
  expect(await roleIn(ws.workspaceId, me.id)).toBe("member");
  // A used link is dead.
  expect((await fetch(`${server.url}/api/v1/invites/${secret}`)).status).toBe(404);
  expect((await post(asNew, `/api/v1/invites/${secret}/accept`)).status).toBe(404);

  // The snapshot lists the new member with their role.
  for await (const l of snapshot(ws.slug, undefined)) {
    if (l.t !== "b" || l.m !== "User") continue;
    const id = l.c.indexOf("id");
    const role = l.c.indexOf("role");
    expect(l.r.find((r) => r[id] === me.id)?.[role]).toBe("member");
  }
});

test("only admins invite, from a browser; the link works only for its address", async () => {
  const plain = await addMember(ws.workspaceId, "member");
  const admin = await addMember(ws.workspaceId, "admin");
  expect(
    (
      await post(await asUser(plain.id), `/api/v1/workspaces/${ws.slug}/invites`, {
        emails: ["x@example.test"],
        role: "member",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await post(await asToken(ws.workspaceId, ws.ownerId), `/api/v1/workspaces/${ws.slug}/invites`, {
        emails: ["x@example.test"],
        role: "member",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await post(await asUser(admin.id), `/api/v1/workspaces/${ws.slug}/invites`, {
        emails: ["x@example.test"],
        role: "owner",
      })
    ).status,
  ).toBe(400);

  // Members already in the workspace are left out, not invited.
  const r = await post(await asUser(admin.id), `/api/v1/workspaces/${ws.slug}/invites`, {
    emails: [plain.email, "Someone@Example.test"],
    role: "admin",
  });
  const res = (await r.json()) as InviteResult;
  expect(res.members).toStrictEqual([plain.email]);
  expect(res.invited.map((i) => [i.email, i.role])).toStrictEqual([["someone@example.test", "admin"]]);
  const secret = linkSecret(await mailTo("someone@example.test"));

  // Another account cannot use it.
  const accepted = await post(await asUser(plain.id), `/api/v1/invites/${secret}/accept`);
  expect(accepted.status).toBe(403);
  expect(((await accepted.json()) as { error: string }).error).toBe("wrong_account");
});

test("an invite stops working when its sender is no longer an admin", async () => {
  const admin = await addMember(ws.workspaceId, "admin");
  const email = `late-${randomUUID().slice(0, 6)}@example.test`;
  const secret = await invite(email, "admin", admin.id);
  expect((await fetch(`${server.url}/api/v1/invites/${secret}`)).status).toBe(200);
  await applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [
    { op: "update", m: "User", id: admin.id, set: { role: "member" } },
  ]);
  expect((await fetch(`${server.url}/api/v1/invites/${secret}`)).status).toBe(404);
  expect((await post({ origin: ORIGIN }, "/auth/code", { email })).status).toBe(204);
  await delay(100);
  expect(
    mails.some((m) => m.to === email),
    "the address may not sign in on a dead invite",
  ).toBe(false);
});

test("an expired link is dead for the invited person but stays in the admins' list to send again", async () => {
  const email = `old-${randomUUID().slice(0, 6)}@example.test`;
  const secret = await invite(email);
  await db
    .update(schema.invite)
    .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    .where(eq(schema.invite.email, email));
  expect((await fetch(`${server.url}/api/v1/invites/${secret}`)).status).toBe(404);
  const list = (await (
    await fetchAs(await asUser(ws.ownerId))(`${server.url}/api/v1/workspaces/${ws.slug}/invites`)
  ).json()) as { invites: PendingInvite[] };
  expect(list.invites.some((i) => i.email === email)).toBeTruthy();
});

test("resending replaces the link, revoking kills it, declining takes it off the person's list", async () => {
  const email = `again-${randomUUID().slice(0, 6)}@example.test`;
  const first = await invite(email);
  const owner = await asUser(ws.ownerId);
  const list = async () =>
    (
      (await (await fetchAs(owner)(`${server.url}/api/v1/workspaces/${ws.slug}/invites`)).json()) as {
        invites: PendingInvite[];
      }
    ).invites;
  const id = (await list()).find((i) => i.email === email)!.id;

  expect((await post(owner, `/api/v1/workspaces/${ws.slug}/invites/${id}/resend`)).status).toBe(200);
  const second = linkSecret(await mailTo(email));
  expect((await fetch(`${server.url}/api/v1/invites/${first}`)).status).toBe(404);
  expect((await fetch(`${server.url}/api/v1/invites/${second}`)).status).toBe(200);

  // A second invite to the same address is the same invite.
  await invite(email, "admin");
  expect((await list()).filter((i) => i.email === email).length).toBe(1);

  expect(
    (await fetchAs(owner)(`${server.url}/api/v1/workspaces/${ws.slug}/invites/${id}`, { method: "DELETE" })).status,
  ).toBe(204);
  expect((await list()).some((i) => i.email === email)).toBe(false);

  // Revoked, the address may not sign in any more: no code goes out.
  expect((await post({ origin: ORIGIN }, "/auth/code", { email })).status).toBe(204);
  await delay(100);
  expect(mails.some((m) => m.to === email)).toBe(false);
});

test("roles: admins change and remove members; nobody changes the owner or their own role", async () => {
  const admin = await addMember(ws.workspaceId, "admin");
  const plain = await addMember(ws.workspaceId, "member");
  const other = await addMember(ws.workspaceId, "member");
  const as = (who: string, ops: Parameters<typeof applyTx>[3]) => applyTx(ws.workspaceId, who, randomUUID(), ops);

  const promoted = await as(admin.id, [{ op: "update", m: "User", id: plain.id, set: { role: "admin" } }]);
  expect(promoted.actions.map((a) => [a.m, a.a, a.d])).toStrictEqual([["User", "U", { role: "admin" }]]);
  await rejects(as(other.id, [{ op: "update", m: "User", id: admin.id, set: { role: "member" } }]), "forbidden");
  await rejects(as(admin.id, [{ op: "update", m: "User", id: ws.ownerId, set: { role: "member" } }]), "forbidden");
  await rejects(as(admin.id, [{ op: "update", m: "User", id: admin.id, set: { role: "member" } }]), "forbidden");
  await rejects(as(admin.id, [{ op: "update", m: "User", id: randomUUID(), set: { role: "member" } }]), "not_found");
  await rejects(as(admin.id, [{ op: "update", m: "User", id: plain.id, set: { role: "owner" as never } }]), "invalid");
  // An agent stays at most a member, as the import keeps it: an admin agent could change the rules agents work under.
  await rejects(
    as(admin.id, [{ op: "update", m: "User", id: ws.agentId, set: { role: "admin" } }]),
    "forbidden",
    /agent/,
  );
  expect(await roleIn(ws.workspaceId, ws.agentId)).toBe("member");

  // A removed member's open socket closes at once; the others get role null and keep the name.
  const token = await asToken(ws.workspaceId, other.id);
  const theirs = await Client.open(server.url, await asUser(other.id));
  theirs.send({ t: "sub", ws: ws.slug, s: 0 });
  await theirs.next((f) => f.t === "d" || f.t === "resync", 3000).catch(() => null);
  const closed = theirs.closed;
  const removed = await as(admin.id, [{ op: "delete", m: "User", id: other.id }]);
  expect(removed.actions[0]!.d).toStrictEqual({ role: null });
  expect(await closed).toBe(CLOSE_FORBIDDEN);
  expect(await roleIn(ws.workspaceId, other.id)).toBe(null);
  // No workspace and no invite left: no session either, neither the old one nor a new one.
  expect((await fetchAs(await asUser(other.id))(`${server.url}/sync/bootstrap?ws=${ws.slug}`)).status).toBe(401);
  expect((await db.select().from(schema.session).where(eq(schema.session.userId, other.id))).length).toBe(0);
  // Their tokens end with the membership: inviting them back does not revive them.
  const live = await db
    .select()
    .from(schema.apiToken)
    .where(and(eq(schema.apiToken.userId, other.id), isNull(schema.apiToken.revokedAt)));
  expect(live.length).toBe(0);
  expect((await fetch(`${server.url}/api/v1/workspaces/${ws.slug}/issues`, { headers: token })).status).toBe(401);
});

test("a removed member's address leaves the workspace's log; the name stays (RSVA-609)", async () => {
  const email = `gone-${randomUUID().slice(0, 8)}@example.test`;
  const [u] = await db.insert(user).values({ email, name: "Gone Person", kind: "human" }).returning({ id: user.id });
  await applyServerChange(ws.workspaceId, u!.id, async (tx) => [(await join(tx, ws.workspaceId, u!.id, "member"))!]);
  const logged = async () =>
    JSON.stringify(
      await db
        .select({ d: syncAction.data, p: syncAction.prev })
        .from(syncAction)
        .where(and(eq(syncAction.workspaceId, ws.workspaceId), eq(syncAction.modelId, u!.id))),
    );
  expect((await logged()).includes(email), "a member's address is in the log, as in the snapshot").toBeTruthy();
  await applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [{ op: "delete", m: "User", id: u!.id }]);
  expect(!(await logged()).includes(email), "a catch-up hands no member the address of someone who left").toBeTruthy();
  expect((await logged()).includes("Gone Person")).toBeTruthy();
});

test("leaving: a member leaves through the API, the owner cannot", async () => {
  const leaver = await addMember(ws.workspaceId, "member");
  expect((await post(await asUser(leaver.id), `/api/v1/workspaces/${ws.slug}/leave`)).status).toBe(204);
  expect(await roleIn(ws.workspaceId, leaver.id)).toBe(null);
  const owner = await post(await asUser(ws.ownerId), `/api/v1/workspaces/${ws.slug}/leave`);
  expect(owner.status).toBe(403);
  expect(await roleIn(ws.workspaceId, ws.ownerId)).toBe("owner");
});

/** Lists the fixture's owner in RSVA_WORKSPACE_CREATORS for one test. */
async function asCreator(f: () => Promise<void>): Promise<void> {
  const before = process.env.RSVA_WORKSPACE_CREATORS;
  process.env.RSVA_WORKSPACE_CREATORS = `elsewhere@example.test,OWNER@${ws.slug}.test`;
  try {
    await f();
  } finally {
    if (before === undefined) delete process.env.RSVA_WORKSPACE_CREATORS;
    else process.env.RSVA_WORKSPACE_CREATORS = before;
  }
}

test("only the people RSVA_WORKSPACE_CREATORS lists create workspaces; unset, nobody", async () => {
  const body = { name: "Mine", slug: slug("mine"), color: null, projects: [] };
  const member = await asUser((await addMember(ws.workspaceId, "member")).id);
  const owner = await asUser(ws.ownerId);
  delete process.env.RSVA_WORKSPACE_CREATORS;
  for (const who of [owner, member]) {
    const r = await post(who, "/api/v1/workspaces", body);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { message: string }).message).toMatch(/limited/);
    expect((await fetchAs(who)(`${server.url}/api/v1/workspace-slugs/${body.slug}`)).status).toBe(403);
  }
  await asCreator(async () => {
    expect((await post(member, "/api/v1/workspaces", body)).status).toBe(403);
    expect((await post(owner, "/api/v1/workspaces", body)).status).toBe(201);
  });
});

test("a new workspace: the address is checked, the creator owns it, projects get the default workflow", () =>
  asCreator(async () => {
    const owner = await asUser(ws.ownerId);
    const check = async (s: string) =>
      (await (await fetchAs(owner)(`${server.url}/api/v1/workspace-slugs/${s}`)).json()) as { available: boolean };
    expect((await check(ws.slug)).available).toBe(false);
    expect((await check("join")).available).toBe(false);
    // /notify/unsubscribe is the server's page (RSVA-619): a workspace at that address would sit under it.
    expect((await check("notify")).available).toBe(false);
    expect((await check("Bad Slug")).available).toBe(false);
    // A browser reads these as a host in "//3405803781/x".
    for (const host of ["3405803781", "0x7f000001", "123"]) expect((await check(host)).available, host).toBe(false);
    expect((await check(slug("0x"))).available).toBe(true);
    const fresh = slug("new");
    expect((await check(fresh)).available).toBe(true);

    const body = {
      name: "Fresh",
      slug: fresh,
      color: "teal",
      projects: [
        { name: "Engineering", key: "ENG" },
        { name: "Design", key: "DES" },
      ],
    };
    expect(
      (await post(owner, "/api/v1/workspaces", { ...body, projects: [body.projects[0], body.projects[0]] })).status,
    ).toBe(400);
    expect((await post(await asToken(ws.workspaceId, ws.ownerId), "/api/v1/workspaces", body)).status).toBe(403);
    // Asked for before it exists, the slug is remembered as missing (auth/access.ts): creating it forgets that at once.
    expect((await fetchAs(owner)(`${server.url}/sync/bootstrap?ws=${fresh}`)).status).toBe(404);
    const r = await post(owner, "/api/v1/workspaces", body);
    expect(r.status).toBe(201);
    expect((await post(owner, "/api/v1/workspaces", body)).status).toBe(409);

    const [w] = await db.select().from(schema.workspace).where(eq(schema.workspace.slug, fresh));
    expect(w!.color).toBe("teal");
    expect(await roleIn(w!.id, ws.ownerId)).toBe("owner");
    const projects = await db.select().from(project).where(eq(project.workspaceId, w!.id));
    expect(projects.map((p) => p.key).sort()).toStrictEqual(["DES", "ENG"]);
    const states = await db.select().from(workflowState).where(eq(workflowState.projectId, projects[0]!.id));
    expect(states.filter((s) => s.isDefault).map((s) => s.name)).toStrictEqual(["Backlog"]);
    expect(states.length).toBe(5);
    expect((await fetchAs(owner)(`${server.url}/sync/bootstrap?ws=${fresh}`)).status).toBe(200);
    expect((await post(owner, "/api/v1/workspaces", { ...body, slug: "3405803781" })).status).toBe(409);

    // A project made later, through the write pipeline (New project, the agent API), gets the very same workflow: one source
    // of the default states (RSVA-428).
    const later = randomUUID();
    await applyTx(
      w!.id,
      ws.ownerId,
      randomUUID(),
      newProjectOps(later, { name: "Later", key: "LAT" }, randomUUID),
      true,
    );
    const shape = async (projectId: string) =>
      (
        await db
          .select()
          .from(workflowState)
          .where(eq(workflowState.projectId, projectId))
          .orderBy(workflowState.position)
      ).map((s) => ({
        name: s.name,
        group: s.group,
        position: s.position,
        isDefault: s.isDefault,
        onlyPeople: s.onlyPeople,
        color: s.color,
      }));
    expect(await shape(later)).toStrictEqual(await shape(projects[0]!.id));
    const [made] = await db.select().from(project).where(eq(project.id, later));
    expect(made!.color).toBe(projects[0]!.color);
  }));

test("someone without a workspace keeps a session only while invited, and signs in only while invited", async () => {
  const [u] = await db
    .insert(user)
    .values({ email: `solo-${randomUUID().slice(0, 6)}@example.test`, name: "Solo" })
    .returning();
  expect((await post({ origin: ORIGIN }, "/auth/code", { email: u!.email })).status).toBe(204);
  await delay(100);
  expect(
    mails.some((m) => m.to === u!.email),
    "no workspace and no invite: no code",
  ).toBe(false);
  expect((await fetchAs(await asUser(u!.id))(`${server.url}/auth/me`)).status, "nor a session").toBe(401);
  await invite(u!.email);
  expect((await post({ origin: ORIGIN }, "/auth/code", { email: u!.email })).status).toBe(204);
  expect((await mailTo(u!.email)).subject).toMatch(/recursiva code/);
  const me = await asUser(u!.id);
  expect((await fetchAs(me)(`${server.url}/auth/me`)).status).toBe(200);
  const [mine] = await (
    await fetchAs(me)(`${server.url}/api/v1/me/invites`)
  )
    .json()
    .then((r) => (r as { invites: InviteView[] }).invites);

  // Declining the last invite ends the session at once (the cached one too).
  expect((await post(me, `/api/v1/me/invites/${mine!.id}/decline`)).status).toBe(204);
  expect((await fetchAs(me)(`${server.url}/auth/me`)).status).toBe(401);
  expect((await db.select().from(schema.session).where(eq(schema.session.userId, u!.id))).length).toBe(0);
});

test("a session ends when its person's last membership or invite does: removed, left, revoked, expired", async () => {
  const other = await importFixture();
  const solo = await addMember(ws.workspaceId, "member");
  const s = await asUser(solo.id);
  const status = async (h: Record<string, string>) => (await fetchAs(h)(`${server.url}/auth/me`)).status;
  expect(await status(s)).toBe(200);

  // Left the only workspace while invited elsewhere: still signed in, and the invite page works.
  const inviteBack = await post(await asUser(other.ownerId), `/api/v1/workspaces/${other.slug}/invites`, {
    emails: [solo.email],
    role: "member",
  });
  const [pendingInvite] = ((await inviteBack.json()) as InviteResult).invited;
  await mailTo(solo.email);
  expect((await post(s, `/api/v1/workspaces/${ws.slug}/leave`)).status).toBe(204);
  expect(await status(s)).toBe(200);
  expect((await fetchAs(s)(`${server.url}/api/v1/me/invites`)).status).toBe(200);
  // Making a workspace does not bring them back: they are not a creator.
  expect(
    (await post(s, "/api/v1/workspaces", { name: "Back door", slug: slug("bd"), color: null, projects: [] })).status,
  ).toBe(403);

  // The admin revokes it: the session ends at once, every one of that person's.
  const second = await asUser(solo.id);
  expect(
    (
      await fetch(`${server.url}/api/v1/workspaces/${other.slug}/invites/${pendingInvite!.id}`, {
        method: "DELETE",
        headers: await asUser(other.ownerId),
      })
    ).status,
  ).toBe(204);
  expect(await status(s)).toBe(401);
  expect(await status(second)).toBe(401);
  expect((await db.select().from(schema.session).where(eq(schema.session.userId, solo.id))).length).toBe(0);

  // An invite that runs out ends it on the next check (cached for a minute; dropped here).
  const late = await addMember(other.workspaceId, "member");
  const lateSession = await asUser(late.id);
  await db.insert(schema.invite).values({
    workspaceId: ws.workspaceId,
    email: late.email,
    role: "member",
    hash: randomUUID(),
    invitedById: ws.ownerId,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await db.delete(member).where(eq(member.userId, late.id));
  forgetSessions();
  expect(await status(lateSession), "invited: still signed in").toBe(200);
  await db
    .update(schema.invite)
    .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    .where(eq(schema.invite.email, late.email));
  expect(await status(lateSession), "cached for up to a minute").toBe(200);
  forgetSessions();
  expect(await status(lateSession)).toBe(401);

  // The hourly sweep deletes sessions of people who lost every reason while away.
  const away = await addMember(other.workspaceId, "member");
  await asUser(away.id);
  await db.delete(member).where(eq(member.userId, away.id));
  const swept = await sweepSessions();
  expect(swept.length >= 1).toBeTruthy();
  expect((await db.select().from(schema.session).where(eq(schema.session.userId, away.id))).length).toBe(0);
});
