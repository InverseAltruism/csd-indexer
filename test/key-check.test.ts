// The key map against the node's /key (src/keycheck.ts), with a mock node that answers /key in the shape of upstream's
// node since 42fff31. An agreeing node at the index's tip compares every address with a key record and a sample of the
// rest; a disagreement is served in /health and the index goes on; an answer is compared at the tip it names, so a
// record above that tip is a disagreement, while one above the tip in an answer that names none is not compared; a run
// the node's tip leaves, or a busy answer ends, keeps what it compared; a node that is not a source (404, or no
// key_records_from), counts from another K, sits at another tip, moves before the first answer or answers busy at
// once compares nothing; so does a node whose /rules names another switch-on height (H) or none. /health
// lists at most KEY_CHECK_LIST_MAX disagreements and counts all of them. A /rules or /tip read waits 5 s; a 503 whose
// body is not JSON is a 503.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, block, id, mockNode } from "./_repeat-chain.js";
import { listenLocal } from "./_server.js";

type Binding = { commitment: string; txid: string; height: number };
let CHAIN: Blk[] = [];
// What the mock node answers for /key/<addr>: by default the binding NODE_KEYS holds, at the tip of CHAIN.
let NODE_KEYS = new Map<string, Binding>();
let KEY_ROUTE: (addr: string) => { status: number; body: unknown; raw?: string } = (addr) => ({ status: 200, body: nodeAnswer(addr) });
let ON_KEY: (() => void) | null = null;   // run at each /key request, before it is answered
const keyPaths: string[] = [];
function nodeAnswer(addr: string, over: Record<string, unknown> = {}) {
  const t = CHAIN[CHAIN.length - 1]!;
  return { ok: true, address: addr, tip: t.hash, tip_height: t.height, key_records_from: 2, key: NODE_KEYS.get(addr) ?? null, pending: null, ...over };
}
// What the mock node answers for /rules: its H and K, as upstream's node gives them.
let RULES: () => { status: number; body: unknown } | Promise<never> = () => ({ status: 200, body: { ok: true, switch_on_height: 50, key_records_from: 2 } });
// The n-th /tip read since TIP_READS was last set to 0: "hang" never answers, null answers from CHAIN.
let TIP_READS = 0, TIP_HANG: (n: number) => boolean = () => false;
const node = await mockNode(() => CHAIN, (url) => {
  if (url === "/rules") return RULES();
  const m = /^\/key\/(0x[0-9a-f]{40})$/.exec(url);
  if (!m) return undefined;
  keyPaths.push(m[1]!);
  ON_KEY?.();
  return KEY_ROUTE(m[1]!);
}, () => (TIP_HANG(++TIP_READS) ? new Promise<never>(() => { /* the node never answers /tip */ }) : undefined));
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-check");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_check";
process.env.CSD_INDEX_FROM = "0";
process.env.CSD_KEY_RECORDS_FROM = "2";
process.env.CSD_PQ_HEIGHT = "50";

const { syncOnce, indexedHeight } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { checkKeysOnce, KEY_CHECK_SAMPLE, KEY_CHECK_LIST_MAX } = await import("../src/keycheck.js");
const { buildApp } = await import("../src/server.js");
const { CFG } = await import("../src/config.js");
await resetStoreForTests();

