// The stateful sync engine: forward-only scan with reorg-safe unwind/replay.
//
// Each block is written in a single store transaction. Inputs are resolved against
// our OWN outputs table (every prior block is already indexed, in order), so fees,
// spends, and address deltas need zero extra RPC. The last `finalDepth` blocks stay
// re-checkable; if a new block's `prev` doesn't link our stored tip, we walk back to
// the common ancestor, unwind every row above it (DELETE WHERE height > ancestor +
// un-spend orphaned spends), and replay the canonical branch; the electrs/Subsquid
// roll-back-then-replay pattern. A reorg deeper than finalDepth is followed too, down to the checkpoint floor.
import * as rpc from "./rpc.js";
import { store, getMeta, asWriter, tx as dbTx, COINBASE_OUTPUTS, TOTALS_LOCK, ADDRESS_TOTALS_COLS, addressTotalsSql, type Store } from "./db.js";
import { isCoinbaseInput } from "@inversealtruism/csd-codec";
import { addrFromScriptPubkey, appType, txLocktime } from "./decode.js";
import { CFG } from "./config.js";
import { bus } from "./events.js";

// App-payload integers are attacker-chosen JSON. Clamp to a non-negative safe integer
// DETERMINISTICALLY (NaN/negative → 0, >2^53-1 → 2^53-1): sqlite would store junk as
// REAL and pg would reject "1e+21" as an int8 param; wedging the sync loop on that
// block forever. Consensus integers (values, header fields) go through safeValue, which clamps only past int64.
// NOTE: clampInt is for app ints the resolver compares against SMALL EXACT ENUMS (score vs
// SCORE_FILL, confidence vs CONF_TOKEN_FILL); saturating to 2^53-1 cannot change those branch
// outcomes, so it cannot fork. A consensus-bound app int that feeds an arithmetic/range comparison
// (expires_epoch) must use safeValue() instead; saturation there WOULD fork (GRX-WIRE-CLAMP-1).
function clampInt(v: unknown): number {
  const n = Math.floor(Number(v ?? 0));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : n;
}

// Output value parse; TYPE-HONEST (F20). CSD's max supply (about 1.05e16 base units) exceeds 2^53, so a
// single legitimate UTXO value can be past JS's safe-integer range. Going through Number()
// would silently round it (corrupting the row AND every SUM it feeds). So parse exactly: prefer
// the node's string/number as a BigInt, return a bigint when past 2^53 (the store binds bigint
// to the BIGINT column and reads it back exact, both backends), a number when it fits. A
// non-integer string, a negative or a NaN value degrades to 0n and a fractional number is floored; never a lossy REAL.
//
// Upper clamp (parity with safeEpoch's clamp): the value column is signed-64-bit (sqlite int64 /
// pg int8). A value >= 2^63 throws on bind inside writeBlock, the tx rolls back, the tip never
// advances, and the same block re-poisons every poll = a PERMANENT indexer wedge. No consensus-
// valid output can reach this (max supply ~1.05e16 is ~877x below 2^63), so the clamp is pure
// defense-in-depth against a buggy/hostile node and is byte-identical for every real value. We
// clamp (not drop) so a bogus value still INGESTS rather than wedging; staying live is the job;
// the only cost is one impossible row's SUM contribution, which can never legitimately occur.
const VALUE_BIND_MAX = (1n << 63n) - 1n;   // signed-int64 ceiling; the most the value column can bind
function clampValue(n: bigint): bigint { return n > VALUE_BIND_MAX ? VALUE_BIND_MAX : n; }   // n is already >= 0n
function safeValue(v: unknown): bigint {
  if (typeof v === "bigint") return v >= 0n ? clampValue(v) : 0n;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? clampValue(BigInt(Math.floor(v))) : 0n;
  if (typeof v === "string" && /^[0-9]+$/.test(v.trim())) { try { return clampValue(BigInt(v.trim())); } catch { return 0n; } }
  return 0n;
}

// expires_epoch parse for the proposals row. It is a CONSENSUS field (drives offer/bid expiry) AND an
// attacker-chosen u64. Two failure modes to avoid: (1) clampInt's old bug; saturating >2^53 to a SAFE int
// (2^53-1) made the indexer-fed resolver ACCEPT what an SPV replayer reading the raw u64 REJECTS via
// Number.isSafeInteger → canonicalState fork (GRX-WIRE-CLAMP-1, un-masked once V22 removes the duration cap);
// (2) preserving the raw bigint unbounded; a u64 >= 2^63 OVERFLOWS the signed-64-bit BIGINT bind (int64 in
// sqlite, int8 in pg), throws inside writeBlock, never advances the tip, and re-poisons the block every poll
// (permanent indexer wedge). The resolver rejects EVERY value > MAX_SAFE_INTEGER regardless of magnitude, so
// exactness past 2^53 is pointless here: preserve the JS-safe range exactly, and clamp anything above it to a
// fixed NON-safe sentinel (still > MAX_SAFE_INTEGER → Number() stays non-safe → the fork-guard fires IDENTICALLY
// on the indexer-fed resolver and SPV) that always fits the column. (Unlike safeValue for UTXO output values, which DO feed SUMs.)
const EXPIRES_EPOCH_SENTINEL = BigInt(Number.MAX_SAFE_INTEGER) + 1n; // 2^53; smallest non-safe int, well within int64
function safeEpoch(v: unknown): bigint {
  const n = safeValue(v);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? EXPIRES_EPOCH_SENTINEL : n;
}

const TIP_KEY = "indexed_height";

// The node's tip height as this process's last sync pass read it: null before the first pass, and in a process that
// runs none (the API alone). /health serves it, so a reader can tell an index behind its node.
let nodeTipHeight: number | null = null;
export const lastNodeTipHeight = (): number | null => nodeTipHeight;

export interface IndexResult { from: number; to: number; tip: number; blocks: number; reorgs: number; reorgDepth: number; }

/** A block the sync loop does not write because a record in it names no author: the coin its input 0 spends cannot
 *  be read. */
export interface AuthorHold { height: number; txid: string; reason: string; }
export class AuthorHoldError extends Error {
  constructor(readonly hold: AuthorHold) { super(`block ${hold.height} held: tx ${hold.txid}: ${hold.reason}`); }
}
// The hold of this process's last sync pass, null when it wrote every block it read. /health serves it, and it clears
// when a later pass writes a block.
let authorHold: AuthorHold | null = null;
export const currentAuthorHold = (): AuthorHold | null => authorHold;

