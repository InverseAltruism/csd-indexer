// Miner / holder / supply analytics; read-only aggregates over the relational store.
// Frontier item #2 (cairn docs/ecosystem/06-frontier.md): miners are the chain's only
// existing audience and nobody serves them charts. Everything here is canonical-row math
// (reorged rows are deleted by the indexer, so no orphan filtering is needed on txs/outputs).
//
// Integer columns arrive from the store as number-when-exact / bigint-past-2^53 (db.ts):
// big() normalizes to BigInt for math, amt() serializes (a stray BigInt would crash
// JSON.stringify; total emission crosses 2^53 in a few years and must never 500 these endpoints).
import { store, snapshot, joinSum } from "./db.js";
import { addressStats, amt, tipRow as tipRowCanonical } from "./queries.js";
import { COIN, workForBits } from "@inversealtruism/csd-codec";

// nominal blocks per window at the 120s target (heights, not wall-time; deterministic)
const WINDOWS: Readonly<Record<string, number>> & { readonly "1d": number } = { "1d": 720, "7d": 5040, "30d": 21600 };
// One nominal day of blocks: the step of the all-time series' buckets (seriesImpl).
const DAY_BLOCKS = WINDOWS["1d"];

// Public args are canonicalized before they reach the memo key (below), so varying ?window, ?limit or ?points
// cannot add a scan per tip: an unknown window collapses to "all", the rich list is read once per tip at
// RICHLIST_MAX and every ?limit is a slice of it. A tip's cache then holds 4 miners entries, one rich list, and at
// most 3 x 200 + 1 series entries: a 1d, 7d or 30d entry reads at most 201 block rows by primary key, the one "all"
// entry (?points does not apply there and is not keyed) about n/720 + 1 rows for an n-block chain
// (test/analytics-memo.test.ts, test/analytics-series.test.ts). No canonical
// form bounds the addresses /analytics/payouts is asked about, so its memo holds a fixed number of entries instead
// (PAYERS_MEMO_MAX, below).
const normWindow = (w: string): string => (Object.hasOwn(WINDOWS, w) ? w : "all");
/** A window's rows at a tip are those with from < height <= tip; an unknown window is all-time, from 0. */
function windowFrom(window: string, tipHeight: number): { window: string; from: number } {
  const span = WINDOWS[window] ?? 0;
  return span ? { window, from: Math.max(0, tipHeight - span) } : { window: "all", from: 0 };
}
const RICHLIST_MAX = 500;
const normLimit = (limit: number): number => Math.max(1, Math.min(RICHLIST_MAX, Math.floor(Number(limit)) || 100));
// /analytics/series bucket count of the 1d, 7d and 30d windows: same canonicalize-before-memo rule, [1,200], default 56.
const SERIES_POINTS_DEFAULT = 56;
const SERIES_POINTS_MAX = 200;
const normPoints = (points: number): number =>
  Math.max(1, Math.min(SERIES_POINTS_MAX, Math.floor(Number(points)) || SERIES_POINTS_DEFAULT));

// Emission schedule: SINGLE-SOURCED from csd-codec since 0.1.15 (Plan 57 B8c; the local
// hand-encoded table this file carried is retired). blockReward/maxSupply keep their exported
// bigint signatures via the codec's exact-bigint helpers; test/analytics-lockstep.test.ts pins
// the ADOPTED values at known heights so a bad codec bump still fails loud in THIS repo.
import { blockRewardBase, maxSupplyBase, HALVING_INTERVAL } from "@inversealtruism/csd-codec";
export const blockReward = blockRewardBase;
export const maxSupply = maxSupplyBase;

// store values are number|bigint|null; normalize for BigInt math. amt() (serialization) is the
// ONE copy in queries.ts since B8c (was defined verbatim-adjacent in both files).
function big(v: number | bigint | null | undefined): bigint { return v == null ? 0n : BigInt(v); }

// Canonical tip-row reader lives in queries.ts since B8c (was one of three near-identical
// SELECT-the-tip queries in this repo); this module derives its two shapes from it.
async function tipRow(): Promise<{ height: number; time: number; chainwork: string } | null> {
  return await tipRowCanonical();
}

