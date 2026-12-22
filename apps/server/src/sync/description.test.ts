import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { fromMarkdown } from "@rsva/editor/markdown";
import type { IssueHistory, Op } from "@rsva/protocol";
import type { DocJSON } from "@rsva/schema/models";
import { and, eq, sql as dsql } from "drizzle-orm";
import { db, migrateDb, schema } from "../db.ts";
import { importFixture, issueWithRefs, rejects, serverWithIssue, type ServerWithIssue } from "../test/helpers.ts";
import { applyTx } from "./write.ts";

const { document, issue, syncAction } = schema;

// owner: the owner's browser, agent: the agent's API token. The same wiring as comments.test.ts; the setup is shared.
/* jscpd:ignore-start */
let { server, ws, refs, owner, agent } = {} as ServerWithIssue;
beforeAll(async () => ({ server, ws, refs, owner, agent } = await serverWithIssue()));
afterAll(() => server.close());
/* jscpd:ignore-end */

const md = (s: string) => fromMarkdown(s) as DocJSON;
const save = (id: string, doc: unknown, actor = ws.ownerId) =>
  applyTx(ws.workspaceId, actor, randomUUID(), [{ op: "update", m: "Document", id, set: { doc } } as Op]);
const history = async (issueId: string) =>
  (await (await owner(`${server.url}/sync/history/${issueId}`)).json()) as IssueHistory;
const api = (path: string, init?: RequestInit) => agent(`${server.url}/api/v1/workspaces/${ws.slug}${path}`, init);

test("a description save: validated, stored canonical, logged once per document, in the history without its text", async () => {
  const id = refs.issue.id;
  const r = await save(id, md("# Plan\n\n- [x] one\n- [ ] two"));
  const a = r.actions[0]!;
  expect(a.m).toBe("Document");
  expect(a.d!.issueId).toBe(id);
  expect(a.d!.doc).toStrictEqual(md("# Plan\n\n- [x] one\n- [ ] two"));
  const [row] = await db.select().from(document).where(eq(document.id, id));
  expect(row!.doc).toStrictEqual(md("# Plan\n\n- [x] one\n- [ ] two"));
  const [i] = await db.select({ updatedAt: issue.updatedAt }).from(issue).where(eq(issue.id, id));
  expect(Date.parse(i!.updatedAt), "the issue moves to the top of 'recently updated'").toBe(
    Date.parse(a.d!.updatedAt as string),
  );
  const [same] = await db
    .select({ ok: dsql<boolean>`${issue.updatedAt} = ${document.updatedAt}` })
    .from(issue)
    .innerJoin(document, eq(document.id, issue.id))
    .where(eq(issue.id, id));
  expect(same!.ok, "the issue's time is the document's to the microsecond, not a Date's millisecond of it").toBe(true);

  expect((await save(id, md("# Plan\n\n- [x] one\n- [ ] two"))).actions.length, "the same document is no change").toBe(
    0,
  );
  await save(id, md("# Plan\n\nrewritten"));
  const logged = await db
    .select({ data: syncAction.data })
    .from(syncAction)
    .where(and(eq(syncAction.modelId, id), eq(syncAction.model, "Document")));
  expect(logged.length).toBe(2);
  expect(
    logged.filter((l) => (l.data as { doc?: unknown }).doc).length,
    "only the latest action keeps the document",
  ).toBe(1);

  const h = await history(id);
  expect(h.doc?.doc).toStrictEqual(md("# Plan\n\nrewritten"));
  const entries = h.history.filter((e) => "description" in e.d);
  expect(entries.length).toBe(2);
  expect(!JSON.stringify(h.history).includes("rewritten"), "history entries carry no text").toBeTruthy();
});

test("rejected: not a document, unknown nodes, unsafe links, too big, too deep, another workspace's issue", async () => {
  const id = refs.issue.id;
  await rejects(save(id, { type: "paragraph" }), "invalid");
  await rejects(save(id, { type: "doc", content: [{ type: "iframe" }] }), "invalid");
  await rejects(
    save(id, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }],
        },
      ],
    }),
    "invalid",
  );
  await rejects(save(id, md("x".repeat(500_000))), "invalid");
  let deep: unknown = { type: "paragraph" };
  for (let k = 0; k < 120; k++) deep = { type: "blockquote", content: [deep] };
  await rejects(save(id, { type: "doc", content: [deep] }), "invalid");
  const foreign = await importFixture("sample", undefined, 5);
  await rejects(save((await issueWithRefs(foreign.workspaceId)).issue.id, md("hi")), "bad_ref");
  await rejects(save(randomUUID(), md("hi")), "bad_ref");
});

test("agent API: GET the issue with its description as Markdown, PATCH it with Markdown", async () => {
  const key = `${refs.project.key}-${refs.issue.number}`;
  const patch = await api(`/issues/${key}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      description:
        "## From an agent\n\nWith **bold** and <u>underline</u>.\n\n<details>\n<summary>More</summary>\n\nHidden.\n\n</details>",
    }),
  });
  expect(patch.status).toBe(200);
  const got = (await (await api(`/issues/${key}`)).json()) as { description: string; title: string; state: string };
  // A collapsible section is stored opened out (PLNR-378).
  expect(got.description).toBe("## From an agent\n\nWith **bold** and <u>underline</u>.\n\n**More**\n\nHidden.\n");
  expect(got.title).toBe(refs.issue.title);
  const tooBig = await api(`/issues/${key}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ description: "x".repeat(250_000) }),
  });
  expect(tooBig.status).toBe(400);
  const clear = await api(`/issues/${key}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ description: "" }),
  });
  expect(clear.status).toBe(200);
  expect(((await (await api(`/issues/${key}`)).json()) as { description: string }).description).toBe("");
});

test("legacy HTML rows become documents at start, once", async () => {
  const id = refs.issue.id;
  await db
    .update(document)
    .set({
      doc: null,
      html: '<h2>Old</h2><p>From <strong>Plane</strong></p><div data-type="horizontalRule"><div></div></div>',
    })
    .where(eq(document.id, id));
  await migrateDb();
  const [row] = await db.select().from(document).where(eq(document.id, id));
  expect(row!.doc).toStrictEqual(md("## Old\n\nFrom **Plane**\n\n---"));
  expect(row!.html, "the HTML stays (additive)").toMatch(/^<h2>Old/);
});
