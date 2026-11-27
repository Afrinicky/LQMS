/**
 * The parameters a laboratory reports but no analyser measures.
 *
 * ----------------------------------------------------------------------------
 * How a formula is written here
 * ----------------------------------------------------------------------------
 * Every input DECLARES THE UNIT IT EXPECTS. That is the whole reason these are
 * safe to run across different analysers: CKD-EPI is defined for creatinine in
 * mg/dL and the SI urea/creatinine ratio for both in mmol/L, so whatever unit
 * the machine sent is converted to the formula's unit first, by the same
 * analyte-specific arithmetic that fills a result field. A formula never sees
 * a number in a unit it was not written for, and the laboratory never has to
 * keep two versions of one equation.
 *
 * `needs` names the patient details required. A formula needing none — a
 * urea/creatinine ratio — runs the moment the results arrive. One needing an
 * age and a sex waits until they are known, and says which it is waiting for.
 *
 * `group` is for the places where more than one accepted equation exists. One
 * member of a group is active and the rest are there to be chosen instead; a
 * laboratory that reports eGFR by MDRD switches it on and CKD-EPI off, and
 * nothing else changes.
 *
 * Nothing here is a fact that cannot be altered. Every one of these can be
 * edited, disabled, deleted, or joined by a laboratory's own.
 */

export interface FormulaInput {
  /** The name the expression uses. */
  name: string;
  /** The parameter to look for among the results. */
  analyte: string;
  /** The unit the equation is written for. The reading is converted to it. */
  unit: string | null;
}

export interface ClinicalFormula {
  key: string;
  /** What it is called, and what a result field for it would be labelled. */
  name: string;
  /** Other names a form may use for the same box. */
  aliases: string[];
  unit: string | null;
  inputs: FormulaInput[];
  /** Patient details the equation needs: 'age', 'sex', 'weight', 'height'. */
  needs: string[];
  expression: string;
  /** A guard that must hold, or the result is not reported. */
  validWhen?: string;
  /** Why it was not reported when the guard fails. */
  invalidNote?: string;
  /** Only one member of a group is active at a time. */
  group?: string;
  active: boolean;
  /** Where the equation comes from. Shown beside it, and kept with the result. */
  source: string;
}

