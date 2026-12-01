import { createHash } from "node:crypto";
import { beforeEach, expect, test } from "bun:test";
import type { Change, Counts, LiveState } from "./plan.ts";
import { release, rollback, status, type Host, type Options, type Ports, type Repo, type Site } from "./release.ts";

const SHA = "cccccccccdddddddddd";
const TAG = "ccccccccc";
const COMPOSE = "compose";
const counts: Counts = { issues: 10, projects: 2, comments: 5, lastAction: 100, migrations: 18 };
const plain: Change = { commits: ["One"], files: ["apps/web/a.ts"], migrations: [], schema: 18, protocol: null };
const withMigration: Change = { ...plain, migrations: [{ file: "0018_x.sql", risky: [] }], schema: 19 };
const defaults: Options = { dryRun: false, skipChecks: false, allowDiverged: false, allowDestructive: false };

/** The calls that change something, in order: the order is what these tests are about. */
let calls: string[];
let journal: string[];
let lines: string[];

beforeEach(() => {
  calls = [];
  journal = [];
  lines = [];
});

interface World {
  repo?: Partial<Repo>;
  host?: Partial<Host>;
  site?: Partial<Site>;
  confirm?: boolean;
  change?: Change | null;
}

const liveOf = (tag: string, previous: string | null = "bbbbbbbbb"): LiveState => ({ tag, previous, healthy: true });

function world(w: World = {}): Ports {
  const change = w.change === undefined ? plain : w.change;
  let running = "aaaaaaaaa";
  const repo: Repo = {
    fetchMain: async () => SHA,
    isAncestor: async () => true,
    fileAt: async () => COMPOSE,
    changes: async () => change,
    perfStatus: async () => "ok",
    build: async (_sha, _log, checks) => void calls.push(checks ? "build" : "build unchecked"),
    ...w.repo,
  };
  const host: Host = {
    status: async () => liveOf("aaaaaaaaa"),
    hasImage: async () => false,
    file: async () => COMPOSE,
    putFile: async (path) => void calls.push(`put ${path}`),
    lock: async () => {
      calls.push("lock");
      return { release: async () => void calls.push("unlock") };
    },
    dump: async () => {
      calls.push("dump");
      return "/d.dump";
    },
    counts: async () =>
      change?.migrations.length && calls.includes("switch") ? { ...counts, migrations: 19 } : counts,
    now: async () => "1000",
    switchTo: async (tag) => {
      calls.push("switch");
      running = tag;
      return true;
    },
    rollback: async () => {
      calls.push("rollback");
      return true;
    },
    runningImage: async () => `rsva:${running}`,
    bundle: async () => "index-a.js",
    errorsSince: async () => [],
    ...w.host,
  };
  const site: Site = {
    healthy: async () => true,
    bundle: async () => "index-a.js",
    brokenNeighbours: async () => [],
    ...w.site,
  };
  return {
    repo,
    host,
    site,
    log: (l) => void lines.push(l),
    confirm: async () => w.confirm ?? true,
    journal: async (entry) => {
      journal.push(entry);
      return "journal written";
    },
    sleep: async () => {},
    today: () => new Date("2026-11-01T03:25:00Z"),
  };
}

const output = () => lines.join("\n");
const SHIPPED = ["lock", "build", "switch", "unlock"];

test("a release builds, switches, writes the journal and lets go of the lock", async () => {
  expect(await release(world(), defaults)).toBe(0);
  expect(calls).toStrictEqual(SHIPPED);
  expect(journal[0] as string).toMatch(/планировщик обновлён/);
});

test("the live tag already on main: nothing happens", async () => {
  const code = await release(world({ host: { status: async () => liveOf(TAG) } }), defaults);
  expect(code).toBe(0);
  expect(calls).toStrictEqual([]);
  expect(output()).toMatch(/already live/);
});

test("a dry run shows the plan and changes nothing", async () => {
  expect(await release(world(), { ...defaults, dryRun: true })).toBe(0);
  expect(calls).toStrictEqual([]);
  expect(journal).toStrictEqual([]);
  expect(output()).toMatch(/Commits \(1\)/);
});

