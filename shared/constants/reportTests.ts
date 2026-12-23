/**
 * The examinations a report is laid out by.
 *
 * A transmission is a list of parameters, and an analyser sends whatever it
 * ran: a chemistry analyser may send a renal panel, a liver panel and a lipid
 * profile in one file. A laboratory issues those as separate examinations,
 * each on its own page, and that is what this register describes — which
 * parameters make up each examination, in the order they print, and which
 * calculated parameters are reported with it.
 *
 * The definitions shipped here are a starting point for the laboratory to
 * review, not a decision made for it. Every one can be changed or switched off
 * under Result Reports, Tests.
 */
import { reportDiscipline, reportParameterKey } from './reportParameters.js';

export interface ReportTest {
  id: number | null;
  /** A short code, unique, used in the report number: FBC, RFT. */
  testCode: string;
  /** The heading the page carries. */
  name: string;
  /** The primary sample type, as the report states it. */
  specimen: string;
  /** The examination method, where the laboratory states one. */
  method: string;
  /** This system's names for the parameters, in the order they print. */
  members: string[];
  /** The calculated parameters reported with this examination, by name. */
  calculated: string[];
  /**
   * Print the analyser's graphs on this examination's page. A graph prints
   * only where the analyser's link keeps graphs as well.
   */
  graphs: boolean;
  /** Printed beneath the results on every report of this examination. */
  interpretation: string;
  /** The method printed beneath a parameter's name, by parameter. */
  memberMethods: Record<string, string>;
  sortOrder: number;
  isActive: boolean;
  /** Shipped with the system. Can be changed or switched off, not removed. */
  isBuiltIn: boolean;
}

export type ReportTestDefinition = Pick<ReportTest, 'testCode' | 'name' | 'specimen' | 'method' | 'members' | 'calculated' | 'sortOrder'>
  & { graphs?: boolean };

/**
 * The starting definitions.
 *
 * RFT and BUE & Cr are two examinations: RFT carries urea and creatinine, and
 * BUE & Cr carries the same with the electrolytes. BUN is listed beside urea
 * because an analyser reports one or the other for the same examination.
 */
