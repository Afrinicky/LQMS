/**
 * Converting between mass and amount of substance, for a named analyte.
 *
 * ----------------------------------------------------------------------------
 * The gap this closes
 * ----------------------------------------------------------------------------
 * `units.ts` converts anything that is a matter of scale — g/dL to g/L, ×10⁹/L
 * to ×10³/µL — and refuses everything else, correctly: mg/dL to µmol/L needs a
 * molar mass, it is different for every analyte, and a system that guesses one
 * produces a number that looks entirely plausible and is wrong.
 *
 * So the only conversions of that kind the system could do were the ones an
 * analyser published for itself. The BT1500 does; a Sysmex, a HumaStar and a
 * Mindray do not. Creatinine from any of those, arriving in mg/dL at a form
 * asking for µmol/L, could not be filled at all.
 *
 * The molar mass is not a guess once the analyte is known. This names it, per
 * analyte, with its source — and the arithmetic is then the same arithmetic
 * `units.ts` already does, through the base units it already defines.
 *
 * ----------------------------------------------------------------------------
 * Two traps worth naming
 * ----------------------------------------------------------------------------
 * UREA IS NOT BUN. Urea is the whole molecule, 60.06 g/mol; blood urea
 * nitrogen counts only the two nitrogen atoms, 28.01 g/mol. The same specimen
 * reads 21.4 mg/dL as urea and 10.0 mg/dL as BUN — a factor of 2.14 — and the
 * BT1500 transmits both, separately, for the same sample. Treating one as the
 * other halves or doubles a renal result.
 *
 * mEq/L IS NOT mmol/L FOR EVERY ION. It is the same for sodium, potassium and
 * chloride, which carry one charge, and twice the value for calcium and
 * magnesium, which carry two. `units.ts` treats the two as interchangeable,
 * which is right for the monovalent ions it was written for and wrong for the
 * divalent ones — so valence is named here and applied where it matters.
 */
import { unitInfo } from './units.js';
import { analyteKey } from './formIntelligence.js';

export interface AnalyteMass {
  /** Grams per mole of the substance as the assay reports it. */
  molarMass: number;
  /**
   * Charges per ion, where the analyte is one and a laboratory may write it in
   * mEq/L. Absent for everything that is not an ion.
   */
  valence?: number;
  /** Where the figure comes from, and anything about it worth knowing. */
  note: string;
}

/**
 * The analytes whose molar mass is settled enough to convert by.
 *
 * Keyed by this system's own canonical names, as `analyteKey` writes them, so
 * every spelling an analyser uses reaches the same entry through the mapping
 * that is already in place. An analyte absent from here is not converted
 * across dimensions — which is the existing behaviour, and the safe one.
 */
const MASSES: Array<[string[], AnalyteMass]> = [
  [['GLUCOSE', 'GLU', 'FASTING BLOOD SUGAR', 'FBS', 'RANDOM BLOOD SUGAR', 'RBS'],
    { molarMass: 180.156, note: 'D-glucose, C6H12O6. mg/dL x 0.05551 = mmol/L.' }],

  /*
   * Urea, the whole molecule. The factor that follows from 60.06 g/mol is
   * 0.1665 mg/dL to mmol/L, which is the factor the BT1500 publishes for its
   * own urea assay — the two agree, which is the check worth having.
   */
  [['UREA'], { molarMass: 60.056, note: 'Urea, CH4N2O. mg/dL x 0.1665 = mmol/L. NOT interchangeable with BUN.' }],

  /*
   * Blood urea nitrogen: the nitrogen only, two atoms of it. Reported in
   * mmol/L it is conventionally expressed as the urea it represents, so the
   * mass here is that of the nitrogen the measurement counts.
   */
  [['BUN', 'UREA NITROGEN', 'BLOOD UREA NITROGEN'],
    { molarMass: 28.014, note: 'Urea nitrogen, 2 x N. mg/dL x 0.357 = mmol/L of urea. NOT interchangeable with urea.' }],

  [['CREATININE', 'CREA', 'CRE'],
    { molarMass: 113.118, note: 'Creatinine, C4H7N3O. mg/dL x 88.4 = umol/L.' }],

  [['TOTAL BILIRUBIN', 'BILIRUBIN', 'TBIL', 'DIRECT BILIRUBIN', 'CONJUGATED BILIRUBIN', 'DBIL',
    'INDIRECT BILIRUBIN', 'UNCONJUGATED BILIRUBIN', 'IBIL'],
    { molarMass: 584.662, note: 'Bilirubin, C33H36N4O6. mg/dL x 17.10 = umol/L.' }],

  [['URIC ACID', 'URATE'],
    { molarMass: 168.111, note: 'Uric acid, C5H4N4O3. mg/dL x 59.48 = umol/L.' }],

  [['CALCIUM', 'CA', 'TOTAL CALCIUM', 'CORRECTED CALCIUM', 'ADJUSTED CALCIUM'],
    { molarMass: 40.078, valence: 2, note: 'Calcium. mg/dL x 0.2495 = mmol/L. Divalent: 1 mmol/L = 2 mEq/L.' }],

  [['MAGNESIUM', 'MG'],
    { molarMass: 24.305, valence: 2, note: 'Magnesium. mg/dL x 0.4114 = mmol/L. Divalent: 1 mmol/L = 2 mEq/L.' }],

  /*
   * Phosphate is measured and reported as elemental phosphorus, which is why
   * the mass is 30.97 and not that of the phosphate ion.
   */
  [['PHOSPHATE', 'PHOSPHORUS', 'INORGANIC PHOSPHATE', 'PHOS', 'PHO'],
    { molarMass: 30.974, note: 'Measured as elemental phosphorus. mg/dL x 0.3229 = mmol/L.' }],

  [['SODIUM', 'NA'], { molarMass: 22.990, valence: 1, note: 'Sodium. Monovalent: mmol/L and mEq/L are the same.' }],
  [['POTASSIUM', 'K'], { molarMass: 39.098, valence: 1, note: 'Potassium. Monovalent: mmol/L and mEq/L are the same.' }],
  [['CHLORIDE', 'CL'], { molarMass: 35.453, valence: 1, note: 'Chloride. Monovalent: mmol/L and mEq/L are the same.' }],
  [['BICARBONATE', 'HCO3', 'CO2', 'TOTAL CO2'],
    { molarMass: 61.016, valence: 1, note: 'Bicarbonate. Monovalent: mmol/L and mEq/L are the same.' }],

  /*
   * Every cholesterol fraction is the same molecule, so one mass serves them
   * all. Triglyceride has no single mass — it is a mixture — and the figure
   * below is the conventional one, triolein, which is what every published
   * conversion factor for triglyceride is derived from.
   */
  [['TOTAL CHOLESTEROL', 'CHOLESTEROL', 'HDL CHOLESTEROL', 'LDL CHOLESTEROL', 'VLDL CHOLESTEROL',
    'NON HDL CHOLESTEROL', 'TCHO', 'CHO', 'HDL', 'LDL', 'VLDL'],
    { molarMass: 386.654, note: 'Cholesterol, C27H46O. mg/dL x 0.02586 = mmol/L.' }],
  [['TRIGLYCERIDES', 'TRIGLYCERIDE', 'TRG', 'TG'],
    { molarMass: 885.432, note: 'Triglyceride as triolein, the conventional basis. mg/dL x 0.01129 = mmol/L.' }],

  [['IRON', 'SERUM IRON', 'FE'], { molarMass: 55.845, note: 'Iron. ug/dL x 0.1791 = umol/L.' }],
  [['TOTAL IRON BINDING CAPACITY', 'TIBC', 'UNSATURATED IRON BINDING CAPACITY', 'UIBC'],
    { molarMass: 55.845, note: 'Expressed as iron. ug/dL x 0.1791 = umol/L.' }],

  [['ALBUMIN', 'ALB'], { molarMass: 66437, note: 'Human serum albumin. Reported in g/L; a molar figure is unusual.' }],
  [['CORTISOL'], { molarMass: 362.46, note: 'Cortisol. ug/dL x 27.59 = nmol/L.' }],
  [['HAEMOGLOBIN', 'HEMOGLOBIN', 'HGB', 'HB'],
    { molarMass: 64458, note: 'Haemoglobin tetramer. Normally reported in g/dL or g/L.' }],
];

