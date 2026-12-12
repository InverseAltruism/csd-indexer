// Environment configuration for the standalone indexer. Everything is overridable
// so a third party can point it at their own node + paths and run an identical
// indexer (determinism is the audit; see the roadmap's honest limits).
import { readFileSync } from "node:fs";
import { KEY_RECORDS_FROM, PQ_HEIGHT } from "@inversealtruism/csd-codec";
import { applyKeyRecords, emptyKeyRecordState, type KeyRecordRules } from "@inversealtruism/csd-light";

// The unwind floor when neither CSD_INDEX_CHECKPOINT_FLOOR nor CSD_INDEX_CHECKPOINT_FILE gives one. Declared before
// CFG, which reads it while this module initializes.
export const CHECKPOINT_FLOOR_DEFAULT = 38142;

export const CFG = {
  // Node RPC (the source of truth). 8789 = the node itself. 8790 is the miner's RPC: never default to it.
  rpc: env("CSD_RPC", "http://127.0.0.1:8789"),
  // RPC failover backends: read the healthiest (reachable, highest cumulative chainwork) of these each
  // sync cycle, so a node that falls behind (db-loss resync / lag) does not stall the projection; it
  // reads the on-host miner (:8790) or standby (:8795) instead. Primary is rpcBackends[0]. Override with
  // a comma list in CSD_RPC_BACKENDS. max-chainwork selection with stickiness (a returning primary takes the
  // feed back only once the active backend falls behind it) is in rpc.ts, and it composes with the reorg
  // chainwork guard: this picks the most-caught-up source, the guard HOLDS only when EVERY source is behind
  // our indexed tip.
  rpcBackends: backendList(),
  // sqlite file. node:sqlite (built into Node 22); no native dep, no build step.
  db: env("CSD_INDEX_DB", "./csd-index.db"),
  // Postgres connection string. When set, the indexer uses Postgres INSTEAD of sqlite:
  // the scale path: node:sqlite is synchronous (every query blocks the event loop), so
  // concurrent API readers serialize; a pg pool keeps reads flowing during block writes.
  // e.g. CSD_INDEX_PG=postgres://csd:***@127.0.0.1:5432/csd_index
  pg: env("CSD_INDEX_PG", ""),
  // Postgres schema (namespace) for all tables; lets several indexers share one database.
  pgSchema: pgSchema(),
  // Postgres pool size for the readers; the block writer has one more connection of its own (db.ts writer()).
  pgPoolSize: num("CSD_INDEX_PG_POOL", 10),
  // HTTP bind for the REST + streaming API (8789 node, 8790 miner, 7777 cairn).
  listen: env("CSD_INDEX_LISTEN", "127.0.0.1:8793"),
  // First height to index. Genesis is 0; raise it to skip pre-CSD history if desired.
  scanFrom: num("CSD_INDEX_FROM", 0),
  // The depth at which an event is "confirmed" and the tip window the reorg check reads first; a reorg deeper than
  // this is still followed, down to the checkpoint floor.
  finalDepth: num("CSD_CONFIRMATIONS_FINAL", 6),
  // Blocks at/under this depth are "confirmed" for display; the tip stays tentative.
  // NOTE (audit dead-key): currently UNCONSULTED; the API derives finality from `finalDepth`
  // and per-event tentative/confirmed status. Kept (not removed) to preserve the env surface for
  // a future display tier; reading the env var here is harmless. Do not assume it gates anything.
  displayDepth: num("CSD_CONFIRMATIONS_DISPLAY", 3),
  // Blocks per persisted scan chunk.
  // NOTE (audit dead-key): currently UNCONSULTED; the indexer loop walks block-by-block, so this
  // knob does not change behavior. Kept to preserve the env surface; do not assume it tunes batching.
  batch: num("CSD_INDEX_BATCH", 200),
  // Poll interval (seconds) for the continuous indexer loop.
  pollSecs: num("CSD_INDEX_POLL", 15),
  // Wall-clock seconds since the tip block's timestamp before /health reports stale=true.
  // A healthy chain rarely goes this long without a block (target spacing is 120s); a stale
  // flag tells a load balancer / failover client NOT to route value actions here. The raw
  // seconds_since_tip is always exposed so a consumer can apply its own threshold.
  staleSecs: num("CSD_STALE_SECS", 600),
  // Never hard-unwind the index below this height. The operator sets it to the newest SPV checkpoint the clients
  // it serves have shipped: no honest reorg crosses a buried checkpoint, so a "reorg" that would unwind below it
  // is a node tip-regression (db-loss / resync), not consensus moving. The primary defense is the chainwork
  // regression guard in the sync loop; this floor is the backstop. CSD_INDEX_CHECKPOINT_FLOOR when a positive
  // number; else the number in the file CSD_INDEX_CHECKPOINT_FILE names, when set (an operator keeps one checkpoint
  // file that every restart reads); else CHECKPOINT_FLOOR_DEFAULT, a height buried far below any honest reorg. An
  // empty, zero, negative or non-numeric floor and an unusable file both fall through, so no typo disables the floor.
  checkpointFloor: num("CSD_INDEX_CHECKPOINT_FLOOR", 0) || checkpointFileFloor(env("CSD_INDEX_CHECKPOINT_FILE", "")),
  // Kill switch for the chainwork regression guard. Default on. If the guard ever wrongly HOLDs (e.g. a
  // backend served an inflated chainwork that poisoned our stored tip work), set CSD_INDEX_WORK_GUARD=0
  // to let the indexer advance again without a code change, then fix the source.
  workGuard: (process.env.CSD_INDEX_WORK_GUARD ?? "1") !== "0",
  // Timeout (ms) of the node's state reads (/block/height, /key); /tip and /rules wait 5 s or this when shorter
  // (rpc.ts tipTimeoutMs). A backend that answers /tip fast but then STALLS on /block would otherwise wedge the serial
  // sync loop forever (L9). Generous by default (>= a slow-but-honest block response) so it never fires on the healthy
  // path; it only unblocks a genuinely hung backend so the next poll can retry (and failover can move).
  // Above upstream's 20 s settle wait: such a node holds a state read (/block/height, /key) up to 20 s while it applies
  // blocks, then answers or says busy, and a shorter timeout gave up before either.
  rpcTimeoutMs: num("CSD_RPC_TIMEOUT", 25_000),
  // ROUTE-1 F6 plausibility gate (rpc.ts selectBackend). A backend claiming to out-work/out-height the
  // trust anchor must not only serve a self-referential PoW-valid tip header (ROUTE-1) but also be
  // PLAUSIBLE against the indexer's OWN stored headers, so a co-located backend presenting a
  // real MIN-DIFFICULTY header (target = POW_LIMIT) while claiming huge chainwork/height cannot capture the
  // feed. Two anchored bounds, both derived ONLY from the local blocks table (never the live primary, so a
  // genuinely-ahead honest secondary still wins when the primary is stale):
  //   * DELTA CAP: reject a contender claiming height > localTip + maxAheadBlocks. A contender cannot
  //     plausibly be arbitrarily far beyond the local stored tip, and this bounds the LWMA drift
  //     window below. 128 is generous for steady-state (the indexer polls every ~15s and stays at the tip).
  maxAheadBlocks: num("CSD_RPC_MAX_AHEAD", 128),
  //   * LWMA EASE FACTOR: reject a contender whose declared tip target (from its bits) is EASIER than the
  //     honest expected local target (csd-light expectedBitsFromWindow over the local window) times this
  //     factor. Conservatively generous, erring toward ALLOWING honest contenders: honest LWMA difficulty
  //     drifts only a small factor over <= maxAheadBlocks in normal operation, while a POW_LIMIT forgery is
  //     ~1.25e7x easier than mainnet difficulty (measured), so 16x catches the forgery with ~6 orders of
  //     magnitude of margin. Honest drift reaches 16x only after a long run of blocks at LWMA's solve-time
  //     clamp, and a contender's tip that much easier is then refused as a forgery would be (the selection
  //     compares the tip with the stored window, across every block between them). Degrades gracefully at min
  //     difficulty: when the honest expected target is already at/near POW_LIMIT, the threshold saturates at POW_LIMIT so a
  //     min-diff contender passes the LWMA test (min-diff IS honest there) and only the delta cap applies.
  maxEaseFactor: num("CSD_RPC_MAX_EASE", 16),
  // ROUTE-1 F6 kill switch: CSD_RPC_ROUTE_PLAUSIBILITY=0 turns the plausibility gate off. Default on.
  routePlausibility: (process.env.CSD_RPC_ROUTE_PLAUSIBILITY ?? "1") !== "0",
  // Cycles ACTIVE may stay below the best chainwork before rpc.ts forces a switch (work-escape).
  workEscapeCycles: num("CSD_RPC_WORK_ESCAPE", 20),
  // Timeout (ms) on the one tip-header fetch for a backend that claims to out-work the trust anchor.
  powVerifyTimeoutMs: num("CSD_RPC_POW_TIMEOUT", 5000),
  // Chain target block spacing (s) for the wall-clock-aware route delta cap; never used for consensus.
  routeBlockSecs: Math.max(1, num("CSD_RPC_BLOCK_SECS", 120)),
  // Streaming bounds (stream.ts): SSE and WS connection caps, subscription keys per WS client and
  // category, and the outbound buffer in bytes per SSE or WS connection (the env name predates WS's use of it).
  maxSse: num("CSD_INDEX_MAX_SSE", 500),
  maxWs: num("CSD_INDEX_MAX_WS", 500),
  maxSubKeys: num("CSD_INDEX_MAX_SUB", 1000),
  maxStreamBuffer: num("CSD_INDEX_MAX_SSE_BUFFER", 4 * 1024 * 1024),
  // K and H of the key map (src/keys.ts): CSD_KEY_RECORDS_FROM, the height key records count from, and CSD_PQ_HEIGHT,
  // the fork height, each csd-codec's KEY_RECORDS_FROM or PQ_HEIGHT while unset or empty; with K null no record counts.
  // Unlike the knobs above, a value that is not a height, a setting that differs from a height the codec names, or a
  // pair no node build can have, stops the start: a typo read as "unset" would bind nobody.
  keyRules: keyRules(),
  // Seconds between two runs of the comparison with the node's /key (src/keycheck.ts), in the `run` loop.
  keyCheckSecs: num("CSD_KEY_CHECK_SECS", 600),
  // Addresses with a proposal in the key topic one run compares at most: half the newest by their last record, half a slice of the
  // rest in address order that moves on each run; the random sample of addresses without a record comes on top. At
  // least 2, so each half has one; a smaller or fractional value below 2 takes the default.
  keyCheckMax: wholeAtLeast(num("CSD_KEY_CHECK_MAX", 256), 2, 256),
  // Milliseconds one run may take, the node's reads included; past it the run reports what it compared. The default is
  // a quarter of the 120 s block interval.
  keyCheckBudgetMs: num("CSD_KEY_CHECK_BUDGET_MS", 30_000),
};

