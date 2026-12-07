// The key map: which key commitment each address is bound to, read from the index's own rows. A key record is a
// Propose in csd-codec's KEY_RECORD_DOMAIN, so its row is in `proposals` (author `proposer`, the owner of the coin input
// 0 spends) at its txs position; the rule is csd-light's applyKeyRecords with K and H from CFG.keyRules. Nothing is
// stored apart: the map is folded from those rows on read, so an unwind, a replay and a change of K or H at a restart
// each give the map a fresh index would.
import { KEY_RECORD_DOMAIN, type Tx } from "@inversealtruism/csd-codec";
import { applyKeyRecords, emptyKeyRecordState, keyRecordCommitment, type KeyRecordRules, type KeyRecordState } from "@inversealtruism/csd-light";
import { store, snapshot } from "./db.js";
import { amt, tipRow } from "./queries.js";

/** A row of the key topic as the index holds it. */
export interface KeyTopicRow {
  txid: string; address: string; domain: string; payload_hash: string; uri: string;
  expires_epoch: number | bigint; height: number; pos: number;
}
/** An address's binding, in the node's /key shape. */
export interface KeyBinding { commitment: string; txid: string; height: number }
/** A key record of an address, and whether it bound the address under the rules in force. */
export interface KeyRecordView extends KeyBinding { pos: number; binds: boolean }
/** What the fold gives for one address: its binding (null for none) and every key record it authored, in chain order. */
export interface AddressKeys { key: KeyBinding | null; records: KeyRecordView[] }

// A record has a row at each place a block holds it: txs at its first, tx_repeats at a later one (a repeated coinbase
// re-creates the coin it spent). The node applies every occurrence, so every place is a fold entry; the author is the
// first row's, since the same bytes spend the same re-created coin.
const TOPIC_SQL = "SELECT p.txid, p.proposer AS address, p.domain, p.payload_hash, p.uri, p.expires_epoch, t.height, t.pos " +
  "FROM proposals p JOIN (SELECT txid, height, pos FROM txs UNION ALL SELECT txid, height, pos FROM tx_repeats) t " +
  "ON t.txid = p.txid WHERE p.domain = ? AND p.proposer IS NOT NULL";
const ORDER = " ORDER BY t.height, t.pos";

/** The rows of the key topic, of one address or of all, one per place, in chain order. */
export async function keyTopicRows(address?: string): Promise<KeyTopicRow[]> {
  return address === undefined
    ? await store().all<KeyTopicRow>(TOPIC_SQL + ORDER, KEY_RECORD_DOMAIN)
    : await store().all<KeyTopicRow>(TOPIC_SQL + " AND p.proposer = ?" + ORDER, KEY_RECORD_DOMAIN, address);
}

// The fold takes a transaction and reads only its payload (keyRecordCommitment) and its txid. The index keeps no
// transaction bytes, so the fold gets the payload alone and a binding's txid is taken from the row that set it.
const payloadTx = (r: KeyTopicRow): Tx => ({
  version: 1, inputs: [], outputs: [], locktime: 0,
  app: { type: "Propose", domain: r.domain, payloadHash: r.payload_hash, uri: r.uri, expiresEpoch: r.expires_epoch },
});

/**
 * Every address's keys from `rows` (chain order) under `rules`. Rows that are not exactly a key record are left out of
 * the records. Each address is folded on its own, one record at a time: the fold reads and writes only the author's
 * entry, so this equals one fold over all rows, and a record "binds" when its step changed the author's binding.
 */
export function foldKeys(rows: readonly KeyTopicRow[], rules: KeyRecordRules): Map<string, AddressKeys> {
  const out = new Map<string, AddressKeys>();
  const states = new Map<string, KeyRecordState>();
  for (const r of rows) {
    const tx = payloadTx(r);
    const commitment = keyRecordCommitment(tx);
    if (commitment === null) continue;
    const before = states.get(r.address) ?? emptyKeyRecordState();
    const after = applyKeyRecords(before, [{ tx, author: r.address, height: Number(r.height), pos: Number(r.pos) }], rules);
    states.set(r.address, after);
    const binds = after.keys.get(r.address) !== before.keys.get(r.address);
    const view: KeyRecordView = { commitment, txid: r.txid, height: Number(r.height), pos: Number(r.pos), binds };
    const keys = out.get(r.address) ?? { key: null, records: [] };
    keys.records.push(view);
    if (binds) keys.key = { commitment, txid: r.txid, height: view.height };
    out.set(r.address, keys);
  }
  return out;
}

/** The index's tip and an address's keys, read in one snapshot; null on an empty index. */
export async function addressKeys(address: string, rules: KeyRecordRules): Promise<{ tip: { height: number; hash: string }; keys: AddressKeys } | null> {
  return await snapshot(async () => {
    const tip = await tipRow();
    if (!tip) return null;
    const keys = foldKeys(await keyTopicRows(address), rules).get(address) ?? { key: null, records: [] };
    return { tip: { height: Number(tip.height), hash: tip.hash }, keys };
  });
}

/** Every address's keys at the index's tip, read in one snapshot; null on an empty index. */
export async function allKeys(rules: KeyRecordRules): Promise<{ tip: { height: number; hash: string }; keys: Map<string, AddressKeys> } | null> {
  return await snapshot(async () => {
    const tip = await tipRow();
    if (!tip) return null;
    return { tip: { height: Number(tip.height), hash: tip.hash }, keys: foldKeys(await keyTopicRows(), rules) };
  });
}

/** A count of addresses and the coins they hold, in base units. */
export interface Holding { addresses: number; value: number | string }
/** The exposure census at the index's tip: coins at addresses that have spent (their public key is on chain), at
 *  addresses that hold coins and never spent, and at bound addresses. */
export interface Exposure {
  height: number; key_records_from: number | null; pq_height: number | null;
  key_shown: Holding; key_not_shown: Holding; bound: Holding;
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
    const keys = foldKeys(await keyTopicRows(), rules);
    let boundValue = 0n, boundCount = 0;
    const balances = new Map((await store().all<{ addr: string; value: number | bigint | null }>(AUTHOR_BALANCES, KEY_RECORD_DOMAIN))
      .map((r) => [r.addr, BigInt(r.value ?? 0)]));
    for (const [addr, k] of keys) if (k.key) { boundCount++; boundValue += balances.get(addr) ?? 0n; }
    return {
      height: Number(tip.height), key_records_from: rules.keyRecordsFrom, pq_height: rules.pqHeight,
      key_shown: holding(1), key_not_shown: holding(0), bound: { addresses: boundCount, value: amt(boundValue) },
    };
  });
}