/** What writeBlock stored: the positions listed in tx_repeats, and each written record's author by position. */
export interface WrittenBlock { repeats: ReadonlySet<number>; authors: ReadonlyMap<number, string>; }

/** Height we've indexed up to (canonical), or scanFrom-1 if fresh. */
export async function indexedHeight(): Promise<number> {
  const v = await getMeta(TIP_KEY);
  const meta = v == null ? CFG.scanFrom - 1 : Number(v);
  // F11 DiD: self-heal a stale-AHEAD tip pointer. If a past crash / transient store failure left meta above the
  // real blocks table (an unwind that committed before the OLD out-of-txn setMeta ran), clamp DOWN to the true
  // stored tip so the forward scan (from = indexedHeight()+1) cannot SKIP the un-re-indexed gap and serve an
  // output whose canonical spend at that height was never re-applied as a live UTXO (the 2026-07-06 ghost class).
  // MAX over the blocks table is the real indexed tip; meta above it is stale-ahead, so MAX wins. A meta
  // BEHIND the tip is already self-healing (writeBlock is idempotent and re-writes the height next poll).
  const r = await store().get<{ h: number | null }>("SELECT MAX(height) AS h FROM blocks");
  const maxStored = r?.h == null ? null : Number(r.h);
  return maxStored != null && maxStored >= CFG.scanFrom && meta > maxStored ? maxStored : meta;
}

/**
 * Accumulated chainwork at our indexed tip. Stored as TEXT; compared as BigInt.
 *
 * F7 (guard hygiene): distinguish a LEGITIMATE stored 0 from an UNREADABLE read. The old body collapsed
 * three cases to 0n; missing row, empty chainwork, AND a BigInt parse THROW on garbage; so an unreadable
 * own-work read silently produced 0n, which made the 2026-07-05 regression guard (HOLD only when
 * ourWork > 0n && nodeWork < ourWork) fail OPEN: a garbage read could disable the guard and let a
 * lower-work node drive an unwind. Now:
 *   - `0n`   = a fresh index (below scanFrom) or a stored "0" AT scanFrom itself: no work to protect,
 *              guard correctly does not fire.
 *   - `null` = UNREADABLE (store threw, no row at our own tip, missing/empty chainwork, an unparseable
 *              value, or a "0" above scanFrom): the caller FAILS CLOSED (HOLD) rather than silently
 *              disable the guard.
 */
export async function indexedChainwork(): Promise<bigint | null> {
  const h = await indexedHeight();
  if (h < CFG.scanFrom) return 0n;                             // fresh: nothing indexed, legitimately zero work
  let r: { chainwork: string | null } | undefined;
  try {
    r = await store().get<{ chainwork: string | null }>("SELECT chainwork FROM blocks WHERE height=?", h);
  } catch { return null; }                                     // (a) store read threw -> unreadable
  if (!r) return null;                                         // (b) no row at our own tip -> inconsistent/unreadable
  const raw = r.chainwork;
  if (raw == null || String(raw).trim() === "") return null;   // (c) missing/empty chainwork -> unreadable
  let w: bigint;
  try { w = BigInt(String(raw).trim()); } catch { return null; } // (d) garbage -> parse throw -> unreadable
  // (e) IDX-CHAINWORK-ZERO. I1 closed only the ABSENT-field shape; a backend that SERVES `chainwork: "0"`
  // still writes the string "0", which parses cleanly and re-opens the whole 2026-07-05 incident POST-fix:
  // ourWork = 0n makes `ourWork > 0n` false, the regression guard never fires, reconcileTipWindow walks a
  // matching-but-shorter chain to converged = nodeTip, and unwindAbove(nodeTip) deletes every row above it
  // (~41k rows, /names emptied). A cumulative chainwork of exactly zero at a height we have ALREADY indexed
  // above the scan floor is not a chain with no work, it is a figure we cannot read; so classify it as
  // UNREADABLE and let the existing fail-closed HOLD handle it. The plan's own pre-flight SQL already
  // treats chainwork='0' as poison, so this is a state we expect to see, not a hypothetical.
  //
  // Bounded at `h > CFG.scanFrom` deliberately, so this cannot fail-close on honest traffic: the FIRST
  // indexed height (genesis when scanFrom=0) keeps today's behavior exactly, which is what a chain whose
  // genesis legitimately carries zero cumulative work needs. Nothing is given up there; at h == scanFrom
  // the index holds a single block, so there is no accumulated history for the guard to protect. Measured
  // 2026-08-02 against all three live backends: every sampled height from genesis to tip serves a present,
  // positive chainwork (genesis itself is 16777472), so no real block reaches this branch.
  //
  // `<= 0n`, not `=== 0n`. The rationale above is "a figure we cannot read", and a NEGATIVE stored
  // chainwork is exactly that: cumulative work is a monotonically increasing unsigned quantity, so a
  // stored "-1" is impossible on any real chain. A `=== 0n` test let it through as a clean parse, left
  // `ourWork > 0n` false, and reproduced the 2026-07-05 truncation through the identical path the zero
  // case closes. One comparison covers both poison shapes.
  if (w <= 0n && h > CFG.scanFrom) return null;
  return w;
}

/**
 * Write one block + all its txs/outputs/spends/events in a single transaction.
 *
 * Self-guarding (D-I2): before inserting, it CLEARS any prior version of this exact height
 * (un-spends outputs spent by this height + deletes this height's txs/outputs/proposals/
 * attestations/address_history), so re-writing a height whose tx set SHRANK leaves no stale rows
 * even if the caller didn't unwindAbove first. Precondition for a BURIED height (later blocks still
 * present): call unwindAbove(height-1) first; in the production reorg path that always happens, and
 * forward writes are always at the tip, so this clear is correct there (no later spends to lose).
 *
 * First occurrence (csd-sdk `packages/cairnx/CONVENTION.md` section 32, M4): a txid has one row, at the lowest
 * height and position the indexed chain holds it. A txid txs already holds is listed in tx_repeats and changes
 * no other row, and an output keeps its first spender, so an unwind and replay ends in the tables of a fresh
 * index. That rests on the caller: syncOnce writes heights in ascending order without a gap, writes no height
 * below the stored tip while the meta tip pointer is at most one below the highest stored block (nothing in src/
 * sets it lower; a pointer deleted or set back by hand over stored blocks makes syncOnce rewrite stored heights in
 * place), and starts at CFG.scanFrom, below which no occurrence is known (test/first-occurrence.test.ts).
 * `advanceTip` (syncOnce's forward write) sets the tip pointer to this height in the same transaction.
 *
 * Authors: a record's author (txs.signer, proposals.proposer, attestations.attester) is the owner of the coin input 0
 * spends, whatever the signature area's form; the node validated the block, so the coin decides. A transaction whose
 * input 0 coin cannot be read throws AuthorHoldError and the block is not written. The coinbase is no record: its
 * output 0's payee is its miner (txs.miner), and its signer repeats it for readers that predate the miner field.
 */
