// What one run of the key check costs (src/keycheck.ts), with CSD_KEY_CHECK_MAX=6 and CSD_KEY_CHECK_BUDGET_MS=800:
// - a run asks about at most 6 addresses with a key record: the 3 with the newest record and 3 of the rest in address
//   order after a cursor, asked slice, newest and sample in turn, the list that leads moving on each run; the cursor
//   starts at a random address and moves on by what the node answered, so every author is reached, also when every
//   run is cut short, and a node that answers one read per run still gets each list asked first in turn;
// - it stops at the budget and reports what it compared; a run that compared nothing leaves the last comparison;
// - the sync loop starts a run and does not wait on it, however long its store reads take;
// - the sample is drawn from addresses with no key record: an author the run did not choose has a binding it did not
//   fold.
// - a 503 whose body is cut off by the budget's timeout ends the run at the budget, as a read that times out does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { spyStore } from "./_store-spy.js";

let CHAIN: Blk[] = [];
let DELAY_MS = 0, HANG = false;
let WRONG: string | null = null;   // an address the node binds otherwise
let STALL_AFTER = Infinity;   // /key reads past this many answer 503 and never finish the body
let ON_KEY: (() => void) | null = null;   // runs as the node gets a /key read
const asked: string[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
const node = await mockNode(() => CHAIN, async (url) => {
  if (url === "/rules") return { status: 200, body: { ok: true, switch_on_height: 50, key_records_from: 2 } };
  const m = /^\/key\/(0x[0-9a-f]{40})$/.exec(url);
  if (!m) return undefined;
  asked.push(m[1]!);
  ON_KEY?.();
  if (asked.length > STALL_AFTER) return { status: 503, body: { ok: false, err: "busy" }, stallBody: true };
  if (HANG) await sleep(60_000);
  if (DELAY_MS) await sleep(DELAY_MS);
  const t = CHAIN[CHAIN.length - 1]!;
  const key = m[1] === WRONG ? { commitment: id("not the index's"), txid: id("not the index's tx"), height: 3 } : BOUND.get(m[1]!) ?? null;
  return { status: 200, body: { ok: true, address: m[1], tip: t.hash, tip_height: t.height, key_records_from: 2, key, pending: null } };
});
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-check-budget");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_check_budget";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "2";
process.env.CSD_PQ_HEIGHT = "50";
process.env.CSD_KEY_CHECK_MAX = "6";
process.env.CSD_KEY_CHECK_BUDGET_MS = "800";

const { syncOnce } = await import("../src/indexer.js");
const { store, resetStoreForTests, closeDb } = await import("../src/db.js");
const { checkKeysOnce, currentKeyCheck, keyCheckCursor, startKeyCheckWhenDue } = await import("../src/keycheck.js");
await resetStoreForTests();
test.after(async () => { node.close(); await closeDb(); });

// 20 authors: author i's one record is at height i + 1, so every author but the first (below K) is bound, as the node
// answers.
const AUTHORS = Array.from({ length: 20 }, (_, i) => "0x" + (i + 16).toString(16).padStart(2, "0").repeat(20));
const genesis: Tx = { txid: id("kb-genesis"), inputs: [], outputs: AUTHORS.map((a) => ({ script_pubkey: a, value: 1000 })) };
const blocks: Blk[] = [block(null, "kb0", [genesis])];
AUTHORS.forEach((a, i) => {
  const rec: Tx = {
    txid: id(`kb-rec-${i}`), inputs: [{ prev_txid: genesis.txid, vout: i }], outputs: [{ script_pubkey: a, value: 1 }],
    locktime: 2, app: { type: "Propose", domain: "csd.key", payload_hash: id(`kb-key-${i}`), uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
  };
  blocks.push(block(blocks[blocks.length - 1]!, `kb${i + 1}`, [{ txid: id(`kb-cb-${i}`), inputs: [], outputs: [{ script_pubkey: a, value: 50 }] }, rec]));
});
const BOUND = new Map(AUTHORS.slice(1).map((a, j) => [a, { commitment: id(`kb-key-${j + 1}`), txid: id(`kb-rec-${j + 1}`), height: j + 2 }]));
const newest = AUTHORS.slice(-3).reverse();
const others = [...AUTHORS.slice(0, -3)].sort();
/** The next `n` of the others after `cursor` in address order, from the first again at the end. */
const after = (cursor: string, n: number) => [...others.filter((a) => a > cursor), ...others.filter((a) => a <= cursor)].slice(0, n);

test("HAPPY PATH: from a random cursor, a run asks slice and newest in turn, 6 authors, and compares them all", async () => {
  CHAIN = blocks;
  await syncOnce();
  const c0 = keyCheckCursor();
  assert.match(c0, /^0x[0-9a-f]{40}$/, "a start's cursor is an address, not the first one");
  asked.length = 0;
  await checkKeysOnce();
  const kc = currentKeyCheck()!;
  assert.equal(kc.skipped, null);
  assert.equal(kc.compared!.authors_total, 20);
  assert.equal(kc.compared!.budget_spent, false);
  assert.deepEqual(kc.compared!.disagreements, []);
  // Every address of the index is an author here, so the sample (addresses with no key record) is empty.
  assert.equal(kc.compared!.selected, 6);
  assert.equal(kc.compared!.checked, 6);
  const slice = after(c0, 3);
  assert.deepEqual(asked, [slice[0], newest[0], slice[1], newest[1], slice[2], newest[2]]);
  assert.equal(keyCheckCursor(), slice[2], "the cursor moves to the last slice address the node answered");
});

test("two starts begin at different random cursors", () => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CSD_")) e[k] = v;
  const probe = () => spawnSync("node_modules/.bin/tsx", ["--input-type=module", "-e",
    'const { keyCheckCursor } = await import("./src/keycheck.ts"); console.log(keyCheckCursor());'], { env: e, encoding: "utf8" });
  const [a, b] = [probe(), probe()];
  assert.equal(a.status, 0, a.stderr);
  const [x, y] = [a.stdout.trim().split("\n").pop()!, b.stdout.trim().split("\n").pop()!];
  assert.match(x, /^0x[0-9a-f]{40}$/);
  assert.match(y, /^0x[0-9a-f]{40}$/);
  assert.notEqual(x, y);
});

test("the slice moves on each run and comes round again, so every author is reached", async () => {
  const seen = new Set<string>(asked);
  for (let run = 0; run < 6; run++) {
    asked.length = 0;
    await checkKeysOnce();
    assert.equal(currentKeyCheck()!.compared!.selected, 6);
    assert.deepEqual(asked.filter((a) => newest.includes(a)), newest);
    for (const a of asked) seen.add(a);
  }
  assert.deepEqual([...seen].sort(), [...AUTHORS].sort(), "every author asked about within seven runs of 6");
});

test("a slow node: each run stops at the budget, the next goes on from there, and every author is reached", async () => {
  DELAY_MS = 150;
  try {
    const seen = new Set<string>();
    let prevCursor = keyCheckCursor();
    for (let run = 0; run < 14; run++) {
      asked.length = 0;
      const t0 = Date.now();
      await checkKeysOnce();
      const took = Date.now() - t0;
      const kc = currentKeyCheck()!;
      assert.equal(kc.skipped, null, String(kc.skipped));
      assert.equal(kc.compared!.budget_spent, true, `run ${run}`);
      assert.ok(kc.compared!.checked < kc.compared!.selected, `${kc.compared!.checked} of ${kc.compared!.selected}`);
      assert.ok(took < 800 + 400, `the run took ${took} ms against a budget of 800`);
      assert.equal(asked.find((a) => !newest.includes(a)), after(prevCursor, 1)[0], `run ${run}'s slice begins after where the run before stopped`);
      assert.notEqual(keyCheckCursor(), prevCursor, `run ${run} moved the cursor`);
      prevCursor = keyCheckCursor();
      for (const a of asked) seen.add(a);
      if (seen.size === AUTHORS.length) break;
    }
    assert.deepEqual([...seen].sort(), [...AUTHORS].sort(), "every author asked about while every run is cut short");
  } finally { DELAY_MS = 0; }
});

test("a node that answers one read per run: the list asked first moves on, so the newest authors are compared too", async () => {
  // 350 ms per read against 600 ms of budget before the reserve: the first read is answered, the second is cut off.
  DELAY_MS = 350;
  try {
    const first: string[] = [];
    for (let run = 0; run < 3; run++) {
      asked.length = 0;
      await checkKeysOnce();
      const kc = currentKeyCheck()!;
      assert.equal(kc.skipped, null, String(kc.skipped));
      assert.equal(kc.compared!.checked, 1, `run ${run} compared ${kc.compared!.checked}`);
      first.push(asked[0]!);
    }
    assert.ok(first.some((a) => newest.includes(a)), "a newest author was compared");
    assert.ok(first.some((a) => !newest.includes(a)), "a slice author was compared");
  } finally { DELAY_MS = 0; }
});

test("a run that compares nothing leaves the last comparison, a real disagreement included", async () => {
  WRONG = after(keyCheckCursor(), 1)[0]!;
  try {
    await checkKeysOnce();
    const real = currentKeyCheck()!.compared!;
    assert.equal(real.disagreement_count, 1, "the node binds one chosen author otherwise");
    HANG = true;
    // The clock is set back a minute while the read waits, so the run's clock is still inside the budget when the read
    // times out: what ends the budget is the read's own timeout, which the budget capped, not the clock read after it.
    const realNow = Date.now;
    ON_KEY = () => { Date.now = () => realNow() - 60_000; };
    const t0 = realNow();
    try { await checkKeysOnce(); } finally { Date.now = realNow; ON_KEY = null; }
    const took = Date.now() - t0;
    const kc = currentKeyCheck()!;
    assert.ok(took < 800 + 400, `the run took ${took} ms against a budget of 800`);
    assert.match(String(kc.skipped), /budget was spent before any address was compared/);
    assert.deepEqual(kc.compared, real, "the disagreement is still in /health");
  } finally { HANG = false; WRONG = null; }
});

test("the sync loop starts a run and does not wait on it, however slow its store reads", async () => {
  // Each read of the run's author count waits 1.5 s, longer than the whole budget.
  const undo = spyStore(store(), async (_m, args, real) => {
    if (String(args[0]).includes("COUNT(DISTINCT proposer)")) await sleep(1500);
    return real(...args);
  });
  try {
    const t0 = Date.now();
    const run = startKeyCheckWhenDue(Date.now() + 1e12);
    const returned = Date.now() - t0;
    assert.ok(run, "a run started");
    assert.ok(returned < 50, `the loop waited ${returned} ms`);
    assert.equal(startKeyCheckWhenDue(Date.now() + 2e12), null, "no second run while one runs");
    await run;
    assert.match(String(currentKeyCheck()!.skipped), /budget was spent before the node was asked/);
  } finally { undo(); }
  const next = startKeyCheckWhenDue(Date.now() + 3e12);
  assert.ok(next, "HAPPY PATH: the next run starts once the last has ended");
  await next;
  assert.equal(currentKeyCheck()!.skipped, null, "and compares");
});

test("once the budget is spent the run asks the node about no further address, however fast it answers", async () => {
  // While the node answers the first read at once, the clock moves to 700 ms into the 800 ms budget: past what the
  // loop may use (the budget less a 200 ms reserve), inside the reserve for the last /tip. A read asked after that would
  // get a timeout of 1 ms, which a node on the same host can meet.
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  try {
    asked.length = 0;
    const t0 = realNow();
    ON_KEY = () => { if (shift === 0) shift = t0 + 700 - realNow(); };
    await checkKeysOnce();
  } finally { Date.now = realNow; ON_KEY = null; }
  const kc = currentKeyCheck()!;
  assert.equal(asked.length, 1, `asked ${asked.length} addresses`);
  assert.equal(kc.skipped, null);
  assert.equal(kc.compared!.checked, 1);
  assert.equal(kc.compared!.budget_spent, true);
});

test("a 503 whose body the budget's timeout cuts off ends the run at the budget, with what it compared", async () => {
  asked.length = 0;
  STALL_AFTER = 1;
  const t0 = Date.now();
  try { await checkKeysOnce(); } finally { STALL_AFTER = Infinity; }
  const took = Date.now() - t0;
  const kc = currentKeyCheck()!;
  assert.equal(asked.length, 2);
  assert.equal(kc.skipped, null, String(kc.skipped));
  assert.equal(kc.compared!.checked, 1, "the first answer is kept");
  assert.equal(kc.compared!.budget_spent, true);
  assert.ok(took < 800 + 400, `the run took ${took} ms against a budget of 800`);
});
