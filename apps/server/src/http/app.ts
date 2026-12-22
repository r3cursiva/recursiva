// The server's routes, collected before Bun.serve starts: each module registers its own with get/post/put/patch/delete,
// as it did on Fastify, and serve.ts hands the table to Bun.serve. Steps that ran as Fastify hooks are in a route's spec
// (route.ts); a group of routes that shares them registers through `scope(spec)`; what ran on close is `onClose`.
import type { Server } from "bun";
import type { Log } from "./log.ts";
import {
  compile,
  type ChainBase,
  type Handler,
  type Method,
  type RouteGeneric,
  type RouteSpec,
  type Step,
} from "./route.ts";

type RouteFn = (req: Request, server: Server<unknown>) => Promise<Response>;
export type RouteTable = Record<string, Partial<Record<Method, RouteFn>>>;

type Register = {
  <G extends RouteGeneric = RouteGeneric>(path: string, handler: Handler<G>): void;
  <G extends RouteGeneric = RouteGeneric>(path: string, spec: RouteSpec, handler: Handler<G>): void;
};

/** What a module registers its routes on: the app itself, or a scope of it. */
export interface Registrar {
  readonly log: Log;
  readonly get: Register;
  readonly post: Register;
  readonly put: Register;
  readonly patch: Register;
  readonly delete: Register;
  readonly options: Register;
  onClose(fn: () => unknown): void;
  /** Routes registered through it take `spec` first: its `pre` runs before theirs, its headers under theirs. */
  scope(spec: RouteSpec): Registrar;
}

const chain = (a: Step | undefined, b: Step | undefined): Step | undefined =>
  a && b ? async (req) => (await a(req)) ?? (await b(req)) : (a ?? b);

/** A route's spec on top of its scope's. */
const mergeSpec = (outer: RouteSpec, inner: RouteSpec): RouteSpec => {
  const merged: RouteSpec = { ...outer, ...inner };
  const pre = chain(outer.pre, inner.pre);
  const before = chain(outer.before, inner.before);
  if (pre) merged.pre = pre;
  if (before) merged.before = before;
  if (outer.headers || inner.headers) merged.headers = { ...outer.headers, ...inner.headers };
  return merged;
};

export class App implements Registrar {
  readonly log: Log;
  readonly base: ChainBase;
  readonly table: RouteTable = {};
  /** How often a socket must answer a protocol ping, ms (sync/socket.ts); the default when unset. */
  socketLiveness: number | undefined;
  private readonly closing: (() => unknown)[] = [];

  constructor(base: ChainBase) {
    this.base = base;
    this.log = base.log;
  }

  add(method: Method, path: string, spec: RouteSpec, handler: Handler): void {
    const methods = (this.table[path] ??= {});
    if (methods[method]) throw new Error(`route registered twice: ${method} ${path}`);
    const fn = compile(this.base, spec, handler);
    methods[method] = fn;
    // Every GET answers HEAD too: Bun sends the GET's headers and length without the body.
    if (method === "GET") methods.HEAD ??= fn;
  }

  readonly get = register(this, {}, "GET");
  readonly post = register(this, {}, "POST");
  readonly put = register(this, {}, "PUT");
  readonly patch = register(this, {}, "PATCH");
  readonly delete = register(this, {}, "DELETE");
  readonly options = register(this, {}, "OPTIONS");

  /** Runs when the server closes, before it stops taking requests (waking held requests, stopping timers). */
  onClose(fn: () => unknown): void {
    this.closing.push(fn);
  }

  async runClose(): Promise<void> {
    for (const fn of this.closing) await fn();
  }

  scope(spec: RouteSpec): Registrar {
    return scoped(this, spec);
  }
}

function register(app: App, outer: RouteSpec, method: Method): Register {
  return ((path: string, a: RouteSpec | Handler, b?: Handler) => {
    const [spec, handler] = typeof a === "function" ? [{}, a] : [a, b!];
    app.add(method, path, mergeSpec(outer, spec), handler);
  }) as Register;
}

function scoped(app: App, outer: RouteSpec): Registrar {
  return {
    log: app.log,
    get: register(app, outer, "GET"),
    post: register(app, outer, "POST"),
    put: register(app, outer, "PUT"),
    patch: register(app, outer, "PATCH"),
    delete: register(app, outer, "DELETE"),
    options: register(app, outer, "OPTIONS"),
    onClose: (fn) => app.onClose(fn),
    scope: (spec) => scoped(app, mergeSpec(outer, spec)),
  };
}
