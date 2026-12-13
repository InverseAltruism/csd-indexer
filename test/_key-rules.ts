// Not a suite (the runner globs test/*.test.ts). The K and H a test means, whatever heights the installed csd-codec
// names: CFG.keyRules is set to the pair after config's own check against a codec that names neither, so a pair the
// fold refuses still throws. The settings (CSD_KEY_RECORDS_FROM, CSD_PQ_HEIGHT) are not the way in: a setting that
// differs from a height the codec names stops the start (test/config-key-rules.test.ts). Call it after the test's
// other process.env settings, since it loads src/config.ts, which reads them once. Called once at a file's top level,
// the pair holds for the whole file (each test file runs in its own process). Called inside a test, the pair holds
// until the returned function puts the one before back: call it in a finally or t.after, since the routes and the key
// check read CFG.keyRules per call and the /exposure memo keys on the tip only.
import type { KeyRecordRules } from "@inversealtruism/csd-light";

export const UNNAMED: KeyRecordRules = { keyRecordsFrom: null, pqHeight: null };

/** Sets CFG.keyRules to K `keyRecordsFrom` and H `pqHeight` (null: unnamed); returns what restores the pair before. */
export async function useKeyRules(keyRecordsFrom: number | null, pqHeight: number | null): Promise<() => void> {
  const { CFG, keyRulesFrom } = await import("../src/config.js");
  const before = CFG.keyRules;
  CFG.keyRules = keyRulesFrom({ keyRecordsFrom, pqHeight }, UNNAMED);
  return () => { CFG.keyRules = before; };
}
