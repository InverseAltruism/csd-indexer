// GET /analytics/payouts on rows written by hand: a pool-shaped address (payouts to many addresses, change back to
// itself, its coinbases), a solo-shaped one (every spend to one address), a miner that never spent and an address the
// index does not hold; the window's edges, the refused requests, sums past 2^53 and past 2^63, the plan and the
// bounded memo.
//
// Backend-agnostic: sqlite by default; CSD_INDEX_PG runs the identical suite on Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { listenLocal } from "./_server.js";
import { spyStore } from "./_store-spy.js";

// the store's path and schema are read when src/ is first imported, so they are set before it
process.env.CSD_INDEX_DB = tmpDb("analytics-payouts");
process.env.CSD_INDEX_PG_SCHEMA = "t_analytics_payouts";

const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { payouts, PAYOUT_ADDRS_MAX, PAYERS_MEMO_MAX } = await import("../src/analytics.js");
const { buildApp } = await import("../src/server.js");
await resetStoreForTests();
const srv = await listenLocal(buildApp());
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
interface Payer { addr: string; payout_txs: number; payees: number; paid: string; top: { addr: string; value: string; txs: number }[]; first_height: number | null; last_height: number | null }
interface Answer { ok: boolean; window: string; from_height: number; to_height: number; payers: Payer[] }
// the body as the route's 200 answer; a refusal is compared whole
const get = async (path: string) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() as Answer }; };
test.after(async () => { srv.close(); await closeDb(); });

const SQLITE = store().backend === "sqlite";
const POOL = "0x40379fb123bec901080bb94deeda2f457062b7bd";
const SOLO = "0x1a301c7bbb0b0ba7e81564271816f2003ed7e294";
const SOLO_TO = "0x01e84b5d" + "5c".repeat(16);
const IDLE = "0x" + "1d".repeat(20);     // mines, never spends
const ABSENT = "0x" + "ab".repeat(20);   // no row names it
const WHALE = "0x" + "ee".repeat(20);    // sums past 2^63
/** Pool member i: 0x0101.., 0x0202.., in address order by i. */
const m = (i: number) => "0x" + i.toString(16).padStart(2, "0").repeat(20);
const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");

// Read before any block exists.
const EMPTY = await get(`/analytics/payouts?addrs=${POOL}&window=1d`);

const SQL_BLOCK = "INSERT INTO blocks(height,hash,prev,merkle,time,bits,nonce,version,tx_count,chainwork,orphaned) VALUES (?,?,?,?,?,?,?,?,?,?,0)";
const SQL_TX = "INSERT INTO txs(txid,height,pos,app_type,signer,fee,time,n_in,n_out,coinbase,miner) VALUES (?,?,?,?,?,?,?,?,?,?,?)";
const SQL_OUT = "INSERT INTO outputs(txid,vout,addr,value,height,spent_txid,spent_height) VALUES (?,?,?,?,?,?,?)";
const TIP = 800;                 // "1d" is 720 blocks: heights 81 to 800
const REWARD = 5_000_000_000;
const BIG = 2n ** 53n + 11n;     // one payment past 2^53
const HALF = 2n ** 62n;          // two of them pass 2^63

