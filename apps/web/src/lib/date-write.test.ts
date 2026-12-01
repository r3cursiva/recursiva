import { expect, test } from "bun:test";
import { finishDate } from "./date-write.ts";

function run(value: string | null, day: string | null | undefined) {
  const calls: string[] = [];
  finishDate(
    value,
    day,
    () => calls.push("close"),
    (d) => calls.push(`write ${d}`),
    () => calls.push("after"),
  );
  return calls;
}

test("nothing chosen writes nothing, whatever the live value became while the calendar was open", () => {
  // Opened on 11-02; another client set 11-20; a click elsewhere or Enter with nothing typed passes undefined.
  expect(run("2026-11-20", undefined)).toStrictEqual(["close", "after"]);
  expect(run(null, undefined)).toStrictEqual(["close", "after"]);
});

test("Escape writes nothing", () => {
  expect(run("2026-11-20", undefined)).toStrictEqual(["close", "after"]);
});

test("a day typed or picked writes once, between the close and what follows it", () => {
  expect(run("2026-11-02", "2026-11-09")).toStrictEqual(["close", "write 2026-11-09", "after"]);
  expect(run(null, "2026-11-09")).toStrictEqual(["close", "write 2026-11-09", "after"]);
});

test("a person's own choice wins over the live value, even the value the calendar opened on", () => {
  expect(run("2026-11-20", "2026-11-02")).toStrictEqual(["close", "write 2026-11-02", "after"]);
});

test("the live day chosen again writes nothing", () => {
  expect(run("2026-11-02", "2026-11-02")).toStrictEqual(["close", "after"]);
});

test("Clear writes null once", () => {
  expect(run("2026-11-02", null)).toStrictEqual(["close", "write null", "after"]);
  expect(run(null, null)).toStrictEqual(["close", "after"]);
});
