// csd-vectors' frozen fold cases through the index: each case's entries are served by a mock node at their heights and
// positions, read with rpc.blockByHeight and stored with writeBlock as the sync loop stores them, each spending a coin
// that pays the entry's author, and the key map is folded from the stored rows under the case's K and H. The bound
// addresses, their commitments, txids, heights and positions equal the case's expected state. A case that starts from a
// state gets that state's bindings as records at their places first. Rules no node build can have stop the start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { KEY_RECORD_FOLD_CASES, KEY_RECORD_REFUSED_FOLDS } from "@inversealtruism/csd-vectors";
import { applyKeyRecords, emptyKeyRecordState } from "@inversealtruism/csd-light";
import { KEY_RECORDS_FROM, PQ_HEIGHT } from "@inversealtruism/csd-codec";
import { tmpDb } from "./_tmpdb.js";
import { type Blk, type Tx, id, mockNode } from "./_repeat-chain.js";
import { UNNAMED } from "./_key-rules.js";

let CHAIN: Blk[] = [];
const node = await mockNode(() => CHAIN);
process.env.CSD_RPC = node.url;
process.env.CSD_INDEX_DB = tmpDb("key-map-vectors");
process.env.CSD_INDEX_PG_SCHEMA = "t_key_map_vectors";
process.env.CSD_INDEX_FROM = "0";

const rpc = await import("../src/rpc.js");
const { writeBlock } = await import("../src/indexer.js");
const { resetStoreForTests, closeDb } = await import("../src/db.js");
const { foldKeys, keyTopicRows } = await import("../src/keys.js");
test.after(async () => { node.close(); await closeDb(); });

type Case = (typeof KEY_RECORD_FOLD_CASES)[number];
type VTx = Case["entries"][number]["tx"];
type Placed = { author: string; height: number; pos: number; txid: string; tx: VTx };

const FILLER = "0x" + "f0".repeat(20);
const num = (v: unknown) => (typeof v === "bigint" ? Number(v) : v);
function appJson(app: VTx["app"]): Record<string, unknown> {
  if (app.type === "Propose") return { type: "Propose", domain: app.domain, payload_hash: app.payloadHash, uri: app.uri, expires_epoch: num(app.expiresEpoch) };
  if (app.type === "Attest") return { type: "Attest", proposal_id: app.proposalId, score: num(app.score), confidence: num(app.confidence) };
  return { type: "None" };
}

/** Blocks for `placed`: height 0 pays one coin to each author and filler, every other height holds its entries at their
 *  positions, coinbase at 0 and a payment of the filler in each gap. */
function chainFor(placed: Placed[]): Blk[] {
  const byHeight = new Map<number, Map<number, Placed>>();
  for (const p of placed) byHeight.set(p.height, (byHeight.get(p.height) ?? new Map()).set(p.pos, p));
  const payees: string[] = [];
  const spends = new Map<string, number>();   // `${height}:${pos}` -> the genesis output it spends
  for (const [h, at] of [...byHeight].sort((a, b) => a[0] - b[0])) {
    const top = Math.max(...at.keys());
    for (let pos = 1; pos <= top; pos++) { spends.set(`${h}:${pos}`, payees.length); payees.push(at.get(pos)?.author ?? FILLER); }
  }
  const genesis: Tx = { txid: id("vectors-genesis"), inputs: [], outputs: payees.map((a) => ({ script_pubkey: a, value: 100_000_000 })) };
  const blk = (height: number, txs: Tx[]): Blk => ({
    hash: id(`vectors-block-${height}`), height, chainwork: String(1000 * (height + 1)),
    header: { bits: 0x1e00ffff, merkle: id(`merkle-${height}`), nonce: 0, prev: id(`vectors-block-${height - 1}`), time: 1_700_000_000 + height * 120, version: 1 },
    txs,
  });
  const out = [blk(0, [genesis])];
  for (const [h, at] of [...byHeight].sort((a, b) => a[0] - b[0])) {
    const txs: Tx[] = [{ txid: id(`vectors-coinbase-${h}`), inputs: [], outputs: [{ script_pubkey: FILLER, value: 50 }] }];
    for (let pos = 1; pos <= Math.max(...at.keys()); pos++) {
      const prev = { prev_txid: genesis.txid, vout: spends.get(`${h}:${pos}`)! };
      const p = at.get(pos);
      txs.push(p
        ? { txid: p.txid, locktime: p.tx.locktime, inputs: [{ ...prev, script_sig: p.tx.inputs[0]?.scriptSig } as never], outputs: p.tx.outputs.map((o) => ({ script_pubkey: o.scriptPubkey, value: Number(o.value) })), app: appJson(p.tx.app) }
        : { txid: id(`vectors-filler-${h}-${pos}`), inputs: [prev], outputs: [{ script_pubkey: FILLER, value: 1 }] });
    }
    out.push(blk(h, txs));
  }
  return out;
}

/** The start state's bindings as records at their places with K in their locktime, its other seen records at height 1 (below every case's K),
 *  then the entries. A seen record keeps the payload and author of the entry that holds it again, if one does. */