export function host(): string { return CFG.listen.split(":")[0] || "127.0.0.1"; }
export function port(): number { return Number(CFG.listen.split(":")[1] || 8793); }

/** The floor from CSD_INDEX_CHECKPOINT_FILE: unset or empty is the built-in floor, silently. */
function checkpointFileFloor(file: string): number { return file ? checkpointFromFile(file) : CHECKPOINT_FLOOR_DEFAULT; }
/** The positive number in `file`, else the built-in floor (file absent, unreadable, empty or not a positive number),
 *  with one warning naming the path, so a wrong path shows in the log; /health then reports the built-in floor. */
export function checkpointFromFile(file: string): number {
  try { const v = Number(readFileSync(file, "utf8").trim()); if (Number.isFinite(v) && v > 0) return v; checkpointFileUnusable(file, "not a positive number"); } catch (e) { checkpointFileUnusable(file, (e as NodeJS.ErrnoException).code ?? String(e)); }
  return CHECKPOINT_FLOOR_DEFAULT;
}
function checkpointFileUnusable(file: string, why: string): void {
  console.warn(`[config] CSD_INDEX_CHECKPOINT_FILE ${file}: ${why}; checkpoint floor is the built-in ${CHECKPOINT_FLOOR_DEFAULT}`);
}
function env(k: string, d: string): string { return process.env[k] ?? d; }
/** `v` rounded down when that is at least `min`, else the default `d`. */
function wholeAtLeast(v: number, min: number, d: number): number { return Math.floor(v) >= min ? Math.floor(v) : d; }
/** A height setting: null when unset or empty, else its decimal digits as a safe integer; anything else throws. */
function heightOrNull(k: string): number | null {
  const raw = (process.env[k] ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`[config] ${k}=${JSON.stringify(raw)} is not a block height`);
  return n;
}
/** CSD_INDEX_PG_SCHEMA's letters, digits and underscores (`public` when unset); throws when that leaves no name, or one
 *  that starts with a digit, which Postgres would not take unquoted. */
