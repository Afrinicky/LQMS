/**
 * The shapes this laboratory writes its numbers in, held where everything can
 * read them.
 *
 * A patient number and a specimen barcode look different in every hospital.
 * St Elizabeth writes patients as three letters and four digits — AAN2667 —
 * and barcodes as digits alone, year, month and a running number, so
 * 2611002770 is sample 2770 of November 2026. Those are the defaults and they
 * are only defaults: another laboratory sets its own here and nothing in the
 * system has to be changed for it.
 *
 * Loaded once as the server starts, and again whenever an administrator
 * changes them, so one answer serves the bridge, the report and the filler.
 */
import {
  DEFAULT_IDENTITY_RULES, setIdentityRules, identityRules, type IdentityRules,
} from '../../shared/constants/identity.js';
import {
  MAX_DECIMALS, precisionOverrides, setPrecisionOverrides,
} from '../../shared/constants/reportingPrecision.js';

type DB = any;
type DbGetter = () => DB;

const KEY = 'identity.rules';

function read(db: DB): IdentityRules {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_IDENTITY_RULES };
    const stored = JSON.parse(row.value) as Partial<IdentityRules>;
    return {
      patientId: typeof stored?.patientId === 'string' ? stored.patientId : DEFAULT_IDENTITY_RULES.patientId,
      barcode: typeof stored?.barcode === 'string' ? stored.barcode : DEFAULT_IDENTITY_RULES.barcode,
    };
  } catch {
    return { ...DEFAULT_IDENTITY_RULES };
  }
}

/** Adopt the stored shapes. Safe to call before anything has been saved. */
export function installIdentityRules(getDb: DbGetter): IdentityRules {
  try { return setIdentityRules(read(getDb())); }
  catch { return setIdentityRules(DEFAULT_IDENTITY_RULES); }
}

export function currentIdentityRules(): IdentityRules {
  return identityRules();
}

/**
 * Would this pattern do anything?
 *
 * A pattern that cannot compile is refused outright. One that compiles but
 * matches none of the examples it is meant to match is refused too, because
 * the alternative is a laboratory saving a typo and quietly losing every
 * identifier it has — `^[A-Za-z]{3}[0-9]{4` is legal JavaScript, where the
 * unterminated brace becomes literal text, and it matches nothing at all.
 */
export function checkPattern(pattern: string, examples: string[]): { ok: boolean; note?: string } {
  const text = String(pattern ?? '').trim();
  if (!text) return { ok: true };
  let rule: RegExp;
  try { rule = new RegExp(text); }
  catch (error) { return { ok: false, note: `That is not a valid pattern: ${(error as Error).message}` }; }
  if (!examples.length) return { ok: true };
  const matched = examples.filter(example => rule.test(example));
  if (!matched.length) {
    return {
      ok: false,
      note: `That pattern matches none of the examples (${examples.slice(0, 3).join(', ')}), `
        + 'so every identifier of that kind would stop being recognised. Check it before saving.',
    };
  }
  return { ok: true };
}

/** Save and adopt. The caller has already checked the patterns. */
export function saveIdentityRules(getDb: DbGetter, rules: Partial<IdentityRules>): IdentityRules {
  const next: IdentityRules = {
    patientId: typeof rules?.patientId === 'string' ? rules.patientId.trim() : DEFAULT_IDENTITY_RULES.patientId,
    barcode: typeof rules?.barcode === 'string' ? rules.barcode.trim() : DEFAULT_IDENTITY_RULES.barcode,
  };
  getDb().prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(KEY, JSON.stringify(next));
  return setIdentityRules(next);
}


/* ============================================================================
   Reporting precision
   ----------------------------------------------------------------------------
   How many decimal places each parameter is written to. The built-in table
   follows the ordinary convention — creatinine as a whole number in umol/L
   and to two places in mg/dL, enzymes as whole numbers — and a laboratory
   that reports differently overrides the entries it disagrees with.
   ========================================================================= */
const PRECISION_KEY = 'reporting.precision';

/** Adopt the stored overrides. Safe before anything has been saved. */
export function installReportingPrecision(getDb: DbGetter): Record<string, number> {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(PRECISION_KEY) as
      { value: string } | undefined;
    setPrecisionOverrides(row?.value ? JSON.parse(row.value) : {});
  } catch {
    setPrecisionOverrides({});
  }
  return precisionOverrides();
}

export function currentPrecisionOverrides(): Record<string, number> {
  return precisionOverrides();
}

/**
 * Save and adopt. A key is `ANALYTE` or `ANALYTE|UNIT`; a value outside
 * 0 to MAX_DECIMALS is refused rather than stored, since a result written to
 * nine places is the fault this exists to correct.
 */
export function saveReportingPrecision(getDb: DbGetter, rules: Record<string, unknown>): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [key, raw] of Object.entries(rules ?? {})) {
    const name = String(key).trim().toUpperCase();
    const decimals = Number(raw);
    if (!name) continue;
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
      throw new Error(`${name}: decimal places must be a whole number between 0 and ${MAX_DECIMALS}.`);
    }
    next[name] = decimals;
  }
  getDb().prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(PRECISION_KEY, JSON.stringify(next));
  setPrecisionOverrides(next);
  return precisionOverrides();
}