export async function writeBlock(b: rpc.RpcBlock, advanceTip = false): Promise<WrittenBlock> {
  return await dbTx(async (d: Store) => {
    const blk = b;
    // I3 (O-6 / P74-44): header integers are attacker-shaped JSON from the backend, and they bind straight
    // into 64-bit columns. An unclamped value >= 2^63 THROWS on the pg bind inside this dbTx: the tx rolls
    // back, the tip never advances, and the same block re-poisons every poll = a PERMANENT indexer wedge
    // (the exact failure mode safeValue's own clamp already closes for output values). On sqlite the same
    // input silently stores as a REAL instead, which is a cross-backend divergence in this repo's headline
    // "byte-identical rows" claim. Rule: every integer bound into a column goes through the SAME clamp
    // helper, so header time/bits/nonce/version use safeValue() exactly like value, fee and expires_epoch.
    const time = safeValue(blk.header.time);
    if (d.backend === "postgres") await d.run(TOTALS_LOCK); // serializes with the boot rebuild (db.ts)
    const atHeight = [blk.height, blk.height, blk.height, blk.height] as const;
    const addrBefore = await d.all<AddressTotalsRow>(addressTotalsSql(ADDRESS_AT.height, false), ...atHeight);
    // clear any prior contents of THIS height (keeps a same-height re-write internally consistent)
    const cleared = await d.all<CoinbaseRow>(coinbaseRowsSql(COINBASE_WHERE.height), blk.height);
    for (const [sql, ...p] of coinbaseTotalsWrites(cleared, -1n)) await d.run(sql, ...p);
    await d.run(`UPDATE outputs SET spent_txid=NULL, spent_height=NULL WHERE spent_height=?`, blk.height);
    await d.run(`DELETE FROM address_history WHERE height=?`, blk.height);
    await d.run(`DELETE FROM proposals WHERE height=?`, blk.height);
    await d.run(`DELETE FROM attestations WHERE height=?`, blk.height);
    await d.run(`DELETE FROM outputs WHERE height=?`, blk.height);
    await d.run(`DELETE FROM txs WHERE height=?`, blk.height);
    await d.run(`DELETE FROM tx_repeats WHERE height=?`, blk.height);
    await d.run(`INSERT INTO blocks(height,hash,prev,merkle,time,bits,nonce,version,tx_count,chainwork,orphaned)
      VALUES(?,?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(height) DO UPDATE SET hash=excluded.hash, prev=excluded.prev, merkle=excluded.merkle,
        time=excluded.time, bits=excluded.bits, nonce=excluded.nonce, version=excluded.version,
        tx_count=excluded.tx_count, chainwork=excluded.chainwork, orphaned=0`,
      blk.height, blk.hash, blk.header.prev ?? null, blk.header.merkle ?? null, time,
      safeValue(blk.header.bits), safeValue(blk.header.nonce), safeValue(blk.header.version),
      blk.txs.length, blk.chainwork == null ? null : String(blk.chainwork));

    const SQL_FIRST = `SELECT height FROM txs WHERE txid=?`;
    const SQL_REPEAT = `INSERT INTO tx_repeats(height,pos,txid) VALUES(?,?,?)`;
    // The four upserts run only for a txid SQL_FIRST does not find, so a DO UPDATE arm can meet no more than a
    // row left without its txs row.
    const SQL_TX = `INSERT INTO txs(txid,height,pos,app_type,signer,fee,time,n_in,n_out,coinbase,miner)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(txid) DO UPDATE SET
      height=excluded.height, pos=excluded.pos, app_type=excluded.app_type, signer=excluded.signer,
      fee=excluded.fee, time=excluded.time, n_in=excluded.n_in, n_out=excluded.n_out, coinbase=excluded.coinbase,
      miner=excluded.miner`;
    const SQL_OUT = `INSERT INTO outputs(txid,vout,addr,value,height,spent_txid,spent_height)
      VALUES(?,?,?,?,?,NULL,NULL) ON CONFLICT(txid,vout) DO UPDATE SET addr=excluded.addr, value=excluded.value, height=excluded.height`;
    const SQL_SPEND = `UPDATE outputs SET spent_txid=?, spent_height=? WHERE txid=? AND vout=? AND spent_txid IS NULL`;
    const SQL_LOOKUP = `SELECT addr,value FROM outputs WHERE txid=? AND vout=?`;
    const SQL_HIST = `INSERT INTO address_history(addr,txid,height,pos,direction,delta) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`;
    const SQL_PROP = `INSERT INTO proposals(txid,domain,payload_hash,uri,expires_epoch,proposer,fee,height,time,locktime)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(txid) DO UPDATE SET domain=excluded.domain, payload_hash=excluded.payload_hash,
      uri=excluded.uri, expires_epoch=excluded.expires_epoch, proposer=excluded.proposer, fee=excluded.fee, height=excluded.height, time=excluded.time,
      locktime=excluded.locktime`;
    const SQL_ATT = `INSERT INTO attestations(txid,proposal_id,attester,score,confidence,fee,height,time)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(txid) DO UPDATE SET proposal_id=excluded.proposal_id, attester=excluded.attester,
      score=excluded.score, confidence=excluded.confidence, fee=excluded.fee, height=excluded.height, time=excluded.time`;

    const repeats = new Set<number>();
    const authors = new Map<number, string>();
    for (let pos = 0; pos < blk.txs.length; pos++) {
      const t = blk.txs[pos]!;
      const isCoinbase = pos === 0;
      // A txid txs already holds, from a lower height or from earlier in this block, is listed and writes no more.
      if (await d.get(SQL_FIRST, t.txid)) {
        await d.run(SQL_REPEAT, blk.height, pos, t.txid);
        repeats.add(pos);
        continue;
      }
      // resolve inputs against our own outputs → spends + input sum (skip coinbase)
      let sumIn = 0n;
      const ins = t.inputs ?? [];
      let coin0: { addr: string | null } | undefined;   // the coin input 0 spends, as SQL_LOOKUP read it
      for (const [i, inp] of ins.entries()) {
        // Skipping a coinbase input keeps the 2^32-1 vout away from pg's int4 param inference.
        const coin = coinOf(inp);
        if (!coin) continue;
        const { prev, vout } = coin;
        const prevOut = await d.get<{ addr: string | null; value: number | bigint }>(SQL_LOOKUP, prev, vout);
        if (i === 0) coin0 = prevOut;
        if (prevOut) {
          const pv = safeValue(prevOut.value); // exact (may exceed 2^53)
          sumIn += pv;
          await d.run(SQL_SPEND, t.txid, blk.height, prev, vout);
          if (prevOut.addr) await d.run(SQL_HIST, prevOut.addr, t.txid, blk.height, pos, "out", -pv);
        }
      }
      // outputs
      let sumOut = 0n;
      const outs = t.outputs ?? [];
      for (let vout = 0; vout < outs.length; vout++) {
        const o = outs[vout]!;
        const addr = addrFromScriptPubkey(o.script_pubkey);
        // Output values are integer base units, and a single legitimate CSD value can exceed 2^53
        // (max supply about 1.05e16 base units). safeValue() parses it EXACTLY as a bigint (never via lossy
        // Number()), so neither the stored row nor any SUM it feeds is silently corrupted; a
        // non-integer string, negative or NaN value degrades to 0n (a fractional number is floored), never a lossy REAL.
        const val = safeValue(o.value);
        sumOut += val;
        await d.run(SQL_OUT, t.txid, vout, addr, val, blk.height);
        if (addr) await d.run(SQL_HIST, addr, t.txid, blk.height, pos, "in", val);
      }
      // clampValue for the same anti-wedge reason as the output values: fee binds to the BIGINT columns
      // (SQL_TX/SQL_PROP/SQL_ATT). fee = sumIn - sumOut and the inputs are clampValue'd outputs, so a
      // hostile node feeding two near-int64-max outputs spent together could otherwise push fee >= 2^63
      // and wedge the bind. Unreachable on a consensus-valid chain (fee << total supply); byte-identical
      // for every real fee. This closes the sibling bind the output clamp would otherwise widen.
      const fee = clampValue(isCoinbase ? 0n : (sumIn > sumOut ? sumIn - sumOut : 0n));
      const kind = appType(t, isCoinbase);
      const miner = isCoinbase ? addrFromScriptPubkey(outs[0]?.script_pubkey) ?? null : null;
      const author = isCoinbase ? null : coin0?.addr ?? null;
      const lacking = isCoinbase || author !== null ? null : noAuthorReason(ins[0], coin0);
      // An index that starts above height 0 holds no coin below its start, so a coin it does not hold gives a record no
      // author, credited to nobody (test/first-occurrence-floor.test.ts). From height 0 every coin a valid block spends is here.
      if (lacking !== null && !(lacking === COIN_NOT_INDEXED && CFG.scanFrom > 0)) throw new AuthorHoldError({ height: blk.height, txid: t.txid, reason: lacking });
      if (author !== null) authors.set(pos, author);
      const signer = isCoinbase ? miner : author;
      await d.run(SQL_TX, t.txid, blk.height, pos, kind, signer, fee, time, ins.length, outs.length, isCoinbase ? 1 : 0, miner);
      const written = await d.all<CoinbaseRow>(coinbaseRowsSql(COINBASE_WHERE.txid), t.txid);
      for (const [sql, ...p] of coinbaseTotalsWrites(written, 1n)) await d.run(sql, ...p);

      if (kind === "Propose" && t.app) {
        // expires_epoch via safeEpoch() (see above): preserves the JS-safe range exactly, clamps anything
        // > MAX_SAFE_INTEGER to a non-safe sentinel that (a) the resolver's isSafeInteger guard rejects
        // IDENTICALLY on the indexer-fed resolver and SPV (no fork, GRX-WIRE-CLAMP-1) and (b) always fits the BIGINT column
        // (no int64/int8 overflow → no writeBlock throw → no indexer wedge). Behavior-identical for every
        // real epoch (< 2^53). Must NOT be clampInt (would saturate to a SAFE int → fork) nor an unbounded
        // bigint (a u64 >= 2^63 would overflow the bind).
        await d.run(SQL_PROP, t.txid, String(t.app.domain ?? ""), String(t.app.payload_hash ?? ""), String(t.app.uri ?? ""),
          safeEpoch(t.app.expires_epoch), signer, fee, blk.height, time, txLocktime(t));
      } else if (kind === "Attest" && t.app) {
        await d.run(SQL_ATT, t.txid, String(t.app.proposal_id ?? ""), signer, clampInt(t.app.score),
          clampInt(t.app.confidence), fee, blk.height, time);
      }
    }
    const addrAfter = await d.all<AddressTotalsRow>(addressTotalsSql(ADDRESS_AT.height, false), ...atHeight);
    for (const [sql, ...p] of addressTotalsWrites(addrBefore, addrAfter)) await d.run(sql, ...p);
    if (advanceTip) await d.run(SET_TIP, TIP_KEY, String(blk.height));
    return { repeats, authors };
  });
}

