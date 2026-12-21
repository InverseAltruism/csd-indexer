// /domains orders domains with the same proposal count by their UTF-8 bytes on both backends. The statement's
// ORDER BY domain followed the database's collation: SQLite compares bytes and Postgres under en_US.UTF-8 does not, so
// the two backends answered ties in different orders where the docs promise identical answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./_tmpdb.js";
import { listenLocal } from "./_server.js";

process.env.CSD_INDEX_DB = tmpDb("domains-order");
process.env.CSD_INDEX_PG_SCHEMA = "t_domains_order";
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const q = await import("../src/queries.js");
test.after(async () => { await closeDb(); });

const add = async (n: number, domain: string) => store().run("INSERT INTO proposals(txid,domain,payload_hash,uri,expires_epoch,proposer,fee,height,time) VALUES(?,?,?,?,?,?,?,?,?)",
  "0x" + n.toString(16).padStart(64, "0"), domain, "", "", 0, null, 0, n, n);

test("ties in proposal count are in UTF-8 byte order; more proposals first", async () => {
  await resetStoreForTests();
  const one = ["Zeta", "csd:x", "a", "B", "csd-x", "alpha", "é", "z\u{1F600}", "z�"];
  let n = 0;
  for (const d of one) await add(++n, d);
  for (let i = 0; i < 3; i++) await add(++n, "many");
  const got = (await q.domains()).map((r) => r.domain);
  assert.deepEqual(got, ["many", "B", "Zeta", "a", "alpha", "csd-x", "csd:x", "z�", "z\u{1F600}", "é"]);
});

// Anyone names a new domain for one transaction's fee, so the list ends at the largest DOMAINS_MAX; a domain past them
// still answers by its name.
test("/domains lists the DOMAINS_MAX domains with the most proposals; one past them is read by name", async () => {
  await resetStoreForTests();
  let n = 0;
  await store().tx(async () => {
    for (const d of ["zz-used", "zz-used", "zz-last"]) await add(++n, d);
    for (let i = 0; i < q.DOMAINS_MAX; i++) await add(++n, `flood-${String(i).padStart(4, "0")}`);
  });
  const { buildApp } = await import("../src/server.js");
  const srv = await listenLocal(buildApp());
  try {
    const get = async (p: string) => await (await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}${p}`)).json() as { domain: string; proposals: number }[];
    const list = await get("/domains");
    assert.equal(list.length, q.DOMAINS_MAX);
    assert.deepEqual(list[0], { domain: "zz-used", proposals: 2 }, "HAPPY PATH: a domain in use stays, whatever was added after it");
    assert.ok(!list.some((d) => d.domain === "zz-last"));
    assert.deepEqual((await get("/domain/zz-last/proposals?limit=1")).map((p) => p.domain), ["zz-last"]);
  } finally { srv.close(); }
});
