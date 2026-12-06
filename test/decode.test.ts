// Pure decode helpers: the address of an output script and a transaction's kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addrFromScriptPubkey, appType } from "../src/decode.js";

test("addrFromScriptPubkey accepts a 20-byte p2pkh and rejects others", () => {
  assert.equal(addrFromScriptPubkey("0x71be963d6bb383c4b654954b84795f16476b0b94"), "0x71be963d6bb383c4b654954b84795f16476b0b94");
  assert.equal(addrFromScriptPubkey("71be963d6bb383c4b654954b84795f16476b0b94"), "0x71be963d6bb383c4b654954b84795f16476b0b94");
  assert.equal(addrFromScriptPubkey(null), null);
  assert.equal(addrFromScriptPubkey("0xabc"), null);
});

test("appType classifies coinbase, Propose, Attest, and Transfer", () => {
  assert.equal(appType({}, true), "Coinbase");
  assert.equal(appType({ app: { type: "Propose" } }, false), "Propose");
  assert.equal(appType({ app: { type: "Attest" } }, false), "Attest");
  assert.equal(appType({ app: { type: "None" } }, false), "Transfer");
  assert.equal(appType({}, false), "Transfer");
});
