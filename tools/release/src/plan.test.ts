import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { journalEntry, type ReleaseRecord } from "./journal.ts";
import {
  compareCounts,
  contextOf,
  formatPlan,
  lineDiff,
  parseCounts,
  parseStatus,
  planOf,
  protocolOf,
  riskyLines,
  type Counts,
  type Facts,
  type PerfState,
} from "./plan.ts";

const counts: Counts = { issues: 553, projects: 10, comments: 617, lastAction: 782, migrations: 18 };
const facts: Facts = {
  live: { tag: "aaaaaaaaa", previous: "bbbbbbbbb", healthy: true },
  sha: "cccccccccdddddd",
  change: { commits: ["One"], files: ["apps/web/src/a.ts"], migrations: [], schema: 18, protocol: null },
  forward: true,
  drift: [],
  perf: "ok",
};
const strict = { skipChecks: false, allowDiverged: false, allowDestructive: false };

test("parseStatus reads the tags and the health", () => {
  expect(parseStatus('tag 4257a1a61, previous 4ca3a7591\n{"ok":true}\n')).toStrictEqual({
    tag: "4257a1a61",
    previous: "4ca3a7591",
    healthy: true,
  });
  expect(parseStatus("tag 4257a1a61, previous none\n")).toStrictEqual({
    tag: "4257a1a61",
    previous: null,
    healthy: false,
  });
  expect(() => parseStatus("Connection refused")).toThrow(/unexpected/);
});

test("riskyLines finds what an older image cannot run against, and leaves additions alone", () => {
  const sql = `CREATE TABLE "a" (id int);\nALTER TABLE "b" ADD COLUMN "c" int;\nCREATE INDEX "i" ON "b" ("c");\nALTER TABLE "b" DROP COLUMN "d";\nALTER TABLE "b" RENAME COLUMN "e" TO "f";\nALTER TABLE "b" ALTER COLUMN "g" SET DATA TYPE text;\nDELETE FROM "h";`;
  expect(riskyLines(sql).length).toBe(4);
  expect(riskyLines(`ALTER TABLE "b" ADD COLUMN "dropped_at" int;`)).toStrictEqual([]);
});

test("contextOf follows the Dockerfile's COPY lines", () => {
  expect(contextOf("FROM node\nCOPY a/b.js a/c.js a/\nCOPY d d/\nCMD x")).toStrictEqual([
    "deploy/stand/Dockerfile",
    "a/b.js",
    "a/c.js",
    "d",
  ]);
});

