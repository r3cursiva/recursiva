import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { and, eq, or, sql as dsql } from "drizzle-orm";
import type { Fetch } from "@rsva/protocol";
import { db, schema } from "./db.ts";
import { createToken } from "./auth/tokens.ts";
import { applyTx } from "./sync/write.ts";
import { addMember, apiFixture, asToken, fetchAs } from "./test/helpers.ts";

const f = apiFixture();
const json = async <T>(r: Promise<Response>) => (await (await r).json()) as T;
const post = (as: Fetch, path: string, b: unknown = {}) => as(f.api(path), { method: "POST", body: JSON.stringify(b) });
const tokenOf = async (userId: string, scope: "read" | "write" = "write") =>
  fetchAs({ ...(await asToken(f.ws.workspaceId, userId, scope)), "content-type": "application/json" });

interface View {
  id: string;
  key: string;
  status: string;
  answer: string | null;
  answerOption: number | null;
  answeredBy: string | null;
  byRule: boolean;
  recommended: number;
  options: { label: string; detail: string; why: string }[];
}
interface CommentRow {
  id: string;
  parentId: string | null;
  author: string;
  body: string;
}

const ASK = {
  question: "Which courier should ship orders to Greece?",
  options: [
    { label: "Speedy", detail: "€6.40 · 3–4 days", why: "Most orders are under €60." },
    { label: "DHL Express", detail: "€14.90 · 1–2 days" },
  ],
  recommend: 1,
  evidence: ["#77"],
};

/** A new issue of the agent's; titles apart, so the create is not refused as a likely duplicate. */
async function issue(title: string) {
  return (await json<{ key: string }>(post(f.agent, "/issues", { project: "CORE", title }))).key;
}
const claim = (key: string, as = f.agent) => post(as, `/issues/${key}/runs`, { stage: "work" });
const ask = (key: string, b: unknown = ASK, as = f.agent) => post(as, `/issues/${key}/decisions`, b);
/** A question from the run's holder: the agent claims the issue, then asks. */
async function asked(title: string, b: Record<string, unknown> = {}) {
  const key = await issue(title);
  expect((await claim(key)).status).toBe(201);
  const r = await ask(key, { ...ASK, ...b });
  expect(r.status, await r.clone().text()).toBe(201);
  return { key, ...((await r.json()) as { decision: View; runEnded: boolean }) };
}
const comments = async (key: string) =>
  (await json<{ comments: CommentRow[] }>(f.owner(f.api(`/issues/${key}/comments`)))).comments;
const open = async () => (await json<{ decisions: View[] }>(f.owner(f.api("/decisions")))).decisions;
const runsOf = async (key: string) =>
  (await json<{ runs: { outcome: string | null }[] }>(f.agent(f.api(`/issues/${key}/runs`)))).runs;
const rulesOf = async () =>
  (
    await json<{ rules: { id: string; kind: string; topic: string; answer: string; answered: { key: string }[] }[] }>(
      f.owner(f.api("/decision-rules")),
    )
  ).rules;

test("the run's holder asks: the row, its mirror comment and the run's end in one go; one open question per issue; the issue waits", async () => {
  const { key, decision, runEnded } = await asked("Courier for the Greek orders");
  expect([decision.status, decision.recommended, decision.options[0]!.why, runEnded]).toStrictEqual([
    "open",
    1,
    "Most orders are under €60.",
    true,
  ]);
  expect((await open()).some((d) => d.id === decision.id)).toBeTruthy();
  const [mirror] = await comments(key);
  expect(mirror!.body).toMatch(/^\*\*Question:\*\* Which courier/);
  expect((await runsOf(key))[0]!.outcome).toBe("asked");

  const blocked = await claim(key);
  expect(blocked.status, "the issue waits for the answer").toBe(409);

  expect((await post(f.owner, `/decisions/${decision.id}/answer`, { option: 1 })).status).toBe(200);
  const reply = (await comments(key)).find((c) => c.parentId === mirror!.id);
  expect(reply?.body).toBe("**Decision:** Speedy");
  expect((await claim(key)).status, "answered: dispatchable again").toBe(201);
});

