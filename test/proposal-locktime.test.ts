// proposals.locktime: each Propose's transaction locktime (a u32), which the key map folds. A row written by this
// release has it; a database written before the column gains it at its next start with every row unknown (NULL, never
// 0); the fill (src/locktime-fill.ts) reads the key topic's unknown rows from the node's blocks. A key record row whose
// locktime is unknown at or above K is counted unreadable, and its address's key is unknown. /key/:a serves each record's
// locktime; the proposal routes serve none.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";

// The rule that a key record counts only with K in its transaction's locktime is csd-light's, from the release that
// carries it (npm window 6). Set this to true with that re-pin: the tests below that need the rule then run.
const LOCKTIME_RULE_PINNED = false;
const NEEDS_RULE = LOCKTIME_RULE_PINNED ? false : "needs csd-light with the key record locktime rule; on at the re-pin (LOCKTIME_RULE_PINNED)";

let CHAIN: Blk[] = [];
let blockReads = 0;
const node = await mockNode(() => { blockReads++; return CHAIN; });
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("proposal-locktime");
process.env.CSD_INDEX_PG_SCHEMA = "t_proposal_locktime";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "3";
process.env.CSD_PQ_HEIGHT = "6";

const { syncOnce } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { keyTopicRows, payloadTx, foldKeys, exposure } = await import("../src/keys.js");
const { fillKeyLocktimes, resetLocktimeFillForTests } = await import("../src/locktime-fill.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();

const srv = await listenLocal(buildApp());
const get = async (path: string) => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`);
  return { status: r.status, body: await r.json() as Record<string, any> };
};
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const K = 3;
const A = "0x" + "a7".repeat(20), B = "0x" + "b7".repeat(20), C = "0x" + "c7".repeat(20);
const NOBODY = "0x" + "e7".repeat(20);
const GENESIS: Tx = { txid: id("pl-genesis"), inputs: [], outputs: [A, A, B, C, C, NOBODY].map((a) => ({ script_pubkey: a, value: 1_000 })) };
const record = (tag: string, vout: number, locktime: unknown): Tx => ({
  txid: id(`pl-${tag}`), locktime: locktime as number, inputs: [{ prev_txid: GENESIS.txid, vout }], outputs: [{ script_pubkey: NOBODY, value: 900 }],
  app: { type: "Propose", domain: "csd.key", payload_hash: id(`pl-key-${tag}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
});
const cb = (h: string): Tx => ({ txid: id(`pl-cb-${h}`), locktime: Number(h.replace(/\D/g, "")), inputs: [], outputs: [{ script_pubkey: NOBODY, value: 50 }] });
const RA1 = record("a1", 0, K);            // height 1, below K
const OTHER: Tx = { ...record("other", 5, 9), app: { type: "Propose", domain: "m:test", payload_hash: id("pl-other"), uri: "u", expires_epoch: 99 } };
const RA3 = record("a3", 1, K);            // height 3, at K: binds A
const RB3 = record("b3", 2, K);            // height 3: binds B
const RC4 = record("c4", 3, 0);            // height 4, locktime 0: no key record where the rule is in force
const RC5 = record("c5", 4, 0xffff_ffff);  // height 5, the largest u32
const b0 = block(null, "pl0", [GENESIS]);
const b1 = block(b0, "pl1", [cb("1"), RA1]);
const b2 = block(b1, "pl2", [cb("2"), OTHER]);
const b3 = block(b2, "pl3", [cb("3"), RA3, RB3]);
const b4 = block(b3, "pl4", [cb("4"), RC4]);
const b5 = block(b4, "pl5", [cb("5"), RC5]);
const MAIN = [b0, b1, b2, b3, b4, b5];

const locktimes = async () => Object.fromEntries((await store().all<{ txid: string; locktime: number | null }>(
  "SELECT txid, locktime FROM proposals ORDER BY height, txid")).map((r) => [r.txid, r.locktime]));
const WRITTEN = { [RA1.txid]: K, [OTHER.txid]: 9, [RA3.txid]: K, [RB3.txid]: K, [RC4.txid]: 0, [RC5.txid]: 0xffff_ffff };
/** The database as the release before this one leaves it: the same rows, no locktime column. */
async function olderRelease(): Promise<void> {
  await store().exec("ALTER TABLE proposals DROP COLUMN locktime");
  await closeDb();
}
const restart = async () => { await closeDb(); resetLocktimeFillForTests(); };

test("HAPPY PATH: a block written by this release stores each proposal's locktime, the largest u32 included", async () => {
  CHAIN = MAIN;
  await syncOnce();
  assert.deepEqual(await locktimes(), WRITTEN);
});

