import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { fromMarkdown } from "@rsva/editor/markdown";
import { generate } from "@rsva/fixtures";
import type { BundleHeader, BundleIssue, BundleLine, BundleUser } from "@rsva/schema/bundle";
import { and, eq, sql as dsql } from "drizzle-orm";
import { db, schema } from "./db.ts";
import { DiskBlobStore } from "./files/store.ts";
import { png as pngImage } from "./test/images.ts";
import { importBundle } from "./import.ts";
import { lastSyncId, slug } from "./test/helpers.ts";

const { project, workflowState, label, issue, document, member, syncAction, comment, reaction, user } = schema;

async function counts(workspaceId: string) {
  const one = async (q: Promise<{ n: number }[]>) => (await q)[0]!.n;
  const n = dsql<number>`count(*)::int`;
  return {
    members: await one(db.select({ n }).from(member).where(eq(member.workspaceId, workspaceId))),
    projects: await one(db.select({ n }).from(project).where(eq(project.workspaceId, workspaceId))),
    states: await one(
      db
        .select({ n })
        .from(workflowState)
        .innerJoin(project, eq(project.id, workflowState.projectId))
        .where(eq(project.workspaceId, workspaceId)),
    ),
    labels: await one(db.select({ n }).from(label).where(eq(label.workspaceId, workspaceId))),
    issues: await one(db.select({ n }).from(issue).where(eq(issue.workspaceId, workspaceId))),
    documents: await one(db.select({ n }).from(document).where(eq(document.workspaceId, workspaceId))),
  };
}

test("importing twice gives the same rows, no duplicates, one R action per import", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s });
  const first = await importBundle(bundle);
  const before = await counts(first.workspaceId);
  expect(before).toStrictEqual({ members: 2, projects: 10, states: 70, labels: 40, issues: 427, documents: 427 });
  expect(await lastSyncId(first.workspaceId)).toBe(1);

  const second = await importBundle(bundle);
  expect(second.workspaceId).toBe(first.workspaceId);
  expect(await counts(first.workspaceId)).toStrictEqual(before);
  expect(await lastSyncId(first.workspaceId)).toBe(2);
  const log = await db
    .select()
    .from(syncAction)
    .where(eq(syncAction.workspaceId, first.workspaceId))
    .orderBy(syncAction.id);
  expect(log.map((a) => [a.id, a.model, a.action])).toStrictEqual([
    [1, "Workspace", "R"],
    [2, "Workspace", "R"],
  ]);
});

test("references are resolved and issue counters cover the largest number", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s, seed: 5 });
  const { workspaceId } = await importBundle(bundle);
  const src = bundle.filter((l): l is BundleIssue => l.m === "Issue");

  const rows = await db.select().from(issue).where(eq(issue.workspaceId, workspaceId));
  const byExt = new Map(rows.map((r) => [r.externalId!, r]));
  const states = new Map((await db.select().from(workflowState)).map((r) => [r.id, r]));
  const labels = new Map(
    (await db.select().from(label).where(eq(label.workspaceId, workspaceId))).map((r) => [r.id, r]),
  );
  const projects = new Map(
    (await db.select().from(project).where(eq(project.workspaceId, workspaceId))).map((r) => [r.id, r]),
  );
  for (const i of src) {
    const r = byExt.get(i.ext)!;
    expect(projects.get(r.projectId)!.externalId).toBe(i.project.ext);
    expect(states.get(r.stateId)!.externalId).toBe(i.state.ext);
    expect(states.get(r.stateId)!.projectId).toBe(r.projectId);
    expect(r.labelIds.map((id) => labels.get(id)!.externalId)).toStrictEqual((i.labels ?? []).map((l) => l.ext));
    expect(r.labelIds.every((id) => labels.get(id)!.projectId === r.projectId)).toBe(true);
    expect(r.assigneeIds.length).toBe((i.assignees ?? []).length);
    expect(r.parentId ? byExt.get(i.parent!.ext)!.id === r.parentId : !i.parent).toBe(true);
    expect(r.number).toBe(i.number);
  }
  for (const p of projects.values()) {
    const max = Math.max(...rows.filter((r) => r.projectId === p.id).map((r) => r.number));
    expect(p.issueCounter >= max, `${p.key}: counter ${p.issueCounter} < ${max}`).toBeTruthy();
  }
});

