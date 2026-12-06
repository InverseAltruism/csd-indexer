// txs.miner: a coinbase's payee (its output 0), which /analytics/miners groups by. A database written before the column
// gains it at its next start, and every start gives a coinbase row without a miner its miner from its output 0; the rows
// then equal a fresh index of the same chain, and the miner counts are those the release before gave from the signer
// column. A coinbase txid held again by a later block keeps its first row, and its miner, through that block's unwind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./_tmpdb.js";
import { type Tx, block, dump, id, spend } from "./_repeat-chain.js";

process.env.CSD_INDEX_DB = tmpDb("miner-column");
process.env.CSD_INDEX_PG_SCHEMA = "t_miner_column";
process.env.CSD_INDEX_FROM = "0";

const { writeBlock, unwindAbove } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { miners } = await import("../src/analytics.js");
test.after(async () => { await closeDb(); });

const M1 = "0x" + "a1".repeat(20), M2 = "0x" + "b2".repeat(20);
// The coinbase input as the node serves it: the sentinel, then the height and the miner's tag (h67630's bytes).
const coinbase = (tag: string, to: string): Tx => ({ txid: id(`cb-${tag}`), outputs: [{ script_pubkey: to, value: 50 }, { script_pubkey: M2, value: 1 }],
  inputs: [{ prev_txid: "0x" + "00".repeat(32), vout: 4294967295, script_sig: "0x2e080100000000000061c2a81781000000" } as never] });
const C0 = coinbase("0", M1), C1 = coinbase("1", M1), C2 = coinbase("2", M2), C3 = coinbase("3", M1);
const b0 = block(null, "0", [C0]);
const b1 = block(b0, "1", [C1, spend("s1", C0, 49)]);
const b2 = block(b1, "2", [C2, spend("s2", C1, 48, { type: "Propose", domain: "m:test", payload_hash: id("ph"), uri: "u", expires_epoch: 9 })]);
const b3 = block(b2, "3", [C3]);
const chain = [b0, b1, b2, b3];
const counts = async () => ((await miners("all")) as { miners: { addr: string; blocks: number }[] }).miners.map((m) => [m.addr, m.blocks]);

test("an index written before the miner column gains it at start: miner counts as the signer gave them, rows as a fresh index", async () => {
  await resetStoreForTests();
  for (const b of chain) await writeBlock(b as never);
  const fresh = await dump(store());
  assert.deepEqual(await store().all("SELECT txid, signer, miner FROM txs WHERE coinbase = 1 ORDER BY height"),
    [C0, C1, C2, C3].map((c) => ({ txid: c.txid, signer: c.outputs[0]!.script_pubkey, miner: c.outputs[0]!.script_pubkey })));
  assert.deepEqual(await store().all("SELECT miner FROM txs WHERE coinbase = 0"), [{ miner: null }, { miner: null }], "a record has no miner");

  // the release before: no miner column, and /analytics/miners?window=all grouped the coinbase rows above height 0 by signer
  await store().exec("ALTER TABLE txs DROP COLUMN miner");
  const before = (await store().all<{ addr: string; blocks: number }>(
    "SELECT signer AS addr, COUNT(*) AS blocks FROM txs WHERE coinbase=1 AND height > ? AND height <= ? GROUP BY signer ORDER BY blocks DESC, addr ASC", 0, 3))
    .map((r) => [r.addr, Number(r.blocks)]);
  assert.deepEqual(before, [[M1, 2], [M2, 1]]);
  await closeDb();

  assert.deepEqual(await dump(store()), fresh, "after the start the tables equal a fresh index");
  assert.deepEqual(await counts(), before, "the miner counts the release before served");
  await closeDb();
  assert.deepEqual(await dump(store()), fresh, "HAPPY PATH: a start over a database that has the column changes no row");
});

test("a start fills the coinbase rows an older writer left without a miner", async () => {
  await resetStoreForTests();
  for (const b of chain) await writeBlock(b as never);
  const fresh = await dump(store());
  // the release before, run again over this database after a rollback: its coinbase rows carry no miner, and a signer
  // from the miner's bytes in the coinbase input when they took the 99-byte form
  await store().run("UPDATE txs SET miner = NULL, signer = ? WHERE txid = ?", "0x" + "99".repeat(20), C3.txid);
  await store().run("UPDATE txs SET miner = NULL WHERE txid = ?", C1.txid);
  await closeDb();
  assert.deepEqual(await dump(store()), fresh);
  assert.deepEqual(await counts(), [[M1, 2], [M2, 1]]);
});

test("the unwind of a block that holds an earlier coinbase txid again leaves the earlier row and its miner", async () => {
  await resetStoreForTests();
  for (const b of chain) await writeBlock(b as never);
  const b4 = block(b3, "4", [C1, spend("s4", C3, 47)]);   // C1 again at height 4
  await writeBlock(b4 as never);
  const row = async () => store().get("SELECT height, pos, signer, miner FROM txs WHERE txid = ?", C1.txid);
  const first = { height: 1, pos: 0, signer: M1, miner: M1 };
  assert.deepEqual({ ...(await row()) }, first);
  assert.deepEqual(await counts(), [[M1, 2], [M2, 1]], "the repeat is no second block for its miner");
  await unwindAbove(3);
  assert.deepEqual({ ...(await row()) }, first, "the earlier row is untouched by the unwind");
  assert.deepEqual(await counts(), [[M1, 2], [M2, 1]]);
});
