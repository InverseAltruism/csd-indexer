// proposals.locktime: each Propose's transaction locktime (a u32), which the key map folds. A row written by this
// release has it; a database written before the column gains it at its next start with every row unknown (NULL, never
// 0); the fill (src/locktime-fill.ts) reads the key topic's unknown rows from the node's blocks. A key record row whose
// locktime is unknown at or above K is counted unreadable, and its address's key is unknown. /key/:a serves each record's
// locktime; the proposal routes serve none.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tmpDb } from "./_tmpdb.js";
import { spyStore } from "./_store-spy.js";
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
  // exposure() itself, the census without the route's memo.
  assert.equal((await exposure({ keyRecordsFrom: K, pqHeight: 6 }))!.bound.addresses, 2, "A and B");
});

test("HAPPY PATH under the rule: a key record with K in its locktime binds", { skip: NEEDS_RULE }, async () => {
  assert.deepEqual((await get(`/key/${A}`)).body.key, { commitment: id("pl-key-a3"), txid: RA3.txid, height: 3 });
  assert.deepEqual((await get(`/key/${B}`)).body.key, { commitment: id("pl-key-b3"), txid: RB3.txid, height: 3 });
});

// A fresh index of `chain` with the locktime of the key topic rows `unknown` names set back to unknown, as an older
// release leaves them; the fill's process memory as a new process's.
async function migrated(chain: Blk[], unknown: string[]): Promise<void> {
  await resetStoreForTests();
  CHAIN = chain;
  await syncOnce();
  for (const t of unknown) await store().run("UPDATE proposals SET locktime = NULL WHERE txid = ?", t);
  await restart();
}
const D = "0x" + "d8".repeat(20), E = "0x" + "e8".repeat(20), F = "0x" + "f8".repeat(20);
const G2: Tx = { txid: id("pl-g2"), inputs: [], outputs: [D, D, E, E, F, F].map((a) => ({ script_pubkey: a, value: 1_000 })) };
const rec2 = (tag: string, vout: number, app: Record<string, unknown> = {}): Tx => ({
  txid: id(`pl2-${tag}`), locktime: K, inputs: [{ prev_txid: G2.txid, vout }], outputs: [{ script_pubkey: NOBODY, value: 900 }],
  app: { type: "Propose", domain: "csd.key", payload_hash: id(`pl2-key-${tag}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99, ...app },
});
const D3 = rec2("d3", 0, { payload_hash: "0x1234" }), D4 = rec2("d4", 1);     // a malformed payload, then a valid record
const E3 = rec2("e3", 2, { uri: "another text" }), E4 = rec2("e4", 3);        // another text, then a valid record
const F3 = rec2("f3", 4), F4 = rec2("f4", 5);                                 // a valid record at K, then one above K
const m0 = block(null, "plm0", [G2]);
const m1 = block(m0, "plm1", [cb("1")]);
const m2 = block(m1, "plm2", [cb("2")]);
const m3 = block(m2, "plm3", [cb("3"), D3, E3, F3]);
const m4 = block(m3, "plm4", [cb("4"), D4, E4, F4]);
const MIXED = [m0, m1, m2, m3, m4];
const bindingOf = async (a: string) => (await get(`/key/${a}`)).body;

test("a key topic row of unknown locktime at K leaves its address unknown whatever its payload; a later record binds nothing", async () => {
  await migrated(MIXED, [D3.txid, E3.txid, F3.txid]);
  for (const [a, n] of [[D, 2], [E, 2], [F, 2]] as const) {
    const k = await bindingOf(a);
    assert.deepEqual([k.key, k.records_unreadable, k.records], [null, n, []], `${a}: no binding, both rows unreadable`);
  }
  assert.deepEqual(await fillKeyLocktimes(), { filled: 3, unknown: 0 });
  // HAPPY PATH: with the locktimes known, the malformed row is refused alone, the other text is no record, and F's
  // first record binds, not its later one.
  const d = await bindingOf(D), e = await bindingOf(E), f = await bindingOf(F);
  assert.deepEqual([d.key?.txid, d.records_unreadable], [D4.txid, 1]);
  assert.deepEqual([e.key?.txid, e.records_unreadable], [E4.txid, 0]);
  assert.deepEqual([f.key?.txid, f.records_unreadable, f.records.map((r: { binds: boolean }) => r.binds)], [F3.txid, 0, [true, false]]);
});

test("the fill reads again a height whose block a reorganization replaced", async () => {
  await migrated(MIXED, [F3.txid]);
  assert.equal((await fillKeyLocktimes()).filled, 1, "height 3 read and filled");
  // The branch that wins replaces height 3 with a block whose record the node first gives without a u32 locktime.
  const F3x = rec2("f3x", 4);
  const m3x = block(m2, "plm3x", [cb("3x"), { ...F3x, locktime: "late" as never }], 5000);
  CHAIN = [m0, m1, m2, m3x];
  assert.equal((await syncOnce()).reorgs, 1);
  assert.equal((await bindingOf(F)).records_unreadable, 1);
  CHAIN = [m0, m1, m2, { ...m3x, txs: m3x.txs.map((t) => (t.txid === F3x.txid ? F3x : t)) }];
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 1, unknown: 0 });
  assert.equal(blockReads, 1);
  assert.equal((await bindingOf(F)).key?.txid, F3x.txid, "HAPPY PATH: the replacing record binds");
});

test("/exposure answers a fill at the same tip as a fresh index does, the fill of another process too", async () => {
  await migrated(MIXED, [F3.txid]);
  const fresh = async () => (await exposure({ keyRecordsFrom: K, pqHeight: 6 }))!;
  const before = (await get("/exposure")).body;
  assert.deepEqual([before.bound.addresses, before.records_unreadable], [2, 3], "D and E bound; F's two rows and D's malformed row");
  await fillKeyLocktimes();
  assert.deepEqual((await get("/exposure")).body, await fresh());
  assert.deepEqual([(await get("/exposure")).body.bound.addresses, (await get("/exposure")).body.records_unreadable], [3, 1]);
  // Another process: the row set back and read, then filled by a write this process did not make.
  await store().run("UPDATE proposals SET locktime = NULL WHERE txid = ?", F3.txid);
  assert.equal((await get("/exposure")).body.bound.addresses, 2);
  await store().run("UPDATE proposals SET locktime = ? WHERE txid = ?", K, F3.txid);
  assert.deepEqual((await get("/exposure")).body, await fresh());
});

test("a block whose transaction list holds a null entry still fills the rows after it", async () => {
  await migrated(MIXED, [D3.txid, F3.txid]);
  CHAIN = [m0, m1, m2, { ...m3, txs: [m3.txs[0]!, null as never, ...m3.txs.slice(1)] }, m4];
  assert.deepEqual(await fillKeyLocktimes(), { filled: 2, unknown: 0 });
  CHAIN = MIXED;
});

test("the fill writes only while the index holds the block it read: a hash changed between the read and the write fills nothing", async () => {
  await migrated(MIXED, [F3.txid]);
  const ROWS_READ = "SELECT txid FROM proposals WHERE domain = ? AND locktime IS NULL AND height = ?";
  let swap = true;
  const undo = spyStore(store(), async (method, args, real, on) => {
    const out = await real(...args);
    if (swap && method === "all" && args[0] === ROWS_READ) await on.run("UPDATE blocks SET hash = ? WHERE height = 3", id("pl-swapped"));
    return out;
  });
  try {
    assert.deepEqual(await fillKeyLocktimes(), { filled: 0, unknown: 1 });
    assert.equal((await locktimes())[F3.txid], null, "the row stays unknown");
  } finally { undo(); }
  await store().run("UPDATE blocks SET hash = ? WHERE height = 3", m3.hash);
  swap = false;
  await restart();
  assert.deepEqual(await fillKeyLocktimes(), { filled: 1, unknown: 0 }, "HAPPY PATH: the held hash, the same pass, fills");
});

test("a pass reads at most 32 blocks; the next pass goes on", async () => {
  const W = "0x" + "c9".repeat(20), n = 33;
  const g: Tx = { txid: id("pl-many-g"), inputs: [], outputs: Array.from({ length: n }, () => ({ script_pubkey: W, value: 10 })) };
  const recs = Array.from({ length: n }, (_, i): Tx => ({
    txid: id(`pl-many-${i}`), locktime: K, inputs: [{ prev_txid: g.txid, vout: i }], outputs: [{ script_pubkey: NOBODY, value: 9 }],
    app: { type: "Propose", domain: "csd.key", payload_hash: id(`pl-many-key-${i}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  }));
  const chain: Blk[] = [block(null, "plmany0", [g])];
  for (let h = 1; h <= n; h++) chain.push(block(chain[h - 1]!, `plmany${h}`, [cb(String(h)), recs[h - 1]!]));
  await migrated(chain, recs.map((r) => r.txid));
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 32, unknown: 1 });
  assert.equal(blockReads, 32);
  blockReads = 0;
  assert.deepEqual(await fillKeyLocktimes(), { filled: 1, unknown: 0 });
  assert.equal(blockReads, 1);
});

