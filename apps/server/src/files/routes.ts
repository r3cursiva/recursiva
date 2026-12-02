// Files of a workspace (PLNR-50): `PUT /files/:ws/:sha256` uploads, `GET` (and `HEAD`, which the same route answers)
// reads. The browser hashes a file before it uploads it and asks HEAD first, so a file the workspace already
// has costs one request and no bytes.
//
// Access is the workspace's: a member reads and, with issues.write, uploads. Anyone else, signed in or not, gets 404, as
// for a file that does not exist, so an address tells nobody outside the workspace anything.
//
// What a file can do in the browser is cut down to nothing but showing an image: every response carries `CSP: sandbox`
// (no script, no same-origin rights even if the browser renders it), nosniff, and same-origin CORP; only a raster image
// whose bytes prove it (files/sniff.ts) is served inline, everything else (SVG and HTML included) as a download, typed
// application/octet-stream: a file declared text/javascript or text/css must not load as a same-origin script or
// stylesheet, which `script-src 'self'` would allow (the upload keeps its declared type only as the name of what it is).
import { can, GRANT_NAMES, refusal } from "@rsva/policy";
import { FILE_MAX, IMAGE_TYPES, SHA256 } from "@rsva/schema/models";
import { and, eq, sum } from "drizzle-orm";
import { accessBySlug } from "../auth/access.ts";
import { signedIn } from "../auth/routes.ts";
import { db, schema } from "../db.ts";
import { demoMode, NO_UPLOADS } from "../demo/mode.ts";
import { uploads } from "../sync/limits.ts";
import { fileType } from "./sniff.ts";
import { BlobError, type BlobStore, type ByteRange } from "./store.ts";
import type { Registrar } from "../http/app.ts";
import type { Ctx } from "../http/route.ts";
import { Answer, answer } from "../http/reply.ts";

const { blob } = schema;

type Params = { ws: string; sha: string };

/** All files of one workspace together, bytes; RSVA_WORKSPACE_FILES_MAX overrides it. */
const WORKSPACE_FILES_MAX = Number(process.env.RSVA_WORKSPACE_FILES_MAX) || 10 * 2 ** 30;

/** Cached for a year and never revalidated: the address is the content. `private`: only the member's own browser keeps it. */
export const IMMUTABLE = "private, max-age=31536000, immutable";
/** A file is a document of its own, with no rights in the app: no script, no plugins, no requests, no framing. */
export const FILE_CSP =
  "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'";

