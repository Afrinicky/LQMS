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
import {
  DEFAULT_EXTREME_LIMITS, extremeLimits, limitsAreCustom, normaliseLimits, setExtremeLimits,
  type ExtremeLimit,
} from '../../shared/constants/extremeValues.js';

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


/* ============================================================================
   How the Result Filler looks
   ----------------------------------------------------------------------------
   The panel is an operational surface. Nothing on it is adjustable there,
   because a bench that finds a slider under the Confirm button is a bench
   about to press the wrong thing. Appearance is set here, once, by an
   administrator, and every panel reads it.

   Transparency is clamped on both sides. Below about .55 the page behind
   starts competing with the result values, and a figure somebody is about to
   put in a patient's record is the last thing that should be hard to read.
   ========================================================================= */
const DISPLAY_KEY = 'filler.display';

export interface FillerDisplay {
  /** 0.55 to 1. How opaque the panel's surface is over the page. */
  surfaceOpacity: number;
  /** 0 to 40 pixels of background blur behind it. */
  blur: number;
  /** The title bar. */
  headerColour: string;
  /** Buttons and the focus ring. */
  accent: string;
  /** 0.85 to 1.3 against the panel's own type scale. */
  fontScale: number;
  /** Empty means the system's own interface font. */
  fontFamily: string;
}

export const DEFAULT_FILLER_DISPLAY: FillerDisplay = {
  surfaceOpacity: 0.82,
  blur: 22,
  headerColour: '#16284B',
  accent: '#1B3A6B',
  fontScale: 1,
  fontFamily: '',
};

const COLOUR = /^#[0-9A-Fa-f]{6}$/;

function clamp(value: unknown, low: number, high: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(high, Math.max(low, n));
}

function readDisplay(db: DB): FillerDisplay {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(DISPLAY_KEY) as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_FILLER_DISPLAY };
    return normaliseDisplay(JSON.parse(row.value));
  } catch {
    return { ...DEFAULT_FILLER_DISPLAY };
  }
}

export function normaliseDisplay(input: Partial<FillerDisplay> | null | undefined): FillerDisplay {
  const value = input ?? {};
  return {
    surfaceOpacity: clamp(value.surfaceOpacity, 0.55, 1, DEFAULT_FILLER_DISPLAY.surfaceOpacity),
    blur: Math.round(clamp(value.blur, 0, 40, DEFAULT_FILLER_DISPLAY.blur)),
    headerColour: COLOUR.test(String(value.headerColour ?? '')) ? String(value.headerColour) : DEFAULT_FILLER_DISPLAY.headerColour,
    accent: COLOUR.test(String(value.accent ?? '')) ? String(value.accent) : DEFAULT_FILLER_DISPLAY.accent,
    fontScale: clamp(value.fontScale, 0.85, 1.3, DEFAULT_FILLER_DISPLAY.fontScale),
    // A font the bench computer does not have falls back to the system's own,
    // so an unknown name costs nothing.
    fontFamily: String(value.fontFamily ?? '').trim().slice(0, 120),
  };
}

export function currentFillerDisplay(getDb: DbGetter): FillerDisplay {
  try { return readDisplay(getDb()); } catch { return { ...DEFAULT_FILLER_DISPLAY }; }
}

export function saveFillerDisplay(getDb: DbGetter, input: Partial<FillerDisplay>): FillerDisplay {
  const next = normaliseDisplay(input);
  getDb().prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(DISPLAY_KEY, JSON.stringify(next));
  return next;
}

/* ============================================================================
   Results too extreme to calculate from
   ----------------------------------------------------------------------------
   Held exactly as the reporting-precision overrides are: a module-level list
   the host fills from the database before it serves anything, and replaces
   when an administrator saves. Unset, the built-in limits apply.
   ========================================================================= */
const EXTREMES_KEY = 'calculation.extremeLimits';

/** Adopt the stored limits. Safe before anything has been saved. */
export function installExtremeLimits(getDb: DbGetter): ExtremeLimit[] {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(EXTREMES_KEY) as
      { value: string } | undefined;
    setExtremeLimits(row?.value ? normaliseLimits(JSON.parse(row.value)) : null);
  } catch {
    setExtremeLimits(null);
  }
  return extremeLimits();
}

export function currentExtremeLimits(): { limits: ExtremeLimit[]; custom: boolean; defaults: ExtremeLimit[] } {
  return { limits: extremeLimits(), custom: limitsAreCustom(), defaults: DEFAULT_EXTREME_LIMITS };
}

/**
 * Save and adopt. Passing nothing at all restores the built-in limits rather
 * than leaving a laboratory with none, because none means every impossible
 * figure calculates silently.
 */
export function saveExtremeLimits(getDb: DbGetter, raw: unknown): ExtremeLimit[] {
  const next = raw === null || raw === undefined ? null : normaliseLimits(raw);
  if (next === null || !next.length) {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(EXTREMES_KEY);
    setExtremeLimits(null);
    return extremeLimits();
  }
  getDb().prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(EXTREMES_KEY, JSON.stringify(next));
  setExtremeLimits(next);
  return extremeLimits();
}
