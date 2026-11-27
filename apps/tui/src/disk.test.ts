import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { fileDisks } from "./disk.ts";

test("a copy in another format (Node's V8 before the move to Bun) is dropped on open, not read; this one's is kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsva-disk-"));
  const old = join(root, "rsva%3Aatlas");
  await mkdir(join(old, "tx"), { recursive: true });
  // Bytes Bun cannot deserialize, as Node's V8 wrote them.
  await writeFile(join(old, "snapshot.bin"), Buffer.from([0xff, 0x0f, 0x3b, 0x22]));
  await writeFile(join(old, "tx", "t1.bin"), Buffer.from([0xff, 0x0f]));
  const d = await fileDisks(root).open("rsva:atlas");
  expect(await d.loadSnapshot()).toBe(undefined);
  expect(await d.pendingTxs()).toStrictEqual([]);
  await d.saveSnapshot({ s: 1 });
  const again = await fileDisks(root).open("rsva:atlas");
  expect(await again.loadSnapshot(), "a folder in this format stays").toStrictEqual({ s: 1 });
  expect((await readdir(old)).sort()).toStrictEqual(["feeds", "format", "snapshot.bin", "tx"]);
  await rm(root, { recursive: true });
});
