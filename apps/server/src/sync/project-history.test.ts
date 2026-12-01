import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { COMMENT_EXCERPT, type HistoryLevel, type Op, type ProjectHistory } from "@rsva/protocol";
import { fromMarkdown } from "@rsva/editor/markdown";
import type { DocJSON, GithubEvent } from "@rsva/schema/models";
import { importFixture, issueWithRefs, serverWithIssue, type ServerWithIssue } from "../test/helpers.ts";
import { applyServerChange, applyTx } from "./write.ts";

let { server, ws, refs, owner } = {} as ServerWithIssue;
beforeAll(async () => ({ server, ws, refs, owner } = await serverWithIssue()));
afterAll(() => server.close());

const as = (actor: string, ops: Op[]) => applyTx(ws.workspaceId, actor, randomUUID(), ops);
const say = (issueId: string, body: string): Op => ({
  op: "create",
  m: "Comment",
  id: randomUUID(),
  set: { issueId, body },
});
const url = (projectId: string, level: string, until?: string) =>
  `${server.url}/sync/project-history?project=${projectId}&level=${level}${until ? `&until=${encodeURIComponent(until)}` : ""}`;
const read = async (level: HistoryLevel, until?: string) => {
  const r = await owner(url(refs.other.id, level, until));
  expect(r.status).toBe(200);
  return (await r.json()) as ProjectHistory;
};
const fields = (h: ProjectHistory) => h.history.map((e) => [e.i, e.by, Object.keys(e.d).join(",")]);

test("GET /sync/project-history: the level decides which changes and whether comments come; entries name their issue", async () => {
  const { otherStates, otherLabels } = await issueWithRefs(ws.workspaceId);
  const id = randomUUID();
  // An agent may move an issue into work, not into Todo (packages/policy).
  const first = otherStates[0];
  const second = otherStates.find((s) => s.group === "started");
  await as(ws.ownerId, [
    { op: "create", m: "Issue", id, projectId: refs.other.id, set: { title: "history", stateId: first!.id } },
  ]);
  await as(ws.ownerId, [{ op: "update", m: "Issue", id, set: { assigneeIds: [ws.agentId] } }]);
  await as(ws.agentId, [
    { op: "update", m: "Issue", id, set: { stateId: second!.id, labelIds: [otherLabels[0]!.id] } },
  ]);
  await as(ws.agentId, [{ op: "update", m: "Issue", id, set: { priority: 2 } }]);
  await as(ws.agentId, [say(id, "x".repeat(COMMENT_EXCERPT + 50))]);
  const last = await as(ws.agentId, [
    { op: "update", m: "Document", id, set: { doc: fromMarkdown("The plan") as DocJSON } },
  ]);

  const outcomes = await read("outcomes");
  expect(outcomes.s).toBe(last.s);
  expect(fields(outcomes), "only the move, and only its state").toStrictEqual([[id, ws.agentId, "stateId"]]);
  expect(outcomes.history[0]!.p).toStrictEqual({ stateId: first!.id });
  expect(outcomes.comments).toStrictEqual([]);

  const steps = await read("steps");
  expect(fields(steps)).toStrictEqual([
    [id, ws.ownerId, "stateId"],
    [id, ws.ownerId, "assigneeIds"],
    [id, ws.agentId, "stateId"],
  ]);
  expect(
    steps.comments.map((c) => [c.i, c.by, c.x.length, c.r]),
    "a comment comes as its first characters",
  ).toStrictEqual([[id, ws.agentId, COMMENT_EXCERPT, null]]);

  const everything = await read("everything");
  expect(fields(everything)).toStrictEqual([
    [id, ws.ownerId, "stateId"],
    [id, ws.ownerId, "assigneeIds"],
    [id, ws.agentId, "stateId,labelIds"],
    [id, ws.agentId, "priority"],
    [id, ws.agentId, "description"],
  ]);
});

