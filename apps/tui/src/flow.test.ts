import { expect, test } from "bun:test";
import { choiceOf, choose, picksOf, rememberedOf } from "./flow.ts";

const config = { model: "opus", effort: "high" } as const;

test("the dispatch mode is remembered whole: model, effort and executor come back after a restart (PLNR-388)", () => {
  // The file is JSON on disk, so what comes back is what JSON keeps.
  const roundTrip = (c: ReturnType<typeof choiceOf>) => picksOf(JSON.parse(JSON.stringify(rememberedOf(c))), config);
  const pair = choiceOf({ model: 0, effort: 3, executor: 3 });
  expect([pair.model, pair.effort, pair.executor]).toStrictEqual(["fable", "xhigh", "sonnet"]);
  expect(choiceOf(roundTrip(pair)), "a curator with its executor opens as it was left").toStrictEqual(pair);
  const alone = choiceOf({ model: 1, effort: 2, executor: 0 });
  expect(choiceOf(roundTrip(alone)), "alone").toStrictEqual(alone);
  // A file from before PLNR-388 has the model and the effort only: Claude, alone.
  expect(choiceOf(picksOf({ model: "sonnet", effort: "low" }, config))).toStrictEqual({
    model: "sonnet",
    effort: "low",
    executor: null,
    context: "",
  });
  // One from before PLNR-394 may name site-dev: Claude, on its model and effort.
  expect(
    choiceOf(picksOf(JSON.parse('{"model":"fable","effort":"max","agent":"site-dev","executor":null}'), config)),
  ).toStrictEqual({ model: "fable", effort: "max", executor: null, context: "" });
  expect(choiceOf(picksOf(undefined, config)), "nothing remembered: the config").toStrictEqual({
    model: "opus",
    effort: "high",
    executor: null,
    context: "",
  });
  expect(
    picksOf({ model: "gpt", effort: "high", executor: "y" }, config).executor,
    "what is not known falls back",
  ).toBe(0);
});

test("the executor row passes over the curator's model, and a curator moved onto it works alone", () => {
  const p = picksOf(undefined, config); // opus
  const executor = () => choiceOf(p).executor;
  choose(p, 2, 1);
  expect(executor()).toBe("fable");
  choose(p, 2, 1);
  expect(executor(), "opus, the curator's own, passed over").toBe("sonnet");
  choose(p, 2, 1);
  expect(executor(), "round to off").toBe(null);
  choose(p, 2, -1);
  expect(executor()).toBe("sonnet");
  choose(p, 0, 1); // the curator to sonnet: the executor's model
  expect([choiceOf(p).model, executor()]).toStrictEqual(["sonnet", null]);
});