test("one open decision of each kind per issue: another agent's close proposal does not block the working agent's question", async () => {
  const key = await issue("Courier for Albania");
  const other = await tokenOf((await addMember(f.ws.workspaceId, "member", "agent")).id);
  expect((await ask(key, { ...ASK, kind: "close", as: "done", question: "Close it?" }, other)).status).toBe(201);
  const twice = await ask(key, { ...ASK, kind: "close", as: "done", question: "Close it, really?" });
  expect(twice.status, "a second close proposal waits for the first").toBe(409);
  expect(((await twice.json()) as { message: string }).message).toMatch(/already waits on “Close it\?”/);
  expect((await claim(key)).status).toBe(201);
  expect((await ask(key)).status, "the run holder's question is not blocked by the proposal").toBe(201);

  const done = await issue("Courier for Kosovo");
  expect(
    (await f.owner(f.api(`/issues/${done}`), { method: "PATCH", body: JSON.stringify({ state: "Done" }) })).status,
  ).toBe(200);
  expect((await ask(done, { ...ASK, kind: "close", as: "done" })).status, "nothing is asked on a closed issue").toBe(
    400,
  );
});

test("an issue's decisions by its key, answered ones too: where the agent reads its answer", async () => {
  const { key, decision } = await asked("Courier for Montenegro");
  await post(f.owner, `/decisions/${decision.id}/answer`, { option: 2 });
  const { decisions } = await json<{ decisions: View[] }>(f.agent(f.api(`/issues/${key}/decisions`)));
  expect(decisions.map((d) => [d.id, d.status, d.answer])).toStrictEqual([[decision.id, "answered", "DHL Express"]]);
});

test("who asks: a question only from the run's holder; a close proposal or hand-off needs no run; read-only asks nothing", async () => {
  const key = await issue("Retention of the nightly dumps");
  expect((await ask(key)).status, "no live run: no question").toBe(403);
  expect((await ask(key, ASK, f.owner)).status, "a person without the run asks no question either").toBe(403);
  expect((await ask(key, ASK, await tokenOf(f.ws.ownerId, "read"))).status).toBe(403);
  expect((await ask(key, { ...ASK, recommend: 3 })).status).toBe(400);
  const close = await ask(key, { ...ASK, kind: "close", as: "done", question: "Close it as a duplicate?" });
  expect(close.status, await close.clone().text()).toBe(201);
  expect(((await close.json()) as { runEnded: boolean }).runEnded).toBe(false);
  expect((await claim(key)).status, "a close proposal does not block the work").toBe(201);
});

test("who answers: never an agent, never a read-only token; an answered question takes no second answer", async () => {
  const { decision } = await asked("Courier for Bulgaria");
  const ro = await tokenOf(f.ws.ownerId, "read");
  expect(
    (await post(f.agent, `/decisions/${decision.id}/answer`, { option: 1 })).status,
    "the agent that asked does not answer",
  ).toBe(403);
  expect((await post(ro, `/decisions/${decision.id}/answer`, { option: 1 })).status).toBe(403);
  expect((await post(f.owner, `/decisions/${decision.id}/answer`, { text: "Neither: ship from Sofia" })).status).toBe(
    200,
  );
  expect((await post(f.agent, `/decisions/${decision.id}/undo`)).status).toBe(403);
  expect((await post(ro, `/decisions/${decision.id}/undo`)).status).toBe(403);
  expect((await post(f.owner, `/decisions/${decision.id}/answer`, { option: 2 })).status, "answered once").toBe(409);
});