// `docker buildx build -f deploy/stand/Dockerfile .` sends only what .dockerignore lets through (PLNR-287).
test(".dockerignore lets through exactly what the Dockerfile copies", () => {
  const root = new URL("../../../", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  const allowed = read(".dockerignore")
    .split("\n")
    .filter((l) => l.startsWith("!"))
    .map((l) => l.slice(1));
  expect(allowed).toStrictEqual(contextOf(read("deploy/stand/Dockerfile")).slice(1));
});

test("protocolOf reads the version", () => {
  expect(protocolOf("export const PROTOCOL_VERSION = 12;")).toBe(12);
  expect(protocolOf("nothing")).toBe(null);
});

test("lineDiff shows both sides", () => {
  expect(lineDiff("a\nb", "a\nc")).toStrictEqual(["- b", "+ c"]);
});

test("a plain release has no blockers", () => {
  expect(planOf(facts, strict).blockers).toStrictEqual([]);
});

test("the checks run unless skipped, and the plan's first line says which", () => {
  const first = (o = strict) => formatPlan(planOf(facts, o)).split("\n")[0];
  expect(planOf(facts, strict).checks).toBe(true);
  expect(first()).toBe("Live aaaaaaaaa -> ccccccccc (checks: bun run check and sync:browser before the build)");
  expect(planOf(facts, { ...strict, skipChecks: true }).checks).toBe(false);
  expect(first({ ...strict, skipChecks: true })).toBe("Live aaaaaaaaa -> ccccccccc (checks: none, --skip-checks)");
});

test("Perf is one line of the plan and never blocks", () => {
  const line = (perf: PerfState) => formatPlan(planOf({ ...facts, perf }, strict)).split("\n")[1];
  expect(line("ok")).toBe("Perf: ok");
  expect(line("running")).toBe("Perf: still running, not blocking");
  expect(line("none")).toBe("Perf: no run for this commit");
  expect(line({ failed: "https://run" })).toBe("Perf: failed, not blocking: https://run");
  expect(planOf({ ...facts, perf: { failed: "https://run" } }, strict).blockers).toStrictEqual([]);
});

test("a stale live tag, drift and a destructive migration each block", () => {
  const blockers = (f: Partial<Facts>, o = strict) => planOf({ ...facts, ...f }, o).blockers;
  expect(blockers({ forward: false })[0] as string).toMatch(/--allow-diverged/);
  expect(blockers({ forward: false }, { ...strict, allowDiverged: true })).toStrictEqual([]);
  expect(blockers({ change: null })[0] as string).toMatch(/not a commit known/);
  expect(blockers({ drift: [{ path: "deploy/stand/compose.yaml", lines: ["+ x"], put: false }] })[0] as string).toMatch(
    /compose\.yaml[\s\S]*by hand[\s\S]*\+ x/,
  );
  const risky = { ...facts.change!, migrations: [{ file: "0018_x.sql", risky: ["DROP TABLE a"] }] };
  expect(blockers({ change: risky })[0] as string).toMatch(/0018_x\.sql: DROP TABLE a/);
  expect(blockers({ change: risky }, { ...strict, allowDestructive: true })).toStrictEqual([]);
});

test("a host file still at the live commit's version is put by the release: a note with the diff, not a blocker", () => {
  const plan = planOf({ ...facts, drift: [{ path: "deploy/stand/compose.yaml", lines: ["+ x"], put: true }] }, strict);
  expect(plan.blockers).toStrictEqual([]);
  expect(formatPlan(plan)).toMatch(
    /Note: deploy\/stand\/compose\.yaml changed since the live tag: the release puts it[\s\S]*\+ x/,
  );
});

test("the plan says when nothing reaches the server, and names the protocol change", () => {
  const docs = { ...facts.change!, files: ["docs/a.md", "tools/release/src/cli.ts"], protocol: { from: 12, to: 13 } };
  const text = formatPlan(planOf({ ...facts, change: docs }, strict));
  expect(text).toMatch(/only restart/);
  expect(text).toMatch(/Protocol 12 -> 13/);
  expect(formatPlan(planOf(facts, strict))).not.toMatch(/only restart/);
});

test("parseCounts rejects what is not a row of five numbers", () => {
  expect(parseCounts("553|10|617|782|18\n")).toStrictEqual(counts);
  expect(() => parseCounts("553|10")).toThrow(/unexpected/);
  expect(() => parseCounts("ERROR: nope")).toThrow(/unexpected/);
});

test("compareCounts tells lost data from a row deleted meanwhile", () => {
  expect(compareCounts(counts, { ...counts, issues: 560 }, 18)).toStrictEqual({ failures: [], warnings: [] });
  expect(compareCounts(counts, { ...counts, comments: 616 }, 18)).toStrictEqual({
    failures: [],
    warnings: ["comments: 617 -> 616"],
  });
  expect(compareCounts(counts, { ...counts, issues: 100 }, 18).failures.length).toBe(1);
  expect(compareCounts(counts, { ...counts, lastAction: 700 }, 18).failures.length).toBe(1);
  expect(compareCounts(counts, counts, 19).failures).toStrictEqual(["migrations: 19 expected, 18 applied"]);
  expect(compareCounts(counts, { ...counts, migrations: 19 }, 19).failures).toStrictEqual([]);
  expect(
    compareCounts({ ...counts, migrations: 19 }, { ...counts, migrations: 19 }, 19).failures,
    "the repeat of a release that rolled back",
  ).toStrictEqual([]);
});

const record: ReleaseRecord = {
  outcome: "shipped",
  from: "aaaaaaaaa",
  to: "bbbbbbbbb",
  commits: ["One"],
  migrations: [],
  dump: null,
  files: [],
  counts,
  failures: [],
  warnings: [],
};
const at = new Date("2026-11-01T03:25:00Z");

test("journalEntry dates the line in Moscow time and names the way back", () => {
  const line = journalEntry(record, at);
  expect(
    line.startsWith("- 2026-11-01 06:25 MSK — **планировщик обновлён `aaaaaaaaa` → `bbbbbbbbb`**"),
    line,
  ).toBeTruthy();
  expect(line).toMatch(/Миграций нет/);
  expect(line).toMatch(/образ `rsva:aaaaaaaaa` на месте/);
});

test("journalEntry names each host file the release replaced, and its copy", () => {
  const line = journalEntry(
    { ...record, files: [{ path: "/opt/rsva/compose.yaml", backup: "/opt/rsva/compose.yaml.bak-20261103-bbbbbbbbb" }] },
    at,
  );
  expect(line).toMatch(
    /`\/opt\/rsva\/compose\.yaml` заменён на версию из репозитория, копия `\/opt\/rsva\/compose\.yaml\.bak-20261103-bbbbbbbbb`\./,
  );
});

test("journalEntry keeps what went wrong and where the dump is", () => {
  const line = journalEntry(
    {
      ...record,
      outcome: "left-failing",
      migrations: [{ file: "0018_x.sql", risky: [] }],
      dump: "/d.dump",
      failures: ["x"],
    },
    at,
  );
  expect(line).toMatch(/откат не запускался/);
  expect(line).toMatch(/`0018_x\.sql`, перед выкладкой дамп `\/d\.dump`/);
  expect(line).toMatch(/Проверка: x\./);
  expect(line).not.toMatch(/Откат:/);
});
