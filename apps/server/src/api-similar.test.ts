// Similar issues on create (PLNR-295): the answer lists the open issues that look like the new one, and a strong match
// refuses it until the caller says `force: true`.
import { expect, test } from "bun:test";
import { apiFixture, importFixture, jsonTokens } from "./test/helpers.ts";

const f = apiFixture();
interface Similar {
  key: string;
  title: string;
  state: string;
  score: number;
}
interface Created {
  key?: string;
  error?: string;
  message?: string;
  similar: Similar[];
}
const create = async (title: string, more: Record<string, unknown> = {}, as = f.agent, space = f.ws.slug) => {
  const r = await as(f.api("/issues", space), {
    method: "POST",
    body: JSON.stringify({ project: "CORE", title, ...more }),
  });
  return { status: r.status, body: (await r.json()) as Created };
};
const total = async () => ((await (await f.agent(f.api("/issues?limit=1"))).json()) as { total: number }).total;
const patch = (key: string, body: object) =>
  f.owner(f.api(`/issues/${key}`), { method: "PATCH", body: JSON.stringify(body) });

test("the answer lists the open issues that look like the new one; none is an empty list", async () => {
  const first = await create("Zebra crossing paint fades in the evening");
  expect(first.status).toBe(201);
  expect(first.body.similar).toStrictEqual([]);
  const second = await create("Zebra crossing paint wears off at dusk");
  expect(second.status, JSON.stringify(second.body)).toBe(201);
  expect(second.body.similar.length).toBe(1);
  expect<unknown>(second.body.similar[0]).toStrictEqual({
    key: first.body.key,
    title: "Zebra crossing paint fades in the evening",
    state: "Backlog",
    score: 0.36,
  });
});

test("a strong match is refused with 409 and nothing is written; force: true creates it", async () => {
  const original = await create("Quartz clock drifts by a minute a week");
  expect(original.status).toBe(201);
  const before = await total();
  const again = await create("Quartz clock drifts by a minute a week!");
  expect(again.status).toBe(409);
  expect(again.body.error).toBe("similar");
  expect(again.body.message!).toMatch(
    new RegExp(`looks like ${original.body.key} "Quartz clock drifts by a minute a week" \\(1\\)`),
  );
  expect(again.body.message!).toMatch(/send force: true to create it anyway/);
  expect<unknown>(again.body.similar).toStrictEqual([
    { key: original.body.key, title: "Quartz clock drifts by a minute a week", state: "Backlog", score: 1 },
  ]);
  expect(await total(), "the refused issue was not written").toBe(before);

  const forced = await create("Quartz clock drifts by a minute a week!", { force: true });
  expect(forced.status).toBe(201);
  expect<unknown>(forced.body.similar[0]!.key).toBe(original.body.key);
  expect(await total()).toBe(before + 1);
  // `force: "true"` is not true.
  expect((await create("Quartz clock drifts by a minute a week?", { force: "true" })).status).toBe(409);
});

test("a refusal comes after the checks of the fields: a bad label is still a 400 with its names", async () => {
  await create("Lighthouse lamp flickers when it rains");
  const r = await create("Lighthouse lamp flickers when it rains", { labels: ["no-such-label"] });
  expect(r.status).toBe(400);
});

test("closed, archived and deleted issues never match", async () => {
  const title = "Harbour crane squeals while turning left";
  const a = (await create(title)).body.key!;
  expect((await patch(a, { state: "Done" })).status).toBe(200);
  const closed = await create(title);
  expect(closed.status, "a finished issue is not a match").toBe(201);
  expect(closed.body.similar).toStrictEqual([]);

  expect((await patch(a, { archived: true })).status).toBe(200);
  const archived = await create(title, { force: true });
  expect<unknown>(
    archived.body.similar.map((s) => s.key),
    "only the open one, not the archived",
  ).toStrictEqual([closed.body.key]);

  expect((await patch(closed.body.key!, { state: "Cancelled" })).status).toBe(200);
  expect((await patch(archived.body.key!, { deleted: true })).status).toBe(200);
  const left = await create(title);
  expect(left.status, JSON.stringify(left.body)).toBe(201);
  expect(left.body.similar).toStrictEqual([]);
});

test("another workspace never matches", async () => {
  const title = "Weather vane points south in every wind";
  const here = await create(title);
  expect(here.status).toBe(201);
  const other = await importFixture();
  const r = await create(title, {}, (await jsonTokens(other)).agent, other.slug);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.similar).toStrictEqual([]);
});

test("a project of the workspace other than the new issue's counts at four fifths", async () => {
  const projects = (await (await f.agent(f.api("/projects"))).json()) as { key: string }[];
  const elsewhere = projects.find((p) => p.key !== "CORE")!.key;
  const title = "Bell tower clock is four minutes fast";
  const first = await create(title, { project: elsewhere });
  expect(first.status).toBe(201);
  // An identical title in another project scores 0.8: listed, and over STRONG (0.75).
  const twin = await create(title);
  expect(twin.status).toBe(409);
  expect(twin.body.similar[0]!.score).toBe(0.8);
  // The same sentence with one word changed, as a twin of another site: 0.79 raw, 0.63 here: only listed.
  const sibling = await create("Bell tower clock is four minutes slow");
  expect(sibling.status, JSON.stringify(sibling.body)).toBe(201);
  expect<unknown>(sibling.body.similar.map((s) => s.key)).toStrictEqual([first.body.key]);
});