/** Why a file was not stored, as the upload answers it. */
export class StoreError extends Error {
  readonly status: 400 | 411 | 413 | 429;
  readonly code: string;
  readonly retryAfter: number | undefined;
  constructor(status: StoreError["status"], code: string, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * Stores `length` bytes as the workspace's file `sha` for `userId`, after the workspace's quota and the person's upload
 * budget: the browser's upload and a photo sent to the bot (PLNR-205) go this one way. A file the workspace has is not
 * read again, so it needs no length. `budgetTaken`: the caller took the upload budget before it had the bytes.
 */
export async function storeFile(
  store: BlobStore,
  workspaceId: string,
  userId: string,
  sha: string,
  body: ReadableStream<Uint8Array>,
  length: number,
  contentType: string | undefined,
  budgetTaken = false,
) {
  const [had] = await db
    .select({ size: blob.size, mime: blob.mime })
    .from(blob)
    .where(and(eq(blob.workspaceId, workspaceId), eq(blob.sha256, sha)));
  if (had) return { created: false, ...had };
  if (!Number.isSafeInteger(length) || length < 0)
    throw new StoreError(411, "length_required", "send the file with a Content-Length");
  if (length > FILE_MAX) throw new StoreError(413, "too_large", `a file is at most ${FILE_MAX} bytes`);
  const [used] = await db
    .select({ n: sum(blob.size).mapWith(Number) })
    .from(blob)
    .where(eq(blob.workspaceId, workspaceId));
  if ((used?.n ?? 0) + length > WORKSPACE_FILES_MAX)
    throw new StoreError(413, "quota", `the workspace's files are over ${WORKSPACE_FILES_MAX} bytes`);
  if (!budgetTaken && !uploads.take(userId, length))
    throw new StoreError(429, "rate_limited", "too many uploads", uploads.retryAfter(userId, length));
  let put: { size: number; head: Buffer };
  try {
    put = await store.put(workspaceId, sha, body, Math.min(length, FILE_MAX));
  } catch (e) {
    if (!(e instanceof BlobError)) throw e;
    throw new StoreError(e.code === "too_large" ? 413 : 400, e.code, e.message);
  }
  const mime = fileType(put.head, contentType);
  await db
    .insert(blob)
    .values({ workspaceId, sha256: sha, size: put.size, mime, createdById: userId })
    .onConflictDoNothing();
  return { created: true, size: put.size, mime };
}

/** `filename` for Content-Disposition: an ASCII fallback and the UTF-8 name (RFC 6266, RFC 8187). */
export function dispositionName(raw: string): string {
  const name =
    raw
      .replace(/[\u0000-\u001f\u007f/\\]/g, "")
      .trim()
      .slice(0, 255) || "file";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["%;]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** One `bytes=a-b` range within `size`; null for none, "bad" for one that cannot be served (several, or out of the file). */
function byteRange(header: string | undefined, size: number): ByteRange | null | "bad" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return "bad";
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : "bad";
}

/** Headers of every answer of the file routes: the file's policy replaces the page's. */
const FILE_HEADERS = { "content-security-policy": FILE_CSP, "cross-origin-resource-policy": "same-origin" };

export function registerFileRoutes(root: Registrar, store: BlobStore): void {
  // The body of an upload is the file itself, of any type: the handler streams it; nothing parses it as JSON or form.
  const app = root.scope({ ...signedIn({ hidden: true }), headers: FILE_HEADERS });
  const NOT_FOUND = answer(404, { error: "not_found" });

  /** The workspace when the actor is a member, else a 404. */
  const member = async (req: Ctx<{ Params: Params }>) => {
    if (!SHA256.test(req.params.sha)) return NOT_FOUND;
    const a = await accessBySlug(req.actor!, req.params.ws);
    return "status" in a ? NOT_FOUND : a;
  };

  app.get<{ Params: Params; Querystring: { name?: string } }>("/files/:ws/:sha", async (req) => {
    const a = await member(req);
    if (a instanceof Answer) return a;
    const [row] = await db
      .select({ size: blob.size, mime: blob.mime })
      .from(blob)
      .where(and(eq(blob.workspaceId, a.workspaceId), eq(blob.sha256, req.params.sha)));
    if (!row) return NOT_FOUND;
    const etag = `"${req.params.sha}"`;
    const image = IMAGE_TYPES.has(row.mime);
    const headers = {
      "cache-control": IMMUTABLE,
      etag,
      "accept-ranges": "bytes",
      "content-type": image ? row.mime : "application/octet-stream",
      "content-disposition": `${image ? "inline" : "attachment"}; ${dispositionName(req.query.name ?? req.params.sha)}`,
    };
    if (req.headers["if-none-match"] === etag) return answer(304, undefined, headers);
    const range = byteRange(req.headers.range, row.size);
    if (range === "bad") return answer(416, undefined, { ...headers, "content-range": `bytes */${row.size}` });
    if (req.method === "HEAD") return answer(200, undefined, { ...headers, "content-length": row.size });
    if (!range)
      return answer(200, store.get(a.workspaceId, req.params.sha), { ...headers, "content-length": row.size });
    return answer(206, store.get(a.workspaceId, req.params.sha, range), {
      ...headers,
      "content-range": `bytes ${range.start}-${range.end}/${row.size}`,
      "content-length": range.end - range.start + 1,
    });
  });

  app.put<{ Params: Params }>("/files/:ws/:sha", { body: "stream" }, async (req) => {
    const a = await member(req);
    if (a instanceof Answer) return a;
    if (demoMode) return answer(403, NO_UPLOADS);
    // An upload attaches nothing by itself: a file goes on an issue (issues.write) or into a comment's text (comments.write).
    if (!can(a.viewer, "issues.write") && !can(a.viewer, "comments.write"))
      return answer(403, {
        error: "forbidden",
        message:
          a.viewer.scope === "custom"
            ? `the token lacks ${GRANT_NAMES["issues.write"]} or ${GRANT_NAMES["comments.write"]}`
            : refusal(a.viewer, "issues.write", "upload files"),
      });
    const sha = req.params.sha;
    const length = req.headers["content-length"] ? Number(req.headers["content-length"]) : NaN;
    const body = req.body instanceof ReadableStream ? (req.body as ReadableStream<Uint8Array>) : new Blob().stream();
    try {
      const { created, size, mime } = await storeFile(
        store,
        a.workspaceId,
        req.actor!.userId,
        sha,
        body,
        length,
        req.headers["content-type"],
      );
      return answer(created ? 201 : 200, { ok: true, sha256: sha, size, mime });
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      return answer(
        e.status,
        { error: e.code, message: e.message },
        e.retryAfter !== undefined ? { "retry-after": String(e.retryAfter) } : {},
      );
    }
  });
}