test("the same bundle imported under two slugs makes two independent workspaces", async () => {
  // A copy of one source into a second workspace (a stand, a test) must not touch the first one's rows.
  const bundle = generate("sample", { seed: 9 });
  const a = await importBundle([
    { ...bundle[0]!, workspace: { slug: slug("imp-a"), name: "A" } } as never,
    ...bundle.slice(1),
  ]);
  const b = await importBundle([
    { ...bundle[0]!, workspace: { slug: slug("imp-b"), name: "B" } } as never,
    ...bundle.slice(1),
  ]);
  expect(a.workspaceId).not.toBe(b.workspaceId);
  const expected = { members: 2, projects: 10, states: 70, labels: 40, issues: 427, documents: 427 };
  expect(await counts(a.workspaceId)).toStrictEqual(expected);
  expect(await counts(b.workspaceId)).toStrictEqual(expected);
  // Every issue of B points at B's own project, state and labels.
  const bad = await db.execute(dsql`
    select i.id from issue i
    join project p on p.id = i.project_id
    join workflow_state s on s.id = i.state_id
    where i.workspace_id = ${b.workspaceId} and (p.workspace_id <> i.workspace_id or s.project_id <> i.project_id
      or exists (select 1 from label l where l.id = any(i.label_ids) and l.workspace_id <> i.workspace_id))`);
  expect(bad.length).toBe(0);
});

test("a repeated import updates changed fields in place", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s, seed: 11 });
  const { workspaceId } = await importBundle(bundle);
  const i = bundle.find((l): l is BundleIssue => l.m === "Issue")!;
  const { createdAt: _, ...withoutCreatedAt } = i;
  const changed = bundle.map((l) =>
    l === i ? { ...withoutCreatedAt, title: "Renamed in the source", labels: [], description: "new **one**" } : l,
  );
  await importBundle(changed);
  const [row] = await db
    .select()
    .from(issue)
    .where(and(eq(issue.externalId, i.ext), eq(issue.workspaceId, workspaceId)));
  expect(row!.title).toBe("Renamed in the source");
  expect(row!.labelIds).toStrictEqual([]);
  // A field the source no longer sends keeps its stored value instead of the column default.
  expect(Date.parse(row!.createdAt)).toBe(Date.parse(i.createdAt!));
  const [doc] = await db.select().from(document).where(eq(document.id, row!.id));
  expect(doc!.doc, "Markdown wins over the HTML the generator wrote").toStrictEqual(fromMarkdown("new **one**"));
  expect((await counts(workspaceId)).issues).toBe(427);
});

test("an import guards the states and labels it creates under the guarded names, and keeps an admin's switch on a repeat", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s, seed: 17 });
  const { workspaceId } = await importBundle(bundle);
  const states = await db
    .select({ id: workflowState.id, name: workflowState.name, onlyPeople: workflowState.onlyPeople })
    .from(workflowState)
    .innerJoin(project, eq(project.id, workflowState.projectId))
    .where(eq(project.workspaceId, workspaceId));
  expect(states.length > 0).toBeTruthy();
  for (const st of states) expect(st.onlyPeople, st.name).toBe(st.name === "Todo" || st.name === "Approved");
  const labels = await db
    .select({ id: label.id, name: label.name, onlyPeople: label.onlyPeople })
    .from(label)
    .where(eq(label.workspaceId, workspaceId));
  for (const l of labels) expect(l.onlyPeople, l.name).toBe(["proposed", "security", "owner"].includes(l.name));
  expect(
    labels.some((l) => l.onlyPeople),
    "the fixture has a guarded label",
  ).toBeTruthy();

  // An admin switches Todo off: a repeated import leaves it as they set it.
  const todo = states.find((st) => st.name === "Todo")!;
  await db.update(workflowState).set({ onlyPeople: false }).where(eq(workflowState.id, todo.id));
  await importBundle(bundle);
  const [again] = await db
    .select({ onlyPeople: workflowState.onlyPeople })
    .from(workflowState)
    .where(eq(workflowState.id, todo.id));
  expect(again!.onlyPeople).toBe(false);
});

