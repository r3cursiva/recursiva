import { expect, test } from "bun:test";
import { txChunks, type Action, type Op, type SnapshotLine } from "@rsva/protocol";
import { DONE, ISSUE, online, PROJECT, reopened, snapshot, TODO, until, WS } from "./fake.ts";

const [A, B, C] = ISSUE;
const BUG = "00000000-0000-7000-8000-0000000000e1";

test("a renamed project is found by its old keys too; archive hides it from the list", async () => {
  const { store, socket } = await online();
  expect(store.projectByKey("PLN")?.id, "a former key from the snapshot").toBe(PROJECT);
  store.updateProject(PROJECT, { key: "PL" });
  expect(store.projectByKey("PL")?.id).toBe(PROJECT);
  expect(store.issueKey(store.issues.get(A)!)).toBe("PL-1");
  const [tx] = socket().frames("tx");
  socket().push({
    t: "d",
    a: [{ id: 11, m: "Project", mid: PROJECT, a: "U", d: { key: "PL", formerKeys: ["PLN", "PLANE"] } }],
  });
  socket().push({ t: "ack", id: tx!.id, s: 11 });
  expect(store.projectByKey("PLANE")?.key, "the old key leads to the project").toBe("PL");
  expect(store.issueByKey("PLANE-2")?.id).toBe(B);

  store.updateProject(PROJECT, { archivedAt: "2026-10-28T00:00:00Z" });
  expect(store.projectList()).toStrictEqual([]);
  expect(store.archivedProjects().map((p) => p.id)).toStrictEqual([PROJECT]);
  store.updateProject(PROJECT, { archivedAt: "2026-10-29T00:00:00Z" }); // already archived: nothing sent
  expect(socket().frames("tx").length).toBe(2);
  store.dispose();
});

test("a new project shows at once with its states, all in one transaction; a rejection takes it all back", async () => {
  const { store, socket } = await online();
  const p = store.createProject({ name: "  New   site ", key: "SITE", color: "teal" });
  expect([p.name, p.key, p.color, p.issueCounter, p.archivedAt]).toStrictEqual(["New site", "SITE", "teal", 0, null]);
  expect(store.projectByKey("SITE")?.id).toBe(p.id);
  expect(store.projectList().some((x) => x.id === p.id)).toBeTruthy();
  expect(store.statesOf(p.id).map((s) => [s.name, s.group, s.isDefault])).toStrictEqual([
    ["Backlog", "backlog", true],
    ["Todo", "unstarted", false],
    ["In Progress", "started", false],
    ["Done", "completed", false],
    ["Cancelled", "cancelled", false],
  ]);
  const [tx] = socket().frames("tx");
  expect(
    tx!.ops.map((o: Op) => `${o.op}:${o.m}`),
    "one transaction",
  ).toStrictEqual(["create:Project", ...Array(5).fill("create:WorkflowState")]);
  expect(tx!.ops[0]).toStrictEqual({
    op: "create",
    m: "Project",
    id: p.id,
    set: { name: "New site", key: "SITE", color: "teal" },
  });

  socket().push({ t: "rej", id: tx!.id, code: "conflict", msg: "project SITE exists" });
  expect(store.projects.get(p.id)).toBe(undefined);
  expect(store.statesOf(p.id).length).toBe(0);
  store.dispose();
});

test("moving the default sends the old one off and the new one on, in one transaction", async () => {
  const { store, socket } = await online();
  store.updateState(DONE, { isDefault: true });
  expect(store.statesOf(PROJECT).map((s) => [s.name, s.isDefault])).toStrictEqual([
    ["Todo", false],
    ["Done", true],
  ]);
  expect(socket().frames("tx")[0]!.ops).toStrictEqual([
    { op: "update", m: "WorkflowState", id: TODO, set: { isDefault: false } },
    { op: "update", m: "WorkflowState", id: DONE, set: { isDefault: true } },
  ]);
  store.updateState(DONE, { isDefault: false }); // switching a default off is not a move
  expect(socket().frames("tx").length).toBe(1);
  store.dispose();
});

