// A record's author is the owner of the coin input 0 spends, whatever the signature area's form. Through syncOnce
// against a mock node (the call shape production runs): a block whose record spends at input 0 a coin the index does
// not hold is not written, the pass stops below it, and /health names it in `authorHold` until a pass writes a block;
// the event stream names an attestation's writer as the stored row does.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import type { IndexEvent } from "../src/events.js";

let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("author-hold");
process.env.CSD_INDEX_PG_SCHEMA = "t_author_hold";
process.env.CSD_INDEX_FROM = "0";

const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { bus } = await import("../src/events.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();

const srv = buildApp().listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const health = async () => (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`)).json() as Promise<Record<string, unknown>>;
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const AREA = "0x" + "5a".repeat(7889);   // a signature area of 7,889 bytes, no key in the 99-byte form
const coinbase = (tag: string): Tx => ({ txid: id(`cb-${tag}`), inputs: [], outputs: [{ script_pubkey: A, value: 50 }] });
const rec = (tag: string, prev: string, app: Record<string, unknown>): Tx =>
  ({ txid: id(tag), inputs: [{ prev_txid: prev, vout: 0, script_sig: AREA } as never], outputs: [{ script_pubkey: B, value: 1 }], app });
const C0 = coinbase("0"), C1 = coinbase("1"), C2 = coinbase("2");
const P = rec("p", C0.txid, { type: "Propose", domain: "hold:test", payload_hash: id("ph"), uri: "u", expires_epoch: 9 });
const V = rec("v", P.txid, { type: "Attest", proposal_id: P.txid, score: 100, confidence: 100 });
const MISSING = rec("missing", id("a coin no block made"), { type: "Propose", domain: "hold:test", payload_hash: id("ph2"), uri: "u2", expires_epoch: 9 });
const b0 = block(null, "0", [C0]);
const b1 = block(b0, "1", [C1, P, V]);   // V spends P's output 0, which pays B
const held = block(b1, "2-held", [C2, MISSING]);

test("HAPPY PATH: before any pass and over a chain that names every author, authorHold is null", async () => {
  assert.equal((await health()).authorHold, null);
  CHAIN = [b0];
  await syncOnce();
  assert.equal((await health()).authorHold, null);
});

test("a record whose input 0 coin the index does not hold stops the pass below its block; /health names it", async () => {
  const events: IndexEvent[] = [];
  const off = bus.onEvent((e) => events.push(e));
  try {
    CHAIN = [b0, b1, held];
    const r = await syncOnce();
    assert.equal(r.blocks, 1, "block 1 written, block 2 not");
  } finally { off(); }
  assert.equal(await indexedHeight(), 1);
  assert.equal((await store().all("SELECT 1 FROM txs WHERE height = 2")).length, 0, "nothing of the held block is stored");
  const h = await health();
  assert.deepEqual(h.authorHold, { height: 2, txid: MISSING.txid, reason: "the coin input 0 spends is not in the index" });
  assert.equal(h.indexed_height, 1);
  // block 1's records: the author is the owner of the coin input 0 spends, in the rows and on the stream
  assert.deepEqual(await store().all("SELECT txid, signer FROM txs WHERE height = 1 AND coinbase = 0 ORDER BY pos"), [{ txid: P.txid, signer: A }, { txid: V.txid, signer: B }]);
  assert.equal((await store().get<{ attester: string }>("SELECT attester FROM attestations WHERE txid = ?", V.txid))?.attester, B);
  const att = events.find((e) => e.kind === "attestation");
  assert.deepEqual(att && { txid: att.txid, attester: att.attester }, { txid: V.txid, attester: B }, "the stream names the stored attester");
  // the next pass holds again at the same place
  await syncOnce();
  assert.equal(await indexedHeight(), 1);
  assert.equal(((await health()).authorHold as { height: number }).height, 2);
});

test("a pass that writes a block clears authorHold", async () => {
  const fixed = block(b1, "2-fixed", [C2, rec("fixed", C1.txid, { type: "Propose", domain: "hold:test", payload_hash: id("ph3"), uri: "u3", expires_epoch: 9 })]);
  CHAIN = [b0, b1, fixed];
  await syncOnce();
  assert.equal(await indexedHeight(), 2);
  assert.equal((await health()).authorHold, null);
  assert.equal((await store().get<{ proposer: string }>("SELECT proposer FROM proposals WHERE txid = ?", id("fixed")))?.proposer, A);
});