const srv = await listenLocal(buildApp());
const keyCheck = async () =>
  ((await (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`)).json()) as { keyCheck: any }).keyCheck;
test.after(async () => { srv.close(); node.close(); await closeDb(); });

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const OTHERS = Array.from({ length: 20 }, (_, i) => "0x" + (i + 16).toString(16).padStart(2, "0").repeat(20));
const KA = id("key A"), KB = id("key B");
const genesis: Tx = { txid: id("kc-genesis"), inputs: [], outputs: [A, B, ...OTHERS].map((a) => ({ script_pubkey: a, value: 1000 })) };
const rec = (tag: string, vout: number, commitment: string): Tx => ({
  txid: id(tag), inputs: [{ prev_txid: genesis.txid, vout }], outputs: [{ script_pubkey: OTHERS[0]!, value: 1 }],
  locktime: 2, app: { type: "Propose", domain: "csd.key", payload_hash: commitment, uri: "slh-dsa-sha2-128s", expires_epoch: 99 },
});
const cb = (h: string): Tx => ({ txid: id(`kc-cb-${h}`), inputs: [], outputs: [{ script_pubkey: OTHERS[1]!, value: 50 }] });
const RA = rec("kc-ra", 0, KA), RB1 = rec("kc-rb1", 1, KB);
const b0 = block(null, "kc0", [genesis]);
const b1 = block(b0, "kc1", [cb("1"), RB1]);           // below K: binds nothing
const b2 = block(b1, "kc2", [cb("2"), RA]);            // at K: binds A
const BOUND = new Map([[A, { commitment: KA, txid: RA.txid, height: 2 }]]);

test("HAPPY PATH: a node at the index's tip that agrees: every author and a sample compared, no disagreement", async () => {
  CHAIN = [b0, b1, b2];
  await syncOnce();
  assert.equal(await indexedHeight(), 2);
  assert.equal(await keyCheck(), null, "no run yet");
  NODE_KEYS = new Map(BOUND);
  keyPaths.length = 0;
  await checkKeysOnce();
  const kc = await keyCheck();
  assert.equal(kc.skipped, null);
  assert.equal(kc.compared.at_height, 2);
  assert.equal(kc.compared.at_hash, b2.hash);
  assert.deepEqual(kc.compared.disagreements, []);
  assert.equal(kc.compared.disagreement_count, 0);
  assert.equal(kc.compared.checked, 2 + KEY_CHECK_SAMPLE, "A and B, whose record binds nothing, and the sample");
  assert.deepEqual(keyPaths.filter((a) => a === A || a === B), [A, B], "the authors, newest record first");
  assert.equal(new Set(keyPaths).size, keyPaths.length);
});

test("a node that binds otherwise is a disagreement in /health, and the index goes on", async () => {
  NODE_KEYS = new Map([[A, { commitment: KB, txid: RA.txid, height: 2 }], [B, { commitment: KB, txid: RB1.txid, height: 1 }]]);
  await checkKeysOnce();
  const kc = await keyCheck();
  assert.equal(kc.skipped, null);
  assert.deepEqual(kc.compared.disagreements, [
    { address: A, index: BOUND.get(A), node: { commitment: KB, txid: RA.txid, height: 2 } },
    { address: B, index: null, node: { commitment: KB, txid: RB1.txid, height: 1 } },
  ]);
  assert.equal(kc.compared.disagreement_count, 2);
  const b3 = block(b2, "kc3", [cb("3")]);
  CHAIN = [b0, b1, b2, b3];
  await syncOnce();
  assert.equal(await indexedHeight(), 3, "the index is not stopped");
});

test("/health lists the first disagreements and counts every one", async () => {
  // The node binds every address it is asked about: A otherwise, and B and the sample where the index has nothing.
  KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr, { key: { commitment: KB, txid: id(`other-${addr}`), height: 1 } }) });
  await checkKeysOnce();
  KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) });
  const kc = await keyCheck();
  assert.equal(kc.compared.checked, 2 + KEY_CHECK_SAMPLE);
  assert.equal(kc.compared.disagreement_count, 2 + KEY_CHECK_SAMPLE);
  assert.ok(KEY_CHECK_LIST_MAX < 2 + KEY_CHECK_SAMPLE);
  assert.equal(kc.compared.disagreements.length, KEY_CHECK_LIST_MAX);
  const listed = kc.compared.disagreements.map((d: { address: string }) => d.address);
  assert.ok(listed.includes(A) && listed.includes(B), "both authors are among the first listed");
  assert.ok(listed.indexOf(A) < listed.indexOf(B), "the newest record first");
});

test("an answer that names no tip: a record above the node's tip is in a block it has not settled, not compared", async () => {
  const tip = CHAIN[CHAIN.length - 1]!.height;
  NODE_KEYS = new Map([...BOUND, [B, { commitment: KB, txid: id("refused"), height: tip + 1 }]]);
  KEY_ROUTE = (addr) => { const { tip: _t, tip_height: _h, ...rest } = nodeAnswer(addr); return { status: 200, body: rest }; };
  await checkKeysOnce();
  KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) });
  const kc = await keyCheck();
  assert.equal(kc.skipped, null);
  assert.deepEqual(kc.compared.disagreements, []);
  assert.equal(kc.compared.checked, 1 + KEY_CHECK_SAMPLE);
});

test("an answer that names its tip comes from settled state: a record above that tip is a disagreement", async () => {
  const tip = CHAIN[CHAIN.length - 1]!.height;
  const above = { commitment: KB, txid: id("refused"), height: tip + 1 };
  NODE_KEYS = new Map([...BOUND, [B, above]]);
  await checkKeysOnce();
  NODE_KEYS = new Map(BOUND);
  const kc = await keyCheck();
  assert.equal(kc.skipped, null);
  assert.deepEqual(kc.compared.disagreements, [{ address: B, index: null, node: above }]);
  assert.equal(kc.compared.checked, 2 + KEY_CHECK_SAMPLE);
});

test("answers that name their tip are compared at it: a run the node's tip leaves, or a busy answer ends, keeps what it compared", async () => {
  NODE_KEYS = new Map(BOUND);
  const indexed = CHAIN;
  const at = indexed[indexed.length - 1]!;
  let n = 0;
  // The node's tip moves after the third answer: the fourth names the new tip, and the /tip read after the run too.
  ON_KEY = () => { if (++n === 4) CHAIN = [...indexed, block(at, "kc-left", [cb("left")])]; };
  await checkKeysOnce();
  ON_KEY = null;
  CHAIN = indexed;
  let kc = await keyCheck();
  assert.equal(kc.skipped, null, String(kc.skipped));
  assert.equal(kc.compared.checked, 3);
  assert.equal(kc.compared.at_hash, at.hash);
  // The node answers busy from the fourth read on.
  n = 0;
  KEY_ROUTE = (addr) => (++n >= 4 ? { status: 503, body: { ok: false, err: "busy: blocks are being applied, try again in a moment" } } : { status: 200, body: nodeAnswer(addr) });
  await checkKeysOnce();
  KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) });
  kc = await keyCheck();
  assert.equal(kc.skipped, null, String(kc.skipped));
  assert.equal(kc.compared.checked, 3);
  assert.equal(kc.compared.disagreement_count, 0, "a busy answer is no disagreement");
});

test("a node that is not a source, counts from another K, sits at another tip or moves compares nothing; the last comparison stays", async () => {
  NODE_KEYS = new Map(BOUND);
  await checkKeysOnce();
  const last = (await keyCheck()).compared;
  assert.deepEqual(last.disagreements, []);
  const indexed = CHAIN;
  const HONEST_RULES = RULES;
  let grown = false;
  const grow = () => { if (!grown) { grown = true; CHAIN = [...CHAIN, block(CHAIN[CHAIN.length - 1]!, `kc-moved-${CHAIN.length}`, [cb(`m${CHAIN.length}`)])]; } };
  const cases: [string, () => void, RegExp][] = [
    ["404", () => { KEY_ROUTE = () => ({ status: 404, body: {} }); }, /not a source/],
    ["no /rules", () => { RULES = () => ({ status: 404, body: {} }); }, /\/rules names no switch_on_height/],
    ["/rules without switch_on_height", () => { RULES = () => ({ status: 200, body: { ok: true, key_records_from: 2 } }); }, /\/rules names no switch_on_height/],
    ["another H", () => { RULES = () => ({ status: 200, body: { ok: true, switch_on_height: 60, key_records_from: 2 } }); }, /switch-on height is 60, the index's 50: not a source/],
    ["no H at the node", () => { RULES = () => ({ status: 200, body: { ok: true, switch_on_height: null, key_records_from: null } }); }, /switch-on height is null, the index's 50/],
    ["no key_records_from", () => { KEY_ROUTE = (a) => { const { key_records_from: _k, ...rest } = nodeAnswer(a); return { status: 200, body: rest }; }; }, /not a source/],
    ["another K", () => { KEY_ROUTE = (a) => ({ status: 200, body: nodeAnswer(a, { key_records_from: 7 }) }); }, /counts key records from 7, the index from 2/],
    ["a busy node", () => { KEY_ROUTE = () => ({ status: 503, body: { ok: false, err: "busy: blocks are being applied, try again in a moment" } }); },
      /^the node's \/key answered busy \(busy: blocks are being applied, try again in a moment\): asked again at the next run$/],
    ["a 503 that is no busy answer", () => { KEY_ROUTE = () => ({ status: 503, body: { ok: false, code: "SCAN_HORIZON" } }); }, /^the node's \/key answered 503$/],
    ["a 503 whose body is not JSON", () => { KEY_ROUTE = () => ({ status: 503, body: null, raw: "<html><body>503 Service Unavailable</body></html>" }); },
      /^the node's \/key answered 503$/],
    ["another tip in the answer", () => { KEY_ROUTE = (a) => ({ status: 200, body: nodeAnswer(a, { tip: id("elsewhere") }) }); }, /moved during the check/],
    ["the tip moves", () => { ON_KEY = grow; }, /moved during the check/],
    ["the tip moves under answers that name no tip", () => {
      ON_KEY = grow;
      KEY_ROUTE = (a) => { const { tip: _t, tip_height: _h, ...rest } = nodeAnswer(a); return { status: 200, body: rest }; };
    }, /moved during the check/],
  ];
  for (const [name, arrange, why] of cases) {
    KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) });
    RULES = HONEST_RULES;
    ON_KEY = null;
    grown = false;
    CHAIN = indexed;
    arrange();
    await checkKeysOnce();
    const kc = await keyCheck();
    assert.match(kc.skipped ?? "", why, name);
    assert.deepEqual(kc.compared, last, `${name}: the last comparison is kept`);
  }
  ON_KEY = null;
  KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) });
  CHAIN = [...indexed, block(indexed[indexed.length - 1]!, "kc-ahead", [cb("ahead")])];
  await checkKeysOnce();
  assert.match((await keyCheck()).skipped ?? "", /the node's tip \d+ is not the index's \d+/, "the node is ahead of the index");
  await syncOnce();
  await checkKeysOnce();
  assert.equal((await keyCheck()).skipped, null, "compared again once the index has the node's tip");
});

test("a key record row the fold cannot read is counted in keyCheck.compared, and the run still compares", async () => {
  NODE_KEYS = new Map(BOUND);
  await checkKeysOnce();
  assert.equal((await keyCheck()).compared.records_unreadable, 0, "HAPPY PATH: every row readable");
  // A record by OTHERS[0] (it spends genesis output 2) names a payload_hash of two bytes, which a node never writes.
  const top = CHAIN[CHAIN.length - 1]!;
  CHAIN = [...CHAIN, block(top, "kc-unreadable", [cb("unreadable"), rec("kc-rb-bad", 2, "0x1234")])];
  await syncOnce();
  await checkKeysOnce();
  const kc = await keyCheck();
  assert.equal(kc.skipped, null, String(kc.skipped));
  assert.equal(kc.compared.at_height, CHAIN[CHAIN.length - 1]!.height);
  assert.equal(kc.compared.records_unreadable, 1);
  assert.deepEqual(kc.compared.disagreements, [], "its author is compared unbound, as the node binds it");
});

test("a /rules that hangs is given up on at 5 s, as a /tip read, not at the state reads' timeout", async () => {
  const rules = RULES;
  RULES = () => new Promise<never>(() => { /* the node never answers /rules */ });
  const t0 = Date.now();
  try { await checkKeysOnce(); } finally { RULES = rules; }
  const took = Date.now() - t0;
  assert.match(String((await keyCheck()).skipped), /the node's \/rules did not answer/);
  assert.ok(took >= 4_500 && took < 10_000, `the run ended after ${took} ms`);
  await checkKeysOnce();
  assert.equal((await keyCheck()).skipped, null, "HAPPY PATH: a /rules that answers, the run compares");
});

test("with a budget under the state reads' timeout, a /rules that hangs is its 5 s timeout, not the budget's end", async () => {
  // 12 s of budget: /rules is given 10 s of it, capped at 5 s, so its timeout is the read's own.
  const rules = RULES, budget = CFG.keyCheckBudgetMs;
  RULES = () => new Promise<never>(() => { /* the node never answers /rules */ });
  CFG.keyCheckBudgetMs = 12_000;
  const t0 = Date.now();
  try { await checkKeysOnce(); } finally { RULES = rules; CFG.keyCheckBudgetMs = budget; }
  const took = Date.now() - t0;
  assert.match(String((await keyCheck()).skipped), /the node's \/rules did not answer/);
  assert.ok(took >= 4_500 && took < 9_000, `the run ended after ${took} ms`);
});

test("a /tip that hangs in the key check, before or after the run, is given up on at 5 s", async () => {
  // Answers that name no tip, so the run reads /tip after it too.
  KEY_ROUTE = (a) => { const { tip: _t, tip_height: _h, ...rest } = nodeAnswer(a); return { status: 200, body: rest }; };
  try {
    for (const n of [1, 2]) {        // the /tip before the run, then the one after it
      TIP_READS = 0;
      TIP_HANG = (k) => k === n;
      const t0 = Date.now();
      try { await checkKeysOnce(); } finally { TIP_HANG = () => false; }
      const took = Date.now() - t0;
      assert.match(String((await keyCheck()).skipped), /the node's \/tip did not answer/, `/tip read ${n}`);
      assert.ok(took >= 4_500 && took < 9_000, `/tip read ${n}: the run ended after ${took} ms`);
    }
    await checkKeysOnce();
    assert.equal((await keyCheck()).skipped, null, "HAPPY PATH: a /tip that answers, the run compares");
  } finally { KEY_ROUTE = (addr) => ({ status: 200, body: nodeAnswer(addr) }); }
});
