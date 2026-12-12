// The locktime of key topic rows written without one (proposals.locktime NULL: a row an older release wrote), read from
// the node's block at the row's height. A row is filled only from a block whose hash is the one the index holds at that
// height, in one statement that checks it, so a reorganization between the read and the write fills nothing. The NULL
// rows are the state: a pass fills what it can and the next pass, or the next process, goes on from there. A pass reads
// at most FILL_HEIGHTS_MAX blocks, ends at the first block the node does not give or whose hash differs, and leaves
// unknown a row whose transaction the block does not hold with a u32 locktime; a process asks about such a row once.
import { KEY_RECORD_DOMAIN } from "@inversealtruism/csd-codec";
import { asWriter, store } from "./db.js";
import { txLocktime } from "./decode.js";
import * as rpc from "./rpc.js";

/** Blocks one pass reads at most. */
export const FILL_HEIGHTS_MAX = 32;

const HEIGHTS = "SELECT DISTINCT height FROM proposals WHERE domain = ? AND locktime IS NULL AND height > ? ORDER BY height LIMIT ?";
const ROWS = "SELECT txid FROM proposals WHERE domain = ? AND locktime IS NULL AND height = ?";
const FILL = "UPDATE proposals SET locktime = ? WHERE txid = ? AND height = ? AND locktime IS NULL " +
  "AND EXISTS (SELECT 1 FROM blocks WHERE height = ? AND hash = ?) RETURNING txid";
const UNKNOWN = "SELECT COUNT(*) AS n FROM proposals WHERE domain = ? AND locktime IS NULL";

// Heights at or below `after` were read by this process and left their unfilled rows unknown, while the index holds
// `afterHash` there; a new process, or another block at that height (a reorganization), starts again from the bottom.
let after = -1;
let afterHash: string | null = null;
// The key topic's rows of unknown locktime after this process's last pass; null before one.
let unknownRows: number | null = null;
/** How many key topic rows have no locktime, as this process's last pass counted them; null before a pass. */
export const keyLocktimesUnknown = (): number | null => unknownRows;

/** How many key topic rows have no locktime, read now. */
export async function keyLocktimeUnknownCount(): Promise<number> {
  return Number((await store().get<{ n: number | bigint }>(UNKNOWN, KEY_RECORD_DOMAIN))?.n ?? 0);
}

/** Fills the locktime of up to `max` heights' key topic rows that have none; how many it filled and how many are left
 *  without one. A busy node ends the pass; another failed node read ends it with the heights left for the next. */
export async function fillKeyLocktimes(max = FILL_HEIGHTS_MAX): Promise<{ filled: number; unknown: number }> {
  return await asWriter(async () => {
    let filled = 0;
    if (after >= 0 && (await store().get<{ hash: string }>("SELECT hash FROM blocks WHERE height = ?", after))?.hash !== afterHash) {
      after = -1;
      afterHash = null;
    }
    const heights = await store().all<{ height: number | bigint }>(HEIGHTS, KEY_RECORD_DOMAIN, after, max);
    for (const { height } of heights) {
      const h = Number(height);
      let block: rpc.RpcBlock | null;
      try { block = await rpc.blockByHeight(h); } catch (e) {
        if (e instanceof rpc.NodeBusyError) break;
        throw e;
      }
      const held = await store().get<{ hash: string }>("SELECT hash FROM blocks WHERE height = ?", h);
      if (!block || !held || block.hash !== held.hash) break;
      for (const { txid } of await store().all<{ txid: string }>(ROWS, KEY_RECORD_DOMAIN, h)) {
        const t = block.txs.find((x) => typeof x === "object" && x !== null && x.txid === txid);
        const locktime = t ? txLocktime(t) : null;
        if (locktime === null) continue;
        filled += (await store().all(FILL, locktime, txid, h, h, block.hash)).length;
      }
      after = h;
      afterHash = block.hash;
    }
    const unknown = await keyLocktimeUnknownCount();
    if (filled > 0 || unknown !== unknownRows) console.log(`[locktime] filled ${filled} key topic row(s); ${unknown} without a locktime`);
    unknownRows = unknown;
    return { filled, unknown };
  });
}

/** TEST ONLY: forget what this process read, as a new process would. */
export function resetLocktimeFillForTests(): void { after = -1; afterHash = null; unknownRows = null; }
