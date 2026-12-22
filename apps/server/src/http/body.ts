// Request bodies, read the way each route asks: JSON (the default), raw bytes, a form, or the stream itself, never more
// than the route's limit. What Fastify's content-type parsers did, with the same answers: 413 past the limit, 415 for a
// type the route does not read, 400 for JSON that does not parse or tries to set a prototype.
import { HttpError } from "../http.ts";

/** How a route reads its body. */
export type BodyKind =
  /** application/json (an empty body reads as null) and text/plain as a string; anything else is a 415. */
  | "json"
  /** As bytes (webhooks verify their signature over the exact bytes): any type, or those of `types`. */
  | "bytes"
  /** Any type, read and dropped (a one-click unsubscribe POST carries a form nobody reads). */
  | "ignore"
  /** The body's stream, unread: the route reads it itself (file uploads, counted and hashed as they arrive). */
  | "stream";

export interface BodySpec {
  kind: BodyKind;
  limit: number;
  /** Content types a `bytes` route takes as bytes; others it reads as JSON. */
  types?: RegExp;
  /** The whole body must arrive within this many ms, or the read stops and the request is a 408. */
  readMs?: number;
}

/** Fastify's default limit, kept: 1 MiB. */
export const DEFAULT_BODY_LIMIT = 1024 * 1024;

const tooLarge = () => new HttpError(413, "payload_too_large", "Request body is too large");
const unsupported = (type: string) => new HttpError(415, "unsupported_media_type", `Unsupported Media Type: ${type}`);

/** The media type without parameters, lower-cased; "" when absent. */
const mediaType = (req: Request) => (req.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();

/** Whether the request carries a body at all: a length above 0 or a chunked one. */
const hasBody = (req: Request) =>
  Number(req.headers.get("content-length") ?? 0) > 0 || req.headers.has("transfer-encoding");

/**
 * The body's bytes, at most `limit`: refused by its declared length at once, and counted as it arrives otherwise. With
 * `readMs`, a body still arriving after that long is a 408 and its stream is cancelled: a client that sends a byte now and
 * then never keeps the read (and whatever slot waits on it) going.
 */
async function readBytes(req: Request, limit: number, readMs?: number): Promise<Uint8Array> {
  if (Number(req.headers.get("content-length") ?? 0) > limit) throw tooLarge();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  let late = false;
  const timer =
    readMs === undefined ? undefined : setTimeout(() => ((late = true), void reader.cancel().catch(() => {})), readMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      // A client that goes away mid-body (closed its socket, lost its network) is not a fault of the server: a 400 logged
      // as refused, not an error. Bun rejects the read with a DOMException, "The connection was closed.".
      const { done, value } = await reader.read().catch(() => {
        throw new HttpError(400, "aborted", "The request body was cut off");
      });
      // A cancelled read ends as if the body did: only the flag tells a cut body from a whole one.
      if (late) throw new HttpError(408, "request_timeout", "Request body was not received in time");
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/**
 * JSON that cannot set a prototype: a `__proto__` key, or a `constructor` holding a `prototype`, anywhere in the document
 * is a 400, as Fastify's secure-json-parse answered. JSON.parse makes `__proto__` an own property, not the prototype;
 * the danger is code that later copies or merges the object.
 */
export function parseJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text, (key, v: unknown) => {
      if (
        key === "__proto__" ||
        (key === "constructor" && v !== null && typeof v === "object" && Object.hasOwn(v, "prototype"))
      )
        throw new HttpError(400, "invalid", "Object contains forbidden prototype property");
      return v;
    });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "invalid", "Body is not valid JSON but content-type is set to 'application/json'");
  }
  return value;
}

/** The body as the route asked for it; undefined for a request without one (or a GET). */
export async function readBody(req: Request, spec: BodySpec): Promise<unknown> {
  if (spec.kind === "stream") return req.body;
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const type = mediaType(req);
  if (spec.kind === "ignore") {
    await readBytes(req, spec.limit, spec.readMs);
    return {};
  }
  // A type a `bytes` route does not take is read as any route reads it: JSON or text (the route then refuses it).
  if (spec.kind === "bytes" && (!spec.types || spec.types.test(type)))
    return Buffer.from(await readBytes(req, spec.limit, spec.readMs));
  if (type === "application/json") {
    const text = new TextDecoder().decode(await readBytes(req, spec.limit, spec.readMs));
    // A JSON content type with no body (curl wrappers send it on every DELETE) reads as no body, not a 400.
    return text === "" ? null : parseJson(text);
  }
  if (!hasBody(req)) return undefined;
  if (type === "text/plain") return new TextDecoder().decode(await readBytes(req, spec.limit, spec.readMs));
  throw unsupported(type || "undefined");
}
