// The key map on the call shape production runs: syncOnce against a mock node over a chain whose transactions carry
// their real txids, K and H set as the settings an operator gives (CSD_KEY_RECORDS_FROM=3, CSD_PQ_HEIGHT=6), and the
// answers of /key/:a, /exposure and /health. The records are csd-vectors' frozen binding transaction re-pointed at coins
// of this chain. A reorganization that drops a record's block drops what it bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { txid as txidOf, type Tx as CodecTx } from "@inversealtruism/csd-codec";
import { KEY_RECORD_BINDING_TX, KEY_RECORD_KEY_A, KEY_RECORD_KEY_B } from "@inversealtruism/csd-vectors";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";

let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-map");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_map";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "3";
process.env.CSD_PQ_HEIGHT = "6";

const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();

const srv = buildApp().listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const get = async (path: string) => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`);
  return { status: r.status, body: await r.json() as Record<string, any> };
};
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const A = KEY_RECORD_BINDING_TX.author;               // the frozen transaction's author
const B = "0x" + "b2".repeat(20);
const NOBODY = "0x" + "e5".repeat(20);
const GENESIS: Tx = { txid: id("km-genesis"), inputs: [], outputs: [A, A, A, A, B, B].map((a) => ({ script_pubkey: a, value: 100_000_000 })) };

/** The frozen binding transaction spending genesis output `vout` for `commitment`, with the txid the node would print. */
function record(vout: number, commitment: string, expiresEpoch = 10_000_000): Tx {
  const v = KEY_RECORD_BINDING_TX.tx;
  const tx: CodecTx = {
    ...v, inputs: [{ ...v.inputs[0]!, prevTxid: GENESIS.txid, vout }],
    app: { ...(v.app as Extract<CodecTx["app"], { type: "Propose" }>), payloadHash: commitment, expiresEpoch },
  };
  return {
    txid: txidOf(tx),
    inputs: [{ prev_txid: GENESIS.txid, vout, script_sig: v.inputs[0]!.scriptSig } as never],
    outputs: v.outputs.map((o) => ({ script_pubkey: o.scriptPubkey, value: o.value })),
    app: { type: "Propose", domain: v.app.domain, payload_hash: commitment, uri: v.app.uri, expires_epoch: expiresEpoch },
  };
}
const cb = (h: string): Tx => ({ txid: id(`km-cb-${h}`), inputs: [], outputs: [{ script_pubkey: NOBODY, value: 50 }] });
const KA = KEY_RECORD_KEY_A.commitment, KB = KEY_RECORD_KEY_B.commitment;
const R1 = record(0, KA);          // height 1, below K: listed, binds nothing
const R3 = record(1, KA);          // height 3, at K: binds A
const RB = record(4, KB);          // height 3, B's first record: binds B
const R4 = record(2, KB);          // height 4, before H: A is bound, ignored
const R6 = record(3, KB);          // height 6, from H: replaces A's binding
const b0 = block(null, "km0", [GENESIS]);
const b1 = block(b0, "km1", [cb("1"), R1]);
const b2 = block(b1, "km2", [cb("2")]);
const b3 = block(b2, "km3", [cb("3"), R3, RB]);
const b4 = block(b3, "km4", [cb("4"), R4]);
const b5 = block(b4, "km5", [cb("5")]);
const b6 = block(b5, "km6", [cb("6"), R6]);

test("HAPPY PATH: an index with no record answers every address unbound; /health names K and H", async () => {
  CHAIN = [b0];
  await syncOnce();
  const k = await get(`/key/${A.toUpperCase().replace("0X", "0x")}`);
  assert.equal(k.status, 200);
  assert.deepEqual(k.body, { ok: true, address: A, tip: b0.hash, tip_height: 0, key_records_from: 3, pq_height: 6, key: null, records: [] });
  const h = (await get("/health")).body;
  assert.equal(h.key_records_from, 3);
  assert.equal(h.pq_height, 6);
  assert.equal(h.keyCheck, null);
  assert.equal((await get("/key/0x1234")).status, 400);
});

test("records from K bind in block order: the first before H, the newest from H; a record below K is listed and binds nothing", async () => {
  CHAIN = [b0, b1, b2, b3, b4, b5, b6];
  await syncOnce();
  assert.equal(await indexedHeight(), 6);
  const a = (await get(`/key/${A}`)).body;
  assert.deepEqual(a.key, { commitment: KB, txid: R6.txid, height: 6 });
  assert.deepEqual(a.records, [
    { commitment: KA, txid: R1.txid, height: 1, pos: 1, binds: false },
    { commitment: KA, txid: R3.txid, height: 3, pos: 1, binds: true },
    { commitment: KB, txid: R4.txid, height: 4, pos: 1, binds: false },
    { commitment: KB, txid: R6.txid, height: 6, pos: 1, binds: true },
  ]);
  assert.equal(a.tip, b6.hash);
  assert.equal(a.tip_height, 6);
  const b = (await get(`/key/${B}`)).body;
  assert.deepEqual(b.key, { commitment: KB, txid: RB.txid, height: 3 });
  assert.deepEqual((await get(`/key/${NOBODY}`)).body.key, null);
});

test("/exposure: coins at addresses that spent, that never spent, and at bound addresses", async () => {
  const e = (await get("/exposure")).body;
  // Every record pays 0.75 CSD to A: A holds five such outputs, B the coin it did not spend; both have spent. NOBODY
  // holds six coinbase outputs of 50 base units and never spent.
  assert.deepEqual(e, {
    height: 6, key_records_from: 3, pq_height: 6,
    key_shown: { addresses: 2, value: 5 * 75_000_000 + 100_000_000 },
    key_not_shown: { addresses: 1, value: 300 },
    bound: { addresses: 2, value: 5 * 75_000_000 + 100_000_000 },
  });
});

test("a reorganization that drops the block of A's newest record gives A back the binding before it", async () => {
  const b6x = block(b5, "km6x", [cb("6x")], 5000);
  CHAIN = [b0, b1, b2, b3, b4, b5, b6x];
  const r = await syncOnce();
  assert.equal(r.reorgs, 1);
  const a = (await get(`/key/${A}`)).body;
  assert.deepEqual(a.key, { commitment: KA, txid: R3.txid, height: 3 });
  assert.equal(a.records.length, 3);
  assert.equal(a.tip, b6x.hash);
});

// A coinbase is not unique before H: when one repeats byte for byte, the coin it pays exists again, and a key record that
// spent the first can be mined again. The node applies every occurrence (apply_key_record runs for each transaction of
// each block), so the index folds the record at each of its places (txs and tx_repeats).
test("a key record mined a second time counts at its second place: below K first, at K again, it binds there", async () => {
  await resetStoreForTests();
  const M = "0x" + "0c".repeat(20);
  const coin = (t: string, to = M): Tx => ({ txid: id(`km-rep-cb-${t}`), inputs: [], outputs: [{ script_pubkey: to, value: 50 }] });
  const C = coin("same", A);
  const R: Tx = {
    txid: id("km-rep-R"), inputs: [{ prev_txid: C.txid, vout: 0 }], outputs: [{ script_pubkey: A, value: 49 }],
    app: { type: "Propose", domain: "csd.key", payload_hash: KA, uri: "slh-dsa-sha2-128s", expires_epoch: 4_000_000_000 },
  };
  const r0 = block(null, "kmr0", [coin("0")]);
  const r1 = block(r0, "kmr1", [C]);
  const r2 = block(r1, "kmr2", [coin("2"), R]);      // below K (3): binds nothing
  const r3 = block(r2, "kmr3", [coin("3")]);
  const r4 = block(r3, "kmr4", [C]);                 // the same coinbase again: C:0 exists again
  const r5 = block(r4, "kmr5", [coin("5"), R]);      // R again, at or above K: binds A here
  CHAIN = [r0, r1, r2, r3, r4, r5];
  await syncOnce();
  assert.equal(await indexedHeight(), 5);
  const a = (await get(`/key/${A}`)).body;
  assert.deepEqual(a.key, { commitment: KA, txid: R.txid, height: 5 });
  assert.deepEqual(a.records, [
    { commitment: KA, txid: R.txid, height: 2, pos: 1, binds: false },
    { commitment: KA, txid: R.txid, height: 5, pos: 1, binds: true },
  ]);
});