export const BUILT_IN_FORMULAS: ClinicalFormula[] = [
  /* ---------------------------------------------------------------- renal */
  {
    key: 'egfr_ckdepi_2021',
    name: 'eGFR',
    aliases: ['egfr', 'estimated gfr', 'gfr', 'e gfr'],
    unit: 'mL/min/1.73m2',
    inputs: [{ name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' }],
    needs: ['age', 'sex'],
    expression:
      '142 * min(creatinine/(female?0.7:0.9),1)^(female?-0.241:-0.302)'
      + ' * max(creatinine/(female?0.7:0.9),1)^-1.200'
      + ' * 0.9938^age * (female?1.012:1)',
    validWhen: 'age >= 18',
    invalidNote: 'CKD-EPI is validated in adults. No eGFR is reported below 18 years.',
    group: 'egfr',
    active: true,
    source: 'CKD-EPI 2021 creatinine equation, without a race coefficient. '
      + 'Inker et al, N Engl J Med 2021; adopted by the NKF-ASN Task Force and KDIGO.',
  },
  {
    key: 'egfr_ckdepi_2009',
    name: 'eGFR',
    aliases: ['egfr', 'estimated gfr', 'gfr'],
    unit: 'mL/min/1.73m2',
    inputs: [{ name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' }],
    needs: ['age', 'sex'],
    expression:
      '141 * min(creatinine/(female?0.7:0.9),1)^(female?-0.329:-0.411)'
      + ' * max(creatinine/(female?0.7:0.9),1)^-1.209'
      + ' * 0.993^age * (female?1.018:1)',
    validWhen: 'age >= 18',
    invalidNote: 'CKD-EPI is validated in adults. No eGFR is reported below 18 years.',
    group: 'egfr',
    active: false,
    source: 'CKD-EPI 2009, without the race coefficient. Levey et al, Ann Intern Med 2009.',
  },
  {
    key: 'egfr_mdrd',
    name: 'eGFR',
    aliases: ['egfr', 'estimated gfr', 'gfr'],
    unit: 'mL/min/1.73m2',
    inputs: [{ name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' }],
    needs: ['age', 'sex'],
    expression: '175 * creatinine^-1.154 * age^-0.203 * (female?0.742:1)',
    validWhen: 'age >= 18',
    invalidNote: 'MDRD is validated in adults. No eGFR is reported below 18 years.',
    group: 'egfr',
    active: false,
    source: 'MDRD four-variable, IDMS-traceable, without the race coefficient. Levey et al, Ann Intern Med 2006.',
  },
  {
    key: 'creatinine_clearance_cockcroft',
    name: 'Creatinine clearance',
    aliases: ['creatinine clearance', 'crcl', 'cockcroft gault'],
    unit: 'mL/min',
    inputs: [{ name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' }],
    needs: ['age', 'sex', 'weight'],
    expression: '((140 - age) * weight) / (72 * creatinine) * (female?0.85:1)',
    validWhen: 'age >= 18',
    invalidNote: 'Cockcroft-Gault is validated in adults.',
    active: false,
    source: 'Cockcroft and Gault, Nephron 1976. Needs a body weight, which a result page rarely carries.',
  },

  /* ----------------------------------------------------------- the ratios */
  {
    key: 'urea_creatinine_ratio_si',
    name: 'Urea creatinine ratio',
    aliases: ['urea creatinine ratio', 'urea creat ratio', 'u cr ratio', 'urea cr ratio'],
    unit: null,
    inputs: [
      { name: 'urea', analyte: 'Urea', unit: 'mmol/L' },
      { name: 'creatinine', analyte: 'Creatinine', unit: 'mmol/L' },
    ],
    needs: [],
    expression: 'urea / creatinine',
    group: 'urea_creatinine_ratio',
    active: true,
    source: 'The SI ratio: urea and creatinine both in mmol/L, so the figure is a molar ratio. '
      + 'Commonly reported against about 40 to 100.',
  },
  {
    key: 'urea_creatinine_ratio_mass',
    name: 'Urea creatinine ratio',
    aliases: ['urea creatinine ratio', 'urea creat ratio'],
    unit: null,
    inputs: [
      { name: 'urea', analyte: 'Urea', unit: 'mg/dL' },
      { name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' },
    ],
    needs: [],
    expression: 'urea / creatinine',
    group: 'urea_creatinine_ratio',
    active: false,
    source: 'The conventional ratio: urea and creatinine both in mg/dL. A different number from the SI ratio '
      + 'for the same specimen, so only one of the two may be active.',
  },
  {
    key: 'bun_creatinine_ratio',
    name: 'BUN creatinine ratio',
    aliases: ['bun creatinine ratio', 'bun cr ratio'],
    unit: null,
    inputs: [
      { name: 'bun', analyte: 'BUN', unit: 'mg/dL' },
      { name: 'creatinine', analyte: 'Creatinine', unit: 'mg/dL' },
    ],
    needs: [],
    expression: 'bun / creatinine',
    active: false,
    source: 'Urea nitrogen over creatinine, both in mg/dL. Normally about 10 to 20, and not the same '
      + 'quantity as a urea/creatinine ratio.',
  },

  /* ------------------------------------------------------------ chemistry */
  {
    key: 'anion_gap',
    name: 'Anion gap',
    aliases: ['anion gap', 'ag'],
    unit: 'mmol/L',
    inputs: [
      { name: 'sodium', analyte: 'Sodium', unit: 'mmol/L' },
      { name: 'chloride', analyte: 'Chloride', unit: 'mmol/L' },
      { name: 'bicarbonate', analyte: 'Bicarbonate', unit: 'mmol/L' },
    ],
    needs: [],
    expression: 'sodium - (chloride + bicarbonate)',
    group: 'anion_gap',
    active: true,
    source: 'Na - (Cl + HCO3). The usual reference is about 8 to 16 mmol/L.',
  },
  {
    key: 'anion_gap_with_potassium',
    name: 'Anion gap',
    aliases: ['anion gap', 'ag'],
    unit: 'mmol/L',
    inputs: [
      { name: 'sodium', analyte: 'Sodium', unit: 'mmol/L' },
      { name: 'potassium', analyte: 'Potassium', unit: 'mmol/L' },
      { name: 'chloride', analyte: 'Chloride', unit: 'mmol/L' },
      { name: 'bicarbonate', analyte: 'Bicarbonate', unit: 'mmol/L' },
    ],
    needs: [],
    expression: '(sodium + potassium) - (chloride + bicarbonate)',
    group: 'anion_gap',
    active: false,
    source: '(Na + K) - (Cl + HCO3). About 4 mmol/L higher than the formula without potassium, '
      + 'so the reference interval differs with it.',
  },
  {
    key: 'corrected_calcium',
    name: 'Corrected calcium',
    aliases: ['corrected calcium', 'adjusted calcium', 'calcium corrected'],
    unit: 'mmol/L',
    inputs: [
      { name: 'calcium', analyte: 'Calcium', unit: 'mmol/L' },
      { name: 'albumin', analyte: 'Albumin', unit: 'g/L' },
    ],
    needs: [],
    expression: 'calcium + 0.02 * (40 - albumin)',
    active: true,
    source: 'Payne’s correction in SI units: measured calcium + 0.02 x (40 - albumin g/L). '
      + 'Payne et al, BMJ 1973. Valid only where the albumin method matches the one it was derived for.',
  },
  {
    key: 'globulin',
    name: 'Globulin',
    aliases: ['globulin', 'glob', 'total globulin'],
    unit: 'g/L',
    inputs: [
      { name: 'total_protein', analyte: 'Total protein', unit: 'g/L' },
      { name: 'albumin', analyte: 'Albumin', unit: 'g/L' },
    ],
    needs: [],
    expression: 'total_protein - albumin',
    active: true,
    source: 'Total protein minus albumin.',
  },
  {
    key: 'albumin_globulin_ratio',
    name: 'Albumin globulin ratio',
    aliases: ['albumin globulin ratio', 'a g ratio', 'ag ratio', 'a/g'],
    unit: null,
    inputs: [
      { name: 'albumin', analyte: 'Albumin', unit: 'g/L' },
      { name: 'total_protein', analyte: 'Total protein', unit: 'g/L' },
    ],
    needs: [],
    expression: 'albumin / (total_protein - albumin)',
    validWhen: 'total_protein > albumin',
    invalidNote: 'The albumin is not below the total protein, so no globulin can be worked out from them.',
    active: true,
    source: 'Albumin divided by globulin, with globulin taken as total protein minus albumin.',
  },

  /* ---------------------------------------------------------------- lipids */
  {
    key: 'ldl_friedewald',
    name: 'LDL cholesterol',
    aliases: ['ldl cholesterol', 'ldl', 'ldl c', 'ldlc'],
    unit: 'mmol/L',
    inputs: [
      { name: 'cholesterol', analyte: 'Total cholesterol', unit: 'mmol/L' },
      { name: 'hdl', analyte: 'HDL cholesterol', unit: 'mmol/L' },
      { name: 'triglycerides', analyte: 'Triglycerides', unit: 'mmol/L' },
    ],
    needs: [],
    expression: 'cholesterol - hdl - (triglycerides / 2.2)',
    validWhen: 'triglycerides <= 4.5',
    invalidNote: 'Friedewald is not valid above a triglyceride of 4.5 mmol/L. No LDL is reported.',
    group: 'ldl',
    active: false,
    source: 'Friedewald, Levy and Fredrickson, Clin Chem 1972, in SI units. Off by default because most '
      + 'analysers measure LDL directly; switch it on where yours does not.',
  },
  {
    key: 'non_hdl_cholesterol',
    name: 'Non-HDL cholesterol',
    aliases: ['non hdl cholesterol', 'non hdl', 'nonhdl'],
    unit: 'mmol/L',
    inputs: [
      { name: 'cholesterol', analyte: 'Total cholesterol', unit: 'mmol/L' },
      { name: 'hdl', analyte: 'HDL cholesterol', unit: 'mmol/L' },
    ],
    needs: [],
    expression: 'cholesterol - hdl',
    active: true,
    source: 'Total cholesterol minus HDL.',
  },
  {
    key: 'cholesterol_hdl_ratio',
    name: 'Cholesterol HDL ratio',
    aliases: ['cholesterol hdl ratio', 'chol hdl ratio', 'tc hdl ratio'],
    unit: null,
    inputs: [
      { name: 'cholesterol', analyte: 'Total cholesterol', unit: 'mmol/L' },
      { name: 'hdl', analyte: 'HDL cholesterol', unit: 'mmol/L' },
    ],
    needs: [],
    expression: 'cholesterol / hdl',
    active: true,
    source: 'Total cholesterol divided by HDL. The ratio is the same whichever unit both are in.',
  },

  /* ----------------------------------------------------------- haematology */
  {
    key: 'mcv',
    name: 'MCV',
    aliases: ['mcv', 'mean cell volume', 'mean corpuscular volume'],
    unit: 'fL',
    inputs: [
      { name: 'haematocrit', analyte: 'Haematocrit', unit: '%' },
      { name: 'rbc', analyte: 'RBC', unit: '10^12/L' },
    ],
    needs: [],
    expression: 'haematocrit * 10 / rbc',
    active: false,
    source: 'Haematocrit (%) x 10 / RBC. Off by default because every analyser reports MCV itself.',
  },
  {
    key: 'mch',
    name: 'MCH',
    aliases: ['mch', 'mean cell haemoglobin'],
    unit: 'pg',
    inputs: [
      { name: 'haemoglobin', analyte: 'Haemoglobin', unit: 'g/dL' },
      { name: 'rbc', analyte: 'RBC', unit: '10^12/L' },
    ],
    needs: [],
    expression: 'haemoglobin * 10 / rbc',
    active: false,
    source: 'Haemoglobin (g/dL) x 10 / RBC.',
  },
  {
    key: 'mchc',
    name: 'MCHC',
    aliases: ['mchc', 'mean cell haemoglobin concentration'],
    unit: 'g/dL',
    inputs: [
      { name: 'haemoglobin', analyte: 'Haemoglobin', unit: 'g/dL' },
      { name: 'haematocrit', analyte: 'Haematocrit', unit: '%' },
    ],
    needs: [],
    expression: 'haemoglobin * 100 / haematocrit',
    active: false,
    source: 'Haemoglobin (g/dL) x 100 / haematocrit (%).',
  },
  {
    key: 'transferrin_saturation',
    name: 'Transferrin saturation',
    aliases: ['transferrin saturation', 'tsat', 'iron saturation'],
    unit: '%',
    inputs: [
      { name: 'iron', analyte: 'Iron', unit: 'umol/L' },
      { name: 'tibc', analyte: 'TIBC', unit: 'umol/L' },
    ],
    needs: [],
    expression: 'iron * 100 / tibc',
    active: true,
    source: 'Serum iron as a percentage of the total iron binding capacity, both in the same unit.',
  },
];

/** The formulae that would run, with any the laboratory has changed applied. */
export function activeFormulas(all: ClinicalFormula[]): ClinicalFormula[] {
  const out: ClinicalFormula[] = [];
  const claimed = new Set<string>();
  for (const formula of all) {
    if (!formula.active) continue;
    // One member of a group at a time; the first active one wins, which is
    // what the editor enforces when a laboratory switches equations.
    if (formula.group) {
      if (claimed.has(formula.group)) continue;
      claimed.add(formula.group);
    }
    out.push(formula);
  }
  return out;
}
