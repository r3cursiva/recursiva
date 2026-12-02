// Two people at one row: what the server does with changes made from different versions of it, and the frames that keep a
// client honest about its connection.
import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import type { Op } from "@rsva/protocol";
import type { DocJSON } from "@rsva/schema/models";
import { eq } from "drizzle-orm";
import { db, schema } from "../db.ts";
import {
  addMember,
  asToken,
  asUser,
  Client,
  delay,
  fetchAs,
  fileFixture,
  lastSyncId,
  rawUpgrade,
  rejects,
  startServer,
} from "../test/helpers.ts";
import { addDays } from "@rsva/schema/days";
import { updateCycle } from "./cycles.ts";
import { deleteLabel } from "./settings.ts";
import { applyTx } from "./write.ts";

const f = fileFixture();
const tx = (ops: Op[], id: string = randomUUID()) => applyTx(f.ws.workspaceId, f.ws.ownerId, id, ops);
const doc = (text: string) =>
  ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }) as DocJSON;

async function newIssue(): Promise<string> {
  const id = randomUUID();
  await tx([
    {
      op: "create",
      m: "Issue",
      id,
      projectId: f.refs.project.id,
      set: { title: "concurrent", stateId: f.refs.states[0]!.id },
    },
  ]);
  return id;
}
const today = () => new Date().toISOString().slice(0, 10);
const row = async (id: string) => (await db.select().from(schema.issue).where(eq(schema.issue.id, id)))[0]!;
const labels = (id: string, labelIds: string[], base: string[]) =>
  tx([{ op: "update", m: "Issue", id, set: { labelIds }, base: { labelIds: base } }]);

test("two people add a label each from the same list: both stay", async () => {
  const id = await newIssue();
  const [one, two] = f.refs.labels.map((l) => l.id);
  await labels(id, [one!], []);
  await labels(id, [two!], []);
  expect<unknown>((await row(id)).labelIds).toStrictEqual([one, two]);
});

test("one takes a label off while another adds one: both changes stay", async () => {
  const id = await newIssue();
  const [one, two, three] = f.refs.labels.map((l) => l.id);
  await labels(id, [one!, two!], []);
  await labels(id, [two!], [one!, two!]);
  await labels(id, [one!, two!, three!], [one!, two!]);
  expect<unknown>((await row(id)).labelIds).toStrictEqual([two, three]);
});

test("both add the same label: it is there once", async () => {
  const id = await newIssue();
  const [one] = f.refs.labels.map((l) => l.id);
  await labels(id, [one!], []);
  const { s } = await labels(id, [one!], []);
  expect<unknown>((await row(id)).labelIds).toStrictEqual([one]);
  expect(s, "nothing changed: no action").toBe(await lastSyncId(f.ws.workspaceId));
});

test("nobody else changed the list: it is taken as sent, its order too", async () => {
  const id = await newIssue();
  const [one, two] = f.refs.labels.map((l) => l.id);
  await labels(id, [one!, two!], []);
  await labels(id, [two!, one!], [one!, two!]);
  expect<unknown>((await row(id)).labelIds).toStrictEqual([two, one]);
});

test("at the same moment, two lists merge under the row's lock", async () => {
  const id = await newIssue();
  const ids = f.refs.labels.map((l) => l.id);
  await Promise.all(ids.map((l) => labels(id, [l], [])));
  expect(new Set((await row(id)).labelIds)).toStrictEqual(new Set(ids));
});

test("a list merged past its size is refused", async () => {
  const id = await newIssue();
  const many = Array.from({ length: 30 }, () => randomUUID());
  await db.update(schema.issue).set({ labelIds: many }).where(eq(schema.issue.id, id));
  await rejects(
    tx([
      {
        op: "update",
        m: "Issue",
        id,
        set: { labelIds: Array.from({ length: 30 }, () => randomUUID()) },
        base: { labelIds: [] },
      },
    ]),
    "invalid",
    /more than 50/,
  );
});

test("a change without a base replaces the list, as the API says", async () => {
  const id = await newIssue();
  const [one, two] = f.refs.labels.map((l) => l.id);
  await labels(id, [one!], []);
  await tx([{ op: "update", m: "Issue", id, set: { labelIds: [two!] } }]);
  expect<unknown>((await row(id)).labelIds).toStrictEqual([two]);
});

const save = (id: string, text: string, base: string | null | undefined, txId: string = randomUUID()) =>
  tx([{ op: "update", m: "Document", id, set: { doc: doc(text) }, ...(base === undefined ? {} : { base }) }], txId);

test("a save from the text as it stands goes through, and the next names it", async () => {
  const id = await newIssue();
  const first = randomUUID();
  const r = await save(id, "first", null, first);
  expect(r.actions[0]!.d!.tx).toBe(first);
  await save(id, "second", first);
});

/** The stored description's paragraphs as text. */
async function texts(id: string): Promise<string[]> {
  const [d] = await db.select().from(schema.document).where(eq(schema.document.id, id));
  return (d!.doc as { content: { content?: { text: string }[] }[] }).content.map((p) =>
    (p.content ?? []).map((t) => t.text).join(""),
  );
}
const docOf = (...paragraphs: string[]) =>
  ({
    type: "doc",
    content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
  }) as DocJSON;