// ── per-tip memoization ──────────────────────────────────────────────────────
// supply / richlist / miners are O(table) full scans (SUM/GROUP BY over outputs+txs) that are
// reachable unauthenticated via the cairn proxy and run on the SAME single event loop that writes
// blocks; so a request flood would otherwise stall ingestion at scale. Their result changes ONLY
// when the canonical tip changes (a new block or a reorg), so cache keyed on the tip identity
// (height + hash → a same-height reorg also busts it). Args are canonicalized by the exported
// wrappers (normWindow/normPoints) BEFORE keying, so the dedup holds even under garbage-varied params
// and the cache stays bounded to the small fixed arg set. The promise is cached before it settles, so
// concurrent reads at a new tip share one computation; a rejected one is dropped, so the next read
// computes again. Returns the cached object by reference
// (callers only serialize it, never mutate). No tip yet (empty chain) → never caches; cache holds only
// current-tip entries (cleared on tip change). The tipKey()-then-impl-tipRow() gap is a benign TOCTOU:
// a result computed at T+1 could be stored under key T, but it is evicted on the next call (which sees
// T+1 and clears) and only ever served on an exact reorg back to (T,hash); these are non-consensus,
// self-healing display analytics, so it is left unguarded rather than paying a second tip query.
async function tipKey(): Promise<string | null> {
  const r = await tipRowCanonical();
  return r ? `${r.height}:${r.hash}` : null;
}
/** memoByTip's cache for a caller that already holds the tip's key: the key first, then fn's args. With `max` it
 *  keeps the `max` most recently read entries of the tip, for args that no small fixed set bounds. */
function memoAtTip<A extends unknown[], R>(fn: (...args: A) => Promise<R>, max = Infinity): (tip: string, ...args: A) => Promise<R> {
  let curKey: string | null = null;
  const cache = new Map<string, Promise<R>>();   // in order of last read when max is named
  return (tip: string, ...args: A): Promise<R> => {
    if (tip !== curKey) { cache.clear(); curKey = tip; }  // tip moved → drop stale-tip entries
    const mk = JSON.stringify(args);
    const hit = cache.get(mk);
    if (hit) {
      if (max !== Infinity) { cache.delete(mk); cache.set(mk, hit); }
      return hit;
    }
    const p = fn(...args);
    if (cache.size >= max) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(mk, p);
    p.catch(() => { if (cache.get(mk) === p) cache.delete(mk); });
    return p;
  };
}
// Exported so server.ts can give /health's counts() the same once-per-block treatment: /health is
// the failover-LB poll target, so its four COUNT(*) full scans were the most-hit unmemoized cost.
export function memoByTip<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  const atTip = memoAtTip(fn);
  return async (...args: A): Promise<R> => {
    const key = await tipKey();
    return key === null ? fn(...args) : atTip(key, ...args);   // no tip indexed → compute, don't cache
  };
}

// An analytics answer reads several statements; they run in one snapshot (db.ts snapshot), so a block committed
// between two of them cannot mix two tips in one figure, such as emitted supply from one tip's coinbase sum and the
// next tip's fees.
function oneView<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => snapshot(() => fn(...args));
}

type WorkPoint = { time: number | bigint; chainwork: string };

/** Hashrate between two blocks from their cumulative chainwork. null when the span has no positive time or work. */
function rateBetween(a: WorkPoint | undefined, b: WorkPoint | undefined): { hashrate: number; seconds: number } | null {
  if (!a?.chainwork || !b?.chainwork) return null;
  const dw = BigInt(b.chainwork) - BigInt(a.chainwork);
  const dt = Number(b.time) - Number(a.time);
  if (dt <= 0 || dw <= 0n) return null;
  return { hashrate: Number(dw) / dt, seconds: dt };
}

/** Network hashrate over [from..to] derived from cumulative chainwork: exact, no bits math. */
async function windowHashrate(fromHeight: number, toHeight: number): Promise<{ hashrate: number; seconds: number } | null> {
  const a = await store().get<WorkPoint>("SELECT time, chainwork FROM blocks WHERE height=?", fromHeight);
  const b = await store().get<WorkPoint>("SELECT time, chainwork FROM blocks WHERE height=?", toHeight);
  return rateBetween(a ?? undefined, b ?? undefined);
}

