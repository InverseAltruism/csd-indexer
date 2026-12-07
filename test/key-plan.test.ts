// One address's key records (src/keys.ts keyTopicRows, what /key/:a reads) are a seek on idx_prop_domain_proposer and
// a primary-key lookup in txs per record, on both backends. Without the index the read walks every row of the topic.
// 5,000 authors of one record each and 5,000 proposals of another domain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./_tmpdb.js";

process.env.CSD_INDEX_DB = tmpDb("key-plan");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_plan";
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { keyTopicRows, topicSql } = await import("../src/keys.js");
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