type Out = [addr: string | null, value: number | bigint];
let txn = 0;
await store().tx(async (d) => {
  const block = (h: number) => d.run(SQL_BLOCK, h, id(100_000 + h), id(99_999 + h), id(200_000 + h), 1_700_000_000 + h * 120, 0x1e00ffff, h, 1, 1, String(h * 1000));
  const tx = async (height: number, signer: string, outs: Out[], coinbase = false) => {
    const txid = id(++txn);
    await d.run(SQL_TX, txid, height, coinbase ? 0 : txn, coinbase ? "Coinbase" : "Transfer", signer, 0, 1_700_000_000 + height * 120, 1, outs.length, coinbase ? 1 : 0, coinbase ? signer : null);
    for (const [vout, [addr, value]] of outs.entries()) await d.run(SQL_OUT, txid, vout, addr, value, height, null, null);
  };
  for (let h = 1; h <= TIP; h++) await block(h);

  // The pool: its coinbases (one with a second output to a member, which is no payout), then its spends.
  for (const h of [10, 100, 700]) await tx(h, POOL, [[POOL, REWARD]], true);
  await tx(705, POOL, [[POOL, REWARD], [m(1), 999]], true);
  await tx(50, POOL, [[m(1), 100], [m(19), 7], [POOL, 1000]]);                      // before the 1d window
  await tx(80, POOL, [[m(2), 40]]);                                                  // the window's edge: 1d starts above 80
  await tx(81, POOL, [[m(1), 500], [m(2), 300], [m(3), 300], [POOL, 10_000], [null, 77]]);   // change and an output with no address
  await tx(750, POOL, [[m(1), 200], [m(1), 50], [m(2), BIG], [m(4), 1]]);            // one payee twice in one tx
  // 12 payees in one tx, m(6) before m(5) with the same value, so the list is cut at 10 and a tie is ordered by address
  await tx(790, POOL, [[m(6), 15], [m(5), 15], ...[13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map((v, i): Out => [m(7 + i), v]), [POOL, 5]]);
  await tx(TIP, POOL, [[POOL, 123]]);                                                // a spend to itself only: no payout
  await tx(760, m(1), [[POOL, 5000], [m(1), 1]]);                                    // a member pays the pool: m(1)'s tx, not the pool's

  // The solo miner: every spend pays one address.
  for (const h of [20, 200, 400]) await tx(h, SOLO, [[SOLO, REWARD]], true);
  await tx(60, SOLO, [[SOLO_TO, 900]]);                                              // before the 1d window
  await tx(300, SOLO, [[SOLO_TO, 1000], [SOLO, 50]]);
  await tx(301, SOLO, [[SOLO_TO, 2000]]);
  await tx(500, SOLO, [[SOLO_TO, 3000]]);
  await tx(600, SOLO, [[SOLO, 10]]);

  for (const h of [30, 600]) await tx(h, IDLE, [[IDLE, REWARD]], true);

  await tx(400, WHALE, [[m(1), HALF + 5n]]);
  await tx(401, WHALE, [[m(1), HALF + 6n], [m(2), HALF]]);
  // m(4) is paid 2^32 - 1 twice and m(3) 2^32 once: m(4) got more, though its sum of value >> 32 is 0 and m(3)'s is 1
  await tx(402, WHALE, [[m(3), 2 ** 32], [m(4), 2 ** 32 - 1], [m(4), 2 ** 32 - 1]]);
});

const POOL_1D = {
  addr: POOL, payout_txs: 3, payees: 16,
  paid: String(BIG + 1100n + 251n + 115n),   // heights 81, 750 and 790, less what went back to the pool
  top: [
    { addr: m(2), value: String(BIG + 300n), txs: 2 },
    { addr: m(1), value: "750", txs: 2 },
    { addr: m(3), value: "300", txs: 1 },
    { addr: m(5), value: "15", txs: 1 },
    { addr: m(6), value: "15", txs: 1 },
    ...[13, 12, 11, 10, 9].map((v, i) => ({ addr: m(7 + i), value: String(v), txs: 1 })),
  ],
  first_height: 81, last_height: 790,
};
const SOLO_1D = { addr: SOLO, payout_txs: 3, payees: 1, paid: "6000", top: [{ addr: SOLO_TO, value: "6000", txs: 3 }], first_height: 300, last_height: 500 };
const nothing = (addr: string) => ({ addr, payout_txs: 0, payees: 0, paid: "0", top: [], first_height: null, last_height: null });

// The reads of the payout rows, counted at the store, with the statements they ran.
const ran: { sql: string; args: unknown[] }[] = [];
spyStore(store(), (method, a, real) => {
  if (method !== "run" && /^SELECT .* FROM txs t JOIN outputs o /.test(String(a[0]))) ran.push({ sql: String(a[0]), args: a.slice(1) });
  return real(...a);
});

test("HAPPY PATH, the site's call: two lowercase addresses and window=1d", async () => {
  const r = await get(`/analytics/payouts?addrs=${POOL},${SOLO}&window=1d`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, window: "1d", from_height: 80, to_height: TIP, payers: [SOLO_1D, POOL_1D] });
  assert.equal(BIG.toString(), "9007199254741003");
  assert.equal(r.body.payers[1]?.paid, "9007199254742469");
});

