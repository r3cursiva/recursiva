// Agent runs over REST (RSVA-636): claims, leases, the stop rules and their reset, against a database of the test run.
import { expect, test } from "bun:test";
import { and, eq, isNull, sql as dsql } from "drizzle-orm";
import type { Fetch } from "@rsva/protocol";
import { db, schema } from "./db.ts";
import { doneComment } from "./runs.ts";
import { addMember, apiFixture, asToken, fetchAs } from "./test/helpers.ts";

/** A second agent of the workspace, with its own token. */
let other: Fetch;
let otherEmail: string;
let agentEmail: string;
const f = apiFixture(async (ws) => {
  const b = await addMember(ws.workspaceId, "member", "agent");
  otherEmail = b.email;
  other = fetchAs({ ...(await asToken(ws.workspaceId, b.id)), "content-type": "application/json" });
  [{ email: agentEmail }] = (await db
    .select({ email: schema.user.email })
    .from(schema.user)
    .where(eq(schema.user.id, ws.agentId))) as [{ email: string }];
});

type Run = {
  id: string;
  issue: string;
  stage: string;
  attempt: number;
  agent: string;
  outcome: string | null;
  live: boolean;
  leaseUntil: string;
  note: string | null;
  error: string | null;
  evidence: { criterion: string; evidence: string }[] | null;
};
type Answer = {
  status: number;
  body: Record<string, unknown> & {
    run?: Run;
    stop?: { reason: string; movedTo: string | null; moved: boolean; written: boolean; refused?: string };
    comment?: { written: boolean };
    review?: { movedTo: string; moved: boolean; refused?: string };
    message?: string;
    error?: string;
  };
};

const call = async (as: Fetch, method: string, path: string, body?: unknown): Promise<Answer> => {
  const r = await as(f.api(path), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as Answer["body"] };
};
const runs = (key: string, tail = "") => `/issues/${key}/runs${tail}`;
const claim = (as: Fetch, key: string, body: Record<string, unknown> = {}) => call(as, "POST", runs(key), body);
const fail = (as: Fetch, key: string, error: string, note?: string, env?: unknown) =>
  call(as, "POST", runs(key, "/fail"), { error, ...(note ? { note } : {}), ...(env === undefined ? {} : { env }) });

async function newIssue(title: string, more: Record<string, unknown> = {}): Promise<string> {
  const r = await call(f.agent, "POST", "/issues", { project: "CORE", title, force: true, ...more });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.key as string;
}

/** Ages the issue's live run past its lease, as if its agent had gone quiet. */
async function expire(key: string): Promise<void> {
  const [{ id }] = (await call(f.agent, "GET", runs(key))).body.runs as [Run];
  await db
    .update(schema.run)
    .set({ leaseUntil: dsql`now() - interval '1 second'` })
    .where(eq(schema.run.id, id));
}

/** Two failed attempts with different errors: the next failure or expiry stops the loop. */
async function failTwice(key: string): Promise<void> {
  for (const error of ["one", "two"]) {
    await claim(f.agent, key);
    await fail(f.agent, key, error);
  }
}

const stateOf = async (key: string) => (await call(f.owner, "GET", `/issues/${key}`)).body.state as string;
const commentsStarting = async (key: string, start: string) =>
  ((await call(f.owner, "GET", `/issues/${key}/comments`)).body.comments as { body: string; author: string }[]).filter(
    (c) => c.body.startsWith(start),
  );
const stopComments = (key: string) => commentsStarting(key, "Stopped the");
const complete = (as: Fetch, key: string, body: Record<string, unknown> = {}) =>
  call(as, "POST", runs(key, "/complete"), body);

test("a claim is a live run; a second claim on the issue is refused, naming who holds it and until when", async () => {
  const key = await newIssue("Claimed by one agent");
  const first = await claim(f.agent, key, { stage: "work", lease: 600 });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect([first.body.run!.stage, first.body.run!.attempt, first.body.run!.agent, first.body.run!.live]).toStrictEqual([
    "work",
    1,
    agentEmail,
    true,
  ]);
  for (const as of [other, f.agent]) {
    const second = await claim(as, key, { stage: "verify" });
    expect(second.status).toBe(409);
    expect(second.body.message!).toMatch(
      new RegExp(`claimed by ${agentEmail} until ${first.body.run!.leaseUntil.slice(0, 16)}`),
    );
  }
  expect((await claim(f.agent, key, { stage: "nope" })).status).toBe(400);
});

