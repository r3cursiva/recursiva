import { CREATURE } from "@rsva/schema/models";
import { avatarTone } from "@rsva/display/avatar";
import {
  CREATURE_FIELDS,
  creatureOfName,
  creatureShape,
  decodeCreature,
  encodeCreature,
  randomCreature,
  type Creature,
} from "@rsva/ui/lib/creature";
import { seeded } from "@rsva/schema/util";
import { expect, test } from "bun:test";

// The generated avatar (PLNR-366) lives in packages/ui; this checks it against the form the server keeps.

const many = (n: number): Creature[] =>
  Array.from({ length: n }, (_, i) => randomCreature(seeded(i * 977 + 1), "sage"));

test("what the editor saves, the server takes, and it reads back the same", () => {
  for (const c of many(500)) {
    const s = encodeCreature(c);
    expect(s).toMatch(CREATURE);
    expect(decodeCreature(s)).toStrictEqual(c);
  }
});

test("a string out of range is brought into it; anything else is no creature", () => {
  const c = decodeCreature("c1:99,-5,50,0,10,7,50,0,0,9")!;
  expect([c.petals, c.spike, c.size, c.eyes, c.tone]).toStrictEqual([12, 0, 55, 3, "iris"]);
  for (const bad of ["", "c1:1,2,3", "c2:1,2,3,4,5,6,7,8,9,0", "c1:1,2,3,4,5,6,7,8,9,x", "c1:1.5,2,3,4,5,6,7,8,9,0"])
    expect(decodeCreature(bad), bad).toBe(null);
});

test("the tones keep their indexes: a saved creature keeps its tone, and the four added ones follow", () => {
  expect(["0", "3", "4", "7"].map((i) => decodeCreature(`c1:5,40,60,-12,82,2,40,30,50,${i}`)!.tone)).toStrictEqual([
    "sand",
    "slate",
    "clay",
    "iris",
  ]);
  for (const tone of ["clay", "moss", "teal", "iris"] as const)
    expect(decodeCreature(encodeCreature({ ...many(1)[0]!, tone }))!.tone).toBe(tone);
});

test("a name gives the same creature every time, two-eyed, on the tone it had before", () => {
  expect(creatureOfName("Robin Vale")).toStrictEqual(creatureOfName("Robin Vale"));
  expect(creatureOfName("Robin Vale")).not.toStrictEqual(creatureOfName("Mira Holt"));
  expect(creatureOfName("Robin Vale").tone).toBe(avatarTone("Robin Vale"));
  for (const n of ["Robin Vale", "Mira Holt", "Teo Park", "Owner", "Ада Лавлейс"])
    expect(creatureOfName(n).eyes, n).toBe(2);
});

test("every mood has a mouth: a straight line at 0, a curve either way", () => {
  const c = many(1)[0]!;
  const sag = (mood: number) => {
    const n = creatureShape({ ...c, mood })
      .mouth.d.match(/-?[\d.]+/g)!
      .map(Number);
    return n[3]! - n[1]!;
  };
  expect([-10, 0, 10].map((m) => Math.sign(sag(m)))).toStrictEqual([-1, 0, 1]);
});

test("every slider's ends draw a shape that fits the box", () => {
  const ends = many(50).flatMap((c, i) =>
    CREATURE_FIELDS.map((f, j) => ({ ...c, [f.key]: (i + j) % 2 ? f.max : f.min })),
  );
  for (const c of [...ends, ...many(300)]) {
    const { body, eyes, mouth } = creatureShape(c);
    const numbers = [...body.matchAll(/-?[\d.]+/g)].map((m) => Number(m[0]));
    expect(
      numbers.every((v) => Number.isFinite(v) && v >= -1 && v <= 101),
      encodeCreature(c),
    ).toBeTruthy();
    expect(eyes.every((e) => Object.values(e).every(Number.isFinite))).toBeTruthy();
    expect(!mouth.d.includes("NaN")).toBeTruthy();
  }
});
