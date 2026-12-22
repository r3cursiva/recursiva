import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { brotliCompressSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  DATE_PRESETS,
  formatValue,
  ORDER_BY_OPTIONS,
  ORDER_KEYS,
  ORDER_WORDS as QUERY_ORDER_WORDS,
  parseQuery,
  PRIORITY_KEYWORDS,
  QUERY_KEYS,
  type QueryContext,
} from "@rsva/query";
import { run, type Io } from "./commands.ts";
import * as schema from "@rsva/schema/models";
import { ORDER_WORDS, PRIORITY_WORDS, QUERY_VALUES, QUERY_WORDS, RELATION_WORDS, RUN_STAGES } from "./completion.ts";
import { cut } from "./style.ts";

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  /** JSON as sent; a file's bytes as they came. */
  body: unknown;
  type: string | undefined;
}

const seen: Seen[] = [];
/** The Accept-Encoding of the last request. */
let acceptEncoding: string | undefined;
/** An answer of the fake server: the first one whose `path` the request's address contains, or the first without a path. */
interface Answer {
  status?: number;
  body?: unknown;
  raw?: Buffer;
  headers?: Record<string, string>;
  path?: string;
}
let answers: Answer[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const data = Buffer.concat(chunks);
      const type = req.headers["content-type"];
      const body = !data.length ? undefined : type === "application/json" ? JSON.parse(data.toString()) : data;
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body, type });
      acceptEncoding = req.headers["accept-encoding"];
      const i = answers.findIndex((x) => !x.path || req.url!.includes(x.path));
      const a: Answer = i < 0 ? {} : answers.splice(i, 1)[0]!;
      res.writeHead(a.status ?? 200, { "content-type": "application/json", ...a.headers });
      res.end(a.raw ?? (a.body === undefined ? "" : JSON.stringify(a.body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  seen.length = 0;
  answers = [];
});

const cli = async (argv: string[], stdin = "", io: Partial<Io> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    stdin: async () => stdin,
    ...io,
    env: { RSVA_URL: url, RSVA_WS: "acme", RSVA_TOKEN: "rsva_secret", ...io.env },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
/** A comment's id as the server makes them, ending in `n`. */
const commentId = (n: number) => `0192a1b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
/** A page of an issue's comments, for `show`: it asks for them alongside the issue. */
const page = (comments: unknown[] = [], older: string | null = null): Answer => ({
  path: "/comments",
  body: { comments, older },
});
/** `show`'s card without the comments under it, in plain text or as a person sees it. */
const card = (out: string) => out.split(/\n\n(?:comments:|Comments)\n\n/)[0]!;
/** A person's clock to the minute, as the CLI shows it in colour. */
const localMinute = (at: string) =>
  new Date(at).toLocaleString("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
const row = {
  key: "CORE-1",
  title: "First",
  state: "In Review",
  priority: "high",
  labels: ["bug"],
  assignees: [],
  delegate: null,
  parent: null,
  cycle: "Sprint",
  startDate: null,
  dueDate: null,
};

test("issues: the query goes as q, the answer as columns, a cut list says so; --json is the answer as it came", async () => {
  answers = [
    {
      body: {
        total: 7,
        issues: [row, { ...row, key: "CORE-12", state: "Todo", priority: "none", labels: [], cycle: null }],
      },
    },
  ];
  const r = await cli(["issues", "state:Todo", "bug", "-p", "CORE", "--limit", "2"]);
  expect(r.code).toBe(0);
  expect(seen[0]).toStrictEqual({
    method: "GET",
    url: "/api/v1/workspaces/acme/issues?project=CORE&q=state%3ATodo+bug&limit=2",
    auth: "Bearer rsva_secret",
    body: undefined,
    type: undefined,
  });
  expect(r.out).toBe("CORE-1   In Review  high  Sprint  First [bug]\nCORE-12  Todo                     First\n2 of 7");
  answers = [{ body: { total: 0, issues: [] } }];
  expect(JSON.parse((await cli(["issues", "--json"])).out)).toStrictEqual({ total: 0, issues: [] });
});

test("create and update send names; none clears a field, - reads stdin, a lower-case key is fine", async () => {
  answers = [{ status: 201, body: { ok: true, key: "CORE-9" } }, { body: { ok: true } }];
  expect(
    (
      await cli(
        ["create", "A title", "-p", "CORE", "-s", "Todo", "--label", "bug", "--label", "ui", "-d", "-"],
        "From stdin\n",
      )
    ).out,
  ).toBe("CORE-9");
  expect(seen[0]!.body).toStrictEqual({
    state: "Todo",
    labels: ["bug", "ui"],
    description: "From stdin",
    project: "CORE",
    title: "A title",
  });
  expect((await cli(["update", "core-9", "--cycle", "none", "--priority", "low"])).out).toBe("updated CORE-9");
  expect([seen[1]!.url, seen[1]!.body]).toStrictEqual([
    "/api/v1/workspaces/acme/issues/CORE-9",
    { priority: "low", cycle: null },
  ]);
});

test("move: many keys to one project in one call, sub-issues on request; update -p moves one, RSVA_PROJECT does not (PLNR-448)", async () => {
  answers = [
    {
      body: {
        ok: true,
        moved: [
          { key: "SITE-1", was: "CORE-3" },
          { key: "SITE-2", was: "CORE-4" },
        ],
      },
    },
  ];
  expect((await cli(["move", "core-3", "CORE-4", "--to", "site", "--sub-issues"])).out).toBe(
    "CORE-3 → SITE-1\nCORE-4 → SITE-2",
  );
  expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toStrictEqual([
    "POST",
    "/api/v1/workspaces/acme/issues/move",
    { issues: ["CORE-3", "CORE-4"], project: "site", subIssues: true },
  ]);
  answers = [{ body: { ok: true, moved: [] } }];
  expect((await cli(["move", "SITE-1", "--to", "site"])).out).toBe("nothing to move: already in SITE");
  expect((await cli(["move", "CORE-1"])).code, "--to is required").toBe(2);

  answers = [{ body: { ok: true, key: "SITE-3", was: "CORE-5" } }];
  expect((await cli(["update", "CORE-5", "-p", "SITE", "-s", "Done"])).out).toBe("moved CORE-5 to SITE-3");
  expect(seen.at(-1)!.body).toStrictEqual({ state: "Done", project: "SITE" });
  answers = [{ body: { ok: true } }];
  await cli(["update", "CORE-5", "--priority", "low"], "", { env: { RSVA_PROJECT: "SITE" } });
  expect(seen.at(-1)!.body).toStrictEqual({ priority: "low" });
});

test("update many: several keys or --add-/--remove- go in one PATCH of the list, -p is refused (RSVA-303)", async () => {
  answers = [{ body: { ok: true, changed: 2 } }];
  expect(
    (
      await cli([
        "update",
        "core-1",
        "CORE-2",
        "-s",
        "Done",
        "--add-label",
        "bug",
        "--remove-label",
        "ui",
        "--add-assignee",
        "me",
        "--remove-assignee",
        "a@x.dev",
      ])
    ).out,
  ).toBe("updated 2 issues");
  expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toStrictEqual([
    "PATCH",
    "/api/v1/workspaces/acme/issues",
    {
      keys: ["CORE-1", "CORE-2"],
      state: "Done",
      addLabels: ["bug"],
      removeLabels: ["ui"],
      addAssignees: ["me"],
      removeAssignees: ["a@x.dev"],
    },
  ]);
  answers = [{ body: { ok: true, changed: 0 } }];
  expect((await cli(["update", "CORE-1", "--add-label", "bug"])).out).toBe(
    "nothing to change: the issues have it already",
  );
  expect(seen[1]!.body).toStrictEqual({ keys: ["CORE-1"], addLabels: ["bug"] });
  expect((await cli(["update", "CORE-1", "CORE-2", "-p", "SITE"])).code).toBe(2);
  expect((await cli(["update", "CORE-1", "CORE-2"])).code, "nothing to change").toBe(2);
  expect(seen.length).toBe(2);
});

test("create: stdout is the key, the similar issues go to stderr; --force is sent as force: true (PLNR-295)", async () => {
  const similar = [
    { key: "CORE-3", title: "Fix the login redirect", state: "Todo", score: 0.71 },
    { key: "CORE-4", title: "Redirect after\nlogin", state: "Backlog", score: 0.4 },
  ];
  answers = [{ status: 201, body: { ok: true, key: "CORE-9", similar } }];
  const r = await cli(["create", "Fix login redirect", "-p", "CORE"]);
  expect([r.code, r.out, r.err]).toStrictEqual([
    0,
    "CORE-9",
    "similar: CORE-3  Fix the login redirect  (0.71)\nsimilar: CORE-4  Redirect after login  (0.40)",
  ]);
  expect("force" in (seen[0]!.body as object), "force is sent only when asked").toBe(false);

  answers = [{ status: 201, body: { ok: true, key: "CORE-10", similar: [] } }];
  expect(await cli(["create", "Unrelated", "-p", "CORE"])).toStrictEqual({ code: 0, out: "CORE-10", err: "" });

  answers = [{ status: 201, body: { ok: true, key: "CORE-11" } }];
  expect(
    (await cli(["create", "Against an older server", "-p", "CORE"])).err,
    "no similar field, nothing to print",
  ).toBe("");

  answers = [{ status: 201, body: { ok: true, key: "CORE-12", similar } }];
  const json = await cli(["create", "Fix login redirect", "-p", "CORE", "--json"]);
  expect([json.err, JSON.parse(json.out).similar.length], "--json carries them in the answer").toStrictEqual(["", 2]);

  answers = [{ status: 201, body: { ok: true, key: "CORE-13", similar } }];
  await cli(["create", "Fix login redirect", "-p", "CORE", "--force"]);
  expect((seen.at(-1)!.body as { force?: boolean }).force).toBe(true);
});

test("create: a strong match is a refusal that names the issues and the way around it; exit 1, nothing on stdout", async () => {
  const similar = [{ key: "CORE-3", title: "Fix the login redirect", state: "Todo", score: 0.91 }];
  answers = [
    {
      status: 409,
      body: {
        error: "similar",
        message: 'looks like CORE-3 "Fix the login redirect" (0.91); send force: true to create it anyway',
        similar,
      },
    },
  ];
  const r = await cli(["create", "Fix the login redirect!", "-p", "CORE"]);
  expect(r).toStrictEqual({
    code: 1,
    out: "",
    err: "rsva: not created: it looks like an open issue\nsimilar: CORE-3  Fix the login redirect  (0.91)\nRerun with --force to create it anyway.",
  });
  // Any other 409 is the server's own words.
  answers = [{ status: 409, body: { error: "conflict", message: "the key is taken" } }];
  expect(await cli(["create", "x", "-p", "CORE"])).toStrictEqual({ code: 1, out: "", err: "rsva: the key is taken" });
  expect((await cli(["help", "create"])).out).toMatch(/\[--force\]/);
  expect((await cli(["completion", "zsh"])).out).toMatch(/--force/);
});

test("show and comments read as text", async () => {
  answers = [
    page(
      [
        {
          id: commentId(0xc0f2),
          author: "owner@x.dev",
          body: "Drop the second criterion",
          createdAt: "2026-10-31 09:00:00+00",
        },
      ],
      "2026-10-30",
    ),
    {
      body: {
        ...row,
        createdBy: "bot@x.dev",
        description: "Body",
        relations: { blockedBy: ["CORE-2"], blocks: [], related: [], duplicateOf: null, duplicates: [] },
        links: [{ url: "https://x.dev/1", title: "" }],
        files: [],
      },
    },
    {
      body: {
        comments: [{ id: commentId(0xc0f1), author: "bot@x.dev", body: "Hi", createdAt: "2026-10-30 02:07:52+00" }],
        older: null,
      },
    },
  ];
  answers[1]!.body = { ...(answers[1]!.body as object), startDate: "2026-11-02", dueDate: "2026-11-09" };
  expect(
    (await cli(["show", "CORE-1"])).out,
    "the comments come with the issue: one there can change what the description asks",
  ).toBe(
    "CORE-1  First\nIn Review · high · Sprint\nlabels: bug\nstart: 2026-11-02\ndue: 2026-11-09\ncreated by: bot@x.dev\nblocked by: CORE-2\nlink: https://x.dev/1\n\nBody\n\n" +
      "comments:\n\nowner@x.dev, 2026-10-31 09:00 · 00c0f2\n  Drop the second criterion\n\nolder: rsva comments CORE-1 --until '2026-10-30'",
  );
  expect((await cli(["comments", "CORE-1"])).out).toBe("bot@x.dev, 2026-10-30 02:07 · 00c0f1\n  Hi");
  answers = [{ body: { comments: [], older: "2026-10-30" } }];
  expect((await cli(["comments", "CORE-1"])).out).toBe(
    "no comments\n\nolder: rsva comments CORE-1 --until '2026-10-30'",
  );
  answers = [page([], "2026-10-30"), described("")];
  const json = JSON.parse((await cli(["show", "CORE-1", "--json"])).out) as Record<string, unknown>;
  expect([json.key, json.comments, json.olderComments], "--json has the comments too").toStrictEqual([
    "CORE-1",
    [],
    "2026-10-30",
  ]);
});

test("cycles: list, create, a name in the path, complete with where the open issues go", async () => {
  const cycle = {
    name: "Sprint one",
    short: "C1",
    status: "active",
    startDate: "2026-11-02",
    endDate: "2026-11-08",
    description: "The goal",
    lead: null,
    issues: 4,
    done: 1,
    open: 3,
  };
  answers = [
    {
      body: [
        cycle,
        { ...cycle, name: "Later", short: "C2", status: "draft", startDate: null, endDate: null, issues: 0, done: 0 },
      ],
    },
  ];
  expect((await cli(["cycles", "-p", "CORE"])).out).toBe(
    "C1  active  2026-11-02 – 2026-11-08  1/4 done  Sprint one\nC2  draft   no dates                 0/0 done  Later",
  );
  answers = [{ status: 201, body: { ok: true, short: "C3", name: "Next" } }];
  expect(
    (await cli(["cycle", "create", "Next", "-p", "CORE", "--start", "2026-11-09", "--end", "2026-11-15"])).out,
  ).toBe("C3  Next");
  expect(seen.at(-1)!.body).toStrictEqual({
    startDate: "2026-11-09",
    endDate: "2026-11-15",
    project: "CORE",
    name: "Next",
  });
  answers = [
    { path: "/cycles/", body: cycle },
    { path: "/issues", body: { total: 1, issues: [row] } },
  ];
  const shown = await cli(["cycle", "show", "Sprint one", "-p", "CORE"]);
  expect(seen.some((s) => s.url === "/api/v1/workspaces/acme/cycles/Sprint%20one?project=CORE")).toBeTruthy();
  expect(seen.at(-1)!.url).toMatch(/q=cycle%3AC1/);
  expect(shown.out).toMatch(
    /^C1 {2}Sprint one\nactive · 2026-11-02 – 2026-11-08 · 1\/4 done · 3 open\nThe goal\n\nCORE-1 /,
  );
  expect((await cli(["cycle", "complete", "C1", "-p", "CORE"])).code, "where the open issues go is required").toBe(2);
  answers = [{ body: { ok: true, moved: 2, kept: 1 } }];
  expect((await cli(["cycle", "complete", "C1", "-p", "CORE", "--move-to", "none", "--keep", "core-1"])).out).toBe(
    "completed C1: 2 moved, 1 kept",
  );
  expect([seen.at(-1)!.url, seen.at(-1)!.body]).toStrictEqual([
    "/api/v1/workspaces/acme/cycles/C1/complete?project=CORE",
    { moveTo: null, keep: ["CORE-1"] },
  ]);
});

test("mistakes: the server's words and exit 1, a bad call exit 2, nothing is sent", async () => {
  answers = [
    {
      status: 400,
      body: { error: "invalid_query", message: "no state Progres", errors: [{ suggestions: ["state:Progress"] }] },
    },
  ];
  expect(await cli(["issues", "state:Progres"])).toStrictEqual({
    code: 1,
    out: "",
    err: "rsva: no state Progres\ntry: state:Progress",
  });
  answers = [
    page(),
    { status: 429, body: { error: "rate_limited", message: "too many changes" }, headers: { "retry-after": "7" } },
  ];
  expect((await cli(["show", "CORE-1"])).err).toBe("rsva: too many changes (retry after 7 s)");
  seen.length = 0;
  expect((await cli(["show"])).code).toBe(2);
  expect((await cli(["nope"])).code).toBe(2);
  expect((await cli(["issues", "--nope"])).code).toBe(2);
  expect((await cli(["show", "CORE-1", "--due"])).code, "another command's flag").toBe(2);
  expect((await cli(["issues", "-s", "Todo"])).code, "a filter that would be dropped is refused, not ignored").toBe(2);
  expect((await cli(["cycle", "update", "C1", "--title", "x", "-p", "CORE"])).code).toBe(2);
  expect(
    (await cli(["create", "Fix", "the", "bug", "-p", "CORE"])).code,
    "a title without quotes is not cut to its first word",
  ).toBe(2);
  expect((await cli(["comment", "CORE-1", "hello", "world"])).code).toBe(2);
  expect((await cli(["update", "CORE-1", "--title"])).code, "a flag without a value").toBe(2);
  for (const typo of [
    ["issues", "-s=Todo"],
    ["issues", "--State=Todo"],
    ["issues", "--Limit", "5"],
    ["issues", "--limit2"],
    ["create", "--Title", "-p", "CORE"],
    ["comment", "CORE-1", "--Foo"],
  ])
    expect((await cli(typo)).code, `${typo.join(" ")}: a typo is not text`).toBe(2);
  for (const name of ["constructor", "__proto__", "toString"]) {
    expect((await cli([name])).code, name).toBe(2);
    expect((await cli(["cycle", name])).code, `cycle ${name}`).toBe(2);
  }
  expect((await cli(["cycle", "--help"])).out).toMatch(/cycle complete/);
  expect((await cli(["cycles"])).code, "cycles need a project").toBe(2);
  expect(seen.length).toBe(0);
  expect((await cli([])).out).toMatch(/cycle complete <cycle> --move-to/);
});

test("a word with a dash is an argument: the query's negation, a list item in a comment, a value after a flag", async () => {
  answers = [
    { body: { total: 0, issues: [] } },
    { body: { total: 0, issues: [] } },
    { status: 201, body: { ok: true } },
    { status: 201, body: { ok: true } },
    { body: { ok: true } },
  ];
  await cli(["issues", "label:bug", "-label:security", "-state:Done", "-p", "CORE"]);
  expect(new URL(seen[0]!.url, url).searchParams.get("q")).toBe("label:bug -label:security -state:Done");
  expect(new URL(seen[0]!.url, url).searchParams.get("project")).toBe("CORE");
  await cli(["issues", "-priority:urgent"]);
  expect(new URL(seen[1]!.url, url).searchParams.get("project"), "not -p riority:urgent").toBe(null);
  await cli(["comment", "CORE-1", "- item"]);
  await cli(["comment", "CORE-1", "--", "-x"]);
  expect([seen[2]!.body, seen[3]!.body]).toStrictEqual([{ body: "- item" }, { body: "-x" }]);
  await cli([
    "update",
    "CORE-1",
    "-d",
    "-5 degrees",
    "--title=a=b",
    "--label",
    "none",
    "--assignee",
    "none",
    "-s=Done",
    "--start",
    "2026-11-02",
    "--due",
    "none",
  ]);
  expect(seen[4]!.body).toStrictEqual({
    title: "a=b",
    state: "Done",
    labels: [],
    assignees: [],
    startDate: "2026-11-02",
    dueDate: null,
    description: "-5 degrees",
  });
});

test("every write: the method, the path and the body", async () => {
  const issue = "/api/v1/workspaces/acme/issues/CORE-1";
  const cycle = "/api/v1/workspaces/acme/cycles/C1";
  const cases: [string[], string, string, unknown][] = [
    [["archive", "CORE-1"], "PATCH", issue, { archived: true }],
    [["delete", "CORE-1"], "DELETE", issue, undefined],
    [["restore", "CORE-1"], "PATCH", issue, { deleted: false }],
    [["comment", "CORE-1", "Hi"], "POST", `${issue}/comments`, { body: "Hi" }],
    [
      ["link", "CORE-1", "https://x.dev", "--title", "A"],
      "POST",
      `${issue}/links`,
      { url: "https://x.dev", title: "A" },
    ],
    [["relate", "CORE-1", "blocks", "core-2"], "POST", `${issue}/relations`, { type: "blocks", issue: "CORE-2" }],
    [["unrelate", "CORE-1", "core-2"], "DELETE", `${issue}/relations/CORE-2`, undefined],
    [
      [
        "cycle",
        "update",
        "C1",
        "-p",
        "CORE",
        "--name",
        "N",
        "--start",
        "none",
        "--end",
        "none",
        "--lead",
        "me",
        "-d",
        "none",
      ],
      "PATCH",
      `${cycle}?project=CORE`,
      { name: "N", startDate: null, endDate: null, lead: "me", description: "" },
    ],
    [["cycle", "delete", "C1", "-p", "CORE"], "DELETE", `${cycle}?project=CORE`, undefined],
  ];
  for (const [argv, method, path, body] of cases) {
    answers = [{ body: { ok: true, moved: 0 } }];
    const r = await cli(argv);
    expect(r.code, `${argv.join(" ")}: ${r.err}`).toBe(0);
    expect([seen.at(-1)!.method, seen.at(-1)!.url, seen.at(-1)!.body]).toStrictEqual([method, path, body]);
  }
});

test("show lists the branch, pull requests and commits when the server sends them", async () => {
  answers = [
    page(),
    {
      body: {
        ...row,
        createdBy: null,
        description: "",
        relations: { blockedBy: [], blocks: [], related: [], duplicateOf: null, duplicates: [] },
        links: [],
        files: [],
        branch: "core-1-first",
        pullRequests: [
          {
            repo: "o/r",
            number: 12,
            title: "Fix",
            state: "open",
            head: "core-1-first",
            base: "main",
            review: "approved",
            checks: "pass",
            url: "https://github.com/o/r/pull/12",
            closing: true,
          },
          {
            repo: "o/r",
            number: 11,
            title: "Old",
            state: "merged",
            head: "core-1-old",
            base: "main",
            review: "approved",
            checks: "pass",
            url: "https://github.com/o/r/pull/11",
            closing: true,
          },
        ],
        commits: [
          {
            repo: "o/r",
            sha: "a4c19e2f00",
            title: "Refs CORE-1",
            url: "https://github.com/o/r/commit/a4c19e2f00",
            closing: false,
          },
        ],
      },
    },
  ];
  const { out } = await cli(["show", "CORE-1"]);
  expect(
    out.includes(
      "branch: core-1-first\npr: o/r#12 open core-1-first → main review approved checks pass Fix\npr: o/r#11 merged core-1-old → main Old\ncommit: o/r@a4c19e2 (linked) Refs CORE-1",
    ),
    out,
  ).toBeTruthy();
});

test("--json of cycle show keeps both answers whole", async () => {
  const cycle = {
    name: "S",
    short: "C1",
    status: "active",
    startDate: null,
    endDate: null,
    description: "",
    lead: null,
    issues: 1,
    done: 0,
    open: 1,
  };
  answers = [
    { path: "/cycles/", body: cycle },
    { path: "/issues", body: { total: 900, issues: [row] } },
  ];
  expect(JSON.parse((await cli(["cycle", "show", "C1", "-p", "CORE", "--json"])).out)).toStrictEqual({
    cycle,
    issues: { total: 900, issues: [row] },
  });
});

test("what others wrote cannot drive the terminal or fake a row", async () => {
  const evil = "\u001b]0;pwned\u0007Text\u009b31m \u202E\u061Cgnp.exe\r";
  answers = [
    { body: { total: 1, issues: [{ ...row, title: `One\nCORE-9  Done  fake`, cycle: null, labels: [] }] } },
    {
      body: { comments: [{ id: commentId(1), author: null, body: evil, createdAt: "2026-10-30 02:07" }], older: null },
    },
    { body: { comments: [{ id: commentId(1), author: null, body: evil, createdAt: "x" }] } },
  ];
  expect((await cli(["issues"])).out).toBe("CORE-1  In Review  high    One CORE-9 Done fake\n1 issue");
  const text = (await cli(["comments", "CORE-1"])).out;
  expect(text.split("\n")[1]).toBe("  ]0;pwnedText31m gnp.exe");
  const json = (await cli(["comments", "CORE-1", "--json"])).out;
  expect(json).not.toMatch(/[\u001b\u0007\u009b\u202e\u061c\r]/);
  expect((JSON.parse(json) as { comments: { body: string }[] }).comments[0]!.body, "--json keeps the data").toBe(evil);
  answers = [page(), { status: 400, body: { message: "no \u001b[2Jstate" } }];
  expect((await cli(["show", "CORE-1"])).err).toBe("rsva: no [2Jstate");
});

test("an answer that is not the server's, a token no header can carry, a closed port", async () => {
  const html = createServer((_, res) => res.writeHead(502).end("<html>Bad gateway</html>"));
  await new Promise<void>((resolve) => html.listen(0, "127.0.0.1", resolve));
  const at = (port: number, token = "rsva_secret") => ({
    env: { RSVA_URL: `http://127.0.0.1:${port}`, RSVA_TOKEN: token },
    out: () => {},
    err: (s: string) => errors.push(s),
    stdin: async () => "",
  });
  const errors: string[] = [];
  const port = (html.address() as AddressInfo).port;
  expect(await run(["show", "CORE-1"], at(port))).toBe(1);
  expect(errors.at(-1)!).toMatch(/^rsva: 502 Bad Gateway: the answer is not JSON$/);
  expect(await run(["show", "CORE-1"], at(port, "rsva_SEC\nRET"))).toBe(2);
  expect(errors.at(-1)!).not.toMatch(/rsva_|SEC/);
  await new Promise((resolve) => html.close(resolve));
  expect(await run(["show", "CORE-1"], at(port))).toBe(1);
  expect(errors.at(-1)!).toMatch(/^rsva: fetch failed: ECONNREFUSED$/);
});

