import { afterAll, beforeAll, expect, test } from "bun:test";
import { freezeTime } from "./test/mock.ts";
import { randomUUID } from "node:crypto";
import { get as httpGet } from "node:http";
import type { Fetch } from "@rsva/protocol";
import {
  addMember,
  asToken,
  asUser,
  fetchAs,
  importFixture,
  issueWithRefs,
  startServer,
  type Fixture,
} from "./test/helpers.ts";
import { takeWrite } from "./sync/limits.ts";
import { writeView } from "./sync/views.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let ws: Fixture;
/** The agent's token and the owner's browser. */
let agent: Fetch;
let agentHeaders: Record<string, string>;
let owner: Fetch;
beforeAll(async () => {
  [server, ws] = await Promise.all([startServer(), importFixture()]);
  agentHeaders = await asToken(ws.workspaceId, ws.agentId);
  agent = fetchAs({ ...agentHeaders, "content-type": "application/json" });
  owner = fetchAs({ ...(await asUser(ws.ownerId)), "content-type": "application/json" });
});
afterAll(() => server.close());

const api = (path: string) => `${server.url}/api/v1/workspaces/${ws.slug}${path}`;
const json = async <T = Record<string, unknown>>(r: Response | Promise<Response>) => (await (await r).json()) as T;
interface View {
  key: string;
  title: string;
  state: string;
  priority: string;
  labels: string[];
  assignees: string[];
  parent: string | null;
  updatedAt: string;
  description?: string;
}

test("an issue's dates are read back as written, in the list too", async () => {
  const created = await json<{ key: string }>(
    agent(api("/issues"), {
      method: "POST",
      body: JSON.stringify({ project: "CORE", title: "Dated", startDate: "2027-03-01", dueDate: "2027-03-09" }),
    }),
  );
  const dates = (i: { startDate?: string | null; dueDate?: string | null }) => [i.startDate, i.dueDate];
  expect(dates(await json(agent(api(`/issues/${created.key}`))))).toStrictEqual(["2027-03-01", "2027-03-09"]);
  const listed = await json<{ issues: { key: string; startDate: string; dueDate: string }[] }>(
    agent(api("/issues?project=CORE&limit=1")),
  );
  expect([listed.issues[0]!.key, ...dates(listed.issues[0]!)]).toStrictEqual([created.key, "2027-03-01", "2027-03-09"]);
  await agent(api(`/issues/${created.key}`), { method: "PATCH", body: JSON.stringify({ dueDate: null }) });
  expect(dates(await json(agent(api(`/issues/${created.key}`))))).toStrictEqual(["2027-03-01", null]);
  await agent(api(`/issues/${created.key}`), { method: "DELETE" });
});

test("list: the browser's query language, newest first, a limit; mistakes come back with suggestions", async () => {
  const all = await json<{ total: number; issues: View[] }>(agent(api("/issues?project=CORE&limit=5")));
  expect(all.issues.length).toBe(5);
  expect(all.total > 5).toBeTruthy();
  expect(all.issues.every((i) => i.key.startsWith("CORE-"))).toBeTruthy();
  const times = all.issues.map((i) => Date.parse(i.updatedAt));
  expect(times, "newest first").toStrictEqual([...times].sort((a, b) => b - a));

  const q = encodeURIComponent('state:"In Progress" label:bug');
  const some = await json<{ issues: View[] }>(agent(api(`/issues?project=CORE&q=${q}`)));
  expect(some.issues.length > 0).toBeTruthy();
  expect(some.issues.every((i) => i.state === "In Progress" && i.labels.includes("bug"))).toBeTruthy();

  // The short forms, as the browser's filter and the bot read them (RSVA-368).
  const short = await json<{ issues: View[] }>(
    agent(api(`/issues?project=CORE&q=${encodeURIComponent('#core +bug state:"In Progress"')}`)),
  );
  expect(short.issues.map((i) => i.key)).toStrictEqual(some.issues.map((i) => i.key));

  const bad = await agent(api(`/issues?project=CORE&q=${encodeURIComponent("state:Progres")}`));
  expect(bad.status).toBe(400);
  const err = await json<{ error: string; errors: { suggestions: string[] }[] }>(bad);
  expect(err.error).toBe("invalid_query");
  expect(
    err.errors[0]!.suggestions.some((s) => s.includes("Progress")),
    JSON.stringify(err),
  ).toBeTruthy();
  expect((await agent(api("/issues?project=NOPE"))).status).toBe(400);
  // The whole workspace without a project.
  const ws_ = await json<{ total: number }>(agent(api("/issues?limit=1")));
  expect(ws_.total > all.total).toBeTruthy();
});

