// Not a suite (the runner globs test/*.test.ts). The K and H a test means, whatever heights the installed csd-codec
// names: CFG.keyRules is set to the pair after config's own check against a codec that names neither, so a pair the
// fold refuses still throws. The settings (CSD_KEY_RECORDS_FROM, CSD_PQ_HEIGHT) are not the way in: a setting that
// differs from a height the codec names stops the start (test/config-key-rules.test.ts). Call it after the test's
// other process.env settings, since it loads src/config.ts, which reads them once.
import type { KeyRecordRules } from "@inversealtruism/csd-light";

export const UNNAMED: KeyRecordRules = { keyRecordsFrom: null, pqHeight: null };

/** Sets CFG.keyRules to K `keyRecordsFrom` and H `pqHeight` (null: unnamed) and returns them. */
export async function useKeyRules(keyRecordsFrom: number | null, pqHeight: number | null): Promise<KeyRecordRules> {
  const { CFG, keyRulesFrom } = await import("../src/config.js");
  CFG.keyRules = keyRulesFrom({ keyRecordsFrom, pqHeight }, UNNAMED);
  return CFG.keyRules;
}
