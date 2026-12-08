// K and H of the key map: a setting left unset takes csd-codec's KEY_RECORDS_FROM and PQ_HEIGHT; a setting that
// differs from a height the codec names stops the start; with the codec's heights null (today) the settings decide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KEY_RECORDS_FROM, PQ_HEIGHT } from "@inversealtruism/csd-codec";

process.env.CSD_INDEX_PG_SCHEMA = "t_config_key_rules";
const { keyRulesFrom } = await import("../src/config.js");
const NONE = { keyRecordsFrom: null, pqHeight: null };

test("unset settings take the codec's named K and H; equal settings pass; a differing one stops the start", () => {
  const codec = { keyRecordsFrom: 1000, pqHeight: 2000 };
  assert.deepEqual(keyRulesFrom(NONE, codec), codec);
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: 1000, pqHeight: 2000 }, codec), codec);
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2000 }, codec), codec);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: 999, pqHeight: null }, codec), /CSD_KEY_RECORDS_FROM=999 differs from 1000/);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2001 }, codec), /CSD_PQ_HEIGHT=2001 differs from 2000/);
});

test("HAPPY PATH: with the codec's heights null the settings decide, and the pinned codec names none today", () => {
  assert.equal(KEY_RECORDS_FROM, null);
  assert.equal(PQ_HEIGHT, null);
  assert.deepEqual(keyRulesFrom({ keyRecordsFrom: 1000, pqHeight: 2000 }, NONE), { keyRecordsFrom: 1000, pqHeight: 2000 });
  assert.deepEqual(keyRulesFrom(NONE, NONE), NONE);
  assert.throws(() => keyRulesFrom({ keyRecordsFrom: null, pqHeight: 2000 }, NONE), /CSD_PQ_HEIGHT/);
});