test("list: parent:, is: and has: read the workspace, as in the browser (PLNR-51, PLNR-173, RSVA-174)", async () => {
  const create = (title: string, more: Record<string, unknown> = {}) =>
    json<{ key: string }>(
      agent(api("/issues"), { method: "POST", body: JSON.stringify({ project: "CORE", title, ...more }) }),
    );
  const keys = async (q: string) =>
    (await json<{ issues: View[] }>(agent(api(`/issues?project=CORE&limit=500&q=${encodeURIComponent(q)}`)))).issues
      .map((i) => i.key)
      .sort();
  const epic = await create("Epic of the relation filters");
  const child = await create("Under the epic", { parent: epic.key });
  const blocker = await create("Holds the next one up");
  const waiting = await create("Waits on the blocker");
  const rel = await agent(api(`/issues/${waiting.key}/relations`), {
    method: "POST",
    body: JSON.stringify({ type: "blockedBy", issue: blocker.key }),
  });
  expect(rel.ok, await rel.clone().text()).toBeTruthy();

  expect(await keys(`parent:${epic.key.toLowerCase()}`)).toStrictEqual([child.key]);
  expect(!(await keys("parent:none")).includes(child.key)).toBeTruthy();
  expect((await keys("parent:any")).includes(child.key)).toBeTruthy();
  expect((await keys("is:blocked")).includes(waiting.key)).toBeTruthy();
  expect((await keys("is:blocking")).includes(blocker.key)).toBeTruthy();
  expect(!(await keys("-is:blocked")).includes(waiting.key)).toBeTruthy();

  const closed = await agent(api(`/issues/${blocker.key}`), {
    method: "PATCH",
    body: JSON.stringify({ state: "Done" }),
  });
  expect(closed.ok, await closed.clone().text()).toBeTruthy();
  expect(!(await keys("is:blocked")).includes(waiting.key), "a closed blocker holds nobody up").toBeTruthy();
  expect(!(await keys("is:blocking")).includes(blocker.key)).toBeTruthy();

  // has:link from the attachments the index loads with the issues; is:duplicate from the issue's own field (RSVA-174).
  const linked = await agent(api(`/issues/${child.key}/links`), {
    method: "POST",
    body: JSON.stringify({ url: "https://example.com/spec" }),
  });
  expect(linked.status, await linked.clone().text()).toBe(201);
  expect((await keys("has:link")).includes(child.key)).toBeTruthy();
  expect(!(await keys("has:link")).includes(epic.key)).toBeTruthy();
  expect(!(await keys("-has:link")).includes(child.key)).toBeTruthy();
  const dup = await agent(api(`/issues/${waiting.key}/relations`), {
    method: "POST",
    body: JSON.stringify({ type: "duplicateOf", issue: epic.key }),
  });
  expect(dup.ok, await dup.clone().text()).toBeTruthy();
  expect((await keys("is:duplicate")).includes(waiting.key)).toBeTruthy();
  expect(!(await keys("is:duplicate")).includes(epic.key)).toBeTruthy();
  expect(!(await keys("-is:duplicate")).includes(waiting.key)).toBeTruthy();

  const bad = await agent(api(`/issues?q=${encodeURIComponent("parent:CORE-99999")}`));
  expect(bad.status).toBe(400);
  expect((await json<{ message: string }>(bad)).message).toMatch(/No issue named "CORE-99999"/);
});

