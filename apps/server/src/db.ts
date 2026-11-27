import { fileURLToPath } from "node:url";
import type { DocJSON } from "@rsva/schema/models";
import { fromHtml } from "@rsva/editor/html";
import { emptyDoc, isEmptyDoc } from "@rsva/editor/doc";
import * as schema from "@rsva/schema/db";
import { and, eq, isNull, ne, or, sql as dsql, type SQL } from "drizzle-orm";
import { PgJsonb } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const DB_URL = process.env.DATABASE_URL ?? "postgres://rsva:rsva@127.0.0.1:5438/rsva";
const POOL = Number(process.env.DB_POOL ?? 10);
type Db = PostgresJsDatabase<typeof schema>;

/** Which client talks to Postgres (RSVA-655): Bun's own under Bun, postgres.js under Node; `postgres-js` keeps it on Bun. */
export const dbDriver: "bun-sql" | "postgres-js" = "Bun" in globalThis && process.env.RSVA_DB_DRIVER !== "postgres-js" ? "bun-sql" : "postgres-js";

/**
 * Bun.sql with drizzle's bun-sql driver. The rest of the server sees the postgres.js types: the tagged template, `unsafe`
 * and `end` it uses behave alike, and drizzle's query API is the same. What differs: Bun.sql hands timestamps to drizzle
 * as Date, and drizzle's string mode writes a Date's UTC time with the process's local offset (pg-core timestamp.js), so
 * the process runs in UTC. A Date also has milliseconds where Postgres keeps microseconds (RSVA-655).
 */
async function bunClient(): Promise<{ sql: postgres.Sql; db: Db }> {
  process.env.TZ = "UTC";
  // drizzle sends a jsonb value as JSON text. postgres.js passes the text through; Bun.sql encodes a string bound to jsonb
  // as a JSON string, so every object would be stored as "{...}". Bun.sql encodes the value itself as JSON: objects,
  // arrays, strings and null. A number or boolean alone is refused by Postgres instead of stored wrong.
  PgJsonb.prototype.mapToDriverValue = (value: unknown) => value as string;
  const { drizzle: bunDrizzle } = await import("drizzle-orm/bun-sql");
  const { SQL } = (globalThis as unknown as { Bun: { SQL: new (o: { url: string; max: number }) => object } }).Bun;
  const client = new SQL({ url: DB_URL, max: POOL });
  return { sql: client as postgres.Sql, db: bunDrizzle({ client: client as never, schema, casing: "snake_case" }) as unknown as Db };
}

function postgresJsClient(): { sql: postgres.Sql; db: Db } {
  const sql = postgres(DB_URL, { max: POOL, onnotice: () => {} });
  return { sql, db: drizzle({ client: sql, schema, casing: "snake_case" }) };
}

export const { sql, db } = dbDriver === "bun-sql" ? await bunClient() : postgresJsClient();
/** A drizzle transaction: same API as db. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function migrateDb(): Promise<void> {
  const folder = fileURLToPath(new URL("../../../packages/schema/migrations", import.meta.url));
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
export const projectKeyIs = (key: string): SQL => or(eq(schema.project.key, key), dsql`${key} = any(${schema.project.formerKeys})`)!;

/**
 * Issues moved out of a project under one of these keys, "RSVA-3" (PLNR-448): a key finds them after the keys of projects,
 * so read these only for keys no project's issue answers to. Through the partial index of moved issues.
 */
export const movedUnder = (keys: readonly string[]): SQL =>
  and(dsql`${schema.issue.formerKeys} <> '{}'`, dsql`${schema.issue.formerKeys} && array[${dsql.join(keys.map((k) => dsql`${k}`), dsql`, `)}]::text[]`)!;

/** An issue row's key, "PLNR-27" (issueKey in SQL), for a query that joins the issue's project. */
export const issueKeySql = dsql<string>`${schema.project.key} || '-' || ${schema.issue.number}`;

export { schema };