/** The coin an input spends, or null for a coinbase input: an absent prev, or csd-codec's exact sentinel. */
function coinOf(inp: rpc.RpcTxIn): { prev: string; vout: number } | null {
  const prev = inp.prev_txid ?? inp.prevTxid;
  const vout = Number(inp.vout ?? 0);
  return !prev || isCoinbaseInput({ prevTxid: prev, vout, scriptSig: "" }) ? null : { prev, vout };
}

const COIN_NOT_INDEXED = "the coin input 0 spends is not in the index";
/** Why a non-coinbase transaction names no author, given its input 0 and the coin SQL_LOOKUP read for it. */
function noAuthorReason(in0: rpc.RpcTxIn | undefined, coin0: { addr: string | null } | undefined): string {
  if (!in0) return "the transaction has no input";
  if (!coinOf(in0)) return "input 0 spends no coin";
  if (!coin0) return COIN_NOT_INDEXED;
  return "the coin input 0 spends pays no address";
}

// The tip pointer's write, run inside the transaction that stores or removes the rows it points at
// (test/tip-pointer-atomic.test.ts and the unwind tests), so the stored top and the pointer cannot part.
const SET_TIP = "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value";

// The coinbase output rows a write is about to remove or has just added (`where` over COINBASE_OUTPUTS), each with
// its address's current coinbase_totals row. An output and its txs row share a height (writeBlock writes them in one
// turn and both deleters go by height), so the height and txid arms cover every row a write changes.
// Exported for test/coinbase-totals.test.ts, which checks each arm's plan.
export const COINBASE_WHERE = {
  height: "o.height = ?",
  txid: "o.txid = ?",
  above: "o.height > ?",
} as const;
export const coinbaseRowsSql = (where: string) =>
  "SELECT x.addr, x.value, c.outputs AS cur_outputs, c.value AS cur_value FROM (" +
  `SELECT o.addr AS addr, o.value AS value ${COINBASE_OUTPUTS} AND (${where})` +
  ") x LEFT JOIN coinbase_totals c ON c.addr = x.addr";
