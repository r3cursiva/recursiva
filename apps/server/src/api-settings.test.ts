// The agent API's settings (PLNR-239): projects, states, labels, the workspace, members, views, comment edits.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { LABEL_COLORS } from "@rsva/schema/settings";
import { eq, sql } from "drizzle-orm";
import type { Fetch } from "@rsva/protocol";
import { db, schema } from "./db.ts";
import { applyTx } from "./sync/write.ts";
import { importFixture, jsonTokens, startServer, type Fixture } from "./test/helpers.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let ws: Fixture;
/** The agent's token (a member at most) and the owner's own token. */
let agent: Fetch;
let owner: Fetch;
beforeAll(async () => {
  [server, ws] = await Promise.all([startServer(), importFixture()]);
  ({ agent, owner } = await jsonTokens(ws));
});
afterAll(() => server.close());

const api = (path: string) => `${server.url}/api/v1/workspaces/${ws.slug}${path}`;
const call = async <T = Record<string, unknown>>(as: Fetch, method: string, path: string, body?: unknown) => {
  const r = await as(api(path), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, data: (await r.json()) as T & { error?: string; message?: string } };
};
const ok = async <T = Record<string, unknown>>(as: Fetch, method: string, path: string, body?: unknown) => {
  const r = await call<T>(as, method, path, body);
  expect(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.data)}`).toBeTruthy();
  return r.data;
};
type State = { name: string; group: string; default: boolean; onlyPeople: boolean; issues: number };
type LabelRow = { name: string; color: string; parent: string | null; depth: number; issues: number };

test("an agent reads the workspace, members, projects, states, labels and views, and cannot change settings", async () => {
  const me = await ok<{ slug: string; me: { kind: string; role: string; scope: string } }>(agent, "GET", "/workspace");
  expect(me.slug).toBe(ws.slug);
  expect([me.me.kind, me.me.role, me.me.scope]).toStrictEqual(["agent", "member", "write"]);
  const members = await ok<{ role: string; kind: string }[]>(agent, "GET", "/members");
  expect(members[0]!.role, "by role, the owner first").toBe("owner");
  expect(members.some((m) => m.kind === "agent")).toBeTruthy();
  const projects = await ok<{ key: string }[]>(agent, "GET", "/projects");
  expect(projects.some((p) => p.key === "CORE")).toBeTruthy();
  const core = await ok<{ key: string; states: State[]; labels: LabelRow[] }>(agent, "GET", "/projects/core");
  expect(core.key).toBe("CORE");
  expect(core.states.filter((s) => s.default).length).toBe(1);
  expect(core.labels.length > 0 && core.labels.some((l) => l.issues > 0)).toBeTruthy();
  expect<unknown>(await ok(agent, "GET", "/states?project=CORE")).toStrictEqual(core.states);
  expect(Array.isArray(await ok(agent, "GET", "/views"))).toBeTruthy();

  // An agent's role is at most member: labels, open to members by default, it makes; what the workspace did not open
  // needs an admin, and the refusal names the model and the way to open it (ADR 0037).
  expect((await ok<{ memberRights: string[] }>(agent, "GET", "/workspace")).memberRights).toStrictEqual([
    "labels.write",
  ]);
  expect((await call(agent, "POST", "/labels", { project: "CORE", name: "agent-made" })).status).toBe(201);
  const refused = await call(agent, "POST", "/states", { project: "CORE", name: "Agent state", group: "started" });
  expect(refused.status).toBe(403);
  expect(refused.data.message!).toMatch(/member cannot change WorkflowState; an admin can open States to members/);
  expect((await call(agent, "PATCH", "/workspace", { name: "Taken" })).status).toBe(403);
});

test("projects: created with the default workflow, a new key keeps the old one as an alias, archived and back, rollover on and off", async () => {
  const made = await ok<{ key: string }>(owner, "POST", "/projects", { key: "shop", name: "Shop", color: "teal" });
  expect(made.key).toBe("SHOP");
  const states = await ok<State[]>(owner, "GET", "/states?project=SHOP");
  expect(states.map((s) => s.name)).toStrictEqual(["Backlog", "Todo", "In Progress", "Done", "Cancelled"]);
  expect(
    states.filter((s) => s.onlyPeople).map((s) => s.name),
    "a new project's Todo is the people's",
  ).toStrictEqual(["Todo"]);
  expect(states.find((s) => s.default)?.name).toBe("Backlog");
  expect((await call(owner, "POST", "/projects", { key: "SHOP", name: "Again" })).data.error).toBe("conflict");
  const badColor = await call(owner, "PATCH", "/projects/SHOP", { color: "mauve" });
  expect(badColor.data.error).toBe("bad_ref");
  expect(badColor.data.message!).toMatch(/teal/);
  expect((await call(owner, "PATCH", "/projects/SHOP", {})).data.error, "nothing to change").toBe("invalid");

  await ok(owner, "PATCH", "/projects/SHOP", { key: "store", name: "Store" });
  const renamed = await ok<{ key: string; name: string; formerKeys: string[]; color: string }>(
    owner,
    "GET",
    "/projects/SHOP",
  );
  expect([renamed.key, renamed.name, renamed.formerKeys, renamed.color]).toStrictEqual([
    "STORE",
    "Store",
    ["SHOP"],
    "teal",
  ]);
  // A query or a saved view written with the old key still finds the project (PLNR-455).
  const made1 = await ok<{ key: string }>(owner, "POST", "/issues", { project: "STORE", title: "Under the new key" });
  await db.insert(schema.savedView).values({
    workspaceId: ws.workspaceId,
    ownerId: ws.ownerId,
    name: "Old shop",
    icon: "list",
    query: "project:SHOP state:Backlog",
    display: {},
  });
  const listed = await ok<{ issues: { key: string }[] }>(
    owner,
    "GET",
    `/issues?q=${encodeURIComponent("project:SHOP state:Backlog")}`,
  );
  expect(listed.issues.map((i) => i.key)).toStrictEqual([made1.key]);
  expect(
    (
      await ok<{ issues: { key: string }[] }>(owner, "GET", `/issues?view=${encodeURIComponent("Old shop")}`)
    ).issues.map((i) => i.key),
  ).toStrictEqual([made1.key]);
  await ok(owner, "PATCH", "/projects/STORE", { archived: true });
  expect((await ok<{ archivedAt: string | null }>(owner, "GET", "/projects/STORE")).archivedAt).toBeTruthy();
  await ok(owner, "PATCH", "/projects/STORE", { archived: false });
  expect((await ok<{ archivedAt: string | null }>(owner, "GET", "/projects/STORE")).archivedAt).toBe(null);

  // Cycle rollover (PLNR-64): off for a new project, a switch like `archived`.
  const rollover = async () => (await ok<{ rollover: boolean }>(owner, "GET", "/projects/STORE")).rollover;
  expect(await rollover()).toBe(false);
  await ok(owner, "PATCH", "/projects/STORE", { rollover: true });
  expect(await rollover()).toBe(true);
  expect((await call(owner, "PATCH", "/projects/STORE", { rollover: "on" })).data.message!).toMatch(
    /rollover: true or false/,
  );
  await ok(owner, "PATCH", "/projects/STORE", { rollover: false });
  expect(await rollover()).toBe(false);
});

test("states: placed in their group, the default moves, deleting one moves its issues", async () => {
  await ok(owner, "POST", "/projects", { key: "FLOW", name: "Flow" });
  await ok(owner, "POST", "/states", { project: "FLOW", name: "In Review", group: "started", after: "In Progress" });
  await ok(owner, "POST", "/states", { project: "FLOW", name: "Triage", group: "backlog", before: "Backlog" });
  const names = async () => (await ok<State[]>(owner, "GET", "/states?project=FLOW")).map((s) => s.name);
  expect(await names()).toStrictEqual(["Triage", "Backlog", "Todo", "In Progress", "In Review", "Done", "Cancelled"]);
  const misplaced = await call(owner, "POST", "/states", {
    project: "FLOW",
    name: "Odd",
    group: "started",
    after: "Todo",
  });
  expect(misplaced.data.message!).toMatch(/its group \(started\)/);

  await ok(owner, "PATCH", "/states/in%20review?project=FLOW", { name: "Review", group: "completed" });
  expect(await names(), "last in its new group").toStrictEqual([
    "Triage",
    "Backlog",
    "Todo",
    "In Progress",
    "Done",
    "Review",
    "Cancelled",
  ]);
  await ok(owner, "PATCH", "/states/Review?project=FLOW", { default: true });
  const defaults = (await ok<State[]>(owner, "GET", "/states?project=FLOW"))
    .filter((s) => s.default)
    .map((s) => s.name);
  expect(defaults).toStrictEqual(["Review"]);
  expect((await call(owner, "PATCH", "/states/Review?project=FLOW", { default: false })).data.error).toBe("bad_ref");

  const issue = await ok<{ key: string }>(owner, "POST", "/issues", { project: "FLOW", title: "Waits for review" });
  const empty = await call(owner, "DELETE", "/states/Review?project=FLOW");
  expect(empty.data.message!).toMatch(/moveTo: the state its 1 issues go to/);
  expect((await ok<{ moved: number }>(owner, "DELETE", "/states/Review?project=FLOW&moveTo=Todo")).moved).toBe(1);
  expect((await ok<{ state: string }>(owner, "GET", `/issues/${issue.key}`)).state).toBe("Todo");
  const after = await ok<State[]>(owner, "GET", "/states?project=FLOW");
  expect([after.length, after.find((s) => s.default)?.name], "the default went with the issues").toStrictEqual([
    6,
    "Todo",
  ]);
  expect(
    (await ok<{ moved: number }>(owner, "DELETE", "/states/Triage?project=FLOW")).moved,
    "an empty state needs no moveTo",
  ).toBe(0);
});

test("labels: a tree, the app's next color, rename; deleting takes it off issues and its labels up a level", async () => {
  await ok(owner, "POST", "/projects", { key: "TAGS", name: "Tags" });
  // The next color after the labels the project can use, the workspace's among them, as the settings screen counts.
  const usable = (await ok<LabelRow[]>(owner, "GET", "/labels?project=TAGS")).length;
  const area = await ok<{ name: string; color: string }>(owner, "POST", "/labels", {
    project: "TAGS",
    name: " area\u200b",
  });
  expect([area.name, area.color], "the name as stored, the app's next color").toStrictEqual([
    "area",
    LABEL_COLORS[usable % LABEL_COLORS.length]!.value,
  ]);
  await ok(owner, "POST", "/labels", { project: "TAGS", name: "ui", parent: "area", color: "blue" });
  const tree = async () =>
    (await ok<LabelRow[]>(owner, "GET", "/labels?project=TAGS")).filter((l) =>
      ["area", "ui", "frontend"].includes(l.name),
    );
  expect((await tree()).map((l) => [l.name, l.color, l.parent, l.depth])).toStrictEqual([
    ["area", area.color, null, 0],
    ["ui", "#0090FF", "area", 1],
  ]);
  expect(
    (await call(owner, "POST", "/labels", { project: "TAGS", name: "UI" })).data.error,
    "names are unique, any case",
  ).toBe("conflict");
  expect((await call(owner, "PATCH", "/labels/ui?project=TAGS", { color: "#12345" })).data.error).toBe("bad_ref");

  await ok(owner, "PATCH", "/labels/ui?project=TAGS", { name: "frontend" });
  const issue = await ok<{ key: string }>(owner, "POST", "/issues", {
    project: "TAGS",
    title: "Labelled",
    labels: ["frontend", "area"],
  });
  expect((await ok<{ removedFrom: number }>(owner, "DELETE", "/labels/area?project=TAGS")).removedFrom).toBe(1);
  expect(
    (await tree()).map((l) => [l.name, l.parent, l.depth, l.issues]),
    "up a level",
  ).toStrictEqual([["frontend", null, 0, 1]]);
  expect((await ok<{ labels: string[] }>(owner, "GET", `/issues/${issue.key}`)).labels).toStrictEqual(["frontend"]);
});

test("the workspace's name and color by a person's token", async () => {
  const before = await ok<{ name: string; color: string | null }>(owner, "GET", "/workspace");
  await ok(owner, "PATCH", "/workspace", { name: "Renamed", color: "plum" });
  const now = await ok<{ name: string; color: string | null }>(owner, "GET", "/workspace");
  expect([now.name, now.color]).toStrictEqual(["Renamed", "plum"]);
  await ok(owner, "PATCH", "/workspace", { name: before.name, color: before.color });
});

test("comments: the author edits and deletes their own; another's comment is refused", async () => {
  const issue = await ok<{ key: string }>(agent, "POST", "/issues", { project: "CORE", title: "Talked about" });
  const { id } = await ok<{ id: string }>(agent, "POST", `/issues/${issue.key}/comments`, { body: "first words" });
  await ok(agent, "PATCH", `/issues/${issue.key}/comments/${id}`, { body: "better words, [](mention:me)" });
  type Comments = { comments: { id: string; body: string; editedAt: string | null }[] };
  const [edited] = (await ok<Comments>(agent, "GET", `/issues/${issue.key}/comments`)).comments;
  expect(edited!.body).toMatch(/^better words, \[@.+\]\(mention:[0-9a-f-]{36}\)$/);
  expect(edited!.editedAt).toBeTruthy();
  const others = await call(owner, "PATCH", `/issues/${issue.key}/comments/${id}`, { body: "not mine" });
  expect(
    [others.status, others.data.error],
    "a refusal of the pipeline answers as its code says (PLNR-411)",
  ).toStrictEqual([403, "forbidden"]);
  expect((await call(agent, "DELETE", `/issues/CORE-1/comments/${id}`)).status, "a comment of another issue").toBe(404);
  await ok(agent, "DELETE", `/issues/${issue.key}/comments/${id}`);
  expect((await ok<Comments>(agent, "GET", `/issues/${issue.key}/comments`)).comments).toStrictEqual([]);
});

test("rights come before any write: the agent's delete of a label on more issues than one transaction holds changes nothing; a person's goes in several", async () => {
  // A workspace label, as imports make them, on every issue of the workspace and on 80 new ones: more than one transaction.
  const id = randomUUID();
  const { label, issue } = schema;
  await db
    .insert(label)
    .values({ id, workspaceId: ws.workspaceId, projectId: null, name: "wide", color: "#8D8D86", position: 999 });
  await db
    .update(issue)
    .set({ labelIds: sql`array_append(${issue.labelIds}, ${id}::uuid)` })
    .where(eq(issue.workspaceId, ws.workspaceId));
  for (let i = 0; i < 80; i++)
    await ok(owner, "POST", "/issues", { project: "CORE", title: `Wide ${i}`, labels: ["wide"] });
  const carrying = async () =>
    (await ok<LabelRow[]>(owner, "GET", "/labels?project=CORE")).find((l) => l.name === "wide")?.issues;
  const n = (await carrying())!;
  expect(n > 500, `${n} issues: more than one transaction`).toBeTruthy();

  // Labels closed to members for this test: the agent's delete is refused before any of its transactions.
  const rights = (r: string[]) =>
    applyTx(ws.workspaceId, ws.ownerId, randomUUID(), [
      { op: "update", m: "Workspace", id: ws.workspaceId, set: { memberRights: r } },
    ]);
  await rights([]);
  const refused = await call(agent, "DELETE", "/labels/wide?project=CORE");
  await rights(["labels.write"]);
  expect([refused.status, refused.data.message]).toStrictEqual([
    403,
    "a member cannot change Label; an admin can open Labels to members in Settings › Members",
  ]);
  expect(await carrying(), "not one issue lost it").toBe(n);
  expect((await ok<{ removedFrom: number }>(owner, "DELETE", "/labels/wide?project=CORE")).removedFrom).toBe(n);
  expect(await carrying(), "gone, and off every issue").toBe(undefined);
});
