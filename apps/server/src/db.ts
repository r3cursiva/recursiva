import type { DocJSON } from "@rsva/schema/models";
import { fromHtml } from "@rsva/editor/html";
import { emptyDoc, isEmptyDoc } from "@rsva/editor/doc";
import * as schema from "@rsva/schema/db";
import { and, eq, isNull, ne, or, sql as dsql, type SQL } from "drizzle-orm";
import { PgJsonb, type AnyPgColumn } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { SQL as BunSQL } from "bun";

const DB_URL = process.env.DATABASE_URL ?? "postgres://rsva:rsva@127.0.0.1:5438/rsva";
const POOL = Number(process.env.DB_POOL ?? 10);

// Bun.sql (RSVA-655) with drizzle's bun-sql driver. Two places where it stores or reads values differently from what
// drizzle expects:
// - Timestamps come back as Date, and drizzle's string mode writes a Date's UTC time with the process's local offset
//   (pg-core timestamp.js), so the process runs in UTC. A Date keeps milliseconds and the columns keep microseconds:
//   where a time read goes back into a comparison (a cursor), it is read as text (exactTime).
// - drizzle sends a jsonb value as JSON text, and Bun.sql encodes a string bound to jsonb as a JSON string: every object
//   would be stored as "{...}". Bun.sql encodes the value itself as JSON (objects, arrays, strings and null); a number
//   or boolean alone is refused by Postgres instead of stored wrong.
process.env.TZ = "UTC";
PgJsonb.prototype.mapToDriverValue = (value: unknown) => value as string;

export const sql = new BunSQL({ url: DB_URL, max: POOL });
export const db = drizzle({ client: sql, schema, casing: "snake_case" });
type Db = typeof db;
/** A drizzle transaction: same API as db. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function migrateDb(): Promise<void> {
  const folder = Bun.fileURLToPath(new URL("../../../packages/schema/migrations", import.meta.url));
  await migrate(db, { migrationsFolder: folder });
  await convertLegacyDescriptions();
}

/**
 * Descriptions stored as Plane HTML before migration 0004 become documents (packages/editor's DOM-free HTML reader), in
 * batches, once: a converted row has `doc` set (an empty document if the HTML had no text). `html` is left as it was
 * (additive), and nothing reads it afterwards. With nothing left it costs one scan of the document table at start.
 */
async function convertLegacyDescriptions(): Promise<void> {
  const { document } = schema;
  for (;;) {
    const rows = await db
      .select({ id: document.id, html: document.html })
      .from(document)
      .where(and(isNull(document.doc), ne(document.html, "")))
      .limit(500);
    if (!rows.length) return;
    await db.transaction(async (tx) => {
      for (const r of rows) {
        const doc = fromHtml(r.html);
        await tx
          .update(document)
          .set({ doc: (isEmptyDoc(doc) ? emptyDoc() : doc) as DocJSON })
          .where(eq(document.id, r.id));
      }
    });
  }
}

/** A project with this key, or one it had before a rename: its old links and references still lead to it. */
export const projectKeyIs = (key: string): SQL =>
  or(eq(schema.project.key, key), dsql`${key} = any(${schema.project.formerKeys})`)!;

/**
 * Issues moved out of a project under one of these keys, "RSVA-3" (PLNR-448): a key finds them after the keys of projects,
 * so read these only for keys no project's issue answers to. Through the partial index of moved issues.
 */
export const movedUnder = (keys: readonly string[]): SQL =>
  and(
    dsql`${schema.issue.formerKeys} <> '{}'`,
    dsql`${schema.issue.formerKeys} && array[${dsql.join(
      keys.map((k) => dsql`${k}`),
      dsql`, `,
    )}]::text[]`,
  )!;

/** An issue row's key, "PLNR-27" (issueKey in SQL), for a query that joins the issue's project. */
/**
 * A time as Postgres writes it, with its microseconds, where it goes back into a comparison: a cursor ("changed after")
 * read through a Date would lose them and match its own row again (RSVA-654). On main postgres.js gave every time as text.
 * The text is the server's (`2026-11-28 10:00:00.123456+00` in a UTC session), so cursors compare as strings in time order.
 */
export const exactTime = (time: SQL | AnyPgColumn): SQL<string> => dsql<string>`${time}::text`;

export const issueKeySql = dsql<string>`${schema.project.key} || '-' || ${schema.issue.number}`;

export { schema };