export const DEFAULT_REPORT_TESTS: ReportTestDefinition[] = [
  {
    testCode: 'FBC',
    name: 'Full blood count',
    specimen: 'Whole blood (EDTA)',
    method: '',
    members: [
      'WBC', 'RBC', 'HGB', 'HCT', 'MCV', 'MCH', 'MCHC', 'RDW-CV', 'RDW-SD', 'MICROR', 'MACROR',
      'PLT', 'MPV', 'PDW', 'P-LCR', 'P-LCC', 'PCT', 'IPF',
      'NEUT#', 'LYMPH#', 'MONO#', 'EO#', 'BASO#', 'MID#', 'GRAN#',
      'NEUT%', 'LYMPH%', 'MONO%', 'EO%', 'BASO%', 'MID%', 'GRAN%',
      'IG#', 'IG%', 'NRBC#', 'NRBC%',
      'RET#', 'RET%', 'IRF', 'LFR', 'MFR', 'HFR', 'RET-HE',
    ],
    calculated: [],
    graphs: true,
    sortOrder: 10,
  },
  {
    testCode: 'RFT',
    name: 'Renal function tests',
    specimen: 'Serum',
    method: '',
    members: ['UREA', 'BUN', 'CREATININE'],
    calculated: ['EGFR', 'UREA CREATININE RATIO'],
    sortOrder: 20,
  },
  {
    testCode: 'BUECR',
    name: 'Urea, electrolytes and creatinine (BUE & Cr)',
    specimen: 'Serum',
    method: '',
    members: ['UREA', 'BUN', 'CREATININE', 'SODIUM', 'POTASSIUM', 'CHLORIDE', 'BICARBONATE'],
    calculated: ['EGFR', 'UREA CREATININE RATIO', 'ANION GAP'],
    sortOrder: 30,
  },
  {
    testCode: 'LFT',
    name: 'Liver function tests',
    specimen: 'Serum',
    method: '',
    members: [
      'TOTAL PROTEIN', 'ALBUMIN', 'TOTAL BILIRUBIN', 'DIRECT BILIRUBIN', 'INDIRECT BILIRUBIN',
      'ALT', 'AST', 'ALP', 'GGT',
    ],
    calculated: ['GLOBULIN', 'ALBUMIN GLOBULIN RATIO'],
    sortOrder: 40,
  },
  {
    testCode: 'LIPIDS',
    name: 'Lipid profile',
    specimen: 'Serum',
    method: '',
    members: ['TOTAL CHOLESTEROL', 'TRIGLYCERIDES', 'HDL', 'LDL', 'VLDL'],
    calculated: ['NON HDL CHOLESTEROL', 'CHOLESTEROL HDL RATIO'],
    sortOrder: 50,
  },
  {
    testCode: 'BONE',
    name: 'Bone profile',
    specimen: 'Serum',
    method: '',
    members: ['CALCIUM', 'IONIZED CALCIUM', 'PHOSPHATE', 'MAGNESIUM'],
    calculated: ['CORRECTED CALCIUM'],
    sortOrder: 60,
  },
  {
    testCode: 'GLUCOSE',
    name: 'Blood glucose',
    specimen: 'Plasma (fluoride oxalate)',
    method: '',
    members: ['GLUCOSE'],
    calculated: [],
    sortOrder: 70,
  },
  {
    testCode: 'HBA1C',
    name: 'Glycated haemoglobin (HbA1c)',
    specimen: 'Whole blood (EDTA)',
    method: '',
    members: ['HBA1C'],
    calculated: [],
    sortOrder: 75,
  },
  {
    testCode: 'URATE',
    name: 'Uric acid',
    specimen: 'Serum',
    method: '',
    members: ['URIC ACID'],
    calculated: [],
    sortOrder: 80,
  },
  {
    testCode: 'CARDIAC',
    name: 'Cardiac markers',
    specimen: 'Serum',
    method: '',
    members: ['TROPONIN I', 'TROPONIN T', 'CK', 'CK-MB', 'MYOGLOBIN', 'NT-PROBNP', 'LDH'],
    calculated: [],
    sortOrder: 90,
  },
  {
    testCode: 'PANC',
    name: 'Pancreatic enzymes',
    specimen: 'Serum',
    method: '',
    members: ['AMYLASE', 'LIPASE'],
    calculated: [],
    sortOrder: 100,
  },
  {
    testCode: 'INFLAM',
    name: 'Inflammatory markers',
    specimen: 'Serum',
    method: '',
    members: ['C-REACTIVE PROTEIN', 'HS-CRP', 'PROCALCITONIN', 'RHEUMATOID FACTOR', 'ASO'],
    calculated: [],
    sortOrder: 110,
  },
  {
    testCode: 'IRON',
    name: 'Iron studies',
    specimen: 'Serum',
    method: '',
    members: ['IRON', 'TIBC', 'UIBC', 'TRANSFERRIN', 'FERRITIN'],
    calculated: ['TRANSFERRIN SATURATION'],
    sortOrder: 120,
  },
  {
    testCode: 'ESR',
    name: 'Erythrocyte sedimentation rate',
    specimen: 'Whole blood (EDTA)',
    method: '',
    members: ['ESR'],
    calculated: [],
    sortOrder: 130,
  },
  {
    testCode: 'COAG',
    name: 'Coagulation profile',
    specimen: 'Plasma (sodium citrate)',
    method: '',
    members: ['PROTHROMBIN TIME', 'INR', 'APTT', 'THROMBIN TIME', 'FIBRINOGEN', 'D-DIMER', 'BLEEDING TIME', 'CLOTTING TIME'],
    calculated: [],
    sortOrder: 140,
  },
  {
    testCode: 'BGAS',
    name: 'Blood gases',
    specimen: 'Whole blood (heparin)',
    method: '',
    members: ['PH', 'PCO2', 'PO2', 'BASE EXCESS', 'LACTATE'],
    calculated: [],
    sortOrder: 150,
  },
  {
    testCode: 'TFT',
    name: 'Thyroid function tests',
    specimen: 'Serum',
    method: '',
    members: ['TSH', 'FREE T4', 'FREE T3', 'T4', 'T3'],
    calculated: [],
    sortOrder: 160,
  },
  {
    testCode: 'REPRO',
    name: 'Reproductive hormones',
    specimen: 'Serum',
    method: '',
    members: ['FSH', 'LH', 'PROLACTIN', 'ESTRADIOL', 'PROGESTERONE', 'TESTOSTERONE'],
    calculated: [],
    sortOrder: 170,
  },
  {
    testCode: 'HCG',
    name: 'Beta-hCG',
    specimen: 'Serum',
    method: '',
    members: ['BETA HCG'],
    calculated: [],
    sortOrder: 180,
  },
  {
    testCode: 'CORTISOL',
    name: 'Cortisol',
    specimen: 'Serum',
    method: '',
    members: ['CORTISOL'],
    calculated: [],
    sortOrder: 190,
  },
  {
    testCode: 'TUMOUR',
    name: 'Tumour markers',
    specimen: 'Serum',
    method: '',
    members: ['PSA', 'FREE PSA', 'AFP', 'CEA', 'CA 125', 'CA 15-3', 'CA 19-9'],
    calculated: [],
    sortOrder: 200,
  },
  {
    testCode: 'VITAMINS',
    name: 'Vitamins',
    specimen: 'Serum',
    method: '',
    members: ['VITAMIN B12', 'FOLATE', 'VITAMIN D'],
    calculated: [],
    sortOrder: 210,
  },
];