test("deleting a state moves its issues first; a rejection brings the state and the issues back", async () => {
  const { store, socket } = await online();
  store.deleteState(TODO, DONE);
  expect(store.statesOf(PROJECT).map((s) => [s.name, s.isDefault])).toStrictEqual([["Done", true]]);
  for (const id of [A, B, C]) expect(store.issues.get(id)!.stateId).toBe(DONE);
  const [tx] = socket().frames("tx");
  expect(tx!.ops.map((o: Op) => `${o.op}:${o.m}`)).toStrictEqual([
    "update:Issue",
    "update:Issue",
    "update:Issue",
    "update:WorkflowState",
    "delete:WorkflowState",
  ]);
  socket().push({ t: "rej", id: tx!.id, code: "bad_ref", msg: "no" });
  expect(store.statesOf(PROJECT).map((s) => [s.name, s.isDefault])).toStrictEqual([
    ["Todo", true],
    ["Done", false],
  ]);
  for (const id of [A, B, C]) expect(store.issues.get(id)!.stateId).toBe(TODO);
  store.dispose();
});

test("a pending state removal is kept in the saved copy: after a reload, a rejection still restores it", async () => {
  const h = await online();
  const s = h.store.createState(PROJECT, "Review", "started");
  const [create] = h.socket().frames("tx");
  const row = {
    id: s.id,
    projectId: PROJECT,
    name: "Review",
    group: "started",
    color: "#F59E0B",
    position: s.position,
    isDefault: false,
  };
  h.socket().push({ t: "d", a: [{ id: 11, m: "WorkflowState", mid: s.id, a: "I", d: row } satisfies Action] });
  h.socket().push({ t: "ack", id: create!.id, s: 11 });
  h.store.deleteState(s.id, TODO);
  expect(h.store.states.get(s.id)).toBe(undefined);
  const again = await reopened(h);
  expect(again.store.states.get(s.id), "the queued removal is replayed over the saved copy").toBe(undefined);
  again.socket().hello();
  await until(() => again.socket().frames("tx").length > 0, "the queue is sent again");
  const [del] = again.socket().frames("tx");
  again.socket().push({ t: "rej", id: del!.id, code: "bad_ref", msg: "no" });
  expect(again.store.states.get(s.id)?.name).toBe("Review");
  again.store.dispose();
});

test("deleting a label takes it off issues and lifts labels inside it", async () => {
  const { store, socket } = await online();
  const child = store.createLabel(PROJECT, "frontend", "#00ff00");
  store.updateLabel(child.id, { parentId: BUG });
  store.updateIssue(A, { labelIds: [BUG, child.id] });
  store.deleteLabel(BUG);
  expect(store.issues.get(A)!.labelIds).toStrictEqual([child.id]);
  expect(store.labels.get(child.id)!.parentId).toBe(null);
  expect(store.labels.get(BUG)).toBe(undefined);
  expect(
    socket()
      .frames("tx")
      .at(-1)!
      .ops.map((o: Op) => `${o.op}:${o.m}`),
  ).toStrictEqual(["update:Issue", "update:Label", "delete:Label"]);
  store.dispose();
});

test("a local copy saved without the project's newer fields still opens, and keeps them once they arrive", async () => {
  // A snapshot of the current protocol whose Project batch lacks color and formerKeys (a half-updated dev server).
  const serve = snapshot(10).map((l) =>
    l.t === "b" && l.m === "Project"
      ? {
          ...l,
          c: ["id", "key", "name", "issueCounter", "createdAt", "archivedAt"],
          r: [[PROJECT, "PLANE", "Plane", 3, "2026-10-27T00:00:00Z", null]],
        }
      : l,
  );
  const h = await online({ serve });
  expect(h.store.projectByKey("PLANE")?.id).toBe(PROJECT);
  expect(h.store.projects.get(PROJECT)!.formerKeys).toStrictEqual([]);
  h.socket().push({ t: "d", a: [{ id: 11, m: "Project", mid: PROJECT, a: "U", d: { color: "teal" } }] });
  const again = await reopened(h);
  expect(again.store.projects.get(PROJECT)!.color, "the field is in the saved copy now").toBe("teal");
  expect(again.store.projectByKey("PLANE")?.id).toBe(PROJECT);
  again.store.dispose();
});