type CoinbaseRow = { addr: string; value: number | bigint | null; cur_outputs: number | bigint | null; cur_value: number | bigint | null };

/**
 * The coinbase_totals writes that add (sign 1n) or subtract (-1n) `rows` (read with coinbaseRowsSql in the same
 * transaction). Every statement that inserts, overwrites or deletes outputs or txs rows is bracketed by these
 * writes over the rows it touches, so coinbase_totals stays equal to the COINBASE_OUTPUTS aggregate
 * (test/coinbase-totals.test.ts). Synchronous so the dbTx callbacks await only store calls. The sums are BigInt
 * and the stored value is clamped to the column, so a node serving over-range outputs cannot wedge the write;
 * below the clamp (any consensus-valid chain) the value is exact.
 */
function coinbaseTotalsWrites(rows: CoinbaseRow[], sign: 1n | -1n): [string, ...unknown[]][] {
  const byAddr = new Map<string, { n: bigint; v: bigint }>();
  for (const r of rows) {
    const t = byAddr.get(r.addr) ?? { n: BigInt(r.cur_outputs ?? 0), v: BigInt(r.cur_value ?? 0) };
    t.n += sign; t.v += sign * BigInt(r.value ?? 0);   // NULL as 0, as the rebuild's COALESCE counts it
    byAddr.set(r.addr, t);
  }
  return [...byAddr].map(([addr, t]): [string, ...unknown[]] => t.n <= 0n
    ? ["DELETE FROM coinbase_totals WHERE addr=?", addr]
    : ["INSERT INTO coinbase_totals(addr,outputs,value) VALUES(?,?,?) ON CONFLICT(addr) DO UPDATE SET outputs=excluded.outputs, value=excluded.value",
      addr, t.n, t.v < 0n ? 0n : clampValue(t.v)]);
}

// A share of address_totals (db.ts addressTotalsSql): outputs created at the heights, spent markers set there or on
// an output created there, address_history rows there. writeBlock moves the table by its height's share after its
// writes minus before its clear, unwindAbove by minus the share above the ancestor; each row they change is in it
// (an outputs upsert's DO UPDATE arm, which meets only a row without its txs row, aside). The distinct txid count
// adds up across shares because all rows of one (addr, txid) sit at the txid's txs height and leave with it
// (writeBlock writes them in that txid's turn; a repeat writes none).
export const ADDRESS_AT = {
  height: { outputs: "height = ?", spent: "height = ? OR spent_height = ?", history: "height = ?" },
  above: { outputs: "height > ?", spent: "height > ? OR spent_height > ?", history: "height > ?" },
} as const;
type AddressTotalsRow = { addr: string } & Record<(typeof ADDRESS_TOTALS_COLS)[number], number | bigint | null>;

/**
 * The address_totals writes that move each address by its share in `after` minus its share in `before` (both read
 * with addressTotalsSql over ADDRESS_AT in the same transaction): one additive upsert per address that changed, and
 * the row's delete once it counts no output and no transaction, as the aggregate then has no row for it.
 */
function addressTotalsWrites(before: AddressTotalsRow[], after: AddressTotalsRow[]): [string, ...unknown[]][] {
  const delta = new Map<string, bigint[]>();
  for (const [rows, sign] of [[before, -1n], [after, 1n]] as const) {
    for (const r of rows) {
      const d = delta.get(r.addr) ?? ADDRESS_TOTALS_COLS.map(() => 0n);
      ADDRESS_TOTALS_COLS.forEach((c, i) => { d[i]! += sign * BigInt(r[c] ?? 0); });
      delta.set(r.addr, d);
    }
  }
  const cols = ADDRESS_TOTALS_COLS.join(",");
  const upsert = `INSERT INTO address_totals(addr,${cols}) VALUES(?,${ADDRESS_TOTALS_COLS.map(() => "?").join(",")}) ` +
    `ON CONFLICT(addr) DO UPDATE SET ${ADDRESS_TOTALS_COLS.map((c) => `${c}=address_totals.${c}+excluded.${c}`).join(", ")}`;
  return [...delta].filter(([, d]) => d.some((x) => x !== 0n)).flatMap(([addr, d]): [string, ...unknown[]][] => [
    [upsert, addr, ...d],
    ...(d.some((x) => x < 0n) ? [["DELETE FROM address_totals WHERE addr=? AND outputs=0 AND txs=0", addr] as [string, ...unknown[]]] : []),
  ]);
}

/**
 * Hard-delete every row strictly above `ancestor`, un-spending outputs orphaned by it, AND set the tip pointer
 * to `newTip` (defaults to `ancestor`) INSIDE the same transaction. F11: the tip-pointer write used to run in
 * the CALLER, AFTER unwindAbove committed; a crash / transient store failure in that gap left meta AHEAD of the
 * blocks table (blocks 0..H-1 present, H deleted, meta=H). Every later poll then skipped the gap (indexedHeight
 * reported the stale-ahead meta, the forward scan started past H, reconcile saw storedHash(H)=null and returned
 * 0 without re-anchoring), serving an output whose canonical spend at H was never re-applied as a LIVE UTXO
 * (the 2026-07-06 ghost-UTXO class). Folding the meta write into this dbTx makes the DELETEs and the tip pointer
 * commit atomically. The meta INSERT is a pure store call (a microtask), so it honors the dbTx isolation
 * invariant (which forbids only fetch/fs/timer awaits inside a dbTx callback).
 */
