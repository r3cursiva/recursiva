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
 * `bodyLimit` of them, a few bodies read at once. A body still arriving after READ_MS is a 408: its read is cancelled, and
 * only then is its slot given back, so a client that drips a byte now and then holds a slot for READ_MS at most.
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
    bodyReadMs: READ_MS,
    before: (req) => {
      const client = clientKey(req.ip);
      const mine = byClient.get(client) ?? 0;
      if (reading >= READING_MAX || mine >= READING_PER_CLIENT)
        return answer(503, { error: "busy", message: "too many deliveries at once" }, { "retry-after": "5" });
      reading++;
      byClient.set(client, mine + 1);
      let held = true;
      slots.set(req, () => {
        if (held) {
          reading--;
          const left = byClient.get(client)! - 1;
          if (left) byClient.set(client, left);
          else byClient.delete(client);
        }
        held = false;
      });
    },
    // Read: the slot is free again, before the handler runs.
    pre: (req) => free(req),
    // Refused, failed or too slow (408) while reading: the read has stopped.
    done: free,
  };
}
