// CSD_INDEX_PG_SCHEMA names a Postgres schema: its letters, digits and underscores are kept, and a value that keeps
// none, or keeps one that starts with a digit, stops the start with a message naming the setting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const probe = (schema: string) => {
  const e: Record<string, string> = {};
  for (const [n, v] of Object.entries(process.env)) if (v !== undefined && !n.startsWith("CSD_")) e[n] = v;
  e.CSD_INDEX_PG_SCHEMA = schema;
  return spawnSync("node_modules/.bin/tsx", ["test/_config-probe.ts"], { env: e, encoding: "utf8" });
};

test("a schema that keeps no letter, digit or underscore, or starts with a digit, stops the start", () => {
  for (const bad of ["", "---", "9abc", "1-x"]) {
    const out = probe(bad);
    assert.notEqual(out.status, 0, `${JSON.stringify(bad)}: the start goes on`);
    assert.match(out.stderr, /CSD_INDEX_PG_SCHEMA/, JSON.stringify(bad));
  }
});

test("HAPPY PATH: a schema name is kept, and other characters are dropped as before", () => {
  assert.equal(JSON.parse(probe("t_key_map").stdout).pgSchema, "t_key_map");
  assert.equal(JSON.parse(probe("public").stdout).pgSchema, "public");
  assert.equal(JSON.parse(probe("t-x;y").stdout).pgSchema, "txy");
});
