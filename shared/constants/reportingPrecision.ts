/**
 * How many decimal places a result is reported to.
 *
 * ----------------------------------------------------------------------------
 * Why
 * ----------------------------------------------------------------------------
 * An analyser transmits every figure its arithmetic produced. A BT1500 sends
 * albumin as 2.47643 g/dL, and converted to the g/L the form asks for that
 * became 24.7643 g/L in a box whose own reference range reads 39.70-49.50.
 * Total protein filled as 51.1208, ALT as 56.33367, gamma GT as 144.91462.
 * None of those are wrong and none of them are reportable: no assay measures
 * albumin to four decimal places, and a figure written as though it does
 * misrepresents the measurement.
 *
 * ----------------------------------------------------------------------------
 * What this is based on
 * ----------------------------------------------------------------------------
 * There is no single international table of decimal places per analyte. What
 * is settled, and what this follows, is:
 *
 *   - A result and its reference interval are reported to the same precision
 *     (RCPA pathology informatics guidance G10.14; the same recommendation
 *     appears in the clinical-chemistry literature on over-reporting
 *     significant figures).
 *   - Precision follows the UNIT as much as the analyte: serum creatinine is
 *     reported to two decimal places in mg/dL and as a whole number in umol/L,
 *     because the two units place the measurement's useful precision in
 *     different places.
 *
 * So the table is keyed on the analyte AND the unit, with a fallback on the
 * unit alone for anything not named. A laboratory that reports differently
 * overrides any entry; nothing here is a fact about measurement, only the
 * ordinary convention.
 *
 * Rounding never changes what was received. The analyser's own figure is kept
 * beside the rounded one, and it is the original that is on the record.
 */
import { analyteKey } from './formIntelligence.js';
import { unitInfo } from './units.js';

/** decimals by unit, for one analyte. '*' is that analyte in any other unit. */
type ByUnit = Record<string, number>;

const ANALYTES: Array<[string[], ByUnit]> = [
  [['CREATININE', 'CREA', 'CRE'], { 'umol/L': 0, 'mg/dL': 2 }],
  [['UREA'], { 'mmol/L': 1, 'mg/dL': 1 }],
  [['BUN', 'UREA NITROGEN', 'BLOOD UREA NITROGEN'], { 'mmol/L': 1, 'mg/dL': 0 }],
  [['GLUCOSE', 'GLU', 'FASTING BLOOD SUGAR', 'FBS', 'RANDOM BLOOD SUGAR', 'RBS'], { 'mmol/L': 1, 'mg/dL': 0 }],

  [['SODIUM', 'NA'], { 'mmol/L': 0, 'mEq/L': 0 }],
  [['POTASSIUM', 'K'], { 'mmol/L': 1, 'mEq/L': 1 }],
  [['CHLORIDE', 'CL'], { 'mmol/L': 0, 'mEq/L': 0 }],
  [['BICARBONATE', 'HCO3', 'CO2', 'TOTAL CO2'], { 'mmol/L': 0, 'mEq/L': 0 }],
  [['ANION GAP'], { '*': 0 }],

  [['CALCIUM', 'CA', 'TOTAL CALCIUM', 'CORRECTED CALCIUM', 'ADJUSTED CALCIUM'], { 'mmol/L': 2, 'mg/dL': 1 }],
  [['MAGNESIUM', 'MG'], { 'mmol/L': 2, 'mg/dL': 1 }],
  [['PHOSPHATE', 'PHOSPHORUS', 'INORGANIC PHOSPHATE', 'PHOS', 'PHO'], { 'mmol/L': 2, 'mg/dL': 1 }],
  [['URIC ACID', 'URATE'], { 'umol/L': 0, 'mg/dL': 1 }],

  [['TOTAL PROTEIN', 'PROTEIN', 'TP'], { 'g/L': 0, 'g/dL': 1 }],
  [['ALBUMIN', 'ALB'], { 'g/L': 0, 'g/dL': 1 }],
  [['GLOBULIN', 'GLOB'], { 'g/L': 0, 'g/dL': 1 }],
  [['ALBUMIN GLOBULIN RATIO', 'A G RATIO', 'AG RATIO'], { '*': 2 }],

  /*
   * Bilirubin to one decimal place in umol/L. An adult total runs from about
   * 2 to 20, where a whole number loses a tenth of the range; a neonatal one
   * runs to several hundred, where the decimal is harmless.
   */
  [['TOTAL BILIRUBIN', 'BILIRUBIN', 'TBIL'], { 'umol/L': 1, 'mg/dL': 2 }],
  [['DIRECT BILIRUBIN', 'CONJUGATED BILIRUBIN', 'DBIL'], { 'umol/L': 1, 'mg/dL': 2 }],
  [['INDIRECT BILIRUBIN', 'UNCONJUGATED BILIRUBIN', 'IBIL'], { 'umol/L': 1, 'mg/dL': 2 }],

  [['TOTAL CHOLESTEROL', 'CHOLESTEROL', 'TCHO', 'CHO'], { 'mmol/L': 2, 'mg/dL': 0 }],
  [['HDL CHOLESTEROL', 'HDL'], { 'mmol/L': 2, 'mg/dL': 0 }],
  [['LDL CHOLESTEROL', 'LDL', 'LDLC'], { 'mmol/L': 2, 'mg/dL': 0 }],
  [['VLDL CHOLESTEROL', 'VLDL'], { 'mmol/L': 2, 'mg/dL': 0 }],
  [['NON HDL CHOLESTEROL'], { 'mmol/L': 2, 'mg/dL': 0 }],
  [['TRIGLYCERIDES', 'TRIGLYCERIDE', 'TRG', 'TG'], { 'mmol/L': 2, 'mg/dL': 0 }],

  [['IRON', 'SERUM IRON', 'FE'], { 'umol/L': 1, 'ug/dL': 0 }],
  [['TOTAL IRON BINDING CAPACITY', 'TIBC', 'UNSATURATED IRON BINDING CAPACITY', 'UIBC'],
    { 'umol/L': 1, 'ug/dL': 0 }],
  [['FERRITIN'], { 'ug/L': 0, 'ng/mL': 0 }],

  [['HAEMOGLOBIN', 'HEMOGLOBIN', 'HGB', 'HB'], { 'g/dL': 1, 'g/L': 0 }],
  [['HAEMATOCRIT', 'HEMATOCRIT', 'HCT', 'PCV'], { '%': 1, 'L/L': 2 }],
  [['MCV'], { 'fL': 1 }],
  [['MCH'], { 'pg': 1 }],
  [['MCHC'], { 'g/dL': 1, 'g/L': 0 }],
  [['RDW', 'RDW CV'], { '%': 1 }],
  [['PLATELETS', 'PLT'], { '*': 0 }],
  [['WBC', 'LEUCOCYTES', 'LEUKOCYTES'], { '*': 1 }],
  [['RBC', 'ERYTHROCYTES'], { '*': 2 }],

  [['EGFR', 'ESTIMATED GFR', 'GFR'], { '*': 0 }],
  /*
   * The ratios. A ratio has no unit, so nothing about the unit can decide how
   * it is written, and without an entry here these two came out as the raw
   * quotient: 3.87596899224 in a results box.
   */
  [['CHOLESTEROL HDL RATIO', 'CHOL HDL RATIO', 'TC HDL RATIO'], { '*': 1 }],
  [['BUN CREATININE RATIO', 'BUN CR RATIO'], { '*': 1 }],
  /*
   * A whole number, because the reference interval it is read against is one:
   * LHIMS states 40-100 for it, and G10.14 asks that a result and its
   * interval carry the same precision. Any laboratory reporting it
   * differently sets its own under Reporting precision.
   */
  [['UREA CREATININE RATIO', 'UREA CREAT RATIO'], { '*': 0 }],
  [['CREATININE CLEARANCE', 'CRCL'], { '*': 0 }],
];

