// Pure decoding helpers: recover addresses from scripts and classify a tx by its
// CSD app action. No DB, no network: unit-testable in isolation.
//   script_pubkey (p2pkh)   = the 20-byte addr hash, hex
// Nothing here reads a signature area: a record's author is the owner of the coin its input 0 spends (indexer.ts
// writeBlock). addrFromScriptPubkey is csd-crypto's since 0.1.19: the node's address parser (parse_addr20), which also
// accepts surrounding whitespace; the node's RPC writes every script_pubkey as 0x + 40 lowercase hex.

/** addr20 (lowercase 0x form) from an output script_pubkey; null for anything the node's parser refuses. */
export { addrFromScriptPubkey } from "@inversealtruism/csd-crypto";

/** A Propose's domain or uri as both stores keep it: each U+0000 becomes U+0001 (Postgres TEXT refuses U+0000, and
 *  node:sqlite on Node 22 reads TEXT only up to it). JSON refuses both unescaped, so the stored text parses as JSON exactly when
 *  the node's does (test/storable-text.test.ts). */
export function storableText(s: string): string {
  return s.replaceAll("\u0000", "\u0001");
}

/** A transaction's locktime as the node prints it, a u32; null for anything else, which the store keeps as unknown. */
export function txLocktime(tx: { locktime?: unknown }): number | null {
  const v = tx.locktime;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff ? v : null;
}

export type AppType = "Propose" | "Attest" | "Coinbase" | "Transfer";

/** Classify a tx by its app field; `isCoinbase` is decided by the caller (pos 0). */
export function appType(tx: { app?: any }, isCoinbase: boolean): AppType {
  if (isCoinbase) return "Coinbase";
  const t = tx.app && typeof tx.app === "object" ? tx.app.type : undefined;
  if (t === "Propose") return "Propose";
  if (t === "Attest") return "Attest";
  return "Transfer";
}