test("two claims racing leave exactly one live run", async () => {
  const key = await newIssue("Raced for");
  const both = await Promise.all([claim(f.agent, key), claim(other, key)]);
  expect(both.map((r) => r.status).sort(), JSON.stringify(both.map((r) => r.body))).toStrictEqual([201, 409]);
  const live = await db
    .select({ id: schema.run.id })
    .from(schema.run)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.run.issueId))
    .where(
      and(
        isNull(schema.run.outcome),
        eq(schema.issue.workspaceId, f.ws.workspaceId),
        eq(schema.issue.title, "Raced for"),
      ),
    );
  expect(live.length).toBe(1);
});

test("renew and complete only by the holder; done does not reset the attempt count", async () => {
  const key = await newIssue("Held and finished");
  const mine = (await claim(f.agent, key, { lease: 60 })).body.run!;
  expect((await call(other, "POST", runs(key, "/renew"), { lease: 3600 })).status).toBe(403);
  expect((await call(other, "POST", runs(key, "/complete"), {})).status).toBe(403);
  expect((await fail(other, key, "not mine")).status).toBe(403);
  const renewed = await call(f.agent, "POST", runs(key, "/renew"), { lease: 3600 });
  expect(renewed.status).toBe(200);
  expect(Date.parse(renewed.body.run!.leaseUntil) > Date.parse(mine.leaseUntil) + 3000_000).toBeTruthy();
  await fail(f.agent, key, "first try broke");
  await claim(f.agent, key);
  const done = await call(f.agent, "POST", runs(key, "/complete"), { note: "shipped in #12" });
  expect([done.status, done.body.run!.outcome, done.body.run!.note, done.body.run!.attempt]).toStrictEqual([
    200,
    "done",
    "shipped in #12",
    2,
  ]);
  expect((await call(f.agent, "POST", runs(key, "/complete"), {})).status, "no live run left").toBe(409);
  expect((await claim(other, key)).body.run!.attempt, "the agent's own done does not reset the cap").toBe(3);
  const list = (await call(f.owner, "GET", runs(key))).body.runs as Run[];
  expect(
    list.map((r) => [r.outcome, r.agent]),
    "newest first",
  ).toStrictEqual([
    [null, otherEmail],
    ["done", agentEmail],
    ["failed", agentEmail],
  ]);
});

test("a lapsed lease stays the holder's until another claim finds it: then it is expired and counts as an attempt", async () => {
  const key = await newIssue("Gone quiet");
  await claim(f.agent, key);
  await expire(key);
  const renewed = await call(f.agent, "POST", runs(key, "/renew"), { lease: 600 });
  expect(renewed.status, "a late renew by the holder just works").toBe(200);
  expect(Date.parse(renewed.body.run!.leaseUntil) > Date.now() + 500_000, "extended from now").toBeTruthy();
  await expire(key);
  const next = await claim(other, key);
  expect([next.status, next.body.run!.attempt], JSON.stringify(next.body)).toStrictEqual([201, 2]);
  expect(((await call(f.owner, "GET", runs(key))).body.runs as Run[]).map((r) => r.outcome)).toStrictEqual([
    null,
    "expired",
  ]);
  const late = await complete(f.agent, key);
  expect(late.status, "the old holder's run is closed: the open one is another's").toBe(403);

  // Finished work on a lapsed lease nobody took is recorded as done, not as a failure.
  const quiet = await newIssue("Finished while the Mac slept");
  await claim(f.agent, quiet);
  await expire(quiet);
  const done = await complete(f.agent, quiet, { note: "PR #9" });
  expect([done.status, done.body.run?.outcome], JSON.stringify(done.body)).toStrictEqual([200, "done"]);
  await claim(other, key).then((r) => expect(r.status).toBe(409));
  await call(other, "POST", runs(key, "/fail"), { error: "x" });
  expect((await call(f.agent, "POST", runs(key, "/renew"), {})).status, "no open run: claim it again").toBe(409);
});

