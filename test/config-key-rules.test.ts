// K and H of the key map: a setting left unset takes csd-codec's KEY_RECORDS_FROM and PQ_HEIGHT; a setting that
// differs from a height the codec names stops the start; with the codec's heights null the settings decide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KEY_RECORDS_FROM, PQ_HEIGHT } from "@inversealtruism/csd-codec";
import { useKeyRules } from "./_key-rules.js";

process.env.CSD_INDEX_PG_SCHEMA = "t_config_key_rules";
const { CFG, keyRulesFrom } = await import("../src/config.js");
const NONE = { keyRecordsFrom: null, pqHeight: null };

test("unset settings take the codec's named K and H; equal settings pass; a differing one stops the start", () => {
  const codec = { keyRecordsFrom: 1000, pqHeight: 2000 };
  assert.deepEqual(keyRulesFrom(NONE, codec), codec);
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: 1000, pqHeight: 2000 }, codec), codec);
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2000 }, codec), codec);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: 999, pqHeight: null }, codec), /CSD_KEY_RECORDS_FROM=999 differs from 1000/);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2001 }, codec), /CSD_PQ_HEIGHT=2001 differs from 2000/);
});

// The pin of the heights the node's release names; scripts/named-run.mjs names other heights and expects it red and
// nothing else.
test("the pinned csd-codec names the K and H of the node's release", () => {
  assert.equal(KEY_RECORDS_FROM, 165_000);
  assert.equal(PQ_HEIGHT, 168_000);
});

test("HAPPY PATH: with the codec's heights null the settings decide", () => {
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: 1000, pqHeight: 2000 }, NONE), { keyRecordsFrom: 1000, pqHeight: 2000 });
  assert.deepEqual(keyRulesFrom(NONE, NONE), NONE);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2000 }, NONE), /CSD_PQ_HEIGHT/);
});

test("useKeyRules sets a test's pair through the fold's check; what it returns puts the pair before back", async () => {
  const before = CFG.keyRules;
  const restore = await useKeyRules(3, 6);
  assert.deepEqual(CFG.keyRules, { keyRecordsFrom: 3, pqHeight: 6 });
  await assert.rejects(useKeyRules(null, 6), /CSD_PQ_HEIGHT/);
  assert.deepEqual(CFG.keyRules, { keyRecordsFrom: 3, pqHeight: 6 });
  restore();
  assert.equal(CFG.keyRules, before);
});