async function minersImpl(window: string): Promise<unknown> {
  const tip = await tipRow();
  if (!tip) return { ok: false, error: "no blocks indexed" };
  const { window: named, from } = windowFrom(window, Number(tip.height));

  const rows = await store().all<{ addr: string; blocks: number | bigint; last_height: number | bigint; last_time: number | bigint }>(`
    SELECT miner AS addr, COUNT(*) AS blocks, MAX(height) AS last_height, MAX(time) AS last_time
    FROM txs WHERE coinbase=1 AND height > ? AND height <= ?
    GROUP BY miner ORDER BY blocks DESC, addr ASC
  `, from, tip.height);

  const total = rows.reduce((s, r) => s + Number(r.blocks), 0);
  const minH = from === 0
    ? Number((await store().get<{ h: number }>("SELECT MIN(height) h FROM blocks"))?.h ?? 0)
    : from;
  const hr = await windowHashrate(minH, Number(tip.height));

  const minersOut = rows.map((r) => {
    const blocks = Number(r.blocks);
    const share = total ? blocks / total : 0;
    return {
      addr: r.addr, blocks, share,
      last_height: Number(r.last_height), last_time: Number(r.last_time),
      est_hashrate: hr ? share * hr.hashrate : null,
      est_rel_err: blocks > 0 ? 1 / Math.sqrt(blocks) : null, // Poisson ±1σ
    };
  });

  const top1 = minersOut[0]?.share ?? 0;
  const top3 = minersOut.slice(0, 3).reduce((s, m) => s + m.share, 0);
  const hhi = minersOut.reduce((s, m) => s + m.share * m.share, 0);

  const agg = await store().get<{ blocks: number | bigint; txs: number | bigint | null; t0: number | bigint | null; t1: number | bigint | null }>(`
    SELECT COUNT(*) AS blocks, SUM(tx_count) AS txs, MIN(time) AS t0, MAX(time) AS t1
    FROM blocks WHERE height > ? AND height <= ?
  `, from, tip.height);
  const fees = await store().get<{ f: number | bigint | null }>("SELECT SUM(fee) AS f FROM txs WHERE coinbase=0 AND height > ? AND height <= ?", from, tip.height);
  const nBlocks = Number(agg?.blocks ?? 0);

  return {
    ok: true, window: named, from_height: from, to_height: Number(tip.height),
    blocks: nBlocks, total_txs: amt(agg?.txs), total_fees: amt(fees?.f),
    avg_interval_secs: nBlocks > 1 ? (Number(agg?.t1) - Number(agg?.t0)) / (nBlocks - 1) : null,
    network_hashrate: hr?.hashrate ?? null,
    miner_count: minersOut.length,
    concentration: { top1, top3, hhi },
    miners: minersOut,
  };
}

// ── /analytics/payouts ───────────────────────────────────────────────────────
// What an address paid on to other addresses in a window. A pool shows on the chain as one coinbase address that
// spends its rewards to many addresses; a solo miner spends to itself or to one address. A payout is a non-coinbase
// transaction the address authored (txs.signer, the owner of the coin input 0 spends) with at least one output to
// another address. An output back to the author (change) and an output with no address are no payment, and inputs
// past the first are not read: a transaction counts for the author of input 0 only.
//
// On SQLite both statements seek idx_txs_signer for the address, read its txs rows of every height (the index holds
// no height, so the window and the coinbase flag are checked on the row) and reach the outputs of the rows left
// through the outputs primary key (test/analytics-payouts.test.ts pins that plan); Postgres picks by its statistics.
// The cost grows with the address's own transactions and with its payouts' outputs in the window, which the grouping
// by payee sorts, not with the chain (docs/specs/indexer.md section 4 has the measured figures).
//
// A sum is two sums, of value >> 32 and of value & 0xFFFFFFFF, joined by db.ts joinSum, as address_totals holds its
// sums: payments add up without a bound over a window, and where one SUM(value) passes 2^63 SQLite throws while
// Postgres answers. The casts are for Postgres, whose SUM of a BIGINT is a NUMERIC, which has no shift. The payees
// are ordered by the joined sum: the low sum's carry moves into the high one first, so the two compare as the value.
export const PAYOUT_ADDRS_MAX = 16;
const PAYOUT_TOP = 10;
const PAYOUT_ROWS = "FROM txs t JOIN outputs o ON o.txid = t.txid " +
  "WHERE t.signer = ? AND t.coinbase = 0 AND t.height > ? AND t.height <= ? AND o.addr <> t.signer";
