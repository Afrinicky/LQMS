/**
 * The ranges a printed result is read against.
 *
 * A reference range is a clinical decision this laboratory owns: a parameter
 * with no range on file prints a dash. What this file provides is somewhere to
 * keep them, and two starting points: published intervals, each marked with
 * its source, and the ranges the laboratory's own result-entry forms display.
 * Both have to be reviewed before anybody relies on them.
 */
import { ageToDays, type RangeSex } from '../../../shared/constants/labReport.js';
import {
  FIRST_SET_PARAMETERS, INTERVAL_SET, REFERENCE_INTERVALS, type IntervalSeed,
} from '../../../shared/constants/referenceIntervals.js';
import { reportParameterKey, reportParameterName } from '../../../shared/constants/reportParameters.js';
import { analyteConversion } from '../../../shared/constants/analyteConversion.js';
import { conversionFactor, sameUnit } from '../../../shared/constants/units.js';

type DB = any;

/**
 * The key a range is found by, so one set under HGB answers for Haemoglobin.
 *
 * `analyteKey`, never `codeKey`: the latter throws away punctuation, and on a
 * differential that would file the neutrophil PERCENTAGE against the absolute
 * count's range — the same number printed beside a result it has nothing to do
 * with.
 */
export function rangeKey(analyte: unknown): string {
  return reportParameterKey(analyte);
}

export interface RangeSeed {
  analyte: string;
  sex?: RangeSex;
  /** `[value, unit]`, inclusive; omitted ends are open. */
  from?: [number, 'days' | 'weeks' | 'months' | 'years'];
  to?: [number, 'days' | 'weeks' | 'months' | 'years'];
  ageLabel?: string;
  low?: string;
  high?: string;
  unit?: string;
}

/**
 * What the laboratory's own LHIMS result-entry forms print beside each box.
 *
 * Transcribed from those forms, and offered as a starting point rather than
 * applied: every row is marked with where it came from, and the screen says it
 * must be reviewed. A laboratory that disagrees with one edits it; a laboratory
 * that would rather start from nothing never loads them.
 */
