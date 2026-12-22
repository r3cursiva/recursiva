// Preloaded into every test worker (run.ts): a test file never opens the local working database. db.ts falls back to it
// without DATABASE_URL, so a worker without one, or with one that names a database not ending in _test, stops here
// before any file imports db.ts.
const url = process.env.DATABASE_URL;
const name = url ? new URL(url).pathname.slice(1) : "";
if (!/^[a-z0-9_]+_test$/.test(name)) {
  throw new Error(
    `refusing to run server tests on ${url ? `database "${name}"` : "no DATABASE_URL"}: run them with \`bun run test\` (src/test/run.ts), which sets a database ending in _test`,
  );
}
