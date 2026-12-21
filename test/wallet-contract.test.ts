// What the released wallet takes from this server, over HTTP on the app production mounts: the network's list of key
// records (/proposals of the key topic, walked as the wallet walks it), one address's key (/key/:a) and whether an
// address was ever used (/address/:a). An installed wallet reads these fields by name and type and has no other way to
// the list, so a red here means a wallet release comes first, not that the test is out of date. Fields the wallet does
// not read are left out of the comparisons: adding one is free.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { KEY_RECORD_DOMAIN } from "@inversealtruism/csd-codec";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";
import { useKeyRules } from "./_key-rules.js";

let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("wallet-contract");
process.env.CSD_INDEX_PG_SCHEMA = "t_wallet_contract";
process.env.CSD_INDEX_FROM = "0";
const K = 3, H = 6;
await useKeyRules(K, H);

const { syncOnce, unwindAbove } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();
const srv = await listenLocal(buildApp());
test.after(async () => { srv.close(); node.close(); await closeDb(); });

type Body = Record<string, any>;
const get = async (path: string): Promise<{ status: number; body: Body }> => {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`);
  return { status: r.status, body: await r.json() as Body };
};
const ok = async (path: string): Promise<Body> => {
  const r = await get(path);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  return r.body;
};
/** `o` with only the fields `keys`; one that is missing is undefined, which equals no expected value. */
const pick = (o: Body, ...keys: string[]): Body => Object.fromEntries(keys.map((k) => [k, o[k]]));

// ── the wallet's requests ──
// The snapshot is the tip a first read of one row names; the walk then starts past every place of the block below
// `from`. The wallet asks 1,000 rows a page; `page` is smaller here where a walk is to have more pages.
const LIST = `/proposals?domain=${encodeURIComponent(KEY_RECORD_DOMAIN)}`;
const PAST_EVERY_PLACE = 2 ** 31 - 1;
const atOf = (b: Body): string => `${b.at.height}:${b.at.hash}`;
const pageAt = (at: string, after: string, page: number): string => `${LIST}&limit=${page}&at=${at}&after=${after}`;
const startAt = (from: number): string => `${from - 1}:${PAST_EVERY_PLACE}`;
/** The walk under the snapshot `at` from the cursor `after`: its rows, or null once a page answers 409. */
async function walk(at: string, after: string, page: number): Promise<Body[] | null> {
  const rows: Body[] = [];
  for (let next: string | null = after; next !== null;) {
    const r = await get(pageAt(at, next, page));
    if (r.status === 409) return null;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    rows.push(...r.body.rows);
    next = r.body.next;
  }
  return rows;
}

// ── the chain ──
const addr = (n: string): string => "0x" + n.repeat(20);
const A = addr("a1"), B = addr("b2"), LOOSE = addr("c3"), UNREAD = addr("d4"), PAID = addr("e5"), NOBODY = addr("f6");
const cb = (tag: string): Tx => ({ txid: id(`wc-cb-${tag}`), inputs: [], outputs: [{ script_pubkey: addr("07"), value: 50 }] });
const GENESIS: Tx = { txid: id("wc-genesis"), inputs: [], outputs: [A, A, A, A, B, LOOSE, UNREAD, A, PAID].map((a) => ({ script_pubkey: a, value: 100_000_000 })) };
/** A proposal spending genesis output `vout` back to its owner for `fee`; a key record of K unless told otherwise. */
const record = (vout: number, key: string, fee: number, over: { locktime?: number; domain?: string } = {}): Tx => ({
  txid: id(`wc-rec-${vout}`), locktime: over.locktime ?? K, inputs: [{ prev_txid: GENESIS.txid, vout }],
  outputs: [{ script_pubkey: GENESIS.outputs[vout]!.script_pubkey, value: 100_000_000 - fee }],
  app: { type: "Propose", domain: over.domain ?? KEY_RECORD_DOMAIN, payload_hash: id(key), uri: "slh-dsa-sha2-128s", expires_epoch: 4_000_000_000 },
});
const EARLY = record(0, "key-a0", 100_000), FIRST = record(1, "key-a1", 100_001), SECOND = record(2, "key-a2", 100_002), LATEST = record(3, "key-a3", 100_003);
const OF_B = record(4, "key-b", 100_004), NO_K = record(5, "key-c", 100_005, { locktime: 0 }), NO_LOCKTIME = record(6, "key-d", 100_006, { locktime: -1 });
const OTHER_TOPIC = record(7, "key-other", 100_007, { domain: "cairnx:v1" });
/** Blocks after genesis, each a coinbase and the given transactions. `work` above 1000 makes a branch replace another. */
function chainOf(tag: string, blocks: Tx[][], onto: Blk[] = [block(null, "wc0", [GENESIS])], work = 1000): Blk[] {
  const out = [...onto];
  for (const txs of blocks) out.push(block(out[out.length - 1]!, `wc-${tag}-${out.length}`, [cb(`${tag}-${out.length}`), ...txs], work));
  return out;
}
// Heights 1 to 7. The two records of block 3 stand in the reverse of their txids' order.
const PAIR = [FIRST, OF_B].sort((x, y) => (x.txid < y.txid ? 1 : -1));
const MAIN = chainOf("m", [[EARLY], [], PAIR, [OTHER_TOPIC, SECOND], [NO_K, NO_LOCKTIME], [LATEST], []]);
const TIP = MAIN[7]!;
const row = (t: Tx, proposer: string, height: number, pos: number): Body => ({
  domain: KEY_RECORD_DOMAIN, proposer, payload_hash: (t.app as Body).payload_hash, txid: t.txid, height, pos,
  fee: 100_000_000 - t.outputs[0]!.value,
});
const LISTED = [
  ...PAIR.map((t, i) => row(t, t === OF_B ? B : A, 3, i + 1)),
  row(SECOND, A, 4, 2), row(NO_K, LOOSE, 5, 1), row(NO_LOCKTIME, UNREAD, 5, 2), row(LATEST, A, 6, 1),
];
const listed = (rows: Body[]): Body[] => rows.map((r) => pick(r, "domain", "proposer", "payload_hash", "txid", "height", "pos", "fee"));
const start = async (chain: Blk[]): Promise<void> => { await resetStoreForTests(); CHAIN = chain; await syncOnce(); };

// A status of 500 and up is a server that is not working, asked again later; a 200 with no rows would be a network in
// which nobody has upgraded.
test("before the first block the list and the key answer 503, never an empty list or an unbound key", async () => {
  await resetStoreForTests();
  assert.equal((await get(`${LIST}&limit=1`)).status, 503);
  assert.equal((await get(`/key/${A}`)).status, 503);
});

test("the list without a record: its snapshot, no rows and a null cursor", async () => {
  await start(chainOf("empty", [[], [OTHER_TOPIC]]));
  const at = { height: 2, hash: CHAIN[2]!.hash };
  const head = await ok(`${LIST}&limit=1`);
  assert.deepEqual(pick(head, "at", "rows", "next"), { at, rows: [], next: null });
  assert.deepEqual(pick(await ok(pageAt(atOf(head), startAt(K), 1000)), "at", "rows", "next"), { at, rows: [], next: null });
});

test("the list of key records: every field, in chain order, from K on, of this topic alone", async () => {
  await start(MAIN);
  const at = { height: 7, hash: TIP.hash };
  const head = await ok(`${LIST}&limit=1`);
  assert.deepEqual(head.at, at, "the first read names the tip");
  const page = await ok(pageAt(atOf(head), startAt(K), 1000));
  assert.deepEqual(page.at, at);
  assert.deepEqual(listed(page.rows), LISTED);
  assert.equal(page.next, null);
  // a proposal of the topic that is no key record is listed too: the wallet takes the list for hints and asks /key
  assert.ok(page.rows.some((r: Body) => r.txid === NO_K.txid));
  // asked from above the snapshot (the other server is further on), a server has nothing more, which is no error
  assert.deepEqual(pick(await ok(pageAt(atOf(head), startAt(50), 1000)), "rows", "next"), { rows: [], next: null });
});

test("the cursor: `<height>:<pos>` of a full page's last row; a full last page is followed by an empty one", async () => {
  await start(MAIN);
  const at = `7:${TIP.hash}`;
  const first = await ok(pageAt(at, startAt(K), 3));
  assert.deepEqual(listed(first.rows), LISTED.slice(0, 3));
  assert.equal(first.next, "4:2");
  const second = await ok(pageAt(at, first.next, 3));
  assert.deepEqual(listed(second.rows), LISTED.slice(3));
  assert.equal(second.next, "6:1");
  assert.deepEqual(pick(await ok(pageAt(at, second.next, 3)), "rows", "next"), { rows: [], next: null });
});

// Another block takes up the transactions of a replaced one: a record already read can come back above the
// cursor, and one not read yet can fall below it. So for every height the chain is replaced from, and from every page
// of the walk, the next page is refused, also while the index has only taken the old blocks back; a replacement above
// the snapshot changes nothing the walk reads.
test("a block replaced during the walk: at or below the snapshot the next page is 409; above it no record is lost or doubled", async () => {
  const at = `7:${TIP.hash}`, want = LISTED.map((r) => r.txid);
  const txids = (rows: Body[]): string[] => rows.map((r) => r.txid);
  for (let from = 2; from <= 9; from++) {
    await start(from <= 7 ? MAIN : chainOf("above", [[], []], MAIN));
    // the walk stopped after 0, 1, 2 ... pages of one row: what it read and the cursor it goes on with
    const stops: { read: string[]; after: string }[] = [{ read: [], after: startAt(K) }];
    for (const _ of want) {
      const { read, after } = stops[stops.length - 1]!, p = await ok(pageAt(at, after, 1));
      stops.push({ read: [...read, ...txids(p.rows)], after: p.next });
    }
    if (from > 7) {
      CHAIN = chainOf(`r${from}`, [[record(8, "key-new", 100_008)], []], CHAIN.slice(0, from), 9000);
      assert.equal((await syncOnce()).reorgs, 1);
      for (const s of stops) assert.deepEqual([...s.read, ...txids((await walk(at, s.after, 1))!)], want, `replaced from ${from}, ${s.read.length} read`);
      continue;
    }
    const refused = async (what: string): Promise<void> => {
      for (const s of stops) assert.equal(await walk(at, s.after, 1), null, `replaced from ${from}, ${s.read.length} read, ${what}`);
    };
    await unwindAbove(from - 1);
    await refused("nothing written yet");
    CHAIN = chainOf(`r${from}`, [[], ...MAIN.slice(from).map((b) => b.txs.slice(1))], MAIN.slice(0, from), 9000);
    await syncOnce();
    await refused("the new blocks written");
    const again = txids((await walk(atOf(await ok(`${LIST}&limit=1`)), startAt(K), 1))!);
    assert.deepEqual(again, want, `replaced from ${from}: a new walk reads each once, in the new chain's order`);
  }
});