function placedFor(c: Case): Placed[] {
  const template = KEY_RECORD_FOLD_CASES[0]!.entries[0]!.tx;
  const start = c.start.keys.map((k): Placed => ({
    author: k.address, height: k.height, pos: k.pos, txid: k.txid,
    tx: { ...template, locktime: c.rules.keyRecordsFrom ?? 0, app: { ...(template.app as Extract<VTx["app"], { type: "Propose" }>), payloadHash: k.commitment } },
  }));
  const bound = new Set(c.start.keys.map((k) => k.txid));
  const seen = c.start.seen.filter((t) => !bound.has(t)).map((txid, i): Placed => {
    assert.ok(c.rules.keyRecordsFrom === null || c.rules.keyRecordsFrom > 1, `${c.name}: K above 1`);
    const again = c.entries.find((e) => e.txid === txid);
    return { author: again?.author ?? FILLER, height: 1, pos: i + 1, txid, tx: again?.tx ?? template };
  });
  return [...seen, ...start, ...c.entries.map((e): Placed => ({ author: e.author, height: e.height, pos: e.pos, txid: e.txid, tx: e.tx }))];
}

for (const c of KEY_RECORD_FOLD_CASES) {
  test(`fold case through the index: ${c.name}`, async () => {
    await resetStoreForTests();
    CHAIN = chainFor(placedFor(c));
    for (const b of CHAIN) {
      const read = await rpc.blockByHeight(b.height);
      assert.ok(read, `the mock node serves height ${b.height}`);
      await writeBlock(read, true);
    }
    const got = foldKeys(await keyTopicRows(), c.rules);
    const bound = [...got].filter(([, k]) => k.key).map(([address, k]) => {
      const rec = k.records.find((r) => r.binds && r.txid === k.key!.txid)!;
      return { address, commitment: k.key!.commitment, txid: k.key!.txid, height: k.key!.height, pos: rec.pos };
    }).sort((a, b) => a.address.localeCompare(b.address));
    const want = c.expected.keys.map(({ address, commitment, txid, height, pos }) => ({ address, commitment, txid, height, pos }))
      .sort((a, b) => a.address.localeCompare(b.address));
    assert.deepEqual(bound, want);
  });
}

// Every refused case whose rules alone are refused (the others refuse entry orders no index row order can give).
const refusedRules = KEY_RECORD_REFUSED_FOLDS.filter((r) => {
  try { applyKeyRecords(emptyKeyRecordState(), [], r.rules); return false; } catch { return true; }
});

test("rules no node build can have stop the start; unset K and H start with the codec's", async () => {
  assert.ok(refusedRules.length >= 4, `refused rule cases: ${refusedRules.map((r) => r.name).join(", ")}`);
  const { keyRulesFrom } = await import("../src/config.js");
  for (const r of refusedRules) assert.throws(() => keyRulesFrom(r.rules, UNNAMED), /CSD_KEY_RECORDS_FROM|CSD_PQ_HEIGHT/, r.name);
  const env = (k: unknown, h: unknown): Record<string, string> => {
    const e: Record<string, string> = {};
    for (const [n, v] of Object.entries(process.env)) if (v !== undefined && !n.startsWith("CSD_")) e[n] = v;
    if (k !== null) e.CSD_KEY_RECORDS_FROM = String(k);
    if (h !== null) e.CSD_PQ_HEIGHT = String(h);
    return e;
  };
  const probe = (e: Record<string, string>) => spawnSync("node_modules/.bin/tsx", ["test/_config-probe.ts"], { env: e, encoding: "utf8" });
  for (const r of refusedRules) {
    const out = probe(env(r.rules.keyRecordsFrom, r.rules.pqHeight));
    assert.notEqual(out.status, 0, `${r.name}: the start goes on`);
    assert.match(out.stderr, /CSD_KEY_RECORDS_FROM|CSD_PQ_HEIGHT/, r.name);
  }
  for (const bad of ["1e3", "0x10", "12a", "-5"]) assert.notEqual(probe(env(bad, null)).status, 0, `K=${bad}`);
  // Settings that start: the codec's own pair when it names one, else any pair the fold takes.
  const codec = { keyRecordsFrom: KEY_RECORDS_FROM, pqHeight: PQ_HEIGHT };
  const pair = KEY_RECORDS_FROM === null ? { keyRecordsFrom: 1000, pqHeight: 2000 } : codec;
  const honest = probe(env(pair.keyRecordsFrom, pair.pqHeight));
  assert.equal(honest.status, 0, honest.stderr);
  assert.deepEqual(JSON.parse(honest.stdout).keyRules, pair);
  const kOnly = probe(env(pair.keyRecordsFrom, null));
  assert.deepEqual(JSON.parse(kOnly.stdout).keyRules, { keyRecordsFrom: pair.keyRecordsFrom, pqHeight: PQ_HEIGHT });
  const unset = probe({ ...env(null, null), CSD_KEY_RECORDS_FROM: " ", CSD_PQ_HEIGHT: "" });
  assert.deepEqual(JSON.parse(unset.stdout).keyRules, codec);
});
