// Loaded by scripts/named-run.mjs into every process of a named run (NODE_OPTIONS --import): csd-codec's ESM build
// is read with PQ_HEIGHT and KEY_RECORDS_FROM at the run's heights (a load hook), and its CJS build is compiled the
// same way into the require cache, since tsx's require path does not pass through load hooks.
import { readFileSync } from "node:fs";
import Module, { createRequire, registerHooks } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NAMED_ENV, heightsOf, nameHeights } from "./named-run.mjs";

const { h, k } = heightsOf(process.env[NAMED_ENV]);
const req = createRequire(import.meta.url);
const esm = fileURLToPath(import.meta.resolve("@inversealtruism/csd-codec"));
const cjs = req.resolve("@inversealtruism/csd-codec");

registerHooks({
  load(url, context, next) {
    const r = next(url, context);
    return url.startsWith("file:") && fileURLToPath(url) === esm ? { ...r, source: nameHeights(String(r.source), h, k) } : r;
  },
});

const m = new Module(cjs);
m.filename = cjs;
m.paths = Module._nodeModulePaths(dirname(cjs));
m._compile(nameHeights(readFileSync(cjs, "utf8"), h, k), cjs);
m.loaded = true;
Module._cache[cjs] = m;