test("comments with replies and reactions import by external id: a repeat updates, nothing doubles", async () => {
  const s = slug("imp");
  const base = generate("sample", { slug: s, seed: 13 });
  const [i1, i2] = base.filter((l): l is BundleIssue => l.m === "Issue");
  const extra: BundleLine[] = [
    // A reply listed before its parent: the import does not depend on the order.
    {
      m: "Comment",
      ext: "c2",
      issue: { ext: i1!.ext },
      parent: { ext: "c1" },
      author: { ext: "u-agent" },
      body: "Reply",
      createdAt: "2026-10-02T10:00:00Z",
    },
    {
      m: "Comment",
      ext: "c1",
      issue: { ext: i1!.ext },
      author: { ext: "u-owner" },
      body: "**Top**",
      createdAt: "2026-10-02T09:00:00Z",
      editedAt: "2026-10-02T09:30:00Z",
    },
    { m: "Comment", ext: "c3", issue: { ext: i2!.ext }, author: { ext: "someone-gone" }, body: "Orphan author" },
    {
      m: "Reaction",
      ext: "r1",
      issue: { ext: i1!.ext },
      comment: { ext: "c1" },
      user: { ext: "u-agent" },
      emoji: "👍",
    },
    { m: "Reaction", ext: "r2", issue: { ext: i1!.ext }, user: { ext: "u-owner" }, emoji: "🎉" },
  ];
  const first = await importBundle([...base, ...extra]);
  expect(first.counts.comments).toBe(3);
  expect(first.counts.replies).toBe(1);
  const rows = async () =>
    db.select().from(comment).where(eq(comment.workspaceId, first.workspaceId)).orderBy(comment.externalId);
  const [c1, c2, c3] = await rows();
  expect(c2!.parentId).toBe(c1!.id);
  expect(c1!.body).toBe("**Top**");
  expect(Date.parse(c1!.editedAt!)).toBe(Date.parse("2026-10-02T09:30:00Z"));
  expect(c3!.authorId, "an author who is not in the bundle imports as unknown").toBe(null);
  expect((await db.select().from(reaction).where(eq(reaction.workspaceId, first.workspaceId))).length).toBe(2);

  const edited = extra.map((l) => (l.m === "Comment" && l.ext === "c1" ? { ...l, body: "**Top**, edited" } : l));
  await importBundle([...base, ...edited]);
  const again = await rows();
  expect(again.length).toBe(3);
  expect(again[0]!.id).toBe(c1!.id);
  expect(again[0]!.body).toBe("**Top**, edited");
  expect((await db.select().from(reaction).where(eq(reaction.workspaceId, first.workspaceId))).length).toBe(2);
});

test("mentions in the text name bundle users by ext and import as mentions of ours; an unknown ext stays the name (RSVA-42)", async () => {
  const s = slug("imp");
  const base = generate("sample", { slug: s, seed: 17 });
  const [i1] = base.filter((l): l is BundleIssue => l.m === "Issue");
  const lines = base.map((l) =>
    l === i1 ? { ...i1, description: "For [@Agent](mention:u-agent) and [@Gone](mention:someone-gone)" } : l,
  );
  const extra: BundleLine[] = [
    {
      m: "Comment",
      ext: "c1",
      issue: { ext: i1!.ext },
      author: { ext: "u-owner" },
      body: "Ping [@Agent](mention:u-agent), not [@Gone](mention:someone-gone)",
    },
    {
      m: "Comment",
      ext: "c2",
      issue: { ext: i1!.ext },
      author: { ext: "u-owner" },
      body: "Plain  text, kept *as written*",
    },
  ];
  const { workspaceId } = await importBundle([...lines, ...extra]);
  const [agent] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, `bot@${s}.test`));
  if (!agent) expect.unreachable();
  const [doc] = await db
    .select({ doc: document.doc })
    .from(document)
    .innerJoin(issue, eq(issue.id, document.id))
    .where(and(eq(issue.workspaceId, workspaceId), eq(issue.externalId, i1!.ext)));
  expect((doc!.doc as { content: unknown[] }).content).toStrictEqual([
    {
      type: "paragraph",
      content: [
        { type: "text", text: "For " },
        { type: "mention", attrs: { id: agent.id, label: "Agent" } },
        { type: "text", text: " and @Gone" },
      ],
    },
  ]);
  const [c1, c2] = await db
    .select({ body: comment.body })
    .from(comment)
    .where(eq(comment.workspaceId, workspaceId))
    .orderBy(comment.externalId);
  expect(c1!.body).toBe(`Ping [@Agent](mention:${agent.id}), not @Gone`);
  expect(c2!.body).toBe("Plain  text, kept *as written*");
});

