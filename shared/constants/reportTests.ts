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
import { analyteKey, canonicalAnalyte } from './formIntelligence.js';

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
      'WBC', 'RBC', 'HGB', 'HCT', 'MCV', 'MCH', 'MCHC', 'RDW-CV', 'RDW-SD',
      'PLT', 'MPV', 'PDW', 'P-LCR', 'PCT',
      'NEUT#', 'LYMPH#', 'MONO#', 'EO#', 'BASO#', 'MID#', 'GRAN#',
      'NEUT%', 'LYMPH%', 'MONO%', 'EO%', 'BASO%', 'MID%', 'GRAN%',
      'IG#', 'IG%', 'NRBC#', 'NRBC%',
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
];

/** What a parameter not in any examination prints under. */
export const OTHER_EXAMINATIONS = { testCode: 'OTHER', name: 'Other examinations' } as const;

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
  for (const name of names) {
    const text = String(name ?? '').trim();
    if (!text) continue;
    const canonical = canonicalAnalyte(text);
    if (canonical) return analyteKey(canonical);
  }
  for (const name of names) {
    const text = String(name ?? '').trim();
    if (text) return analyteKey(text);
  }
  return '';
}

export interface TestGroup<T> {
  /** Null for the parameters no examination claims. */
  test: ReportTest | null;
  items: T[];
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
 * lists them. Anything no examination claims is kept, in the order it
 * arrived, under "Other examinations".
 */
export function groupByTest<T>(
  items: T[],
  keyOf: (item: T) => string,
  tests: ReportTest[],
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
      items: [...entries]
        .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0) || a.index - b.index)
        .map(entry => entry.item),
    }));

  const left = [...remaining, ...unkeyed].sort((a, b) => a.index - b.index).map(entry => entry.item);
  if (left.length) groups.push({ test: null, items: left });
  return groups;
}
