// The sync socket as the hub and the socket handler use it: the part of `ws`'s WebSocket they call, so a `ws` socket
// (Node) is one as it is, and Bun's ServerWebSocket gets a thin wrapper (bun-front.ts). Only a socket that can join a
// topic (`join`, Bun) takes the workspace's delta frames by one publish instead of a send per socket (hub.ts).
import type { RawData } from "ws";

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
  on(event: "message", fn: (data: RawData | string) => void): unknown;
  on(event: "pong", fn: () => void): unknown;
  on(event: "close", fn: () => void): unknown;
  /** Starts taking what is published to `topic`; absent where publishing is not native (`ws`). */
  join?(topic: string): void;
  leave?(topic: string): void;
}
