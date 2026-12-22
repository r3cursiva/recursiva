// The system's store of secrets: tokens and the terminal's session, one secret a service. On macOS the Keychain through
// `security`; on Linux the secret service (GNOME Keyring, KWallet) through Bun.secrets over libsecret (RSVA-654); none
// elsewhere, where RSVA_TOKEN and RSVA_SESSION are the way.
//
// macOS stays on `security`, not Bun.secrets (Bun 1.4.5, probed 2026-11-28): Bun.secrets finds an item by service and
// account, and a token is kept under its service with whatever account its owner typed; and a Keychain item trusts the
// program that wrote it: `security` reading one bun wrote asked for the login password, and bun reading one `security`
// wrote hung past 8 s. The items people made with `security add-generic-password` keep working with no prompt.
import { execFile } from "node:child_process";

/** One secret a service: `read` rejects when there is none. */
export interface Keychain {
  read(service: string): Promise<string>;
  /** Keeps a secret under the service and account, replacing one there. Only URL-safe secrets: they need no quoting. */
  write(service: string, account: string, secret: string): Promise<void>;
  /** Forgets the service's secrets; false when there was none. */
  remove(service: string): Promise<boolean>;
}

/** `security` with its arguments and what goes to its stdin; resolves to its output. */
export type Security = (args: string[], input?: string) => Promise<string>;

/** What a platform's store does; `write` checks and reads back around its `set`. */
type Store = Omit<Keychain, "write"> & { set: Keychain["write"] };

/** The name every item has in the Linux secret service. */
export const SECRET_NAME = "rsva";

/** The part of Bun.secrets used here. */
export interface Secrets {
  get(o: { service: string; name: string }): Promise<string | null>;
  set(o: { service: string; name: string; value: string }): Promise<void>;
  delete(o: { service: string; name: string }): Promise<boolean>;
}

const security: Security = (args, input) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile("security", args, (err, out) => (err ? reject(err) : resolve(out.trim())));
    if (input !== undefined) child.stdin!.end(input);
  });

/** The Keychain. A secret goes in on stdin (`security -i`), never in argv, where any process of the Mac could read it. */
function macKeychain(run: Security): Store {
  return {
    read: (service) => run(["find-generic-password", "-s", service, "-w"]),
    set: async (service, account, secret) =>
      void (await run(["-i"], `add-generic-password -U -s ${service} -a ${account} -w ${secret}\n`)),
    /** `security` deletes one item a call, and a service may hold several (one per account, as login kept them before it removed the old one first): each goes. */
    async remove(service) {
      let removed = false;
      // Bounded: a `security` that reports a deletion it did not make must not spin forever.
      for (let i = 0; i < 16; i++) {
        if (
          !(await run(["delete-generic-password", "-s", service]).then(
            () => true,
            () => false,
          ))
        )
          break;
        removed = true;
      }
      return removed;
    },
  };
}

/**
 * The secret service. Bun.secrets finds an item by service and name, and a reader here knows only the service: every
 * item is kept under the one name SECRET_NAME, and the account given to `write` is not kept (nothing reads it back).
 * With no secret service running, every call rejects with libsecret's reason.
 */
function linuxSecrets(secrets: Secrets): Store {
  const at = (service: string) => ({ service, name: SECRET_NAME });
  const said = (e: unknown) => Promise.reject(new Error(`keychain: the secret service: ${(e as Error).message}`));
  return {
    read: (service) =>
      secrets
        .get(at(service))
        .then((v) => v ?? Promise.reject(new Error(`keychain: no secret under ${service}`)), said),
    set: (service, _account, secret) => secrets.set({ ...at(service), value: secret }).catch(said),
    remove: (service) => secrets.delete(at(service)).catch(said),
  };
}

/** The store of this platform, or null where there is none. `run` and `secrets` stand in for `security` and Bun.secrets in tests. */
export function keychainOf(
  platform: NodeJS.Platform,
  run: Security = security,
  secrets: () => Secrets = () => Bun.secrets,
): Keychain | null {
  const store = platform === "darwin" ? macKeychain(run) : platform === "linux" ? linuxSecrets(secrets()) : null;
  if (!store) return null;
  return {
    read: store.read,
    remove: store.remove,
    async write(service, account, secret) {
      if (!/^[\w-]+$/.test(secret) || !/^[\w.@+-]+$/.test(account) || !/^[\w-]+$/.test(service))
        throw new Error("keychain: a secret, account or service it cannot keep");
      await store.set(service, account, secret);
      // `security -i` exits 0 whatever its command did: the secret read back says whether it is kept.
      if ((await store.read(service).catch(() => null)) !== secret)
        throw new Error(`keychain: could not keep the secret under ${service}`);
    },
  };
}

/** This system's store; null where there is none. */
export const keychain = keychainOf(process.platform);

/** The secret kept under the service; rejects when there is none, or no store on this system. */
export const readSecret = (service: string): Promise<string> =>
  keychain ? keychain.read(service) : Promise.reject(new Error(`keychain: none on ${process.platform}`));
