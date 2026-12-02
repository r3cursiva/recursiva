// A connection reset in the middle of a transaction: Bun.sql fails it with an error the write pipeline runs again, and the
// pool answers the next queries right (postgres.js needed a patch for this, RSVA-655). Through a small proxy, as only a
// real RST reaches the driver's socket error path; pg_terminate_backend (sync/write.test.ts) closes cleanly.
import net, { type AddressInfo } from "node:net";
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { transient } from "./sync/retry.ts";

const target = new URL(process.env.DATABASE_URL!);
const sockets = new Set<net.Socket>();
const proxy = net.createServer((c) => {
  const up = net.connect(Number(target.port), target.hostname);
  sockets.add(c);
  c.on("data", (d) => up.write(d));
  up.pipe(c);
  c.on("error", () => {});
  up.on("error", () => {});
  c.on("close", () => (sockets.delete(c), up.destroy()));
  up.on("close", () => c.destroy());
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
// One connection: the query after the reset has to use the very one that was reset.
const sql = new SQL({
  hostname: "127.0.0.1",
  port: (proxy.address() as AddressInfo).port,
  username: target.username,
  password: target.password,
  database: target.pathname.slice(1),
  max: 1,
});
afterAll(async () => {
  await sql.close({ timeout: 1 });
  proxy.close();
});

const settled = async <T>(p: Promise<T>, what: string) => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${what} never settled`)), 5000)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

test("a reset connection fails its transaction and leaves the pool answering the right queries", async () => {
  await sql`select 1`;
  const reset = sql.begin(async (t) => {
    await t`select 1`;
    setTimeout(() => sockets.forEach((s) => s.resetAndDestroy()), 30);
    await t`select pg_sleep(0.5)`;
  });
  expect(
    await settled(reset, "the transaction").then(
      () => expect.unreachable("it resolved"),
      (e: unknown) => e,
    ),
    "an error the write pipeline runs again",
  ).toSatisfy(transient);
  const answer = await settled(
    sql.begin(async (t) => [await t`select 2 as two`, await t`select 3 as three`]),
    "the next transaction",
  );
  expect(answer.map((r: object[]) => ({ ...r[0] }))).toStrictEqual([{ two: 2 }, { three: 3 }]);
  expect([...(await settled(sql`select 4 as four`, "a plain query"))].map((r: object) => ({ ...r }))).toStrictEqual([
    { four: 4 },
  ]);
});
