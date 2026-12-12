// The key check runs beside the sync loop (src/keycheck.ts), and a sync pass may switch the active backend
// (rpc.selectBackend) while a run asks the node. A run reads every answer, its first /tip to its last, from the backend
// that was active when it began, so it never compares one node's tip and rules with another's keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";

let CHAIN: Blk[] = [];
const inner = await mockNode(() => CHAIN, (url) => {
  if (url === "/rules") return { status: 200, body: { ok: true, switch_on_height: 50, key_records_from: 2 } };
  const m = /^\/key\/(0x[0-9a-f]{40})$/.exec(url);
  if (!m) return undefined;
  const t = CHAIN[CHAIN.length - 1]!;
  return { status: 200, body: { ok: true, address: m[1], tip: t.hash, tip_height: t.height, key_records_from: 2, key: BOUND.get(m[1]!) ?? null, pending: null } };
});

// Two backends in front of one node, each counting what it was asked. A's /tip fails while FAIL_A is set, which is how
// a selection sees it gone.
let FAIL_A = false;
let ON_FIRST_KEY: (() => Promise<void>) | null = null;
const reads = { a: [] as string[], b: [] as string[] };
function backend(name: "a" | "b") {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    reads[name].push(url);
    if (name === "a" && url.startsWith("/key/") && ON_FIRST_KEY) { const f = ON_FIRST_KEY; ON_FIRST_KEY = null; await f(); }
    if (name === "a" && FAIL_A && url === "/tip") { res.statusCode = 503; return res.end("{}"); }
    const r = await fetch(inner.url + url);
    res.statusCode = r.status;
    res.setHeader("content-type", "application/json");
    res.end(await r.text());
  };
}
const A = await listenLocal(backend("a")), B = await listenLocal(backend("b"));
const urlOf = (s: typeof A) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
process.env.CSD_RPC_BACKENDS = `${urlOf(A)},${urlOf(B)}`;
process.env.CSD_INDEX_DB = tmpDb("key-check-backend");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_check_backend";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "2";
process.env.CSD_PQ_HEIGHT = "50";

const { syncOnce } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const rpc = await import("../src/rpc.js");
const { checkKeysOnce, currentKeyCheck } = await import("../src/keycheck.js");
await resetStoreForTests();
test.after(async () => { A.close(); B.close(); inner.close(); await closeDb(); });

const AUTHORS = Array.from({ length: 4 }, (_, i) => "0x" + (i + 0x40).toString(16).repeat(20));
const genesis: Tx = { txid: id("kbe-genesis"), inputs: [], outputs: AUTHORS.map((a) => ({ script_pubkey: a, value: 1000 })) };
const blocks: Blk[] = [block(null, "kbe0", [genesis])];
AUTHORS.forEach((a, i) => {
  const rec: Tx = {
    txid: id(`kbe-rec-${i}`), inputs: [{ prev_txid: genesis.txid, vout: i }], outputs: [{ script_pubkey: a, value: 1 }],
    locktime: 2, app: { type: "Propose", domain: "csd.key", payload_hash: id(`kbe-key-${i}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  };
  blocks.push(block(blocks[blocks.length - 1]!, `kbe${i + 1}`, [{ txid: id(`kbe-cb-${i}`), inputs: [], outputs: [{ script_pubkey: a, value: 50 }] }, rec]));
});
const BOUND = new Map(AUTHORS.slice(1).map((a, j) => [a, { commitment: id(`kbe-key-${j + 1}`), txid: id(`kbe-rec-${j + 1}`), height: j + 2 }]));

test("a backend switch during a run: the run reads on from the backend it began with, and compares", async () => {
  CHAIN = blocks;
  await syncOnce();
  assert.equal(rpc.activeBackend(), urlOf(A));
  reads.a.length = 0; reads.b.length = 0;
  // While A answers the run's first /key, a selection finds A's /tip gone and moves to B.
  ON_FIRST_KEY = async () => {
    FAIL_A = true;
    try { await rpc.selectBackend(); } finally { FAIL_A = false; }
  };
  await checkKeysOnce();
  assert.equal(rpc.activeBackend(), urlOf(B), "the selection moved to B during the run");
  const asked = (r: string[]) => r.filter((u) => u.startsWith("/key/") || u === "/rules");
  assert.deepEqual(asked(reads.b), [], "B was asked nothing of the run");
  const kc = currentKeyCheck()!;
  assert.equal(kc.skipped, null, String(kc.skipped));
  assert.equal(asked(reads.a).filter((u) => u.startsWith("/key/")).length, kc.compared!.selected);
  assert.equal(kc.compared!.checked, kc.compared!.selected);
  assert.equal(kc.compared!.disagreement_count, 0);
  // HAPPY PATH: the next run begins on the backend now active.
  reads.a.length = 0; reads.b.length = 0;
  await checkKeysOnce();
  assert.equal(currentKeyCheck()!.skipped, null);
  assert.equal(asked(reads.a).length, 0);
  assert.equal(asked(reads.b).filter((u) => u.startsWith("/key/")).length, currentKeyCheck()!.compared!.selected);
});