test("no redirect is followed: the body does not go past the https check", async () => {
  const elsewhere: string[] = [];
  const target = createServer((req, res) => {
    elsewhere.push(req.url!);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const to = `http://127.0.0.1:${(target.address() as AddressInfo).port}/x`;
  for (const status of [301, 307]) {
    answers = [{ status, headers: { location: to } }];
    const r = await cli(["comment", "CORE-1", "Secret"]);
    expect(r.code, `${status}: ${r.err}`).toBe(1);
    expect(r.out, "and it does not say the comment was made").toBe("");
  }
  expect(elsewhere).toStrictEqual([]);
  await new Promise((resolve) => target.close(resolve));
});

test("the token goes only to https or this machine", async () => {
  const err: string[] = [];
  const code = await run(["issues"], {
    env: { RSVA_URL: "http://plan.example.com", RSVA_TOKEN: "rsva_secret" },
    out: () => {},
    err: (s) => err.push(s),
    stdin: async () => "",
  });
  expect(code).toBe(2);
  expect(err[0]!).toMatch(/https only/);
  expect(seen.length).toBe(0);
  expect(
    await run(["issues"], {
      env: { RSVA_URL: "not a url", RSVA_TOKEN: "rsva_secret" },
      out: () => {},
      err: (s) => err.push(s),
      stdin: async () => "",
    }),
  ).toBe(2);
  expect(err[1]!).toMatch(/RSVA_URL: not a URL/);
});

// A person at a terminal (style.ts). Control characters are built with fromCharCode: the bytes are the point here.
const E = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CSI = String.fromCharCode(0x9b);
const RLO = String.fromCharCode(0x202e);
/** What a person sees: the text without our colour and links. */
const seenText = (s: string) =>
  s.replace(new RegExp(`${E}\\]8;;[^${E}]*${E}\\\\`, "g"), "").replace(new RegExp(`${E}\\[[0-9;]*m`, "g"), "");
const person: Partial<Io> = { terminal: { columns: 60, rows: 100 }, errTerminal: true };
const three = {
  total: 3,
  issues: [
    { ...row, stateGroup: "started", title: "A title long enough to be cut at the window edge" },
    {
      ...row,
      key: "CORE-2",
      state: "Done",
      stateGroup: "completed",
      priority: "none",
      cycle: null,
      labels: [],
      title: "Second",
    },
    { ...row, key: "CORE-3", state: "Backlog", stateGroup: "backlog", priority: "urgent", labels: [] },
  ],
};

test("a person at a terminal: the list by state in the app's order, cut to the window, keys that open the issue", async () => {
  answers = [{ body: three }];
  const r = await cli(["issues"], "", person);
  expect(seenText(r.out)).toBe(
    [
      "◌ Backlog 1",
      "  CORE-3  urgent  Sprint  First",
      "",
      "◐ In Review 1",
      "  CORE-1  high    Sprint  A title long enough to be cu…  bug",
      "",
      "● Done 1",
      "  CORE-2                  Second",
      "",
      "3 issues",
    ].join("\n"),
  );
  expect(r.out.includes(`${E}]8;;${url}/acme/browse/CORE-1${E}\\`), "the key opens the issue in the app").toBeTruthy();
  expect(r.out.includes(`${E}[31m`), "in colour").toBeTruthy();
  answers = [{ body: { ...three, total: 9 } }];
  expect(seenText((await cli(["issues"], "", person)).out)).toMatch(/\n3 of 9 · more with --limit$/);
});

test("an agent, a pipe, NO_COLOR, --plain, TERM=dumb: the same bytes as before, even at a terminal", async () => {
  answers = [{ body: three }];
  const before = (await cli(["issues"])).out;
  expect(!before.includes(E)).toBeTruthy();
  expect(before).toBe(
    "CORE-1  In Review  high    Sprint  A title long enough to be cut at the window edge [bug]\nCORE-2  Done                       Second\nCORE-3  Backlog    urgent  Sprint  First\n3 issues",
  );
  const plainAtTerminal: [string[], Partial<Io>][] = [
    [[], { ...person, env: { CLAUDECODE: "1" } }],
    [[], { ...person, env: { CLAUDECODE: "1", FORCE_COLOR: "1" } }],
    [[], { ...person, env: { NO_COLOR: "1" } }],
    [[], { ...person, env: { TERM: "dumb" } }],
    [["--plain"], person],
    [["--plain"], { env: { FORCE_COLOR: "1" } }],
  ];
  for (const [flags, io] of plainAtTerminal) {
    answers = [{ body: three }];
    expect((await cli(["issues", ...flags], "", io)).out, JSON.stringify([flags, io.env])).toBe(before);
  }
  for (const [flags, io] of [
    [["--color"], {}],
    [[], { env: { FORCE_COLOR: "1" } }],
    [["--color"], { env: { CLAUDECODE: "1" } }],
  ] as [string[], Partial<Io>][]) {
    answers = [{ body: three }];
    expect(
      (await cli(["issues", ...flags], "", io)).out.includes(E),
      `${flags.join(" ")} ${JSON.stringify(io.env)}: colour`,
    ).toBeTruthy();
  }
  answers = [{ body: three }];
  expect(seenText((await cli(["issues", "--", "--color"], "", {})).out), "after -- it is a word of the query").toBe(
    before,
  );
});

test("help, a write and a mistake for a person: the same words, in colour; the call's words are cleaned", async () => {
  expect(seenText((await cli(["help"], "", person)).out)).toBe((await cli(["help"])).out);
  answers = [{ body: { ok: true } }];
  expect(seenText((await cli(["update", `core-1${E}[2J`, "--priority", "low"], "", person)).out)).toBe(
    "✓ updated CORE-1[2J",
  );
  answers = [{ status: 201, body: { ok: true, key: "CORE-9" } }];
  expect(seenText((await cli(["create", `A ${E}]0;x${BEL}title`, "-p", "CORE"], "", person)).out)).toBe(
    "✓ created CORE-9  A ]0;xtitle",
  );
  const mistake = await cli(["nope"], "", person);
  expect(mistake.err.startsWith(`${E}[31mrsva:`)).toBeTruthy();
  expect(seenText(mistake.err)).toBe((await cli(["nope"])).err);
});

test("a person's card: labels line up, the description's Markdown is drawn, a long pull request fits the window", async () => {
  answers = [
    page(),
    {
      body: {
        ...row,
        stateGroup: "started",
        createdBy: "bot@x.dev",
        description: "## Goal\nKeep `pnpm check` green\n- [x] done",
        relations: { blockedBy: ["CORE-2"], blocks: [], related: [], duplicateOf: null, duplicates: [] },
        links: [],
        files: [{ name: "shot.png", size: 20480 }],
        pullRequests: [
          {
            repo: "o/r",
            number: 12,
            title: "A pull request title that does not fit",
            state: "open",
            head: "core-1-first",
            base: "main",
            review: "approved",
            checks: "pass",
            url: "https://github.com/o/r/pull/12",
            closing: true,
          },
        ],
      },
    },
  ];
  const { out } = await cli(["show", "CORE-1"], "", person);
  expect(seenText(out)).toBe(
    [
      "CORE-1  First",
      "◐ In Review · high · Sprint",
      "",
      "labels      bug",
      "created by  bot@x.dev",
      "blocked by  CORE-2",
      "file        shot.png  20 KB",
      "pr          o/r#12 open review approved checks pass  A pull…",
      "",
      "Goal",
      "Keep pnpm check green",
      "☑ done",
      "",
      "Comments",
      "",
      "no comments",
    ].join("\n"),
  );
  expect(out.includes(`${E}]8;;${url}/acme/browse/CORE-2${E}\\`), "a related key opens it").toBeTruthy();
});

test("what others wrote stays data in colour too: only our colour and links reach the terminal", async () => {
  const evil = `${E}]0;pwned${BEL}Text${CSI}31m ${RLO}x`;
  const card = {
    ...row,
    title: evil,
    labels: [evil],
    createdBy: evil,
    description: evil,
    relations: { blockedBy: [], blocks: [], related: [], duplicateOf: null, duplicates: [] },
    links: [{ url: `https://x.dev/${E}]8;;https://evil${E}\\`, title: evil }],
    files: [{ name: evil, size: 1 }],
  };
  answers = [
    { body: { total: 1, issues: [{ ...row, title: evil, labels: [evil], cycle: evil, state: evil }] } },
    page([{ id: commentId(1), author: evil, body: evil, createdAt: "2026-10-30 02:07" }]),
    { body: card },
    {
      body: { comments: [{ id: commentId(1), author: evil, body: evil, createdAt: "2026-10-30 02:07" }], older: null },
    },
    {
      body: [
        {
          name: evil,
          short: "C1",
          status: evil,
          startDate: null,
          endDate: null,
          description: evil,
          lead: evil,
          issues: 1,
          done: 0,
          open: 1,
        },
      ],
    },
  ];
  for (const argv of [["issues"], ["show", "CORE-1"], ["comments", "CORE-1"], ["cycles", "-p", "CORE"]]) {
    const name = argv.join(" ");
    const { out } = await cli(argv, "", person);
    expect(out.includes(E), `${name}: in colour`).toBeTruthy();
    expect(seenText(out), name).not.toMatch(new RegExp(`[${E}${BEL}${CSI}${RLO}]`));
    for (const [, target] of out.matchAll(new RegExp(`${E}\\]8;;([^${E}]*)${E}\\\\`, "g")))
      expect(target!, `${name}: a link's target is printable`).toMatch(/^(https?:\/\/[\x21-\x7e]+)?$/);
  }
});

test("long output goes to the pager for a person, never for an agent or a pipe", async () => {
  const pages: string[] = [];
  const io: Partial<Io> = { terminal: { columns: 80, rows: 4 }, page: async (t) => void pages.push(t) };
  answers = [{ body: three }];
  const r = await cli(["issues"], "", io);
  expect([r.out, pages.length]).toStrictEqual(["", 1]);
  answers = [{ body: three }, { body: three }];
  expect((await cli(["issues"], "", { ...io, env: { CLAUDECODE: "1" } })).out).toBeTruthy();
  expect((await cli(["issues"], "", { page: io.page! })).out).toBeTruthy();
  expect(pages.length).toBe(1);
});

test("cut: a cut ends in an ellipsis and keeps a wide letter whole", () => {
  expect([cut("Hello world", 6), cut("一二三", 4), cut("short", 9)]).toStrictEqual(["Hello…", "一…", "short"]);
});

test("my: the token's person's open issues in every project; -p narrows, RSVA_PROJECT does not", async () => {
  answers = [{ body: { total: 0, issues: [] } }, { body: { total: 0, issues: [] } }];
  await cli(["my", "state:Todo"], "", { env: { RSVA_PROJECT: "CORE" } });
  const first = new URL(seen[0]!.url, url).searchParams;
  expect([first.get("q"), first.get("project")]).toStrictEqual([
    "assignee:me -group:completed,cancelled state:Todo",
    null,
  ]);
  await cli(["my", "-p", "CORE"]);
  expect(new URL(seen[1]!.url, url).searchParams.get("project")).toBe("CORE");
});

test("issues: the short forms go to the server as typed, which reads them (RSVA-368)", async () => {
  answers = [{ body: { total: 0, issues: [] } }];
  await cli(["issues", "#plnr", "!high", "@me", "+bug", "fix"], "", { env: {} });
  expect(new URL(seen[0]!.url, url).searchParams.get("q")).toBe("#plnr !high @me +bug fix");
});

test("open: the issue's address; a person's browser opens it when it can", async () => {
  const opened: string[] = [];
  const browser = (ok: boolean): Partial<Io> => ({ ...person, open: async (u) => (opened.push(u), ok) });
  expect(
    (await cli(["open", "core-1"], "", { open: browser(true).open! })).out,
    "plain: the address, nothing opened",
  ).toBe(`${url}/acme/browse/CORE-1`);
  expect(opened).toStrictEqual([]);
  expect(seenText((await cli(["open", "core-1"], "", browser(true))).out)).toBe("✓ opened CORE-1");
  expect((await cli(["open", "CORE-1"], "", browser(false))).out, "nothing could open it").toBe(
    `${url}/acme/browse/CORE-1`,
  );
  expect(opened).toStrictEqual([`${url}/acme/browse/CORE-1`, `${url}/acme/browse/CORE-1`]);
  expect(seen.length, "no request").toBe(0);
});

const described = (description: string) => ({
  body: {
    ...row,
    description,
    createdBy: null,
    relations: { blockedBy: [], blocks: [], related: [], duplicateOf: null, duplicates: [] },
    links: [],
    files: [],
  },
});

test("edit: the description in the editor, saved when it changed; an edit made meanwhile is not overwritten", async () => {
  const files: string[] = [];
  const cache = await mkdtemp(join(tmpdir(), "rsva-cache-"));
  const editor = (write: ((text: string) => string) | null, code = 0): Partial<Io> => ({
    ...person,
    env: { XDG_CACHE_HOME: cache },
    edit: async (file) => {
      files.push(file);
      expect(dirname(file), "in the terminal's own cache folder, not /tmp").toBe(join(cache, "rsva"));
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      if (write) await writeFile(file, write(await readFile(file, "utf8")));
      return code;
    },
  });
  answers = [described("Old"), described("Old"), { body: { ok: true } }];
  expect(
    seenText(
      (
        await cli(
          ["edit", "core-1"],
          "",
          editor((t) => `${t}More\n`),
        )
      ).out,
    ),
  ).toBe("✓ updated the description of CORE-1");
  expect(await readFile(files[0]!, "utf8").catch(() => "gone"), "the file is removed once saved").toBe("gone");
  expect([seen.at(-1)!.method, seen.at(-1)!.body]).toStrictEqual(["PATCH", { description: "Old\nMore" }]);

  seen.length = 0;
  answers = [described("Old")];
  expect(seenText((await cli(["edit", "CORE-1"], "", editor(null))).out)).toBe("✓ no change to CORE-1");
  expect(seen.map((s) => s.method)).toStrictEqual(["GET"]);

  seen.length = 0;
  answers = [described("Old"), described("Changed in the app")];
  const raced = await cli(
    ["edit", "CORE-1"],
    "",
    editor(() => "Mine"),
  );
  expect(raced.code).toBe(1);
  expect(raced.err).toMatch(/changed while you edited: nothing saved, your text is in /);
  expect(await readFile(files.at(-1)!, "utf8"), "the person's text is kept").toBe("Mine");
  expect(seen.map((s) => s.method)).toStrictEqual(["GET", "GET"]);

  answers = [described("Old")];
  expect(
    (
      await cli(
        ["edit", "CORE-1"],
        "",
        editor(() => "Half", 1),
      )
    ).code,
    "the editor failed: nothing saved",
  ).toBe(2);
  seen.length = 0;
  expect((await cli(["edit", "CORE-1"], "", { edit: editor(null).edit! })).code, "no terminal: no editor").toBe(2);
  expect(seen.length).toBe(0);
  await rm(cache, { recursive: true, force: true });
});

test("completion zsh: every command, its flags and the query keys; the script is valid zsh", async () => {
  const { code, out } = await cli(["completion", "zsh"]);
  expect(code).toBe(0);
  expect(out).toMatch(/^#compdef rsva\n/);
  for (const name of ["issues", "my", "show", "open", "edit", "cycles", "cycle", "completion"])
    expect(out, name).toMatch(new RegExp(`'${name}:`));
  expect(out).toMatch(/\('cycle complete'\) flags=\('--move-to' '--keep' '--project' '-p' /);
  expect(out).toMatch(/compadd -S '' -- project: state: group:/);
  expect((await cli(["completion", "bash"])).code).toBe(2);
  const zsh = spawnSync("zsh", ["-n"], { input: out });
  if (zsh.error) return; // no zsh here: the syntax is checked where there is one
  expect(zsh.status, zsh.stderr.toString()).toBe(0);
});

test("the CLI's query keys are the query language's", () => {
  expect<unknown>([...QUERY_WORDS]).toStrictEqual([
    ...Object.values(QUERY_KEYS).map((names) => names[0]),
    ORDER_KEYS[0],
  ]);
});

test("inbox: a line per issue, newest first; read, unread and archive by key or --all", async () => {
  const lines = [
    {
      key: "CORE-7",
      title: "Asked for review",
      state: "In Review",
      stateGroup: "started",
      kind: "review",
      by: "bot@x.dev",
      at: "2026-11-04T05:12:30.000Z",
      unread: true,
      snoozedUntil: null,
    },
    {
      key: "CORE-3",
      title: "Old news",
      state: "Done",
      stateGroup: "completed",
      kind: "comment",
      by: "a@x.dev",
      at: "2026-11-01T09:00:00.000Z",
      unread: false,
      snoozedUntil: null,
    },
  ];
  answers = [{ body: { unread: 1, lines } }, { body: { unread: 1, lines } }, { body: { unread: 0, lines: [] } }];
  expect((await cli(["inbox"])).out).toBe(
    "CORE-7  unread  review   bot@x.dev  2026-11-04 05:12  Asked for review\nCORE-3          comment  a@x.dev    2026-11-01 09:00  Old news\n1 unread",
  );
  expect(seen.at(-1)!.url).toBe("/api/v1/workspaces/acme/inbox");
  expect(seenText((await cli(["inbox"], "", { ...person, terminal: { columns: 100, rows: 100 } })).out)).toBe(
    `● CORE-7  review   bot@x.dev  ${localMinute(lines[0]!.at)}  Asked for review\n  CORE-3  comment  a@x.dev    ${localMinute(lines[1]!.at)}  Old news\n\n1 unread`,
  );
  expect((await cli(["inbox", "--all"])).out).toBe("nothing in the inbox · 0 unread");
  expect(seen.at(-1)!.url).toMatch(/\/inbox\?all=1$/);

  answers = [{ body: { ok: true, marked: 2 } }, { body: { ok: true, marked: 5 } }, { body: { ok: true, marked: 1 } }];
  expect((await cli(["inbox", "read", "core-7", "CORE-3"])).out).toBe("marked read: 2");
  expect([seen.at(-1)!.method, seen.at(-1)!.body]).toStrictEqual(["POST", { read: ["CORE-7", "CORE-3"] }]);
  expect(seenText((await cli(["inbox", "archive", "--all"], "", person)).out)).toBe("✓ archived: 5");
  expect(seen.at(-1)!.body).toStrictEqual({ archive: "all" });
  await cli(["inbox", "unread", "CORE-7"]);
  expect(seen.at(-1)!.body).toStrictEqual({ unread: ["CORE-7"] });

  seen.length = 0;
  for (const argv of [
    ["inbox", "read"],
    ["inbox", "read", "CORE-1", "--all"],
    ["inbox", "nope"],
    ["inbox", "--limit", "3"],
  ])
    expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  expect(seen.length).toBe(0);
});

test("runs: claim, renew, complete and fail send their bodies; a stop is said; the list newest first (RSVA-636)", async () => {
  const path = "/api/v1/workspaces/acme/issues/CORE-1/runs";
  const row = (over: Record<string, unknown> = {}) => ({
    issue: "CORE-1",
    stage: "work",
    attempt: 1,
    agent: "bot@x.dev",
    leaseUntil: "2026-11-21T10:00:00.000Z",
    live: true,
    outcome: null,
    note: null,
    error: null,
    endedAt: null,
    ...over,
  });
  const cases: [string[], string, unknown][] = [
    [["run", "claim", "core-1"], path, {}],
    [["run", "claim", "CORE-1", "--stage", "verify", "--lease", "90m"], path, { stage: "verify", lease: 5400 }],
    [["run", "renew", "CORE-1", "--lease", "2h"], `${path}/renew`, { lease: 7200 }],
    [["run", "renew", "CORE-1", "--lease", "45"], `${path}/renew`, { lease: 45 }],
    [["run", "complete", "CORE-1", "--note", "PR #3"], `${path}/complete`, { note: "PR #3" }],
    [["run", "fail", "CORE-1", "--error", "-", "--note", "n"], `${path}/fail`, { error: "boom", note: "n" }],
    [["run", "fail", "CORE-1", "--error", "push denied", "--env"], `${path}/fail`, { error: "push denied", env: true }],
    [
      ["run", "complete", "CORE-1", "--evidence", "CI green", "--evidence", "-", "--note", "PR #3"],
      `${path}/complete`,
      { evidence: ["CI green", "boom"], note: "PR #3" },
    ],
  ];
  for (const [argv, url, body] of cases) {
    answers = [{ body: { run: row() } }];
    const r = await cli(argv, "boom\n");
    expect(r.code, `${argv.join(" ")}: ${r.err}`).toBe(0);
    expect([seen.at(-1)!.method, seen.at(-1)!.url, seen.at(-1)!.body]).toStrictEqual(["POST", url, body]);
  }
  answers = [{ body: { run: row() } }];
  expect((await cli(["run", "claim", "CORE-1"])).out).toBe(
    "claimed CORE-1 work attempt 1: live until 2026-11-21T10:00:00.000Z",
  );

  answers = [
    {
      body: {
        run: row({ outcome: "stopped", attempt: 3, live: false, endedAt: "2026-11-21T09:00:00.000Z" }),
        stop: { reason: "3 failed attempts", movedTo: "In Review", written: true },
      },
    },
  ];
  expect((await cli(["run", "fail", "CORE-1", "--error", "x"])).out).toBe(
    "failed CORE-1 work attempt 3: stopped at 2026-11-21T09:00:00.000Z\nstopped the work loop: 3 failed attempts; moved to In Review",
  );

  answers = [{ body: { run: row({ outcome: "blocked", live: false, endedAt: "2026-11-21T09:00:00.000Z" }) } }];
  expect((await cli(["run", "fail", "CORE-1", "--error", "push denied", "--env"])).out).toBe(
    "blocked CORE-1 work attempt 1: blocked at 2026-11-21T09:00:00.000Z",
  );

  answers = [
    {
      body: {
        runs: [
          row(),
          row({
            attempt: 1,
            outcome: "failed",
            live: false,
            error: "tests failed\nat x",
            endedAt: "2026-11-21T08:00:00.000Z",
          }),
          row({ live: false }),
          row({ outcome: "blocked", live: false, error: "push denied", endedAt: "2026-11-21T07:00:00.000Z" }),
        ],
        criteria: [],
      },
    },
  ];
  expect((await cli(["runs", "CORE-1"])).out).toBe(
    "#1  work  live     bot@x.dev  2026-11-21 10:00\n#1  work  failed   bot@x.dev  2026-11-21 08:00  tests failed\n#1  work  expired  bot@x.dev  2026-11-21 10:00\n#1  work  blocked  bot@x.dev  2026-11-21 07:00  push denied",
  );
  expect(seen.at(-1)!.url).toBe(path);

  // Done when: the criteria numbered, the evidence under the run that gave it, the comment said.
  const proof = [
    { criterion: "tests pass", evidence: "CI run 12" },
    { criterion: "docs\nupdated", evidence: "docs/x.md" },
  ];
  answers = [
    {
      body: {
        runs: [
          row({ outcome: "done", live: false, note: "PR #3", evidence: proof, endedAt: "2026-11-21T09:00:00.000Z" }),
        ],
        criteria: ["tests pass", "docs updated"],
      },
    },
  ];
  expect((await cli(["runs", "CORE-1"])).out).toBe(
    "#1  work  done  bot@x.dev  2026-11-21 09:00  PR #3\n    1. tests pass — CI run 12\n    2. docs updated — docs/x.md",
  );
  answers = [{ body: { runs: [], criteria: ["tests pass", "docs updated"] } }];
  expect((await cli(["run", "criteria", "CORE-1"])).out).toBe("1. tests pass\n2. docs updated");
  answers = [{ body: { runs: [], criteria: [] } }];
  expect((await cli(["run", "criteria", "CORE-1"])).out).toBe("no Done when list: complete needs no evidence");
  answers = [{ body: { runs: [], criteria: ["a"], moreCriteria: 3 } }];
  expect((await cli(["run", "criteria", "CORE-1"])).out).toBe(
    "1. a\nand 3 more: complete refuses a list this long; shorten it",
  );
  answers = [{ body: { runs: [row()], more: true, criteria: [] } }];
  expect((await cli(["runs", "CORE-1"])).out).toMatch(/\nthe newest 1; older runs are not listed$/);
  answers = [
    {
      body: {
        run: row({ outcome: "done", live: false, evidence: proof, endedAt: "2026-11-21T09:00:00.000Z" }),
        comment: { written: true },
      },
    },
  ];
  expect((await cli(["run", "complete", "CORE-1", "--evidence", "a", "--evidence", "b"])).out).toBe(
    "completed CORE-1 work attempt 1: done at 2026-11-21T09:00:00.000Z\ncommented the evidence for 2 criteria",
  );
  // Done work: where the issue went, or why it stayed (RSVA-638).
  answers = [
    {
      body: {
        run: row({ outcome: "done", live: false, endedAt: "2026-11-21T09:00:00.000Z" }),
        review: { movedTo: "In Review", moved: true },
      },
    },
  ];
  expect((await cli(["run", "complete", "CORE-1"])).out).toBe(
    "completed CORE-1 work attempt 1: done at 2026-11-21T09:00:00.000Z\nCORE-1 now in In Review",
  );
  answers = [
    {
      body: {
        run: row({ outcome: "done", live: false, endedAt: "2026-11-21T09:00:00.000Z" }),
        review: { movedTo: "In Review", moved: false, refused: "people set this state" },
      },
    },
  ];
  expect((await cli(["run", "complete", "CORE-1"])).out).toMatch(
    /\nCORE-1 stays where it was: the move to In Review was refused: people set this state$/,
  );

  seen.length = 0;
  for (const argv of [
    ["run", "fail", "CORE-1"],
    ["run", "claim", "CORE-1", "--lease", "1d"],
    ["run", "renew", "CORE-1", "--lease", "0"],
    ["run", "complete", "CORE-1", "--evidence", "-", "--evidence", "-"],
  ])
    expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  expect(seen.length).toBe(0);
});

test("answers come compressed: the CLI asks for brotli and reads it", async () => {
  const list = { total: 1, issues: [{ ...row, title: "Compressed ".repeat(200) }] };
  answers = [{ raw: brotliCompressSync(JSON.stringify(list)), headers: { "content-encoding": "br" } }];
  const r = await cli(["issues", "--json"]);
  expect(acceptEncoding).toBe("br, gzip");
  expect(JSON.parse(r.out)).toStrictEqual(list);
});

test("a bug in the CLI is thrown with its stack, not printed as a failure of the network", async () => {
  answers = [{ body: { total: 1, issues: "not a list" } }];
  await expect(cli(["issues"])).rejects.toThrow(TypeError);
});

test("an issue whose state is not found reads as ?", async () => {
  const lost = { total: 1, issues: [{ ...row, state: null, stateGroup: null }] };
  answers = [{ body: lost }, { body: lost }];
  expect((await cli(["issues"])).out).toBe("CORE-1  ?  high  Sprint  First [bug]\n1 issue");
  expect(seenText((await cli(["issues"], "", person)).out)).toMatch(/^○ \? 1\n/);
});

test("show: a deleted or archived issue says so", async () => {
  answers = [
    page(),
    { body: { ...described("").body, deletedAt: "2026-11-01T10:00:00.000Z" } },
    page(),
    { body: { ...described("").body, archivedAt: "2026-10-20 08:00:00+00", deletedAt: null } },
  ];
  expect((await cli(["show", "CORE-1"])).out.split("\n")[1]).toBe("In Review · high · Sprint · deleted 2026-11-01");
  expect(seenText((await cli(["show", "CORE-1"], "", person)).out).split("\n")[1]).toBe(
    "○ In Review · high · Sprint · archived 2026-10-20",
  );
});

test("comments: a reply under its comment, a handle to answer by, the page before by --until", async () => {
  const page = {
    comments: [
      {
        id: commentId(1),
        parentId: null,
        author: "a@x.dev",
        body: "Question?",
        createdAt: "2026-10-30 02:07:52.1+00",
        editedAt: null,
      },
      {
        id: commentId(2),
        parentId: null,
        author: "b@x.dev",
        body: "Other",
        createdAt: "2026-10-30 02:30:00+00",
        editedAt: "2026-10-30 02:31:00+00",
      },
      {
        id: commentId(3),
        parentId: commentId(1),
        author: "b@x.dev",
        body: "Answer\nin two lines",
        createdAt: "2026-10-30 03:00:00+00",
        editedAt: null,
      },
      {
        id: commentId(4),
        parentId: commentId(9),
        author: "a@x.dev",
        body: "To an older one",
        createdAt: "2026-10-30 04:00:00+00",
        editedAt: null,
      },
    ],
    older: "2026-10-29 10:00:00.5+00",
  };
  answers = [{ body: page }, { body: page }];
  const r = await cli(["comments", "core-1", "--until", "2026-10-31 00:00:00+00"]);
  expect(new URL(seen[0]!.url, url).searchParams.get("until")).toBe("2026-10-31 00:00:00+00");
  expect(r.out).toBe(
    [
      "a@x.dev, 2026-10-30 02:07 · 000001",
      "  Question?",
      "",
      "  ↳ b@x.dev, 2026-10-30 03:00 · 000003",
      "    Answer",
      "    in two lines",
      "",
      "b@x.dev, 2026-10-30 02:30 · 000002 · edited",
      "  Other",
      "",
      "↳ a@x.dev, 2026-10-30 04:00 · 000004",
      "  To an older one",
      "",
      "older: rsva comments CORE-1 --until '2026-10-29 10:00:00.5+00'",
    ].join("\n"),
  );
  expect(
    seenText((await cli(["comments", "CORE-1"], "", person)).out).startsWith(
      `a@x.dev ${localMinute(page.comments[0]!.createdAt)} · 000001\n`,
    ),
    "a person reads their own clock",
  ).toBeTruthy();
});

test("comment --reply-to: a full id goes as it is, a handle is found on the newest page", async () => {
  const id = commentId(0xc0ffe);
  answers = [{ status: 201, body: { ok: true } }];
  await cli(["comment", "CORE-1", "Yes", "--reply-to", id]);
  expect([seen.length, seen[0]!.body]).toStrictEqual([1, { body: "Yes", parentId: id }]);
  seen.length = 0;
  const page = {
    comments: [
      { id, author: null, body: "Q", createdAt: "x" },
      { id: commentId(0xaaa), author: null, body: "R", createdAt: "x" },
    ],
    older: null,
  };
  answers = [
    { path: "/comments", body: page },
    { status: 201, body: { ok: true } },
  ];
  expect((await cli(["comment", "CORE-1", "Yes", "--reply-to", "0C0FFE"])).out).toBe("commented on CORE-1");
  expect(seen.map((s) => [s.method, s.body])).toStrictEqual([
    ["GET", undefined],
    ["POST", { body: "Yes", parentId: id }],
  ]);
  seen.length = 0;
  answers = [{ body: page }];
  expect((await cli(["comment", "CORE-1", "Yes", "--reply-to", "123456"])).code).toBe(2);
  expect(
    seen.map((s) => s.method),
    "nothing is posted",
  ).toStrictEqual(["GET"]);
});

test("unlink: by the address show prints, or by the id", async () => {
  const link = { id: "0192a1b2-0000-7000-8000-00000000111a", url: "https://x.dev/a", title: "" };
  answers = [{ body: { ...described("").body, links: [link] } }, { body: { ok: true } }];
  expect((await cli(["unlink", "core-1", "https://x.dev/a"])).out).toBe("unlinked CORE-1");
  expect(seen.map((s) => `${s.method} ${s.url}`)).toStrictEqual([
    "GET /api/v1/workspaces/acme/issues/CORE-1",
    `DELETE /api/v1/workspaces/acme/issues/CORE-1/links/${link.id}`,
  ]);
  seen.length = 0;
  answers = [{ body: { ok: true } }];
  await cli(["unlink", "CORE-1", link.id]);
  expect(
    seen.map((s) => s.method),
    "an id needs no lookup",
  ).toStrictEqual(["DELETE"]);
  seen.length = 0;
  answers = [
    { body: { ...described("").body, links: [link, { ...link, id: "0192a1b2-0000-7000-8000-00000000111b" }] } },
    { body: { ...described("").body, links: [] } },
  ];
  expect((await cli(["unlink", "CORE-1", "https://x.dev/a"])).code, "two links to one address").toBe(2);
  expect((await cli(["unlink", "CORE-1", "https://x.dev/b"])).code, "no such link").toBe(2);
  expect(seen.map((s) => s.method)).toStrictEqual(["GET", "GET"]);
});

test("refused before a request: --limit out of range, a change with nothing in it, --json where there is no answer", async () => {
  const calls = [
    ["issues", "--limit", "0"],
    ["issues", "--limit", "501"],
    ["my", "--limit", "ten"],
    ["update", "CORE-1"],
    ["cycle", "update", "C1", "-p", "CORE"],
    ["open", "CORE-1", "--json"],
    ["edit", "CORE-1", "--json"],
    ["completion", "zsh", "--json"],
    ["help", "--json"],
    ["api", "GET", "/issues", "--json"],
  ];
  for (const argv of calls) expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  expect(seen.length).toBe(0);
});

test("a list at the API's most says to narrow the query; cycle show has no --limit to suggest", async () => {
  const many = { total: 900, issues: Array.from({ length: 500 }, (_, n) => ({ ...row, key: `CORE-${n + 1}` })) };
  answers = [{ body: many }];
  expect(seenText((await cli(["issues", "--limit", "500"], "", person)).out)).toMatch(
    /\n500 of 900 · 500 at most: narrow the query$/,
  );
  const cycle = {
    name: "S",
    short: "C1",
    status: "active",
    startDate: null,
    endDate: null,
    description: "",
    lead: null,
    issues: 900,
    done: 0,
    open: 900,
  };
  answers = [
    { path: "/cycles/", body: cycle },
    { path: "/issues", body: { total: 900, issues: [row] } },
  ];
  expect(seenText((await cli(["cycle", "show", "C1", "-p", "CORE"], "", person)).out)).toMatch(/\n1 of 900$/);
});

test("help, completion and open need no server: a RSVA_URL the token may not go to does not stop them", async () => {
  expect((await cli(["completion", "zsh"], "", { env: { RSVA_URL: "not a url" } })).code).toBe(0);
  expect((await cli(["help"], "", { env: { RSVA_URL: "not a url" } })).code).toBe(0);
  expect((await cli(["open", "CORE-1"], "", { env: { RSVA_URL: "http://plan.example.com" } })).out).toBe(
    "http://plan.example.com/acme/browse/CORE-1",
  );
  expect(seen.length).toBe(0);
});

test("without RSVA_WS the workspace is the token's own, asked once a run", async () => {
  answers = [{ path: "/sync/workspaces", body: [{ slug: "beta" }] }, { body: { total: 0, issues: [] } }];
  expect((await cli(["issues"], "", { env: { RSVA_WS: "" } })).code).toBe(0);
  expect(seen.map((s) => `${s.method} ${s.url} ${s.auth}`)).toStrictEqual([
    "GET /sync/workspaces Bearer rsva_secret",
    "GET /api/v1/workspaces/beta/issues Bearer rsva_secret",
  ]);
  seen.length = 0;
  answers = [{ path: "/sync/workspaces", body: [{ slug: "beta" }] }];
  expect((await cli(["open", "CORE-1"], "", { env: { RSVA_WS: "" } })).out).toBe(`${url}/beta/browse/CORE-1`);
  answers = [{ path: "/sync/workspaces", body: [] }];
  const none = await cli(["issues"], "", { env: { RSVA_WS: "" } });
  expect([none.code, none.err]).toStrictEqual([2, "rsva: the token opens no workspace: set RSVA_WS"]);
  answers = [{ path: "/sync/workspaces", body: [{ slug: "beta" }, { slug: "gamma" }] }];
  const several = await cli(["issues"], "", { env: { RSVA_WS: "" } });
  expect([several.code, several.err]).toStrictEqual([2, "rsva: several workspaces: set RSVA_WS"]);
});

test("login: the code from Settings › Security for a session in the Keychain, unsigned; logout ends it there and here", async () => {
  const kept: string[] = [];
  const keychain = {
    read: async () => null,
    write: async (service: string, account: string, secret: string) =>
      void kept.push(`${service} ${account} ${secret}`),
    remove: async (service: string) => (kept.push(`- ${service}`), true),
  };
  const session = {
    session: "sess_secret",
    expiresAt: "2027-11-06T00:00:00.000Z",
    user: { id: "u1", email: "ann@example.com", name: "Ann" },
  };
  answers = [{ path: "/auth/terminal", body: session }];
  const piped = await cli(["login"], "code_from_page\n", { keychain });
  expect([piped.code, piped.out]).toStrictEqual([
    0,
    "Signed in as ann@example.com: rsva tui opens every workspace you are in.",
  ]);
  expect(seen.map((s) => [s.method, s.url, s.auth, s.body])).toStrictEqual([
    ["POST", "/auth/terminal", undefined, { code: "code_from_page" }],
  ]);
  // The item before goes first: the Keychain would keep two accounts under one service and hand out the first.
  expect(kept).toStrictEqual(["- rsva-session", "rsva-session ann@example.com sess_secret"]);

  // Over an earlier login: that session is ended on the server and its copies here before its item goes, not left live.
  seen.length = 0;
  kept.length = 0;
  const removed: string[] = [];
  answers = [
    { path: "/auth/terminal", body: session },
    { path: "/auth/sign-out", status: 204 },
  ];
  const again = await cli(["login"], "code\n", {
    keychain: { ...keychain, read: async () => "sess_before" },
    copies: async (a) => void removed.push(a),
  });
  expect(again.code).toBe(0);
  expect(seen.map((s) => `${s.method} ${s.url} ${s.auth}`)).toStrictEqual([
    "POST /auth/terminal undefined",
    "POST /auth/sign-out Session sess_before",
  ]);
  expect([removed, kept]).toStrictEqual([
    ["Session sess_before"],
    ["- rsva-session", "rsva-session ann@example.com sess_secret"],
  ]);

  // A session the Keychain did not keep is ended on the server again, not left live with nothing holding it.
  seen.length = 0;
  answers = [
    { path: "/auth/terminal", body: session },
    { path: "/auth/sign-out", status: 204 },
  ];
  const unkept = await cli(["login"], "code\n", {
    keychain: {
      ...keychain,
      write: async () => Promise.reject(new Error("keychain: could not keep the secret under rsva-session")),
    },
  });
  expect([unkept.code, unkept.err]).toStrictEqual([
    2,
    "rsva: keychain: could not keep the secret under rsva-session; the session was ended again",
  ]);
  expect(seen.map((s) => `${s.method} ${s.url} ${s.auth}`)).toStrictEqual([
    "POST /auth/terminal undefined",
    "POST /auth/sign-out Session sess_secret",
  ]);

  // At a terminal: the page opens and the code is asked for.
  seen.length = 0;
  const opened: string[] = [];
  const prompts: string[] = [];
  answers = [{ path: "/auth/terminal", body: session }];
  const asked = await cli(["login"], "", {
    keychain,
    open: async (u) => (opened.push(u), true),
    ask: async (p) => (prompts.push(p), " pasted "),
  });
  expect(asked.code).toBe(0);
  expect([opened, prompts, seen[0]!.body]).toStrictEqual([
    [`${url}/settings/security`],
    ["Code: "],
    { code: "pasted" },
  ]);

  answers = [{ path: "/auth/terminal", status: 400, body: { message: "This code no longer works" } }];
  expect(await cli(["login"], "old", { keychain }).then((r) => [r.code, r.err])).toStrictEqual([
    1,
    "rsva: This code no longer works",
  ]);
  expect((await cli(["login"], "", { keychain })).code).toBe(2);
  expect((await cli(["login"], "code")).code, "no Keychain, no login").toBe(2);

  seen.length = 0;
  kept.length = 0;
  answers = [{ path: "/auth/sign-out", status: 204 }];
  removed.length = 0;
  const out = await cli(["logout"], "", {
    keychain,
    copies: async (a) => void removed.push(a),
    env: { RSVA_SESSION: "sess_secret" },
  });
  expect([out.code, out.out, kept]).toStrictEqual([0, "Signed out.", ["- rsva-session"]]);
  expect(seen.map((s) => `${s.method} ${s.url} ${s.auth}`)).toStrictEqual(["POST /auth/sign-out Session sess_secret"]);
  // The TUI's copies made with the session go too (copies.ts).
  expect(removed).toStrictEqual(["Session sess_secret"]);
  // Ended on the server already: forgotten here all the same.
  answers = [{ path: "/auth/sign-out", status: 401, body: { message: "sign in first" } }];
  expect((await cli(["logout"], "", { keychain, env: { RSVA_SESSION: "sess_secret" } })).code).toBe(0);
});

test("a session goes to https or this machine only, and a sign-in too", async () => {
  const keychain = { read: async () => null, write: async () => {}, remove: async () => true };
  const r = await cli(["login"], "code", { keychain, env: { RSVA_URL: "http://plan.example.com" } });
  expect([r.code, r.err, seen.length]).toStrictEqual([2, "rsva: RSVA_URL: https only, got http://plan.example.com", 0]);
});

test("help: one command, a group, or all", async () => {
  expect((await cli(["help", "show"])).out).toBe(
    "  show <key>\n      one issue with its description and the newest page of its comments; a deleted or archived one says so",
  );
  expect((await cli(["show", "--help"])).out).toBe((await cli(["help", "show"])).out);
  expect((await cli(["help", "cycle"])).out).toMatch(/^ {2}cycle show <cycle> \[-p KEY\]\n/);
  expect((await cli(["help", "cycle", "complete"])).out).toBe((await cli(["cycle", "complete", "-h"])).out);
  expect((await cli(["help"])).out).toBe((await cli([])).out);
  expect((await cli(["help", "nope"])).code).toBe(2);
  expect((await cli(["help", "show", "extra"])).code).toBe(2);
});

test("--json: one line for a pipe or an agent, indented for a person", async () => {
  const data = { total: 0, issues: [] };
  answers = [{ body: data }, { body: data }];
  expect((await cli(["issues", "--json"])).out).toBe('{"total":0,"issues":[]}');
  expect((await cli(["issues", "--json"], "", person)).out).toBe(JSON.stringify(data, null, 2));
});

test("a GET the server is too busy for is asked once more after its short wait; a write is not, nor a long wait", async () => {
  const busy = (message: string, wait = "0", status = 503): Answer => ({
    status,
    body: { error: "unavailable", message },
    headers: { "retry-after": wait },
  });
  answers = [busy("busy"), { body: { total: 0, issues: [] } }];
  expect((await cli(["issues"])).code).toBe(0);
  expect(seen.length).toBe(2);
  seen.length = 0;
  answers = [busy("busy"), busy("still busy")];
  expect((await cli(["issues"])).err).toBe("rsva: still busy (retry after 0 s)");
  expect(seen.length, "once, not again").toBe(2);
  seen.length = 0;
  answers = [busy("busy"), busy("too many", "60", 429)];
  expect((await cli(["comment", "CORE-1", "Hi"])).code).toBe(1);
  expect((await cli(["issues"])).code).toBe(1);
  expect(seen.length, "neither the write nor the long wait is asked again").toBe(2);
});

test("api: any call, the query as name=value, a JSON body or - for stdin, the answer as JSON", async () => {
  answers = [
    { body: { total: 0, issues: [] } },
    { status: 201, body: { ok: true, key: "CORE-9" } },
    { body: { ok: true } },
    { status: 204 },
  ];
  expect((await cli(["api", "get", "/issues", "project=CORE", 'q=state:"In Review"'])).out).toBe(
    '{"total":0,"issues":[]}',
  );
  expect(new URL(seen[0]!.url, url).searchParams.get("q")).toBe('state:"In Review"');
  expect((await cli(["api", "POST", "/issues", '{"project":"CORE","title":"a=b"}'])).out).toBe(
    '{"ok":true,"key":"CORE-9"}',
  );
  expect([seen[1]!.method, seen[1]!.body]).toStrictEqual(["POST", { project: "CORE", title: "a=b" }]);
  await cli(["api", "PATCH", "/cycles/C1?project=CORE", "-"], '{"name":"N"}');
  expect([seen[2]!.url, seen[2]!.body]).toStrictEqual([
    "/api/v1/workspaces/acme/cycles/C1?project=CORE",
    { name: "N" },
  ]);
  expect((await cli(["api", "DELETE", "/tokens/x"])).out).toBe("");
  for (const argv of [
    ["api", "FETCH", "/issues"],
    ["api", "GET", "issues"],
    ["api", "POST", "/issues", "{nope"],
    ["api", "POST", "/issues", "{}", "[]"],
  ])
    expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  expect(seen.length).toBe(4);
});

test("a person's Markdown: a mention reads as the name, a link and a file open, code keeps its brackets", async () => {
  answers = [
    page(),
    described(
      "Ask [@Robin](mention:01a19ea4-5caf-7756-9c27-3f2872c0f875) about [the spec](https://x.dev/spec)\n![shot](/files/acme/ab12) and `[not](a link)`",
    ),
    page(),
    described("Ask [@Robin](mention:01a1)"),
  ];
  const { out } = await cli(["show", "CORE-1"], "", person);
  expect(card(seenText(out)).split("\n").slice(-2).join("\n")).toBe(
    "Ask @Robin about the spec\nimage shot and [not](a link)",
  );
  expect(out.includes(`${E}]8;;https://x.dev/spec${E}\\`)).toBeTruthy();
  expect(out.includes(`${E}]8;;${url}/files/acme/ab12${E}\\`), "a file of the server opens there").toBeTruthy();
  expect(!out.includes("mention:")).toBeTruthy();
  expect(
    card((await cli(["show", "CORE-1"])).out).endsWith("Ask [@Robin](mention:01a1)"),
    "plain text keeps the Markdown as written",
  ).toBeTruthy();
  // The TUI's reading (@rsva/terminal/markdown, RSVA-421): emphasis, escapes and addresses, quotes and fences.
  answers = [page(), described("_it_ ~~gone~~ \\*not\\* see https://x.dev/a.\n> said\n~~~\n**raw**\n~~~")];
  const rich = (await cli(["show", "CORE-1"], "", person)).out;
  expect(card(seenText(rich)).split("\n").slice(-5).join("\n")).toBe(
    "it gone *not* see https://x.dev/a.\n│ said\n~~~\n**raw**\n~~~",
  );
  expect(rich.includes(`${E}[3mit${E}[23m`) && rich.includes(`${E}[9mgone${E}[29m`), "italic and struck").toBeTruthy();
  expect(rich.includes(`${E}]8;;https://x.dev/a${E}\\`), "an address opens").toBeTruthy();
});

test("completion's fixed values are the packages' own, and the query takes every one", () => {
  expect<unknown>([...PRIORITY_WORDS].sort()).toStrictEqual(Object.values(PRIORITY_KEYWORDS).sort());
  expect([...ORDER_WORDS].sort()).toStrictEqual(ORDER_BY_OPTIONS.map((o) => o.value).sort());
  expect([...RELATION_WORDS]).toStrictEqual([...schema.RELATION_TYPES]);
  expect([...RUN_STAGES]).toStrictEqual([...schema.RUN_STAGES]);
  expect([...QUERY_VALUES.updated!]).toStrictEqual([...DATE_PRESETS]);
  expect([...QUERY_VALUES.order!]).toStrictEqual(Object.values(QUERY_ORDER_WORDS));
  const ctx = {
    states: new Map(),
    labels: new Map(),
    users: new Map(),
    me: null,
    issueKey: () => "",
    today: "2026-11-04",
  } as QueryContext;
  for (const [k, values] of Object.entries(QUERY_VALUES))
    for (const v of values) expect(parseQuery(`${k}:${formatValue(v)}`, ctx).errors, `${k}:${v}`).toStrictEqual([]);
  expect(parseQuery("is:nope", ctx).errors, "the check can fail").not.toStrictEqual([]);
});

/** No zsh on this machine skips the test instead of failing it. */
const noZsh = spawnSync("zsh", ["-f", "-c", ":"]).error !== undefined;

test.skipIf(noZsh)("completion zsh offers what fits where the cursor is", async () => {
  const { out } = await cli(["completion", "zsh"]);
  const sh = (w: string) => `'${w.replaceAll("'", "'\\''")}'`;
  // compadd, compset and _describe work only inside a completion widget: these print what they are given instead.
  const fakes = `compdef() { :; }
compadd() { local -a w; while (( $# )); do case $1 in (-S) shift 2 ;; (-a) w+=(\${(P)2}); shift 2 ;; (--) shift; w+=("$@"); break ;; (*) w+=("$1"); shift ;; esac; done; print -r -- "$IPREFIX|\${(j: :)w}"; }
_describe() { local -a w; local name=\${@[-1]}; w=(\${(P)name}); print -r -- "describe|\${(j: :)\${(@)w%%:*}}"; }
compset() { [[ $1 == -P ]] || return 1; local m=\${(M)PREFIX##$~2}; [[ -n $m ]] || return 1; IPREFIX+=$m; PREFIX=\${PREFIX#$m}; }
probe() { words=("$@"); CURRENT=$#; PREFIX=$words[CURRENT]; IPREFIX=; _rsva; print -r -- "--"; }`;
  const keys = QUERY_WORDS.map((w) => `${w}:`).join(" ");
  const cases: [string[], string][] = [
    [
      [""],
      "describe|issues my show open edit create update move archive delete restore comments comment uncomment link unlink attach detach relate unrelate inbox run runs ask decisions rules cycles cycle projects project states state labels label members views workspace tui login logout completion api help",
    ],
    [["relate", "CORE-1", ""], "|blockedBy blocks related duplicateOf duplicates"],
    [["issues", "--order", ""], "|updatedAt createdAt priority dueDate startDate manual"],
    [["update", "CORE-1", "--priority", ""], "|urgent high medium low none"],
    [["create", "x", "-p", ""], ""],
    [["issues", "is:"], "is:|blocked blocking duplicate ready"],
    [["run", ""], "describe|claim renew complete fail criteria"],
    [["run", "claim", "CORE-1", "--stage", ""], "|triage work verify"],
    [["run", "fail", "CORE-1", "--"], "|--error --note --env --help -h --plain --color --json"],
    [["my", "-group:completed,c"], "-group:completed,|backlog unstarted started completed cancelled"],
    [["issues", "-la"], `-|${keys}`],
    [["issues", "-p", "PLNR", "st"], `|${keys}`],
    [["cycle", ""], "describe|show create update complete delete"],
    [["cycle", "complete", "C1", "--move-to", ""], "|next none"],
    // A state goes there, and Tab asks nothing of the server: nothing to offer (RSVA-241).
    [["state", "delete", "Done", "--move-to", ""], ""],
    [["label", ""], "describe|create update delete"],
    [["state", "create", "Review", "--group", ""], "|backlog unstarted started completed cancelled"],
    [["cycle", "show", "--"], "|--project -p --help -h --plain --color --json"],
    [["inbox", ""], "|read unread archive"],
    [
      ["help", ""],
      "|issues my show open edit create update move archive delete restore comments comment uncomment link unlink attach detach relate unrelate inbox run runs ask decisions rules cycles cycle projects project states state labels label members views workspace tui login logout completion api help",
    ],
  ];
  const script = [fakes, out, ...cases.map(([w]) => `probe rsva ${w.map(sh).join(" ")}`)].join("\n");
  const zsh = spawnSync("zsh", ["-f"], { input: script });
  expect(zsh.stderr.toString()).toBe("");
  const got = zsh.stdout
    .toString()
    .split("--\n")
    .slice(0, -1)
    .map((s) => s.trimEnd());
  expect(got).toStrictEqual(cases.map(([, want]) => want));
});

test("bin/rsva.js, run as people run it (its #! line: Bun), starts the CLI", async () => {
  const env = { ...process.env, RSVA_URL: url, RSVA_WS: "acme", RSVA_TOKEN: "rsva_secret" };
  const bin = new URL("../bin/rsva.js", import.meta.url).pathname;
  expect((await promisify(execFile)(bin, ["help"], { env })).stdout.trimEnd()).toBe((await cli(["help"])).out);
  answers = [{ body: { total: 0, issues: [] } }];
  const api = await promisify(execFile)(bin, ["api", "GET", "/issues", "project=CORE"], { env });
  expect(api.stdout).toBe('{"total":0,"issues":[]}\n');
  expect(seen.at(-1)!.url).toBe("/api/v1/workspaces/acme/issues?project=CORE");
});

test("the compiled binary (bun run binary) answers as the launcher does, and starts the TUI from its folder", async () => {
  // The package's own binary script, into the folder it builds to (the TUI is found two folders up from the binary, as
  // from src/main.ts), under a name of this run's.
  const cwd = new URL("..", import.meta.url).pathname;
  const name = `dist/rsva-test-${process.pid}`;
  const script = (JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) as { scripts: { binary: string } })
    .scripts.binary;
  expect(script).toMatch(/ --outfile dist\/rsva$/);
  const built = spawnSync("sh", ["-c", script.replace(/dist\/rsva$/, name)], { cwd });
  const bin = join(cwd, name);
  expect(built.status, built.stderr.toString()).toBe(0);
  try {
    const env = { ...process.env, RSVA_URL: url, RSVA_WS: "acme", RSVA_TOKEN: "rsva_secret" };
    expect((await promisify(execFile)(bin, ["help"], { env })).stdout.trimEnd()).toBe((await cli(["help"])).out);
    answers = [{ body: { total: 0, issues: [] } }];
    expect((await promisify(execFile)(bin, ["api", "GET", "/issues"], { env })).stdout).toBe(
      '{"total":0,"issues":[]}\n',
    );
    const tui = spawnSync(bin, ["tui", "nope"], { env });
    expect(tui.stderr.toString()).toBe("rsva tui: no command nope: dispatch, agents, or none for the screen\n");
    expect(tui.status).toBe(2);
  } finally {
    await rm(bin, { force: true });
  }
});

test("the command for the page before is built from the cleaned answer and quoted for the shell", async () => {
  const older = `2026-10-29 10:00'; rm -rf ~ #${E}]0;pwned${BEL}`;
  answers = [{ body: { comments: [], older } }, { body: { comments: [], older } }];
  const shown = (await cli(["comments", "CORE-1"], "", person)).out;
  expect(seenText(shown), "nothing of the answer drives the terminal").not.toMatch(new RegExp(`[${E}${BEL}]`));
  expect(
    seenText(shown).endsWith(`older: rsva comments CORE-1 --until '2026-10-29 10:00'\\''; rm -rf ~ #]0;pwned'`),
  ).toBeTruthy();
  expect(
    (await cli(["comments", "CORE-1"])).out.endsWith(`--until '2026-10-29 10:00'\\''; rm -rf ~ #]0;pwned'`),
  ).toBeTruthy();
});

test("settings: the workspace, members, views, projects, states and labels as columns; a project with its states and labels", async () => {
  answers = [
    {
      body: {
        slug: "acme",
        name: "Acme",
        color: null,
        me: { email: "bot@x.dev", name: "Bot", kind: "agent", role: "member", scope: "write" },
      },
    },
  ];
  expect((await cli(["workspace", "show"])).out).toBe("Acme  acme\nbot@x.dev  member · agent · write token");
  // What the token may change now (PLNR-271); a read token says it changes nothing.
  answers = [
    {
      body: {
        slug: "acme",
        name: "Acme",
        color: null,
        memberRights: ["labels.write"],
        me: {
          email: "bot@x.dev",
          name: "Bot",
          kind: "agent",
          role: "member",
          scope: "custom",
          grants: ["issues.write", "labels.write"],
        },
      },
    },
  ];
  expect((await cli(["workspace", "show"])).out).toBe(
    "Acme  acme\nbot@x.dev  member · agent · custom token\nmay change  issues.write, labels.write\nmembers may also change  labels.write",
  );
  answers = [
    {
      body: {
        slug: "acme",
        name: "Acme",
        color: null,
        me: { email: "bot@x.dev", name: "Bot", kind: "agent", role: "member", scope: "read", grants: [] },
      },
    },
  ];
  expect((await cli(["workspace", "show"])).out).toBe(
    "Acme  acme\nbot@x.dev  member · agent · read token\nmay change  nothing, reads only",
  );
  answers = [
    {
      body: [
        { email: "a@x.dev", name: "Ann", kind: "human", role: "owner" },
        { email: "bot@x.dev", name: "Bot", kind: "agent", role: "member" },
      ],
    },
  ];
  expect((await cli(["members"])).out).toBe("a@x.dev    Ann  owner\nbot@x.dev  Bot  member  agent");
  answers = [{ body: [{ name: "Mine", query: "assignee:me", shared: false, mine: true }] }];
  expect((await cli(["views"])).out).toBe("Mine  mine  assignee:me");
  answers = [
    {
      body: [
        { key: "CORE", name: "Core", color: null, formerKeys: [], archivedAt: null },
        { key: "OLD", name: "Old", color: "teal", formerKeys: ["OL"], archivedAt: "2026-11-01" },
      ],
    },
  ];
  expect((await cli(["projects"])).out).toBe("CORE  Core\nOLD   Old   archived · was OL");
  const states = [
    { name: "Backlog", group: "backlog", default: true, issues: 3 },
    { name: "In Progress", group: "started", default: false, issues: 1 },
  ];
  answers = [{ body: states }];
  expect((await cli(["states", "-p", "core"])).out).toBe(
    "◌  Backlog      backlog  default  3 issues\n◐  In Progress  started           1 issue",
  );
  expect(seen.at(-1)!.url).toBe("/api/v1/workspaces/acme/states?project=core");
  const labels = [
    { name: "area", color: "#E5484D", parent: null, depth: 0, workspace: false, issues: 0 },
    { name: "ui", color: "#0090FF", parent: "area", depth: 1, workspace: false, issues: 2 },
    { name: "bug", color: "#46A758", parent: null, depth: 0, workspace: true, issues: 1 },
  ];
  answers = [{ body: labels }];
  expect((await cli(["labels", "-p", "CORE"])).out).toBe(
    "area  #E5484D             0 issues\n· ui  #0090FF             2 issues\nbug   #46A758  workspace  1 issue",
  );
  answers = [
    {
      body: {
        key: "CORE",
        name: "Core",
        color: "teal",
        formerKeys: [],
        archivedAt: null,
        rollover: true,
        states,
        labels: [],
      },
    },
  ];
  expect((await cli(["project", "show", "core"])).out).toBe(
    "CORE  Core\nteal · cycle rollover\n\nStates\n◌  Backlog      backlog  default  3 issues\n◐  In Progress  started           1 issue\n\nLabels\nno labels",
  );
  expect(seen.at(-1)!.url).toBe("/api/v1/workspaces/acme/projects/CORE");
});

test("settings writes: the method, the path and the body; a change with nothing in it is not sent", async () => {
  const cases: [string[], string, string, unknown][] = [
    [
      ["project", "create", "web", "Website", "--hue", "teal"],
      "POST",
      "/projects",
      { key: "web", name: "Website", color: "teal" },
    ],
    [
      ["project", "update", "web", "--key", "SITE", "--hue", "none"],
      "PATCH",
      "/projects/WEB",
      { key: "SITE", color: null },
    ],
    [["project", "archive", "web"], "PATCH", "/projects/WEB", { archived: true }],
    [["project", "unarchive", "web"], "PATCH", "/projects/WEB", { archived: false }],
    [["project", "update", "web", "--rollover", "on"], "PATCH", "/projects/WEB", { rollover: true }],
    [["project", "update", "web", "--rollover", "off"], "PATCH", "/projects/WEB", { rollover: false }],
    [
      ["state", "create", "In Review", "-p", "CORE", "--group", "started", "--after", "In Progress"],
      "POST",
      "/states",
      { project: "CORE", name: "In Review", group: "started", after: "In Progress" },
    ],
    [
      ["state", "update", "In Review", "-p", "CORE", "--name", "Review", "--default"],
      "PATCH",
      "/states/In%20Review?project=CORE",
      { name: "Review", default: true },
    ],
    [
      ["state", "delete", "Review", "-p", "CORE", "--move-to", "Todo"],
      "DELETE",
      "/states/Review?project=CORE&moveTo=Todo",
      undefined,
    ],
    [
      ["label", "create", "ui", "-p", "CORE", "--hue", "blue", "--parent", "area"],
      "POST",
      "/labels",
      { project: "CORE", name: "ui", color: "blue", parent: "area" },
    ],
    [["label", "update", "ui", "-p", "CORE", "--parent", "none"], "PATCH", "/labels/ui?project=CORE", { parent: null }],
    [["label", "delete", "ui", "-p", "CORE"], "DELETE", "/labels/ui?project=CORE", undefined],
    [["workspace", "update", "--name", "Acme"], "PATCH", "/workspace", { name: "Acme" }],
  ];
  for (const [argv, method, path, body] of cases) {
    answers = [{ body: { ok: true, key: "WEB", name: "ui", color: "#0090FF", moved: 0, removedFrom: 0 } }];
    const r = await cli(argv);
    expect(r.code, `${argv.join(" ")}: ${r.err}`).toBe(0);
    expect([seen.at(-1)!.method, seen.at(-1)!.url, seen.at(-1)!.body]).toStrictEqual([
      method,
      `/api/v1/workspaces/acme${path}`,
      body,
    ]);
  }
  answers = [{ status: 201, body: { ok: true, name: "area", color: "#E5484D" } }];
  expect((await cli(["label", "create", "area", "-p", "CORE"])).out, "the color the server chose").toBe(
    "created area #E5484D",
  );
  seen.length = 0;
  for (const argv of [
    ["state", "update", "Todo", "-p", "CORE"],
    ["state", "create", "X", "-p", "CORE"],
    ["workspace", "update"],
    ["project", "update", "web", "--rollover", "yes"],
  ])
    expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  expect(seen.length).toBe(0);
  answers = [{ status: 403, body: { error: "forbidden", message: "a member cannot change Label" } }];
  const refused = await cli(["label", "create", "x", "-p", "CORE"]);
  expect([refused.code, refused.err]).toStrictEqual([1, "rsva: a member cannot change Label"]);
});

test("comment --edit and uncomment by handle; attach uploads the bytes under their SHA-256, detach by name", async () => {
  const id = commentId(0xc0ffe);
  const page = { comments: [{ id, author: null, body: "Q", createdAt: "x" }], older: null };
  answers = [{ path: "/comments", body: page }, { body: { ok: true } }];
  expect((await cli(["comment", "CORE-1", "Better", "--edit", "0c0ffe"])).out).toBe("edited the comment on CORE-1");
  expect(seen.at(-1)!.url).toStrictEqual(`/api/v1/workspaces/acme/issues/CORE-1/comments/${id}`);
  expect([seen.at(-1)!.method, seen.at(-1)!.body]).toStrictEqual(["PATCH", { body: "Better" }]);
  expect((await cli(["comment", "CORE-1", "x", "--edit", id, "--reply-to", id])).code).toBe(2);
  answers = [{ body: { ok: true } }];
  expect((await cli(["uncomment", "CORE-1", id])).out).toBe("deleted the comment on CORE-1");
  expect([seen.at(-1)!.method, seen.at(-1)!.url]).toStrictEqual([
    "DELETE",
    `/api/v1/workspaces/acme/issues/CORE-1/comments/${id}`,
  ]);

  const dir = await mkdtemp(join(tmpdir(), "rsva-attach-"));
  const file = join(dir, "notes.md");
  await writeFile(file, "# Notes\n");
  const want = createHash("sha256").update("# Notes\n").digest("hex");
  seen.length = 0;
  answers = [
    { status: 201, body: { ok: true, sha256: want, size: 8, mime: "text/markdown" } },
    { status: 201, body: { ok: true } },
  ];
  expect((await cli(["attach", "core-1", file])).out).toBe("attached notes.md to CORE-1");
  const [put, post] = seen;
  expect([put!.method, put!.url, put!.type, String(put!.body)]).toStrictEqual([
    "PUT",
    `/files/acme/${want}`,
    "text/markdown",
    "# Notes\n",
  ]);
  expect([post!.method, post!.url, post!.body]).toStrictEqual([
    "POST",
    "/api/v1/workspaces/acme/issues/CORE-1/files",
    { sha256: want, name: "notes.md" },
  ]);
  expect((await cli(["attach", "CORE-1", join(dir, "missing.pdf")])).code).toBe(2);
  await rm(dir, { recursive: true });

  const fileRow = { id: "0192a1b2-0000-7000-8000-00000000222a", name: "notes.md", size: 8 };
  seen.length = 0;
  answers = [{ body: { ...described("").body, files: [fileRow] } }, { body: { ok: true } }];
  expect((await cli(["detach", "CORE-1", "notes.md"])).out).toBe("detached notes.md from CORE-1");
  expect(seen.map((s) => `${s.method} ${s.url}`)).toStrictEqual([
    "GET /api/v1/workspaces/acme/issues/CORE-1",
    `DELETE /api/v1/workspaces/acme/issues/CORE-1/files/${fileRow.id}`,
  ]);
});

test("ask: the question, the options with what they mean, the recommendation and its reason; a bad call is not sent", async () => {
  answers = [
    { status: 201, body: { decision: { id: "d1", key: "CORE-7", status: "open", answer: null }, runEnded: true } },
  ];
  const r = await cli([
    "ask",
    "core-7",
    "--question",
    "Which courier?",
    "--option",
    "Speedy — €6.40",
    "--option",
    "DHL",
    "--recommend",
    "1",
    "--why",
    "cheap",
    "--topic",
    "courier",
    "--evidence",
    "#77",
  ]);
  expect(r.code, r.err).toBe(0);
  expect(r.out).toMatch(/your run ended/);
  const { method, url, body } = seen.at(-1)!;
  expect([method, url]).toStrictEqual(["POST", "/api/v1/workspaces/acme/issues/CORE-7/decisions"]);
  expect(body).toStrictEqual({
    question: "Which courier?",
    options: [
      { label: "Speedy", detail: "€6.40", why: "cheap" },
      { label: "DHL", detail: "", why: "" },
    ],
    recommend: 1,
    evidence: ["#77"],
    topic: "courier",
  });
  seen.length = 0;
  for (const argv of [
    ["ask", "CORE-7", "--option", "A", "--option", "B", "--recommend", "1"],
    ["ask", "CORE-7", "--question", "Q", "--option", "A", "--recommend", "1"],
    ["ask", "CORE-7", "--question", "Q", "--option", "A", "--option", "B", "--recommend", "3"],
  ])
    expect((await cli(argv)).code, argv.join(" ")).not.toBe(0);
  expect(seen.length).toBe(0);
});