const BY_KEY = new Map<string, AnalyteMass>();
for (const [names, mass] of MASSES) {
  for (const name of names) {
    const key = analyteKey(name);
    if (key && !BY_KEY.has(key)) BY_KEY.set(key, mass);
  }
}

/** What this system knows about an analyte's mass, if anything. */
export function analyteMass(analyte: unknown): AnalyteMass | null {
  const key = analyteKey(analyte);
  if (!key) return null;
  return BY_KEY.get(key) ?? null;
}

export interface AnalyteConversion {
  factor: number;
  /** One line naming the molar mass the arithmetic rests on. */
  basis: string;
}

/**
 * The factor from one unit to another FOR THIS ANALYTE, where a molar mass is
 * what stands between them.
 *
 * Returns null when the two units need no analyte to connect them — those are
 * `units.ts`'s business and must keep going through it — and null again when
 * the analyte is unknown, which leaves the existing refusal in place.
 */
export function analyteConversion(analyte: unknown, from: unknown, to: unknown): AnalyteConversion | null {
  const a = unitInfo(from);
  const b = unitInfo(to);
  if (a.dimension === 'unknown' || b.dimension === 'unknown') return null;
  if (a.factor === null || b.factor === null || b.factor === 0) return null;

  const mass = analyteMass(analyte);
  if (!mass || !(mass.molarMass > 0)) return null;

  /*
   * mEq/L against mmol/L, for an ion of more than one charge.
   *
   * Both are substance_per_volume and `units.ts` gives them the same base, so
   * it sees nothing to do. For calcium and magnesium there is: an equivalent
   * is a mole of charge, so a divalent ion is two equivalents per mole.
   */
  const aEq = isEquivalents(a.canonical);
  const bEq = isEquivalents(b.canonical);
  if (a.dimension === 'substance_per_volume' && b.dimension === 'substance_per_volume') {
    if (aEq === bEq) return null;
    const valence = mass.valence ?? 1;
    if (valence === 1) return null;
    const scale = (a.factor / b.factor) * (aEq ? 1 / valence : valence);
    return {
      factor: scale,
      basis: `${String(analyte)} carries ${valence} charges, so 1 mmol/L is ${valence} mEq/L.`,
    };
  }

  // Mass to amount of substance, or the other way, which is what needs the mass.
  if (a.dimension === 'mass_per_volume' && b.dimension === 'substance_per_volume') {
    // a.factor is g/L per source unit; b.factor is mmol/L per target unit.
    const mmolPerLitre = (a.factor * 1000) / mass.molarMass;
    const factor = (mmolPerLitre / b.factor) * (bEq ? (mass.valence ?? 1) : 1);
    return { factor, basis: mass.note };
  }
  if (a.dimension === 'substance_per_volume' && b.dimension === 'mass_per_volume') {
    const gPerLitre = (a.factor * mass.molarMass) / 1000;
    const factor = (gPerLitre / b.factor) / (aEq ? (mass.valence ?? 1) : 1);
    return { factor, basis: mass.note };
  }
  return null;
}

function isEquivalents(canonical: string): boolean {
  return /^m?eq\//i.test(canonical) || /\beq\/l\b/i.test(canonical);
}
