// Who may open the sync socket: the same checks for both servers that upgrade one, Node's `upgrade` event with `ws`
// (app.ts) and Bun.serve (bun-front.ts).
import type { IncomingHttpHeaders } from "node:http";
import proxyaddr from "@fastify/proxy-addr";
import { CLOSE_UNAUTHORIZED } from "@rsva/protocol";
import { authenticate, authenticateFrom, needsOrigin, type Actor } from "./auth/actor.ts";
import { rejectStatus, type GuardConfig } from "./guard.ts";
import type { SyncSocket } from "./sync/conn.ts";
import { handleSocket } from "./sync/socket.ts";

/** Behind a reverse proxy (Caddy in production), RSVA_TRUST_PROXY lists its addresses so rate limits see client IPs. */
export const trustedProxies = (env: NodeJS.ProcessEnv = process.env): string[] =>
  env.RSVA_TRUST_PROXY?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];

export type Trust = (addr: string, hop: number) => boolean;
export const compileTrust = (list: string[]): Trust | null => (list.length ? proxyaddr.compile(list) : null);

/** The client's address, as Fastify gives req.ip to a request: through the trusted proxies, if any. */
export function clientIp(req: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string | undefined } }, trust: Trust | null): string {
  return trust ? proxyaddr(req as Parameters<typeof proxyaddr>[0], trust) : (req.socket.remoteAddress ?? "");
}

/** A refusal before the upgrade (the client takes it for the network and retries later), or the upgrade's actor. */
export type Admission = { status: number; retryAfter?: number } | { actor: Actor | null };

/**
 * The Host and Origin guard, then the session or token, behind the same failures limit as requireActor: a flood of wrong
 * secrets here must not read the database either. Without a session the socket still opens (openSocket closes it with
 * CLOSE_UNAUTHORIZED): a browser cannot read the status of a refused upgrade, and the client must tell "sign in again"
 * from "the network is down".
 */
export async function admit(headers: IncomingHttpHeaders, ip: string, guard: GuardConfig): Promise<Admission> {
  const status = rejectStatus(headers, guard);
  if (status) return { status };
  const { actor, retryAfter } = await authenticateFrom(headers, ip);
  return retryAfter ? { status: 429, retryAfter } : { actor };
}

export const refusalText = (status: number) => (status === 429 ? "Too Many Requests" : status === 421 ? "Misdirected Request" : "Forbidden");

/** Serves an upgraded socket as the actor admit found. */
export function openSocket(ws: SyncSocket, actor: Actor | null, headers: IncomingHttpHeaders, livenessMs?: number): void {
  // A browser always sends Origin on a WebSocket; a cookie without one is not a page of ours.
  if (!actor || (needsOrigin(actor) && !headers.origin)) ws.close(CLOSE_UNAUTHORIZED, "sign in first");
  else handleSocket(ws, actor, () => authenticate(headers), livenessMs);
}
