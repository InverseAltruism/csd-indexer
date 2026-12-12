// The key map: which key commitment each address is bound to, read from the index's own rows. A key record is a
// Propose in csd-codec's KEY_RECORD_DOMAIN whose transaction carries K in its locktime, so its row is in `proposals`
// (author `proposer`, the owner of the coin input 0 spends) at its txs position; the rule is csd-light's applyKeyRecords with K and H from CFG.keyRules. Nothing is
// stored apart: the map is folded from those rows on read, so an unwind, a replay and a change of K or H at a restart
// each give the map a fresh index would.
import { KEY_RECORD_DOMAIN, type Tx } from "@inversealtruism/csd-codec";
import {
  applyKeyRecords, emptyKeyRecordState, keyRecordCommitment, keyRecordShapeCommitment, type KeyRecordEntry, type KeyRecordRules,
} from "@inversealtruism/csd-light";
import { store, snapshot } from "./db.js";
import { amt, tipRow } from "./queries.js";

/** A row of the key topic as the index holds it. */
export interface KeyTopicRow {
  txid: string; address: string; domain: string; payload_hash: string; uri: string;
  expires_epoch: number | bigint; height: number; pos: number;
  /** The transaction's locktime; null when unknown (a row an older release wrote, until src/locktime-fill.ts fills it). */
  locktime: number | bigint | null;
}
/** An address's binding, in the node's /key shape. */
export interface KeyBinding { commitment: string; txid: string; height: number }
/** A key record of an address, whether it bound the address under the rules in force, and its transaction's locktime
 *  as stored (null when unknown: a row an older release wrote, until the fill reads it). */
export interface KeyRecordView extends KeyBinding { pos: number; binds: boolean; locktime: number | null }
/** What the fold gives for one address: its binding (null for none), its key records in chain order (the first
 *  `recordsMax` the fold was given), how many it authored, and how many rows of its in the topic the fold could not
 *  read as a key record. */
export interface AddressKeys { key: KeyBinding | null; records: KeyRecordView[]; recordsTotal: number; unreadable: number }
const noKeys = (): AddressKeys => ({ key: null, records: [], recordsTotal: 0, unreadable: 0 });

/** Key records /key/:a lists at most; the binding is folded from all of them, and `records_cut` says the list stops. */
export const KEY_RECORDS_MAX = 1000;

// A record has a row at each place a block holds it: txs at its first, tx_repeats at a later one. Every place is a fold
// entry, since the fold counts a txid at its first place only; the author is the first row's. Exported for test/key-plan.test.ts.
export const topicSql = (where: string) =>
  "SELECT p.txid, p.proposer AS address, p.domain, p.payload_hash, p.uri, p.expires_epoch, p.locktime, t.height, t.pos FROM proposals p " +
  "JOIN (SELECT txid, height, pos FROM txs UNION ALL SELECT txid, height, pos FROM tx_repeats) t ON t.txid = p.txid " +
  `WHERE p.domain = ? AND p.proposer IS NOT NULL${where} ORDER BY t.height, t.pos`;

/** The rows of the key topic, of the given addresses or of all, one per place, in chain order. */
export async function keyTopicRows(addresses?: readonly string[]): Promise<KeyTopicRow[]> {
  if (addresses === undefined) return await store().all<KeyTopicRow>(topicSql(""), KEY_RECORD_DOMAIN);
  if (addresses.length === 0) return [];
  const list = ` AND p.proposer IN (${addresses.map(() => "?").join(",")})`;
  return await store().all<KeyTopicRow>(topicSql(list), KEY_RECORD_DOMAIN, ...addresses);
}

/** Addresses that authored a proposal in the key topic, a key record or not: how many, the `newest` by their last record, and up to `slice`
 *  others after `after` in address order, from the first address again once the end is reached. */
