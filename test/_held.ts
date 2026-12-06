// Not a suite (the runner globs test/*.test.ts). The random walks write blocks of hostile shapes, and writeBlock refuses
// a whole block when one of its records spends at input 0 a coin the index does not hold (AuthorHoldError).
// writeDropping checks that the refused write left `rows()` as they were, drops that transaction and writes the block
// again. It imports src/ when called, so a suite sets its environment before.
import assert from "node:assert/strict";

/** Writes `b`, dropping each held transaction; returns how many it dropped. */
export async function writeDropping(b: { txs: { txid: string }[] }, rows: () => Promise<unknown>): Promise<number> {
  const { writeBlock, AuthorHoldError } = await import("../src/indexer.js");
  for (let dropped = 0; ; dropped++) {
    const before = await rows();
    try { await writeBlock(b as never); return dropped; } catch (e) {
      if (!(e instanceof AuthorHoldError)) throw e;
      assert.deepEqual(await rows(), before, `a held block changed rows (${e.message})`);
      b.txs = b.txs.filter((t, pos) => pos === 0 || t.txid !== e.hold.txid);
    }
  }
}