test("a workspace rename shows at once, goes alone in its transaction and is reverted when refused", async () => {
  const { store, socket } = await online();
  store.updateWorkspace({ name: "Atlas", color: "teal" }); // the name is unchanged: only the color is sent
  expect(store.workspace?.color).toBe("teal");
  const [tx] = socket().frames("tx");
  expect(tx!.ops).toStrictEqual([{ op: "update", m: "Workspace", id: WS.id, set: { color: "teal" } }]);
  socket().push({ t: "rej", id: tx!.id, code: "forbidden", msg: "a member cannot change Workspace" });
  expect(store.workspace?.color, "back to the server's value").toBe(null);

  store.updateWorkspace({ name: "Beacon" });
  // Someone else changes the color meanwhile: their value shows, the pending name stays on top.
  socket().push({ t: "d", a: [{ id: 11, m: "Workspace", mid: WS.id, a: "U", d: { color: "umber" } }] });
  expect([store.workspace?.name, store.workspace?.color]).toStrictEqual(["Beacon", "umber"]);
  store.dispose();
});

test("the saved copy keeps the server's workspace and the queue replays a pending rename over it", async () => {
  const h = await online();
  h.socket().push({ t: "d", a: [{ id: 11, m: "Workspace", mid: WS.id, a: "U", d: { color: "indigo" } }] });
  h.store.updateWorkspace({ name: "Renamed" });
  const again = await reopened(h);
  expect([again.store.workspace?.name, again.store.workspace?.color]).toStrictEqual(["Renamed", "indigo"]);
  again.socket().hello();
  await until(() => again.socket().frames("tx").length > 0, "the queue is sent again");
  const [tx] = again.socket().frames("tx");
  again.socket().push({ t: "rej", id: tx!.id, code: "invalid", msg: "no" });
  expect(again.store.workspace?.name, "the saved copy held the server's name, not the pending one").toBe("Atlas");
  again.store.dispose();
});

test("a local copy saved before the workspace had a color opens with none", async () => {
  const serve = snapshot(10).map((l) =>
    l.t === "meta" ? { ...l, ws: { id: WS.id, slug: WS.slug, name: WS.name } } : l,
  ) as SnapshotLine[];
  const h = await online({ serve });
  expect(h.store.workspace?.color).toBe(null);
  h.store.dispose();
});

test("a big change is split under the server's limit: `first` over as many transactions as it takes, `last` with its end", () => {
  const ops = (n: number, tag: string) =>
    Array.from({ length: n }, (_, i): Op => ({ op: "delete", m: "Label", id: `${tag}${i}` }));
  const sizes = (first: number, last: number) =>
    txChunks({ first: ops(first, "first"), last: ops(last, "last") }, 500).map((tx) => tx.length);
  expect(sizes(499, 1)).toStrictEqual([500]);
  expect(sizes(500, 1)).toStrictEqual([500, 1]);
  expect(sizes(1001, 2)).toStrictEqual([500, 500, 3]);
  expect(sizes(0, 1)).toStrictEqual([1]);
  const [one, two] = txChunks({ first: ops(500, "first"), last: ops(1, "last") }, 500);
  expect([one!.at(-1)!.id, two!.map((o) => o.id)], "in order, the last ops at the end").toStrictEqual([
    "first499",
    ["last0"],
  ]);
});
