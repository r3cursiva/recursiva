import { expect, test } from "bun:test";
import { judge, runCount, type Metric } from "./report.ts";

const timing: Metric = { key: "t", label: "t", value: 400, unit: "ms", ratchet: false };
const bytes: Metric = { key: "b", label: "b", value: 400, unit: "B", ratchet: true };
const strict = { ratchetPct: 2, update: false, warnTimings: false, noteGrowth: false };
const ci = { ...strict, warnTimings: true };

test("a timing over budget fails a local run and only warns in CI", () => {
  expect(judge(timing, 300, undefined, strict)).toBe("BUDGET");
  expect(judge(timing, 300, undefined, ci)).toBe("SLOW");
});

test("growth past a baseline from another machine is a note, and a budget still fails", () => {
  const local = { ...strict, noteGrowth: true };
  expect(judge(bytes, undefined, 300, local)).toBe("BIGGER");
  expect(judge(bytes, undefined, 395, local)).toBe("ok");
  expect(judge(bytes, 300, 300, local)).toBe("BUDGET");
});

test("bytes over budget fail in CI too", () => {
  expect(judge(bytes, 300, undefined, ci)).toBe("BUDGET");
});

test("growth past the tolerance fails in CI, unless the run is accepting it", () => {
  expect(judge(bytes, undefined, 300, ci)).toBe("GREW");
  expect(judge(bytes, undefined, 300, { ...ci, update: true })).toBe("ok");
  expect(judge(bytes, undefined, 395, ci)).toBe("ok");
});

test("a metric that measured nothing fails, also when the run accepts new values", () => {
  for (const value of [Number.NaN, undefined as unknown as number, Number.POSITIVE_INFINITY]) {
    expect(judge({ ...timing, value }, 300, undefined, ci)).toBe("NONE");
    expect(judge({ ...bytes, value }, undefined, 300, { ...strict, update: true })).toBe("NONE");
    expect(judge({ ...bytes, value }, undefined, undefined, strict)).toBe("NONE");
  }
});

test("a run count below the minimum or not a whole number is refused", () => {
  const name = "PERF_TEST_RUNS";
  const read = (raw: string | undefined, min?: number) => {
    if (raw === undefined) delete process.env[name];
    else process.env[name] = raw;
    try {
      return runCount(name, 5, min);
    } finally {
      delete process.env[name];
    }
  };
  expect(read(undefined)).toBe(5);
  expect(read("")).toBe(5);
  expect(read("3")).toBe(3);
  expect(read("0", 0)).toBe(0);
  for (const raw of ["0", "-1", "abc", "2.5"]) expect(() => read(raw)).toThrow(new RegExp(`${name}=${raw} `));
});