test("the third failure stops the loop: to review, one comment of what was tried, claims refused until a person resets it", async () => {
  const key = await newIssue("Fails three ways");
  for (const [i, error] of ["tests failed", "lint failed", "build failed\nstack line"].entries()) {
    expect((await claim(f.agent, key)).body.run!.attempt).toBe(i + 1);
    const r = await fail(f.agent, key, error, `try ${i + 1}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    if (i < 2) expect(r.body.stop, "different errors twice do not stop").toBe(undefined);
    else {
      expect(r.body.stop).toStrictEqual({
        reason: "3 failed attempts",
        movedTo: "In Review",
        moved: true,
        written: true,
      });
      expect(r.body.run!.outcome).toBe("stopped");
    }
  }
  expect(await stateOf(key)).toBe("In Review");
  const [comment, ...more] = await stopComments(key);
  expect(more.length).toBe(0);
  expect(comment!.author).toBe(agentEmail);
  expect(comment!.body).toMatch(
    /1\. failed — try 1 — error: tests failed\n2\. failed — try 2 — error: lint failed\n3\. failed — try 3 — error: build failed\n/,
  );

  const refused = await claim(other, key);
  expect([refused.status, refused.body.error]).toStrictEqual([409, "stopped"]);
  expect((await claim(f.agent, key, { stage: "verify" })).status, "another stage is not stopped").toBe(201);
  await call(f.agent, "POST", runs(key, "/complete"), {});
  // An agent moving it on is not a reset; a person is.
  expect((await call(f.agent, "PATCH", `/issues/${key}`, { state: "In Progress" })).status).toBe(200);
  expect((await claim(f.agent, key)).status).toBe(409);
  expect((await call(f.owner, "PATCH", `/issues/${key}`, { state: "Backlog" })).status).toBe(200);
  const again = await claim(f.agent, key);
  expect([again.status, again.body.run?.attempt], JSON.stringify(again.body)).toStrictEqual([201, 1]);
  expect((await stopComments(key)).length, "the stop commented once").toBe(1);
});

test("the same error twice in a row stops the loop", async () => {
  const key = await newIssue("Fails the same way");
  await claim(f.agent, key);
  expect((await fail(f.agent, key, "TypeError at /src/a.ts:12: cannot read 3f2a9b1c")).body.stop).toBe(undefined);
  await claim(other, key);
  const r = await fail(other, key, "TypeError at /src/b.ts:40: cannot read 99aa77bb");
  expect(r.body.stop?.reason).toBe("the same error twice in a row");
  expect(await stateOf(key)).toBe("In Review");
});

test("an expiry that makes the third failure stops the loop at the claim that finds it", async () => {
  const key = await newIssue("Fails, then goes quiet");
  await failTwice(key);
  await claim(f.agent, key);
  await expire(key);
  const r = await claim(other, key);
  expect([r.status, r.body.error, r.body.stop?.reason], JSON.stringify(r.body)).toStrictEqual([
    409,
    "stopped",
    "3 failed attempts",
  ]);
  expect(r.body.run!.outcome).toBe("stopped");
  expect(await stateOf(key)).toBe("In Review");
  expect((await stopComments(key)).length).toBe(1);
});

test("is:ready: open, not blocked, no live run", async () => {
  const free = await newIssue("Ready for an agent");
  const held = await newIssue("Held by an agent");
  const blocker = await newIssue("Blocks the next");
  const waiting = await newIssue("Waits on the blocker");
  await call(f.agent, "POST", `/issues/${waiting}/relations`, { type: "blockedBy", issue: blocker });
  await claim(f.agent, held);
  const ready = async () =>
    (
      (await call(f.agent, "GET", `/issues?project=CORE&limit=500&q=${encodeURIComponent("is:ready")}`)).body
        .issues as { key: string }[]
    ).map((i) => i.key);
  const got = await ready();
  expect(got.includes(free) && got.includes(blocker)).toBeTruthy();
  expect(!got.includes(held) && !got.includes(waiting)).toBeTruthy();
  await expire(held);
  expect((await ready()).includes(held), "a lease that passed holds nothing").toBeTruthy();
});

test("a read-only token cannot claim", async () => {
  const key = await newIssue("Not for readers");
  const reader = fetchAs({
    ...(await asToken(f.ws.workspaceId, f.ws.agentId, "read")),
    "content-type": "application/json",
  });
  expect((await claim(reader, key)).status).toBe(403);
  expect((await call(reader, "GET", runs(key))).status).toBe(200);
});

const DONE_WHEN =
  "Context.\n\n## Done when\n\n- [ ] `pnpm check` passes\n- a test fails without it\n  - in the server's suite\n";

test("Done when: complete on work needs evidence for each criterion, in order; refused naming the first missing, the run stays live", async () => {
  const key = await newIssue("Proves its work", { description: DONE_WHEN });
  const listed = (await call(f.agent, "GET", runs(key))).body;
  expect(listed.criteria, "the criteria an agent reads before it starts").toStrictEqual([
    "`pnpm check` passes",
    "a test fails without it",
  ]);
  await claim(f.agent, key);
  for (const [evidence, why] of [
    [undefined, /no evidence for criterion 1 of 2: `pnpm check` passes/],
    [["check green"], /no evidence for criterion 2 of 2: a test fails without it/],
    [["check green", "   "], /no evidence for criterion 2 of 2/],
    [["a", "b", "c"], /3 given for 2 criteria/],
    ["check green", /a list of text/],
  ] as const) {
    const r = await complete(f.agent, key, evidence === undefined ? {} : { evidence });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.message!).toMatch(why);
  }
  expect(
    ((await call(f.agent, "GET", runs(key))).body.runs as Run[])[0]!.live,
    "a refused completion leaves the run live",
  ).toBe(true);

  const done = await complete(f.agent, key, {
    evidence: ["CI run 12 *green*", "[@Ann](mention:me) see apps/server/src/x.test.ts"],
    note: "PR #3",
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body.run!.outcome).toBe("done");
  expect(done.body.comment).toStrictEqual({ written: true });
  const proof = [
    { criterion: "`pnpm check` passes", evidence: "CI run 12 *green*" },
    { criterion: "a test fails without it", evidence: "[@Ann](mention:me) see apps/server/src/x.test.ts" },
  ];
  expect(done.body.run!.evidence).toStrictEqual(proof);

  // The run keeps the criteria as they read at completion, whatever the description says later.
  expect(
    (await call(f.owner, "PATCH", `/issues/${key}`, { description: "## Done when\n\n- something else" })).status,
  ).toBe(200);
  const after = (await call(f.agent, "GET", runs(key))).body;
  expect((after.runs as Run[])[0]!.evidence).toStrictEqual(proof);
  expect(after.criteria).toStrictEqual(["something else"]);

  const [comment, ...more] = await commentsStarting(key, "Completed the");
  expect(more.length).toBe(0);
  expect(comment!.author).toBe(agentEmail);
  expect(
    comment!.body,
    "each criterion with its evidence and its inline code: no mention or emphasis it could carry",
  ).toBe(
    "Completed the work stage. Done when, with evidence:\n\n1. `pnpm check` passes — CI run 12 \\*green\\*\n2. a test fails without it — \\[@Ann\\](mention:me) see apps/server/src/x.test.ts\n\nPR #3",
  );
});

test("Done when: an issue without criteria completes as before; a triage run needs no evidence; neither comments", async () => {
  const plain = await newIssue("Nothing to prove", { description: "Just do it.\n\n- a list, but no Done when" });
  expect((await call(f.agent, "GET", runs(plain))).body.criteria).toStrictEqual([]);
  await claim(f.agent, plain);
  const r = await complete(f.agent, plain, { note: "ok" });
  expect([r.status, r.body.run!.evidence, r.body.comment]).toStrictEqual([200, null, undefined]);

  const triaged = await newIssue("Triaged first", { description: DONE_WHEN });
  await claim(f.agent, triaged, { stage: "triage" });
  const t = await complete(f.agent, triaged);
  expect([t.status, t.body.run!.evidence], JSON.stringify(t.body)).toStrictEqual([200, null]);
  await claim(f.agent, triaged, { stage: "verify" });
  expect((await complete(f.agent, triaged)).status, "verify proves, as work does").toBe(400);
  expect(
    (await commentsStarting(triaged, "Completed the")).length + (await commentsStarting(plain, "Completed the")).length,
  ).toBe(0);
});

test("fail, fail, done, fail stops the loop: the agent cannot reset the cap by saying done", async () => {
  const key = await newIssue("Done does not reset");
  await failTwice(key);
  await claim(f.agent, key);
  await complete(f.agent, key);
  await claim(f.agent, key);
  const r = await fail(f.agent, key, "three");
  expect(r.body.stop?.reason, JSON.stringify(r.body)).toBe("3 failed attempts");
});

test("the same error with a done between still stops the loop", async () => {
  const key = await newIssue("Same error around a done");
  await claim(f.agent, key);
  await fail(f.agent, key, "tests failed in a.ts");
  await claim(f.agent, key);
  await complete(f.agent, key);
  await claim(f.agent, key);
  expect((await fail(f.agent, key, "tests failed in a.ts")).body.stop?.reason).toBe("the same error twice in a row");
});

test("attempts older than a day do not count", async () => {
  const key = await newIssue("Came back later");
  await failTwice(key);
  const old = await db
    .select({ id: schema.run.id })
    .from(schema.run)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.run.issueId))
    .where(and(eq(schema.issue.workspaceId, f.ws.workspaceId), eq(schema.issue.title, "Came back later")));
  for (const { id } of old)
    await db
      .update(schema.run)
      .set({ createdAt: dsql`now() - interval '25 hours'` })
      .where(eq(schema.run.id, id));
  const next = await claim(f.agent, key);
  expect(next.body.run!.attempt).toBe(1);
  expect((await fail(f.agent, key, "three")).body.stop).toBe(undefined);
});

test("a stop made by a person whose claim found the lapsed lease is not read as the reset", async () => {
  const key = await newIssue("Stopped by a person's claim");
  await failTwice(key);
  await claim(f.agent, key);
  await expire(key);
  const r = await claim(f.owner, key);
  expect([r.status, r.body.error, r.body.stop?.moved], JSON.stringify(r.body)).toStrictEqual([409, "stopped", true]);
  expect(await stateOf(key), "the person's own move to review, in the stop's transaction").toBe("In Review");
  for (const as of [f.owner, f.agent, other]) expect((await claim(as, key)).status, "still stopped").toBe(409);
  expect((await call(f.owner, "PATCH", `/issues/${key}`, { state: "Backlog" })).status).toBe(200);
  expect((await claim(f.agent, key)).status, "a person's own change after it resets").toBe(201);
});

/** Runs `then` with CORE's review state for people only: the pipeline refuses an agent's move there. */
async function reviewForPeople(then: () => Promise<void>): Promise<void> {
  const review = await db
    .select({ id: schema.workflowState.id })
    .from(schema.workflowState)
    .innerJoin(schema.project, eq(schema.project.id, schema.workflowState.projectId))
    .where(
      and(
        eq(schema.project.workspaceId, f.ws.workspaceId),
        eq(schema.project.key, "CORE"),
        eq(schema.workflowState.name, "In Review"),
      ),
    );
  await db.update(schema.workflowState).set({ onlyPeople: true }).where(eq(schema.workflowState.id, review[0]!.id));
  try {
    await then();
  } finally {
    await db.update(schema.workflowState).set({ onlyPeople: false }).where(eq(schema.workflowState.id, review[0]!.id));
  }
}

test("a refused move to review still leaves the comment of what was tried, saying the issue stays", async () => {
  const key = await newIssue("Review is for people");
  await reviewForPeople(async () => {
    await claim(f.agent, key);
    await fail(f.agent, key, "same");
    await claim(f.agent, key);
    const r = await fail(f.agent, key, "same");
    expect([r.body.stop?.moved, r.body.stop?.written], JSON.stringify(r.body)).toStrictEqual([false, true]);
    expect(r.body.stop!.refused!).toMatch(/people set this state/);
    expect(await stateOf(key)).not.toBe("In Review");
    const [comment] = await stopComments(key);
    expect(comment!.body).toMatch(/The move to review was refused \(.*\), so the issue stays where it is/);
  });
});

test("archived issues take no claim or renew", async () => {
  const key = await newIssue("Archived on the way");
  await claim(f.agent, key);
  expect((await call(f.owner, "PATCH", `/issues/${key}`, { state: "Done", archived: true })).status).toBe(200);
  const renew = await call(f.agent, "POST", runs(key, "/renew"), {});
  expect([renew.status, renew.body.error]).toStrictEqual([400, "archived"]);
  expect((await complete(f.agent, key)).status, "its run can still end").toBe(200);
  const claimed = await claim(f.agent, key);
  expect([claimed.status, claimed.body.error]).toStrictEqual([400, "archived"]);
});

test("the error is kept and shown to 500 characters", async () => {
  const key = await newIssue("Long error");
  await claim(f.agent, key);
  const r = await fail(f.agent, key, `${"e".repeat(600)}`);
  expect(r.body.run!.error!.length).toBe(500);
});

test("volume: criteria past 50 are refused on complete and cut in the list; evidence must fit one comment; the list is 50 runs", async () => {
  const many = Array.from({ length: 51 }, (_, i) => `- criterion ${i + 1}`).join("\n");
  const key = await newIssue("Too many criteria", { description: `## Done when\n\n${many}` });
  const listed = (await call(f.agent, "GET", runs(key))).body;
  expect([(listed.criteria as string[]).length, listed.moreCriteria]).toStrictEqual([50, 1]);
  await claim(f.agent, key);
  const r = await complete(f.agent, key, { evidence: Array.from({ length: 50 }, () => "ok") });
  expect(r.status).toBe(400);
  expect(r.body.message!).toMatch(/51 criteria, more than 50/);

  const long = await newIssue("Long evidence", { description: "## Done when\n\n- a\n- b\n- c\n- d" });
  await claim(f.agent, long);
  const big = await complete(f.agent, long, {
    evidence: Array.from({ length: 4 }, () => "x".repeat(2000)),
    note: "y".repeat(2000),
  });
  expect(big.status, "4 × 2000 characters fit").toBe(200);
  const huge = await newIssue("Huge evidence", {
    description: `## Done when\n\n${Array.from({ length: 40 }, (_, i) => `- c${i}`).join("\n")}`,
  });
  await claim(f.agent, huge);
  const over = await complete(f.agent, huge, { evidence: Array.from({ length: 40 }, () => "z".repeat(2000)) });
  expect(over.status, JSON.stringify(over.body).slice(0, 200)).toBe(400);
  expect(over.body.message!).toMatch(/over 65536; shorten it/);
  expect(((await call(f.agent, "GET", runs(huge))).body.runs as Run[])[0]!.outcome, "the run stays open").toBe(null);

  const busy = await newIssue("Many runs");
  const issueId = (
    await db
      .select({ id: schema.issue.id })
      .from(schema.issue)
      .where(and(eq(schema.issue.workspaceId, f.ws.workspaceId), eq(schema.issue.title, "Many runs")))
  )[0]!.id;
  const lease = new Date().toISOString();
  await db.insert(schema.run).values(
    Array.from({ length: 52 }, (_, i) => ({
      workspaceId: f.ws.workspaceId,
      issueId,
      agentId: f.ws.agentId,
      stage: "triage" as const,
      attempt: i + 1,
      leaseUntil: lease,
      outcome: "done" as const,
    })),
  );
  const page = (await call(f.agent, "GET", runs(busy))).body;
  expect([(page.runs as Run[]).length, page.more]).toStrictEqual([50, true]);
});

test("a done work run moves the issue to review with its evidence, in one transaction; a closed issue stays closed", async () => {
  const key = await newIssue("Finished work waits for a person", { description: "## Done when\n\n- it works" });
  await claim(f.agent, key);
  const done = await complete(f.agent, key, { evidence: ["it does"] });
  expect([done.status, done.body.review, done.body.comment], JSON.stringify(done.body)).toStrictEqual([
    200,
    { movedTo: "In Review", moved: true },
    { written: true },
  ]);
  expect(await stateOf(key)).toBe("In Review");
  const [issueId] = (
    await db
      .select({ id: schema.issue.id })
      .from(schema.issue)
      .where(
        and(eq(schema.issue.workspaceId, f.ws.workspaceId), eq(schema.issue.title, "Finished work waits for a person")),
      )
  ).map((r) => r.id);
  const writes = await db
    .select({ model: schema.syncAction.model, txId: schema.syncAction.txId })
    .from(schema.syncAction)
    .where(
      and(
        eq(schema.syncAction.workspaceId, f.ws.workspaceId),
        dsql`(${schema.syncAction.modelId} = ${issueId} and ${schema.syncAction.data} ? 'stateId') or (${schema.syncAction.model} = 'Comment' and ${schema.syncAction.data}->>'issueId' = ${issueId})`,
      ),
    )
    .orderBy(schema.syncAction.id);
  expect(writes.map((w) => w.model).sort(), "created, moved, commented").toStrictEqual(["Comment", "Issue", "Issue"]);
  expect(new Set(writes.slice(-2).map((w) => w.txId)).size, "the move and the comment are one transaction").toBe(1);

  const triaged = await newIssue("Triage moves nothing");
  await claim(f.agent, triaged, { stage: "triage" });
  expect([(await complete(f.agent, triaged)).body.review, await stateOf(triaged)]).toStrictEqual([
    undefined,
    "Backlog",
  ]);

  const closed = await newIssue("Done already");
  await claim(f.agent, closed);
  expect((await call(f.owner, "PATCH", `/issues/${closed}`, { state: "Done" })).status).toBe(200);
  expect([(await complete(f.agent, closed)).body.review, await stateOf(closed)]).toStrictEqual([undefined, "Done"]);
});

test("a done work run in a project without a review state leaves the issue where it was", async () => {
  expect((await call(f.owner, "POST", "/projects", { key: "FLAT", name: "Flat" })).status).toBe(201);
  const key = await newIssue("No review here", { project: "FLAT", state: "In Progress" });
  await claim(f.agent, key);
  const done = await complete(f.agent, key, { note: "PR #4" });
  expect([done.status, done.body.review], JSON.stringify(done.body)).toStrictEqual([200, undefined]);
  expect(await stateOf(key)).toBe("In Progress");
});

test("a done work run whose move to review is refused still leaves the evidence, saying the issue stays", async () => {
  const key = await newIssue("Finished, review for people", {
    description: "## Done when\n\n- it works",
    state: "In Progress",
  });
  await reviewForPeople(async () => {
    await claim(f.agent, key);
    const done = await complete(f.agent, key, { evidence: ["it does"] });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect([done.body.review?.moved, done.body.comment], JSON.stringify(done.body)).toStrictEqual([
      false,
      { written: true },
    ]);
    expect(done.body.review!.refused!).toMatch(/people set this state/);
    expect(await stateOf(key)).toBe("In Progress");
    const [comment, ...more] = await commentsStarting(key, "Completed the");
    expect(more.length).toBe(0);
    expect(comment!.body).toMatch(
      /^1\. it works — it does\n\nThe move to review was refused \(.*people set this state.*\), so the issue stays where it is\.$/m,
    );
  });
});

test("a failure of the environment is recorded as blocked, takes no agent attempt, and three of them stop the loop", async () => {
  const key = await newIssue("Push denied");
  await failTwice(key);
  for (const i of [1, 2]) {
    await claim(f.agent, key);
    if (i === 1) expect((await fail(f.agent, key, "x", undefined, "yes")).status, "env is a boolean").toBe(400);
    const r = await fail(f.agent, key, "git push denied (403)", undefined, true);
    expect(
      [r.status, r.body.run!.outcome, r.body.stop],
      `blocked ${i}: neither the third attempt nor the same error twice`,
    ).toStrictEqual([200, "blocked", undefined]);
  }
  await claim(f.agent, key);
  const third = await fail(f.agent, key, "git push denied (403)", "no write access", true);
  expect(third.body.stop!.reason).toMatch(/^3 failures of the environment, not of the agent/);
  expect(await stateOf(key)).toBe("In Review");
  const [comment] = await stopComments(key);
  expect(comment!.body).toMatch(/^Stopped the work loop: 3 failures of the environment, not of the agent/);
  expect(comment!.body).toMatch(/\n3\. blocked — error: git push denied \(403\)\n/);
  expect(((await call(f.owner, "GET", runs(key))).body.runs as Run[]).map((r) => r.outcome)).toStrictEqual([
    "stopped",
    "blocked",
    "blocked",
    "failed",
    "failed",
  ]);
});

test("a done work run without criteria whose move to review is refused still says why on the issue", async () => {
  const key = await newIssue("Nothing to prove, review for people", { state: "In Progress" });
  await reviewForPeople(async () => {
    await claim(f.agent, key);
    const done = await complete(f.agent, key, { note: "PR #7" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect([done.body.review?.moved, done.body.comment], JSON.stringify(done.body)).toStrictEqual([
      false,
      { written: true },
    ]);
    expect(await stateOf(key)).toBe("In Progress");
    const [comment, ...more] = await commentsStarting(key, "Completed the");
    expect(more.length).toBe(0);
    expect(comment!.body).toMatch(
      /^Completed the work stage\.\n\nPR #7\n\nThe move to review was refused \(.*people set this state.*\), so the issue stays where it is\.$/,
    );
  });
});

test("a done work run leaves an issue past review where it is: an agent does not take an approval back", async () => {
  const key = await newIssue("Approved already");
  expect((await call(f.owner, "PATCH", `/issues/${key}`, { state: "Approved" })).status).toBe(200);
  await claim(f.agent, key);
  const done = await complete(f.agent, key);
  expect([done.status, done.body.review, done.body.comment], JSON.stringify(done.body)).toStrictEqual([
    200,
    undefined,
    undefined,
  ]);
  expect(await stateOf(key)).toBe("Approved");
  expect((await commentsStarting(key, "Completed the")).length, "nothing was attempted, so nothing is said").toBe(0);
});

test("evidence that fits only without a refused move's paragraph is refused before the run ends", async () => {
  const criteria = Array.from({ length: 33 }, (_, i) => `c${i}`);
  const key = await newIssue("Evidence at the edge", {
    description: `## Done when\n\n${criteria.map((c) => `- ${c}`).join("\n")}`,
  });
  const evidence = (last: number) => criteria.map((_, i) => "x".repeat(i < 32 ? 2000 : last));
  const sized = (last: number) =>
    doneComment(
      "work",
      criteria.map((criterion, i) => ({ criterion, evidence: evidence(last)[i]! })),
      null,
    )!.length;
  // The longest last evidence whose comment fits as written when the move succeeds.
  const fits = 65536 - (sized(1) - 1);
  expect(fits > 1000 && fits <= 2000, String(fits)).toBeTruthy();
  expect(sized(fits)).toBe(65536);
  await claim(f.agent, key);
  const over = await complete(f.agent, key, { evidence: evidence(fits) });
  expect(over.status, "the comment of a refused move would be over the limit").toBe(400);
  expect(over.body.message!).toMatch(/over 65536; shorten it/);
  const room = await complete(f.agent, key, { evidence: evidence(fits - 1000) });
  expect(room.status, JSON.stringify(room.body).slice(0, 200)).toBe(200);
  expect(room.body.comment).toStrictEqual({ written: true });
});
