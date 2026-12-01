import { expect, test } from "bun:test";
import { failures, type Comparison } from "../src/verdict.ts";

const clean: Comparison = {
  rows: [
    { model: "issuesLive", ok: "" },
    { model: "members", ok: "" },
  ],
  fieldDiffs: { title: 0 },
  commentsMissing: 0,
  imagesWithoutFile: 0,
  planeLinks: 0,
  formatDiffs: [0, 0],
};

test("a clean comparison passes, and members alone do not stop it", () => {
  expect(failures(clean)).toStrictEqual([]);
  expect(failures({ ...clean, rows: [{ model: "members", ok: "≠" }] })).toStrictEqual([]);
});

test("every kind of difference fails", () => {
  expect(failures({ ...clean, rows: [{ model: "issuesLive", ok: "≠" }] })).toStrictEqual(["issuesLive differ"]);
  expect(failures({ ...clean, fieldDiffs: { title: 2 } })).toStrictEqual(["2 issues differ in title"]);
  expect(failures({ ...clean, commentsMissing: 1 })).toStrictEqual(["1 comments missing"]);
  expect(failures({ ...clean, imagesWithoutFile: 3 })).toStrictEqual(["3 images without an image file"]);
  expect(failures({ ...clean, planeLinks: 1 })).toStrictEqual(["1 texts still link to Plane's assets"]);
  expect(failures({ ...clean, formatDiffs: [0, 2, 1] })).toStrictEqual(["formatting differs in 3 places"]);
});
