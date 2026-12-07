// A non-positive env knob means "unset", not "configured".
//
// config.ts's num() accepted any finite number, so CSD_INDEX_CHECKPOINT_FLOOR=-1 became the live floor. The
// checkpoint-floor backstop compares `converged < CFG.checkpointFloor`, and converged never goes below scanFrom-1
// (= -1 by default), so a floor of -1 is UNREACHABLE: the backstop was silently disabled while looking configured.
// Every non-positive value now takes the default.
//
// The knob is resolved once at module load, so the several env values are probed in child processes
// (test/_config-probe.ts) rather than by re-importing config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKPOINT_FLOOR_DEFAULT } from "../src/config.js";

type Probed = {
  checkpointFloor: number; scanFrom: number; finalDepth: number; pollSecs: number; maxAheadBlocks: number;
  routePlausibility: boolean; workEscapeCycles: number; powVerifyTimeoutMs: number; routeBlockSecs: number;
  maxSse: number; maxWs: number; maxSubKeys: number; maxStreamBuffer: number; keyCheckMax: number; keyCheckBudgetMs: number;
};
function probeRun(env: Record<string, string | undefined>): { cfg: Probed; stderr: string } {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CSD_")) e[k] = v;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) e[k] = v;
  const r = spawnSync("node_modules/.bin/tsx", ["test/_config-probe.ts"], { env: e, encoding: "utf8" });
  assert.equal(r.status, 0, `config probe exited ${r.status}: ${r.stderr}`);
  return { cfg: JSON.parse(r.stdout), stderr: r.stderr };
}
const probe = (env: Record<string, string | undefined>): Probed => probeRun(env).cfg;

test("I4: CSD_INDEX_CHECKPOINT_FLOOR=-1 no longer becomes the live floor", async () => {
  const c = probe({ CSD_INDEX_CHECKPOINT_FLOOR: "-1" });
  assert.equal(c.checkpointFloor, CHECKPOINT_FLOOR_DEFAULT, "a negative override falls back to the default, as an unset value does");
  assert.ok(c.checkpointFloor > 0, "the floor is a real positive height");
  assert.ok(c.checkpointFloor > c.scanFrom - 1,
    "a floor at or below scanFrom-1 is unreachable (converged never goes below scanFrom-1), i.e. silently disabled");
});

test("I4: the same rule holds for every other knob a typo could disable", async () => {
  const k = probe({ CSD_KEY_CHECK_MAX: "-6", CSD_KEY_CHECK_BUDGET_MS: "0" });
  assert.deepEqual([k.keyCheckMax, k.keyCheckBudgetMs], [256, 30_000], "the key check's cap and budget keep their defaults");
  assert.deepEqual([probe({ CSD_KEY_CHECK_MAX: "40", CSD_KEY_CHECK_BUDGET_MS: "5000" })].map((p) => [p.keyCheckMax, p.keyCheckBudgetMs]), [[40, 5000]]);
  // A cap below 2 leaves one half of the split (newest, slice) empty, and below 1 compares nobody: it takes the default.
  for (const [v, want] of [["1", 256], ["0.5", 256], ["1.9", 256], ["2", 2], ["2.9", 2]] as const) {
    assert.equal(probe({ CSD_KEY_CHECK_MAX: v }).keyCheckMax, want, `CSD_KEY_CHECK_MAX=${v}`);
  }
  const c = probe({ CSD_CONFIRMATIONS_FINAL: "-6", CSD_INDEX_POLL: "-15", CSD_RPC_MAX_AHEAD: "-128" });
  assert.equal(c.finalDepth, 6, "negative finalDepth falls back to the default reorg bound");
  assert.equal(c.pollSecs, 15, "negative poll interval falls back to the default");
  assert.equal(c.maxAheadBlocks, 128, "negative delta cap falls back to the default");
});