test("a miner that never spent and an address the index does not hold answer zeros, an empty list and null heights", async () => {
  const r = await get(`/analytics/payouts?addrs=${ABSENT},${IDLE}&window=all`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.payers, [nothing(IDLE), nothing(ABSENT)]);
  // a member that only received, and paid the pool once: its own payout, none of the pool's
  const member = (await get(`/analytics/payouts?addrs=${m(1)}&window=all`)).body.payers[0];
  assert.deepEqual(member, { addr: m(1), payout_txs: 1, payees: 1, paid: "5000", top: [{ addr: POOL, value: "5000", txs: 1 }], first_height: 760, last_height: 760 });
});

test("window: 1d leaves out the heights at and below its start; all, a window longer than the chain and an unknown one read every height", async () => {
  const all = (await get(`/analytics/payouts?addrs=${POOL},${SOLO}&window=all`)).body;
  assert.deepEqual([all.window, all.from_height, all.to_height], ["all", 0, TIP]);
  const [solo, pool] = all.payers as [Payer, Payer];
  assert.deepEqual(solo, { ...SOLO_1D, payout_txs: 4, paid: "6900", top: [{ addr: SOLO_TO, value: "6900", txs: 4 }], first_height: 60 });
  // heights 50 and 80 add two txs, m(19), and 147 to m(1), m(2) and m(19)
  assert.deepEqual([pool.payout_txs, pool.payees, pool.paid, pool.first_height, pool.last_height], [5, 17, String(BIG + 1466n + 147n), 50, 790]);
  assert.deepEqual(pool.top.slice(0, 2), [{ addr: m(2), value: String(BIG + 340n), txs: 3 }, { addr: m(1), value: "850", txs: 3 }]);
  assert.deepEqual(pool.top.slice(2), POOL_1D.top.slice(2));

  const week = (await get(`/analytics/payouts?addrs=${POOL},${SOLO}&window=7d`)).body;
  assert.deepEqual(week, { ...all, window: "7d" });
  assert.deepEqual((await get(`/analytics/payouts?addrs=${POOL},${SOLO}&window=bogus`)).body, all);
  // no window is 1d, as on /analytics/miners
  assert.deepEqual((await get(`/analytics/payouts?addrs=${POOL},${SOLO}`)).body.payers, [SOLO_1D, POOL_1D]);
});

test("addresses in any case, order and number of repeats give the answer of the sorted lowercase list", async () => {
  const canonical = (await get(`/analytics/payouts?addrs=${SOLO},${POOL}&window=1d`)).body;
  const mixed = (await get(`/analytics/payouts?addrs=${POOL.toUpperCase().replace("0X", "0x")},${SOLO},${POOL}&window=1d`)).body;
  assert.deepEqual(mixed, canonical);
  assert.deepEqual(mixed.payers.map((p) => p.addr), [SOLO, POOL]);
  // the memo holds them under their lowercase addresses: no read
  ran.length = 0;
  await payouts([POOL.toUpperCase().replace("0X", "0x"), SOLO, POOL], "1d");
  assert.equal(ran.length, 0);
});

test("values past 2^53 and sums past 2^63 leave as exact decimal strings, ordered by the sum", async () => {
  const r = await get(`/analytics/payouts?addrs=${WHALE}&window=all`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.payers, [{
    addr: WHALE, payout_txs: 3, payees: 4,
    paid: String(3n * HALF + 11n + 3n * 2n ** 32n - 2n),
    top: [
      { addr: m(1), value: "9223372036854775819", txs: 2 },   // 2^63 + 11
      { addr: m(2), value: "4611686018427387904", txs: 1 },
      { addr: m(4), value: "8589934590", txs: 1 },
      { addr: m(3), value: "4294967296", txs: 1 },
    ],
    first_height: 400, last_height: 402,
  }]);
  assert.equal(r.body.payers[0]?.paid, "13835058068167065609");
});

