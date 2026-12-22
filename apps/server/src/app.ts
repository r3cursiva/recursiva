// The server's routes without listening: main.ts starts them on Bun.serve (http/serve.ts), tests on a random port.
import {
  FEEDS_MAX_IDS,
  HISTORY_LEVELS,
  VIEWER_HEADERS,
  isHistoryLevel,
  settingsHeaders,
  type WorkspaceListItem,
} from "@rsva/protocol";
import { UUID } from "@rsva/schema/models";
import { count, eq, inArray } from "drizzle-orm";
import { registerAgentApi } from "./api.ts";
import { accessById, accessBySlug, granted, workspacesOf } from "./auth/access.ts";
import { canonicalZone, readSettings } from "./auth/account.ts";
import { RateLimited } from "./auth/limits.ts";
import { mailerFromEnv, PUBLIC_ORIGIN, type Mailer } from "./auth/mail.ts";
import { registerPictureRoutes } from "./auth/picture.ts";
import { registerAuthRoutes, signedIn } from "./auth/routes.ts";
import { fromBrotli, pickEncoding } from "./compress.ts";
import { db, schema } from "./db.ts";
import { registerFileRoutes } from "./files/routes.ts";
import { blobStoreFromEnv, type BlobStore } from "./files/store.ts";
import { projectPulls } from "./github/pull.ts";
import { registerGithub, type GithubRouteOptions } from "./github/routes.ts";
import { guardConfig, type GuardConfig } from "./guard.ts";
import { securityHeaders } from "./headers.ts";
import { App } from "./http/app.ts";
import { createLog } from "./http/log.ts";
import { answer } from "./http/reply.ts";
import { inboundFromEnv, registerInbound, type InboundConfig } from "./mail/inbound.ts";
import { registerDigestExample } from "./notify/digest.ts";
import { registerNotifyRoutes } from "./notify/prefs.ts";
import { registerPush } from "./notify/push.ts";
import { registerUnsubscribe } from "./notify/unsubscribe.ts";
import { pushFromEnv, type PushApi } from "./notify/web-push.ts";
import { clientIp, compileTrust, trustedProxies } from "./socket-gate.ts";
import { pickVariant, type StaticFile } from "./static.ts";
import { readCycleProgress } from "./sync/cycles.ts";
import { readFeeds } from "./sync/feeds.ts";
import { metered, readHistory } from "./sync/history.ts";
import { bootstraps } from "./sync/limits.ts";
import { isServerTime } from "./sync/log.ts";
import { readProjectHistory } from "./sync/project-history.ts";
import { brotliSnapshot } from "./sync/snapshot-cache.ts";
import { telegramFromEnv, type TelegramApi } from "./telegram/api.ts";
import { registerTelegram, type TelegramOptions } from "./telegram/routes.ts";
import { WaitlistNotifier } from "./telegram/waitlist.ts";
import { registerWaitlist } from "./waitlist.ts";
import { registerWorkspaceApi } from "./workspaces.ts";

export interface AppOptions {
  files?: Map<string, StaticFile>;
  guard?: GuardConfig;
  logLevel?: string;
  /** Where the log goes instead of stdout: the tests read it. */
  logStream?: { write(line: string): void };
  /** Sign-in codes go out through it; by default Resend or, on a loopback-only server, the log (auth/mail.ts). */
  mailer?: Mailer;
  /** Where uploaded files go; by default RSVA_FILES_DIR (files/store.ts). */
  blobs?: BlobStore;
  /** The GitHub integration's settings; by default from the environment (github/api.ts). */
  github?: GithubRouteOptions;
  /** The Telegram bot; by default TELEGRAM_BOT_TOKEN's (telegram/api.ts), none without it. */
  telegram?: TelegramOptions | null;
  /** Sign-in codes also go to linked chats through it (PLNR-215): only the live server's bot (main.ts); none by default. */
  signInTelegram?: TelegramApi | null;
  /** Push notifications (RSVA-647); by default RSVA_VAPID_PUBLIC_KEY's and RSVA_VAPID_PRIVATE_KEY's, none without them. */
  push?: PushApi | null;
  /** Replies by email (PLNR-211); by default RSVA_REPLY_DOMAIN's with Resend's webhook secret and key, none without them. */
  inbound?: InboundConfig | null;
  /** How often a socket must answer a protocol ping, ms (sync/socket.ts). */
  socketLiveness?: number;
}

