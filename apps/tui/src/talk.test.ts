// `t` (RSVA-693): the issue's tab is the one named after it, in any session; without one Claude opens in the project's folder.
import { expect, test } from "bun:test";
import type { Exec } from "./dispatch.ts";
import { talk } from "./talk.ts";

/** Rex with these sessions, the first the TUI's own; `gone` closed after it was listed. What it was told to do is in `ran`. */
function rex(tabs: Record<string, string[]>, gone = "") {
  const ran: string[][] = [];
  const names = Object.keys(tabs);
  const exec: Exec = async (cmd, args) => {
    const [a, b] = args;
    if (a === "ls")
      return JSON.stringify({ sessions: [...names, gone].filter(Boolean).map((s) => ({ session_id: s })) });
    if (a === "window" && b === "ls") {
      const s = args.includes("-s") ? args[args.indexOf("-s") + 1]! : names[0]!;
      if (s === gone) throw new Error("rex window: session not found");
      return JSON.stringify({
        session_id: s,
        label: `the ${s}`,
        windows: tabs[s]!.map((label) => ({ window_id: `${s}/${label}`, label })),
      });
    }
    ran.push([cmd, ...args]);
    return "";
  };
  return { exec, ran };
}

test("no tab has the issue's name: Claude opens in the project's folder, the prompt one argument with only the key", async () => {
  const { exec, ran } = rex({ own: ["shell", "RSVA-10"], other: [] });
  expect(await talk("RSVA-1", "/repo", exec)).toStrictEqual({ did: "opened" });
  expect(ran).toHaveLength(1);
  expect(ran[0]!.slice(0, -1)).toStrictEqual(["rex", "window", "new", "RSVA-1", "-c", "/repo", "--", "claude"]);
  expect(ran[0]!.at(-1)).toContain("`rsva show RSVA-1`");
});

test("a tab with its name is gone to, the TUI's own session first, and needs no folder", async () => {
  const { exec, ran } = rex({ own: ["RSVA-1"], other: ["RSVA-1"] });
  expect(await talk("RSVA-1", undefined, exec)).toStrictEqual({ did: "went", session: null });
  expect(ran).toStrictEqual([["rex", "window", "focus", "-s", "own", "own/RSVA-1"]]);
});

test("in another session it is focused there and the session named; one closed meanwhile is passed over", async () => {
  const { exec, ran } = rex({ own: [], other: ["RSVA-1"] }, "closed");
  expect(await talk("RSVA-1", "/repo", exec)).toStrictEqual({ did: "went", session: "the other" });
  expect(ran).toStrictEqual([["rex", "window", "focus", "-s", "other", "other/RSVA-1"]]);
});

test("a project with no folder says so and opens nothing", async () => {
  const { exec, ran } = rex({ own: [] });
  await expect(talk("INFRA-1", undefined, exec)).rejects.toThrow("INFRA has no folder");
  expect(ran).toStrictEqual([]);
});