const saveDoc = (id: string, d: DocJSON, base: string | null, txId: string = randomUUID()) =>
  tx([{ op: "update", m: "Document", id, set: { doc: d }, base }], txId);

test("a save from an older text merges with the one that got in first: both people's words stay", async () => {
  const id = await newIssue();
  const theirs = randomUUID();
  await save(id, "theirs", null, theirs);
  const r = await save(id, "mine, from the empty text", null);
  expect(await texts(id)).toStrictEqual(["theirs", "mine, from the empty text"]);
  expect((r.actions[0]!.d!.doc as DocJSON).content?.length, "the action carries the merged text").toStrictEqual(2);
});

test("edits of different paragraphs from one text both stay", async () => {
  const id = await newIssue();
  const start = randomUUID();
  await saveDoc(id, docOf("one", "two", "three"), null, start);
  await saveDoc(id, docOf("one", "two", "three, theirs"), start);
  await saveDoc(id, docOf("one, mine", "two", "three"), start);
  expect(await texts(id)).toStrictEqual(["one, mine", "two", "three, theirs"]);
});

test("a save made on top of a merged one of ours keeps what the merge took in", async () => {
  const id = await newIssue();
  const start = randomUUID();
  await saveDoc(id, docOf("a", "b"), null, start);
  await saveDoc(id, docOf("a, theirs", "b"), start);
  // Ours went out from "a b" and came back merged; the next, sent before that came back, stands on what we sent.
  const ours = randomUUID();
  await saveDoc(id, docOf("a", "b, mine"), start, ours);
  await saveDoc(id, docOf("a", "b, mine", "c, mine"), ours);
  expect(await texts(id)).toStrictEqual(["a, theirs", "b, mine", "c, mine"]);
});

test("a save from a text no longer kept is refused, and the stored words stay", async () => {
  const id = await newIssue();
  const start = randomUUID();
  await save(id, "start", null, start);
  await save(id, "theirs", start);
  await db.delete(schema.documentVersion).where(eq(schema.documentVersion.txId, start));
  await rejects(save(id, "mine", start), "conflict", /someone else changed/);
  expect(await texts(id)).toStrictEqual(["theirs"]);
});

test("a description keeps the texts of its last 100 saves", async () => {
  const id = await newIssue();
  let base: string | null = null;
  for (let i = 0; i < 105; i++) {
    const next = randomUUID();
    await save(id, `v${i}`, base, next);
    base = next;
  }
  const kept = await db.select().from(schema.documentVersion).where(eq(schema.documentVersion.documentId, id));
  expect(kept.length).toBe(100);
});

test("the same text is no conflict, whatever it was edited from", async () => {
  const id = await newIssue();
  await save(id, "same", null);
  await save(id, "same", null);
});

/** An issue with a text, then a save of the same text, which writes no action; the saves' ids. */
async function savedTwice() {
  const id = await newIssue();
  const first = randomUUID();
  const noop = randomUUID();
  await save(id, "text", null, first);
  await save(id, "text", first, noop);
  return { id, first, noop };
}

test("a save of the same text writes nothing, and one that names it is no conflict", async () => {
  const { id, noop } = await savedTwice();
  await save(id, "more text", noop);
});

test("naming a save that wrote nothing does not pass over someone's text after it", async () => {
  const { id, first, noop } = await savedTwice();
  await save(id, "theirs", first);
  await save(id, "mine", noop);
  expect(await texts(id)).toStrictEqual(["theirs", "mine"]);
});

test("a save with no base replaces what is there (the agent API)", async () => {
  const id = await newIssue();
  await save(id, "theirs", null);
  await save(id, "the agent's", undefined);
});

test("a save sent twice is one save: the replay is not a conflict with itself", async () => {
  const id = await newIssue();
  const once = randomUUID();
  const first = await save(id, "once", null, once);
  const again = await save(id, "once", null, once);
  expect(again.s).toBe(first.s);
});

test("the history answer says which save the text is", async () => {
  const id = await newIssue();
  const made = randomUUID();
  await save(id, "text", null, made);
  const owner = fetchAs(await asUser(f.ws.ownerId));
  const h = (await (await owner(`${f.server.url}/sync/history/${id}`)).json()) as { doc: { tx: string } };
  expect(h.doc.tx).toBe(made);
});

test("a ping is answered with the log tail once subscribed, and without it before", async () => {
  const c = await Client.open(f.server.url, await asUser(f.ws.ownerId));
  await c.next((x) => x.t === "hello", 3000, true);
  c.send({ t: "ping" });
  const early = await c.next((x) => x.t === "pong");
  expect("s" in early).toBe(false);
  await c.subscribe(f.ws);
  await c.next((x) => x.t === "caught-up", 3000, true);
  c.send({ t: "ping" });
  const late = await c.next((x) => x.t === "pong");
  expect((late as { s?: number }).s).toBe(await lastSyncId(f.ws.workspaceId));
  c.close();
});