export const FORM_RANGES: RangeSeed[] = [
  /* ---- Full blood count --------------------------------------------- */
  { analyte: 'WBC', low: '4.00', high: '10.00', unit: '10^3/uL' },
  { analyte: 'RBC', sex: 'male', from: [18, 'years'], low: '4.7', high: '6.1', unit: '10^6/uL' },
  { analyte: 'RBC', sex: 'female', from: [18, 'years'], low: '4.2', high: '5.4', unit: '10^6/uL' },
  { analyte: 'RBC', to: [8, 'weeks'], ageLabel: 'Newborn', low: '4.8', high: '7.1', unit: '10^6/uL' },
  { analyte: 'RBC', from: [8, 'weeks'], to: [6, 'months'], low: '3.5', high: '5.5', unit: '10^6/uL' },
  { analyte: 'RBC', from: [6, 'months'], to: [1, 'years'], low: '3.5', high: '5.2', unit: '10^6/uL' },
  { analyte: 'RBC', from: [1, 'years'], to: [6, 'years'], low: '4.0', high: '5.5', unit: '10^6/uL' },
  { analyte: 'RBC', from: [6, 'years'], to: [18, 'years'], low: '4.0', high: '5.5', unit: '10^6/uL' },
  { analyte: 'HGB', low: '11.00', high: '16.00', unit: 'g/dL' },
  { analyte: 'HCT', sex: 'male', from: [18, 'years'], low: '42', high: '52', unit: '%' },
  { analyte: 'HCT', sex: 'female', from: [18, 'years'], low: '37', high: '47', unit: '%' },
  { analyte: 'HCT', to: [8, 'weeks'], ageLabel: 'Newborn', low: '44', high: '64', unit: '%' },
  { analyte: 'HCT', from: [8, 'weeks'], to: [6, 'months'], low: '35', high: '50', unit: '%' },
  { analyte: 'HCT', from: [6, 'months'], to: [1, 'years'], low: '29', high: '43', unit: '%' },
  { analyte: 'HCT', from: [1, 'years'], to: [6, 'years'], low: '30', high: '40', unit: '%' },
  { analyte: 'HCT', from: [6, 'years'], to: [18, 'years'], low: '32', high: '44', unit: '%' },
  { analyte: 'MCV', low: '80.0', high: '95.0', unit: 'fL' },
  { analyte: 'MCH', low: '27.0', high: '33.0', unit: 'pg' },
  { analyte: 'MCHC', low: '32.0', high: '36.0', unit: 'g/dL' },
  { analyte: 'RDW-SD', low: '37.0', high: '46.0', unit: 'fL' },
  { analyte: 'RDW-CV', low: '11.0', high: '16.0', unit: '%' },
  { analyte: 'PDW', low: '9.0', high: '14.0', unit: 'fL' },
  { analyte: 'MPV', low: '8.0', high: '12.0', unit: 'fL' },
  { analyte: 'P-LCR', low: '15.0', high: '35.0', unit: '%' },
  { analyte: 'PCT', low: '0.17', high: '0.35', unit: '%' },
  { analyte: 'NEUT#', low: '2.00', high: '7.00', unit: '10^3/uL' },
  { analyte: 'LYMPH#', low: '1.00', high: '5.00', unit: '10^3/uL' },
  { analyte: 'MONO#', low: '0.20', high: '0.60', unit: '10^3/uL' },
  { analyte: 'EO#', low: '0.03', high: '0.46', unit: '10^3/uL' },
  { analyte: 'BASO#', low: '0.01', high: '0.05', unit: '10^3/uL' },
  { analyte: 'NEUT%', low: '50.0', high: '70.0', unit: '%' },
  { analyte: 'LYMPH%', low: '25.0', high: '60.0', unit: '%' },
  { analyte: 'MONO%', low: '3.0', high: '7.0', unit: '%' },
  { analyte: 'EO%', low: '1.0', high: '3.0', unit: '%' },
  { analyte: 'BASO%', low: '0.0', high: '0.8', unit: '%' },
  { analyte: 'IG#', low: '0.00', high: '0.30', unit: '10^3/uL' },
  { analyte: 'IG%', low: '0.00', high: '0.5', unit: '%' },
  { analyte: 'RET#', low: '0.0', high: '999.9', unit: '10^9/L' },
  { analyte: 'RET%', low: '0.5', high: '2', unit: '%' },
  { analyte: 'IRF', low: '0', high: '100', unit: '%' },
  { analyte: 'LFR', low: '0', high: '100', unit: '%' },
  { analyte: 'MFR', low: '0', high: '100', unit: '%' },
  { analyte: 'HFR', low: '0', high: '100', unit: '%' },
  { analyte: 'RET-HE', low: '0', high: '99.9', unit: 'pg' },
  { analyte: 'PLT', low: '150', high: '450', unit: '10^3/uL' },

  /* ---- Urea, electrolytes and renal function -------------------------- */
  { analyte: 'UREA', low: '1.67', high: '8.35', unit: 'mmol/L' },
  { analyte: 'CREATININE', low: '53', high: '115', unit: 'umol/L' },
  { analyte: 'SODIUM', low: '135.0', high: '145.0', unit: 'mmol/L' },
  { analyte: 'POTASSIUM', low: '3.5', high: '5.5', unit: 'mmol/L' },
  { analyte: 'CHLORIDE', low: '96.0', high: '106.0', unit: 'mmol/L' },
  { analyte: 'CALCIUM', low: '2.2', high: '2.9', unit: 'mmol/L' },
  { analyte: 'IONIZED CALCIUM', low: '1', high: '1.4', unit: 'mmol/L' },

  /* ---- Liver function -------------------------------------------------- */
  { analyte: 'ALBUMIN', low: '39.70', high: '49.50', unit: 'g/L' },
  { analyte: 'TOTAL PROTEIN', low: '64.00', high: '83.00', unit: 'g/L' },
  { analyte: 'TOTAL BILIRUBIN', low: '1.71', high: '20.00', unit: 'umol/L' },
  { analyte: 'DIRECT BILIRUBIN', low: '0.0', high: '5.00', unit: 'umol/L' },
  { analyte: 'INDIRECT BILIRUBIN', low: '0.00', high: '14.00', unit: 'umol/L' },
];

export const FORM_RANGE_SOURCE = 'LHIMS result-entry forms';

/**
 * Put the starting point on the record.
 *
 * Nothing already on file for a parameter is touched: a laboratory that has decided
 * its own haemoglobin range keeps it, and loading the rest costs it nothing.
 */