const VALUE_HI = "COALESCE(o.value, 0) >> 32", VALUE_LO = "COALESCE(o.value, 0) & 4294967295";
const PAYOUT_TOTALS_SQL = "SELECT COUNT(DISTINCT t.txid) AS payout_txs, COUNT(DISTINCT o.addr) AS payees, " +
  `SUM(${VALUE_HI}) AS hi, SUM(${VALUE_LO}) AS lo, MIN(t.height) AS first_height, MAX(t.height) AS last_height ${PAYOUT_ROWS}`;
const PAYOUT_TOP_SQL = "SELECT payee, hi, lo, txs FROM (" +
  `SELECT o.addr AS payee, CAST(SUM(${VALUE_HI}) AS BIGINT) AS hi, CAST(SUM(${VALUE_LO}) AS BIGINT) AS lo, COUNT(DISTINCT t.txid) AS txs ` +
  `${PAYOUT_ROWS} GROUP BY o.addr) g ORDER BY hi + (lo >> 32) DESC, lo & 4294967295 DESC, payee ASC LIMIT ${PAYOUT_TOP}`;

type Int = number | bigint;
interface Payer {
  addr: string; payout_txs: number; payees: number; paid: string;
  top: { addr: string; value: string; txs: number }[];
  first_height: number | null; last_height: number | null;
}

/** What `addr` paid to other addresses at heights above `from` up to `to`. */
async function payerImpl(addr: string, from: number, to: number): Promise<Payer> {
  const t = await store().get<{ payout_txs: Int; payees: Int; hi: Int | null; lo: Int | null; first_height: Int | null; last_height: Int | null }>(
    PAYOUT_TOTALS_SQL, addr, from, to);
  const top = await store().all<{ payee: string; hi: Int; lo: Int; txs: Int }>(PAYOUT_TOP_SQL, addr, from, to);
  return {
    addr, payout_txs: Number(t?.payout_txs ?? 0), payees: Number(t?.payees ?? 0), paid: joinSum(t?.hi, t?.lo).toString(),
    top: top.map((r) => ({ addr: r.payee, value: joinSum(r.hi, r.lo).toString(), txs: Number(r.txs) })),
    first_height: t?.first_height == null ? null : Number(t.first_height),
    last_height: t?.last_height == null ? null : Number(t.last_height),
  };
}
// No canonical form bounds the addresses a caller can ask about, so the memo keeps this many payers of the tip, the
// most recently read, each under its address and height range: two windows that cover the same heights share an
// entry, and so do two address lists that share an address. A caller that repeats its request (the site asks about
// a tip's miners) costs each address one read per tip and range. A caller that varies its addresses costs what no
// memo would and holds no more memory than this; to have one kept address read again it must first ask about this
// many others.
export const PAYERS_MEMO_MAX = 256;
const payerAtTip = memoAtTip(payerImpl, PAYERS_MEMO_MAX);

/** `addrs` is the canonical list (lowercase, distinct, sorted); `payers` answers each in that order. */
async function payoutsImpl(addrs: string[], window: string): Promise<unknown> {
  const tip = await tipRowCanonical();
  if (!tip) return { ok: false, error: "no blocks indexed" };
  const to = Number(tip.height);
  const { window: named, from } = windowFrom(window, to);
  const payers: Payer[] = [];
  // one at a time: the answer's reads stay on the snapshot's one connection
  for (const addr of addrs) payers.push(await payerAtTip(`${tip.height}:${tip.hash}`, addr, from, to));
  return { ok: true, window: named, from_height: from, to_height: to, payers };
}

interface Holder { rank: number; addr: string; balance: number | string; utxos: number; pct_of_emitted: number }
type Richlist = { ok: false; error: string } | { ok: true; height: number; count: number; emitted_supply: string; holders: Holder[] };