export async function unwindAbove(ancestor: number, newTip: number = ancestor): Promise<void> {
  await dbTx(async (d: Store) => {
    const h = ancestor;
    if (d.backend === "postgres") await d.run(TOTALS_LOCK); // serializes with the boot rebuild (db.ts)
    const orphaned = await d.all<CoinbaseRow>(coinbaseRowsSql(COINBASE_WHERE.above), h);
    for (const [sql, ...p] of coinbaseTotalsWrites(orphaned, -1n)) await d.run(sql, ...p);
    const addrOrphaned = await d.all<AddressTotalsRow>(addressTotalsSql(ADDRESS_AT.above, false), h, h, h, h);
    for (const [sql, ...p] of addressTotalsWrites(addrOrphaned, [])) await d.run(sql, ...p);
    // un-spend outputs whose spender was orphaned (those spends no longer happened)
    await d.run(`UPDATE outputs SET spent_txid=NULL, spent_height=NULL WHERE spent_height>?`, h);
    await d.run(`DELETE FROM address_history WHERE height>?`, h);
    await d.run(`DELETE FROM proposals WHERE height>?`, h);
    await d.run(`DELETE FROM attestations WHERE height>?`, h);
    await d.run(`DELETE FROM outputs WHERE height>?`, h);
    await d.run(`DELETE FROM txs WHERE height>?`, h);
    await d.run(`DELETE FROM tx_repeats WHERE height>?`, h);
    await d.run(`DELETE FROM blocks WHERE height>?`, h);
    await d.run(SET_TIP, TIP_KEY, String(newTip));
  });
}

/** Stored canonical block hash at height, or null. */
async function storedHash(height: number): Promise<string | null> {
  const r = await store().get<{ hash: string }>("SELECT hash FROM blocks WHERE height=?", height);
  return r?.hash ?? null;
}

/**
 * Detect a reorg by checking the new block's prev against our stored hash at h-1.
 * If it links, no reorg. If not, walk back to the last height where node hash == stored hash;
 * that's the common ancestor. Returns it, NO_REORG if no reorg, or scanFrom-1 if the divergence
 * runs below our scan floor (→ re-scan from the floor; -1 at the default scan floor 0).
 *
 * We follow the reorg as DEEP as the scan floor; not just finalDepth. A reorg deeper than
 * finalDepth is rare but REAL (consensus moved; our "final" rows are genuinely orphaned), so
 * following it is correct AND keeps the loop making forward progress. The old code threw here,
 * which wedged syncOnce on every poll for any deep reorg at/above the tip (finding D-I1).
 */
// findReorgAncestor sentinel: the node WITHHELD the blocks needed to locate the ancestor, so we have no
// evidence of how deep the divergence runs. Distinct from NO_REORG and from scanFrom - 1 (diverged below the
// floor), as scanFrom is at least 0. syncOnce must ABORT+retry, never
// unwind, on this; wiping on absence of evidence is CAIRN-IDXREORG-1/2.
const REORG_ABORT = -2;
// findReorgAncestor's "no reorg": below any ancestor it returns, scanFrom - 1 (-1 at the default scan floor) included
// (test/checkpoint-floor.test.ts).
const NO_REORG = Number.NEGATIVE_INFINITY;

async function findReorgAncestor(newBlock: rpc.RpcBlock): Promise<number> {
  const prevH = newBlock.height - 1;
  const storedPrev = await storedHash(prevH);
  if (storedPrev == null) return NO_REORG;                 // nothing to link against (fresh / gap)
  if (storedPrev === (newBlock.header.prev ?? "")) return NO_REORG; // links cleanly; no reorg
  // diverged: walk back until node's hash matches what we stored (bounded by the scan floor)
  // I2 (O-2 / P74-35): the ancestor is clamped to lowestMismatch-1, the LOWEST height the node actually
  // CONTRADICTED, so it never falls past a height the node did not contradict: absence is not evidence
  // (CAIRN-IDXREORG-1/2), and the walk ends at the first height the node does not answer. The link mismatch
  // above is itself a confirmed contradiction at prevH, so that is where the bound starts.
  let lowestMismatch = prevH;
  const clampAncestor = (a: number) => (a < lowestMismatch - 1 ? lowestMismatch - 1 : a);
  for (let h = prevH - 1; h >= CFG.scanFrom; h--) {
    const nodeBlk = await rpc.blockByHeight(h);
    // CAIRN-IDXREORG-2: a height the node does not answer is absence, not divergence: the walk stops there and the
    // pass retries, so a node that answers no deeper block costs one read, not one per indexed height
    // (test/absence-walk-bound.test.ts).
    if (!nodeBlk) return REORG_ABORT;
    const ours = await storedHash(h);
    if (ours && nodeBlk.hash === ours) return clampAncestor(h); // common ancestor
    if (ours) lowestMismatch = h;                           // confirmed contradiction (walk is descending)
  }
  return clampAncestor(CFG.scanFrom - 1);                   // diverged below the floor → re-scan from scanFrom
}

/**
 * Reconcile the re-checkable tip window against the node BEFORE the forward scan. The forward scan
 * only ever detects a reorg when a TALLER block arrives whose prev mismatches; so a reorg that
 * lands on an equal-or-LOWER tip height (more chainwork, same/fewer blocks; possible under LWMA,
 * and an equal-height tip-swap is common on any PoW chain) would otherwise be missed entirely,
 * leaving orphaned blocks/txs/outputs/proposals at heights (nodeTip..ourTip] served as canonical
 * (inflated tip, ghost proposals, double-counted balances, L3 resolving an orphaned mapping).
 * This walks the window [floor..min(ourTip,nodeTip)] and, if the node disagrees, unwinds to the
 * highest converged height. Returns the reorg depth (0 = nothing to do).
 */
