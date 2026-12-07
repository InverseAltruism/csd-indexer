// What one run of the key check costs (src/keycheck.ts), with CSD_KEY_CHECK_MAX=6 and CSD_KEY_CHECK_BUDGET_MS=800: a run
// asks about at most 6 addresses with a key record (the 3 with the newest record, and 3 of the rest in address order,
// a slice that moves on each run, so every author is reached) and the sample; it stops at the budget and reports what
// it compared, and a node that does not answer holds it no longer than the budget. The sample is drawn from addresses
// with no key record: an author the run did not choose has a binding the run did not fold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";

let CHAIN: Blk[] = [];
let DELAY_MS = 0, HANG = false;
const asked: string[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
const node = await mockNode(() => CHAIN, async (url) => {
  if (url === "/rules") return { status: 200, body: { ok: true, switch_on_height: 50, key_records_from: 2 } };
  const m = /^\/key\/(0x[0-9a-f]{40})$/.exec(url);
  if (!m) return undefined;
  asked.push(m[1]!);
  if (HANG) await sleep(60_000);
  if (DELAY_MS) await sleep(DELAY_MS);
  const t = CHAIN[CHAIN.length - 1]!;
  return { status: 200, body: { ok: true, address: m[1], tip: t.hash, tip_height: t.height, key_records_from: 2, key: BOUND.get(m[1]!) ?? null, pending: null } };
});
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-check-budget");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_check_budget";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "2";
process.env.CSD_PQ_HEIGHT = "50";
process.env.CSD_KEY_CHECK_MAX = "6";
process.env.CSD_KEY_CHECK_BUDGET_MS = "800";

const { syncOnce } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { checkKeysOnce, currentKeyCheck, KEY_CHECK_SAMPLE } = await import("../src/keycheck.js");
await resetStoreForTests();
test.after(async () => { node.close(); await closeDb(); });

// 20 authors: author i's one record is at height i + 1, so every author but the first (below K) is bound, as the node
// answers.
const AUTHORS = Array.from({ length: 20 }, (_, i) => "0x" + (i + 16).toString(16).padStart(2, "0").repeat(20));
const genesis: Tx = { txid: id("kb-genesis"), inputs: [], outputs: AUTHORS.map((a) => ({ script_pubkey: a, value: 1000 })) };
const blocks: Blk[] = [block(null, "kb0", [genesis])];
AUTHORS.forEach((a, i) => {
  const rec: Tx = {
    txid: id(`kb-rec-${i}`), inputs: [{ prev_txid: genesis.txid, vout: i }], outputs: [{ script_pubkey: a, value: 1 }],
    app: { type: "Propose", domain: "csd.key", payload_hash: id(`kb-key-${i}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  };
  blocks.push(block(blocks[blocks.length - 1]!, `kb${i + 1}`, [{ txid: id(`kb-cb-${i}`), inputs: [], outputs: [{ script_pubkey: a, value: 50 }] }, rec]));
});
const BOUND = new Map(AUTHORS.slice(1).map((a, j) => [a, { commitment: id(`kb-key-${j + 1}`), txid: id(`kb-rec-${j + 1}`), height: j + 2 }]));
const newest = AUTHORS.slice(-3).reverse();
const others = [...AUTHORS.slice(0, -3)].sort();

test("HAPPY PATH: a run asks about the 3 newest authors, 3 others in address order and the sample, and compares them all", async () => {
  CHAIN = blocks;
  await syncOnce();
  asked.length = 0;
  await checkKeysOnce();
  const kc = currentKeyCheck()!;
  assert.equal(kc.skipped, null);
  assert.equal(kc.compared!.authors_total, 20);
  assert.equal(kc.compared!.budget_spent, false);
  assert.deepEqual(kc.compared!.disagreements, []);
  // Every address of the index is an author here, so the sample (addresses with no key record) is empty.
  assert.equal(kc.compared!.selected, 6);
  assert.equal(kc.compared!.checked, 6);
  assert.deepEqual(asked.slice(0, 3), newest, "the newest record first");
  assert.deepEqual(asked.slice(3), others.slice(0, 3), "then the slice, from the first address");
  assert.ok(KEY_CHECK_SAMPLE > 0);
});

test("the slice moves on each run and comes round again, so every author is reached", async () => {
  const seen = new Set<string>(asked);
  for (let run = 0; run < 6; run++) {
    asked.length = 0;
    await checkKeysOnce();
    assert.equal(currentKeyCheck()!.compared!.selected, 6);
    assert.deepEqual(asked.slice(0, 3), newest);
    for (const a of asked) seen.add(a);
  }
  assert.deepEqual([...seen].sort(), [...AUTHORS].sort(), "every author asked about within seven runs of 6");
});

test("a slow node: the run stops at the budget, reports what it compared, and the next run goes on from there", async () => {
  DELAY_MS = 300;
  try {
    asked.length = 0;
    const t0 = Date.now();
    await checkKeysOnce();
    const took = Date.now() - t0;
    const kc = currentKeyCheck()!;
    assert.equal(kc.skipped, null, String(kc.skipped));
    assert.equal(kc.compared!.budget_spent, true);
    assert.ok(kc.compared!.checked < kc.compared!.selected, `${kc.compared!.checked} of ${kc.compared!.selected}`);
    assert.ok(kc.compared!.checked >= 1);
    assert.ok(took < 800 + 400, `the run took ${took} ms against a budget of 800`);
  } finally { DELAY_MS = 0; }
});

test("a node that does not answer holds the run no longer than the budget", async () => {
  HANG = true;
  try {
    const t0 = Date.now();
    await checkKeysOnce();
    const took = Date.now() - t0;
    const kc = currentKeyCheck()!;
    assert.ok(took < 800 + 400, `the run took ${took} ms against a budget of 800`);
    assert.equal(kc.skipped, null, String(kc.skipped));
    assert.equal(kc.compared!.budget_spent, true);
    assert.equal(kc.compared!.checked, 0);
  } finally { HANG = false; }
});