test("a dry run still reports blockers in its exit code", async () => {
  expect(await release(world({ repo: { isAncestor: async () => false } }), { ...defaults, dryRun: true })).toBe(1);
});

test("a blocker stops before the lock", async () => {
  expect(await release(world({ host: { file: async () => "other" } }), defaults)).toBe(1);
  expect(calls).toStrictEqual([]);
});

/** Main changed compose.yaml since the live tag; the host has the live tag's copy, or `host` once it is put. */
function composeChanged(host = COMPOSE, w: World = {}): Ports {
  const files = new Map<string, string>();
  return world({
    ...w,
    repo: { fileAt: async (ref, path) => (ref === SHA && path.endsWith("compose.yaml") ? "new" : COMPOSE), ...w.repo },
    host: {
      file: async (path) => files.get(path) ?? host,
      putFile: async (path, content, expected, backup) => {
        calls.push(`put ${path} ${backup}`);
        expect(expected, "replaced only while it is what the plan saw").toBe(
          createHash("sha256").update(host).digest("hex"),
        );
        files.set(path, content);
      },
      ...w.host,
    },
  });
}

test("a host file changed on main since the live tag is put after the build and the dump, before the switch", async () => {
  expect(await release(composeChanged(COMPOSE, { change: withMigration }), defaults)).toBe(0);
  expect(calls).toStrictEqual([
    "lock",
    "build",
    "dump",
    "put /opt/rsva/compose.yaml /opt/rsva/compose.yaml.bak-20261101-ccccccccc",
    "switch",
    "unlock",
  ]);
  expect(output()).toMatch(/Note: deploy\/stand\/compose\.yaml changed since the live tag/);
  expect(journal[0] as string).toMatch(
    /`\/opt\/rsva\/compose\.yaml` заменён на версию из репозитория, копия `\/opt\/rsva\/compose\.yaml\.bak-20261101-ccccccccc`/,
  );
});

test("a dry run shows the file it would put and puts nothing", async () => {
  expect(await release(composeChanged(), { ...defaults, dryRun: true })).toBe(0);
  expect(calls).toStrictEqual([]);
  expect(output()).toMatch(/the release puts it on the host[\s\S]*\+ new/);
});

test("a host file edited there by hand blocks: the release does not overwrite it", async () => {
  expect(await release(composeChanged("edited on the host"), defaults)).toBe(1);
  expect(calls).toStrictEqual([]);
  expect(output()).toMatch(/Blocked: deploy\/stand\/compose\.yaml on the host is neither/);
});

test("a host file that changed after the plan stops the release before the switch", async () => {
  const p = composeChanged(COMPOSE, {
    host: {
      putFile: async () => {
        throw new Error("changed on the host since the plan");
      },
    },
  });
  await expect(release(p, defaults)).rejects.toThrow(/since the plan/);
  expect(calls).toStrictEqual(["lock", "build", "unlock"]);
  expect(journal).toStrictEqual([]);
});

test("saying no stops before the lock", async () => {
  expect(await release(world({ confirm: false }), defaults)).toBe(1);
  expect(calls).toStrictEqual([]);
});

test("--skip-checks builds without the checks", async () => {
  expect(await release(world(), { ...defaults, skipChecks: true })).toBe(0);
  expect(calls).toStrictEqual(["lock", "build unchecked", "switch", "unlock"]);
});

test("another release holding the lock stops this one", async () => {
  expect(await release(world({ host: { lock: async () => null } }), defaults)).toBe(1);
  expect(calls).toStrictEqual([]);
  expect(output()).toMatch(/Another release/);
});

test("a live tag moved after the plan stops the release and frees the lock", async () => {
  const seen = [liveOf("aaaaaaaaa"), liveOf("eeeeeeeee")];
  let i = 0;
  expect(await release(world({ host: { status: async () => seen[i++] as LiveState } }), defaults)).toBe(1);
  expect(calls).toStrictEqual(["lock", "unlock"]);
});

test("an image already on the host is not built again", async () => {
  expect(await release(world({ host: { hasImage: async () => true } }), defaults)).toBe(0);
  expect(calls).toStrictEqual(["lock", "switch", "unlock"]);
});