export function seedFormRanges(db: DB, userId: number | null): { added: number; kept: number } {
  const insert = db.prepare(`INSERT INTO rf_reference_ranges
      (analyte, analyte_key, sex, age_min_days, age_max_days, age_label, low, high, unit, source, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  /*
   * Which parameters the laboratory had already decided on BEFORE this run.
   *
   * Asked once rather than per row: several of these ranges belong to the same
   * parameter — a haematocrit has one for each age band — and a check made
   * against the table as it fills would treat the first band as a decision
   * already taken and drop the other six.
   */
  const decided = new Set<string>(
    // The shipped ranges count too: the forms carry one haemoglobin for everybody, and the shipped ones are by age and sex.
    (db.prepare('SELECT DISTINCT analyte FROM rf_reference_ranges WHERE superseded_at IS NULL')
      .all() as Array<{ analyte: string }>).map(row => rangeKey(row.analyte)),
  );

  let added = 0;
  let kept = 0;
  const apply = db.transaction(() => {
    for (const seed of FORM_RANGES) {
      const key = rangeKey(seed.analyte);
      // A parameter the laboratory has already decided on is left alone.
      if (decided.has(key)) { kept++; continue; }
      insert.run(
        seed.analyte, key, seed.sex ?? 'any',
        seed.from ? ageToDays(seed.from[0], seed.from[1]) : null,
        seed.to ? ageToDays(seed.to[0], seed.to[1]) : null,
        seed.ageLabel ?? null, seed.low ?? null, seed.high ?? null, seed.unit ?? null,
        FORM_RANGE_SOURCE, userId,
      );
      added++;
    }
  });
  apply();
  return { added, kept };
}

/* ============================================================================
   The intervals this system ships with
   ----------------------------------------------------------------------------
   Loaded automatically, so a report has ranges the first time it is printed
   rather than after somebody finds the screen that fills them in.

   Decided one parameter at a time, because its bands belong together: a
   parameter with some bands from one source and some from another would leave
   gaps and overlaps between them.

   A parameter the laboratory has set or edited any range of is left exactly as
   it is, and one whose ranges it removed stays without them. A parameter still
   carrying only what was shipped takes the intervals of the current set.
   ========================================================================= */

/** The mark every shipped row carries until the laboratory changes it. */
export const SHIPPED_MARK = 'Shipped default';
export const LABORATORY_MARK = 'Set by the laboratory';

export function seedShippedIntervals(db: DB, userId: number | null = null): { added: number; kept: number } {
  let held: Array<{ analyte: string; source: string | null; updated_at: string | null }>;
  let offered: Map<string, number>;
  try {
    held = db.prepare('SELECT analyte, source, updated_at FROM rf_reference_ranges WHERE superseded_at IS NULL').all() as any[];
    offered = new Map((db.prepare('SELECT analyte_key, set_no FROM rf_reference_range_sets').all() as any[])
      .map(row => [String(row.analyte_key), Number(row.set_no)]));
  } catch {
    // No table yet: a database being created. The caller tries again on the next start.
    return { added: 0, kept: 0 };
  }

  const untouched = (row: { source: string | null; updated_at: string | null }) => row.source === SHIPPED_MARK && !row.updated_at;
  const present = new Set(held.map(row => rangeKey(row.analyte)));
  const decided = new Set(held.filter(row => !untouched(row)).map(row => rangeKey(row.analyte)));
  // A register from before the sets were counted held the first one if it holds any of it.
  if (!offered.size && held.some(row => row.source === SHIPPED_MARK)) {
    for (const name of FIRST_SET_PARAMETERS) offered.set(rangeKey(name), 1);
  }

  const seeds = new Map<string, IntervalSeed[]>();
  for (const seed of REFERENCE_INTERVALS) {
    const key = rangeKey(seed.analyte);
    seeds.set(key, [...(seeds.get(key) ?? []), seed]);
  }
  const due = [...seeds].filter(([key]) => (offered.get(key) ?? 0) < INTERVAL_SET);
  if (!due.length) return { added: 0, kept: 0 };

  const insert = db.prepare(`INSERT INTO rf_reference_ranges
      (analyte, analyte_key, sex, age_min_days, age_max_days, age_label, low, high, text_value, unit, source, note, profile_key, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const offer = db.prepare('INSERT OR REPLACE INTO rf_reference_range_sets (analyte_key, set_no) VALUES (?, ?)');
  const drop = db.prepare('UPDATE rf_reference_ranges SET superseded_at = CURRENT_TIMESTAMP WHERE id = ?');
  let added = 0;
  let kept = 0;
  db.transaction(() => {
    const former = (db.prepare('SELECT id, analyte, source, updated_at FROM rf_reference_ranges WHERE superseded_at IS NULL').all() as any[]).filter(untouched);
    for (const [key, intervals] of due) {
      offer.run(key, INTERVAL_SET);
      const removed = offered.has(key) && !present.has(key);
      if (decided.has(key) || removed) { kept++; continue; }
      for (const row of former) if (rangeKey(row.analyte) === key) drop.run(row.id);
      for (const seed of intervals) {
        for (const analyser of seed.analysers ?? [null]) {
          insert.run(seed.analyte, key, seed.sex ?? 'any', seed.fromDays ?? null, seed.toDays ?? null, seed.ageLabel ?? null,
            seed.low ?? null, seed.high ?? null, seed.textValue ?? null, seed.unit ?? null,
            SHIPPED_MARK, seed.note ? `${seed.source}. ${seed.note}` : seed.source, analyser, userId);
          added++;
        }
      }
    }
  })();
  return { added, kept };
}

/* ============================================================================
   Reading a result against a range in another unit
   ----------------------------------------------------------------------------
   An analyser reports haemoglobin in g/L or in g/dL as it is set, and a range
   is on file in one of them. Compared as bare numbers, every result in the
   other is grossly abnormal.
   ========================================================================= */

/** Molar masses the conversion table does not carry, for the parameters only a report reads. */
const HORMONE_MASS: Record<string, number> = {
  T4: 776.87, 'FREE T4': 776.87, T3: 650.97, 'FREE T3': 650.97, TESTOSTERONE: 288.42, ESTRADIOL: 272.38,
  PROGESTERONE: 314.46, 'VITAMIN B12': 1355.37, FOLATE: 441.40, 'VITAMIN D': 400.64,
};
/** Units met on immunoassay and coagulation reports: [what they measure, how many of the base]. */
const MORE_UNITS: Record<string, [string, number]> = {
  'u/l': ['activity', 1], 'iu/l': ['activity', 1], 'miu/ml': ['activity', 1], 'mu/ml': ['activity', 1],
  'mu/l': ['activity', 1e-3], 'miu/l': ['activity', 1e-3], 'uiu/ml': ['activity', 1e-3], 'uu/ml': ['activity', 1e-3],
  'ku/l': ['activity', 1e3], 'kiu/l': ['activity', 1e3], 'u/ml': ['activity', 1e3], 'iu/ml': ['activity', 1e3],
  'g/l': ['mass', 1], 'g/dl': ['mass', 10], 'mg/dl': ['mass', 1e-2], 'mg/l': ['mass', 1e-3], 'ug/ml': ['mass', 1e-3],
  'ug/dl': ['mass', 1e-5], 'ug/l': ['mass', 1e-6], 'ng/ml': ['mass', 1e-6], 'ng/dl': ['mass', 1e-8], 'ng/l': ['mass', 1e-9], 'pg/ml': ['mass', 1e-9],
  'mmol/l': ['moles', 1], 'umol/l': ['moles', 1e-3], 'nmol/l': ['moles', 1e-6], 'pmol/l': ['moles', 1e-9],
  's': ['time', 1], 'sec': ['time', 1], 'secs': ['time', 1], 'seconds': ['time', 1], 'min': ['time', 60],
  'mm/h': ['rate', 1], 'mm/hr': ['rate', 1], 'mm/1h': ['rate', 1], 'mm/1hr': ['rate', 1], 'mm': ['rate', 1],
  '%': ['share', 1], '/100wbc': ['share', 1], '/100wbcs': ['share', 1],
  'mmhg': ['pressure', 1], 'kpa': ['pressure', 7.50062],
};
const plain = (unit: unknown) => String(unit ?? '').replace(/[µμ]/g, 'u').replace(/mcg/gi, 'ug').replace(/\s+/g, '').toLowerCase();

/** What a limit is multiplied by to be read in the result's unit. Null where no arithmetic joins the two. */
export function rangeFactor(analyte: unknown, from: unknown, to: unknown): number | null {
  if (sameUnit(from, to)) return 1;
  const known = analyteConversion(analyte, from, to)?.factor ?? conversionFactor(from, to);
  if (known) return known;
  const a = MORE_UNITS[plain(from)];
  const b = MORE_UNITS[plain(to)];
  if (!a || !b) return null;
  if (a[0] === b[0]) return a[1] / b[1];
  const mass = HORMONE_MASS[String(reportParameterName(analyte) ?? '')];
  if (!mass) return null;
  // Mass is counted in g/L and moles in mmol/L.
  if (a[0] === 'mass' && b[0] === 'moles') return (a[1] * 1000 / mass) / b[1];
  if (a[0] === 'moles' && b[0] === 'mass') return (a[1] * mass / 1000) / b[1];
  return null;
}

/** A limit in the result's unit, to as many figures as it was given in. */
export function scaledLimit(limit: string | null, factor: number): string | null {
  if (limit === null || Math.abs(factor - 1) < 1e-9) return limit;
  const value = Number(limit);
  if (!Number.isFinite(value)) return limit;
  const figures = Math.max(2, limit.replace(/^[-+]?0*\.?0*/, '').replace(/\D/g, '').length);
  return String(Number((value * factor).toPrecision(figures)));
}