export function buildApp(opts: AppOptions = {}): App {
  const files = opts.files ?? new Map<string, StaticFile>();
  const guard = opts.guard ?? guardConfig();
  // Behind a reverse proxy (Caddy in production), RSVA_TRUST_PROXY lists its addresses so rate limits see client IPs.
  const trust = compileTrust(trustedProxies());
  const log = createLog({
    level: opts.logLevel ?? process.env.LOG_LEVEL ?? "info",
    ...(opts.logStream ? { stream: opts.logStream } : {}),
  });
  const app = new App({
    log,
    guard,
    security: securityHeaders(files, guard),
    ip: (req, server) =>
      clientIp(
        {
          headers: { "x-forwarded-for": req.headers.get("x-forwarded-for") ?? undefined },
          socket: { remoteAddress: server.requestIP(req)?.address },
        },
        trust,
      ),
  });
  app.socketLiveness = opts.socketLiveness;
  const mailer = opts.mailer ?? mailerFromEnv(process.env, (msg) => log.warn(msg));

  // Liveness only: memory and the number of open sockets would tell anyone how busy the server is. The operator reads
  // memory from the process (`docker stats`, `ps`); the perf check does the same with the server it starts.
  app.get("/healthz", () => ({ ok: true }));

  registerAuthRoutes(app, mailer, opts.signInTelegram ?? null);
  const telegram = opts.telegram !== undefined ? opts.telegram : telegramFromEnv();
  const inbound = opts.inbound !== undefined ? opts.inbound : inboundFromEnv();
  const push = opts.push !== undefined ? opts.push : pushFromEnv();
  registerNotifyRoutes(app, telegram, inbound?.domain ?? null, push);
  registerPush(app, push);
  const blobs = opts.blobs ?? blobStoreFromEnv();
  registerTelegram(app, telegram, mailer, blobs);
  registerInbound(app, inbound, mailer, PUBLIC_ORIGIN ?? "");
  registerUnsubscribe(app);
  const waitlistNotifier = telegram ? new WaitlistNotifier(telegram.api, app.log) : null;
  if (waitlistNotifier) app.onClose(() => waitlistNotifier.stop());
  registerWaitlist(app, guard, waitlistNotifier);
  registerDigestExample(app);
  const signedInOnly = signedIn();

  // Workspace snapshot: NDJSON, compressed as a stream.
  app.get<{ Querystring: { ws?: string; project?: string } }>("/sync/bootstrap", signedInOnly, async (req) => {
    // Before any read: a snapshot is the whole workspace (RSVA-608).
    const userId = req.actor!.userId;
    if (!bootstraps.take(userId, 1))
      throw new RateLimited(bootstraps.retryAfter(userId, 1), "too many snapshot requests");
    // The viewer's settings (PLNR-210) are read in parallel with the access check: one row by primary key.
    const [access, settings] = await Promise.all([
      accessBySlug(req.actor!, req.query.ws ?? "").then(granted),
      readSettings(req.actor!.userId),
    ]);
    const enc = pickEncoding(req.headers["accept-encoding"]);
    const headers = {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store",
      vary: "accept-encoding",
      [VIEWER_HEADERS.me]: req.actor!.userId,
      [VIEWER_HEADERS.role]: access.role,
      ...settingsHeaders(settings),
    };
    // Every request is served from the compressed-snapshot cache: every current browser takes brotli as it is, anything
    // else gets it decompressed as a stream (and gzipped if asked), not a new read of the workspace (RSVA-608).
    const { body, quality } = await brotliSnapshot(access.slug, req.query.project);
    if (enc === "br") {
      // The brotli level of this body (5 at once, 11 after the background recompression): for the perf checks.
      return answer(200, body, { ...headers, "content-encoding": "br", "x-snapshot-quality": String(quality) });
    }
    return answer(200, fromBrotli(body, enc), enc ? { ...headers, "content-encoding": enc } : headers);
  });

  const badUntil = () => answer(400, { error: "invalid", message: "until: a time from an answer's older" });
  /** A page of history (an issue's or a project's): over the reader's budget, missing, or the page itself, never cached. */
  const sendPage = (h: object | null | "rate_limited") => {
    if (h === "rate_limited") throw new RateLimited(60, "too many history requests");
    if (!h) return answer(404);
    return answer(200, h, { "cache-control": "no-store" });
  };

  // Workspaces the viewer can open, with their own role there, for the switcher and the "not found" screen. A token
  // opens its one workspace.
  app.get("/sync/workspaces", signedInOnly, async (req) => {
    const { workspace, member } = schema;
    const actor = req.actor!;
    // Only workspaces the viewer may open: a guest's are left out until guests can open anything.
    const mine = (await workspacesOf(actor.userId, "read")).filter(
      (w) => !actor.token || actor.token.workspaceId === w.id,
    );
    const role = new Map(mine.map((r) => [r.id, r.role as WorkspaceListItem["role"]]));
    const rows = role.size
      ? await db
          .select({
            id: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
            color: workspace.color,
            members: count(member.userId),
          })
          .from(workspace)
          .leftJoin(member, eq(member.workspaceId, workspace.id))
          .where(inArray(workspace.id, [...role.keys()]))
          .groupBy(workspace.id)
          .orderBy(workspace.name)
      : [];
    return rows.map(({ id, ...r }): WorkspaceListItem => ({ ...r, role: role.get(id)! }));
  });

  // Description, comments, reactions and history of an issue: loaded when it is opened, then kept live by deltas.
  // One page of it (sync/history.ts); `until` asks for the page before an answer's `older`.
  app.get<{ Params: { id: string }; Querystring: { until?: string } }>(
    "/sync/history/:id",
    signedInOnly,
    async (req) => {
      // Not a UUID cannot be an issue; without this check Postgres rejects the cast and the client gets a 500.
      if (!UUID.test(req.params.id)) return answer(404);
      const until = req.query.until;
      if (until !== undefined && !isServerTime(until)) return badUntil();
      // Access first, from the issue's workspace; someone else's issue answers like a missing one.
      const [i] = await db
        .select({ ws: schema.issue.workspaceId })
        .from(schema.issue)
        .where(eq(schema.issue.id, req.params.id));
      if (!i || "status" in (await accessById(req.actor!, i.ws))) return answer(404);
      return sendPage(await readHistory(req.actor!.userId, req.params.id, until));
    },
  );

  // Activity of many issues at once, for the browser to keep and open them without a request (PLNR-80). A POST: a list of
  // ids may not fit a URL.
  app.post<{ Querystring: { ws?: string }; Body: { ids?: unknown } | null }>(
    "/sync/feeds",
    signedInOnly,
    async (req) => {
      const access = granted(await accessBySlug(req.actor!, req.query.ws ?? ""));
      const ids = req.body?.ids;
      if (
        ids !== undefined &&
        !(
          Array.isArray(ids) &&
          ids.length <= FEEDS_MAX_IDS &&
          ids.every((id) => typeof id === "string" && UUID.test(id))
        )
      ) {
        return answer(400, { error: "invalid", message: `ids: up to ${FEEDS_MAX_IDS} issue ids` });
      }
      return sendPage(await readFeeds(req.actor!.userId, access.workspaceId, ids as string[] | undefined));
    },
  );

  // A project's history (PLNR-71): its issues' changes and comments at a level, newest first, a page at a time. Without a
  // project, the whole workspace's that `ws` names (RSVA-643).
  app.get<{ Querystring: { project?: string; ws?: string; level?: string; until?: string } }>(
    "/sync/project-history",
    signedInOnly,
    async (req) => {
      const { project: projectId, ws, level, until } = req.query;
      if (projectId === undefined ? !ws : !UUID.test(projectId)) return answer(404);
      if (!isHistoryLevel(level))
        return answer(400, { error: "invalid", message: `level: one of ${HISTORY_LEVELS.join(", ")}` });
      if (until !== undefined && !isServerTime(until)) return badUntil();
      if (projectId === undefined) {
        const access = await accessBySlug(req.actor!, ws!);
        if ("status" in access) return answer(404);
        return sendPage(await readProjectHistory(req.actor!.userId, { workspaceId: access.workspaceId }, level, until));
      }
      const [p] = await db
        .select({ ws: schema.project.workspaceId })
        .from(schema.project)
        .where(eq(schema.project.id, projectId));
      if (!p || "status" in (await accessById(req.actor!, p.ws))) return answer(404);
      return sendPage(await readProjectHistory(req.actor!.userId, { projectId }, level, until));
    },
  );

  // A cycle's burn-up (PLNR-63): the counts of its days that are over, in the viewer's zone (`tz`, UTC without it); the
  // client adds today from its own data.
  app.get<{ Params: { id: string }; Querystring: { tz?: string } }>(
    "/sync/cycle-progress/:id",
    signedInOnly,
    async (req) => {
      if (!UUID.test(req.params.id)) return answer(404);
      const tz = req.query.tz === undefined ? "UTC" : req.query.tz.length <= 64 ? canonicalZone(req.query.tz) : null;
      if (!tz) return answer(400, { error: "invalid", message: "tz is not a time zone" });
      const [c] = await db
        .select({ ws: schema.cycle.workspaceId })
        .from(schema.cycle)
        .where(eq(schema.cycle.id, req.params.id));
      if (!c || "status" in (await accessById(req.actor!, c.ws))) return answer(404);
      return sendPage(await readCycleProgress(req.actor!.userId, req.params.id, tz));
    },
  );

  // A project's open pull requests (RSVA-519, RSVA-572), for its home's widget: their links are not in the snapshot.
  app.get<{ Params: { id: string } }>("/sync/project-pulls/:id", signedInOnly, async (req) => {
    if (!UUID.test(req.params.id)) return answer(404);
    const [p] = await db
      .select({ ws: schema.project.workspaceId })
      .from(schema.project)
      .where(eq(schema.project.id, req.params.id));
    if (!p || "status" in (await accessById(req.actor!, p.ws))) return answer(404);
    return sendPage(
      await metered(req.actor!.userId, 4096, async () => ({ pulls: await projectPulls(db, req.params.id) })),
    );
  });

  registerAgentApi(app, mailer);
  registerWorkspaceApi(app, mailer);
  registerFileRoutes(app, blobs);
  registerPictureRoutes(app);
  registerGithub(app, opts.github);

  app.get("/*", (req) => {
    const path = req.url.split("?", 1)[0]!;
    // Any path without an extension is an app route: serve the shell.
    const file = files.get(path) ?? (path.includes(".") ? undefined : files.get("/index.html"));
    if (!file) return answer(404);
    const headers = {
      "content-type": file.type,
      "cache-control": file.cacheControl,
      etag: file.etag,
      vary: "accept-encoding",
    };
    if (req.headers["if-none-match"] === file.etag) return answer(304, undefined, headers);
    const v = pickVariant(file, req.headers["accept-encoding"]);
    return answer(200, v.body, v.encoding ? { ...headers, "content-encoding": v.encoding } : headers);
  });
  return app;
}