test("GET /sync/project-history: what GitHub did comes at the level it belongs to, also when the state stayed", async () => {
  const id = randomUUID();
  await as(ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id,
      projectId: refs.other.id,
      set: { title: "pull", stateId: refs.otherStates[0]!.id },
    },
  ]);
  const event = (verb: GithubEvent["verb"]) => ({
    verb,
    repo: "x/y",
    number: 4,
    sha: null,
    title: "t",
    state: "open" as const,
    by: "login",
    closing: false,
    at: new Date().toISOString(),
  });
  for (const verb of ["pushed", "merged"] as const) {
    await applyServerChange(ws.workspaceId, ws.agentId, async () => [
      { m: "Issue", mid: id, a: "U", d: { gh: event(verb) } },
    ]);
  }
  const verbs = async (level: HistoryLevel) =>
    (await read(level)).history.filter((e) => e.i === id && e.gh).map((e) => e.gh!.verb);
  expect(await verbs("outcomes")).toStrictEqual(["merged"]);
  expect(await verbs("steps")).toStrictEqual(["merged"]);
  expect(await verbs("everything")).toStrictEqual(["pushed", "merged"]);
});

test("GET /sync/project-history: 400 for a level or until it does not know, 404 for a project the viewer cannot open", async () => {
  expect((await owner(url(refs.other.id, "milestones"))).status).toBe(400);
  expect((await owner(url(refs.other.id, "steps", "yesterday"))).status).toBe(400);
  expect((await owner(url("nope", "steps"))).status).toBe(404);
  expect((await owner(url(randomUUID(), "steps"))).status).toBe(404);
  const foreign = await importFixture("sample", undefined, 3);
  const elsewhere = await issueWithRefs(foreign.workspaceId);
  expect((await owner(url(elsewhere.project.id, "steps"))).status).toBe(404);
});

test("GET /sync/project-history without a project: the whole workspace's, every project's issues and comments (RSVA-643)", async () => {
  const here = randomUUID();
  const there = randomUUID();
  await as(ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id: here,
      projectId: refs.project.id,
      set: { title: "here", stateId: refs.states[0]!.id },
    },
  ]);
  await as(ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id: there,
      projectId: refs.other.id,
      set: { title: "there", stateId: refs.otherStates[0]!.id },
    },
  ]);
  await as(ws.ownerId, [{ op: "update", m: "Issue", id: here, set: { priority: 1 } }]);
  await as(ws.agentId, [say(there, "seen")]);
  const r = await owner(`${server.url}/sync/project-history?ws=${ws.slug}&level=steps`);
  expect(r.status).toBe(200);
  const h = (await r.json()) as ProjectHistory;
  const issues = new Set(h.history.map((e) => e.i));
  expect(issues.has(here) && issues.has(there), "both projects' issues").toBeTruthy();
  expect(h.comments.filter((c) => c.i === there).map((c) => c.x)).toStrictEqual(["seen"]);
  const one = await read("steps");
  expect(!one.history.some((e) => e.i === here), "a project's history keeps to the project").toBeTruthy();
  expect(
    (await owner(`${server.url}/sync/project-history?level=steps`)).status,
    "neither a project nor a workspace",
  ).toBe(404);
  const foreign = await importFixture("sample", undefined, 4);
  expect(
    (await owner(`${server.url}/sync/project-history?ws=${foreign.slug}&level=steps`)).status,
    "a workspace the viewer is not in",
  ).toBe(404);
});

test("GET /sync/project-history comes in pages: newest first, `until` gives the one before, nothing lost or doubled", async () => {
  const id = randomUUID();
  await as(ws.ownerId, [
    {
      op: "create",
      m: "Issue",
      id,
      projectId: refs.other.id,
      set: { title: "busy", stateId: refs.otherStates[0]!.id },
    },
  ]);
  const made: string[] = [];
  // 300 comments of a kilobyte, ten to a transaction: over a page of 256 KB.
  for (let t = 0; t < 30; t++) {
    const ops = Array.from({ length: 10 }, (_, n) => say(id, `${t}:${n} ${"y".repeat(1000)}`));
    made.push(...ops.map((o) => o.id));
    await as(ws.agentId, ops);
  }
  const pages = [await read("steps")];
  while (pages.at(-1)!.older) {
    pages.push(await read("steps", pages.at(-1)!.older!));
    expect(pages.length < 10).toBeTruthy();
  }
  expect(pages.length >= 2, `${pages.length} pages`).toBeTruthy();
  const got = pages.flatMap((p) => p.comments.map((c) => c.id));
  expect(new Set(got).size, "no comment twice").toBe(got.length);
  for (const c of made) expect(got.includes(c), "every comment once").toBeTruthy();
  const oldest = (p: ProjectHistory) => Math.min(...p.comments.map((c) => Date.parse(c.at)));
  const newest = (p: ProjectHistory) => Math.max(...p.comments.map((c) => Date.parse(c.at)));
  for (let i = 1; i < pages.length; i++) expect(newest(pages[i]!) <= oldest(pages[i - 1]!)).toBeTruthy();
});

