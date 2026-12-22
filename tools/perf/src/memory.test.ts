import { expect, test } from "bun:test";
import { ownMemoryMB, parseFootprint, parseRssAnon } from "./memory.ts";

test("the physical footprint is read from vmmap in any unit, and its peak is not taken for it", () => {
  const vmmap = (v: string) =>
    `Process:         bun [1]\nPhysical footprint:         ${v}\nPhysical footprint (peak):  98.2M\n`;
  expect(parseFootprint(vmmap("43.5M"))).toBe(43.5);
  expect(parseFootprint(vmmap("3040K"))).toBeCloseTo(2.97, 2);
  expect(parseFootprint(vmmap("1.5G"))).toBe(1536);
  expect(() => parseFootprint("nothing")).toThrow("no physical footprint");
});

test("RssAnon is read from /proc status, not VmRSS or RssFile", () => {
  const status = "VmRSS:\t  160000 kB\nRssAnon:\t   45056 kB\nRssFile:\t  114944 kB\n";
  expect(parseRssAnon(status)).toBe(44);
  expect(() => parseRssAnon("VmRSS:\t1 kB\n")).toThrow("no RssAnon");
});

test("this process's own memory is a sane number, below its resident size", async () => {
  const own = await ownMemoryMB(process.pid);
  expect(own).toBeGreaterThan(0);
  expect(own).toBeLessThanOrEqual(Math.ceil(process.memoryUsage().rss / 2 ** 20) + 64);
});