/** A new person's headers: a write budget of their own. */
const asPerson = async () => asToken(f.ws.workspaceId, (await addMember(f.ws.workspaceId, "member")).id);

/**
 * Spends the socket's person's budget. Invalid, so nothing is written, and each still counts: the twentieth passes 16 MiB.
 * Returns the refusal.
 */
async function overBudget(c: Client): Promise<{ id: string; wait: number }> {
  const big = [{ op: "update", m: "Issue", id: f.refs.issue.id, set: { title: "x".repeat(900_000) } }];
  for (let i = 0; i < 20; i++) c.send({ t: "tx", id: randomUUID(), ops: big });
  return (await c.next((x) => x.t === "rej" && x.code === "rate_limited", 8000, true)) as unknown as {
    id: string;
    wait: number;
  };
}

test("past the budget nothing overtakes the refused transaction, and when it comes again the rest go on", async () => {
  const c = await Client.open(f.server.url, await asPerson());
  await c.subscribe(f.ws);
  await c.next((x) => x.t === "caught-up", 3000, true);
  try {
    const first = await overBudget(c);
    const small = randomUUID();
    const ops = [{ op: "update", m: "Issue", id: f.refs.issue.id, set: { priority: 1 } }];
    c.send({ t: "tx", id: small, ops });
    const passed = (await c.next((x) => x.t === "rej" && x.id === small, 8000)) as { code: string; wait: number };
    expect(passed.code, "a small transaction does not slip past the refused one").toBe("rate_limited");
    expect(passed.wait >= 1000).toBeTruthy();
    await delay(first.wait);
    c.send({ t: "tx", id: first.id, ops });
    await c.next((x) => (x.t === "ack" || x.t === "rej") && x.id === first.id, 8000);
    c.send({ t: "tx", id: small, ops });
    await c.next((x) => x.t === "ack" && x.id === small, 8000);
  } finally {
    c.close();
  }
});

test("a client that vanished without closing is let go: it does not answer the server's ping", async () => {
  const server = await startServer({ socketLiveness: 50 });
  try {
    // A bare socket past the upgrade: it reads nothing, so no pong ever goes back (a WebSocket answers pings itself).
    const { status, socket: dead } = await rawUpgrade(server.url, await asUser(f.ws.ownerId));
    expect(status).toBe(101);
    const live = await Client.open(server.url, await asUser(f.ws.ownerId));
    await new Promise((resolve) => dead.once("close", resolve));
    await delay(120);
    expect(live.ws.readyState, "one that answers stays").toBe(live.ws.OPEN);
    live.close();
  } finally {
    await server.close();
  }
});

test("a refused transaction that never comes again does not stop the connection for good", async () => {
  const c = await Client.open(f.server.url, await asPerson());
  try {
    await c.subscribe(f.ws);
    const first = await overBudget(c);
    await delay(first.wait + 5100); // its wait and the block's grace
    const id = randomUUID();
    c.send({ t: "tx", id, ops: [{ op: "update", m: "Issue", id: f.refs.issue.id, set: { priority: 2 } }] });
    await c.next((x) => x.t === "ack" && x.id === id, 8000);
  } finally {
    c.close();
  }
});

/**
 * A transaction that does `work` and holds it uncommitted until `release` is called: the other side of a race, stopped at
 * the moment it has locked and changed its rows.
 */
function holding(work: (t: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let worked!: () => void;
  const ready = new Promise<void>((r) => (worked = r));
  const done = db.transaction(async (t) => {
    await work(t);
    worked();
    await gate;
  });
  return { ready, release, done };
}

test("an issue added while its cycle is being completed is refused, not left in a completed cycle", async () => {
  const id = randomUUID();
  await tx([
    {
      op: "create",
      m: "Cycle",
      id,
      set: {
        projectId: f.refs.project.id,
        name: "Racing",
        startDate: addDays(today(), -900),
        endDate: addDays(today(), -887),
      },
    } as Op,
  ]);
  const i = await newIssue();
  const completing = holding((t) =>
    updateCycle(t, f.ws.workspaceId, f.ws.ownerId, id, { completedAt: new Date().toISOString() }),
  );
  await completing.ready;
  const adding = tx([{ op: "update", m: "Issue", id: i, set: { cycleId: id } }]);
  await delay(150);
  completing.release();
  await completing.done;
  await rejects(adding, "invalid", /completed/);
  expect((await row(i)).cycleId).toBeNull();
});

test("a label added to an issue while it is being deleted is refused, not left on the issue", async () => {
  const id = randomUUID();
  await tx([
    {
      op: "create",
      m: "Label",
      id,
      set: { projectId: f.refs.project.id, name: "racing", color: "#12A594", position: 90 },
    },
  ]);
  const i = await newIssue();
  const deleting = holding((t) => deleteLabel(t, f.ws.workspaceId, id));
  await deleting.ready;
  const adding = tx([{ op: "update", m: "Issue", id: i, set: { labelIds: [id] }, base: { labelIds: [] } }]);
  await delay(150);
  deleting.release();
  await deleting.done;
  await rejects(adding, "bad_ref", /label/);
  expect((await row(i)).labelIds).toStrictEqual([]);
});