test("list by a saved view (PLNR-74): its query and order, narrowed by q; private views of others are not found", async () => {
  const set = { icon: "bug", display: { orderBy: "priority" }, layout: "list", tab: false, position: 0 } as const;
  await writeView(ws.workspaceId, ws.ownerId, "owner", {
    op: "save",
    id: randomUUID(),
    set: { ...set, name: "Core bugs", query: "project:CORE label:bug -state:Done", shared: true },
  });
  await writeView(ws.workspaceId, ws.ownerId, "owner", {
    op: "save",
    id: randomUUID(),
    set: { ...set, name: "Mine only", query: "", shared: false },
  });
  const got = await json<{ total: number; issues: View[] }>(
    agent(api(`/issues?view=${encodeURIComponent("core bugs")}&limit=500`)),
  );
  expect(got.total > 0).toBeTruthy();
  expect(
    got.issues.every((i) => i.key.startsWith("CORE-") && i.labels.includes("bug") && i.state !== "Done"),
  ).toBeTruthy();
  const narrowed = await json<{ issues: View[] }>(
    agent(api(`/issues?view=Core%20bugs&q=${encodeURIComponent('state:"In Progress"')}`)),
  );
  expect(narrowed.issues.every((i) => i.state === "In Progress")).toBeTruthy();
  const missing = await agent(api("/issues?view=Mine%20only"));
  expect(missing.status).toBe(400);
  expect((await json<{ message: string }>(missing)).message).toMatch(/"Core bugs"/);
});

test("order: in q orders the list as ?order= does, and ?order= wins (PLNR-401)", async () => {
  const keys = async (params: string) =>
    (await json<{ issues: View[] }>(agent(api(`/issues?project=CORE&limit=500&${params}`)))).issues.map((i) => i.key);
  const byPriority = await keys("order=priority");
  expect(byPriority, "the fixture tells the two orders apart").not.toStrictEqual(await keys("order=createdAt"));
  expect(await keys(`q=${encodeURIComponent("order:priority")}`)).toStrictEqual(byPriority);
  expect(await keys(`q=${encodeURIComponent("sort:created")}&order=priority`)).toStrictEqual(byPriority);
  const bad = await agent(api(`/issues?project=CORE&q=${encodeURIComponent("order:colour")}`));
  expect(bad.status).toBe(400);
});

test("create and change by name: state, labels, people by email or me, parent by key, Markdown description", async () => {
  const { issue: parent, project } = await issueWithRefs(ws.workspaceId, "CORE");
  const r = await agent(api("/issues"), {
    method: "POST",
    body: JSON.stringify({
      project: "core",
      title: "Agent-made issue",
      state: "in progress",
      priority: "high",
      labels: ["Bug", "chore"],
      assignees: ["me"],
      parent: `${project.key}-${parent.number}`,
      description: "## Plan\n\n- [ ] one",
    }),
  });
  expect(r.status, await r.clone().text()).toBe(201);
  const { key } = await json<{ key: string }>(r);
  expect(key).toMatch(/^CORE-\d+$/);
  const got = await json<View>(agent(api(`/issues/${key}`)));
  expect(got.state).toBe("In Progress");
  expect(got.priority).toBe("high");
  expect(got.labels.sort()).toStrictEqual(["bug", "chore"]);
  expect(got.assignees).toStrictEqual([`bot@${ws.slug}.test`]);
  expect(got.parent).toBe(`${project.key}-${parent.number}`);
  expect(got.description).toBe("## Plan\n\n- [ ] one\n");

  const patched = await agent(api(`/issues/${key}`), {
    method: "PATCH",
    body: JSON.stringify({ labels: [], assignees: [], parent: null, priority: 0 }),
  });
  expect(patched.status).toBe(200);
  const after = await json<View>(agent(api(`/issues/${key}`)));
  expect([after.labels, after.assignees, after.parent, after.priority]).toStrictEqual([[], [], null, "none"]);

  // Unknown names are refused with what exists.
  const badLabel = await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ labels: ["nope"] }) });
  expect(badLabel.status).toBe(400);
  expect((await json<{ message: string }>(badLabel)).message).toMatch(/no label "nope"; labels: .*"bug"/);
  const badState = await agent(api("/issues"), {
    method: "POST",
    body: JSON.stringify({ project: "CORE", title: "x", state: "Nope" }),
  });
  expect((await json<{ message: string }>(badState)).message).toMatch(/no state "Nope".*"Backlog"/);
  // Without a state, the project's default.
  const plain = await json<{ key: string }>(
    agent(api("/issues"), { method: "POST", body: JSON.stringify({ project: "CORE", title: "Default state" }) }),
  );
  expect((await json<View>(agent(api(`/issues/${plain.key}`)))).state).toBe("Backlog");
});