test("member roles from the bundle, users who are not members, tombstone comments", async () => {
  const s = slug("imp");
  const base = generate("sample", { slug: s, seed: 17 });
  const [i1] = base.filter((l): l is BundleIssue => l.m === "Issue");
  const extra: BundleLine[] = [
    { m: "User", ext: "u-admin", email: `${s}-admin@example.com`, name: "Admin", role: "admin" },
    { m: "User", ext: "u-former", email: `${s}-former@example.com`, name: "Former", role: null },
    {
      m: "Comment",
      ext: "t1",
      issue: { ext: i1!.ext },
      author: { ext: "u-former" },
      body: "",
      createdAt: "2026-10-02T09:00:00Z",
      deletedAt: "2026-10-03T09:00:00Z",
    },
    {
      m: "Comment",
      ext: "t2",
      issue: { ext: i1!.ext },
      parent: { ext: "t1" },
      author: { ext: "u-admin" },
      body: "Still here",
      deletedAt: null,
    },
  ];
  const first = await importBundle([...base, ...extra]);
  const roles = async () =>
    Object.fromEntries(
      (
        await db
          .select({ role: member.role, email: user.email })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(eq(member.workspaceId, first.workspaceId))
      ).map((r) => [r.email, r.role]),
    );
  const before = await roles();
  expect(before[`${s}-admin@example.com`]).toBe("admin");
  expect(before[`${s}-former@example.com`], "role null imports the user without a membership").toBe(undefined);
  expect(Object.keys(before).length).toBe(3);
  const [t1, t2] = await db
    .select()
    .from(comment)
    .where(eq(comment.workspaceId, first.workspaceId))
    .orderBy(comment.externalId);
  expect(Date.parse(t1!.deletedAt!)).toBe(Date.parse("2026-10-03T09:00:00Z"));
  expect(t1!.authorId, "a non-member author is still a known user").not.toBe(null);
  expect(t2!.parentId).toBe(t1!.id);

  // A repeated import leaves the stored membership alone; with updateRoles a role the bundle states overwrites it, and
  // one it omits still leaves it alone.
  const withRole = (role: BundleUser["role"] | undefined) =>
    extra.map((l) =>
      l.m === "User" && l.ext === "u-admin"
        ? { m: l.m, ext: l.ext, email: l.email, name: l.name, ...(role !== undefined ? { role } : {}) }
        : l,
    );
  await importBundle([...base, ...withRole("guest")]);
  expect((await roles())[`${s}-admin@example.com`], "without updateRoles the role here stays").toBe("admin");
  await importBundle([...base, ...withRole("guest")], { updateRoles: true });
  expect((await roles())[`${s}-admin@example.com`]).toBe("guest");
  await importBundle([...base, ...withRole(undefined)], { updateRoles: true });
  expect((await roles())[`${s}-admin@example.com`]).toBe("guest");
});

test("a bundle does not say who people here are: existing users keep name and kind, agents stay members, owners stay", async () => {
  const s = slug("imp");
  const base = generate("sample", { slug: s, seed: 19 });
  const header = base[0]!;
  const ownerLine = base.find(
    (l): l is BundleUser => l.m === "User" && l.ext === (header as { owner: { ext: string } }).owner.ext,
  )!;
  const agentLine = base.find((l): l is BundleUser => l.m === "User" && l.kind === "agent")!;
  const first = await importBundle(base);
  const people = async () =>
    Object.fromEntries(
      (
        await db
          .select({ email: user.email, name: user.name, kind: user.kind, role: member.role })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(eq(member.workspaceId, first.workspaceId))
      ).map((r) => [r.email, r]),
    );
  const before = await people();
  expect(before[agentLine.email]!.role).toBe("member");

  // Another source, the same addresses: it calls the owner an agent and renames them, makes the agent an admin, the owner
  // a guest, and tries to create an owner of its own.
  const forged: (BundleHeader | BundleLine)[] = [
    header,
    { ...ownerLine, name: "Not me", kind: "agent", role: "guest" },
    { ...agentLine, name: "Root", role: "admin" },
    { m: "User", ext: "u-new-owner", email: `${s}-boss@example.com`, name: "Boss", role: "owner" },
    { m: "User", ext: "u-new-agent", email: `${s}-bot2@example.com`, name: "Bot 2", kind: "agent", role: "admin" },
  ];
  for (const opts of [{}, { updateRoles: true }]) {
    await importBundle(forged, opts);
    const now = await people();
    expect(now[ownerLine.email], "the owner keeps name, kind and role").toStrictEqual(before[ownerLine.email]);
    expect(now[agentLine.email]!.kind).toBe("agent");
    expect(now[agentLine.email]!.name, "an existing user keeps their name").toBe(before[agentLine.email]!.name);
    expect(now[agentLine.email]!.role, "an agent is never made an admin").toBe("member");
    expect(now[`${s}-boss@example.com`]!.role, "an existing workspace gets no new owner").toBe("admin");
    expect(now[`${s}-bot2@example.com`]!.role, "nor does a new agent become an admin").toBe("member");
    expect(now[`${s}-bot2@example.com`]!.kind, "a new user takes the bundle's kind").toBe("agent");
  }

  // An agent cannot own a new workspace either.
  const agentOwned = generate("sample", { slug: slug("imp"), seed: 21 }).map((l) =>
    l.m === "User" && l.ext === (header as { owner: { ext: string } }).owner.ext ? { ...l, kind: "agent" as const } : l,
  );
  await expect(importBundle(agentOwned)).rejects.toThrow(/owner .* is an agent/);
});

