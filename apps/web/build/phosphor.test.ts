import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { iconModules, usedIcons, weightElements } from "./phosphor.ts";

const dist = dirname(createRequire(import.meta.url).resolve("@phosphor-icons/react"));

test("weights are collected per importing file and add up across files", () => {
  const used = usedIcons([
    `import { CheckIcon, type Icon, XIcon as Close } from "@phosphor-icons/react";\nconst G = { a: { Icon: CheckIcon, weight: "fill" } };`,
    `import { CheckIcon } from "@phosphor-icons/react";\n<CheckIcon weight="bold" />`,
    `import { CaretDownIcon } from "@phosphor-icons/react";`,
    `const weight = "duotone"; // no Phosphor import here`,
  ]);
  expect([...used.keys()].sort()).toStrictEqual(["CaretDownIcon", "CheckIcon", "XIcon"]);
  // Paired with fill in one file and bold in another; no file draws it without a weight.
  expect([...used.get("CheckIcon")!].sort()).toStrictEqual(["bold", "fill"]);
  expect([...used.get("CaretDownIcon")!]).toStrictEqual(["regular"]);
});

test("an icon paired with its weight gets just that; the file's other icons get its weights and regular", () => {
  const used = usedIcons([
    `import { CircleIcon, EyeIcon as Look, CellSignalHighIcon } from "@phosphor-icons/react";
const G = { a: { Icon: CircleIcon, weight: "bold" } };
const L = { 2: CellSignalHighIcon };
<Look data-slot="x" weight="fill" />`,
  ]);
  expect([...used.get("CircleIcon")!]).toStrictEqual(["bold"]);
  expect([...used.get("EyeIcon")!]).toStrictEqual(["fill"]);
  expect([...used.get("CellSignalHighIcon")!].sort()).toStrictEqual(["bold", "fill", "regular"]);
});

test("every weight of a definition file comes out whole, with React renamed", () => {
  const els = weightElements(readFileSync(join(dist, "defs/CircleDashed.es.js"), "utf8"));
  expect([...els.keys()].sort()).toStrictEqual(["bold", "duotone", "fill", "light", "regular", "thin"]);
  for (const [w, src] of els) {
    expect(src, w).toMatch(/^\/\* @__PURE__ \*\/ R\.createElement\(R\.Fragment/);
    expect((src.match(/\(/g) ?? []).length, `${w}: balanced`).toBe((src.match(/\)/g) ?? []).length);
  }
});

test("one module per icon with only the weights asked for, and an index re-exporting the package", () => {
  const mods = iconModules(
    dist,
    new Map([
      ["CheckIcon", new Set(["regular"])],
      ["CircleHalfIcon", new Set(["regular", "fill"])],
    ]),
  );
  const [index, , check, half] = [...mods.values()];
  expect(index!).toMatch(
    /export \* from ".*index\.es\.js";\nexport \{ CheckIcon \} from "\\u0000rsva-phosphor:icon:CheckIcon";/,
  );
  expect(check!).toMatch(/export const CheckIcon = .*\["regular", /);
  expect(check!).not.toMatch(/"fill"|"bold"|"duotone"|"thin"|"light"/);
  expect(half!).toMatch(/\["regular", .*\["fill", /s);
});
