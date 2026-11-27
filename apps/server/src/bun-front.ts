// Under Bun (the prototype, RSVA-654/656), Bun.serve takes PORT. The sync socket is Bun's own WebSocket, so a workspace's
// delta frame reaches its sockets by one server.publish (hub.ts) instead of a send per socket. Every other request goes on
// to Fastify on a unix socket of its own: TEMPORARY, until the routes move to Bun.serve (RSVA-657) and this hop goes.
//
// The hop keeps what a direct connection gave Fastify: Host as sent, the client's address in X-Forwarded-For (Fastify
// trusts the front as its first hop, app.ts `front`), X-Forwarded-Host and -Proto only from a trusted proxy, bodies as
// they are (precompressed files are not decompressed and compressed again).
import { chmodSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FRAME_BYTES } from "@rsva/protocol";
import type { FastifyInstance } from "fastify";
import type { Actor } from "./auth/actor.ts";
import { guardConfig } from "./guard.ts";
import { admit, clientIp, compileTrust, openSocket, refusalText, trustedProxies } from "./socket-gate.ts";
import type { SyncSocket } from "./sync/conn.ts";
import { MAX_BUFFERED, usePublish } from "./sync/hub.ts";

// Bun's types are not a dependency of the prototype: the calls it makes.
interface BunSocket {
  data: Conn;
  readonly readyState: number;
  send(data: string): number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  getBufferedAmount(): number;
}
interface BunServer {
  publish(topic: string, data: string): number;
  upgrade(req: Request, options: { data: Conn }): boolean;
  requestIP(req: Request): { address: string } | null;
  stop(closeActiveConnections?: boolean): Promise<void>;
}
interface BunServeOptions {
  port: number;
  hostname: string;
  fetch(req: Request, server: BunServer): Response | Promise<Response | undefined> | undefined;
  websocket: {
    maxPayloadLength: number;
    perMessageDeflate: boolean;
    backpressureLimit: number;
    closeOnBackpressureLimit: boolean;
    idleTimeout: number;
    sendPings: boolean;
    open(ws: BunSocket): void;
    message(ws: BunSocket, message: string | Buffer): void;
    pong(ws: BunSocket): void;
    close(ws: BunSocket): void;
  };
}
declare const Bun: { serve(options: BunServeOptions): BunServer };
type BunFetchInit = RequestInit & { unix: string; decompress: boolean };

type Event = "message" | "pong" | "close";

/** Bun's socket as the hub and socket.ts take one (sync/conn.ts); Bun's events come per server, so they are relayed here. */
class Conn implements SyncSocket {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  ws: BunSocket | null = null;
  private readonly fns: Record<Event, ((data: string | Buffer) => void)[]> = { message: [], pong: [], close: [] };
  readonly actor: Actor | null;
  readonly headers: IncomingHttpHeaders;
  constructor(actor: Actor | null, headers: IncomingHttpHeaders) {
    this.actor = actor;
    this.headers = headers;
  }
  get readyState() {
    return this.ws?.readyState ?? 0;
  }
  get bufferedAmount() {
    return this.ws?.getBufferedAmount() ?? 0;
  }
  send(frame: string) {
    this.ws?.send(frame);
  }
  close(code: number, reason: string) {
    this.ws?.close(code, reason);
  }
  terminate() {
    this.ws?.terminate();
  }
  ping() {
    this.ws?.ping();
  }
  join(topic: string) {
    this.ws?.subscribe(topic);
  }
  leave(topic: string) {
    // Bun unsubscribes a closed socket by itself, and refuses the call on one.
    if (this.readyState === this.OPEN) this.ws?.unsubscribe(topic);
  }
  on(event: Event, fn: (data: string | Buffer) => void) {
    this.fns[event].push(fn);
    return this;
  }
  emit(event: Event, data: string | Buffer = "") {
    for (const fn of this.fns[event]) fn(data);
  }
}

/** Starts Fastify on its unix socket and Bun.serve in front; resolves with what stops both, once both listen. */
export async function serveFront(app: FastifyInstance, o: { port: number; host: string; socketLiveness?: number }): Promise<() => Promise<void>> {
  const unix = join(tmpdir(), `rsva-${process.pid}.sock`);
  rmSync(unix, { force: true });
  await app.listen({ path: unix });
  // Only this user may talk to Fastify directly: whoever can trusts their own X-Forwarded-For.
  chmodSync(unix, 0o600);

  const guard = guardConfig();
  const trust = compileTrust(trustedProxies());
  const server = Bun.serve({
    port: o.port,
    hostname: o.host,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const peer = srv.requestIP(req)?.address ?? "";
      const headers: IncomingHttpHeaders = Object.fromEntries(req.headers);
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (url.pathname !== "/ws") return new Response(null, { status: 404 });
        try {
          const a = await admit(headers, clientIp({ headers, socket: { remoteAddress: peer } }, trust), guard);
          if ("status" in a) return new Response(null, { status: a.status, statusText: refusalText(a.status), headers: a.retryAfter ? { "retry-after": String(a.retryAfter) } : {} });
          if (srv.upgrade(req, { data: new Conn(a.actor, headers) })) return undefined;
          return new Response(null, { status: 400 });
        } catch (e) {
          app.log.error(e, "socket authentication failed");
          return new Response(null, { status: 500 });
        }
      }
      const fwd = new Headers(req.headers);
      if (trust?.(peer, 1)) fwd.set("x-forwarded-for", [req.headers.get("x-forwarded-for"), peer].filter(Boolean).join(", "));
      else {
        fwd.set("x-forwarded-for", peer);
        fwd.delete("x-forwarded-host");
        fwd.delete("x-forwarded-proto");
      }
      const init: BunFetchInit = { method: req.method, headers: fwd, body: req.body, redirect: "manual", unix, decompress: false };
      return fetch(`http://localhost${url.pathname}${url.search}`, init);
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      // As with `ws` (app.ts): frames are short, and per-connection deflate costs memory.
      perMessageDeflate: false,
      // hub.ts sendFrame drops a socket past MAX_BUFFERED; a published frame is held to the same limit by the runtime.
      backpressureLimit: MAX_BUFFERED,
      closeOnBackpressureLimit: true,
      // socket.ts pings and drops a silent socket itself (LIVENESS_MS), as under Node.
      idleTimeout: 0,
      sendPings: false,
      open(ws) {
        ws.data.ws = ws;
        openSocket(ws.data, ws.data.actor, ws.data.headers, o.socketLiveness);
      },
      message: (ws, m) => ws.data.emit("message", m),
      pong: (ws) => ws.data.emit("pong"),
      close: (ws) => ws.data.emit("close"),
    },
  });
  usePublish((topic, frame) => server.publish(topic, frame));
  app.log.info({ port: o.port, host: o.host, fastify: unix }, "listening through Bun.serve");
  return async () => {
    usePublish(null);
    await server.stop(true);
    rmSync(unix, { force: true });
  };
}