// The floor: CSD_INDEX_CHECKPOINT_FLOOR when a positive number, else the number in the file CSD_INDEX_CHECKPOINT_FILE
// names (read as 0.3.14 read its file), else the built-in 38142. The public source names no file of its own: a file
// is read only when the operator names it, and a named file that gives no floor is warned about once, at start.
const FILE_WARNING = /CSD_INDEX_CHECKPOINT_FILE .*checkpoint floor is the built-in 38142/;
function withFiles(run: (file: (text: string) => string, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "csdidx-ckpt-"));
  let n = 0;
  try { run((text) => { const f = join(dir, `ckpt-${n++}`); writeFileSync(f, text); return f; }, dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
function floorRow(env: Record<string, string | undefined>, floor: number, warns: boolean, row: string): void {
  const { cfg, stderr } = probeRun(env);
  assert.equal(cfg.checkpointFloor, floor, row);
  if (warns) assert.match(stderr, FILE_WARNING, `${row}: one warning`);
  else assert.doesNotMatch(stderr, /CSD_INDEX_CHECKPOINT_FILE/, `${row}: no warning`);
}

test("checkpoint floor precedence: neither variable is the built-in, on every host", () => {
  assert.equal(CHECKPOINT_FLOOR_DEFAULT, 38142);
  floorRow({}, 38142, false, "nothing set");
  floorRow({ CSD_INDEX_CHECKPOINT_FILE: "" }, 38142, false, "an empty file variable is unset");
});

test("checkpoint floor precedence: a positive CSD_INDEX_CHECKPOINT_FLOOR wins over the file, which is not read", () => {
  withFiles((file, dir) => {
    floorRow({ CSD_INDEX_CHECKPOINT_FLOOR: "145564", CSD_INDEX_CHECKPOINT_FILE: file("140000\n") }, 145564, false, "floor over a good file");
    floorRow({ CSD_INDEX_CHECKPOINT_FLOOR: "145564", CSD_INDEX_CHECKPOINT_FILE: join(dir, "absent") }, 145564, false, "floor over a missing file");
  });
});

test("checkpoint floor precedence: the file's number when the floor variable gives none", () => {
  withFiles((file) => {
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: file("145564\n") }, 145564, false, "file, floor unset");
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: file(" 145564 \n") }, 145564, false, "file with surrounding whitespace");
    for (const bad of ["", "0", "-1", "abc"]) {
      floorRow({ CSD_INDEX_CHECKPOINT_FLOOR: bad, CSD_INDEX_CHECKPOINT_FILE: file("145564") }, 145564, false, `file, floor ${JSON.stringify(bad)}`);
    }
  });
});

test("checkpoint floor: a file's number below or above the built-in is the floor as written", () => {
  withFiles((file) => {
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: file("1000") }, 1000, false, "below the built-in");
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: file("200000") }, 200000, false, "above the built-in");
  });
});

test("checkpoint floor: a named file that is missing or holds no positive number is the built-in, with one warning naming the path", () => {
  withFiles((file, dir) => {
    const absent = join(dir, "absent");
    const { stderr } = probeRun({ CSD_INDEX_CHECKPOINT_FILE: absent });
    assert.equal(stderr.split("\n").filter((l) => FILE_WARNING.test(l)).length, 1, "exactly one warning line");
    assert.ok(stderr.includes(absent), "the warning names the path");
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: absent }, 38142, true, "missing file");
    floorRow({ CSD_INDEX_CHECKPOINT_FILE: dir }, 38142, true, "a directory, unreadable as a file");
    for (const bad of ["", "0", "-1", "abc", "Infinity", "145564 145565"]) {
      floorRow({ CSD_INDEX_CHECKPOINT_FILE: file(bad) }, 38142, true, `malformed file ${JSON.stringify(bad)}`);
    }
  });
});