test("GET /sync/project-history: a creation says what the issue started with; the project's states and labels come at everything", async () => {
  const { otherStates, otherLabels } = await issueWithRefs(ws.workspaceId);
  const projectId = refs.other.id;
  const id = randomUUID();
  const [stateId, labelId] = [otherStates[0]!.id, otherLabels[0]!.id];
  await as(ws.agentId, [
    {
      op: "create",
      m: "Issue",
      id,
      projectId,
      set: { title: "started with", stateId, labelIds: [labelId], assigneeIds: [ws.ownerId], priority: 2 },
    },
  ]);
  const [state, tag, gone] = [randomUUID(), randomUUID(), randomUUID()];
  await as(ws.ownerId, [
    {
      op: "create",
      m: "WorkflowState",
      id: state,
      set: { projectId, name: "Checked", group: "started", position: 50 },
    },
  ]);
  await as(ws.ownerId, [{ op: "update", m: "WorkflowState", id: state, set: { name: "Approved here" } }]);
  await as(ws.ownerId, [
    { op: "create", m: "Label", id: tag, set: { projectId, name: "area", color: "#12A594", position: 50 } },
  ]);
  await as(ws.ownerId, [{ op: "update", m: "Label", id: tag, set: { color: "#0090FF" } }]);
  await as(ws.ownerId, [
    { op: "create", m: "Label", id: gone, set: { projectId, name: "temporary", color: "#12A594", position: 51 } },
  ]);
  await as(ws.ownerId, [{ op: "update", m: "Label", id: gone, set: { name: "short-lived" } }]);
  await as(ws.ownerId, [{ op: "delete", m: "Label", id: gone }]);
  await as(ws.ownerId, [{ op: "delete", m: "WorkflowState", id: state }]);

  const created = async (level: HistoryLevel) =>
    (await read(level)).history.filter((e) => e.i === id).map((e) => [e.a, e.by, e.d]);
  expect(await created("outcomes"), "outcomes draw the creation from the issue alone").toStrictEqual([]);
  expect(await created("steps"), "steps: the fields steps show").toStrictEqual([
    ["I", ws.agentId, { stateId, assigneeIds: [ws.ownerId] }],
  ]);
  expect(await created("everything"), "no empty fields, no title").toStrictEqual([
    ["I", ws.agentId, { stateId, labelIds: [labelId], assigneeIds: [ws.ownerId], priority: 2 }],
  ]);

  expect((await read("steps")).settings, "states and labels only at everything").toBe(undefined);
  const everything = await read("everything");
  expect(
    everything
      .settings!.filter((e) => new Set<string>([state, tag, gone]).has(e.mid))
      .map((e) => [e.m, e.a, e.mid, e.by, e.d, e.p]),
    "a color change says nothing; deleted ones keep their lines",
  ).toStrictEqual([
    ["WorkflowState", "I", state, ws.ownerId, { name: "Checked", group: "started", isDefault: false }, {}],
    ["WorkflowState", "U", state, ws.ownerId, { name: "Approved here" }, { name: "Checked" }],
    ["Label", "I", tag, ws.ownerId, { name: "area", parentId: null }, {}],
    ["Label", "I", gone, ws.ownerId, { name: "temporary", parentId: null }, {}],
    ["Label", "U", gone, ws.ownerId, { name: "short-lived" }, { name: "temporary" }],
    ["Label", "D", gone, ws.ownerId, {}, { name: "short-lived" }],
    ["WorkflowState", "D", state, ws.ownerId, {}, { name: "Approved here" }],
  ]);
});
