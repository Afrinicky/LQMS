/**
 * Results too extreme to calculate from without somebody looking.
 *
 * ----------------------------------------------------------------------------
 * Why a limit, when the arithmetic is correct
 * ----------------------------------------------------------------------------
 * A urea:creatinine ratio is a division, and a division by a very small
 * creatinine is arithmetically fine and clinically meaningless. A creatinine
 * of 8 umol/L is not a kidney; it is a diluted sample, a short draw, a
 * mis-set calibrator or a decimal point in the wrong place. The ratio built
 * on it comes out enormous, lands in a patient's record looking like a
 * finding, and reads as a result nobody questioned.
 *
 * The same holds at the other end for urea: a figure past any value a
 * laboratory actually reports is a fault in the run, not a patient.
 *
 * So a reading outside the limits set here does not silently produce a
 * calculated result. Everything that does NOT depend on it still fills — the
 * measured values go in as usual and nothing waits — and the calculations
 * that do depend on it are held with the reason, for a person to confirm or
 * leave. The laboratory sets the limits; these are only where it starts.
 *
 * ----------------------------------------------------------------------------
 * The limits are per analyte AND per unit
 * ----------------------------------------------------------------------------
 * 15 umol/L and 0.17 mg/dL are the same creatinine. A limit stated without
 * its unit would be read against whichever unit the analyser happened to
 * send and would be wrong by a factor of 88 for half of them.
 */

export type Bound = 'below' | 'above';

export interface ExtremeLimit {
  /** The parameter, as the dictionary canonicalises it. */
  analyte: string;
  /** The unit the two figures are stated in. */
  unit: string;
  /** Below this, a calculation is held. Null for no lower limit. */
  low: number | null;
  /** Above this, a calculation is held. Null for no upper limit. */
  high: number | null;
  /** Why, in the words the person at the bench will read. */
  note: string;
}

/**
 * Where a laboratory starts.
 *
 * Deliberately few. These are the two the bench asked for, at values that
 * are not plausible results rather than values that are merely unusual: a
 * limit that fires on a real finding is a limit people learn to click past.
 */
export const DEFAULT_EXTREME_LIMITS: ExtremeLimit[] = [
  {
    analyte: 'CREATININE', unit: 'umol/L', low: 15, high: 2000,
    note: 'A creatinine this low is usually a diluted or short sample rather than a result, '
      + 'and any ratio divided by it would be enormous.',
  },
  {
    analyte: 'CREATININE', unit: 'mg/dL', low: 0.17, high: 22.6,
    note: 'A creatinine this low is usually a diluted or short sample rather than a result, '
      + 'and any ratio divided by it would be enormous.',
  },
  {
    analyte: 'CREATININE', unit: 'mmol/L', low: 0.015, high: 2,
    note: 'A creatinine this low is usually a diluted or short sample rather than a result, '
      + 'and any ratio divided by it would be enormous.',
  },
  {
    analyte: 'UREA', unit: 'mmol/L', low: null, high: 50,
    note: 'A urea this high is past anything a run normally reports.',
  },
  {
    analyte: 'UREA', unit: 'mg/dL', low: null, high: 300,
    note: 'A urea this high is past anything a run normally reports.',
  },
  {
    analyte: 'BUN', unit: 'mg/dL', low: null, high: 140,
    note: 'A blood urea nitrogen this high is past anything a run normally reports.',
  },
];

/*
 * What the laboratory has set instead, held the way the reporting-precision
 * overrides are: a module-level map the host fills from its database at boot
 * and replaces when an administrator saves.
 */
let overrides: ExtremeLimit[] | null = null;

export function setExtremeLimits(next: ExtremeLimit[] | null): void {
  overrides = Array.isArray(next) ? next : null;
}

export function extremeLimits(): ExtremeLimit[] {
  return overrides ?? DEFAULT_EXTREME_LIMITS;
}

/** True when the laboratory has set its own, rather than using the defaults. */
export function limitsAreCustom(): boolean {
  return overrides !== null;
}

function key(value: unknown): string {
  return String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

/** One reading judged against the limits. */
export interface ExtremeFinding {
  analyte: string;
  unit: string;
  value: number;
  bound: Bound;
  limit: number;
  note: string;
  /** What a person is being asked to agree to, in one line. */
  message: string;
}

/**
 * Is this reading outside what a calculation should be built on?
 *
 * `analyte` is matched case- and punctuation-insensitively, and the unit must
 * match a limit's unit: a limit in umol/L says nothing about a reading in
 * mg/dL, and guessing between them is the error this exists to prevent.
 */
export function judgeReading(analyte: unknown, unit: unknown, value: unknown): ExtremeFinding | null {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;

  const wantedAnalyte = key(analyte);
  const wantedUnit = key(unit);
  if (!wantedAnalyte || !wantedUnit) return null;

  for (const limit of extremeLimits()) {
    if (key(limit.analyte) !== wantedAnalyte || key(limit.unit) !== wantedUnit) continue;
    if (limit.low !== null && number < limit.low) {
      return finding(limit, number, 'below', limit.low);
    }
    if (limit.high !== null && number > limit.high) {
      return finding(limit, number, 'above', limit.high);
    }
  }
  return null;
}

function readable(analyte: string): string {
  return analyte.charAt(0) + analyte.slice(1).toLowerCase();
}

function finding(limit: ExtremeLimit, value: number, bound: Bound, at: number): ExtremeFinding {
  return {
    analyte: limit.analyte,
    unit: limit.unit,
    value,
    bound,
    limit: at,
    note: limit.note,
    // Stored uppercase so two spellings cannot become two limits; written
    // back in the register a person reads.
    message: `${readable(limit.analyte)} is ${value} ${limit.unit}, ${bound} the ${at} ${limit.unit} `
      + `this laboratory treats as extreme. ${limit.note}`,
  };
}

/**
 * A finding's identity, so a person's agreement can be recorded against the
 * reading they actually looked at rather than against the parameter in
 * general. Confirming an 8 does not confirm the next specimen's 4.
 */
export function findingToken(finding: ExtremeFinding): string {
  return `${key(finding.analyte)}|${key(finding.unit)}|${finding.value}`;
}

/** Validate and tidy what an administrator saved. Throws on anything unusable. */
export function normaliseLimits(raw: unknown): ExtremeLimit[] {
  if (!Array.isArray(raw)) throw new Error('Limits must be a list.');
  const out: ExtremeLimit[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, 200)) {
    const analyte = String((entry as any)?.analyte ?? '').trim().toUpperCase().slice(0, 60);
    const unit = String((entry as any)?.unit ?? '').trim().slice(0, 20);
    if (!analyte || !unit) throw new Error('Every limit needs a parameter and a unit.');

    const low = numberOrNull((entry as any)?.low);
    const high = numberOrNull((entry as any)?.high);
    if (low === null && high === null) {
      throw new Error(`${analyte}: set a lower limit, an upper limit, or both.`);
    }
    if (low !== null && high !== null && low >= high) {
      throw new Error(`${analyte}: the lower limit must be below the upper one.`);
    }

    const id = `${key(analyte)}|${key(unit)}`;
    if (seen.has(id)) throw new Error(`${analyte} in ${unit} is listed twice.`);
    seen.add(id);

    out.push({
      analyte,
      unit,
      low,
      high,
      note: String((entry as any)?.note ?? '').trim().slice(0, 300)
        || 'This laboratory treats a result outside these limits as one to look at before calculating from it.',
    });
  }
  return out;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error('A limit must be a number.');
  if (number < 0) throw new Error('A limit cannot be negative.');
  return number;
}
