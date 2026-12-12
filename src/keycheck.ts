// The key map checked against the node's own answer (GET /key/<addr>): at one tip, up to CFG.keyCheckMax addresses with
// a proposal in the key topic (the newest, and a slice of the rest that moves on each run) and a sample of the rest, within
// CFG.keyCheckBudgetMs. A disagreement is logged and served in /health; the indexer goes on. Only a node
// whose /rules names the index's H as `switch_on_height` and whose /key names the index's K as `key_records_from` is a
// source; another answer is ignored with a log line.
import { randomBytes } from "node:crypto";
import { KEY_RECORD_DOMAIN } from "@inversealtruism/csd-codec";
import { CFG } from "./config.js";
import { snapshot, store } from "./db.js";
import { foldKeys, keyTopicRows, topicAuthors, type KeyBinding } from "./keys.js";
import { tipRow } from "./queries.js";
import * as rpc from "./rpc.js";

/** Addresses without a proposal in the key topic compared on each run, drawn at random from the index's addresses. */
export const KEY_CHECK_SAMPLE = 16;
/** Disagreements /health lists and the log names per run; /health is public, so the rest is only counted. */
export const KEY_CHECK_LIST_MAX = 10;

export interface KeyDisagreement { address: string; index: KeyBinding | null; node: KeyBinding | null }
/** The last run that compared: the tip it compared at, how many addresses, how many differ and the first of them; how
 *  many addresses authored a proposal in the key topic (a key record or not), how many the run chose, and whether the time budget ended it. */
export interface KeyCompared {
  at_height: number; at_hash: string; checked: number; disagreement_count: number; disagreements: KeyDisagreement[]; ran_at: number;
  authors_total: number; selected: number; budget_spent: boolean; records_unreadable: number;
}
/** What /health serves as keyCheck: the last run, why it compared nothing (null when it compared), the last comparison. */
export interface KeyCheck { ran_at: number; skipped: string | null; compared: KeyCompared | null }

let state: KeyCheck | null = null;
export const currentKeyCheck = (): KeyCheck | null => state;
// The last address of the rotating slice a run had answered; the next run's slice starts after it. A start begins at a
// random address, so restarts do not favour the low addresses.
let sliceAfter = "0x" + randomBytes(20).toString("hex");
export const keyCheckCursor = (): string => sliceAfter;
// Where the newest authors' turn starts: it moves on by the newest the node answered, so a run cut short leaves none of
// them out for good.
let newestShift = 0;
// Which of slice, newest and sample leads a run's order: it moves on each run, so a node that answers only one read per
// budget still gets each list asked first in turn.
let leadShift = 0;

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

/** The selection at the index's tip, read in one snapshot: the addresses to ask about, in order (one each of slice,
 *  newest and sample in turn, the lead moving on each run, so a run cut short still moves on), and the index's binding of each; null on an empty
 *  index. */
async function select(): Promise<{
  tip: { height: number; hash: string }; order: string[]; slice: Set<string>; newest: Set<string>; total: number; unreadable: number;
  keys: Map<string, KeyBinding | null>;
} | null> {
  return await snapshot(async () => {
    const t = await tipRow();
    if (!t) return null;
    const newestN = Math.ceil(CFG.keyCheckMax / 2);
    const authors = await topicAuthors(newestN, CFG.keyCheckMax - newestN, sliceAfter);
    const chosen = [...authors.newest, ...authors.slice];
    const folded = foldKeys(await keyTopicRows(chosen), CFG.keyRules, 0);
    const keys = new Map<string, KeyBinding | null>(chosen.map((a) => [a, folded.get(a)?.key ?? null]));
    // Addresses with no proposal in the key topic: the index's binding of each is null without a fold.
    const sample = (await store().all<{ addr: string }>(
      "SELECT addr FROM address_totals WHERE addr NOT IN (SELECT proposer FROM proposals WHERE domain = ? AND proposer IS NOT NULL) " +
      "ORDER BY random() LIMIT ?", KEY_RECORD_DOMAIN, KEY_CHECK_SAMPLE)).map((r) => r.addr);
    for (const a of sample) keys.set(a, null);
    const k = authors.newest.length === 0 ? 0 : newestShift % authors.newest.length;
    const newest = [...authors.newest.slice(k), ...authors.newest.slice(0, k)];
    const lists = [authors.slice, newest, sample];
    const lead = leadShift++ % lists.length;
    const turn = [...lists.slice(lead), ...lists.slice(0, lead)];
    const order: string[] = [];
    for (let i = 0; i < Math.max(authors.slice.length, newest.length, sample.length); i++) {
      for (const list of turn) if (i < list.length) order.push(list[i]!);
    }
    let unreadable = 0;
    for (const k of folded.values()) unreadable += k.unreadable;
    return { tip: { height: Number(t.height), hash: t.hash }, order, slice: new Set(authors.slice), newest: new Set(newest), total: authors.total, unreadable, keys };
  });
}