test("the bundle's slug follows the rules of a new workspace's", async () => {
  const base = generate("sample", { seed: 23 });
  const withSlug = (slugValue: unknown) => [
    { ...base[0]!, workspace: { slug: slugValue, name: "X" } } as never,
    ...base.slice(1),
  ];
  for (const bad of ["api", "sync", "Upper-Case", "a", "-dash-", "x".repeat(33), "with space", "a/b", 7, undefined]) {
    await expect(importBundle(withSlug(bad)), String(bad)).rejects.toThrow(/slug/);
  }
});

test("relations and links: refs resolved on the end the bundle gives, bad ones dropped; a repeat adds nothing", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s, seed: 7 });
  const issues = bundle.filter((l): l is BundleIssue => l.m === "Issue");
  const [a, b, c] = issues as [BundleIssue, BundleIssue, BundleIssue];
  a.blockedBy = [{ ext: b.ext }, { ext: a.ext }, { ext: "missing" }];
  a.related = [{ ext: b.ext }, { ext: c.ext }]; // b is a blocker already: dropped
  b.duplicateOf = { ext: c.ext };
  const links: BundleLine[] = [
    { m: "Link", ext: "k1", issue: { ext: a.ext }, url: "https://github.com/acme/app/pull/3", title: "PR" },
    { m: "Link", ext: "k2", issue: { ext: a.ext }, url: "javascript:alert(1)" },
  ];
  const first = await importBundle([...bundle, ...links]);
  expect([first.counts.links, first.counts.skippedLinks]).toStrictEqual([1, 1]);
  const byExt = new Map(
    (await db.select().from(issue).where(eq(issue.workspaceId, first.workspaceId))).map((r) => [r.externalId!, r]),
  );
  const id = (x: BundleIssue) => byExt.get(x.ext)!.id;
  expect(byExt.get(a.ext)!.blockedByIds).toStrictEqual([id(b)]);
  expect(byExt.get(a.ext)!.relatedIds).toStrictEqual([id(c)]);
  expect(byExt.get(b.ext)!.duplicateOfId).toBe(id(c));
  const { attachment } = schema;
  const stored = await db.select().from(attachment).where(eq(attachment.workspaceId, first.workspaceId));
  expect(stored.map((l) => [l.kind, l.url, l.title, l.issueId])).toStrictEqual([
    ["github_pr", "https://github.com/acme/app/pull/3", "PR", id(a)],
  ]);
  await importBundle([...bundle, ...links]);
  expect((await db.select().from(attachment).where(eq(attachment.workspaceId, first.workspaceId))).length).toBe(1);
});