test("mentions in Markdown name members by email, me or id; stored by id, an unknown one refused", async () => {
  const { issue, project } = await issueWithRefs(ws.workspaceId, "CORE");
  const key = `${project.key}-${issue.number}`;
  const ownerEmail = `owner@${ws.slug}.test`;
  const posted = await agent(api(`/issues/${key}/comments`), {
    method: "POST",
    body: JSON.stringify({ body: `cc [@Boss](mention:${ownerEmail.toUpperCase()}) and [](mention:me)` }),
  });
  expect(posted.status, await posted.clone().text()).toBe(201);
  const { comments } = await json<{ comments: { id: string; body: string }[] }>(agent(api(`/issues/${key}/comments`)));
  const { id } = await json<{ id: string }>(posted);
  expect(comments.find((c) => c.id === id)!.body).toBe(
    `cc [@Boss](mention:${ws.ownerId}) and [@Agent](mention:${ws.agentId})`,
  );

  const patched = await agent(api(`/issues/${key}`), {
    method: "PATCH",
    body: JSON.stringify({ description: `for [](mention:${ownerEmail})` }),
  });
  expect(patched.status, await patched.clone().text()).toBe(200);
  const got = await json<View>(agent(api(`/issues/${key}`)));
  expect(got.description!).toMatch(new RegExp(`^for \\[@[^\\]]+\\]\\(mention:${ws.ownerId}\\)\\n$`));

  // Other ways to write the link would be stored unresolved: refused, as is a mention-looking link in code.
  for (const body of ["[@A](<mention:me>)", '[@A](mention:me "t")', "[@A](mention:me) and `[x](mention:me)`"]) {
    const r = await agent(api(`/issues/${key}/comments`), { method: "POST", body: JSON.stringify({ body }) });
    expect(r.status, body).toBe(400);
    expect((await json<{ message: string }>(r)).message).toMatch(/write a mention as/);
  }
  // At most 50 different people per comment.
  const many = Array.from({ length: 51 }, (_, i) => `[@p](mention:p${i}@x.test)`).join(" ");
  const tooMany = await agent(api(`/issues/${key}/comments`), { method: "POST", body: JSON.stringify({ body: many }) });
  expect(tooMany.status).toBe(400);
  for (const r of [
    agent(api(`/issues/${key}/comments`), {
      method: "POST",
      body: JSON.stringify({ body: "[@x](mention:nobody@x.test)" }),
    }),
    agent(api(`/issues/${key}`), {
      method: "PATCH",
      body: JSON.stringify({ description: "[@x](mention:nobody@x.test)" }),
    }),
  ]) {
    const res = await r;
    expect(res.status).toBe(400);
    expect((await json<{ message: string }>(res)).message).toMatch(/no member "nobody@x.test"; members: /);
  }
});

