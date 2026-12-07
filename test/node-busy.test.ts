// A node that answers a state read with 503 "busy" (upstream's settle wait on any state route, no code; the load shed
// or failed task of a chain walk, SCAN_BUSY or SCAN_TASK_FAILED) is asked again at the next poll: the pass ends at the
// read it refused, writes nothing from it, and reports what it wrote before. Before, a busy answer was a block the node
// does not have, and the tip window's walk went on asking the busy node for every height of the window. A 503 that is
// no busy answer is still absence. The blocks here carry upstream's header fields `switch_on_ready` and
// `switch_on_lacks` and a coinbase's `script_sig_text`, which the indexer ignores.
// A busy /tip ends the pass as busy too, and a /tip read waits 5 s, the selection probe's timeout, not the state reads' 25 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { listenLocal } from "./_server.js";

const id = (tag: string) => "0x" + createHash("sha256").update(tag).digest("hex");
type B = { hash: string; height: number; chainwork: string; header: Record<string, unknown>; txs: object[] };
function chain(n: number): B[] {
  const out: B[] = [];
  for (let h = 0, prev = "0x" + "00".repeat(32); h < n; h++) {
    const b = { hash: id(`busy-${h}`), height: h, chainwork: String((h + 1) * 1000),
      header: { bits: 0x1e00ffff, merkle: id(`busy-mk-${h}`), nonce: 0, prev, time: 1_700_000_000 + h * 120, version: 1,
        switch_on_ready: false, switch_on_lacks: "header version is 1, and from the switch-on height it must be 2" },
      txs: [{ txid: id(`busy-cb-${h}`), inputs: [{ prev_txid: "0x" + "00".repeat(32), vout: 4294967295, script_sig: "00", script_sig_text: "pool" }],
        outputs: [{ script_pubkey: "0x" + "a1".repeat(20), value: 50 }] }] };
    out.push(b); prev = b.hash;
  }
  return out;
}
const SETTLE = { ok: false, err: "busy: blocks are being applied, try again in a moment" };
const SHED = { ok: false, code: "SCAN_BUSY", err: "too many chain scans in flight; this is a load shed, not a statement about the height", retry_after_secs: 2 };
const TASK = { ok: false, code: "SCAN_TASK_FAILED", err: "height walk did not complete", retry_after_secs: 2 };
const NULL_CODE = { ok: false, code: null, err: "busy: blocks are being applied, try again in a moment" };

const ALL = chain(40);
let TIP = 19;                                   // the node's tip height
// An answer the node gives instead of its own: a status and a JSON body, or `raw` text as the body.
type Over = { status: number; body?: unknown; raw?: string };
let ANSWER: (h: number) => Over | null = () => null;   // null: the block
// The n-th /tip read of a pass (the selection's probe is the first): null answers the tip, "hang" never answers.
let TIP_ANSWER: (n: number) => Over | "hang" | null = () => null;
let reads = 0, tipReads = 0;
const node = await listenLocal((req, res) => {
  res.setHeader("content-type", "application/json");
  const t = ALL[TIP]!;
  if (req.url === "/tip") {
    const o = TIP_ANSWER(++tipReads);
    if (o === "hang") return;
    if (o) { res.statusCode = o.status; return res.end(o.raw ?? JSON.stringify(o.body)); }
    return res.end(JSON.stringify({ ok: true, tip: t.hash, height: t.height, chainwork: t.chainwork }));
  }
  const m = /^\/block\/height\/(\d+)$/.exec(req.url ?? ""), h = m ? Number(m[1]) : -1;
  reads++;
  const o = ANSWER(h);
  if (o) { res.statusCode = o.status; return res.end(o.raw ?? JSON.stringify(o.body)); }
  const b = h <= TIP ? ALL[h] : undefined;
  if (!b) { res.statusCode = 404; return res.end("{}"); }
  res.end(JSON.stringify({ ok: true, ...b }));
});
process.env.CSD_RPC = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
process.env.CSD_RPC_BACKENDS = process.env.CSD_RPC;
process.env.CSD_INDEX_DB = tmpDb("node-busy");
process.env.CSD_INDEX_PG_SCHEMA = "t_node_busy";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_CONFIRMATIONS_FINAL = "6";
delete process.env.CSD_RPC_TIMEOUT;
const { CFG } = await import("../src/config.js");
const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
await resetStoreForTests();
test.after(async () => { node.close(); await closeDb(); });
const hashAt = async (h: number) => (await store().get<{ hash: string }>("SELECT hash FROM blocks WHERE height=?", h))?.hash ?? null;

