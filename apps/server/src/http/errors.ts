// A thrown error as the client sees it: { error, message }, like the routes' own refusals. A 5xx says only "internal":
// drizzle puts the query text and its parameters in the message, so the details go to the log alone.
import { STATUS_CODES } from "node:http";
import { RateLimited } from "../auth/limits.ts";
import { HttpError, txStatus } from "../http.ts";
import { transient } from "../sync/retry.ts";
import { TxError } from "../sync/tx-error.ts";
import type { Log } from "./log.ts";
import { answer, type Answer } from "./reply.ts";

/** A status a thrown error asks for (`statusCode`, as the routes set it), if it is one of 4xx or 5xx. */
const statusOf = (e: unknown): number => {
  const s = (e as { statusCode?: unknown } | null)?.statusCode;
  return typeof s === "number" && s >= 400 && s < 600 ? s : 500;
};

/** The snake_case name of a status: "payload_too_large", "not_found". */
const statusName = (status: number) => (status === 400 ? "invalid" : (STATUS_CODES[status] ?? "error").toLowerCase().replace(/\W+/g, "_"));

export function errorAnswer(err: unknown, log: Log): Answer {
  // A deadlock or a lost connection that outlasted the write pipeline's retries: as a rule nothing was written (only a
  // connection lost during the commit itself leaves that open), so the caller tries again.
  if (transient(err)) {
    log.error({ err }, "database unavailable");
    return answer(503, { error: "unavailable", message: "The database is busy or restarting. Try again." }, { "retry-after": "1" });
  }
  if (err instanceof RateLimited) return answer(429, { error: "rate_limited", message: err.message }, { "retry-after": String(err.retryAfter) });
  if (err instanceof HttpError) return answer(err.status, { error: err.error, message: err.message });
  if (err instanceof TxError) return answer(txStatus(err.code), { error: err.code, message: err.message });
  const status = statusOf(err);
  if (status >= 500) {
    log.error({ err }, "request failed");
    return answer(status, { error: "internal", message: "Something went wrong on the server." });
  }
  const message = err instanceof Error ? err.message : String(err);
  log.info({ err: { message } }, "request refused");
  return answer(status, { error: statusName(status), message });
}
