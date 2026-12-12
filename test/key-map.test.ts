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
import { listenLocal } from "./_server.js";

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

const srv = await listenLocal(buildApp());
const get = async (path: string) => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`);
  return { status: r.status, body: await r.json() as Record<string, any> };
};
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const A = KEY_RECORD_BINDING_TX.author;               // the frozen transaction's author
const B = "0x" + "b2".repeat(20);
const NOBODY = "0x" + "e5".repeat(20);
const GENESIS: Tx = { txid: id("km-genesis"), inputs: [], outputs: [A, A, A, A, B, B].map((a) => ({ script_pubkey: a, value: 100_000_000 })) };

/** The frozen binding transaction spending genesis output `vout` for `commitment`, with K (3) in its locktime as a key
 *  record carries it, and the txid the node would print. */
function record(vout: number, commitment: string, expiresEpoch = 10_000_000): Tx {
  const v = KEY_RECORD_BINDING_TX.tx;
  const tx: CodecTx = {
    ...v, locktime: 3, inputs: [{ ...v.inputs[0]!, prevTxid: GENESIS.txid, vout }],
    app: { ...(v.app as Extract<CodecTx["app"], { type: "Propose" }>), payloadHash: commitment, expiresEpoch },
  };
  return {
    txid: txidOf(tx), locktime: tx.locktime,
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
  assert.deepEqual(k.body, { ok: true, address: A, tip: b0.hash, tip_height: 0, key_records_from: 3, pq_height: 6, key: null, records: [], records_total: 0, records_cut: false, records_unreadable: 0 });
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
    { commitment: KA, txid: R1.txid, height: 1, pos: 1, binds: false, locktime: 3 },
    { commitment: KA, txid: R3.txid, height: 3, pos: 1, binds: true, locktime: 3 },
    { commitment: KB, txid: R4.txid, height: 4, pos: 1, binds: false, locktime: 3 },
    { commitment: KB, txid: R6.txid, height: 6, pos: 1, binds: true, locktime: 3 },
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
    records_unreadable: 0,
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
// spent the first can be held by a later block. The node counts a record at its first place only, so a record first
// held below K binds nothing at its second place from K; both places are listed.
test("a key record held at a second place counts at its first: below K first, at K again, it binds nothing", async () => {
  await resetStoreForTests();
  const M = "0x" + "0c".repeat(20);
  const coin = (t: string, to = M): Tx => ({ txid: id(`km-rep-cb-${t}`), inputs: [], outputs: [{ script_pubkey: to, value: 50 }] });
  const C = coin("same", A);
  const R: Tx = {
    txid: id("km-rep-R"), inputs: [{ prev_txid: C.txid, vout: 0 }], outputs: [{ script_pubkey: A, value: 49 }],
    locktime: 3, app: { type: "Propose", domain: "csd.key", payload_hash: KA, uri: "slh-dsa-sha2-128s", expires_epoch: 4_000_000_000 },
  };
  const R2: Tx = {
    txid: id("km-rep-R2"), inputs: [{ prev_txid: id("km-rep-cb-5"), vout: 0 }], outputs: [{ script_pubkey: A, value: 49 }],
    locktime: 3, app: { type: "Propose", domain: "csd.key", payload_hash: KB, uri: "slh-dsa-sha2-128s", expires_epoch: 4_000_000_000 },
  };
  const r0 = block(null, "kmr0", [coin("0")]);
  const r1 = block(r0, "kmr1", [C]);
  const r2 = block(r1, "kmr2", [coin("2"), R]);      // below K (3): binds nothing
  const r3 = block(r2, "kmr3", [coin("3")]);
  const r4 = block(r3, "kmr4", [C]);                 // the same coinbase again: C:0 exists again
  const r5 = block(r4, "kmr5", [coin("5", A), R]);   // R at a second place, at or above K: binds nothing
  CHAIN = [r0, r1, r2, r3, r4, r5];
  await syncOnce();
  assert.equal(await indexedHeight(), 5);
  const a = (await get(`/key/${A}`)).body;
  assert.equal(a.key, null);
  assert.deepEqual(a.records, [
    { commitment: KA, txid: R.txid, height: 2, pos: 1, binds: false, locktime: 3 },
    { commitment: KA, txid: R.txid, height: 5, pos: 1, binds: false, locktime: 3 },
  ]);
  const r6 = block(r5, "kmr6", [coin("6"), R2]);     // a fresh record of A at H: it binds
  CHAIN = [r0, r1, r2, r3, r4, r5, r6];
  await syncOnce();
  const a2 = (await get(`/key/${A}`)).body;
  assert.deepEqual(a2.key, { commitment: KB, txid: R2.txid, height: 6 }, "HAPPY PATH: a fresh record binds");
  assert.equal(a2.records[2].binds, true);
});

// The fold is given the payload the index keeps and each row's txid. A record held at two places binds nothing at the
// second; after a reorganization that drops its first place the record's first place is in the new branch, and it binds
// there; after one that drops that block too it binds nothing and is not listed.
test("first places through reorganizations: a record held twice, then first held above K, then gone", async () => {
  await resetStoreForTests();
  const M = "0x" + "0d".repeat(20);
  const coin = (t: string, to = M): Tx => ({ txid: id(`km-rb-cb-${t}`), inputs: [], outputs: [{ script_pubkey: to, value: 50 }] });
  const C = coin("same", A);
  const R: Tx = {
    txid: id("km-rb-R"), inputs: [{ prev_txid: C.txid, vout: 0 }], outputs: [{ script_pubkey: A, value: 49 }],
    locktime: 3, app: { type: "Propose", domain: "csd.key", payload_hash: KA, uri: "slh-dsa-sha2-128s", expires_epoch: 4_000_000_000 },
  };
  const r0 = block(null, "kmrb0", [coin("0")]);
  const r1 = block(r0, "kmrb1", [C]);
  const r2 = block(r1, "kmrb2", [coin("2"), R]);       // below K (3)
  const r3 = block(r2, "kmrb3", [coin("3")]);
  const r4 = block(r3, "kmrb4", [C]);
  const r5 = block(r4, "kmrb5", [coin("5"), R]);       // a second place: binds nothing
  CHAIN = [r0, r1, r2, r3, r4, r5];
  await syncOnce();
  const held = (await get(`/key/${A}`)).body;
  assert.equal(held.key, null);
  assert.deepEqual(held.records.map((r: { height: number; binds: boolean }) => [r.height, r.binds]), [[2, false], [5, false]]);
  const q2 = block(r1, "kmrbq2", [coin("q2")]);
  const q3 = block(q2, "kmrbq3", [coin("q3")]);
  const q4 = block(q3, "kmrbq4", [coin("q4"), R], 9000);   // R's first place is now above K
  CHAIN = [r0, r1, q2, q3, q4];
  assert.equal((await syncOnce()).reorgs, 1);
  const bound = (await get(`/key/${A}`)).body;
  assert.deepEqual(bound.key, { commitment: KA, txid: R.txid, height: 4 }, "HAPPY PATH: the record binds at its first place");
  assert.deepEqual(bound.records.map((r: { height: number; binds: boolean }) => [r.height, r.binds]), [[4, true]]);
  assert.equal(bound.records_unreadable, 0);
  const q4x = block(q3, "kmrbq4x", [coin("q4x")], 20000);
  CHAIN = [r0, r1, q2, q3, q4x];
  assert.equal((await syncOnce()).reorgs, 1);
  const gone = (await get(`/key/${A}`)).body;
  assert.equal(gone.key, null);
  assert.equal(gone.records_total, 0);
});

// An address can author any number of records, each at its fee: /key/:a lists the first KEY_RECORDS_MAX in chain order
// and says the list is cut, and the binding is still folded from all of them (from H the newest replaces).
test("/key/:a lists at most KEY_RECORDS_MAX records, says it is cut, and binds by every record", async () => {
  const { KEY_RECORDS_MAX } = await import("../src/keys.js");
  await resetStoreForTests();
  const W = "0x" + "c7".repeat(20), n = KEY_RECORDS_MAX + 3;
  const g: Tx = { txid: id("km-cap-genesis"), inputs: [], outputs: Array.from({ length: n }, () => ({ script_pubkey: W, value: 10 })) };
  const recs: Tx[] = Array.from({ length: n }, (_, i) => ({
    txid: id(`km-cap-rec-${i}`), inputs: [{ prev_txid: g.txid, vout: i }], outputs: [{ script_pubkey: W, value: 9 }],
    locktime: 3, app: { type: "Propose", domain: "csd.key", payload_hash: id(`km-cap-key-${i}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  }));
  const c: Blk[] = [block(null, "kmc0", [g])];
  for (let h = 1; h <= 5; h++) c.push(block(c[h - 1]!, `kmc${h}`, [cb(`cap-${h}`)]));
  c.push(block(c[5]!, "kmc6", [cb("cap-6"), ...recs]));          // at H (6): each record replaces the binding
  CHAIN = c;
  await syncOnce();
  const w = (await get(`/key/${W}`)).body;
  assert.equal(w.records.length, KEY_RECORDS_MAX);
  assert.equal(w.records_total, n);
  assert.equal(w.records_cut, true);
  assert.deepEqual(w.records[0], { commitment: id("km-cap-key-0"), txid: recs[0]!.txid, height: 6, pos: 1, binds: true, locktime: 3 });
  assert.deepEqual(w.key, { commitment: id(`km-cap-key-${n - 1}`), txid: recs[n - 1]!.txid, height: 6 }, "bound by the last record, past the list");
  const a = (await get(`/key/${A}`)).body;
  assert.equal(a.records_cut, false, "HAPPY PATH: an address under the cap is not cut");
});