test("a locktime that is not a u32 is stored as unknown, never clamped or read as 0", async () => {
  await resetStoreForTests();
  const odd = [record("odd-str", 0, "7"), record("odd-neg", 1, -1), record("odd-big", 2, 2 ** 32), record("odd-frac", 3, 1.5), record("odd-none", 4, undefined)];
  const g = block(null, "plo0", [GENESIS]);
  CHAIN = [g, block(g, "plo1", [cb("1"), ...odd])];
  await syncOnce();
  assert.deepEqual(Object.values(await locktimes()), [null, null, null, null, null]);
  await resetStoreForTests();
  CHAIN = MAIN;
  await syncOnce();
});

test("a database written before the column gains it at start with every row unknown; the API answers as before", async () => {
  const before = {
    one: (await get(`/proposal/${RA3.txid}`)).body,
    domain: (await get("/domain/csd.key/proposals")).body,
    from: (await get("/domain/csd.key/proposals?from=0")).body,
    feed: (await get("/proposals")).body,
  };
  assert.equal("locktime" in before.one, false, "the proposal routes serve no locktime");
  await olderRelease();
  assert.deepEqual(await locktimes(), Object.fromEntries(Object.keys(WRITTEN).map((t) => [t, null])), "unknown, not 0");
  assert.deepEqual({
    one: (await get(`/proposal/${RA3.txid}`)).body,
    domain: (await get("/domain/csd.key/proposals")).body,
    from: (await get("/domain/csd.key/proposals?from=0")).body,
    feed: (await get("/proposals")).body,
  }, before, "a migrated index and a fresh one answer alike");
  await restart();
  assert.deepEqual(Object.values(await locktimes()), Object.keys(WRITTEN).map(() => null), "HAPPY PATH: a start over the column changes no row");
});

test("a key record row of unknown locktime at or above K is unreadable and leaves its address's key unknown; below K it is not", async () => {
  // The rows of the test before: every locktime unknown.
  const a = (await get(`/key/${A}`)).body;
  assert.equal(a.key, null);
  assert.equal(a.records_unreadable, 2, "A's record at K is unknown: its address's two records are left out");
  assert.deepEqual(a.records, []);
  const b = (await get(`/key/${B}`)).body;
  assert.deepEqual([b.key, b.records_unreadable], [null, 1]);
  const e = (await get("/exposure")).body;
  assert.equal(e.bound.addresses, 0);
  assert.equal(e.records_unreadable, 5);
  // Below K, or with K unset, a locktime decides nothing: an unknown one is no unreadable row. The pinned csd-light lists
  // every row of a key record's shape; with the rule only a transaction with K in its locktime is a key record, so an
  // unknown one folded as 0, or any row while K is unset, is not listed.
  const rows = await keyTopicRows([A]);
  const below = foldKeys(rows.filter((r) => Number(r.height) < K), { keyRecordsFrom: K, pqHeight: 6 }).get(A)!;
  assert.deepEqual([below.key, below.unreadable, below.records.length], [null, 0, LOCKTIME_RULE_PINNED ? 0 : 1]);
  const unset = foldKeys(rows, { keyRecordsFrom: null, pqHeight: null }).get(A)!;
  assert.deepEqual([unset.key, unset.unreadable, unset.records.length], [null, 0, LOCKTIME_RULE_PINNED ? 0 : 2]);
  // HAPPY PATH: the same rows with their locktimes known bind.
  const known = foldKeys(rows.map((r) => ({ ...r, locktime: K })), { keyRecordsFrom: K, pqHeight: 6 }).get(A)!;
  assert.deepEqual(known.key, { commitment: id("pl-key-a3"), txid: RA3.txid, height: 3 });
  assert.equal(known.unreadable, 0);
});

test("the fill reads the key topic's unknown rows from the node's blocks; a second pass reads nothing", async () => {
  blockReads = 0;
  const r = await fillKeyLocktimes();
  assert.deepEqual(r, { filled: 5, unknown: 0 });
  assert.equal(blockReads, 4, "one read per height that holds an unknown key topic row (1, 3, 4, 5)");
  const filled = await locktimes();
  assert.deepEqual(filled, { ...WRITTEN, [OTHER.txid]: null }, "the key topic's rows; a row outside it stays unknown");
  assert.equal((await get("/health")).body.key_locktime_unknown, 0);
  assert.deepEqual((await get(`/key/${A}`)).body.key, { commitment: id("pl-key-a3"), txid: RA3.txid, height: 3 }, "HAPPY PATH: A is bound again");
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 0, unknown: 0 });
  assert.equal(blockReads, 0, "idempotent: nothing left to read");
  assert.deepEqual(await locktimes(), filled);
});

