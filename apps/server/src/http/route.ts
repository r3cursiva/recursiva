// Routes on Bun.serve's own router (RSVA-660, plan: docs/research/bun-http-2026-11-27.md). Each route is compiled once,
// when it is registered, into one function: the checks every request passes (an undecodable URL, a NUL byte, the Host
// and Origin guard), the route's `before` step, its body, its `pre` steps (sign-in), the handler, the Response with the
// security headers and JSON compression, an error as { error, message }, and one log line. What Fastify spread over
// hooks and scopes is visible in the route's spec.
import type { BunRequest, Server } from "bun";
import type { Actor } from "../auth/actor.ts";
import { rejectStatus, type GuardConfig } from "../guard.ts";
import { hasNul, redactUrl } from "../http.ts";
import { DEFAULT_BODY_LIMIT, readBody, type BodyKind } from "./body.ts";
import { errorAnswer } from "./errors.ts";
import type { Log } from "./log.ts";
import { answer, finish, type Answer } from "./reply.ts";

/** A request's headers as a plain object: lower-case names, a repeated header joined into one value (Fetch's Headers). */
export type RequestHeaders = Readonly<Record<string, string | undefined>>;
export const headersOf = (req: Request): RequestHeaders => Object.fromEntries(req.headers);

export type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export interface RouteGeneric {
  Params?: unknown;
  Querystring?: unknown;
  Body?: unknown;
}
/** A request as a route sees it: Fastify's field names, so handlers read as they did. */
export interface Ctx<G extends RouteGeneric = RouteGeneric> {
  readonly raw: Request;
  readonly server: Server<unknown>;
  readonly method: string;
  /** Path and query, as sent. */
  readonly url: string;
  /** Typed by the route's generic, as on Fastify; unknown without it. */
  readonly params: G["Params"];
  readonly query: G["Querystring"];
  readonly body: G["Body"];
  readonly headers: RequestHeaders;
  /** The client's address: the socket's, or through the trusted proxies. */
  readonly ip: string;
  readonly log: Log;
  /** Aborted when the client goes away. */
  readonly signal: AbortSignal;
  /** The signed-in person or token, set by the `signedIn` step (auth/routes.ts). */
  actor: Actor | null;
}

export type Handler<G extends RouteGeneric = RouteGeneric> = (req: Ctx<G>) => unknown;
/** A step before the handler: an Answer ends the request with it. */
export type Step = (req: Ctx) => Answer | void | Promise<Answer | void>;

export interface RouteSpec {
  /** Before the body is read: a stranger's request costs nothing (a webhook's secret, its reading slot). */
  before?: Step;
  /** After the body is read, before the handler: sign-in (`signedIn`). */
  pre?: Step;
  /** How the body is read; JSON by default. */
  body?: BodyKind;
  /** At most this many bytes of body; 1 MiB by default. */
  bodyLimit?: number;
  /** Content types a `bytes` body takes. */
  bodyTypes?: RegExp;
  /** The body must arrive within this many ms, or the request is a 408 (a webhook nobody signed in to). */
  bodyReadMs?: number;
  /** Runs once the response is made or the request failed: a step's cleanup. */
  done?: (req: Ctx) => void;
  /** Headers on every answer of the route, the content-security-policy among them replacing the common one. */
  headers?: Record<string, string>;
  /** Headers of this request on every answer of the route, errors included (CORS for the landing's origin). */
  headersFor?: (req: Ctx) => Record<string, string> | undefined;
}

export interface ChainBase {
  log: Log;
  guard: GuardConfig;
  /** Security headers of every response. */
  security: Record<string, string>;
  /** The client's address of a request. */
  ip(req: Request, server: Server<unknown>): string;
}

const URL_UNDECODABLE = { error: "invalid", message: "The URL cannot be decoded or is too long." };
const URL_NUL = { error: "invalid", message: "The URL contains a NUL byte." };

/** Path and query of a request URL, as sent. */
const pathOf = (url: string) => url.slice(url.indexOf("/", url.indexOf("//") + 2));

function query(search: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of search) {
    const had = out[k];
    out[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v];
  }
  return out;
}

let requests = 0;

/**
 * The checks every request passes before any route, 404s included: a URL that cannot be decoded (its body and the log
 * do not repeat it: it may hold an invite secret), a NUL byte (Postgres refuses NUL in text), then the guard.
 */
function refuse(url: string, path: string, method: string, headers: RequestHeaders, guard: GuardConfig): Answer | null {
  try {
    decodeURIComponent(path);
  } catch {
    return answer(400, URL_UNDECODABLE);
  }
  if (hasNul(url)) return answer(400, URL_NUL);
  if (method === "GET" && path === "/healthz") return null;
  const status = rejectStatus(headers, guard, path);
  return status ? answer(status, { error: "forbidden_origin" }) : null;
}

/** One function per route: Bun.serve calls it with the request and the server. */
export function compile(base: ChainBase, spec: RouteSpec, handler: Handler | null) {
  const body = {
    kind: spec.body ?? "json",
    limit: spec.bodyLimit ?? DEFAULT_BODY_LIMIT,
    ...(spec.bodyTypes ? { types: spec.bodyTypes } : {}),
    ...(spec.bodyReadMs === undefined ? {} : { readMs: spec.bodyReadMs }),
  };
  return async (req: Request, server: Server<unknown>): Promise<Response> => {
    const started = performance.now();
    const url = pathOf(req.url);
    const q = url.indexOf("?");
    const headers = headersOf(req);
    const log = base.log.child({ reqId: `req-${++requests}` });
    const ip = base.ip(req, server);
    const ctx: Ctx = {
      raw: req,
      server,
      method: req.method,
      url,
      params: (req as BunRequest).params ?? {},
      query: q < 0 ? {} : query(new URLSearchParams(url.slice(q + 1))),
      body: undefined,
      headers,
      ip,
      log,
      signal: req.signal,
      actor: null,
    };
    let result: unknown;
    try {
      result =
        refuse(url, q < 0 ? url : url.slice(0, q), req.method, headers, base.guard) ??
        (await run(ctx, spec, body, handler));
    } catch (e) {
      result = errorAnswer(e, log);
    } finally {
      spec.done?.(ctx);
    }
    const extra = spec.headersFor?.(ctx);
    const withRoute = spec.headers || extra ? { ...base.security, ...spec.headers, ...extra } : base.security;
    const res = await finish(result, { security: withRoute, acceptEncoding: req.headers.get("accept-encoding") });
    const peer = server.requestIP(req);
    log.info(
      {
        req: {
          method: req.method,
          url: redactUrl(url),
          host: headers.host,
          remoteAddress: ip,
          ...(peer?.port ? { remotePort: peer.port } : {}),
        },
        res: { statusCode: res.status },
        responseTime: performance.now() - started,
      },
      "request completed",
    );
    return res;
  };
}

async function run(
  ctx: Ctx,
  spec: RouteSpec,
  body: Parameters<typeof readBody>[1],
  handler: Handler | null,
): Promise<unknown> {
  if (!handler) return answer(404, { error: "not_found" });
  const early = await spec.before?.(ctx);
  if (early) return early;
  (ctx as { body: unknown }).body = await readBody(ctx.raw, body);
  const refused = await spec.pre?.(ctx);
  if (refused) return refused;
  return handler(ctx);
}
