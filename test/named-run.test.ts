// scripts/named-run.mjs, the suite run with csd-codec naming H and K: the codec's lines are named whatever value they
// hold (null, decimal digits or esbuild's 176e3 form) and a form that does not occur exactly once stops the run; every
// process the run starts reads the named heights through both builds of the codec; the run passes only when the codec's
// pin of the release's heights is its one failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Failed = { file: string; name: string };
type NamedRun = {
  EXPECTED_RED: Failed;
  NAMED_ENV: string;
  nameHeights(src: string, h: number, k: number): string;
  heightsOf(raw: string | undefined): { h: number; k: number };
  verdict(failed: Failed[]): { red: Failed[]; expected: number; code: number };
  judgeRun(run: { status: number | null; signal: string | null; error?: Error }, out: string): { red: Failed[]; wrote: boolean; code: number };
};
// A computed specifier: the script is plain .mjs outside tsconfig's include, so it is typed here.
const { EXPECTED_RED, NAMED_ENV, heightsOf, nameHeights, verdict, judgeRun }: NamedRun = await import(new URL("../scripts/named-run.mjs", import.meta.url).href);

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("each declaration is named whatever value it holds; a form that is not there exactly once stops the run", () => {
  for (const v of ["null", "176000", "176e3"]) {
    const src = `var X = 1;\nvar PQ_HEIGHT = ${v};\nvar KEY_RECORDS_FROM = ${v};\n`;
    assert.equal(nameHeights(src, 9000, 8000), "var X = 1;\nvar PQ_HEIGHT = 9000;\nvar KEY_RECORDS_FROM = 8000;\n", v);
  }
  assert.throws(() => nameHeights("var PQ_HEIGHT = null;\n", 9000, 8000), /KEY_RECORDS_FROM.* 0 times/);
  assert.throws(() => nameHeights("var PQ_HEIGHT = null;\nvar PQ_HEIGHT = null;\nvar KEY_RECORDS_FROM = null;\n", 9000, 8000), /PQ_HEIGHT.* 2 times/);
  assert.throws(() => nameHeights("export const PQ_HEIGHT = null;\nvar KEY_RECORDS_FROM = null;\n", 9000, 8000), /PQ_HEIGHT.* 0 times/);
  assert.deepEqual(heightsOf("9000,8000"), { h: 9000, k: 8000 });
  for (const bad of [undefined, "", "8000,9000", "9000,0", "9000", "9e3,8e3x", "9000,8000,1", "9000,8000,"]) assert.throws(() => heightsOf(bad), new RegExp(NAMED_ENV));
});

test("HAPPY PATH: a process of the run reads the named heights from the codec's ESM and CJS builds", () => {
  const r = spawnSync("node_modules/.bin/tsx", ["--input-type=module", "-e", `import { PQ_HEIGHT, KEY_RECORDS_FROM } from "@inversealtruism/csd-codec";
    import { createRequire } from "node:module";
    const c = createRequire(process.cwd() + "/")("@inversealtruism/csd-codec");
    console.log(JSON.stringify([PQ_HEIGHT, KEY_RECORDS_FROM, c.PQ_HEIGHT, c.KEY_RECORDS_FROM]));`],
  { cwd: ROOT, encoding: "utf8", env: { ...process.env, [NAMED_ENV]: "9000,8000", NODE_OPTIONS: "--import ./scripts/named-codec.mjs" } });
  assert.equal(r.stdout.trim(), "[9000,8000,9000,8000]", r.stderr);
});

test("the run passes only with the codec's pin as its one failure", () => {
  const pin = { file: `/x/${EXPECTED_RED.file}`, name: EXPECTED_RED.name };
  assert.equal(verdict([pin]).code, 0);
  assert.equal(verdict([]).code, 1, "the pin passed: the codec was not named");
  assert.equal(verdict([pin, { file: "/x/test/key-map.test.ts", name: "a test" }]).code, 1);
  assert.equal(verdict([pin, { file: "/x/test/key-map.test.ts", name: "/x/test/key-map.test.ts" }]).red.length, 1, "a file that stops at load");
  assert.equal(verdict([{ file: "/x/test/other.test.ts", name: EXPECTED_RED.name }]).code, 1);
});

test("a runner killed, not started or that wrote no list is red; HAPPY PATH: one that ended with the pin alone passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "csd-idx-named-test-"));
  try {
    const out = join(dir, "failed.jsonl");
    writeFileSync(out, `${JSON.stringify({ file: `/x/${EXPECTED_RED.file}`, name: EXPECTED_RED.name })}\n`);
    const node = (code: string) => spawnSync(process.execPath, ["-e", code]);
    const failedRun = node("process.exit(1)");
    assert.equal(judgeRun(failedRun, out).code, 0);
    const killed = node("process.kill(process.pid, 'SIGKILL')");
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(judgeRun(killed, out).code, 1, "killed after the pin's line");
    assert.equal(judgeRun(spawnSync(join(dir, "no-such-runner")), out).code, 1, "not started");
    assert.equal(judgeRun(node("process.exit(0)"), out).code, 1, "a run whose pin is red exits 1");
    const none = judgeRun(failedRun, join(dir, "never-written.jsonl"));
    assert.deepEqual([none.code, none.wrote], [1, false], "no list written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the reporter lists a suite's own failure and a failed test, not the suite that failed only through it", () => {
  const dir = mkdtempSync(join(tmpdir(), "csd-idx-named-test-"));
  try {
    writeFileSync(join(dir, "s.test.mjs"), `import { describe, it, after } from "node:test";
      describe("a suite whose after hook throws", () => { after(() => { throw new Error("after"); }); it("passes", () => {}); });
      describe("a suite with a failed test", () => { it("fails", () => { throw new Error("red"); }); });`);
    const out = join(dir, "failed.jsonl");
    const r = spawnSync(process.execPath, ["--test", `--test-reporter=${new URL("../scripts/named-run.mjs", import.meta.url).href}`,
      `--test-reporter-destination=${out}`, "s.test.mjs"], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    assert.equal(r.status, 1, r.stderr);
    const names = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as Failed).name).sort();
    assert.deepEqual(names, ["a suite whose after hook throws", "fails"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
