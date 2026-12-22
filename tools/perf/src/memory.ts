// The memory a process holds itself, for perf:net's "server: own memory" (RSVA-654). Not `ps -o rss`: resident size
// also counts the pages of the executable read from disk, clean and droppable at any time, and those depend on the
// binary, not on the server's work. Bun is one file of about 100 MB: at the end of perf:net 37 MB of its code and 58 MB
// of its symbol tables were resident, so `ps` gave it 154 MB against Node's 137 while macOS counted 44 MB against 59.
// macOS: the physical footprint (what Activity Monitor shows: dirty and compressed memory of the process's own).
// Linux, where the Perf workflow runs: RssAnon, the resident anonymous memory, without file-backed pages.

/** "Physical footprint:  43.5M" of `vmmap --summary`, in MB. */
export function parseFootprint(vmmap: string): number {
  const m = /^Physical footprint:\s+([\d.]+)([KMG])/m.exec(vmmap);
  if (!m) throw new Error("vmmap gave no physical footprint");
  return Number(m[1]) * { K: 1 / 1024, M: 1, G: 1024 }[m[2] as "K" | "M" | "G"];
}

/** "RssAnon:   45056 kB" of /proc/<pid>/status, in MB. */
export function parseRssAnon(status: string): number {
  const m = /^RssAnon:\s+(\d+) kB/m.exec(status);
  if (!m) throw new Error("/proc status gave no RssAnon");
  return Number(m[1]) / 1024;
}

/** The process's own memory in whole MB. */
export async function ownMemoryMB(pid: number): Promise<number> {
  if (process.platform === "linux") return Math.round(parseRssAnon(await Bun.file(`/proc/${pid}/status`).text()));
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["vmmap", "--summary", String(pid)], { stdin: "ignore", stderr: "ignore" });
    if (!r.success) throw new Error(`vmmap --summary ${pid}: exited with ${r.exitCode}`);
    return Math.round(parseFootprint(r.stdout.toString()));
  }
  throw new Error(`no measure of a process's own memory on ${process.platform}`);
}
