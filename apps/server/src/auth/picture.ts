// Profile pictures (PLNR-244): `PUT /auth/me/picture` sets the signed-in person's, `DELETE` takes it away, and
// `GET /pictures/<sha256>` serves one.
//
// The browser cuts and encodes the picture (apps/web/src/screens/picture-editor.tsx): one square of PICTURE_SIDE pixels,
// WebP or JPEG, tens of KB. The server only checks it: a PNG, JPEG or WebP by its bytes, at most PICTURE_MAX bytes and
// PICTURE_PIXELS_MAX pixels a side (files/sniff.ts reads the header; nothing here decodes an image), so a small file
// that would take a gigabyte to draw never reaches anyone's avatars.
//
// One picture per person, the same in every workspace: `user.picture` holds its hash and reaches the clients as the name
// does (account.ts), the bytes are a row of `user_picture`. Considered: the workspace's files (files/routes.ts), one copy
// per workspace and a change in each; and a data: URL in the user row, which every snapshot would carry for every member.
//
// A picture is read by the person and whoever shares a workspace with them (a token: in the token's workspace); anyone
// else gets 404, as for a picture that does not exist. Its address is its content: cached for good, never revalidated.
import { PICTURE_MAX, SHA256 } from "@rsva/schema/models";
import { and, eq, exists, or, sql as dsql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, schema } from "../db.ts";
import { demoMode, NO_UPLOADS } from "../demo/mode.ts";
import { FILE_CSP, IMMUTABLE } from "../files/routes.ts";
import { imageSize, sniffImage } from "../files/sniff.ts";
import { uploads } from "../sync/limits.ts";
import { changeOwnRow } from "./account.ts";
import { signedIn } from "./routes.ts";
import type { Registrar } from "../http/app.ts";
import type { RouteSpec } from "../http/route.ts";
import { answer } from "../http/reply.ts";
import { RateLimited } from "./limits.ts";

const { member, user, userPicture } = schema;

/** Types a picture may be: what a canvas encodes. */
const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
/** Largest side the server takes, pixels: room for a picture made elsewhere than this app's editor. */
const PICTURE_PIXELS_MAX = 1024;

/** Sets the person's picture (`bytes` hashing to `sha256`), or takes it away with null. */
async function setPicture(userId: string, picture: { sha256: string; bytes: Buffer } | null): Promise<void> {
  await changeOwnRow(userId, async (tx) => {
    const [u] = await tx.select({ picture: user.picture }).from(user).where(eq(user.id, userId)).for("no key update");
    const to = picture?.sha256 ?? null;
    if (u!.picture === to) return null;
    if (picture) {
      await tx
        .insert(userPicture)
        .values({ userId, ...picture })
        .onConflictDoUpdate({ target: userPicture.userId, set: { ...picture, createdAt: dsql`now()` } });
    } else await tx.delete(userPicture).where(eq(userPicture.userId, userId));
    await tx.update(user).set({ picture: to }).where(eq(user.id, userId));
    return { d: { picture: to }, p: { picture: u!.picture } };
  });
}

export function registerPictureRoutes(app: Registrar): void {
  // The body of an upload is the image itself, 413 past the limit; another type reads as JSON and is refused below.
  const upload: RouteSpec = {
    ...signedIn({ sessionOnly: true }),
    body: "bytes",
    bodyTypes: /^image\//,
    bodyLimit: PICTURE_MAX,
  };
  app.put<{ Body: Buffer }>("/auth/me/picture", upload, async (req) => {
    if (demoMode) return answer(403, NO_UPLOADS);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes))
      return answer(415, {
        error: "unsupported_media_type",
        message: "send the picture as image/webp, image/jpeg or image/png",
      });
    const size = imageSize(bytes);
    if (!size || !PICTURE_TYPES.has(sniffImage(bytes)!))
      return answer(400, { error: "invalid", message: "a picture is a PNG, JPEG or WebP image" });
    if (size.width > PICTURE_PIXELS_MAX || size.height > PICTURE_PIXELS_MAX)
      return answer(400, {
        error: "invalid",
        message: `a picture is at most ${PICTURE_PIXELS_MAX} × ${PICTURE_PIXELS_MAX} pixels`,
      });
    const me = req.actor!.userId;
    if (!uploads.take(me, bytes.length))
      throw new RateLimited(uploads.retryAfter(me, bytes.length), "too many uploads");
    const sha256 = Bun.CryptoHasher.hash("sha256", bytes, "hex");
    await setPicture(me, { sha256, bytes });
    return { picture: sha256 };
  });

  app.delete("/auth/me/picture", signedIn({ sessionOnly: true }), async (req) => {
    await setPicture(req.actor!.userId, null);
    return { picture: null };
  });

  app.get<{ Params: { sha: string } }>("/pictures/:sha", signedIn({ hidden: true }), async (req) => {
    const { sha } = req.params;
    if (!SHA256.test(sha)) return answer(404, { error: "not_found" });
    const actor = req.actor!;
    const mine = alias(member, "mine");
    const theirs = alias(member, "theirs");
    const shared = db
      .select({ x: mine.userId })
      .from(mine)
      .innerJoin(theirs, eq(theirs.workspaceId, mine.workspaceId))
      .where(
        and(
          eq(mine.userId, actor.userId),
          eq(theirs.userId, userPicture.userId),
          actor.token ? eq(mine.workspaceId, actor.token.workspaceId) : undefined,
        ),
      );
    const [row] = await db
      .select({ bytes: userPicture.bytes })
      .from(userPicture)
      .where(
        and(
          eq(userPicture.sha256, sha),
          or(actor.token ? undefined : eq(userPicture.userId, actor.userId), exists(shared)),
        ),
      )
      .limit(1);
    if (!row) return answer(404, { error: "not_found" });
    // postgres.js reads bytea as a Buffer; the schema types it as the Uint8Array it is, for the browser's packages.
    const bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
    const etag = `"${sha}"`;
    const headers = {
      "cache-control": IMMUTABLE,
      etag,
      "content-type": sniffImage(bytes)!,
      "content-disposition": "inline",
      "content-security-policy": FILE_CSP,
      "cross-origin-resource-policy": "same-origin",
    };
    if (req.headers["if-none-match"] === etag) return answer(304, undefined, headers);
    return answer(200, bytes, headers);
  });
}