function pgSchema(): string {
  const raw = env("CSD_INDEX_PG_SCHEMA", "public");
  const safe = raw.replace(/[^a-zA-Z0-9_]/g, "");
  if (!/^[a-zA-Z_]/.test(safe)) throw new Error(`[config] CSD_INDEX_PG_SCHEMA=${JSON.stringify(raw)} gives no schema name (letters, digits and underscores, not starting with a digit)`);
  return safe;
}
/** K and H, checked as csd-light's fold checks them (a named K above 0, H only with K, K at most H). */
function keyRules(): KeyRecordRules {
  return keyRulesFrom(
    { keyRecordsFrom: heightOrNull("CSD_KEY_RECORDS_FROM"), pqHeight: heightOrNull("CSD_PQ_HEIGHT") },
    { keyRecordsFrom: KEY_RECORDS_FROM, pqHeight: PQ_HEIGHT },
  );
}
/** The settings' K and H, each taken from csd-codec's (`codec`) when unset; a setting that differs from a named codec
 *  value throws. Then the fold's own check. Exported for test/config-key-rules.test.ts. */
export function keyRulesFrom(set: KeyRecordRules, codec: KeyRecordRules): KeyRecordRules {
  const pick = (name: string, s: number | null, c: number | null): number | null => {
    if (s !== null && c !== null && s !== c) throw new Error(`[config] ${name}=${s} differs from ${c}, the height the pinned csd-codec names`);
    return s ?? c;
  };
  const rules = {
    keyRecordsFrom: pick("CSD_KEY_RECORDS_FROM", set.keyRecordsFrom, codec.keyRecordsFrom),
    pqHeight: pick("CSD_PQ_HEIGHT", set.pqHeight, codec.pqHeight),
  };
  try { applyKeyRecords(emptyKeyRecordState(), [], rules); } catch (e) {
    throw new Error(`[config] CSD_KEY_RECORDS_FROM=${rules.keyRecordsFrom ?? ""} CSD_PQ_HEIGHT=${rules.pqHeight ?? ""}: ${(e as Error).message}`);
  }
  return rules;
}
// Only a POSITIVE finite number is a usable knob value: anything else means "unset" and takes the default, so a
// typo cannot turn a guard off quietly (CSD_INDEX_CHECKPOINT_FLOOR=-1 would disable the unwind floor, as
// `converged < -1` never fires). test/config-knob-positive.test.ts.
function num(k: string, d: number): number { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; }
// Failover backend list: explicit CSD_RPC_BACKENDS (comma list) wins; else the primary CSD_RPC plus the
// on-host miner + standby RPCs (deduped). Primary stays first so it is preferred on a chainwork tie.
function backendList(): string[] {
  const raw = process.env.CSD_RPC_BACKENDS;
  if (raw) return raw.split(",").map((s) => s.trim()).filter(Boolean);
  const prim = env("CSD_RPC", "http://127.0.0.1:8789");
  // Only auto-append OUR on-host miner + standby when running against OUR default node. A custom CSD_RPC
  // (a third party, or a test mock) gets NO implicit extra backends; otherwise it would silently poll
  // 127.0.0.1:8790/8795, which is both wrong for third parties and lethal in tests (they would read the
  // live chain instead of their mock). Set CSD_RPC_BACKENDS explicitly to opt a custom setup into failover.
  if (prim !== "http://127.0.0.1:8789") return [prim];
  return [prim, "http://127.0.0.1:8790", "http://127.0.0.1:8795"];
}