test("a decision's comments stay as written: the asking agent neither edits nor deletes the question or the answer", async () => {
  const { key, decision } = await asked("Courier for Romania");
  await post(f.owner, `/decisions/${decision.id}/answer`, { option: 2 });
  for (const c of await comments(key)) {
    const as = c.author === "bot@sample.test" || c.parentId === null ? f.agent : f.owner;
    expect(
      (
        await as(f.api(`/issues/${key}/comments/${c.id}`), {
          method: "PATCH",
          body: JSON.stringify({ body: "Speedy, of course" }),
        })
      ).status,
      c.body,
    ).toBe(403);
    expect((await as(f.api(`/issues/${key}/comments/${c.id}`), { method: "DELETE" })).status, c.body).toBe(403);
  }
  expect((await comments(key)).some((c) => c.body === "**Decision:** DHL Express")).toBeTruthy();
});

test("a question on a closed issue waits on nobody: not listed, and it blocks no claim", async () => {
  const { key, decision } = await asked("Courier for Serbia");
  expect(
    (await f.owner(f.api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify({ state: "Done" }) })).status,
  ).toBe(200);
  expect((await open()).find((d) => d.id === decision.id)).toBe(undefined);
  expect((await claim(key)).status).toBe(201);
});

test("undo within the window opens the question again, takes the reply back, and puts back the rule the answer replaced", async () => {
  const first = await asked("Backups on the new storage box", { topic: "backup retention" });
  await post(f.owner, `/decisions/${first.decision.id}/answer`, { option: 1, rule: true });
  const before = (await rulesOf()).find((r) => r.topic === "backup retention")!;
  expect(before.answer).toBe("Speedy");

  const second = await asked("Backups on the old box", {
    topic: "backup retention",
    options: [{ label: "DHL Express" }, { label: "Post" }],
  });
  expect(second.decision.status, "the rule's answer is not among the options: it answers nothing").toBe("open");
  await post(f.owner, `/decisions/${second.decision.id}/answer`, { option: 2, rule: true });
  expect((await rulesOf()).find((r) => r.topic === "backup retention")!.answer).toBe("Post");
  const undone = await post(f.owner, `/decisions/${second.decision.id}/undo`);
  expect(undone.status, await undone.clone().text()).toBe(200);
  expect(((await undone.json()) as { decision: View }).decision.status).toBe("open");
  expect(
    (await comments(second.key)).find((c) => c.parentId),
    "the reply is deleted (a tombstone the API leaves out)",
  ).toBe(undefined);
  const after = (await rulesOf()).find((r) => r.topic === "backup retention")!;
  expect([after.id, after.answer], "the replaced rule is back as it was").toStrictEqual([before.id, "Speedy"]);
});

test("a rule answers only its kind and topic, and only with one of the options asked; nobody is its answerer and the run goes on", async () => {
  const first = await asked("Courier for Cyprus", { topic: "courier" });
  await post(f.owner, `/decisions/${first.decision.id}/answer`, { option: 1, rule: true });

  const same = await asked("Courier for Malta", { question: "Who ships to Malta?", topic: "courier" });
  expect([
    same.decision.status,
    same.decision.answer,
    same.decision.byRule,
    same.decision.answeredBy,
    same.runEnded,
  ]).toStrictEqual(["answered", "Speedy", true, null, false]);
  expect((await runsOf(same.key))[0]!.outcome, "answered at once: the run is still live").toBe(null);
  const reply = (await comments(same.key)).find((c) => c.parentId);
  expect(reply!.body).toMatch(/^\*\*Decision:\*\* Speedy\n\nAnswered by the rule for “courier”/);

  const offered = await asked("Courier for Crete", {
    topic: "courier",
    options: [{ label: "Hand it to a friend" }, { label: "Post" }],
  });
  expect(offered.decision.status, "an agent cannot make the rule pick what it offers").toBe("open");
  const otherKind = await ask(await issue("Close the Corfu courier issue"), {
    ...ASK,
    kind: "close",
    as: "done",
    topic: "courier",
  });
  expect(((await otherKind.json()) as { decision: View }).decision.status, "a close proposal is no question").toBe(
    "open",
  );
  expect(
    (await ask(await issue("Courier for Rhodes"), { ...ASK, topic: "Courier" })).status,
    "no run, no question",
  ).toBe(403);

  const rule = (await rulesOf()).find((r) => r.topic === "courier")!;
  expect(
    rule.answered.map((a) => a.key),
    "the rule's own answers are listed for the owner to review",
  ).toStrictEqual([same.key]);
});