/** The full blood count as it was first shipped, so a register nobody has changed can take the fuller list. */
export const FORMER_FBC_MEMBERS = [
  'WBC', 'RBC', 'HGB', 'HCT', 'MCV', 'MCH', 'MCHC', 'RDW-CV', 'RDW-SD',
  'PLT', 'MPV', 'PDW', 'P-LCR', 'PCT',
  'NEUT#', 'LYMPH#', 'MONO#', 'EO#', 'BASO#', 'MID#', 'GRAN#',
  'NEUT%', 'LYMPH%', 'MONO%', 'EO%', 'BASO%', 'MID%', 'GRAN%',
  'IG#', 'IG%', 'NRBC#', 'NRBC%',
];

/** What a page carried before every parameter had a heading of its own. Comments written then are filed under it. */
export const FORMER_OTHER_CODE = 'OTHER';

/**
 * The patient details a report is not printed without.
 *
 * Asked for at the moment of printing where neither the patient register, the
 * page nor the analyser supplied them. Filling a form never waits on them.
 */
export const REQUIRED_PATIENT_DETAILS = ['patientName', 'patientId', 'age', 'sex'] as const;
export type PatientDetail = (typeof REQUIRED_PATIENT_DETAILS)[number] | 'birthDate';

export const PATIENT_DETAIL_LABELS: Record<PatientDetail, string> = {
  patientName: 'Patient name',
  patientId: 'Patient ID',
  age: 'Age',
  sex: 'Sex',
  birthDate: 'Date of birth',
};

/** The comparable form of a parameter name, whatever an analyser called it. */
export function parameterKey(...names: Array<string | null | undefined>): string {
  return reportParameterKey(...names);
}

export interface TestGroup<T> {
  /** Null where the register has no examination for these parameters. */
  test: ReportTest | null;
  /** The code and the heading the page carries: the examination's, or worked out from the parameters. */
  testCode: string;
  name: string;
  items: T[];
}

export interface GroupOptions<T> {
  /** The parameter as it is printed, for a heading of its own. */
  nameOf: (item: T) => string;
  /** What several parameters nothing here knows are headed: the laboratory section, or the analyser. */
  heading?: string | null;
}

const BENCH_NAMES: Record<string, string> = {
  haematology: 'Haematology', chemistry: 'Clinical chemistry', coagulation: 'Coagulation', immunoassay: 'Immunoassay',
};

/** A heading for parameters the register has no examination for: their own names, or where they were measured. */
function headingFor(names: string[], heading: string | null | undefined): string {
  if (names.length <= 3) return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return String(heading ?? '').trim() || 'Laboratory results';
}

