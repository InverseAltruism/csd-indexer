#!/usr/bin/env node
// The suite with H and K named: `npm test` with the installed csd-codec's PQ_HEIGHT and KEY_RECORDS_FROM set to test
// heights in every process the run starts (scripts/named-codec.mjs, loaded through NODE_OPTIONS), node_modules left
// as installed. Exits 1 on any failed test but EXPECTED_RED, the pin of the heights the node's release names, which
// the test heights differ from, and also when that pin passes: then the codec was not named.
// Run: node scripts/named-run.mjs [--h <H>] [--k <K>]   (npm run test:named)
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The test heights, K below H, far above every height a fixture of this suite uses. */
export const TEST_H = 176_000;
export const TEST_K = 175_000;
/** The environment variable that carries "H,K" to scripts/named-codec.mjs in each process. */
export const NAMED_ENV = "NAMED_RUN_HEIGHTS";

export const EXPECTED_RED = { file: "test/config-key-rules.test.ts", name: "the pinned csd-codec names the K and H of the node's release" };

/**
 * csd-codec's built source with PQ_HEIGHT and KEY_RECORDS_FROM set to `h` and `k`, whatever value each line holds
 * (null, 176000 or esbuild's 176e3). Throws unless each declaration occurs exactly once, so a change of their form
 * stops the run instead of running it unnamed.
 * @param {string} src @param {number} h @param {number} k @returns {string}
 */
export function nameHeights(src, h, k) {
  let out = src;
  for (const [name, v] of /** @type {const} */ ([["PQ_HEIGHT", h], ["KEY_RECORDS_FROM", k]])) {
    const re = new RegExp(`^var ${name} = [^;\\n]+;$`, "gm");
    const n = out.match(re)?.length ?? 0;
    if (n !== 1) throw new Error(`named-run: csd-codec declares "var ${name} = ...;" ${n} times, not once`);
    out = out.replace(re, `var ${name} = ${v};`);
  }
  return out;
}

/** "H,K" as two heights with 1 <= K <= H < 2^32; throws otherwise. @param {string | undefined} raw */
export function heightsOf(raw) {
  const parts = String(raw ?? "").split(",");
  const [h, k] = parts.map(Number);
  if (parts.length !== 2 || !Number.isSafeInteger(h) || !Number.isSafeInteger(k) || k < 1 || k > h || h > 0xffff_ffff)
    throw new Error(`named-run: ${NAMED_ENV}=${JSON.stringify(raw)} is not "H,K" with 1 <= K <= H < 2^32`);
  return { h, k };
}

/**
 * The run's verdict from its failed tests ({ file, name } each, a file that fails outside a test with its path as
 * name): exit 0 only when EXPECTED_RED is the one failure.
 * @param {Array<{ file: string, name: string }>} failed
 */
export function verdict(failed) {
  const isExpected = (/** @type {{ file: string, name: string }} */ f) => f.file.endsWith(EXPECTED_RED.file) && f.name === EXPECTED_RED.name;
  const red = failed.filter((f) => !isExpected(f));
  const expected = failed.length - red.length;
  return { red, expected, code: red.length === 0 && expected === 1 ? 0 : 1 };
}

/**
 * The run's exit code from the runner's spawnSync result and the reporter's file `out`: 0 only when the runner ended
 * by itself with status 1 (node:test's exit with a failed test), the file exists and its verdict is 0. A runner killed
 * by a signal, one that did not start, or one that wrote no file is red, whatever the file holds.
 * @param {{ status: number | null, signal: string | null, error?: Error }} run @param {string} out
 */
export function judgeRun(run, out) {
  let failed = null;
  try {
    failed = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") throw e;
  }
  const v = verdict(failed ?? []);
  const ended = !run.error && run.signal === null && run.status === 1 && failed !== null;
  return { ...v, wrote: failed !== null, code: ended && v.code === 0 ? 0 : 1 };
}

/** The test reporter (`--test-reporter`): one JSON line per failed test, a file's or a suite's own failure included;
 *  a suite that failed only because a test in it failed ("subtestsFailed") is left out, the test is reported. */
export default async function* failures(/** @type {AsyncIterable<{ type: string, data: any }>} */ source) {
  for await (const { type, data } of source) {
    if (type === "test:fail" && data.details?.error?.failureType !== "subtestsFailed") yield `${JSON.stringify({ file: data.file ?? "", name: data.name })}\n`;
  }
}

function main() {
  const a = { h: TEST_H, k: TEST_K };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--h") a.h = Number(argv[i + 1]);
    else if (argv[i] === "--k") a.k = Number(argv[i + 1]);
    else throw new Error(`named-run: unknown argument ${argv[i]}`);
  }
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const heights = `${a.h},${a.k}`;
  heightsOf(heights);
  const env = { ...process.env, [NAMED_ENV]: heights, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(join(root, "scripts/named-codec.mjs")).href}`.trim() };
  const tsx = join(root, "node_modules/.bin/tsx");
  const check = spawnSync(tsx, ["--input-type=module", "-e", `import { PQ_HEIGHT as h, KEY_RECORDS_FROM as k } from "@inversealtruism/csd-codec";
    import { createRequire } from "node:module";
    const c = createRequire(process.cwd() + "/")("@inversealtruism/csd-codec");
    console.log(JSON.stringify([h, k, c.PQ_HEIGHT, c.KEY_RECORDS_FROM]));`], { cwd: root, env, encoding: "utf8" });
  if (check.stdout.trim() !== JSON.stringify([a.h, a.k, a.h, a.k])) {
    console.error(`named-run: the codec is not named in a run's process: ${check.stdout}${check.stderr}`);
    process.exit(1);
  }
  const dir = mkdtempSync(join(tmpdir(), "csd-idx-named-"));
  const out = join(dir, "failed.jsonl");
  const files = readdirSync(join(root, "test")).filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/${f}`);
  let run, v;
  try {
    run = spawnSync(tsx, ["--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${pathToFileURL(fileURLToPath(import.meta.url)).href}`, `--test-reporter-destination=${out}`, ...files],
    { cwd: root, env, stdio: "inherit" });
    v = judgeRun(run, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const f of v.red) console.error(`named-run: red: ${f.file}: ${f.name}`);
  if (!v.wrote) console.error("named-run: the runner wrote no list of failed tests");
  console.log(`named run (H ${a.h}, K ${a.k}): suite exit ${run.status}${run.signal ? ` (${run.signal})` : ""}${run.error ? ` (${run.error.message})` : ""}, ${v.red.length} red, ${v.expected} expected (${EXPECTED_RED.name})`);
  process.exit(v.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
