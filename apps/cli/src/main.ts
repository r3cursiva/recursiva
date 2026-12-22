#!/usr/bin/env bun
// `rsva`: see `rsva help` and docs/agents-api.md.
// Started through bin/rsva.js, the path people link to, or built into one file (`bun run build`: dist/rsva); run directly,
// it works the same.
import { dirname, join } from "node:path";
import { removeCopies } from "@rsva/terminal/copies";
import { keychain, readSecret } from "@rsva/terminal/keychain";
import { open } from "@rsva/terminal/open";
import { editorArgv, pagerOf } from "@rsva/terminal/programs";
import { run } from "./commands.ts";

const write = (s: string) => process.stdout.write(`${s}\n`);

/** A person's long output through their pager (programs.ts), as git does it. */
async function page(output: string): Promise<void> {
  const pager = pagerOf(process.env);
  if (!pager) return void write(output);
  const ignore = () => {};
  // ^C belongs to the pager while it runs: it ends the page, not this process halfway through the text.
  process.on("SIGINT", ignore);
  try {
    // The text as a Blob: Bun writes it, and a person who quits before the end only closes the pipe.
    const child = Bun.spawn(["sh", "-c", pager.command], {
      stdin: new Blob([`${output}\n`]),
      stdout: "inherit",
      stderr: "inherit",
      env: pager.env,
    });
    // 127: the shell found no such pager; the text is not lost.
    if ((await child.exited) === 127) write(output);
  } finally {
    process.off("SIGINT", ignore);
  }
}

/** A program in this terminal, its exit code when it ends (1 when a signal ended it); 127 when it could not start. */
async function inherit(command: string, args: string[]): Promise<number> {
  let child;
  try {
    child = Bun.spawn([command, ...args], { stdio: ["inherit", "inherit", "inherit"] });
  } catch {
    return 127;
  }
  await child.exited;
  return child.exitCode ?? 1;
}

/** The file in the person's editor (programs.ts). */
const edit = (file: string) => inherit(...editorArgv(process.env, file));

/**
 * The TUI is its own package with the sync engine: the CLI starts its launcher (#! bun) as a program and keeps no
 * dependency on it. Two folders up from this file, or from the built binary in apps/cli/dist (process.execPath, the
 * binary's real path even through a link): both are apps/.
 */
const TUI = join(
  dirname(Bun.isStandaloneExecutable ? process.execPath : import.meta.path),
  "../../tui/bin/rsva-tui.js",
);
const tui = (args: string[] = []) => inherit(TUI, args);

/** One line typed after the prompt. The prompt goes to stderr: stdout keeps the answer alone. */
async function ask(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  for await (const line of console) return line;
  return "";
}

// `rsva tui dispatch KEY --model opus …`: the TUI parses its own arguments, which the CLI's flags do not know.
const argv = process.argv.slice(2);
if (argv[0] === "tui" && argv.length > 1) process.exitCode = await tui(argv.slice(1));
else
  process.exitCode = await run(argv, {
    env: process.env,
    out: write,
    err: (s) => process.stderr.write(`${s}\n`),
    stdin: () => Bun.stdin.text(),
    terminal: process.stdout.isTTY ? { columns: process.stdout.columns, rows: process.stdout.rows } : undefined,
    errTerminal: process.stderr.isTTY,
    page,
    open,
    edit,
    tui,
    ask: process.stdin.isTTY ? ask : undefined,
    keychain: keychain
      ? { read: (service) => readSecret(service).catch(() => null), write: keychain.write, remove: keychain.remove }
      : undefined,
    copies: removeCopies,
  });
