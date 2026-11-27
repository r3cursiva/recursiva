// The sync socket as the hub and the socket handler use it: Bun's ServerWebSocket behind a thin wrapper (http/serve.ts),
// or a test's stand-in. A socket that joined a workspace's topic takes its delta frames by one publish of its server
// instead of a send per socket (hub.ts).
export interface SyncSocket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly CLOSING: number;
  /** Bytes queued and not yet written to the network. */
  readonly bufferedAmount: number;
  send(frame: string): void;
  close(code: number, reason: string): void;
  /** Drops the connection without a closing handshake. */
  terminate(): void;
  ping(): void;
  on(event: "message", fn: (data: string | Buffer) => void): unknown;
  on(event: "pong", fn: () => void): unknown;
  on(event: "close", fn: () => void): unknown;
  /** Starts taking what is published to `topic`. */
  join?(topic: string): void;
  leave?(topic: string): void;
  /** Its server's publish: one per server, so a frame goes once to every socket of that server on the topic. */
  readonly publisher?: (topic: string, frame: string) => void;
}