/** Why the run compares nothing, or the comparison. Every node read is bounded by what is left of the budget, less a
 *  reserve for the last /tip read; the loop over addresses stops when the budget is spent or the node answers busy.
 *  Every read goes to the backend that was active at the start, so a sync pass that switches backends meanwhile cannot
 *  mix two nodes in one run. An answer that names its tip is compared at that tip, which must be the index's; one that
 *  names none (a node release before upstream's settled reads) is compared only when the node's /tip before and after
 *  the run is the index's and its record is not above that tip. Throws only on a failed store read. */
async function compare(): Promise<string | KeyCompared> {
  const base = rpc.activeBackend();
  const deadline = Date.now() + CFG.keyCheckBudgetMs;
  const reserve = Math.min(2000, CFG.keyCheckBudgetMs / 4);
  const left = () => deadline - reserve - Date.now();
  // `cap`: the read's own timeout, rpc.tipTimeoutMs for /tip and /rules (they do not wait on the node's settle).
  const bounded = (ms: number, cap = CFG.rpcTimeoutMs) => Math.max(1, Math.min(cap, ms));
  // A read given less than its own timeout is capped by the budget, and if it then times out the budget is spent. This
  // is decided from the timeout set at the call: the clock read in the catch can still be a hair before the deadline.
  const budgetEnded = (e: unknown, ms: number, cap = CFG.rpcTimeoutMs) => ms < cap && (e as Error).name === "TimeoutError";
  let before: { height: number; tip: string };
  const tBefore = left();
  try { before = await rpc.tip(bounded(tBefore, rpc.tipTimeoutMs), base); } catch (e) {
    return budgetEnded(e, tBefore, rpc.tipTimeoutMs) ? "the budget was spent before the node's /tip answered" : unanswered("/tip", e);
  }
  const snap = await select();
  if (!snap) return "the index is empty";
  if (left() <= 0) return "the budget was spent before the node was asked about any address";
  const tip = snap.tip;
  // Also against a node whose answers name their tip: an answer after this read names the node's tip, not the index's.
  if (before.height !== tip.height || before.tip !== tip.hash) return `the node's tip ${before.height} is not the index's ${tip.height}`;
  let rules: { status: number; body: unknown };
  const tRules = left();
  try { rules = await rpc.nodeRead("/rules", bounded(tRules, rpc.tipTimeoutMs), base); } catch (e) {
    return budgetEnded(e, tRules, rpc.tipTimeoutMs) ? "the budget was spent before the node's /rules answered" : unanswered("/rules", e);
  }
  const rb = rules.body as Record<string, unknown> | null;
  if (rules.status === 404 || (rules.status < 300 && (!rb || !Object.hasOwn(rb, "switch_on_height")))) {
    return "the node's /rules names no switch_on_height: its release is not a source";
  }
  if (rules.status >= 300 || rb?.ok !== true) return `the node's /rules answered ${rules.status}`;
  if (rb.switch_on_height !== CFG.keyRules.pqHeight) {
    return `the node's switch-on height is ${String(rb.switch_on_height)}, the index's ${String(CFG.keyRules.pqHeight)}: not a source`;
  }
  const disagreements: KeyDisagreement[] = [];
  let checked = 0, disagreementCount = 0, budgetSpent = false, lastSlice: string | null = null, newestAnswered = 0;
  // `bracketed`: an answer that names no tip was compared, so the run stands only if the node's tip did not move.
  let busy: string | null = null, moved = false, bracketed = false;
  for (const address of snap.order) {
    if (left() <= 0) { budgetSpent = true; break; }
    let answer: { status: number; body: unknown };
    const t = left();
    try { answer = await rpc.nodeRead(`/key/${address}`, bounded(t), base); } catch (e) {
      if (e instanceof rpc.NodeBusyError) { busy = unanswered("/key", e); break; }
      if (budgetEnded(e, t)) { budgetSpent = true; break; }
      return unanswered("/key", e);
    }
    const body = answer.body as Record<string, unknown> | null;
    if (answer.status === 404 || (answer.status < 300 && (!body || !Object.hasOwn(body, "key_records_from")))) {
      return "the node's /key names no key_records_from: its release is not a source";
    }
    if (answer.status >= 300 || body?.ok !== true) return `the node's /key answered ${answer.status}${body?.err ? `: ${String(body.err)}` : ""}`;
    if (body.key_records_from !== CFG.keyRules.keyRecordsFrom) {
      return `the node counts key records from ${String(body.key_records_from)}, the index from ${String(CFG.keyRules.keyRecordsFrom)}`;
    }
    const named = Object.hasOwn(body, "tip");
    // The node's tip moved off the index's: every later answer names the new one, so the run ends with what it compared.
    if (named && (body.tip !== tip.hash || body.tip_height !== tip.height)) { moved = true; break; }
    const node = nodeBinding(body.key);
    if (node === undefined) return `the node's /key for ${address} names no binding it can read`;
    if (snap.slice.has(address)) lastSlice = address;
    if (snap.newest.has(address)) newestAnswered++;
    if (!named) {
      // Without a named tip the node may show a record of a block it has not settled (it may yet refuse it), one above
      // the tip: not compared. An answer that names its tip comes from settled state, so such a record is compared.
      if (node !== null && node.height > tip.height) continue;
      bracketed = true;
    }
    const index = snap.keys.get(address) ?? null;
    checked++;
    if (!same(index, node) && ++disagreementCount <= KEY_CHECK_LIST_MAX) disagreements.push({ address, index, node });
  }
  if (bracketed) {
    let after: { height: number; tip: string };
    const tAfter = deadline - Date.now();
    try { after = await rpc.tip(bounded(tAfter, rpc.tipTimeoutMs), base); } catch (e) {
      return budgetEnded(e, tAfter, rpc.tipTimeoutMs) ? "the budget was spent before the node's last /tip answered" : unanswered("/tip", e);
    }
    if (after.height !== before.height || after.tip !== before.tip) return "the node's tip moved during the check";
  }
  if (lastSlice !== null) sliceAfter = lastSlice;
  newestShift += newestAnswered;
  // A run that compared nothing is no comparison: the last real one stays in /health.
  if (checked === 0) {
    if (busy) return busy;
    if (moved) return "the node's tip moved during the check";
    return budgetSpent ? "the budget was spent before any address was compared" : "no address was compared";
  }
  return {
    at_height: tip.height, at_hash: tip.hash, checked, disagreement_count: disagreementCount, disagreements,
    ran_at: Math.floor(Date.now() / 1000), authors_total: snap.total, selected: snap.order.length, budget_spent: budgetSpent,
    records_unreadable: snap.unreadable,
  };
}

/** Why a node read gave no answer: busy (ask again at the next run), or no answer at all. Neither is a disagreement. */
function unanswered(route: string, e: unknown): string {
  if (e instanceof rpc.NodeBusyError) return `the node's ${route} answered busy (${e.reason}): asked again at the next run`;
  return `the node's ${route} did not answer: ${(e as Error).message}`;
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
  if (r.disagreement_count > r.disagreements.length) {
    console.warn(`[keycheck] ${r.disagreement_count} disagreements at ${r.at_height}, the first ${r.disagreements.length} named`);
  }
  if (prev?.skipped) console.warn(`[keycheck] compared ${r.checked} addresses at ${r.at_height}`);
  state = { ran_at: ranAt, skipped: null, compared: r };
}

let running: Promise<void> | null = null;
let due = 0;
/** Starts a run of the check when one is due and none is running, and returns at once: the sync loop never waits on
 *  a run (its store reads and node reads included). The run, when one starts, is returned for tests. */
export function startKeyCheckWhenDue(now = Date.now()): Promise<void> | null {
  if (running || now < due) return null;
  due = now + CFG.keyCheckSecs * 1000;
  running = checkKeysOnce().finally(() => { running = null; });
  return running;
}
