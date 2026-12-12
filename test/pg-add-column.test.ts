// Two starts over a database without proposals.locktime: each finds the column absent before either adds it. The second
// ALTER must pass once the first has committed, or that start fails. Here the other start is this test's own session:
// it holds a lock the start's ALTER waits for, adds the column ahead of it, and commits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { tmpDb } from "./_tmpdb.js";

process.env.CSD_INDEX_DB = tmpDb("pg-add-column");
process.env.CSD_INDEX_PG_SCHEMA = "t_pg_add_column";

const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const PG = store().backend === "postgres";
test.after(async () => { await closeDb(); });
const repo = fileURLToPath(new URL("..", import.meta.url));

const CHILD = `
  const { store, closeDb } = await import("./src/db.ts");
  const out = {};
  try { await store().get("SELECT 1"); out.start = "ok"; } catch (e) { out.start = String(e.message); }
  const col = await store().get("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'proposals' AND column_name = 'locktime'").catch((e) => ({ n: String(e.message) }));
  out.columns = String(col?.n);
  console.log(JSON.stringify(out));
  await closeDb();
`;

test("Postgres: a start whose ALTER finds the column added by another start since its check completes",
  { skip: !PG && "SQLite's start checks and adds the column inside one BEGIN IMMEDIATE" }, async () => {
    await resetStoreForTests();
    await store().exec("ALTER TABLE proposals DROP COLUMN locktime");
    await closeDb();
    const { Client } = createRequire(import.meta.url)("pg") as typeof import("pg");
    const other = new Client({ connectionString: process.env.CSD_INDEX_PG });
    await other.connect();
    try {
      await other.query(`SET search_path TO ${process.env.CSD_INDEX_PG_SCHEMA}`);
      // ACCESS SHARE: the start's CREATE INDEX IF NOT EXISTS passes it, its ALTER waits behind it.
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM proposals LIMIT 1");
      const child = promisify(execFile)("./node_modules/.bin/tsx", ["--input-type=module", "-e", CHILD], {
        cwd: repo, timeout: 60_000, env: { ...process.env, CSD_INDEX_PG_POOL: "1" } });
      const WAITING = "SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'proposals' " +
        "AND c.relnamespace = current_schema()::regnamespace AND l.mode = 'AccessExclusiveLock' AND NOT l.granted";
      const deadline = Date.now() + 45_000;
      while (!(await other.query(WAITING)).rowCount) {
        assert.ok(Date.now() < deadline, "the start's ALTER never waited");
        await new Promise((r) => setTimeout(r, 50));
      }
      // This session holds a lock the waiter conflicts with, so its own ALTER is placed ahead of the waiter's.
      await other.query("ALTER TABLE proposals ADD COLUMN locktime BIGINT");
      await other.query("COMMIT");
      const out = JSON.parse((await child).stdout.trim().split("\n").pop()!) as { start: string; columns: string };
      assert.equal(out.start, "ok", "the start completes over the column the other start added");
      assert.equal(out.columns, "1");
    } finally {
      await other.query("ROLLBACK").catch(() => { /* committed above, or the connection is gone */ });
      await other.end();
    }
    const again = await promisify(execFile)("./node_modules/.bin/tsx", ["--input-type=module", "-e", CHILD], {
      cwd: repo, timeout: 60_000, env: { ...process.env, CSD_INDEX_PG_POOL: "1" } });
    assert.equal(JSON.parse(again.stdout.trim().split("\n").pop()!).start, "ok", "HAPPY PATH: a start over the column");
  });