test("rules: people remove them, an agent and a read-only token do not; another member neither removes nor replaces the owner's", async () => {
  const one = await asked("Label printer for the shop", { topic: "printer" });
  const two = await asked("Label printer for the office", {
    topic: "printer",
    options: [{ label: "Zebra" }, { label: "Brother" }],
  });
  expect((await post(f.owner, `/decisions/${one.decision.id}/answer`, { option: 1, rule: true })).status).toBe(200);
  const m = await addMember(f.ws.workspaceId, "member");
  const member = await tokenOf(m.id);
  expect(
    (await post(member, `/decisions/${two.decision.id}/answer`, { option: 2, rule: true })).status,
    "the owner's rule is not the member's to replace",
  ).toBe(403);
  expect(
    (await open()).some((d) => d.id === two.decision.id),
    "nothing of the refused answer was written",
  ).toBeTruthy();
  const rule = (await rulesOf()).find((r) => r.topic === "printer")!;
  expect((await f.agent(f.api(`/decision-rules/${rule.id}`), { method: "DELETE" })).status).toBe(403);
  expect(
    (await (await tokenOf(f.ws.ownerId, "read"))(f.api(`/decision-rules/${rule.id}`), { method: "DELETE" })).status,
  ).toBe(403);
  expect((await member(f.api(`/decision-rules/${rule.id}`), { method: "DELETE" })).status).toBe(403);
  expect((await f.owner(f.api(`/decision-rules/${rule.id}`), { method: "DELETE" })).status).toBe(200);
  expect((await f.owner(f.api(`/decision-rules/${rule.id}`), { method: "DELETE" })).status).toBe(404);
});