async function richlistImpl(): Promise<Richlist> {
  const tip = await tipRow();
  if (!tip) return { ok: false, error: "no blocks indexed" };
  const rows = await store().all<{ addr: string; balance: number | bigint; utxos: number | bigint }>(`
    SELECT addr, SUM(value) AS balance, COUNT(*) AS utxos
    FROM outputs WHERE spent_txid IS NULL AND addr IS NOT NULL
    GROUP BY addr ORDER BY balance DESC, addr ASC LIMIT ?
  `, RICHLIST_MAX);
  const emitted = await emittedSupply();
  return {
    ok: true, height: Number(tip.height), count: rows.length, emitted_supply: emitted.toString(),
    holders: rows.map((r, i) => ({
      rank: i + 1, addr: r.addr, balance: amt(r.balance), utxos: Number(r.utxos),
      pct_of_emitted: emitted > 0n ? Number((big(r.balance) * 1_000_000n) / emitted) / 10_000 : 0,
    })),
  };
}

async function sumBig(sql: string): Promise<bigint> {
  return big((await store().get<{ v: number | bigint | null }>(sql))?.v);
}

/** True emission = Σ coinbase outputs − Σ tx fees (coinbase value = subsidy + fees). */
async function emittedSupply(): Promise<bigint> {
  const cb = await sumBig("SELECT SUM(o.value) AS v FROM outputs o JOIN txs t ON o.txid=t.txid WHERE t.coinbase=1");
  const fees = await sumBig("SELECT SUM(fee) AS v FROM txs WHERE coinbase=0");
  return cb - fees;
}

// Nobody holds a key for the zero address (the genesis coinbase pays it), so its unspent balance is burned.
const BURN_ADDR = "0x" + "00".repeat(20);

async function burnedSupply(): Promise<bigint> {
  return BigInt((await addressStats(BURN_ADDR)).balance);
}

/** Supply figures in base units at the indexed tip; null on an empty index. */
export interface SupplyFigures { height: number; emitted: bigint; burned: bigint; total: bigint; circulating: bigint }

async function supplyFiguresImpl(): Promise<SupplyFigures | null> {
  const tip = await tipRow();
  if (!tip) return null;
  const emitted = await emittedSupply();
  const burned = await burnedSupply();
  const total = emitted - burned;
  // Fair-launch PoW chain: no premine and no team, locked or reserve wallets, so every unburned coin circulates.
  return { height: Number(tip.height), emitted, burned, total, circulating: total };
}
export const supplyFigures = memoByTip(oneView(supplyFiguresImpl));

const COIN_BASE = BigInt(COIN);
const COIN_DECIMALS = String(COIN_BASE).length - 1;