async function reconcileTipWindow(tip: number): Promise<number> {
  const top = await indexedHeight();
  if (top < CFG.scanFrom) return 0;
  const ceil = Math.min(top, tip);
  // Highest height ≤ ceil where our stored hash still matches the node. Fast path scans the
  // finalDepth window (the common, shallow case); if NOTHING converges there; a reorg deeper than
  // finalDepth, or a node tip at/below ours that diverged across the whole window; extend the search
  // down to the scan floor so we ALWAYS find the true ancestor and make forward progress. The old code
  // returned 0 here when the node tip was ≥ ours, leaving the forward scan to throw every poll and
  // wedge the loop on a deep taller/equal-height reorg (finding D-I1).
  let converged = -1;
  let mismatched = false; // saw a height where the node RETURNED a block whose hash differs from ours
  // I2 (O-2 / P74-35): the LOWEST height the node actually CONTRADICTED. `mismatched` only latches; it
  // carries no depth, so one confirmed mismatch at the tip PLUS a transient absence deeper in the same walk
  // PLUS a match below that made the unwind run to the deeper match, DELETING heights the node never
  // contradicted and un-spending their outputs back into live UTXOs. Absence is not evidence
  // (CAIRN-IDXREORG-1/2), so it may never WIDEN an unwind: clamp converged to lowestMismatch-1 below.
  let lowestMismatch = Number.POSITIVE_INFINITY;
  let sawNodeAbsence = false; // node returned null (didn't answer) for a height in the walk; absence ≠ divergence
  const fastFloor = Math.max(CFG.scanFrom, ceil - CFG.finalDepth);
  for (let h = ceil; h >= fastFloor; h--) {
    const nb = await rpc.blockByHeight(h);
    if (!nb) { sawNodeAbsence = true; continue; }
    const ours = await storedHash(h);
    if (ours) {
      if (nb.hash === ours) { converged = h; break; }
      mismatched = true;
      if (h < lowestMismatch) lowestMismatch = h;
    }
  }
  if (converged < 0) {                                     // deep divergence; walk on to the floor
    for (let h = fastFloor - 1; h >= CFG.scanFrom; h--) {
      const nb = await rpc.blockByHeight(h);
      // The first height the node does not answer ends the walk with no evidence (test/absence-walk-bound.test.ts).
      if (!nb) return 0;
      const ours = await storedHash(h);
      if (ours) {
        if (nb.hash === ours) { converged = h; break; }
        mismatched = true;
        if (h < lowestMismatch) lowestMismatch = h;
      }
    }
    // CAIRN-IDXREORG-1: only unwind to the floor on CONFIRMED contiguous divergence; i.e. the node ANSWERED
    // every height down to scanFrom and they all mismatched. If we never converged because the node WITHHELD
    // deeper blocks (sawNodeAbsence), that is absence of evidence, NOT a reorg: abort and retry next poll
    // instead of hard-DELETEing the entire index to genesis. The original L10 guard below only caught the
    // FULLY-all-null case; a single latched mismatch at the tip + deeper-block withholding bypassed it.
    if (converged < 0) {
      if (sawNodeAbsence) return 0;
      converged = CFG.scanFrom - 1;                        // no match even at the floor → full re-scan
    }
  }
  // Never unwind on ABSENCE of evidence (finding L10): if we dropped below the window only because
  // every /block/height call failed (blockByHeight nulls; node serves /tip but not blocks), the
  // node is unhealthy, not diverged. Abort this reconcile and retry next poll; a real reorg always
  // shows a CONFIRMED hash mismatch at a height the node actually returned (or a lowered node tip
  // we matched at, in which case converged === ceil and this guard doesn't fire).
  if (converged < ceil && !mismatched) return 0;
  // I2 (O-2 / P74-35): never unwind past the lowest height the node CONFIRMED wrong. Every height under
  // lowestMismatch was either matched or simply not answered, and an unanswered height is absence, not
  // divergence. Clamping UP here keeps the unwind exactly as deep as the evidence, so the un-answered
  // heights (and their spends) survive and get re-checked on the next poll instead of being deleted.
  if (Number.isFinite(lowestMismatch) && converged < lowestMismatch - 1) converged = lowestMismatch - 1;
  if (converged >= top) return 0;                          // consistent up to our tip; nothing to unwind
  // CHECKPOINT-FLOOR backstop (2026-07-05): refuse to unwind below the highest shipped SPV checkpoint.
  // No honest reorg crosses a buried checkpoint; a "reorg" that would is a node tip-regression the
  // chainwork guard normally caught earlier. Hold + let a human look rather than hard-DELETE the index.
  if (converged < CFG.checkpointFloor && top >= CFG.checkpointFloor) {
    console.warn(`[indexer] REFUSING to unwind to ${converged} (< SPV checkpoint floor ${CFG.checkpointFloor}); holding; node likely resyncing/regressed, not a real reorg`);
    return 0;
  }
  const depth = top - converged;
  await unwindAbove(converged);   // F11: the tip pointer is now set to `converged` ATOMICALLY inside unwindAbove
  bus.emitEvent({ kind: "reorg", ancestor: converged, depth });
  return depth;
}

/**
 * Index forward from where we left off up to (tip - 0); reorgs handled inline.
 * Returns a summary. Idempotent: re-running with no new blocks is a no-op. Every store call of the pass runs on the
 * writer's connection (db.ts asWriter), so readers cannot refuse or queue it.
 */
export async function syncOnce(): Promise<IndexResult> {
  const r: IndexResult = { from: -1, to: -1, tip: -1, blocks: 0, reorgs: 0, reorgDepth: 0 };
  return await asWriter(async () => {
    try {
      const done = await syncPass(r);
      if (busyLogged) { busyLogged = false; console.warn("[indexer] the node answers again"); }
      return done;
    } catch (e) {
      // A busy node ends the pass at the read it refused; nothing was written from it, and the next poll asks again.
      if (!(e instanceof rpc.NodeBusyError)) throw e;
      if (!busyLogged) { busyLogged = true; console.warn(`[indexer] ${e.message}; the pass ends here and the next poll asks again`); }
      const to = await indexedHeight();
      return { ...r, from: r.from < 0 ? to + 1 : r.from, to };
    }
  });
}
// Whether the last pass ended on a busy answer: logged once per stretch of them, not once per poll.
let busyLogged = false;