test("agents cannot move issues to Todo or Approved, people can; a read token cannot create", async () => {
  const { issue, project } = await issueWithRefs(ws.workspaceId, "CORE");
  const key = `${project.key}-${issue.number}`;
  for (const state of ["Todo", "Approved"]) {
    const r = await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ state }) });
    expect(r.status).toBe(403);
    const body = await json<{ error: string; message: string }>(r);
    expect(body.error).toBe("forbidden");
    expect(body.message).toMatch(new RegExp(`agents cannot move issues to "${state}"`));
  }
  const create = await agent(api("/issues"), {
    method: "POST",
    body: JSON.stringify({ project: "CORE", title: "Straight to Todo", state: "Todo" }),
  });
  expect(create.status).toBe(403);
  expect(
    (await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ state: "In Review" }) })).status,
  ).toBe(200);
  expect(
    (await owner(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ state: "Approved" }) })).status,
  ).toBe(200);

  const read = fetchAs({ ...(await asToken(ws.workspaceId, ws.agentId, "read")), "content-type": "application/json" });
  expect(
    (await read(api("/issues"), { method: "POST", body: JSON.stringify({ project: "CORE", title: "x" }) })).status,
  ).toBe(403);
  expect((await read(api("/issues?project=CORE&limit=1"))).status).toBe(200);
});

test("delete into the trash and restore; a deleted issue is out of lists and takes no edits until restored", async () => {
  const created = await json<{ key: string }>(
    agent(api("/issues"), { method: "POST", body: JSON.stringify({ project: "CORE", title: "to the trash" }) }),
  );
  const key = created.key;
  const del = await agent(api(`/issues/${key}`), { method: "DELETE" });
  expect(del.status, await del.clone().text()).toBe(200);
  const gone = await json<View & { deletedAt: string | null }>(agent(api(`/issues/${key}`)));
  expect(gone.deletedAt, "a deleted issue is still read by key, with its time").toBeTruthy();
  const list = await json<{ issues: View[] }>(
    agent(api(`/issues?project=CORE&q=${encodeURIComponent('"to the trash"')}`)),
  );
  expect(!list.issues.some((i) => i.key === key)).toBeTruthy();
  const edit = await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ title: "x" }) });
  expect(edit.status).toBe(400);
  expect((await json<{ error: string }>(edit)).error).toBe("deleted");
  expect(
    (await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ deleted: false, title: "back" }) }))
      .status,
  ).toBe(200);
  const back = await json<View & { deletedAt: string | null }>(agent(api(`/issues/${key}`)));
  expect(back.deletedAt).toBe(null);
  expect(back.title).toBe("back");
  // Archive needs a closed state; true and false only.
  expect(
    (await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ archived: true }) })).status,
  ).toBe(400);
  expect(
    (await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ archived: "yes" }) })).status,
  ).toBe(400);
  expect(
    (await agent(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ state: "Done", archived: true }) }))
      .status,
  ).toBe(200);
  expect((await json<{ archivedAt: string | null }>(agent(api(`/issues/${key}`)))).archivedAt).toBeTruthy();
  // Someone else's issue: the agent is a member, not its creator.
  const { issue } = await issueWithRefs(ws.workspaceId, "CORE");
  const theirs = await agent(api(`/issues/CORE-${issue.number}`), { method: "DELETE" });
  expect(theirs.status).toBe(403);
  expect((await json<{ error: string }>(theirs)).error).toBe("forbidden");
});

test("past the write budget a write answers 429 rate_limited with retry-after, and nothing is written (PLNR-411)", async () => {
  // The budget refills all the time: stop the clock it reads, so the drained budget stays drained.
  freezeTime();
  // A member of their own: the budget is per person, and the agent's is used by the other tests.
  const m = await addMember(ws.workspaceId, "member");
  const as = fetchAs({ ...(await asToken(ws.workspaceId, m.id)), "content-type": "application/json" });
  const { issue, project } = await issueWithRefs(ws.workspaceId, "CORE");
  const key = `${project.key}-${issue.number}`;
  // Their sockets would have used it up the same way: the budget is shared (sync/limits.ts).
  while (takeWrite(m.id, 1, 0));
  const r = await as(api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ title: "over the budget" }) });
  expect(r.status).toBe(429);
  expect(Number(r.headers.get("retry-after")) >= 1, "it says how long to wait").toBeTruthy();
  expect(await r.json()).toStrictEqual({ error: "rate_limited", message: "too many changes" });
  expect((await json<View>(as(api(`/issues/${key}`)))).title).not.toBe("over the budget");
});