test("src/config.ts names no host path for the checkpoint", () => {
  const src = readFileSync(new URL("../src/config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\/opt\/|cairn_substrate|spv-checkpoint/, "a file is read only when CSD_INDEX_CHECKPOINT_FILE names it");
});

test("HAPPY PATH: the production value in CSD_INDEX_CHECKPOINT_FLOOR is the floor in force", async () => {
  assert.equal(probe({ CSD_INDEX_CHECKPOINT_FLOOR: "145564" }).checkpointFloor, 145564);
});

// ── PAIRED HAPPY-PATH: the legitimate shapes resolve exactly as they do today ──
test("HAPPY PATH: unset resolves to the defaults", async () => {
  const c = probe({});
  assert.equal(c.checkpointFloor, CHECKPOINT_FLOOR_DEFAULT);
  assert.equal(c.scanFrom, 0);
  assert.equal(c.finalDepth, 6);
  assert.equal(c.pollSecs, 15);
  assert.equal(c.maxAheadBlocks, 128);
});

test("HAPPY PATH: a legitimate positive override is honored unchanged", async () => {
  assert.equal(probe({ CSD_INDEX_CHECKPOINT_FLOOR: "38142" }).checkpointFloor, 38142);
  assert.equal(probe({ CSD_INDEX_CHECKPOINT_FLOOR: "3" }).checkpointFloor, 3, "the low floor the checkpoint-floor suite relies on");
  assert.equal(probe({ CSD_CONFIRMATIONS_FINAL: "12" }).finalDepth, 12);
});

test("HAPPY PATH: an empty string and zero still mean 'unset', exactly as before", async () => {
  assert.equal(probe({ CSD_INDEX_CHECKPOINT_FLOOR: "" }).checkpointFloor, CHECKPOINT_FLOOR_DEFAULT);
  assert.equal(probe({ CSD_INDEX_CHECKPOINT_FLOOR: "0" }).checkpointFloor, CHECKPOINT_FLOOR_DEFAULT);
  assert.equal(probe({ CSD_INDEX_FROM: "0" }).scanFrom, 0, "scanFrom's own default is 0, so an explicit 0 is a no-op");
});

// The rpc.ts and stream.ts knobs are parsed here like every other knob. Before, each call site parsed its
// own: a garbage CSD_RPC_BLOCK_SECS became NaN and switched the route delta cap off (`claimed > NaN` is
// false), and a garbage CSD_INDEX_MAX_SSE or CSD_INDEX_MAX_SSE_BUFFER removed that bound the same way.
const RPC_STREAM_KEYS = {
  CSD_RPC_WORK_ESCAPE: "workEscapeCycles", CSD_RPC_POW_TIMEOUT: "powVerifyTimeoutMs", CSD_RPC_BLOCK_SECS: "routeBlockSecs",
  CSD_INDEX_MAX_SSE: "maxSse", CSD_INDEX_MAX_WS: "maxWs", CSD_INDEX_MAX_SUB: "maxSubKeys", CSD_INDEX_MAX_SSE_BUFFER: "maxStreamBuffer",
} as const;
const RPC_STREAM_DEFAULTS = { workEscapeCycles: 20, powVerifyTimeoutMs: 5000, routeBlockSecs: 120, maxSse: 500, maxWs: 500, maxSubKeys: 1000, maxStreamBuffer: 4 * 1024 * 1024 };

test("HAPPY PATH: the rpc and stream knobs default as their call sites did, and the plausibility gate is on", async () => {
  const c = probe({});
  for (const [k, d] of Object.entries(RPC_STREAM_DEFAULTS)) assert.equal(c[k as keyof Probed], d, k);
  assert.equal(c.routePlausibility, true);
});

test("HAPPY PATH: a legitimate positive override of each rpc and stream knob is honored", async () => {
  const env: Record<string, string> = {};
  Object.keys(RPC_STREAM_KEYS).forEach((k, i) => { env[k] = String(7 + i); });
  const c = probe(env);
  Object.entries(RPC_STREAM_KEYS).forEach(([k, f], i) => assert.equal(c[f], 7 + i, k));
});

test("a garbage, empty, zero or negative rpc or stream knob falls back to its default", async () => {
  for (const bad of ["abc", "", "0", "-3"]) {
    const env: Record<string, string> = {};
    for (const k of Object.keys(RPC_STREAM_KEYS)) env[k] = bad;
    const c = probe(env);
    for (const [k, f] of Object.entries(RPC_STREAM_KEYS)) assert.equal(c[f], RPC_STREAM_DEFAULTS[f], `${k}=${JSON.stringify(bad)}`);
  }
});

test("CSD_RPC_ROUTE_PLAUSIBILITY: only 0 turns the gate off", async () => {
  assert.equal(probe({ CSD_RPC_ROUTE_PLAUSIBILITY: "0" }).routePlausibility, false);
  assert.equal(probe({ CSD_RPC_ROUTE_PLAUSIBILITY: "1" }).routePlausibility, true);
  assert.equal(probe({ CSD_RPC_ROUTE_PLAUSIBILITY: "" }).routePlausibility, true);
});