/** Base units as an exact whole-CSD decimal ("6553149.49800771", "6553150"); a negative amount throws. */
export function csdDecimal(base: bigint): string {
  if (base < 0n) throw new RangeError("negative supply");
  const whole = (base / COIN_BASE).toString();
  const frac = (base % COIN_BASE).toString().padStart(COIN_DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

async function supplyImpl(): Promise<unknown> {
  const f = await supplyFigures();
  if (!f) return { ok: false, error: "no blocks indexed" };
  const emitted = f.emitted;
  const max = maxSupply();
  const h = f.height;
  const era = Math.floor(h / HALVING_INTERVAL);
  const nextHalving = (era + 1) * HALVING_INTERVAL;
  const remaining = nextHalving - h;
  return {
    ok: true, height: h,
    emitted_supply: emitted.toString(),
    burned_supply: f.burned.toString(),
    total_supply: f.total.toString(),
    circulating_supply: f.circulating.toString(),
    max_supply: max.toString(),
    pct_emitted: Number((emitted * 1_000_000n) / max) / 10_000,
    block_reward: blockReward(h).toString(),
    halving: {
      era, interval: HALVING_INTERVAL, next_height: nextHalving, blocks_remaining: remaining,
      est_seconds_remaining: remaining * 120,
      next_reward: blockReward(nextHalving).toString(),
    },
  };
}

interface SeriesPoint { t: number; height: number; ghs: number | null; difficulty: number | null; intervalSecs: number | null }
type SeriesRow = WorkPoint & { height: number | bigint; bits: number | bigint | null };

// A point's ghs is the chainwork delta over the time delta from the previous bucket end (the first
// bucket starts at the window's first block). 1d, 7d and 30d split the window's n blocks into B equal
// buckets whose end indexes are round(k*(n-1)/B), B capped at n-1 so a short window yields no
// zero-width bucket. "all" ends its buckets at to, to-720, to-1440, ... while above from, so the oldest
// bucket may be shorter and the last point is the rate over the last 720 blocks, the figure
// /analytics/miners?window=1d gives as network_hashrate. The window is a contiguous height range (the
// indexer writes heights in order), so bucket ends are addressed by height and only the ends and the
// start are read. On "all" that IN list grows by about 365 parameters a chain year, far under either
// engine's bind limit.
// difficulty = expected hashes for the bucket-end block, workForBits(bits) from csd-codec.
async function seriesImpl(window: string, points: number): Promise<unknown> {
  const tip = await tipRow();
  if (!tip) return { window, from: null, to: null, points: [] as SeriesPoint[] };
  const to = Number(tip.height);
  const minH = Number((await store().get<{ h: number | bigint | null }>("SELECT MIN(height) AS h FROM blocks"))?.h ?? to);
  const span = WINDOWS[window];
  const from = span ? Math.max(minH, to - span) : minH;
  const n = to - from + 1;
  const endHeights: number[] = [];
  if (span) {
    const buckets = n >= 2 ? Math.min(points, n - 1) : 0;
    for (let k = 1; k <= buckets; k++) endHeights.push(from + Math.min(n - 1, Math.round((k * (n - 1)) / buckets)));
  } else {
    for (let h = to; h > from; h -= DAY_BLOCKS) endHeights.unshift(h);
  }
  if (!endHeights.length) endHeights.push(to);
  const wanted = [from, ...endHeights];
  const rows = await store().all<SeriesRow>(
    `SELECT height, time, bits, chainwork FROM blocks WHERE height IN (${wanted.map(() => "?").join(",")})`,
    ...wanted,
  );
  const byHeight = new Map(rows.map((r) => [Number(r.height), r]));

  const out: SeriesPoint[] = [];
  let prev = byHeight.get(from);
  let prevHeight = from;
  for (const h of endHeights) {
    const b = byHeight.get(h);
    if (!b) continue; // a gap in the canonical rows (not produced by ordered ingest): omit the point
    const rate = h > prevHeight ? rateBetween(prev, b) : null;
    const bits = b.bits == null ? null : Number(b.bits);
    const difficulty = bits == null ? null : Number(workForBits(bits));
    out.push({
      t: Number(b.time), height: h,
      ghs: rate ? rate.hashrate / 1e9 : null,
      difficulty: difficulty != null && Number.isFinite(difficulty) && difficulty > 0 ? difficulty : null,
      intervalSecs: rate ? rate.seconds / (h - prevHeight) : null,
    });
    prev = b; prevHeight = h;
  }
  return { window, from, to, points: out };
}

// Public endpoints (server.ts); args canonicalized (normWindow/normPoints) THEN memoized per canonical
// tip, so the cache key is bounded and the dedup fires for repeated AND garbage-varied params. The
// *Impl functions above are the uncached source of truth (and what the offline analytics test exercises
// through these exports). supply() is argless; richlist() slices the one memoized list.
const minersMemo = memoByTip(oneView(minersImpl));
const richlistMemo = memoByTip(oneView(richlistImpl));
export const miners = (window: string): Promise<unknown> => minersMemo(normWindow(window));
export const richlist = async (limit = 100): Promise<unknown> => {
  const r = await richlistMemo();
  if (!r.ok) return r;
  const holders = r.holders.slice(0, normLimit(limit));
  return { ...r, count: holders.length, holders };
};
export const supply = memoByTip(supplyImpl);
const seriesMemo = memoByTip(oneView(seriesImpl));
export const series = (window: string, points = SERIES_POINTS_DEFAULT): Promise<unknown> => {
  const w = normWindow(window);
  return seriesMemo(w, w === "all" ? SERIES_POINTS_DEFAULT : normPoints(points));
};
// The answer is put together per read, in one view, from the memo's payers of that view's tip (payerAtTip).
const payoutsView = oneView(payoutsImpl);
/** What each of `addrs` paid to other addresses in `window`; the route refuses a list that is not 1 to PAYOUT_ADDRS_MAX addresses. */
export const payouts = (addrs: string[], window: string): Promise<unknown> =>
  payoutsView([...new Set(addrs.map((a) => a.toLowerCase()))].sort(), normWindow(window));