test("relations and links by key: both ends in the issue, a pair keeps one relation, links by address", async () => {
  const make = async (title: string) =>
    (
      await json<{ key: string }>(
        agent(api("/issues"), { method: "POST", body: JSON.stringify({ project: "CORE", title }) }),
      )
    ).key;
  const [a, b, c] = [await make("rel a"), await make("rel b"), await make("rel c")];
  const post = (key: string, body: object) =>
    agent(api(`/issues/${key}/relations`), { method: "POST", body: JSON.stringify(body) });
  expect((await post(a, { type: "blocks", issue: b })).status).toBe(200);
  expect((await post(a, { type: "related", issue: c })).status).toBe(200);
  const view = async (key: string) =>
    json<{
      relations: Record<string, unknown>;
      links: { id: string; kind: string; url: string; title: string; createdBy: string }[];
    }>(agent(api(`/issues/${key}`)));
  expect((await view(a)).relations).toStrictEqual({
    blockedBy: [],
    blocks: [b],
    related: [c],
    duplicateOf: null,
    duplicates: [],
  });
  expect((await view(b)).relations.blockedBy).toStrictEqual([a]);
  expect((await view(c)).relations.related).toStrictEqual([a]);
  // Another kind for the same pair replaces the first.
  await post(b, { type: "duplicateOf", issue: a });
  expect((await view(b)).relations).toStrictEqual({
    blockedBy: [],
    blocks: [],
    related: [],
    duplicateOf: a,
    duplicates: [],
  });
  expect((await agent(api(`/issues/${c}/relations/${a}`), { method: "DELETE" })).status).toBe(200);
  expect((await view(a)).relations.related).toStrictEqual([]);
  expect((await post(a, { type: "parent", issue: b })).status).toBe(400);
  expect((await post(a, { type: "blocks", issue: "CORE-999999" })).status).toBe(400);
  expect((await post(a, { type: "blocks", issue: a })).status).toBe(400);

  const link = await agent(api(`/issues/${a}/links`), {
    method: "POST",
    body: JSON.stringify({ url: "https://github.com/acme/app/pull/7", title: "Fix" }),
  });
  expect(link.status).toBe(201);
  const { id } = await json<{ id: string }>(link);
  const [l] = (await view(a)).links;
  expect([l!.id, l!.kind, l!.title]).toStrictEqual([id, "github_pr", "Fix"]);
  expect(l!.createdBy).toMatch(/^bot@/);
  expect(
    (await agent(api(`/issues/${a}/links`), { method: "POST", body: JSON.stringify({ url: "javascript:alert(1)" }) }))
      .status,
  ).toBe(400);
  // A link is removed through its own issue only.
  expect((await agent(api(`/issues/${b}/links/${id}`), { method: "DELETE" })).status).toBe(404);
  expect((await agent(api(`/issues/${a}/links/${id}`), { method: "DELETE" })).status).toBe(200);
  expect((await view(a)).links).toStrictEqual([]);
  // An id that is 36 hex digits and dashes but no UUID is no link, comment or token: a 404, not the database's 500 (RSVA-428).
  const notUuid = "-".repeat(36);
  expect((await agent(api(`/issues/${a}/links/${notUuid}`), { method: "DELETE" })).status).toBe(404);
  expect((await agent(api(`/issues/${a}/comments/${notUuid}`), { method: "DELETE" })).status).toBe(404);
  expect((await owner(api(`/tokens/${notUuid}`), { method: "DELETE" })).status).toBe(404);
});