const KEY_FIELDS = ["ok", "address", "tip_height", "key_records_from", "pq_height", "key", "records_cut", "records_unreadable"];
const keyOf = async (a: string): Promise<Body> => {
  const b = await ok(`/key/${a}`);
  return { ...pick(b, ...KEY_FIELDS), records: b.records.map((r: Body) => pick(r, "commitment", "txid", "height", "binds", "locktime")) };
};
const own = (t: Tx, height: number, binds: boolean): Body => ({ commitment: (t.app as Body).payload_hash, txid: t.txid, height, binds, locktime: K });
const RULES = { key_records_from: K, pq_height: H };

test("an address's key: the binding, K, H and the tip, and its records in chain order with the one that binds marked", async () => {
  await start(MAIN);
  assert.deepEqual(await keyOf(A), {
    ok: true, address: A, tip_height: 7, ...RULES,
    key: { commitment: id("key-a3"), txid: LATEST.txid, height: 6 },
    records: [own(EARLY, 1, false), own(FIRST, 3, true), own(SECOND, 4, false), own(LATEST, 6, true)],
    records_cut: false, records_unreadable: 0,
  });
});

test("an unknown address, and one whose proposal is no key record: 200 with an explicit null key", async () => {
  await start(MAIN);
  for (const a of [NOBODY, LOOSE]) {
    assert.deepEqual(await keyOf(a), { ok: true, address: a, tip_height: 7, ...RULES, key: null, records: [], records_cut: false, records_unreadable: 0 });
  }
});

