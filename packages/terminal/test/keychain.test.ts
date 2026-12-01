import { expect, test } from "bun:test";
import { keychainOf, SECRET_NAME, type Secrets, type Security } from "../src/keychain.ts";

/** A store that must not be reached: the platform picked the other one. */
const untouched = () => {
  throw new Error("the other platform's store was used");
};

/** `security` as a fake: what it was asked, and the answers in turn (a string resolves, an Error rejects). */
function fakeSecurity(...answers: (string | Error)[]) {
  const calls: { args: string[]; input?: string }[] = [];
  const run: Security = async (args, input) => {
    calls.push(input === undefined ? { args } : { args, input });
    const a = answers.shift() ?? new Error("not found");
    if (a instanceof Error) throw a;
    return a;
  };
  return { calls, run };
}

/** Bun.secrets as a Map by "service/name". */
function fakeSecrets() {
  const items = new Map<string, string>();
  const key = (o: { service: string; name: string }) => `${o.service}/${o.name}`;
  const secrets: Secrets = {
    get: async (o) => items.get(key(o)) ?? null,
    set: async (o) => void items.set(key(o), o.value),
    delete: async (o) => items.delete(key(o)),
  };
  return { items, secrets };
}

test("keychain: macOS goes through `security` as before, Linux through Bun.secrets, anywhere else no store (RSVA-654)", () => {
  expect(keychainOf("darwin", fakeSecurity().run, untouched)).toBeTruthy();
  expect(keychainOf("linux", untouched, () => fakeSecrets().secrets)).toBeTruthy();
  expect(keychainOf("win32", untouched, untouched)).toBe(null);
  expect(keychainOf("freebsd", untouched, untouched)).toBe(null);
});

test("keychain on macOS: the secret on stdin, read back by service alone; every item of a service forgotten", async () => {
  const write = fakeSecurity("", "sess_1");
  await keychainOf("darwin", write.run, untouched)!.write("rsva-session", "a@b.co", "sess_1");
  expect(write.calls).toStrictEqual([
    { args: ["-i"], input: "add-generic-password -U -s rsva-session -a a@b.co -w sess_1\n" },
    { args: ["find-generic-password", "-s", "rsva-session", "-w"] },
  ]);
  // `security -i` exits 0 whatever it did: a secret not read back is not kept.
  await expect(
    keychainOf("darwin", fakeSecurity("", "other").run, untouched)!.write("rsva-session", "a@b.co", "sess_1"),
  ).rejects.toThrow(/could not keep/);
  const remove = fakeSecurity("", "");
  expect(await keychainOf("darwin", remove.run, untouched)!.remove("rsva-session")).toBe(true);
  expect(remove.calls.length, "two items deleted, the third call finds none").toBe(3);
  expect(await keychainOf("darwin", fakeSecurity().run, untouched)!.remove("rsva-session")).toBe(false);
});

test("keychain on Linux: one item a service under one name, the account not needed to read it; none, or no secret service, rejects", async () => {
  const { items, secrets } = fakeSecrets();
  const k = keychainOf("linux", untouched, () => secrets)!;
  await k.write("rsva-session", "a@b.co", "sess_1");
  expect([...items]).toStrictEqual([[`rsva-session/${SECRET_NAME}`, "sess_1"]]);
  expect(await k.read("rsva-session")).toBe("sess_1");
  await expect(k.read("rsva-bot")).rejects.toThrow(/no secret under rsva-bot/);
  expect(await k.remove("rsva-session")).toBe(true);
  expect(await k.remove("rsva-session")).toBe(false);
  await expect(k.write("rsva-session", "a@b.co", "not url-safe")).rejects.toThrow(/cannot keep/);
  expect(items.size).toBe(0);
  // No daemon: libsecret's reason, said as the secret service's.
  const down = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  const none = keychainOf("linux", untouched, () => ({
    get: () => Promise.reject(down),
    set: () => Promise.reject(down),
    delete: () => Promise.reject(down),
  }))!;
  for (const call of [none.read("rsva-bot"), none.write("rsva-bot", "x", "tok"), none.remove("rsva-bot")])
    expect(
      await call.then(
        () => expect.unreachable("it resolved"),
        (e: unknown) => e,
      ),
    ).toSatisfy((e) => /^Error: keychain: the secret service: Cannot autolaunch/.test(String(e)));
});
