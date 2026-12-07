// With H named (CSD_PQ_HEIGHT), a block reward the next block cannot spend is marked: each row of /address/:a/utxo
// carries `waiting`, and /address/:a's chain_stats carry `waiting`, the part of the balance in such rewards. From H a
// reward is spendable COINBASE_MATURITY blocks after its block, judged by the next block's height, also for a reward
// mined before H; before H nothing waits. Rows are added to, none removed. test/address-utxo.test.ts runs with H unset
// and pins the answers as they were.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import * as codec from "@inversealtruism/csd-codec";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";

const H = 105;
let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("reward-wait");
process.env.CSD_INDEX_PG_SCHEMA = "t_reward_wait";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "2";
process.env.CSD_PQ_HEIGHT = String(H);

const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { COINBASE_MATURITY, rewardWaits } = await import("../src/queries.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();
const srv = await listenLocal(buildApp());
const get = async (path: string) => (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`)).json() as Promise<any>;
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const MINER = "0x" + "4e".repeat(20), PAYEE = "0x" + "c3".repeat(20);
const cb = (h: number): Tx => ({ txid: id(`rw-cb-${h}`), inputs: [], outputs: [{ script_pubkey: MINER, value: 50 }] });
// At height 100 the miner spends its reward of block 1: change of 30 back to it, a payment, no reward.
const PAY: Tx = { txid: id("rw-pay"), inputs: [{ prev_txid: cb(1).txid, vout: 0 }], outputs: [{ script_pubkey: MINER, value: 30 }, { script_pubkey: PAYEE, value: 19 }] };
const ALL: Blk[] = [];
for (let h = 0; h <= 110; h++) ALL.push(block(ALL[h - 1] ?? null, `rw-${h}`, h === 100 ? [cb(h), PAY] : [cb(h)]));
async function indexTo(tip: number): Promise<void> {
  CHAIN = ALL.slice(0, tip + 1);
  await syncOnce();
  assert.equal(await indexedHeight(), tip);
}
type Row = { txid: string; vout: number; value: number; status: { block_height: number }; waiting: boolean };
const coins = async (): Promise<Row[]> => await get(`/address/${MINER}/utxo`);
const waitingHeights = (rows: Row[]) => rows.filter((r) => r.waiting).map((r) => r.status.block_height);

test("the rule: from the next block at H, a reward waits until COINBASE_MATURITY blocks after its block", () => {
  assert.equal(COINBASE_MATURITY, 100);
  assert.equal(rewardWaits(50, H - 2, H), false, "the next block is below H: nothing waits");
  assert.equal(rewardWaits(50, H - 1, H), true, "the next block is H: a reward of 50 waits until 150");
  assert.equal(rewardWaits(11, 110, H), false, "the next block 111 can spend a reward of 11");
  assert.equal(rewardWaits(12, 110, H), true, "the next block 111 cannot spend a reward of 12");
});

test("csd-codec does not export COINBASE_MATURITY yet; once the pin does, src/queries.ts imports it instead of its copy", () => {
  assert.equal(Object.hasOwn(codec, "COINBASE_MATURITY"), false);
});

test("HAPPY PATH: before H nothing waits; each coin carries waiting: false and the balance waiting: 0", async () => {
  await indexTo(H - 2);
  const rows = await coins();
  assert.equal(rows.length, H - 2 + 1 - 1 + 1, "every reward but the one spent, and the change");
  assert.deepEqual(Object.keys(rows[0]!), ["txid", "vout", "value", "status", "waiting"], "an addition to the Esplora row");
  assert.deepEqual(waitingHeights(rows), []);
  const stats = (await get(`/address/${MINER}`)).chain_stats;
  assert.equal(stats.waiting, 0);
  assert.equal(stats.balance, 50 * (H - 2) + 30, "the balance is unchanged");
});

test("from the next block at H, the rewards of the last COINBASE_MATURITY blocks wait; change and older rewards do not", async () => {
  await indexTo(H - 1);
  let rows = await coins();
  assert.deepEqual(waitingHeights(rows), Array.from({ length: 99 }, (_, i) => 6 + i), "next block 105: the rewards of 6 to 104");
  await indexTo(110);
  rows = await coins();
  assert.deepEqual(waitingHeights(rows), Array.from({ length: 99 }, (_, i) => 12 + i), "next block 111: the rewards of 12 to 110");
  const change = rows.find((r) => r.txid === PAY.txid)!;
  assert.equal(change.waiting, false, "change at height 100 is no reward");
  assert.equal(change.value, 30);
  const stats = (await get(`/address/${MINER}`)).chain_stats;
  assert.equal(stats.waiting, 50 * 99);
  assert.equal(stats.balance, 50 * 110 + 30);
  assert.equal(stats.utxo_count, rows.length);
  assert.equal((await get(`/address/${PAYEE}`)).chain_stats.waiting, 0);
  const page2 = await get(`/address/${MINER}/utxo?after=${encodeURIComponent(`50:${cb(50).txid}:0`)}`);
  assert.deepEqual(page2.map((r: Row) => r.waiting), page2.map((r: Row) => r.status.block_height > 11 && r.txid !== PAY.txid), "a cursor page is marked as well");
});