test("a hand-over writes the proposed Done when into a description that has none, keeps one it has, and is not taken back", async () => {
  const HAND = {
    kind: "handoff",
    question: "Hand it to Claude?",
    options: ["Hand it over", "Keep it for me"],
    recommend: 1,
    criteria: ["Export CSV in the menu", "A test covers an empty cycle"],
  };
  const bare = await issue("Cycle report as CSV");
  const d = ((await json<{ decision: View }>(ask(bare, HAND))) as { decision: View }).decision;
  expect((await post(f.owner, `/decisions/${d.id}/answer`, { option: 1 })).status).toBe(200);
  const doc = await json<{ description: string }>(f.owner(f.api(`/issues/${bare}`)));
  expect(doc.description).toMatch(/## Done when\n\n- Export CSV in the menu\n- A test covers an empty cycle/);
  expect((await post(f.owner, `/decisions/${d.id}/undo`)).status).toBe(409);

  const { key: own } = await json<{ key: string }>(
    post(f.agent, "/issues", {
      project: "CORE",
      title: "Cycle report as PDF",
      description: "## Done when\n\n- The PDF opens",
    }),
  );
  const kept = ((await json<{ decision: View }>(ask(own, HAND))) as { decision: View }).decision;
  await post(f.owner, `/decisions/${kept.id}/answer`, { option: 1 });
  expect((await json<{ description: string }>(f.owner(f.api(`/issues/${own}`)))).description).toMatch(
    /- The PDF opens/,
  );
  expect((await json<{ description: string }>(f.owner(f.api(`/issues/${own}`)))).description).not.toMatch(/Export CSV/);
  expect((await comments(own)).find((c) => c.parentId)!.body).toMatch(/has its own Done when, so it is kept/);
});

test("a close proposal's close moves the issue to its done or canceled state, says so, and comes back on undo; keeping it moves nothing", async () => {
  const state = async (key: string) =>
    (await json<{ state: string; stateGroup?: string }>(f.owner(f.api(`/issues/${key}`)))).state;
  const CLOSE = { kind: "close", question: "Close it?", options: ["Close", "Keep it open"], recommend: 1 };
  const done = await issue("Shipped thing one");
  const before = await state(done);
  const d1 = ((await json<{ decision: View }>(ask(done, { ...CLOSE, as: "done" }))) as { decision: View }).decision;
  expect((await post(f.owner, `/decisions/${d1.id}/answer`, { option: 1 })).status).toBe(200);
  expect(await state(done)).toBe("Done");
  expect((await comments(done)).find((c) => c.parentId)!.body).toMatch(/Closed as done: moved to Done\./);
  expect((await post(f.owner, `/decisions/${d1.id}/undo`)).status).toBe(200);
  expect(await state(done), "undo puts the state back").toBe(before);

  const canceled = await issue("Obsolete thing");
  const d2 = ((await json<{ decision: View }>(ask(canceled, { ...CLOSE, as: "canceled" }))) as { decision: View })
    .decision;
  await post(f.owner, `/decisions/${d2.id}/answer`, { option: 1 });
  expect(await state(canceled)).toBe("Cancelled");

  const kept = await issue("Not shipped after all");
  const d3 = ((await json<{ decision: View }>(ask(kept, { ...CLOSE, as: "done" }))) as { decision: View }).decision;
  await post(f.owner, `/decisions/${d3.id}/answer`, { option: 2 });
  expect(await state(kept), "keeping it open changes nothing").toBe(before);
  expect(
    (await ask(await issue("No target"), { ...CLOSE })).status,
    "a close proposal says where it takes the issue",
  ).toBe(400);

  const { secret } = await createToken({
    workspaceId: f.ws.workspaceId,
    userId: f.ws.ownerId,
    name: "comments only",
    scope: "custom",
    grants: ["comments.write"],
    createdById: f.ws.ownerId,
  });
  const commentsOnly = fetchAs({ authorization: `Bearer ${secret}`, "content-type": "application/json" });
  const guarded = await issue("Shipped thing two");
  const d4 = ((await json<{ decision: View }>(ask(guarded, { ...CLOSE, as: "done" }))) as { decision: View }).decision;
  expect((await post(commentsOnly, `/decisions/${d4.id}/answer`, { option: 1 })).status).toBe(403);
  expect(await state(guarded), "refused before anything is written").toBe(before);
  expect((await comments(guarded)).filter((c) => c.parentId).length).toBe(0);
});

test("handing over delegates the issue to the agent that asked", async () => {
  const key = await issue("Cycle report as ODS");
  const d = (
    (await json<{ decision: View }>(
      ask(key, {
        kind: "handoff",
        question: "Hand it over?",
        options: ["Hand it over", "Keep it"],
        recommend: 1,
        criteria: ["It exports"],
      }),
    )) as { decision: View }
  ).decision;
  await post(f.owner, `/decisions/${d.id}/answer`, { option: 1 });
  const shown = await json<{ delegate: string | null; description: string }>(f.owner(f.api(`/issues/${key}`)));
  expect(shown.delegate ?? "").toMatch(/^bot@/);
  expect(shown.description).toMatch(/## Done when/);
  expect((await comments(key)).find((c) => c.parentId)!.body).toMatch(/Delegated to /);
});

test("no rule for hand-offs: none is saved from one, and none answers one", async () => {
  const HAND = {
    kind: "handoff",
    question: "Hand it over?",
    options: ["Hand it over", "Keep it for me"],
    recommend: 1,
    criteria: ["It works"],
    topic: "small fixes",
  };
  const first = ((await json<{ decision: View }>(ask(await issue("Small fix one"), HAND))) as { decision: View })
    .decision;
  expect((await post(f.owner, `/decisions/${first.id}/answer`, { option: 2, rule: true })).status).toBe(400);
  await db.insert(schema.decisionRule).values({
    workspaceId: f.ws.workspaceId,
    projectId: (
      await db
        .select({ p: schema.issue.projectId })
        .from(schema.issue)
        .where(
          eq(
            schema.issue.id,
            (
              await db
                .select({ i: schema.decision.issueId })
                .from(schema.decision)
                .where(eq(schema.decision.id, first.id))
            )[0]!.i,
          ),
        )
    )[0]!.p,
    kind: "handoff",
    topic: "small fixes",
    answer: "Hand it over",
    userId: f.ws.ownerId,
  });
  const second = ((await json<{ decision: View }>(ask(await issue("Small fix two"), HAND))) as { decision: View })
    .decision;
  expect(second.status, "a hand-off's criteria are read by a person, every time").toBe("open");
});

test("a hand-over writes the description: a token without the issues grant is refused before anything is written; its other answers go", async () => {
  const { secret } = await createToken({
    workspaceId: f.ws.workspaceId,
    userId: f.ws.ownerId,
    name: "comments only",
    scope: "custom",
    grants: ["comments.write"],
    createdById: f.ws.ownerId,
  });
  const commentsOnly = fetchAs({ authorization: `Bearer ${secret}`, "content-type": "application/json" });
  const HAND = {
    kind: "handoff",
    question: "Hand it to Claude?",
    options: ["Hand it over", "Keep it for me"],
    recommend: 1,
    criteria: ["Export works"],
  };
  const key = await issue("Cycle report as XLSX");
  const d = ((await json<{ decision: View }>(ask(key, HAND))) as { decision: View }).decision;
  const refused = await post(commentsOnly, `/decisions/${d.id}/answer`, { option: 1 });
  expect(refused.status, await refused.clone().text()).toBe(403);
  expect(
    (await open()).some((x) => x.id === d.id),
    "still open",
  ).toBeTruthy();
  expect((await comments(key)).filter((c) => c.parentId).length, "no reply written").toBe(0);
  expect((await json<{ description: string }>(f.owner(f.api(`/issues/${key}`)))).description).not.toMatch(/Done when/);
  expect(
    (await post(commentsOnly, `/decisions/${d.id}/answer`, { option: 2 })).status,
    "keeping it is a comment's answer",
  ).toBe(200);
});

test("purging an issue takes its decisions along, and the log keeps neither the question nor the answer", async () => {
  const secret = "Which courier ships to Reykjavik in winter?";
  const { key, decision } = await asked("Courier for Iceland", {
    question: secret,
    topic: "iceland-courier",
    evidence: ["the Reykjavik tariff"],
  });
  await post(f.owner, `/decisions/${decision.id}/answer`, { text: "Only by sea, never by air" });
  expect((await f.owner(f.api(`/issues/${key}`), { method: "DELETE" })).status).toBe(200);
  const [row] = await db
    .select({ id: schema.decision.issueId })
    .from(schema.decision)
    .where(eq(schema.decision.id, decision.id));
  await applyTx(f.ws.workspaceId, f.ws.ownerId, randomUUID(), [{ op: "delete", m: "Issue", id: row!.id }], true);
  expect((await db.select().from(schema.decision).where(eq(schema.decision.id, decision.id))).length).toBe(0);
  const left = await db
    .select({ id: schema.syncAction.id })
    .from(schema.syncAction)
    .where(
      and(
        eq(schema.syncAction.workspaceId, f.ws.workspaceId),
        or(
          dsql`${schema.syncAction.data}::text like ${"%Reykjavik%"}`,
          dsql`${schema.syncAction.data}::text like ${"%never by air%"}`,
          dsql`${schema.syncAction.prev}::text like ${"%Reykjavik%"}`,
        ),
      ),
    );
  expect(left, "no words of the question, its evidence or its answer stay in the log").toStrictEqual([]);
});
