import assert from "node:assert/strict";
import { test } from "bun:test";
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
  assert.ok(keychainOf("darwin", fakeSecurity().run, untouched));
  assert.ok(keychainOf("linux", untouched, () => fakeSecrets().secrets));
  assert.equal(keychainOf("win32", untouched, untouched), null);
  assert.equal(keychainOf("freebsd", untouched, untouched), null);
});

test("keychain on macOS: the secret on stdin, read back by service alone; every item of a service forgotten", async () => {
  const write = fakeSecurity("", "sess_1");
  await keychainOf("darwin", write.run, untouched)!.write("rsva-session", "a@b.co", "sess_1");
  assert.deepEqual(write.calls, [
    { args: ["-i"], input: "add-generic-password -U -s rsva-session -a a@b.co -w sess_1\n" },
    { args: ["find-generic-password", "-s", "rsva-session", "-w"] },
  ]);
  // `security -i` exits 0 whatever it did: a secret not read back is not kept.
  await assert.rejects(keychainOf("darwin", fakeSecurity("", "other").run, untouched)!.write("rsva-session", "a@b.co", "sess_1"), /could not keep/);
  const remove = fakeSecurity("", "");
  assert.equal(await keychainOf("darwin", remove.run, untouched)!.remove("rsva-session"), true);
  assert.equal(remove.calls.length, 3, "two items deleted, the third call finds none");
  assert.equal(await keychainOf("darwin", fakeSecurity().run, untouched)!.remove("rsva-session"), false);
});

test("keychain on Linux: one item a service under one name, the account not needed to read it; none, or no secret service, rejects", async () => {
  const { items, secrets } = fakeSecrets();
  const k = keychainOf("linux", untouched, () => secrets)!;
  await k.write("rsva-session", "a@b.co", "sess_1");
  assert.deepEqual([...items], [[`rsva-session/${SECRET_NAME}`, "sess_1"]]);
  assert.equal(await k.read("rsva-session"), "sess_1");
  await assert.rejects(k.read("rsva-bot"), /no secret under rsva-bot/);
  assert.equal(await k.remove("rsva-session"), true);
  assert.equal(await k.remove("rsva-session"), false);
  await assert.rejects(k.write("rsva-session", "a@b.co", "not url-safe"), /cannot keep/);
  assert.equal(items.size, 0);
  // No daemon: libsecret's reason, said as the secret service's.
  const down = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  const none = keychainOf("linux", untouched, () => ({ get: () => Promise.reject(down), set: () => Promise.reject(down), delete: () => Promise.reject(down) }))!;
  for (const call of [none.read("rsva-bot"), none.write("rsva-bot", "x", "tok"), none.remove("rsva-bot")]) await assert.rejects(call, /^Error: keychain: the secret service: Cannot autolaunch/);
});
