// One address's key records (src/keys.ts keyTopicRows, what /key/:a reads) are a seek on idx_prop_domain_proposer and
// a primary-key lookup in txs per record, on both backends. Without the index the read walks every row of the topic.
// 5,000 authors of one record each and 5,000 proposals of another domain. The fold of one address's records grows with
// their number, not its square: 20,000 records of one author fold in well under the bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./_tmpdb.js";

process.env.CSD_INDEX_DB = tmpDb("key-plan");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_plan";
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { foldKeys, keyTopicRows, topicSql } = await import("../src/keys.js");
await resetStoreForTests();
test.after(async () => { await closeDb(); });

const hex = (n: number, w: number) => n.toString(16).padStart(w, "0");
const ONE = "0x" + hex(7, 40);

test("one address's key records: a seek on idx_prop_domain_proposer and on txs' key, on both backends", async () => {
  await store().tx(async (d) => {
    let n = 0;
    const put = async (addr: string, domain: string) => {
      const txid = "0x" + hex(++n, 64);
      await d.run("INSERT INTO txs(txid,height,pos,app_type,signer,fee,time,n_in,n_out,coinbase,miner) VALUES(?,?,?,?,?,?,?,?,?,?,?)", txid, n, 1, "Propose", addr, 1, 1, 1, 1, 0, null);
      await d.run("INSERT INTO proposals(txid,domain,payload_hash,uri,expires_epoch,proposer,fee,height,time) VALUES(?,?,?,?,?,?,?,?,?)",
        txid, domain, "0x" + hex(n, 64), "slh-dsa-sha2-128s", 99, addr, 1, n, 1);
    };
    for (let i = 0; i < 5_000; i++) await put("0x" + hex(i, 40), "csd.key");
    for (let i = 0; i < 5_000; i++) await put("0x" + hex(i, 40), "other");
  });
  const rows = await keyTopicRows([ONE]);
  assert.deepEqual(rows.map((r) => [r.address, Number(r.height), Number(r.pos)]), [[ONE, 8, 1]], "HAPPY PATH: the address's one record");
  const sql = topicSql(" AND p.proposer IN (?)"), args = ["csd.key", ONE];
  if (store().backend === "sqlite") {
    await store().exec("ANALYZE");
    const plan = (await store().all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args)).map((r) => r.detail).join(" | ");
    assert.match(plan, /SEARCH p USING INDEX idx_prop_domain_proposer \(domain=\? AND proposer=\?\)/, plan);
    assert.match(plan, /SEARCH (t|txs) USING INDEX sqlite_autoindex_txs_1 \(txid=\?\)/, plan);
    assert.doesNotMatch(plan, /SCAN txs|CO-ROUTINE/, plan);
  } else {
    // Its own tables only: a bare ANALYZE takes a lock on every table of every schema, other test files' among them.
    await store().exec("ANALYZE proposals, txs, tx_repeats");
    const plan = (await store().all<Record<string, string>>(`EXPLAIN ${sql}`, ...args)).map((r) => r["QUERY PLAN"]).join(" | ");
    assert.match(plan, /Index Scan using idx_prop_domain_proposer on proposals/, plan);
    assert.match(plan, /Index Scan using txs_pkey on txs/, plan);
    assert.doesNotMatch(plan, /Seq Scan on (proposals|txs)/, plan);
  }
});

test("20,000 key records of one address fold in one pass: the newest binds, each listed record binds, under 5 s", () => {
  const n = 20_000, rows = Array.from({ length: n }, (_, i) => ({
    txid: "0x" + hex(i + 1, 64), address: ONE, domain: "csd.key", payload_hash: "0x" + hex(n + i, 64), uri: "slh-dsa-sha2-128s",
    expires_epoch: 99, height: 2 + Math.floor(i / 1000), pos: 1 + (i % 1000), locktime: 1,
  }));
  const t0 = performance.now();
  const k = foldKeys(rows, { keyRecordsFrom: 1, pqHeight: 2 }, 1000).get(ONE)!;
  const ms = performance.now() - t0;
  assert.deepEqual(k.key, { commitment: "0x" + hex(2 * n - 1, 64), txid: "0x" + hex(n, 64), height: 2 + Math.floor((n - 1) / 1000) });
  assert.equal(k.recordsTotal, n);
  assert.equal(k.records.length, 1000);
  assert.ok(k.records.every((r) => r.binds), "from H every record replaces the binding");
  assert.ok(ms < 5000, `folded ${n} records in ${ms.toFixed(0)} ms`);
});