export async function topicAuthors(newest: number, slice: number, after: string): Promise<{ total: number; newest: string[]; slice: string[] }> {
  const total = Number((await store().get<{ n: number | bigint }>(
    "SELECT COUNT(DISTINCT proposer) AS n FROM proposals WHERE domain = ? AND proposer IS NOT NULL", KEY_RECORD_DOMAIN))?.n ?? 0);
  const top = (await store().all<{ address: string }>(
    "SELECT proposer AS address, MAX(height) AS last FROM proposals WHERE domain = ? AND proposer IS NOT NULL " +
    "GROUP BY proposer ORDER BY last DESC, proposer LIMIT ?", KEY_RECORD_DOMAIN, newest)).map((r) => r.address);
  const taken = new Set(top), rest: string[] = [];
  const NEXT = "SELECT DISTINCT proposer AS address FROM proposals WHERE domain = ? AND proposer > ? ORDER BY proposer LIMIT ?";
  for (const from of after === "" ? [""] : [after, ""]) {
    for (const r of await store().all<{ address: string }>(NEXT, KEY_RECORD_DOMAIN, from, slice + top.length)) {
      if (rest.length < slice && !taken.has(r.address)) { taken.add(r.address); rest.push(r.address); }
    }
    if (rest.length >= slice) break;
  }
  return { total, newest: top, slice: rest };
}

// The fold takes a transaction and reads only its payload, its locktime and its txid. The index keeps no transaction
// bytes, so the fold gets the payload and the row's locktime, and a binding's txid is taken from the row that set it.
// foldKeys passes no row of unknown locktime at or above K; below K, or with K unset, no record counts whatever its
// locktime, so an unknown one is given as 0 there. Exported for test/proposal-locktime.test.ts.
export const payloadTx = (r: KeyTopicRow): Tx => ({
  version: 1, inputs: [], outputs: [], locktime: r.locktime == null ? 0 : Number(r.locktime),
  app: { type: "Propose", domain: r.domain, payloadHash: r.payload_hash, uri: r.uri, expiresEpoch: r.expires_epoch },
});

/** Whether a row's locktime is unknown where it decides whether the row counts: at or above K, with K set. */
const locktimeUnknown = (r: KeyTopicRow, rules: KeyRecordRules): boolean =>
  r.locktime == null && rules.keyRecordsFrom !== null && Number(r.height) >= rules.keyRecordsFrom;

/**
 * Every address's keys from `rows` (chain order) under `rules`. Rows that are not exactly a key record are left out of
 * the records. Each address's records are folded in one call (one entry a call costs the square of their number): the
 * fold reads and writes only the author's entry, so this equals one fold over all rows, and a record "binds" when the
 * fold reports it set the author's binding. Every row is folded; only the first `recordsMax` records of each address
 * are kept as views. A row the fold refuses alone (a payload_hash that is not 32 bytes, which our node never prints) is
 * counted in `unreadable` and left out, so it takes no other record down with it. A key topic row whose locktime is
 * unknown at or above K may be the record that binds, whatever its payload reads as, so its address's fold is refused
 * as a whole: its records are counted unreadable and its key is unknown (null), as for rows out of chain order.
 */
export function foldKeys(rows: readonly KeyTopicRow[], rules: KeyRecordRules, recordsMax = Number.POSITIVE_INFINITY): Map<string, AddressKeys> {
  const out = new Map<string, AddressKeys>();
  type Run = { entries: KeyRecordEntry[]; views: Map<KeyRecordEntry, KeyRecordView>; unknown: number };
  const runs = new Map<string, Run>();
  const runOf = (address: string): Run => {
    const run: Run = runs.get(address) ?? { entries: [], views: new Map(), unknown: 0 };
    runs.set(address, run);
    out.set(address, out.get(address) ?? noKeys());
    return run;
  };
  for (const r of rows) {
    // Before any test of the payload: whatever its payload reads as, the row's transaction is unknown.
    if (locktimeUnknown(r, rules)) { runOf(r.address).unknown++; continue; }
    const tx = payloadTx(r);
    const entry: KeyRecordEntry = { tx, txid: r.txid, author: r.address, height: Number(r.height), pos: Number(r.pos) };
    let commitment: string | null;
    try {
      if (keyRecordShapeCommitment(tx.app) === null) continue;
      commitment = keyRecordCommitment(tx, rules.keyRecordsFrom);
      applyKeyRecords(emptyKeyRecordState(), [entry], rules);
    } catch {
      const keys = out.get(r.address) ?? noKeys();
      keys.unreadable++;
      out.set(r.address, keys);
      continue;
    }
    const run = runOf(r.address);
    run.entries.push(entry);
    const keys = out.get(r.address) ?? noKeys();
    out.set(r.address, keys);
    // Every row of a key record's shape is a fold entry (the fold's own reading); only a key record is listed.
    if (commitment === null) continue;
    if (keys.recordsTotal++ < recordsMax) {
      const view: KeyRecordView = {
        commitment, txid: r.txid, height: entry.height, pos: entry.pos, binds: false, locktime: r.locktime == null ? null : Number(r.locktime),
      };
      keys.records.push(view);
      run.views.set(entry, view);
    }
  }
  for (const [address, run] of runs) {
    const keys = out.get(address)!;
    // The address's fold refused as a whole: its records are counted unreadable and its key is unknown.
    const refuse = () => {
      keys.unreadable += run.entries.length + run.unknown;
      keys.recordsTotal = 0;
      keys.records = [];
      keys.key = null;
    };
    if (run.unknown > 0) { refuse(); continue; }
    let state: ReturnType<typeof emptyKeyRecordState>;
    try {
      state = applyKeyRecords(emptyKeyRecordState(), run.entries, rules, (e) => {
        const view = run.views.get(e);
        if (view) view.binds = true;
      });
    } catch {
      // Rows out of chain order (an unsorted call or a damaged table).
      refuse();
      continue;
    }
    const b = state.keys.get(address);
    keys.key = b ? { commitment: b.commitment, txid: b.txid, height: b.height } : null;
  }
  return out;
}