test("a request that does not name 1 to 16 addresses answers 400", async () => {
  const want = { ok: false, error: "want addrs=0x<40-hex>[,0x<40-hex>...], 1 to 16 addresses" };
  const many = (n: number) => Array.from({ length: n }, (_, i) => m(i + 1)).join(",");
  for (const query of [
    "", "window=1d", "addrs=", `addrs=${many(PAYOUT_ADDRS_MAX + 1)}`,
    `addrs=${POOL},`, `addrs=,${POOL}`, `addrs=${POOL},%20${SOLO}`, `addrs=${POOL};${SOLO}`,
    `addrs=${POOL.slice(2)}`, `addrs=${POOL.slice(0, -1)}`, `addrs=${POOL}0`, `addrs=${POOL.slice(0, -1)}g`,
    `addrs=${POOL},nope`, `addrs=${POOL}&addrs=${SOLO}`, `addrs[x]=${POOL}`,
  ]) {
    const r = await get(`/analytics/payouts?${query}`);
    assert.deepEqual([r.status, r.body], [400, want], query);
  }
  // HAPPY PATH: 16 addresses are answered, each in the sorted order
  const r = await get(`/analytics/payouts?addrs=${many(PAYOUT_ADDRS_MAX)}&window=1d`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.payers.map((p) => p.addr), Array.from({ length: PAYOUT_ADDRS_MAX }, (_, i) => m(i + 1)));
});

test("an empty index answers as /analytics/miners does", () => {
  assert.deepEqual([EMPTY.status, EMPTY.body], [200, { ok: false, error: "no blocks indexed" }]);
});

test("the plan: a seek on txs(signer) and on the outputs primary key, no scan of either table",
  { skip: !SQLITE && "EXPLAIN QUERY PLAN is sqlite-only; the Postgres planner scans a table this small" }, async () => {
    ran.length = 0;
    await payouts([m(17)], "all");
    const statements = [...ran];
    assert.equal(statements.length, 2, "the totals and the top payees: two statements an address");
    for (const { sql, args } of statements) {
      const plan = (await store().all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args)).map((x) => x.detail);
      assert.ok(plan.some((d) => /^SEARCH t USING INDEX idx_txs_signer \(signer=\?\)/.test(d)), plan.join(" | "));
      assert.ok(plan.some((d) => /^SEARCH o USING INDEX sqlite_autoindex_outputs_1 \(txid=\?\)/.test(d)), plan.join(" | "));
      assert.ok(!plan.some((d) => /^SCAN (t|o)\b/.test(d)), plan.join(" | "));
    }
  });

// No canonical form bounds the addresses a caller names, so the memo holds PAYERS_MEMO_MAX payers of a tip, the most
// recently read, each under its address and height range. Last in the file: it adds blocks.
test("memo: an address is read once per tip and height range; past the bound the least recently read is dropped; a new tip reads again", async () => {
  const addBlock = (h: number) => store().run(SQL_BLOCK, h, id(100_000 + h), id(99_999 + h), id(200_000 + h), 1_700_000_000 + h * 120, 0x1e00ffff, h, 1, 1, String(h * 1000));
  const read = async (addrs: string[], window: string) => { ran.length = 0; const answer = await payouts(addrs, window) as Answer; return { answer, reads: ran.length }; };
  const other = (i: number) => "0x" + (0xa000 + i).toString(16).padStart(40, "0");

  await addBlock(TIP + 1);   // a new tip: nothing the tests above read is kept
  const first = await read([POOL, SOLO], "1d");
  assert.deepEqual([first.reads, first.answer.to_height], [4, TIP + 1], "two statements an address");
  const again = await read([SOLO, POOL], "1d");
  assert.equal(again.reads, 0);
  assert.deepEqual(again.answer, first.answer);
  assert.equal((await read([POOL], "1d")).reads, 0, "another list that names a kept address");
  assert.equal((await read([POOL], "all")).reads, 2, "another height range");
  assert.equal((await read([POOL], "7d")).reads, 0, "a window that covers the same heights");

  // Kept, least recently read first: SOLO 1d, POOL 1d, POOL from 0. Others fill the memo to its bound, SOLO is read,
  // and one more address is one too many: POOL 1d goes, not SOLO, which was kept first but read last.
  for (let i = 0; i < PAYERS_MEMO_MAX - 3; i++) await payouts([other(i)], "1d");
  assert.equal((await read([SOLO, other(0)], "1d")).reads, 0, "the bound is reached and nothing is dropped yet");
  await payouts([other(PAYERS_MEMO_MAX)], "1d");
  assert.equal((await read([SOLO], "1d")).reads, 0);
  assert.equal((await read([POOL], "1d")).reads, 2, "the least recently read address is read again");

  await addBlock(TIP + 2);
  const next = await read([SOLO], "1d");
  assert.deepEqual([next.reads, next.answer.to_height], [2, TIP + 2]);
});