function codeFor(name: string, taken: Set<string>): string {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 14) || 'LAB';
  let code = base;
  for (let n = 2; taken.has(code); n += 1) code = `${base}${n}`;
  return code;
}

/**
 * Which examinations a transmission holds, and which parameters belong to each.
 *
 * The examination that accounts for most of what is left is taken first, and
 * what it accounts for is set aside; the next is then judged on what remains.
 * Where two account for the same number, the smaller definition is taken, so
 * a transmission of urea and creatinine is an RFT rather than a BUE & Cr with
 * the electrolytes missing. Each parameter prints once.
 *
 * Within an examination the parameters print in the order its definition
 * lists them. A parameter no definition lists still prints under a heading:
 * one an analyser sent with a blood count belongs to that count and follows
 * it, and any other is an examination in its own name.
 */
export function groupByTest<T>(
  items: T[],
  keyOf: (item: T) => string,
  tests: ReportTest[],
  options: GroupOptions<T>,
): Array<TestGroup<T>> {
  const active = tests.filter(test => test.isActive);
  const definitions = active.map(test => ({
    test,
    order: new Map([...test.members, ...test.calculated].map((name, index) => [parameterKey(name), index] as const)),
  }));

  const keyed = items.map((item, index) => ({ item, index, key: keyOf(item) }));
  let remaining = keyed.filter(entry => entry.key);
  const unkeyed = keyed.filter(entry => !entry.key);
  const chosen: Array<{ test: ReportTest; order: Map<string, number>; entries: typeof keyed }> = [];
  const taken = new Set<ReportTest>();

  for (;;) {
    let best: (typeof chosen)[number] | null = null;
    for (const definition of definitions) {
      if (taken.has(definition.test)) continue;
      const entries = remaining.filter(entry => definition.order.has(entry.key));
      if (!entries.length) continue;
      if (!best || entries.length > best.entries.length
        || (entries.length === best.entries.length && definition.test.members.length < best.test.members.length)) {
        best = { ...definition, entries };
      }
    }
    if (!best) break;
    chosen.push(best);
    taken.add(best.test);
    const used = new Set(best.entries);
    remaining = remaining.filter(entry => !used.has(entry));
  }

  const groups: Array<TestGroup<T>> = chosen
    .sort((a, b) => a.test.sortOrder - b.test.sortOrder || a.test.name.localeCompare(b.test.name))
    .map(({ test, order, entries }) => ({
      test,
      testCode: test.testCode,
      name: test.name,
      items: [...entries]
        .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0) || a.index - b.index)
        .map(entry => entry.item),
    }));

  const left = [...remaining, ...unkeyed].sort((a, b) => a.index - b.index);
  if (!left.length) return groups;

  // The blood count, by what it holds rather than by its code, which a laboratory may change.
  const count = groups.find(group => group.items.length >= 5
    && group.items.filter(item => reportDiscipline(keyOf(item), options.nameOf(item)) === 'haematology').length * 2 > group.items.length);
  const alone: typeof left = [];
  for (const entry of left) {
    const discipline = reportDiscipline(entry.key, options.nameOf(entry.item));
    if (count && (discipline === 'haematology' || discipline === null)) count.items.push(entry.item);
    else alone.push(entry);
  }
  if (alone.length) {
    const codes = new Set(tests.map(test => test.testCode));
    // Parameters of one bench print together under its name, as they do when an examination is switched off.
    const benches = new Map<string, typeof left>();
    for (const entry of alone) {
      const bench = reportDiscipline(entry.key, options.nameOf(entry.item)) ?? '';
      benches.set(bench, [...(benches.get(bench) ?? []), entry]);
    }
    for (const [bench, entries] of benches) {
      const name = headingFor(entries.map(entry => options.nameOf(entry.item)), BENCH_NAMES[bench] ?? options.heading);
      const code = codeFor(name, codes);
      codes.add(code);
      groups.push({ test: null, testCode: code, name, items: entries.map(entry => entry.item) });
    }
  }
  return groups;
}
