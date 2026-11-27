// A webhook nobody signs in to (GitHub, Resend): the raw body for its signature, and a bound on the bodies read at once.
import { clientKey } from "./http.ts";
import { answer } from "./http/reply.ts";
import type { Ctx, RouteSpec } from "./http/route.ts";

/**
 * Bodies read at once, and how long one may take: nobody is signed in yet, so without these a few hundred slow requests
 * hold the server's memory limit. One client (an address, an IPv6 /64) holds a quarter of them at most, so that a few
 * slow bodies cannot turn every real delivery away: a real one is read in milliseconds, and its sender's several
 * addresses each get their share. A 503 is a failed delivery: Resend delivers it again, GitHub does not (only a
 * Redeliver in the App's settings does), so a GitHub delivery refused here is lost.
 */
const READING_MAX = 8;
const READING_PER_CLIENT = 2;
const READ_MS = 15_000;

/**
 * The spec of a webhook route: its body as raw bytes (a signature covers the bytes sent, not their JSON), at most
 * `bodyLimit` of them, a few bodies read at once. A body still unread after READ_MS gives its slot back; the connection
 * itself ends with the server's idle timeout (http/serve.ts) if the client sends nothing more.
 */
export function rawWebhook(bodyLimit: number): RouteSpec {
  let reading = 0;
  /** Slots held by client; only clients holding one are in it, so it never has more than READING_MAX keys. */
  const byClient = new Map<string, number>();
  const slots = new WeakMap<Ctx, () => void>();
  const free = (req: Ctx) => slots.get(req)?.();
  return {
    body: "bytes",
    bodyLimit,
    before: (req) => {
      const client = clientKey(req.ip);
      const mine = byClient.get(client) ?? 0;
      if (reading >= READING_MAX || mine >= READING_PER_CLIENT) return answer(503, { error: "busy", message: "too many deliveries at once" }, { "retry-after": "5" });
      reading++;
      byClient.set(client, mine + 1);
      let held = true;
      const release = () => {
        if (held) {
          reading--;
          const left = byClient.get(client)! - 1;
          if (left) byClient.set(client, left);
          else byClient.delete(client);
        }
        held = false;
        clearTimeout(timer);
      };
      const timer = setTimeout(release, READ_MS);
      slots.set(req, release);
    },
    // Read: the slot is free again, before the handler runs.
    pre: (req) => free(req),
    // Refused or failed while reading.
    done: free,
  };
}