test("a failed build leaves the live server alone and frees the lock", async () => {
  const failing = world({
    repo: {
      build: async () => {
        throw new Error("no");
      },
    },
  });
  await expect(release(failing, defaults)).rejects.toThrow(/no/);
  expect(calls).toStrictEqual(["lock", "unlock"]);
  expect(journal).toStrictEqual([]);
});

test("migrations: the dump comes after the build and before the switch", async () => {
  expect(await release(world({ change: withMigration }), defaults)).toBe(0);
  expect(calls).toStrictEqual(["lock", "build", "dump", "switch", "unlock"]);
  expect(journal[0] as string).toMatch(/дамп `\/d\.dump`/);
});

test("a server that does not start: rsva-deploy took it back, the journal says so", async () => {
  expect(await release(world({ host: { switchTo: async () => false } }), defaults)).toBe(1);
  expect(calls).toStrictEqual(["lock", "build", "unlock"]);
  expect(journal[0] as string).toMatch(/не поднялась/);
});

test("a failed verification rolls back by itself when no migrations shipped", async () => {
  expect(await release(world({ site: { bundle: async () => "index-old.js" } }), defaults)).toBe(1);
  expect(calls).toStrictEqual(["lock", "build", "switch", "rollback", "unlock"]);
  expect(journal[0] as string).toMatch(/откатилась на/);
  expect(output()).toMatch(/index-old\.js/);
});

test("a failed verification with migrations is left for a person", async () => {
  const code = await release(world({ change: withMigration, site: { healthy: async () => false } }), defaults);
  expect(code).toBe(1);
  expect(calls).toStrictEqual(["lock", "build", "dump", "switch", "unlock"]);
  expect(journal[0] as string).toMatch(/откат не запускался/);
  expect(output()).toMatch(/Not rolled back/);
});

test("a failed rollback is reported", async () => {
  const world_ = world({ site: { healthy: async () => false }, host: { rollback: async () => false } });
  expect(await release(world_, defaults)).toBe(1);
  expect(journal[0] as string).toMatch(/rollback to aaaaaaaaa failed too/);
});

test("a run of server errors fails the release, a single one only warns", async () => {
  expect(await release(world({ host: { errorsSince: async () => ["e"] } }), defaults)).toBe(0);
  expect(output()).toMatch(/Warning: 1 errors/);
  calls = [];
  expect(await release(world({ host: { errorsSince: async () => ["e", "e", "e"] } }), defaults)).toBe(1);
  expect(calls.includes("rollback")).toBeTruthy();
});

test("a broken neighbour warns and does not roll back", async () => {
  expect(await release(world({ site: { brokenNeighbours: async () => ["https://x 502"] } }), defaults)).toBe(0);
  expect(!calls.includes("rollback")).toBeTruthy();
  expect(journal[0] as string).toMatch(/neighbour https:\/\/x 502/);
});

test("--rollback goes to the previous tag and warns about the schema", async () => {
  const ports = world({
    change: withMigration,
    host: { runningImage: async () => "rsva:bbbbbbbbb", counts: async () => counts },
  });
  expect(await rollback(ports, { dryRun: false })).toBe(0);
  expect(calls).toStrictEqual(["lock", "rollback", "unlock"]);
  expect(output()).toMatch(/schema stays/);
  expect(journal[0] as string).toMatch(/откатан `aaaaaaaaa` → `bbbbbbbbb`/);
});

test("--rollback --dry-run changes nothing, and no previous tag stops it", async () => {
  expect(await rollback(world(), { dryRun: true })).toBe(0);
  expect(calls).toStrictEqual([]);
  expect(await rollback(world({ host: { status: async () => liveOf("aaaaaaaaa", null) } }), { dryRun: false })).toBe(1);
  expect(calls).toStrictEqual([]);
});

test("--status says how far main is ahead", async () => {
  expect(await status(world())).toBe(0);
  expect(output()).toMatch(/1 commits ahead, 0 migrations$/m);
  expect(await status(world({ host: { status: async () => ({ ...liveOf("aaaaaaaaa"), healthy: false }) } }))).toBe(1);
});
