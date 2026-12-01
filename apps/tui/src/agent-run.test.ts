import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "bun:test";
import {
  RENEW_MS,
  SESSION_ENDED,
  sessionCalls,
  sessionsSeen,
  tend,
  tendedText,
  Tending,
  type Claim,
} from "./agent-run.ts";
import { fakeServer } from "./fake-runs.ts";

const KEY = "PLNR-305";
/** A server with the session's claim on it, live. */
function claimed() {
  const server = fakeServer();
  const r = server.add("work");
  const claim: Claim = { id: r.id, stage: r.stage, attempt: r.attempt };
  server.log.length = 0;
  return { server, claim };
}

test("a session that ends with its run live fails it, with the fixed error: an attempt the stop rules count", async () => {
  const { server, claim } = claimed();
  const t = await tend(KEY, claim, false, server.calls);
  expect([t.did, t.run?.outcome]).toStrictEqual(["failed", "failed"]);
  expect(server.log).toStrictEqual([`latest ${KEY}`, `fail ${KEY}: ${SESSION_ENDED}`]);
});

test("a session that ended its run is left alone, and so is a newer run that is not this claim's", async () => {
  const { server, claim } = claimed();
  server.runs[0]!.outcome = "done";
  server.runs[0]!.live = false;
  expect((await tend(KEY, claim, false, server.calls)).did).toBe("ended");
  server.add("work");
  expect((await tend(KEY, claim, false, server.calls)).did, "another agent's live run").toBe("ended");
  expect((await tend(KEY, claim, true, server.calls)).did, "nor renewed").toBe("ended");
  expect(!server.log.some((l) => l.startsWith("fail") || l.startsWith("renew")), server.log.join("\n")).toBeTruthy();
});

test("a live session renews its run, a lapsed lease too: it is still the holder's", async () => {
  const { server, claim } = claimed();
  expect((await tend(KEY, claim, true, server.calls)).did).toBe("renewed");
  server.runs[0]!.live = false;
  expect((await tend(KEY, claim, true, server.calls)).did).toBe("renewed");
  expect(
    server.log.filter((l) => !l.startsWith("latest")),
    "no claim again",
  ).toStrictEqual([`renew ${KEY}`, `renew ${KEY}`]);
});

test("tending: a live session's run every RENEW_MS from its start, an ended one's once; a failed call waits before the next", async () => {
  const { server, claim } = claimed();
  let clock = Date.parse("2026-11-21T10:00:00Z");
  const tending = new Tending(() => clock);
  const started = new Date(clock).toISOString();
  const look = (alive: boolean) => tending.look(KEY, claim, started, alive, async () => server.calls);
  expect(await look(true), "the claim is fresh").toBe(null);
  clock += RENEW_MS;
  expect((await look(true))?.did).toBe("renewed");
  expect(await look(true), "not again until the next period").toBe(null);
  clock += RENEW_MS;
  const broken = { ...server.calls, latest: () => Promise.reject(new Error("offline")) };
  await expect(tending.look(KEY, claim, started, true, async () => broken)).rejects.toThrow(/offline/);
  expect(await look(false), "missed once: not ended yet").toBe(null);
  expect(await look(false), "the failed call waits a minute, ended or not").toBe(null);
  clock += 60_000;
  expect((await look(false))?.did).toBe("failed");
  expect(await look(false), "an ended session's run is looked at once").toBe(null);
  expect(server.log.filter((l) => !l.startsWith("latest"))).toStrictEqual([
    `renew ${KEY}`,
    `fail ${KEY}: ${SESSION_ENDED}`,
  ]);
});

test("a session Rex misses for one look is not ended: only two looks in a row fail its run", async () => {
  const { server, claim } = claimed();
  let clock = Date.parse("2026-11-21T10:00:00Z");
  const tending = new Tending(() => clock);
  const started = new Date(clock - RENEW_MS).toISOString();
  const look = (seen: boolean) => tending.look(KEY, claim, started, seen, async () => server.calls);
  // Rex blinks: listed, missing, listed, missing, listed.
  for (const seen of [true, false, true, false, true]) await look(seen);
  expect(!server.log.some((l) => l.startsWith("fail")), server.log.join("\n")).toBeTruthy();
  expect(await look(false)).toBe(null);
  expect((await look(false))?.did, "gone for two looks: ended, at once though a renewal was not due").toBe("failed");
  expect(
    tendedText(KEY, { did: "failed", run: { ...server.runs[0]!, outcome: "stopped" } })?.includes("the loop stopped"),
  ).toBe(true);
  expect(tendedText(KEY, { did: "renewed", run: server.runs[0]! })).toBe(null);
});

test("a one-shot listing asks Rex again when a session is missing, and counts it gone only if both miss it", async () => {
  const answers = [new Set(["a"]), new Set(["a", "b"])];
  let asked = 0;
  const list = async () => answers[asked++]!;
  expect([...(await sessionsSeen(list, ["a", "b"], async () => {}))].sort()).toStrictEqual(["a", "b"]);
  expect(asked).toBe(2);
  asked = 0;
  expect([...(await sessionsSeen(list, ["a"], async () => {}))]).toStrictEqual(["a"]);
  expect(asked, "nothing missing: one look").toBe(1);
});

test("the session's calls: the server, workspace and token of its settings file; none without one", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsva-agent-run-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const envs: Record<string, string>[] = [];
  const of = (env: Record<string, string>) => (envs.push(env), fakeServer().calls);
  const file = join(root, "s.json");
  expect(await sessionCalls(file, of)).toBe(null);
  await writeFile(
    file,
    JSON.stringify({
      env: { RSVA_URL: "https://tracker.example.com", RSVA_TOKEN: "rsva_agent", GH_TOKEN: "github_pat" },
    }),
  );
  expect(await sessionCalls(file, of)).toBeTruthy();
  expect(envs, "the GitHub token stays out").toStrictEqual([
    { RSVA_URL: "https://tracker.example.com", RSVA_TOKEN: "rsva_agent" },
  ]);
});
