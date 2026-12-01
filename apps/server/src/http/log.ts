// The server's log: one JSON object per line on stdout, in the shape the Fastify (pino) log had, so Loki and Grafana read
// it as before: `level` as pino's number, `time` in ms, `pid`, `hostname`, `msg`, the bindings of a child (`reqId` on a
// request's lines), and an error under `err` as { type, message, stack } with its own fields. One line per request,
// written by the route chain (route.ts), instead of Fastify's two: "request completed" with `req`, `res` and
// `responseTime`, as Fastify's second line had them.
import { hostname } from "node:os";

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity } as const;
type LevelName = keyof typeof LEVELS;

type LogFn = (objOrMsg: unknown, msg?: string) => void;

export interface Log {
  readonly level: LevelName;
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  child(bindings: Record<string, unknown>): Log;
}

export interface LogOptions {
  level?: string;
  /** Where lines go instead of stdout: the tests read them. */
  stream?: { write(line: string): void };
}

/** An error as pino's serializer wrote it: its class, message and stack, and its own enumerable fields. */
function serializeError(e: unknown): unknown {
  if (!(e instanceof Error)) return e;
  const out: Record<string, unknown> = { type: e.constructor.name, message: e.message, stack: e.stack };
  for (const [k, v] of Object.entries(e)) if (!(k in out)) out[k] = v instanceof Error ? serializeError(v) : v;
  if (e.cause !== undefined) out.cause = serializeError(e.cause);
  return out;
}

/** Fields of a log call: an Error goes under `err`, an object's own `err` is serialized, anything else is the message. */
function fields(objOrMsg: unknown, msg: string | undefined): Record<string, unknown> {
  if (objOrMsg instanceof Error) return { err: serializeError(objOrMsg), msg: msg ?? objOrMsg.message };
  if (objOrMsg !== null && typeof objOrMsg === "object") {
    const o = { ...(objOrMsg as Record<string, unknown>) };
    if ("err" in o) o.err = serializeError(o.err);
    return msg === undefined ? o : { ...o, msg };
  }
  return { msg: msg === undefined ? String(objOrMsg) : `${String(objOrMsg)} ${msg}` };
}

const HOST = hostname();

export function createLog(opts: LogOptions = {}, bindings: Record<string, unknown> = {}): Log {
  const level = (opts.level ?? "info") as LevelName;
  const min = LEVELS[level] ?? LEVELS.info;
  const write = opts.stream ? (l: string) => opts.stream!.write(l) : (l: string) => void process.stdout.write(l);
  const at =
    (n: number): LogFn =>
    (objOrMsg, msg) => {
      if (n < min) return;
      write(
        JSON.stringify({
          level: n,
          time: Date.now(),
          pid: process.pid,
          hostname: HOST,
          ...bindings,
          ...fields(objOrMsg, msg),
        }) + "\n",
      );
    };
  return {
    level,
    trace: at(LEVELS.trace),
    debug: at(LEVELS.debug),
    info: at(LEVELS.info),
    warn: at(LEVELS.warn),
    error: at(LEVELS.error),
    fatal: at(LEVELS.fatal),
    child: (more) => createLog(opts, { ...bindings, ...more }),
  };
}