test("HAPPY PATH: blocks in upstream's shape (switch_on_ready, switch_on_lacks, script_sig_text) are written as before", async () => {
  const r = await syncOnce();
  assert.equal(r.blocks, 20);
  assert.equal(await indexedHeight(), 19);
  assert.equal(await hashAt(19), ALL[19]!.hash);
  const cols = (await store().all<Record<string, unknown>>("SELECT * FROM blocks WHERE height=19")).map((row) => Object.keys(row).sort());
  assert.deepEqual(cols, [["bits", "chainwork", "hash", "height", "merkle", "nonce", "orphaned", "prev", "time", "tx_count", "version"]], "no new column");
});

test("a busy answer ends the pass at the first read: one read, nothing written, the next poll indexes", async () => {
  for (const [name, body] of [["settle wait", SETTLE], ["load shed", SHED], ["failed task", TASK], ["code null", NULL_CODE]] as const) {
    TIP = await indexedHeight() + 1;
    ANSWER = () => ({ status: 503, body });
    reads = 0;
    const r = await syncOnce();
    assert.equal(reads, 1, `${name}: reads in the pass (the tip window's walk asked the busy node for every height)`);
    assert.equal(r.blocks, 0, name);
    assert.equal(r.to, TIP - 1, name);
    assert.equal(await indexedHeight(), TIP - 1, name);
    ANSWER = () => null;
    const next = await syncOnce();
    assert.equal(next.blocks, 1, `${name}: the next poll asks again and writes`);
    assert.equal(await hashAt(TIP), ALL[TIP]!.hash, name);
  }
});

test("a busy answer after blocks were written: the pass reports them and ends there", async () => {
  const top = await indexedHeight();
  TIP = top + 5;
  ANSWER = (h) => (h > top + 2 ? { status: 503, body: SETTLE } : null);
  const r = await syncOnce();
  assert.equal(r.blocks, 2);
  assert.equal(r.to, top + 2);
  assert.equal(r.tip, TIP);
  ANSWER = () => null;
  assert.equal((await syncOnce()).blocks, 3);
  assert.equal(await indexedHeight(), TIP);
});

test("a 503 that is no busy answer is absence: the tip window's walk goes on, as before", async () => {
  const html: Over = { status: 503, raw: "<html><body>503 Service Unavailable</body></html>" };
  for (const o of [{ status: 503, body: {} }, { status: 503, body: { ok: false, code: "SCAN_HORIZON", err: "older than the scan horizon" } }, html]) {
    TIP = await indexedHeight() + 1;
    ANSWER = () => o;
    reads = 0;
    const r = await syncOnce();
    assert.ok(reads > 1, `reads in the pass: ${reads}`);
    assert.equal(r.blocks, 0);
    ANSWER = () => null;
    await syncOnce();
  }
});

test("the read timeout outlasts upstream's 20 s settle wait, so a settling node's answer is not given up on", () => {
  assert.ok(CFG.rpcTimeoutMs > 20_000, String(CFG.rpcTimeoutMs));
});

test("a busy answer after the tip window found a block that is not the index's: the pass ends there and unwinds nothing", async () => {
  const top = await indexedHeight();
  TIP = top;
  const other = { ...ALL[top]!, hash: id(`busy-other-${top}`) };
  ANSWER = (h) => (h === top ? { status: 200, body: { ok: true, ...other } } : { status: 503, body: SETTLE });
  reads = 0;
  const r = await syncOnce();
  assert.equal(reads, 2, "the differing block, then the busy read; the walk asked no further");
  assert.equal(r.reorgs, 0);
  assert.equal(await indexedHeight(), top);
  assert.equal(await hashAt(top), ALL[top]!.hash, "the index's block stays");
  ANSWER = () => null;
  assert.equal((await syncOnce()).reorgs, 0, "HAPPY PATH: the node answers its own block again, nothing to unwind");
});

test("a busy /tip ends the pass as busy, not as an unreachable node", async () => {
  TIP = await indexedHeight() + 1;
  for (const first of [2, 3]) {        // the reachability read, then the tip read of the pass
    TIP_ANSWER = (n) => (n >= first ? { status: 503, body: SETTLE } : null);
    tipReads = 0;
    const r = await syncOnce();
    assert.equal(r.blocks, 0, `busy from /tip read ${first}`);
    assert.equal(await indexedHeight(), TIP - 1);
  }
  TIP_ANSWER = () => null;
  assert.equal((await syncOnce()).blocks, 1, "HAPPY PATH: the next poll indexes");
});

test("a /tip that hangs is given up on at the probe's 5 s, not at the state reads' timeout", async () => {
  assert.equal(CFG.rpcTimeoutMs, 25_000);
  for (const n of [2, 3]) {            // the reachability read, then the tip read of the pass
    TIP_ANSWER = (k) => (k === n ? "hang" : null);
    tipReads = 0;
    const t0 = Date.now();
    await assert.rejects(syncOnce());
    const took = Date.now() - t0;
    assert.ok(took >= 4_500 && took < 10_000, `/tip read ${n}: the pass ended after ${took} ms`);
  }
  TIP_ANSWER = () => null;
});