test("a record the index cannot read is counted in `records_unreadable`: the null key beside it is no \"unbound\"", async () => {
  await start(MAIN);
  assert.deepEqual(await keyOf(UNREAD), { ok: true, address: UNREAD, tip_height: 7, ...RULES, key: null, records: [], records_cut: false, records_unreadable: 1 });
});

test("past the listed records `records_cut` is true and the key is still the last record's", async () => {
  const n = 1001, W = addr("c7");
  const g: Tx = { txid: id("wc-cut-genesis"), inputs: [], outputs: Array.from({ length: n }, () => ({ script_pubkey: W, value: 10 })) };
  const recs = Array.from({ length: n }, (_, i): Tx => ({
    ...record(0, `key-cut-${i}`, 1), txid: id(`wc-cut-${i}`), inputs: [{ prev_txid: g.txid, vout: i }], outputs: [{ script_pubkey: W, value: 9 }],
  }));
  await start(chainOf("cut", [[], [], [], [], [], recs], [block(null, "wc-cut0", [g])]));
  const w = await keyOf(W);
  assert.equal(w.records_cut, true);
  assert.equal(w.records.length, 1000);
  assert.deepEqual(w.key, { commitment: id(`key-cut-${n - 1}`), txid: recs[n - 1]!.txid, height: 6 });
  // the same records as the wallet's own page size walks them: two pages, each record once
  const head = await ok(`${LIST}&limit=1`);
  assert.deepEqual((await walk(atOf(head), startAt(K), 1000))!.map((r) => r.txid), recs.map((r) => r.txid));
});

test("whether an address was ever used: `chain_stats.tx_count`, 0 for an unknown one, above 0 once paid", async () => {
  await start(MAIN);
  const used = async (a: string): Promise<Body> => { const b = await ok(`/address/${a}`); return { address: b.address, tx_count: b.chain_stats.tx_count }; };
  assert.deepEqual(await used(NOBODY), { address: NOBODY, tx_count: 0 });
  assert.deepEqual(await used(PAID), { address: PAID, tx_count: 1 }, "paid once, never spent");
  assert.deepEqual(await used(A), { address: A, tx_count: 6 }, "the payment and the five proposals it spent it on");
});
