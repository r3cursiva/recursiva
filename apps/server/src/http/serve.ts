// Bun.serve with the app's routes and the sync socket (RSVA-656): the socket is Bun's own, so a workspace's delta frame
// reaches its sockets by one server.publish (sync/hub.ts).
import { MAX_FRAME_BYTES } from "@rsva/protocol";
import type { Server, ServerWebSocket } from "bun";
import type { Actor } from "../auth/actor.ts";
import { admit, openSocket, refusalText } from "../socket-gate.ts";
import type { SyncSocket } from "../sync/conn.ts";
import { MAX_BUFFERED } from "../sync/hub.ts";
import type { App } from "./app.ts";
import { compile, headersOf, type RequestHeaders } from "./route.ts";

type Event = "message" | "pong" | "close";

/** Bun's socket as the hub and socket.ts take one (sync/conn.ts); Bun's events come per server, so they are relayed here. */
class Conn implements SyncSocket {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  ws: ServerWebSocket<Conn> | null = null;
  private readonly fns: Record<Event, ((data: string | Buffer) => void)[]> = { message: [], pong: [], close: [] };
  readonly actor: Actor | null;
  readonly headers: RequestHeaders;
  readonly publisher: (topic: string, frame: string) => void;
  constructor(actor: Actor | null, headers: RequestHeaders, publisher: (topic: string, frame: string) => void) {
    this.actor = actor;
    this.headers = headers;
    this.publisher = publisher;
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

export interface Listening {
  server: Server<Conn>;
  url: string;
  port: number;
  /** Wakes held requests, drops the sockets (clients reconnect and catch up), then waits for requests in flight. */
  close(): Promise<void>;
}

export interface ServeOptions {
  port: number;
  host: string;
}

export function serve(app: App, o: ServeOptions): Listening {
  const sockets = new Set<Conn>();
  const notFound = compile(app.base, {}, null);
  const publisher = (topic: string, frame: string) => void server.publish(topic, frame);
  const server: Server<Conn> = Bun.serve<Conn>({
    port: o.port,
    hostname: o.host,
    // A thrown error never reaches the client as a page with our source: the route chain answers every error itself, and
    // `error` below is the last resort (Bun's development mode is on unless NODE_ENV is production).
    development: false,
    // Bun's default is 10 s of silence, a handler's included. Fastify had no such limit; 75 s keeps the long ones (a
    // Telegram wait holds 25 s, a big snapshot is read before its first byte) and is above Fastify's keep-alive (72 s).
    idleTimeout: 75,
    // Routes hold their own limits while reading (http/body.ts); this is the ceiling over all of them: a file upload.
    maxRequestBodySize: 32 * 1024 * 1024,
    routes: app.table as never,
    async fetch(req, srv) {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return notFound(req, srv as Server<unknown>);
      if (new URL(req.url).pathname !== "/ws") return new Response(null, { status: 404 });
      const headers = headersOf(req);
      try {
        const a = await admit(headers, app.base.ip(req, srv as Server<unknown>), app.base.guard);
        if ("status" in a)
          return new Response(null, {
            status: a.status,
            statusText: refusalText(a.status),
            headers: a.retryAfter ? { "retry-after": String(a.retryAfter) } : {},
          });
        if (srv.upgrade(req, { data: new Conn(a.actor, headers, publisher) })) return undefined;
        return new Response(null, { status: 400 });
      } catch (e) {
        app.log.error(e, "socket authentication failed");
        return new Response(null, { status: 500 });
      }
    },
    error(e) {
      app.log.error(e, "request failed outside a route");
      return new Response(JSON.stringify({ error: "internal", message: "Something went wrong on the server." }), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8", ...app.base.security },
      });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      // Frames are short, and per-connection deflate costs memory.
      perMessageDeflate: false,
      // hub.ts sendFrame drops a socket past MAX_BUFFERED; a published frame is held to the same limit by the runtime.
      backpressureLimit: MAX_BUFFERED,
      closeOnBackpressureLimit: true,
      // socket.ts pings and drops a silent socket itself (LIVENESS_MS).
      idleTimeout: 0,
      sendPings: false,
      open(ws) {
        ws.data.ws = ws;
        sockets.add(ws.data);
        openSocket(ws.data, ws.data.actor, ws.data.headers, app.socketLiveness);
      },
      message: (ws, m) => ws.data.emit("message", m),
      pong: (ws) => ws.data.emit("pong"),
      close: (ws) => {
        sockets.delete(ws.data);
        ws.data.emit("close");
      },
    },
  });
  const port = server.port!;
  return {
    server,
    port,
    url: `http://${o.host.includes(":") ? `[${o.host}]` : o.host}:${port}`,
    async close() {
      await app.runClose();
      for (const c of sockets) c.terminate();
      await server.stop();
    },
  };
}
