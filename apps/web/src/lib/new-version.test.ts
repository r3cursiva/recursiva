import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { beforeReload, handedOver, handover, holdReload, holdReloadFor, watch } from "./new-version.ts";

/** typing.ts asks the focused element whether it sits in a field or a popup; Node has no DOM. */
class Focused {
  readonly inField: boolean;
  constructor(inField: boolean) {
    this.inField = inField;
  }
  closest(): Focused | null {
    return this.inField ? this : null;
  }
}
(globalThis as { Element?: unknown }).Element = Focused;

let holding = false;
holdReload(() => holding);
/** What happened, in order: the handover ("save") and the reloads of every page. */
const log: string[] = [];
beforeReload(() => log.push("save"));

beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }));
afterEach(() => {
  jest.useRealTimers();
  holding = false;
  log.length = 0;
});

/** A page on stand-ins: a worker in control (or none, with one registered or none), visible and focused. */
function page({ controller = true, registered = false } = {}) {
  const reg = {
    installing: null as object | null,
    waiting: null,
    active: {},
    updates: 0,
    /** What the next update() finds: a newer worker, nothing, or a failure. */
    finds: "nothing" as "newer" | "nothing" | "failure",
    update: async () => {
      reg.updates++;
      if (reg.finds === "failure") throw new Error("offline");
      if (reg.finds === "newer") reg.installing = {};
    },
  };
  const sw = Object.assign(new EventTarget(), {
    controller: controller ? {} : null,
    getRegistration: async () => (registered ? reg : undefined),
    register: async () => reg,
  });
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
    activeElement: null as Focused | null,
    focused: true,
    hasFocus: () => doc.focused,
  });
  const win = new EventTarget();
  const p = {
    reg,
    doc,
    reloads: 0,
    updater: watch({
      sw: sw as never,
      document: doc as never,
      window: win as never,
      reload: () => void (p.reloads++, log.push("reload")),
    }),
    /** A new worker takes over. */
    takeover: () => settle(() => sw.dispatchEvent(new Event("controllerchange"))),
    input: () => win.dispatchEvent(new Event("pointerdown")),
    blur: () => {
      doc.focused = false;
      win.dispatchEvent(new Event("blur"));
    },
    hide: () => {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    show: () => {
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
  return p;
}

/** Runs `f` and lets the promises it starts settle. */
async function settle(f: () => unknown = () => {}): Promise<void> {
  f();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

test("a page started on the old shell reloads when the new worker takes over, before any input", async () => {
  const p = page();
  jest.advanceTimersByTime(2000);
  await p.takeover();
  expect(p.reloads).toBe(1);
});

test("a page in use waits until it is left alone: away, and no input for 30 s (not a file picker opened by a click)", async () => {
  const p = page();
  p.input();
  await p.takeover();
  jest.advanceTimersByTime(5000);
  expect(p.reloads, "in front and in use").toBe(0);
  p.blur();
  jest.advanceTimersByTime(20_000);
  expect(p.reloads, "away, but clicked 25 s ago").toBe(0);
  jest.advanceTimersByTime(5000);
  expect(p.reloads).toBe(1);
  expect(log, "the handover goes first").toStrictEqual(["save", "reload"]);

  const q = page();
  jest.advanceTimersByTime(10_001); // looked at for a while: no longer a fresh start, input or not
  await q.takeover();
  expect(q.reloads).toBe(0);
  q.hide();
  expect(q.reloads, "hidden, and no input ever").toBe(1);
});

test("a page brought back after a real absence counts as fresh until the first input; one left a moment ago does not", async () => {
  const p = page();
  p.input();
  jest.advanceTimersByTime(60_000);
  p.hide();
  p.show();
  await p.takeover();
  expect(p.reloads).toBe(1);

  const q = page();
  q.input();
  jest.advanceTimersByTime(1000);
  q.hide(); // another tab, or a picker that hides the page
  await q.takeover();
  jest.advanceTimersByTime(5000);
  q.show();
  jest.advanceTimersByTime(5000);
  expect(q.reloads, "not in front of the person who just came back").toBe(0);
  q.hide();
  jest.advanceTimersByTime(30_000);
  expect(q.reloads, "hidden again, and left alone").toBe(1);
});

test("nothing is lost: the focus in a field or popup, a holder and a write on its way each keep the reload back", async () => {
  const p = page();
  holding = true;
  p.doc.activeElement = new Focused(true);
  await p.takeover();
  p.hide();
  holding = false;
  await settle(() => jest.advanceTimersByTime(1000));
  expect(p.reloads, "the focus is in a field").toBe(0);
  let sent!: () => void;
  const write = holdReloadFor(new Promise<void>((r) => (sent = r)));
  p.doc.activeElement = new Focused(false);
  await settle(() => jest.advanceTimersByTime(1000));
  expect(p.reloads, "the write is on its way").toBe(0);
  sent();
  await write;
  holding = true;
  await settle(() => jest.advanceTimersByTime(1000));
  expect(p.reloads, "the holder holds").toBe(0);
  holding = false;
  jest.advanceTimersByTime(1000);
  expect(p.reloads).toBe(1);
  jest.advanceTimersByTime(5000);
  expect(p.reloads, "once").toBe(1);
});

test("the card: shown while a page in use waits; Reload goes once nothing is lost; Later hides it until the next version", async () => {
  const fresh = page();
  await fresh.takeover();
  expect(fresh.reloads).toBe(1);
  expect(fresh.updater.card, "a reload at once shows nothing").toBe(null);
  log.length = 0;

  const p = page();
  p.input();
  await p.takeover();
  expect(p.updater.card).toBe("ready");
  let sent!: () => void;
  const write = holdReloadFor(new Promise<void>((r) => (sent = r)));
  p.updater.reloadNow();
  expect(p.reloads, "a write on its way").toBe(0);
  expect(p.updater.card).toBe("reloading");
  sent();
  await write;
  jest.advanceTimersByTime(1000);
  expect(log, "the same reload as the quiet one, handover first").toStrictEqual(["save", "reload"]);

  const q = page();
  q.input();
  await q.takeover();
  q.updater.later();
  expect(q.updater.card).toBe(null);
  q.input();
  jest.advanceTimersByTime(5000);
  expect(q.updater.card, "stays hidden").toBe(null);
  await q.takeover();
  expect(q.updater.card, "the next version shows it again").toBe("ready");
  q.hide();
  jest.advanceTimersByTime(30_000);
  expect(q.reloads, "leaving still reloads").toBe(1);
});

test("a first visit: the first worker to take over is this very version; after a hard reload it is a newer one", async () => {
  const first = page({ controller: false });
  await settle();
  await first.takeover();
  expect(first.reloads).toBe(0);
  await first.takeover();
  expect(first.reloads).toBe(1);

  const hard = page({ controller: false, registered: true });
  await settle();
  await hard.takeover();
  expect(hard.reloads).toBe(1);
});

test("sockets coming back together ask for the new worker once", async () => {
  const p = page();
  await settle(() => [1, 2, 3].forEach(() => p.updater.check()));
  expect(p.reg.updates).toBe(1);
  await settle(() => p.updater.check());
  expect(p.reg.updates).toBe(2);
});

test("another protocol: reload as soon as the new worker is in, even in use; with none coming or no answer, at once", async () => {
  const p = page();
  p.reg.finds = "newer";
  p.input();
  p.doc.activeElement = new Focused(true);
  await settle(() => p.updater.reloadSoon());
  expect(p.reloads, "waits for the takeover").toBe(0);
  await p.takeover();
  expect(p.reloads).toBe(1);

  for (const finds of ["nothing", "failure"] as const) {
    log.length = 0;
    const q = page();
    q.reg.finds = finds;
    await settle(() => q.updater.reloadSoon());
    expect(log, finds).toStrictEqual(["save", "reload"]);
  }

  const behind = page();
  behind.input();
  await behind.takeover();
  expect(behind.reloads).toBe(0);
  await settle(() => behind.updater.reloadSoon());
  expect(behind.reloads, "already behind: at once").toBe(1);
});

test("what is handed over reaches only the same person's next page", () => {
  const saved = handover("a", [["issue:1", "draft"]]);
  expect(handedOver(saved, "a")).toStrictEqual([["issue:1", "draft"]]);
  expect(handedOver(saved, "b"), "someone else signed in meanwhile").toBe(null);
  expect(handedOver(saved, null), "signed out").toBe(null);
  for (const junk of [null, [["issue:1", "draft"]], { value: 1 }, "x"]) expect(handedOver(junk, "a")).toBe(null);
});