test("the fill is bounded per pass and goes on where it stopped, also after a restart", async () => {
  await store().run("UPDATE proposals SET locktime = NULL");
  await restart();
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(2), { filled: 3, unknown: 2 }, "heights 1 and 3");
  assert.equal(blockReads, 2);
  await restart();
  assert.equal((await get("/health")).body.key_locktime_unknown, null, "null before a pass");
  assert.deepEqual(await fillKeyLocktimes(2), { filled: 2, unknown: 0 }, "heights 4 and 5");
  assert.deepEqual(await locktimes(), { ...WRITTEN, [OTHER.txid]: null });
});

test("the fill writes only from the block the index holds: another hash, or no answer, fills nothing until it is", async () => {
  await store().run("UPDATE proposals SET locktime = NULL WHERE domain = 'csd.key'");
  await restart();
  const other = { ...b1, hash: id("pl-other-1") };
  CHAIN = [b0, other, b2, b3, b4, b5];
  assert.deepEqual(await fillKeyLocktimes(), { filled: 0, unknown: 5 }, "the pass ends at height 1");
  CHAIN = [b0];
  assert.deepEqual(await fillKeyLocktimes(), { filled: 0, unknown: 5 }, "a node without the block");
  CHAIN = MAIN;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 5, unknown: 0 }, "HAPPY PATH: the held block fills");
});

test("a block whose transaction carries no u32 locktime leaves its row unknown; a process asks about it once", async () => {
  await store().run("UPDATE proposals SET locktime = NULL WHERE domain = 'csd.key'");
  await restart();
  CHAIN = [b0, { ...b1, txs: b1.txs.map((t) => (t.txid === RA1.txid ? { ...t, locktime: "3" as never } : t)) }, b2, b3, b4, b5];
  assert.deepEqual(await fillKeyLocktimes(), { filled: 4, unknown: 1 });
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 0, unknown: 1 });
  assert.equal(blockReads, 0, "not asked again in this process");
  CHAIN = MAIN;
  await restart();
  assert.deepEqual(await fillKeyLocktimes(), { filled: 1, unknown: 0 }, "a new process asks again");
});

test("the fold is handed each row's own locktime", async () => {
  const rows = await keyTopicRows();
  assert.deepEqual(rows.map((r) => [r.txid, payloadTx(r).locktime]),
    [[RA1.txid, K], [RA3.txid, K], [RB3.txid, K], [RC4.txid, 0], [RC5.txid, 0xffff_ffff]]);
});

test("/key/:a serves each record's stored locktime, null where it is unknown; every other field as before", async () => {
  const ra1 = { commitment: id("pl-key-a1"), txid: RA1.txid, height: 1, pos: 1, binds: false };
  const ra3 = { commitment: id("pl-key-a3"), txid: RA3.txid, height: 3, pos: 1, binds: true };
  const known = (await get(`/key/${A}`)).body;
  assert.deepEqual(known.records, [{ ...ra1, locktime: K }, { ...ra3, locktime: K }]);
  assert.deepEqual((await get(`/key/${C}`)).body.records.map((r: { locktime: unknown }) => r.locktime),
    LOCKTIME_RULE_PINNED ? [] : [0, 0xffff_ffff], "the largest u32 as stored");
  // A row an older release wrote, below K: listed with an unknown locktime under the pinned csd-light; with the rule it
  // is no key record and is not listed.
  await store().run("UPDATE proposals SET locktime = NULL WHERE txid = ?", RA1.txid);
  const unknown = (await get(`/key/${A}`)).body;
  assert.deepEqual(unknown.records, LOCKTIME_RULE_PINNED ? [{ ...ra3, locktime: K }] : [{ ...ra1, locktime: null }, { ...ra3, locktime: K }]);
  assert.deepEqual(unknown.key, known.key, "HAPPY PATH: the binding is unchanged");
  await store().run("UPDATE proposals SET locktime = ? WHERE txid = ?", K, RA1.txid);
});

// The rule itself (csd-light): only a record with K in its locktime binds. C's two records carry 0 and 2^32 - 1.
test("a csd.key row with locktime 0 at or above K binds nobody; C is not bound", { skip: NEEDS_RULE }, async () => {
  const c = (await get(`/key/${C}`)).body;
  assert.equal(c.key, null);
  assert.equal(c.records_unreadable, 0);
  // exposure() itself: /exposure is memoized per tip, and the tip has not moved since an earlier test read it.
  assert.equal((await exposure({ keyRecordsFrom: K, pqHeight: 6 }))!.bound.addresses, 2, "A and B");
});

test("HAPPY PATH under the rule: a key record with K in its locktime binds", { skip: NEEDS_RULE }, async () => {
  assert.deepEqual((await get(`/key/${A}`)).body.key, { commitment: id("pl-key-a3"), txid: RA3.txid, height: 3 });
  assert.deepEqual((await get(`/key/${B}`)).body.key, { commitment: id("pl-key-b3"), txid: RB3.txid, height: 3 });
});
