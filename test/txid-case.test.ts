// Our node writes ids as 0x and lowercase hex. A backend that writes a txid in upper case gets it stored in lowercase
// where src/rpc.ts blockByHeight reads the block: the same transaction is one row whatever case each block names it
// in, a coin an input names in upper case is the coin the index holds, an attestation that names its proposal in
// upper case is listed under it, and /key and the key check see one txid.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";
import { useKeyRules } from "./_key-rules.js";

let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("txid-case");
process.env.CSD_INDEX_PG_SCHEMA = "t_txid_case";
process.env.CSD_INDEX_FROM = "0";
await useKeyRules(1, null);

const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();
const srv = await listenLocal(buildApp());
const get = async (path: string) => (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`)).json() as Promise<Record<string, any>>;
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const A = "0x" + "a7".repeat(20), M = "0x" + "0c".repeat(20);
const upper = (h: string) => "0x" + h.slice(2).toUpperCase();
const C: Tx = { txid: id("tc-coinbase"), inputs: [], outputs: [{ script_pubkey: A, value: 50 }] };
const R: Tx = {
  txid: id("tc-record"), inputs: [{ prev_txid: upper(C.txid), vout: 0 }], outputs: [{ script_pubkey: A, value: 49 }],
  locktime: 1, app: { type: "Propose", domain: "csd.key", payload_hash: id("tc key"), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
};

test("a txid in upper case is stored, spent, repeated and answered in lowercase", async () => {
  const b0 = block(null, "tc0", [{ txid: id("tc-g"), inputs: [], outputs: [{ script_pubkey: M, value: 50 }] }]);
  const b1 = block(b0, "tc1", [{ ...C, txid: upper(C.txid) }]);
  const b2 = block(b1, "tc2", [{ txid: id("tc-cb2"), inputs: [], outputs: [{ script_pubkey: M, value: 50 }] }, { ...R, txid: upper(R.txid) }]);
  const b3 = block(b2, "tc3", [C]);            // the coinbase of height 1 again, now in lowercase
  const att: Tx = {
    txid: id("tc-attest"), inputs: [{ prev_txid: id("tc-cb2"), vout: 0 }], outputs: [{ script_pubkey: M, value: 49 }],
    app: { type: "Attest", proposal_id: upper(R.txid), score: 1, confidence: 1 },
  };
  const b4 = block(b3, "tc4", [{ txid: id("tc-cb4"), inputs: [], outputs: [{ script_pubkey: M, value: 50 }] }, att]);
  CHAIN = [b0, b1, b2, b3, b4];
  await syncOnce();
  assert.equal(await indexedHeight(), 4, "the record's input found its coin: no author hold");
  const rows = JSON.parse(JSON.stringify(await store().all("SELECT txid, height FROM txs WHERE txid IN (?, ?) ORDER BY height", C.txid, R.txid)));
  assert.deepEqual(rows, [{ txid: C.txid, height: 1 }, { txid: R.txid, height: 2 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(await store().all("SELECT height, txid FROM tx_repeats"))), [{ height: 3, txid: C.txid }],
    "the lowercase occurrence is a repeat of the uppercase one");
  const k = await get(`/key/${A}`);
  assert.deepEqual(k.key, { commitment: id("tc key"), txid: R.txid, height: 2 });
  assert.equal((await get(`/tx/${R.txid}`)).txid, R.txid, "HAPPY PATH: the lowercase id finds the transaction");
  const atts = await get(`/proposal/${R.txid}/attestations`) as unknown as { txid: string; proposal_id: string }[];
  assert.deepEqual(atts.map((a) => [a.txid, a.proposal_id]), [[att.txid, R.txid]], "the attestation is listed under its proposal");
});

test("/tx/:id/status, /proposal/:id and /proposal/:id/attestations take an id in upper case as the stored lowercase one", async () => {
  const status = await get(`/tx/${upper(R.txid)}/status`);
  assert.equal(status.block_height, 2);
  assert.equal((await get(`/proposal/${upper(R.txid)}`)).txid, R.txid);
  const atts = await get(`/proposal/${upper(R.txid)}/attestations`) as unknown as { proposal_id: string }[];
  assert.deepEqual(atts.map((a) => a.proposal_id), [R.txid]);
  assert.equal((await get(`/tx/${R.txid}/status`)).block_height, 2, "HAPPY PATH: the lowercase id");
});

test("/address/:a/reputation answers 400 for a string that is not an address, and takes one in upper case", async () => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/address/0x1234/reputation`);
  assert.equal(r.status, 400);
  const m = await get(`/address/${upper(M)}/reputation`);
  assert.equal(m.address, M);
  assert.equal(m.attestations, 1, "HAPPY PATH: the attester's one attestation");
});
