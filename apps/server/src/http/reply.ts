// What a route returns, and how it becomes a Response. A route returns a value (sent as JSON with 200), an `answer` (a
// status, a body and headers), or a Response it built itself. The Response is made once, at the end of the route's chain
// (route.ts): JSON over 1 KB compressed in the encoding the client takes, the security headers added.
import type { Readable } from "node:stream";
import { Readable as NodeReadable } from "node:stream";
import { compressBody, pickEncoding } from "../compress.ts";

type HeaderValue = string | number | readonly string[];
export type Headers_ = Record<string, HeaderValue | undefined>;

/** A status, a body and headers: a route's reply that is not a plain 200. */
export class Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers_;
  constructor(status: number, body?: unknown, headers: Headers_ = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/** A reply with this status, body (JSON unless a Uint8Array, string, stream or Blob) and headers. */
export const answer = (status: number, body?: unknown, headers?: Headers_) => new Answer(status, body, headers);

const JSON_TYPE = "application/json; charset=utf-8";

type ResponseBody = ConstructorParameters<typeof Response>[0];

const isStream = (b: unknown): b is ReadableStream | Readable =>
  b instanceof ReadableStream || b instanceof NodeReadable;

/** The body as Bun sends it and the content type it implies, unless the route set one. */
function encodeBody(body: unknown): { body: ResponseBody | null; type?: string; json?: string } {
  if (body === undefined) return { body: null };
  if (typeof body === "string") return { body, type: "text/plain; charset=utf-8" };
  if (body instanceof Uint8Array || body instanceof ArrayBuffer)
    return { body: body as ResponseBody, type: "application/octet-stream" };
  if (body instanceof Blob) return { body };
  if (body instanceof NodeReadable)
    return { body: NodeReadable.toWeb(body) as ReadableStream, type: "application/octet-stream" };
  if (isStream(body)) return { body, type: "application/octet-stream" };
  const json = JSON.stringify(body);
  return { body: json, type: JSON_TYPE, json };
}

export interface FinishOptions {
  /** Security headers of every response; a route's own content-security-policy replaces the common one. */
  security: Record<string, string>;
  acceptEncoding: string | null;
}

function setHeaders(h: Headers, add: Headers_): void {
  for (const [k, v] of Object.entries(add)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) h.append(k, x);
    else h.set(k, String(v));
  }
}

function withSecurity(h: Headers, security: Record<string, string>): void {
  for (const [k, v] of Object.entries(security)) if (!h.has(k)) h.set(k, v);
}

/** A route's result as the Response that goes out. */
export async function finish(result: unknown, o: FinishOptions): Promise<Response> {
  if (result instanceof Response) {
    withSecurity(result.headers, o.security);
    return result;
  }
  const a = result instanceof Answer ? result : new Answer(200, result);
  const headers = new Headers();
  setHeaders(headers, a.headers);
  const { body, type, json } = encodeBody(a.body);
  if (type && !headers.has("content-type")) headers.set("content-type", type);
  let out: ResponseBody | null = body;
  // JSON built per request is compressed here, the one place for it (PLNR-234): over 1 KB, when the client takes it.
  if (
    json !== undefined &&
    !headers.has("content-encoding") &&
    headers.get("content-type")!.startsWith("application/json")
  ) {
    headers.set("vary", "accept-encoding");
    const enc = pickEncoding(o.acceptEncoding ?? undefined);
    const packed = await compressBody(json, enc);
    if (typeof packed !== "string") {
      headers.set("content-encoding", enc!);
      out = packed;
    }
  }
  withSecurity(headers, o.security);
  // A HEAD gets the same Response: Bun sends its headers and length without the body.
  return new Response(out, { status: a.status, headers });
}
