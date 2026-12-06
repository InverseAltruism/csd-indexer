// The key map checked against the node's own answer (GET /key/<addr>): every address with a key record in the index
// and a sample of the rest, at one tip. A disagreement is logged and served in /health; the indexer goes on. Only a node
// whose answer names `key_records_from` is a source; another answer is ignored with a log line.
import { CFG } from "./config.js";
import { store } from "./db.js";
import { allKeys, type KeyBinding } from "./keys.js";
import * as rpc from "./rpc.js";

/** Addresses without a key record compared on each run, drawn at random from the index's addresses. */
export const KEY_CHECK_SAMPLE = 16;

export interface KeyDisagreement { address: string; index: KeyBinding | null; node: KeyBinding | null }
/** The last run that compared: the tip it compared at, how many addresses, and where the two differ. */
export interface KeyCompared { at_height: number; at_hash: string; checked: number; disagreements: KeyDisagreement[]; ran_at: number }
/** What /health serves as keyCheck: the last run, why it compared nothing (null when it compared), the last comparison. */
export interface KeyCheck { ran_at: number; skipped: string | null; compared: KeyCompared | null }

let state: KeyCheck | null = null;
export const currentKeyCheck = (): KeyCheck | null => state;

const HEX32 = /^0x[0-9a-f]{64}$/;
/** The node's `key` as a binding, null for none; undefined when it is neither. */
function nodeBinding(v: unknown): KeyBinding | null | undefined {
  if (v === null) return null;
  const k = v as Partial<KeyBinding> | undefined;
  if (!k || typeof k.commitment !== "string" || typeof k.txid !== "string" || !Number.isSafeInteger(k.height)) return undefined;
  const commitment = k.commitment.toLowerCase(), txid = k.txid.toLowerCase();
  return HEX32.test(commitment) && HEX32.test(txid) ? { commitment, txid, height: k.height! } : undefined;
}
const same = (a: KeyBinding | null, b: KeyBinding | null): boolean =>
  a === b || (a !== null && b !== null && a.commitment === b.commitment && a.txid === b.txid && a.height === b.height);

/** Why the run compares nothing, or the comparison. Throws only on a failed store read. */
async function compare(): Promise<string | KeyCompared> {
  let before: { height: number; tip: string };
  try { before = await rpc.tip(); } catch (e) { return `the node's /tip did not answer: ${(e as Error).message}`; }
  const snap = await allKeys(CFG.keyRules);
  if (!snap) return "the index is empty";
  const tip = snap.tip;
  if (before.height !== tip.height || before.tip !== tip.hash) return `the node's tip ${before.height} is not the index's ${tip.height}`;
  const authors = [...snap.keys.keys()];
  const sample = (await store().all<{ addr: string }>("SELECT addr FROM address_totals ORDER BY random() LIMIT ?", KEY_CHECK_SAMPLE + authors.length))
    .map((r) => r.addr).filter((a) => !snap.keys.has(a)).slice(0, KEY_CHECK_SAMPLE);
  const disagreements: KeyDisagreement[] = [];
  let checked = 0;
  for (const address of [...authors, ...sample]) {
    let answer: { status: number; body: unknown };
    try { answer = await rpc.nodeKey(address); } catch (e) { return `the node's /key did not answer: ${(e as Error).message}`; }
    const body = answer.body as Record<string, unknown> | null;
    if (answer.status === 404 || (answer.status < 300 && (!body || !Object.hasOwn(body, "key_records_from")))) {
      return "the node's /key names no key_records_from: its release is not a source";
    }
    if (answer.status >= 300 || body?.ok !== true) return `the node's /key answered ${answer.status}${body?.err ? `: ${String(body.err)}` : ""}`;
    if (body.key_records_from !== CFG.keyRules.keyRecordsFrom) {
      return `the node counts key records from ${String(body.key_records_from)}, the index from ${String(CFG.keyRules.keyRecordsFrom)}`;
    }
    if (body.tip !== undefined && (body.tip !== tip.hash || body.tip_height !== tip.height)) return "the node's tip moved during the check";
    const node = nodeBinding(body.key);
    if (node === undefined) return `the node's /key for ${address} names no binding it can read`;
    // A record above the tip is in a block the node has not settled (it may yet refuse it): not compared.
    if (node !== null && node.height > tip.height) continue;
    const index = snap.keys.get(address)?.key ?? null;
    checked++;
    if (!same(index, node)) disagreements.push({ address, index, node });
  }
  let after: { height: number; tip: string };
  try { after = await rpc.tip(); } catch (e) { return `the node's /tip did not answer: ${(e as Error).message}`; }
  if (after.height !== before.height || after.tip !== before.tip) return "the node's tip moved during the check";
  return { at_height: tip.height, at_hash: tip.hash, checked, disagreements, ran_at: Math.floor(Date.now() / 1000) };
}

/** One run of the check; a failed read is its skip reason, not a throw. */
export async function checkKeysOnce(): Promise<void> {
  const ranAt = Math.floor(Date.now() / 1000);
  let r: string | KeyCompared;
  try { r = await compare(); } catch (e) { r = `the index could not be read: ${(e as Error).message}`; }
  const prev = state;
  if (typeof r === "string") {
    if (prev?.skipped !== r) console.warn(`[keycheck] nothing compared: ${r}`);
    state = { ran_at: ranAt, skipped: r, compared: prev?.compared ?? null };
    return;
  }
  for (const d of r.disagreements) {
    console.warn(`[keycheck] DISAGREE at ${r.at_height} for ${d.address}: index ${JSON.stringify(d.index)}, node ${JSON.stringify(d.node)}`);
  }
  if (prev?.skipped) console.warn(`[keycheck] compared ${r.checked} addresses at ${r.at_height}`);
  state = { ran_at: ranAt, skipped: null, compared: r };
}