test("the proposal routes answer the fields they answered before 0.3.24, each named", async () => {
  await migrated(MAIN, []);
  const FIELDS = ["txid", "domain", "payload_hash", "uri", "expires_epoch", "proposer", "fee", "height", "time"];
  const keysOf = (o: Record<string, unknown>) => Object.keys(o).sort();
  const one = await get(`/proposal/${RA3.txid}`);
  assert.equal(one.status, 200);
  assert.deepEqual(keysOf(one.body).filter((k) => FIELDS.includes(k) || k === "locktime"), [...FIELDS].sort());
  for (const path of ["/domain/csd.key/proposals", "/domain/csd.key/proposals?from=0"]) {
    const r = await get(path);
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body) && r.body.length === 5, path);
    for (const row of r.body as unknown as Record<string, unknown>[]) assert.deepEqual(keysOf(row), [...FIELDS].sort(), path);
  }
  const feed = await get("/proposals");
  assert.equal(feed.status, 200);
  assert.ok(feed.body.rows.length > 0);
  for (const row of feed.body.rows as Record<string, unknown>[]) assert.deepEqual(keysOf(row), [...FIELDS, "pos"].sort());
});

// The rows' locktimes as the SDK fold receives them, read in a process whose csd-light is wrapped to record its inputs.
const FOLD_SPY = `
  import { mock } from "node:test";
  const real = await import("@inversealtruism/csd-light");
  const seen = [];
  mock.module("@inversealtruism/csd-light", { exports: { ...real, applyKeyRecords: (s, entries, rules, cb) => {
    const list = [...entries];
    seen.push(list.map((e) => e.tx.locktime));
    return real.applyKeyRecords(s, list, rules, cb);
  } } });
  const { foldKeys } = await import("./src/keys.ts");
  const row = (i, height, locktime) => ({ txid: "0x" + (i + 1).toString(16).padStart(64, "0"), address: "0x" + "a1".repeat(20),
    domain: "csd.key", payload_hash: "0x" + (100 + i).toString(16).padStart(64, "0"), uri: "slh-dsa-sha2-128s", expires_epoch: 9,
    height, pos: 1, locktime });
  foldKeys([row(0, 1, null), row(1, 3, 3), row(2, 4, 7), row(3, 5, 4294967295)], { keyRecordsFrom: 3, pqHeight: 6 });
  console.log(JSON.stringify(seen));
`;
test("the SDK fold is handed each row's stored locktime, and 0 for an unknown one below K", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", "--import", "tsx",
    "--input-type=module", "-e", FOLD_SPY], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 60_000 });
  // The start's check of K and H folds no entry; every other call is the key map's.
  const calls = (JSON.parse(stdout.trim().split("\n").pop()!) as number[][]).filter((c) => c.length > 0);
  assert.deepEqual(calls.at(-1), [0, 3, 7, 0xffff_ffff], "the address's fold");
  assert.deepEqual(calls.slice(0, -1), [[0], [3], [7], [0xffff_ffff]], "each row's own check");
});