/** The index's tip and an address's keys, read in one snapshot; null on an empty index. */
export async function addressKeys(address: string, rules: KeyRecordRules): Promise<{ tip: { height: number; hash: string }; keys: AddressKeys } | null> {
  return await snapshot(async () => {
    const tip = await tipRow();
    if (!tip) return null;
    const keys = foldKeys(await keyTopicRows([address]), rules, KEY_RECORDS_MAX).get(address) ?? noKeys();
    return { tip: { height: Number(tip.height), hash: tip.hash }, keys };
  });
}

/** A count of addresses and the coins they hold, in base units. */
export interface Holding { addresses: number; value: number | string }
/** The exposure census at the index's tip: coins at addresses that have spent (their public key is on chain), at
 *  addresses that hold coins and never spent, and at bound addresses. */
export interface Exposure {
  height: number; key_records_from: number | null; pq_height: number | null;
  key_shown: Holding; key_not_shown: Holding; bound: Holding; records_unreadable: number;
}

// An address's balance, from the two halves address_totals keeps (db.ts joinSum); funded and spent each stay inside
// int64 for any consensus-valid chain.
const BALANCE = "((funded_hi - spent_hi) * 4294967296 + (funded_lo - spent_lo))";
const BY_SHOWN = `SELECT CASE WHEN outputs > unspent THEN 1 ELSE 0 END AS shown, COUNT(*) AS addresses, SUM(${BALANCE}) AS value ` +
  `FROM address_totals WHERE ${BALANCE} > 0 GROUP BY CASE WHEN outputs > unspent THEN 1 ELSE 0 END`;
const AUTHOR_BALANCES = `SELECT addr, ${BALANCE} AS value FROM address_totals WHERE addr IN ` +
  "(SELECT DISTINCT proposer FROM proposals WHERE domain = ? AND proposer IS NOT NULL)";

/** The census, in one snapshot; null on an empty index. */
export async function exposure(rules: KeyRecordRules): Promise<Exposure | null> {
  return await snapshot(async () => {
    const tip = await tipRow();
    if (!tip) return null;
    const groups = await store().all<{ shown: number | bigint; addresses: number | bigint; value: number | bigint | null }>(BY_SHOWN);
    const holding = (shown: number): Holding => {
      const g = groups.find((r) => Number(r.shown) === shown);
      return { addresses: Number(g?.addresses ?? 0), value: amt(BigInt(g?.value ?? 0)) };
    };
    const keys = foldKeys(await keyTopicRows(), rules, 0);
    let boundValue = 0n, boundCount = 0, unreadable = 0;
    const balances = new Map((await store().all<{ addr: string; value: number | bigint | null }>(AUTHOR_BALANCES, KEY_RECORD_DOMAIN))
      .map((r) => [r.addr, BigInt(r.value ?? 0)]));
    for (const [addr, k] of keys) {
      unreadable += k.unreadable;
      if (k.key) { boundCount++; boundValue += balances.get(addr) ?? 0n; }
    }
    return {
      height: Number(tip.height), key_records_from: rules.keyRecordsFrom, pq_height: rules.pqHeight,
      key_shown: holding(1), key_not_shown: holding(0), bound: { addresses: boundCount, value: amt(boundValue) },
      records_unreadable: unreadable,
    };
  });
}
