// With CSD_INDEX_FROM above 0 a key record whose input 0 coin lies below the start has no author (README "Honest
// limits"): it binds nobody, and the key map, /key and /exposure still answer for everyone else.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";
import { useKeyRules } from "./_key-rules.js";

const X = "0x" + "d4".repeat(20), Y = "0x" + "e6".repeat(20);
const rec = (tag: string, prev: string, commitment: string): Tx => ({
  txid: id(tag), inputs: [{ prev_txid: prev, vout: 0 }], outputs: [{ script_pubkey: Y, value: 1 }],
  locktime: 1, app: { type: "Propose", domain: "csd.key", payload_hash: commitment, uri: "slh-dsa-sha2-128s", expires_epoch: 5 },
});
const cb = (tag: string, to: string): Tx => ({ txid: id(`floor-cb-${tag}`), inputs: [], outputs: [{ script_pubkey: to, value: 50 }] });
const C0 = cb("0", X), C2 = cb("2", X);
const ORPHANED = rec("floor-orphaned", C0.txid, id("key 1"));   // spends a coin of height 0, below the start
const BINDS = rec("floor-binds", C2.txid, id("key 2"));
const b0 = block(null, "f0", [C0]);
const b1 = block(b0, "f1", [cb("1", Y)]);
const b2 = block(b1, "f2", [C2, ORPHANED]);
const b3 = block(b2, "f3", [cb("3", Y), BINDS]);
const CHAIN: Blk[] = [b0, b1, b2, b3];

const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-map-floor");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_map_floor";
process.env.CSD_INDEX_FROM = "2";
await useKeyRules(1, null);

const { syncOnce } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();
const srv = await listenLocal(buildApp());
const get = async (path: string) => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`);
  return { status: r.status, body: await r.json() as Record<string, any> };
};
test.after(async () => { srv.close(); node.close(); await closeDb(); });

test("a key record with no author binds nobody; the record with one binds its author", async () => {
  await syncOnce();
  const x = await get(`/key/${X}`);
  assert.equal(x.status, 200);
  assert.deepEqual(x.body.key, { commitment: id("key 2"), txid: BINDS.txid, height: 3 });
  assert.deepEqual(x.body.records.map((r: { txid: string }) => r.txid), [BINDS.txid]);
  const e = await get("/exposure");
  assert.equal(e.status, 200);
  assert.equal(e.body.bound.addresses, 1);
});