/**
 * Where an analyte is not named, the unit decides. Enzyme activity is always a
 * whole number; a count of cells is not.
 */
const BY_UNIT: Record<string, number> = {
  'U/L': 0, 'IU/L': 0, 'U/mL': 1,
  'g/L': 0, 'g/dL': 1,
  'mg/dL': 2, 'mg/L': 1, 'ug/dL': 1, 'ug/L': 1, 'ng/mL': 2, 'pg/mL': 1,
  'mmol/L': 2, 'umol/L': 1, 'nmol/L': 1, 'mEq/L': 1,
  '%': 1, 'fL': 1, 'pg': 1, 'L/L': 2,
  'mm/hr': 0, 'mL/min': 0,
};

/** The most decimal places any result is ever written to. */
export const MAX_DECIMALS = 4;

const TABLE = new Map<string, ByUnit>();
for (const [names, byUnit] of ANALYTES) {
  for (const name of names) {
    const key = analyteKey(name);
    if (key && !TABLE.has(key)) TABLE.set(key, byUnit);
  }
}

/** A laboratory's own overrides, keyed `ANALYTE|unit` or just `ANALYTE`. */
let overrides: Record<string, number> = {};

export function setPrecisionOverrides(rules: Record<string, number> | null | undefined): void {
  const next: Record<string, number> = {};
  for (const [key, value] of Object.entries(rules ?? {})) {
    const decimals = Number(value);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) continue;
    next[String(key).toUpperCase()] = decimals;
  }
  overrides = next;
}

export function precisionOverrides(): Record<string, number> {
  return { ...overrides };
}

/**
 * How many decimal places this analyte is reported to in this unit.
 *
 * Null where nothing is known, which means the reading is written exactly as
 * it arrived — the existing behaviour, and the one that never invents
 * precision or throws any away.
 */
export function decimalsFor(analyte: unknown, unit: unknown): number | null {
  const key = analyteKey(analyte);
  const canonical = unitInfo(unit).canonical;

  const byBoth = overrides[`${key}|${canonical.toUpperCase()}`];
  if (Number.isInteger(byBoth)) return byBoth;
  const byAnalyte = overrides[key];
  if (Number.isInteger(byAnalyte)) return byAnalyte;

  const entry = key ? TABLE.get(key) : undefined;
  if (entry) {
    for (const [name, decimals] of Object.entries(entry)) {
      if (name === '*') continue;
      if (unitInfo(name).canonical === canonical) return decimals;
    }
    if (Number.isInteger(entry['*'])) return entry['*'];
  }

  for (const [name, decimals] of Object.entries(BY_UNIT)) {
    if (unitInfo(name).canonical === canonical) return decimals;
  }
  return null;
}

/**
 * Write a number the way a report writes it.
 *
 * A reading whose precision is unknown is returned unchanged rather than
 * guessed at, and a reading that would round away to nothing keeps enough
 * places to stay a number: rounding 0.004 to two places gives 0.00, which on
 * a result form reads as "none detected" and is a different claim entirely.
 */
export function formatResult(value: unknown, analyte: unknown, unit: unknown): string {
  const text = String(value ?? '').trim();
  const n = Number(text);
  if (!text || !Number.isFinite(n)) return text;

  const decimals = decimalsFor(analyte, unit);
  if (decimals === null) return text;

  let places = decimals;
  // A non-zero reading must not be written as zero.
  while (n !== 0 && Number(n.toFixed(places)) === 0 && places < MAX_DECIMALS) places++;
  return n.toFixed(places);
}