// Our node prints a Propose's payload_hash as 0x and 64 hex digits (a 32-byte array); a backend that serves another
// form is outside that, and the fold cannot read such a row as a key record. It is counted and left out: it does not
// take the address's other records, or the whole topic, down with it.
test("a key record row the fold cannot read is counted and left out; the address and the topic still answer", async () => {
  await resetStoreForTests();
  const V = "0x" + "d9".repeat(20);
  const g: Tx = { txid: id("km-bad-genesis"), inputs: [], outputs: [V, V].map((a) => ({ script_pubkey: a, value: 10 })) };
  const rec = (i: number, payload_hash: string): Tx => ({
    txid: id(`km-bad-rec-${i}`), inputs: [{ prev_txid: g.txid, vout: i }], outputs: [{ script_pubkey: V, value: 9 }],
    locktime: 3, app: { type: "Propose", domain: "csd.key", payload_hash, uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  });
  const good = rec(1, id("km-bad-good-key"));
  const c: Blk[] = [block(null, "kmb0", [g])];
  for (let h = 1; h <= 3; h++) c.push(block(c[h - 1]!, `kmb${h}`, [cb(`bad-${h}`)]));
  c.push(block(c[3]!, "kmb4", [cb("bad-4"), rec(0, "0x1234"), good]));    // at K (3) and above: the good one binds
  CHAIN = c;
  await syncOnce();
  const v = await get(`/key/${V}`);
  assert.equal(v.status, 200);
  assert.deepEqual(v.body.key, { commitment: id("km-bad-good-key"), txid: good.txid, height: 4 });
  assert.equal(v.body.records_unreadable, 1);
  assert.equal(v.body.records.length, 1);
  const e = await get("/exposure");
  assert.equal(e.status, 200);
  assert.equal(e.body.bound.addresses, 1);
  assert.equal(e.body.records_unreadable, 1);
  assert.equal((await get(`/key/${A}`)).body.records_unreadable, 0, "HAPPY PATH: an address with readable records only");
  // A row whose txid is not one as the node writes it is refused by the fold alone, and left out the same way.
  const { foldKeys, keyTopicRows } = await import("../src/keys.js");
  const rows = await keyTopicRows([V]);
  const odd = { ...rows.find((r) => r.txid === good.txid)!, txid: "0x1234", pos: 3 };
  const k = foldKeys([...rows, odd], { keyRecordsFrom: 3, pqHeight: 6 }).get(V)!;
  assert.equal(k.unreadable, 2);
  assert.deepEqual(k.key, { commitment: id("km-bad-good-key"), txid: good.txid, height: 4 });
  // Rows of one address out of chain order (an unsorted call or a damaged table) make its fold refuse as a whole: the
  // address's records are counted unreadable and its key left unknown, never a throw (a route would answer 500).
  const later = { ...rows.find((r) => r.txid === good.txid)!, txid: id("km-bad-later"), height: 5 };
  const outOfOrder = foldKeys([later, ...rows], { keyRecordsFrom: 3, pqHeight: 6 }).get(V)!;
  assert.equal(outOfOrder.key, null);
  assert.equal(outOfOrder.unreadable, 1 + 2);
  assert.equal(outOfOrder.records.length, 0);
  const inOrder = foldKeys([...rows, later], { keyRecordsFrom: 3, pqHeight: 6 }).get(V)!;
  assert.deepEqual(inOrder.key, { commitment: id("km-bad-good-key"), txid: good.txid, height: 4 }, "HAPPY PATH: the same rows in chain order");
});