/** One pass; `r` holds its counts as it goes, so a pass a busy node ends still reports what it wrote. */
async function syncPass(r: IndexResult): Promise<IndexResult> {
  // Pick the healthiest backend (node -> miner -> standby by chainwork) for this whole cycle, so a node
  // that fell behind does not stall the projection. Composes with the regression guard below.
  const sel = await rpc.selectBackend();
  if (sel.switched) console.warn(`[indexer] RPC backend -> ${sel.active} (h=${sel.height}); prior backend fell behind or went unreachable`);
  if (!(await rpc.reachable())) throw new Error("node RPC unreachable");
  const nodeTip = await rpc.tip();
  const tip = nodeTip.height;
  nodeTipHeight = tip;
  r.tip = tip;

  // REGRESSION GUARD (2026-07-05 incident). Never reconcile/unwind against a node presenting LESS
  // accumulated chainwork than we have already indexed. A db-loss resync or a lagging node drops its
  // tip far below ours WITHOUT offering a heavier chain; the old code saw that low tip "converge" at a
  // buried height (the low blocks genuinely match; same chain) and hard-DELETEd every row above it
  // (~41k rows gone, /names emptied). A genuine reorg ALWAYS presents chainwork >= ours. So when the
  // node is behind on work, HOLD: keep serving the last-good index and re-derive forward once the node
  // catches up. Fail closed + re-derivable; the behavior the resilience audit praised for cairnx.
  if (CFG.workGuard) {
    const top = await indexedHeight();
    if (top >= CFG.scanFrom) {
      const ourWork = await indexedChainwork();   // bigint (legit, incl. a real 0n) | null (unreadable)
      // F7: an UNREADABLE own-work read (garbage/empty chainwork, missing row, or a store throw) must NOT
      // silently disable the guard. We cannot verify whether the node is regressing, so FAIL CLOSED: HOLD
      // and keep serving last-good rather than let an unverifiable own-work figure wave through an unwind.
      // Manual-recovery posture (like the checkpoint floor); CSD_INDEX_WORK_GUARD=0 is the operator override.
      if (ourWork === null) {
        // Non-latching HOLD: a poisoned stored tip chainwork self-heals when the node still
        // serves the SAME block (hash-equal) with a readable positive chainwork. Rewrites one
        // field on one row we already committed; no reconcile/unwind runs on this pass. If the
        // node cannot re-serve a readable figure, or its block at this height has a different
        // hash, the UPDATE matches zero rows and the HOLD stands (fail-closed as before).
        const nb = await rpc.blockByHeight(top);
        let fresh = 0n;
        try { fresh = nb?.chainwork != null ? BigInt(String(nb.chainwork).trim()) : 0n; } catch { fresh = 0n; }
        if (nb && fresh > 0n) {
          await store().run("UPDATE blocks SET chainwork=? WHERE height=? AND hash=?",
            String(nb.chainwork).trim(), top, nb.hash);
          console.warn(`[indexer] HOLD(self-heal): rewrote unreadable stored chainwork at h=${top} from hash-matched node payload; next poll re-evaluates`);
        } else {
          console.warn(`[indexer] HOLD: own indexed chainwork at h=${top} is unreadable/unparseable (fail-closed); NOT reconciling/unwinding; manual recovery (or CSD_INDEX_WORK_GUARD=0 to override)`);
        }
        return { ...r, from: top + 1, to: top };
      }
      const nodeWork = (() => { try { return BigInt(String(nodeTip.chainwork ?? "0")); } catch { return 0n; } })();
      // HOLD when the node presents LESS work than we have indexed (regression), AND fail CLOSED when we
      // cannot read a valid node chainwork at all (nodeWork <= 0 while we have indexed work): a source we
      // cannot verify must never drive an unwind. Only advance when node work is a valid figure >= ours.
      if (ourWork > 0n && nodeWork < ourWork) {
        const why = nodeWork <= 0n ? "node chainwork missing/unparseable (fail-closed)" : "node behind on chainwork";
        console.warn(`[indexer] HOLD: ${why} (node h=${tip} w=${nodeWork} vs indexed h=${top} w=${ourWork}); NOT reconciling/unwinding; re-derives forward once the node presents valid, sufficient work`);
        return { ...r, from: top + 1, to: top };
      }
    }
  }

  // FIRST reconcile the tip window (catches an equal/lower-height reorg the forward scan can't).
  const reconciled = await reconcileTipWindow(tip);
  if (reconciled > 0) { r.reorgs++; r.reorgDepth = reconciled; }
  let from = (await indexedHeight()) + 1;
  if (from < CFG.scanFrom) from = CFG.scanFrom;
  r.from = from;
  if (tip < from) return { ...r, to: await indexedHeight() };

  for (let h = from; h <= tip; h++) {
    const blk = await rpc.blockByHeight(h);
    if (!blk) break; // gap; stop; next poll retries
    // reorg check (only matters once we have a stored predecessor)
    const ancestor = await findReorgAncestor(blk);
    if (ancestor === REORG_ABORT) break; // node withheld deeper blocks; retry next poll; never act on absence
    if (ancestor !== NO_REORG) {
      const prevIndexed = await indexedHeight();
      // Checkpoint-floor backstop (mirrors reconcileTipWindow): never hard-unwind below a buried SPV
      // checkpoint via the forward scan either. Stop this pass and retry; a real reorg does not cross it.
      if (ancestor < CFG.checkpointFloor && prevIndexed >= CFG.checkpointFloor) {
        console.warn(`[indexer] REFUSING forward-scan unwind to ${ancestor} (< SPV checkpoint floor ${CFG.checkpointFloor}); stopping this pass; node likely resyncing`);
        break;
      }
      await unwindAbove(ancestor);   // F11: tip pointer set to `ancestor` ATOMICALLY inside unwindAbove
      r.reorgs++; r.reorgDepth = Math.max(r.reorgDepth, prevIndexed - ancestor);
      bus.emitEvent({ kind: "reorg", ancestor, depth: prevIndexed - ancestor });
      h = ancestor; // resume scanning from ancestor+1
      continue;
    }
    let written: WrittenBlock;
    try {
      written = await writeBlock(blk, true);
    } catch (e) {
      if (!(e instanceof AuthorHoldError)) throw e;
      authorHold = e.hold;
      console.warn(`[indexer] HOLD: ${e.message}; not writing it or any block above it; retries next poll`);
      break;
    }
    authorHold = null;
    r.blocks++;
    emitBlockEvents(blk, tip, written);
  }
  return { ...r, to: await indexedHeight() };
}

// Emit streaming events only for blocks near the tip (don't flood the firehose during
// a from-genesis backfill). status is the block's depth when it is written, "confirmed" at finalDepth or deeper;
// the events are emitted that once, not again as the block deepens. A position in `repeats`
// (writeBlock) is a txid whose record event belongs to an earlier place, so it emits none here. An attestation's
// attester is the author writeBlock stored for it (null where it stored none).
function emitBlockEvents(blk: rpc.RpcBlock, tip: number, { repeats, authors }: WrittenBlock): void {
  if (tip - blk.height > CFG.finalDepth + 5) return;
  const status: "tentative" | "confirmed" = tip - blk.height >= CFG.finalDepth ? "confirmed" : "tentative";
  bus.emitEvent({ kind: "block", height: blk.height, hash: blk.hash, tx_count: blk.txs.length, status });
  blk.txs.forEach((t, pos) => {
    if (repeats.has(pos)) return;
    const ty = appType(t, pos === 0);
    if (ty === "Propose" && t.app) bus.emitEvent({ kind: "proposal", txid: t.txid, domain: String(t.app.domain ?? ""), height: blk.height, status });
    else if (ty === "Attest" && t.app) bus.emitEvent({ kind: "attestation", txid: t.txid, proposal_id: String(t.app.proposal_id ?? ""), attester: authors.get(pos) ?? null, height: blk.height, status });
  });
}
