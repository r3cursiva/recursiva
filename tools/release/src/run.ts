// Runs a command and returns its stdout. stdout and stderr stay quiet until it fails: then they are the message.
import { createInterface } from "node:readline/promises";

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

const LIMIT = 2 ** 28;

/**
 * Whatever the exit code: the caller decides what it means. A command that does not start, or ends by a signal (as
 * one past LIMIT bytes of output does), rejects. `input`, when given, is its stdin; otherwise stdin is empty.
 */
export async function attempt(command: string, args: string[], cwd?: string, input?: string): Promise<Result> {
  const child = Bun.spawn([command, ...args], {
    ...(cwd ? { cwd } : {}),
    // As it is now: Bun's default is the environment the process started with.
    env: { ...process.env },
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    maxBuffer: LIMIT,
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  if (child.signalCode !== null) throw new Error(`${command} ${args[0] ?? ""} ended by ${child.signalCode}`);
  return { code, stdout, stderr };
}

/** Like `run`, with `input` on the command's stdin. */
export const runWithInput = (command: string, args: string[], input: string): Promise<string> =>
  run(command, args, undefined, input);

export async function run(command: string, args: string[], cwd?: string, input?: string): Promise<string> {
  const r = await attempt(command, args, cwd, input);
  if (r.code !== 0)
    throw new Error(`${command} ${args[0] ?? ""} failed (${r.code}):\n${(r.stderr || r.stdout).trim().slice(-2000)}`);
  return r.stdout;
}

/** A yes from the person at the terminal, or `yes` standing for it. Without a terminal and without `yes`: no. */
export async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.log("No terminal to ask in: pass --yes.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl-C at the question is a no: unanswered, the process would end here and skip the caller's cleanup.
  const answer = await new Promise<string>((resolve) => {
    rl.once("SIGINT", () => resolve(""));
    void rl.question(`${question} [y/N] `).then(resolve);
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}
