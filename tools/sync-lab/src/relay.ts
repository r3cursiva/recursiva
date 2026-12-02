// A TCP relay between the engine and the server: the network a test can break. It works on bytes, so TLS to a real server
// passes through untouched and the same faults apply to a local server and to production.
import type { Socket, SocketHandler, TCPSocketListener } from "bun";

/** One end of a relayed connection: its socket (none until the server's end connects) and the other end. */
interface End {
  socket: Socket<End> | undefined;
  other: End | undefined;
  /** Bytes for this socket it has not taken yet: Bun's sockets do not buffer writes, so they wait here for `drain`. */
  queue: Uint8Array[];
  /** The server's end: what it reads goes down to the client. */
  fromServer: boolean;
  /** The pair was hung up: a server end that connects after it is closed at once. */
  closed: boolean;
}

interface Pair {
  down: End;
  up: End;
}

const makeEnd = (socket: Socket<End> | undefined, fromServer: boolean, other?: End): End => ({
  socket,
  other,
  queue: [],
  fromServer,
  closed: false,
});

/**
 * Writes what the socket takes now and keeps a copy of the rest, in order, for its drain: a chunk Bun hands to `data`
 * is not promised to outlive the call (and Buffer's slice is a view, so the copy is a new Uint8Array).
 */
function send(to: End, chunk: Uint8Array): void {
  if (to.closed) return;
  if (!to.socket || to.queue.length) return void to.queue.push(new Uint8Array(chunk));
  const n = to.socket.write(chunk);
  if (n >= 0 && n < chunk.length) to.queue.push(new Uint8Array(chunk.subarray(n)));
}

function flush(to: End): void {
  while (to.socket && to.queue.length) {
    const chunk = to.queue[0]!;
    const n = to.socket.write(chunk);
    if (n < 0) return void (to.queue.length = 0);
    if (n < chunk.length) return void (to.queue[0] = chunk.subarray(n));
    to.queue.shift();
  }
}

export class Relay {
  private server: TCPSocketListener<End> | undefined;
  private readonly pairs = new Set<Pair>();
  private refusing = false;
  private hanging = false;
  private stalled = false;
  private stalledDown = false;
  latency = 0;
  /** Connections accepted so far. */
  connections = 0;

  private readonly host: string;
  private readonly port: number;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  listen(): Promise<number> {
    this.server = Bun.listen<End>({
      hostname: "127.0.0.1",
      port: 0,
      socket: this.handlers((down) => this.accept(down)),
    });
    return Promise.resolve(this.server.port);
  }

  /** The same handlers for both ends: bytes go to the other end, a close of either closes both. */
  private handlers(open: (s: Socket<End>) => void): SocketHandler<End> {
    return {
      open,
      data: (s, chunk) => this.forward(s.data, chunk),
      drain: (s) => flush(s.data),
      // The other end hung up (FIN) or the socket is gone: the whole pair goes, as a connection without half-open does.
      end: (s) => this.drop(s.data),
      close: (s) => this.drop(s.data),
      error: () => {},
    };
  }

  private accept(socket: Socket<End>): void {
    this.connections++;
    socket.data = makeEnd(socket, false);
    if (this.refusing) return socket.terminate();
    if (this.hanging) return; // the connection stands and nothing ever answers
    const down = socket.data;
    const up = makeEnd(undefined, true, down);
    down.other = up;
    const pair: Pair = { down, up };
    this.pairs.add(pair);
    Bun.connect<End>({
      hostname: this.host,
      port: this.port,
      data: up,
      socket: {
        ...this.handlers((s) => {
          if (up.closed) return void s.end();
          up.socket = s;
          flush(up);
        }),
        // Handled here, so Bun.connect's rejection is not reported as unhandled.
        connectError: () => this.drop(up),
      },
    });
  }

  private forward(from: End | undefined, chunk: Uint8Array): void {
    const to = from?.other;
    // Bytes in a stall are lost, as a dead link loses them: only a resume after a short blip would have saved them,
    // and TCP would have retransmitted those; `blip` holds them instead.
    if (!to || this.stalled || (from.fromServer && this.stalledDown)) return;
    if (this.latency) setTimeout((c: Uint8Array) => send(to, c), this.latency, new Uint8Array(chunk));
    else send(to, chunk);
  }

  /** Closes both ends of the pair `e` belongs to. */
  private drop(e: End | undefined): void {
    for (const p of this.pairs) if (p.down === e || p.up === e) this.pairs.delete(p);
    for (const side of [e, e?.other]) {
      if (!side) continue;
      side.closed = true;
      side.queue.length = 0;
      side.socket?.end();
    }
  }

  /** The link dies without a word: nothing passes either way and neither end is told. */
  stall(): void {
    this.stalled = true;
  }

  /** Only server → client dies: requests still arrive, answers do not (an ack lost on its way back). */
  stallDown(): void {
    this.stalledDown = true;
  }

  /** The link works again for new connections; the old ones stay dead until `cut`, as after a NAT forgets them. */
  heal(): void {
    this.stalled = this.stalledDown = this.refusing = this.hanging = false;
    this.cut();
  }

  /** Every open connection is reset. */
  cut(): void {
    for (const p of this.pairs) {
      p.down.socket?.terminate();
      this.drop(p.down);
    }
  }

  /** New connections are refused (the network is down and says so). */
  refuse(on = true): void {
    this.refusing = on;
    if (on) this.cut();
  }

  /** New connections are accepted and never answered (a captive portal, a dead proxy). */
  hang(on = true): void {
    this.hanging = on;
    if (on) this.cut();
  }

  close(): void {
    this.cut();
    this.server?.stop(true);
  }
}