test("subscriptions become the person's Subscribe from the log's start; a choice made here stays, a repeat adds nothing", async () => {
  const s = slug("imp");
  const bundle = generate("sample", { slug: s, seed: 8 });
  const [a, b] = bundle.filter((l): l is BundleIssue => l.m === "Issue") as [BundleIssue, BundleIssue];
  const person = bundle.find((l): l is BundleUser => l.m === "User")!;
  const subs: BundleLine[] = [
    { m: "Subscription", ext: "s1", issue: { ext: a.ext }, user: { ext: person.ext } },
    { m: "Subscription", ext: "s2", issue: { ext: a.ext }, user: { ext: person.ext } }, // the same person and issue again
    { m: "Subscription", ext: "s3", issue: { ext: b.ext }, user: { ext: person.ext } },
  ];
  const first = await importBundle([...bundle, ...subs]);
  expect(first.counts.subscriptions).toBe(2);
  const { inboxMark } = schema;
  const marks = async () =>
    (await db.select().from(inboxMark).where(eq(inboxMark.workspaceId, first.workspaceId)))
      .map((m) => [m.issueId, m.subscribed, m.subscribedId])
      .sort();
  const byExt = new Map(
    (await db.select().from(issue).where(eq(issue.workspaceId, first.workspaceId))).map((r) => [r.externalId!, r.id]),
  );
  // The person unsubscribed from b here: a repeated import keeps that.
  await db
    .update(inboxMark)
    .set({ subscribed: false, subscribedId: 1 })
    .where(eq(inboxMark.issueId, byExt.get(b.ext)!));
  await importBundle([...bundle, ...subs]);
  expect(await marks()).toStrictEqual(
    [
      [byExt.get(a.ext)!, true, 0],
      [byExt.get(b.ext)!, false, 1],
    ].sort(),
  );
});

test("files: bytes go through the store, images keep their text, attachments land on issues; a repeat stores nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rsva-import-"));
  try {
    const png = pngImage(64, 64);
    const pdf = Buffer.from("%PDF-1.7 not an image");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const bytes = new Map([png, pdf].map((b) => [sha(b), b]));
    const store = new DiskBlobStore(dir);
    const files = { read: (s: string) => new Blob([bytes.get(s)!]).stream(), store };
    const s = slug("files");
    const header: BundleHeader = {
      m: "Bundle",
      version: 1,
      source: "test",
      workspace: { slug: s, name: s },
      owner: { ext: "u" },
    };
    const lines: BundleLine[] = [
      { m: "User", ext: "u", email: `${s}@example.test`, name: "U" },
      { m: "Project", ext: "p", key: "F", name: "F" },
      { m: "State", ext: "st", project: { ext: "p" }, name: "Todo", group: "unstarted", color: "#000", position: 0 },
      {
        m: "Issue",
        ext: "i",
        project: { ext: "p" },
        number: 1,
        title: "t",
        state: { ext: "st" },
        priority: 0,
        description: `![image](/files/${s}/${sha(png)})`,
      },
      // It claims to be an image: the bytes decide.
      { m: "File", ext: "shot", sha256: sha(png), name: "shot.png", mime: "image/png", issue: null },
      {
        m: "File",
        ext: "doc",
        sha256: sha(pdf),
        name: "report.pdf",
        mime: "image/png",
        issue: { ext: "i" },
        createdBy: { ext: "u" },
      },
    ];
    await expect(importBundle([header, ...lines])).rejects.toThrow(/pass where their bytes are/);
    const first = await importBundle([header, ...lines], { files });
    expect(first.counts.files).toBe(2);
    expect(first.counts.fileAttachments).toBe(1);
    const w = first.workspaceId;
    const blobs = await db.select().from(schema.blob).where(eq(schema.blob.workspaceId, w));
    expect(blobs.map((b) => b.mime).sort()).toStrictEqual(["application/octet-stream", "image/png"]);
    expect(await store.has(w, sha(png))).toBeTruthy();
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.workspaceId, w));
    expect(att!.kind).toBe("file");
    expect(att!.url).toBe(`/files/${s}/${sha(pdf)}`);
    expect(att!.title).toBe("report.pdf");
    expect(att!.size).toBe(pdf.length);
    const [d] = await db.select().from(document).where(eq(document.workspaceId, w));
    expect((d!.doc as { content: { type: string }[] }).content[0]!.type).toBe("image");
    // Written to since the caller looked: nothing is imported.
    const [{ at }] = (await db
      .select({ at: schema.workspace.lastSyncId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, w))) as [{ at: number }];
    await expect(importBundle([header, ...lines], { files, expectSyncId: at - 1 })).rejects.toThrow(
      /changed while importing/,
    );
    // A repeat reads no bytes and doubles nothing.
    await importBundle([header, ...lines], {
      files: { read: () => expect.unreachable("a file the workspace has is not read again"), store },
      expectSyncId: at,
    });
    expect((await db.select().from(schema.attachment).where(eq(schema.attachment.workspaceId, w))).length).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