test("answers over 1 KB come compressed as asked (brotli, gzip), smaller ones and identity as they are (PLNR-234)", async () => {
  const get = (path: string, accept: string) => agent(api(path), { headers: { "accept-encoding": accept } });
  const plain = await json<{ total: number }>(get("/issues?project=CORE&limit=50", "identity"));
  for (const enc of ["br", "gzip"]) {
    const r = await get("/issues?project=CORE&limit=50", enc === "br" ? "br, gzip" : "gzip, deflate");
    expect(r.headers.get("content-encoding")).toBe(enc);
    expect(r.headers.get("vary")).toBe("accept-encoding");
    expect(await r.json(), `${enc}: the same answer`).toStrictEqual(plain);
  }
  const noBrotli = await get("/issues?project=CORE&limit=50", "br;q=0, gzip");
  expect(noBrotli.headers.get("content-encoding")).toBe("gzip");
  expect((await get("/issues?project=CORE&limit=50", "br;q=0")).headers.get("content-encoding")).toBe(null);
  const identity = await get("/issues?project=CORE&limit=50", "identity");
  expect(identity.headers.get("content-encoding")).toBe(null);
  const small = await get("/issues?project=NOPE", "br");
  expect(small.status).toBe(400);
  expect(small.headers.get("content-encoding"), "an error a few dozen bytes long is not worth it").toBe(null);
  // Bytes on the wire: fetch decodes, node:http does not.
  const raw = await new Promise<number>((resolve, reject) => {
    httpGet(api("/issues?project=CORE&limit=50"), { headers: { ...agentHeaders, "accept-encoding": "br" } }, (res) => {
      let n = 0;
      res.on("data", (c: Buffer) => (n += c.length));
      res.on("end", () => resolve(n));
    }).on("error", reject);
  });
  expect(
    raw < JSON.stringify(plain).length / 3,
    `${raw} B compressed against ${JSON.stringify(plain).length} B`,
  ).toBeTruthy();
});

test("PATCH many issues (RSVA-303): one change by name in each one's project, lists added to and taken from, rights first", async () => {
  const create = async (labels: string[]) =>
    (
      await json<{ key: string }>(
        agent(api("/issues"), {
          method: "POST",
          body: JSON.stringify({ project: "CORE", title: `Bulk ${randomUUID()}`, labels, force: true }),
        }),
      )
    ).key;
  const a = await create(["bug"]);
  const b = await create(["chore"]);
  const many = (body: Record<string, unknown>) =>
    agent(api("/issues"), { method: "PATCH", body: JSON.stringify(body) });

  const r = await many({
    keys: [a, b.toLowerCase()],
    state: "In Progress",
    priority: "high",
    addLabels: ["Bug"],
    removeLabels: ["chore"],
    addAssignees: ["me"],
  });
  expect(r.status, await r.clone().text()).toBe(200);
  expect((await json<{ changed: number }>(r)).changed).toBe(2);
  for (const k of [a, b]) {
    const got = await json<View>(agent(api(`/issues/${k}`)));
    expect([got.state, got.priority, got.labels, got.assignees], k).toStrictEqual([
      "In Progress",
      "high",
      ["bug"],
      [`bot@${ws.slug}.test`],
    ]);
  }
  // Nothing left to change: no write.
  expect((await json<{ changed: number }>(many({ keys: [a, b], addLabels: ["bug"] }))).changed).toBe(0);
  await many({ keys: [a, b], removeAssignees: ["me"] });
  expect((await json<View>(agent(api(`/issues/${a}`)))).assignees).toStrictEqual([]);

  // Refusals: no keys, nothing to change, a list replaced and changed at once, a move, an unknown name, an unknown key.
  for (const body of [
    { state: "Done" },
    { keys: [a] },
    { keys: [a], labels: [], addLabels: ["bug"] },
    { keys: [a], project: "CORE" },
    { keys: [a], addLabels: ["nope"] },
    { keys: [a, "CORE-999999"], priority: 1 },
  ])
    expect((await many(body)).status, JSON.stringify(body)).toBe(400);
  // An agent may not set Approved on any of them: none changes.
  expect((await many({ keys: [a, b], state: "Approved" })).status).toBe(403);
  expect((await json<View>(agent(api(`/issues/${b}`)))).state).toBe("In Progress");

  // A deleted issue takes no change until restored, which the same call may do.
  await agent(api(`/issues/${b}`), { method: "DELETE" });
  expect((await many({ keys: [a, b], priority: 2 })).status).toBe(400);
  expect((await many({ keys: [a, b], deleted: true })).status).toBe(400);
  expect((await many({ keys: [b], deleted: false })).status).toBe(200);
  expect((await many({ keys: [a, b], deleted: true })).status).toBe(200);
});
