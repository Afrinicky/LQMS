/**
 * Biological reference intervals, by age, by sex and by analyser.
 *
 * ----------------------------------------------------------------------------
 * Why this file is shaped the way it is
 * ----------------------------------------------------------------------------
 * A reference interval is not a property of a test. It is a property of a test
 * AND the person it was run on. A haemoglobin of 12.5 g/dL is unremarkable in
 * an adult woman, low in an adult man, and frankly high in a six-month-old.
 *
 * So every row here carries the population it belongs to, and the report picks
 * the most specific row that actually fits the patient in front of it. A row
 * whose band excludes the patient is never used as a fallback: a blank is
 * better than a wrong answer on a document somebody treats a patient from.
 *
 * It is a property of the method as well. A row may name the analysers it was
 * established on, and is then used only for results from those.
 *
 * ----------------------------------------------------------------------------
 * The age bands
 * ----------------------------------------------------------------------------
 * Stated in exact days and deliberately NOT overlapping: one band ends the day
 * before the next begins, so the day of a birthday falls in one band only.
 *
 * ----------------------------------------------------------------------------
 * Where the numbers come from
 * ----------------------------------------------------------------------------
 * ISO 15189 asks a laboratory to define its reference intervals and to record
 * their basis, and CLSI EP28-A3c says how an interval is established or taken
 * over from elsewhere. Neither publishes a table of values. These are
 * therefore taken from laboratories and studies that do, and each row names
 * its own. Rows marked "Textbook interval" are the values in general use,
 * where no such publication was available.
 *
 * EVERY ROW IS A STARTING POINT, NOT A DECISION. The laboratory is expected to
 * review them against its method and its population (EP28-A3c allows this with
 * twenty healthy subjects) and to replace any it does not accept.
 */
import type { RangeSex } from './labReport.js';

export interface IntervalSeed {
  /** The parameter, spelled as this system names it. */
  analyte: string;
  sex?: RangeSex;
  /** Inclusive, in whole days. Omit both for "any age". */
  fromDays?: number;
  toDays?: number;
  /** How a laboratory says that band out loud. */
  ageLabel?: string;
  low?: string;
  high?: string;
  /** Where the interval is a statement rather than two limits. */
  textValue?: string;
  unit?: string;
  /** The analysers it was established on, by profile. Omit for any. */
  analysers?: string[];
  /** Where this interval came from, printed on the register. */
  source: string;
  note?: string;
}

/* ============================================================================
   Sources
   ========================================================================= */
const MFT_H = 'Manchester University NHS Foundation Trust, Haematology User Guide, revision 18';
const MFT_B = 'Manchester University NHS Foundation Trust, Biochemistry Reference Ranges, version 15';
const NBT_B = 'North Bristol NHS Trust, Age-related Reference Ranges: Biochemistry, version 7';
const NBT_C = 'North Bristol NHS Trust, Reference Ranges for Coagulation Tests, version 3 (Werfen)';
const XN = 'Sysmex XN-2000 study, Ann Lab Med 2016;36:244, by CLSI EP28-A3c';
const GHANA_CHILD = 'Northern Ghana children, 2024, doi 10.1155/2024/6607281';
const GHANA_ADULT = 'Kintampo, Ghana adults, PLoS ONE 2012, e36308';
const ELITECH = 'ELITech reagent inserts, as published in PLoS ONE 2012, e36308';
const ABX = 'HORIBA ABX values, as published in PLoS ONE 2012, e36308';
const NCEP = 'NCEP ATP III';
const TEXTBOOK = 'Textbook interval';

/* ============================================================================
   Bands
   ----------------------------------------------------------------------------
   365.25 days to the year, so eighteen years is 6575 days and not 6570.
   ========================================================================= */
type Band = Pick<IntervalSeed, 'fromDays' | 'toDays' | 'ageLabel'>;
const startOf = (years: number) => Math.ceil(years * 365.25);
const days = (from: number, to: number, ageLabel: string): Band => ({ fromDays: from, toDays: to, ageLabel });
/** From one birthday to the day before another; the label names the last age inside it. */
const years = (from: number, to?: number): Band => (to === undefined
  ? { fromDays: startOf(from), ageLabel: `${from} years and over` }
  : { fromDays: startOf(from), toDays: startOf(to) - 1, ageLabel: to - from === 1 ? `${from} years` : `${from} – ${to - 1} years` });
const to = (fromDays: number, untilYears: number, ageLabel: string): Band =>
  ({ fromDays, toDays: startOf(untilYears) - 1, ageLabel });
const ANY: Band = {};
const ADULT = years(18);

type Entry = [Band, string | null, string | null, RangeSex?, string?];

/** The rows of one parameter from one source. */
function rows(analyte: string, unit: string | undefined, source: string, entries: Entry[], extra: Partial<IntervalSeed> = {}): IntervalSeed[] {
  return entries.map(([band, low, high, sex, note]) => ({
    analyte, unit, source, ...band, ...extra,
    ...(low === null ? {} : { low }), ...(high === null ? {} : { high }),
    ...(sex ? { sex } : {}), ...(note ? { note } : {}),
  }));
}
/** A statement in place of two limits, for a parameter that changes with the cycle. */
const says = (analyte: string, unit: string | undefined, source: string, band: Band, sex: RangeSex, textValue: string): IntervalSeed =>
  ({ analyte, unit, source, ...band, sex, textValue });

/* ============================================================================
   Full blood count
   ========================================================================= */
const B = {
  birth: days(0, 1, 'Birth'), d2: days(2, 14, '2 – 14 days'), d15: days(15, 30, '15 – 30 days'),
  m1: days(31, 91, '1 – 3 months'), m3: days(92, 365, '3 – 12 months'),
  y1: years(1, 6), y6: years(6, 12), y12: years(12, 18),
};
/** One line of the age table: birth, 2-14 d, 15-30 d, 1-3 m, 3-12 m, 1-6 y, 6-12 y, then girls, boys, women, men. */
function count(analyte: string, unit: string, limits: Array<[string, string]>, note?: string): IntervalSeed[] {
  const [birth, d2, d15, m1, m3, y1, y6, girl, boy, woman, man] = limits;
  const adult = woman[0] === man[0] && woman[1] === man[1]
    ? [[ADULT, ...woman, undefined, note]] as Entry[]
    : [[ADULT, ...woman, 'female', note], [ADULT, ...man, 'male', note]] as Entry[];
  const teens = girl[0] === boy[0] && girl[1] === boy[1]
    ? [[B.y12, ...girl]] as Entry[] : [[B.y12, ...girl, 'female'], [B.y12, ...boy, 'male']] as Entry[];
  return rows(analyte, unit, MFT_H, [
    [B.birth, ...birth], [B.d2, ...d2], [B.d15, ...d15], [B.m1, ...m1], [B.m3, ...m3], [B.y1, ...y1], [B.y6, ...y6],
    ...teens, ...adult,
  ]);
}
const ghana = (text: string) => `Adults in Kintampo, Ghana (PLoS ONE 2012): ${text}`;
const S10 = <T,>(value: T, times: number): T[] => Array.from({ length: times }, () => value);
const X9 = '10^3/uL';

const FBC: IntervalSeed[] = [
  ...count('WBC', X9, [['6.0', '26.0'], ['6.0', '21.0'], ['5.0', '20.0'], ['5.0', '17.0'], ['6.0', '17.0'], ['6.0', '17.0'],
    ['4.5', '14.5'], ['4.5', '13.0'], ['4.5', '13.0'], ['4.0', '11.0'], ['4.0', '11.0']], ghana('3.4 – 9.2')),
  ...count('RBC', '10^6/uL', [['3.7', '6.5'], ['3.9', '6.0'], ['3.3', '6.0'], ['3.1', '4.5'], ['3.8', '4.9'], ['3.9', '5.1'],
    ['3.9', '5.2'], ['4.1', '5.1'], ['4.2', '5.5'], ['3.8', '5.5'], ['4.5', '6.0']], ghana('men 3.79 – 5.96, women 3.09 – 5.30')),
  ...count('HGB', 'g/dL', [['14.9', '23.7'], ['13.4', '20.5'], ['11.0', '18.0'], ['9.4', '13.0'], ['10.0', '13.0'], ['10.1', '13.8'],
    ['11.1', '14.7'], ['12.1', '15.1'], ['12.1', '16.6'], ['11.5', '16.5'], ['13.0', '18.0']], ghana('men 11.3 – 16.4, women 8.8 – 14.4')),
  ...count('HCT', '%', [['47', '75'], ['41', '68'], ['30', '50'], ['28', '42'], ['30', '38'], ['30', '40'],
    ['32', '42'], ['35', '44'], ['35', '49'], ['37', '47'], ['40', '52']], ghana('men 33.2 – 50.5, women 26.4 – 45.0')),
  ...count('MCV', 'fL', [['100', '130'], ['95', '120'], ['90', '105'], ['84', '98'], ['73', '95'], ['73', '88'],
    ['77', '91'], ['78', '95'], ['78', '95'], ['80', '98'], ['80', '98']], ghana('72 – 97')),
  ...count('MCH', 'pg', [['32.0', '39.0'], ['30.0', '40.0'], ['30.0', '36.0'], ['27.5', '34.0'], ['23.0', '31.5'], ['24.0', '30.0'],
    ['24.0', '30.0'], ['26.0', '32.0'], ['26.0', '32.0'], ['27.0', '33.0'], ['27.0', '33.0']], ghana('22.6 – 33.5')),
  ...count('MCHC', 'g/dL', [['30.0', '36.0'], ['30.0', '36.5'], ['30.0', '36.0'], ['30.0', '35.0'], ['33.0', '36.0'], ['31.0', '35.0'],
    ['31.0', '35.0'], ['31.0', '36.0'], ['31.0', '36.0'], ['32.0', '36.5'], ['32.0', '36.5']], ghana('30.5 – 36.2')),
  ...count('PLT', X9, [['150', '450'], ['150', '500'], ['150', '600'], ['150', '650'], ['150', '560'], ['150', '550'],
    ['150', '430'], ['150', '430'], ['150', '430'], ['150', '400'], ['150', '400']], ghana('men 88 – 352, women 89 – 403')),
  ...count('NEUT#', X9, [['2.7', '14.4'], ['1.5', '10.0'], ['1.0', '9.0'], ['1.0', '8.0'], ['1.0', '6.0'], ['1.0', '8.5'],
    ['1.5', '8.0'], ['1.5', '6.0'], ['1.5', '6.0'], ['1.8', '7.5'], ['1.8', '7.5']]),
  ...count('LYMPH#', X9, [['2.0', '7.3'], ['2.8', '9.1'], ['2.8', '10.0'], ['3.3', '10.3'], ['3.3', '11.5'], ['1.8', '10.5'],
    ['1.5', '5.0'], ['1.5', '4.5'], ['1.5', '4.5'], ['1.0', '4.0'], ['1.0', '4.0']]),
  ...count('MONO#', X9, [['0.1', '2.5'], ['0.1', '2.0'], ['0.1', '1.5'], ['0.2', '1.5'], ['0.2', '1.3'], ['0.1', '1.3'],
    ['0.1', '1.3'], ['0.1', '1.3'], ['0.1', '1.3'], ['0.2', '1.0'], ['0.2', '1.0']]),
  ...count('EO#', X9, [['0.00', '0.90'], ['0.00', '0.90'], ['0.00', '0.90'], ['0.02', '0.90'], ['0.05', '1.10'], ['0.05', '1.10'],
    ['0.05', '1.00'], ['0.05', '0.80'], ['0.05', '0.80'], ['0.00', '0.40'], ['0.00', '0.40']]),
  ...count('BASO#', X9, [['0.00', '0.10'], ['0.00', '0.10'], ['0.00', '0.10'], ['0.02', '0.13'], ['0.02', '0.20'], ['0.02', '0.13'],
    ['0.02', '0.12'], ['0.02', '0.12'], ['0.02', '0.12'], ['0.00', '0.10'], ['0.00', '0.10']]),
  ...count('RET%', '%', [['2.0', '6.0'], ['2.0', '6.0'], ...S10<[string, string]>(['0.2', '2.0'], 7), ['0.5', '1.5'], ['0.5', '1.5']]),
  ...count('RET#', '10^9/L', [['80', '360'], ['80', '360'], ['33', '180'], ['6', '100'], ['7', '105'], ['8', '105'],
    ['8', '105'], ['8', '110'], ['8', '110'], ['20', '80'], ['20', '80']]),
  ...rows('RDW-CV', '%', MFT_H, [[ANY, '11.0', '14.0', undefined, ghana('11.5 – 16.7')]]),
  ...rows('MPV', 'fL', MFT_H, [[ANY, '7.1', '10.7', undefined, 'Depends strongly on the analyser.']]),
  ...rows('RDW-SD', 'fL', TEXTBOOK, [[ANY, '37.0', '54.0']]),
  ...rows('PDW', 'fL', TEXTBOOK, [[ANY, '9.0', '17.0', undefined, 'Depends strongly on the analyser.']]),
  ...rows('P-LCR', '%', TEXTBOOK, [[ANY, '13.0', '43.0']]),
  ...rows('P-LCC', X9, TEXTBOOK, [[ANY, '30', '90']]),
  ...rows('PCT', '%', TEXTBOOK, [[ANY, '0.17', '0.35']]),

  /* ---- Differential, percentage ------------------------------------------- */
  ...([
    ['NEUT%', '26.6', '67.9', '29.0', '64.9', '40', '80'], ['LYMPH%', '21.3', '63.8', '26.4', '57.9', '20', '40'],
    ['MONO%', '3.3', '10.9', '3.8', '11.1', '2', '10'], ['EO%', '0.2', '6.8', '0.6', '6.7', '1', '6'],
    ['BASO%', '0.1', '0.4', '0.1', '0.4', '0', '2'],
  ] as const).flatMap(([name, l1, h1, l6, h6, la, ha]) => [
    ...rows(name, '%', GHANA_CHILD, [[to(31, 6, '1 month – 5 years'), l1, h1], [years(6, 13), l6, h6]]),
    ...rows(name, '%', 'Dacie and Lewis Practical Haematology', [[years(13), la, ha]]),
  ]),
  ...rows('GRAN#', X9, GHANA_ADULT, [[ADULT, '1.5', '5.6']]),
  ...rows('GRAN%', '%', GHANA_ADULT, [[ADULT, '32.0', '68.1']]),
  ...rows('MID#', X9, TEXTBOOK, [[ANY, '0.1', '1.5']]),
  ...rows('MID%', '%', TEXTBOOK, [[ANY, '3.0', '15.0']]),

  /* ---- Reported by the Sysmex XN and its relatives ------------------------- */
  ...rows('IG#', X9, XN, [[days(31, 60_000, 'From 1 month'), '0.00', '0.04']]),
  ...rows('IG%', '%', XN, [[days(31, 60_000, 'From 1 month'), '0.0', '0.5']]),
  ...rows('NRBC#', X9, XN, [[days(31, 60_000, 'From 1 month'), '0.00', '0.03']]),
  ...rows('NRBC%', '%', XN, [[days(31, 60_000, 'From 1 month'), '0.0', '0.5']]),
  ...rows('IRF', '%', XN, [[years(18, 41), '2.9', '15.1'], [years(41, 61), '2.7', '15.0'], [years(61), '3.5', '18.9']]),
  ...rows('LFR', '%', XN, [[years(18, 41), '84.9', '97.1'], [years(41, 61), '85.0', '97.3'], [years(61), '81.0', '96.6']]),
  ...rows('MFR', '%', XN, [[years(18, 41), '2.6', '12.4'], [years(41, 61), '2.6', '12.6'], [years(61), '3.2', '13.8']]),
  ...rows('HFR', '%', XN, [[years(18, 41), '0.0', '3.1'], [years(41, 61), '0.0', '2.7'], [years(61), '0.0', '6.3']]),
  ...rows('RET-HE', 'pg', XN, [[years(18, 41), '31.1', '36.2', 'male'], [years(41, 61), '31.6', '36.4', 'male'], [years(61), '31.3', '37.4', 'male'],
    [years(18, 41), '25.7', '34.8', 'female'], [years(41, 61), '28.4', '35.7', 'female'], [years(61), '29.8', '36.5', 'female']]),
  ...rows('IPF', '%', XN, [[ADULT, '1.0', '9.0']]),
  ...rows('MICROR', '%', XN, [[years(18, 41), '0.1', '5.8'], [years(41, 61), '0.1', '6.8'], [years(61), '0.2', '1.9']]),
  ...rows('MACROR', '%', XN, [[years(18, 41), '3.3', '5.6', 'male'], [years(41, 61), '3.6', '7.8', 'male'], [years(61), '3.1', '8.8', 'male'],
    [years(18, 41), '1.3', '8.5', 'female'], [years(41, 61), '3.2', '8.0', 'female'], [years(61), '3.2', '6.8', 'female']]),
  ...rows('HYPO-HE', '%', XN, [[years(18, 41), '0.0', '0.3', 'male'], [years(41, 61), '0.0', '0.2', 'male'], [years(61), '0.1', '0.4', 'male'],
    [years(18, 41), '0.1', '0.9', 'female'], [years(41, 61), '0.0', '0.8', 'female'], [years(61), '0.0', '0.4', 'female']]),
  ...rows('HYPER-HE', '%', XN, [[years(18, 41), '0.4', '0.8', 'male'], [years(41, 61), '0.5', '0.8', 'male'], [years(61), '0.4', '0.9', 'male'],
    [years(18, 41), '0.1', '0.7', 'female'], [years(41, 61), '0.2', '0.7', 'female'], [years(61), '0.4', '0.7', 'female']]),
  ...rows('DELTA-HE', 'pg', XN, [[ADULT, '1.7', '4.4']]),
  ...rows('FRC%', '%', XN, [[ADULT, '0.00', '0.14', 'male'], [ADULT, '0.00', '0.45', 'female']]),
  // Rises with age, and is read on the conventional Westergren limits.
  ...rows('ESR', 'mm/h', MFT_H, [[to(0, 16, 'Under 16 years'), '4', '10']]),
  ...rows('ESR', 'mm/h', 'Dacie and Lewis Practical Haematology', [
    [years(16, 51), null, '10', 'male'], [years(51, 61), null, '12', 'male'], [years(61, 71), null, '14', 'male'], [years(71), null, '30', 'male'],
    [years(16, 51), null, '12', 'female'], [years(51, 61), null, '19', 'female'], [years(61, 71), null, '20', 'female'], [years(71), null, '35', 'female']]),
];

/* ============================================================================
   Clinical chemistry
   ========================================================================= */
const UREA_BANDS: Entry[] = [
  [days(0, 30, 'Under 1 month'), '2.0', '5.0'], [days(31, 365, '1 – 12 months'), '2.5', '6.0'],
  [years(1, 12), '2.5', '6.5'], [years(12, 18), '3.0', '7.5'], [ADULT, '2.5', '7.8'],
];
/** The same limits for both sexes up to thirteen, then apart. */
const CREATININE_CHILD: Entry[] = [
  [days(0, 13, 'Under 14 days'), '27', '81'], [days(14, 365, '14 days – 1 year'), '14', '34'], [years(1, 3), '15', '31'],
  [years(3, 5), '23', '37'], [years(5, 7), '25', '42'], [years(7, 9), '30', '48'], [years(9, 11), '28', '57'],
  [years(11, 12), '36', '64'], [years(12, 13), '36', '67'],
];

const CHEMISTRY: IntervalSeed[] = [
  /* ---- Renal and electrolytes ------------------------------------------- */
  ...rows('UREA', 'mmol/L', MFT_B, UREA_BANDS.map((entry, i) => (i === 4 ? [entry[0], entry[1], entry[2], undefined, ghana('0.9 – 5.7')] as Entry : entry))),
  ...rows('BUN', 'mmol/L', MFT_B, UREA_BANDS),
  ...rows('CREATININE', 'umol/L', MFT_B, [...CREATININE_CHILD,
    [years(13, 14), '38', '76', 'male'], [years(14, 15), '40', '83', 'male'], [years(15, 16), '47', '98', 'male'], [years(16, 17), '54', '99', 'male'],
    [years(17, 18), '55', '104', 'male'], [ADULT, '59', '104', 'male', ghana('56 – 119')],
    [years(13, 14), '38', '74', 'female'], [years(14, 15), '43', '75', 'female'], [years(15, 16), '44', '79', 'female'], [years(16, 17), '48', '81', 'female'],
    [years(17), '45', '84', 'female', ghana('47 – 110')]]),
  ...rows('SODIUM', 'mmol/L', MFT_B, [[days(0, 6, 'Under 1 week'), '131', '144'], [days(7, 27, '1 – 4 weeks'), '132', '142'],
    [{ fromDays: 28, ageLabel: 'From 4 weeks' }, '133', '146']]),
  ...rows('POTASSIUM', 'mmol/L', MFT_B, [[days(0, 27, 'Under 4 weeks'), '3.4', '6.0'], [to(28, 18, '4 weeks – 17 years'), '3.5', '5.0'],
    [ADULT, '3.5', '5.3']]),
  ...rows('CHLORIDE', 'mmol/L', MFT_B, [[ANY, '95', '108']]),
  ...rows('BICARBONATE', 'mmol/L', MFT_B, [[to(0, 16, 'Under 16 years'), '19', '28'], [years(16), '22', '29']]),
  ...rows('CALCIUM', 'mmol/L', MFT_B, [[days(0, 365, 'Under 1 year'), '2.16', '2.74'], [years(1, 18), '2.31', '2.64'], [ADULT, '2.20', '2.60']]),
  ...rows('CORRECTED CALCIUM', 'mmol/L', MFT_B, [[days(0, 13, 'Under 14 days'), '1.90', '2.80'], [to(14, 18, '14 days – 17 years'), '2.20', '2.70'],
    [ADULT, '2.20', '2.60']]),
  ...rows('IONIZED CALCIUM', 'mmol/L', TEXTBOOK, [[ANY, '1.15', '1.33']]),
  ...rows('PHOSPHATE', 'mmol/L', MFT_B, [[days(0, 30, 'Under 1 month'), '1.40', '2.80'], [days(31, 365, '1 – 12 months'), '1.20', '2.20'],
    [years(1, 3), '1.10', '2.00'], [years(3, 12), '1.00', '1.80'], [years(12, 16), '0.95', '1.50'], [years(16, 18), '0.80', '1.40'], [ADULT, '0.80', '1.50']]),
  ...rows('MAGNESIUM', 'mmol/L', MFT_B, [[ANY, '0.70', '1.00']]),
  ...rows('URIC ACID', 'umol/L', MFT_B, [[days(0, 14, 'Under 15 days'), '158', '748'], [days(15, 365, '15 days – 1 year'), '88', '370'],
    [years(1, 12), '100', '282'], [years(12, 19), '150', '446', 'male'], [years(12, 19), '147', '342', 'female'],
    [years(19), '200', '430', 'male', ghana('126 – 418')], [years(19), '140', '360', 'female', ghana('83 – 381')]]),
  ...rows('EGFR', 'mL/min/1.73m2', MFT_B, [[ADULT, '90', null, undefined,
    'KDIGO: 60 to 89 is mildly decreased and is not kidney disease on its own; below 60 for three months or more is.']]),
  ...rows('CREATININE CLEARANCE', 'mL/min', MFT_B, [[ADULT, '71', '151']]),
  ...rows('ANION GAP', 'mmol/L', TEXTBOOK, [[ANY, '8', '16', undefined, 'Calculated without potassium.']]),
  // A ratio depends on the units it is worked out in, so the unit is stated and printed.
  ...rows('UREA CREATININE RATIO', 'mmol/mmol', TEXTBOOK, [[ADULT, '40', '100']]),
  ...rows('BUN CREATININE RATIO', 'mg/mg', TEXTBOOK, [[ADULT, '10', '20']]),

  /* ---- Liver ------------------------------------------------------------- */
  ...rows('TOTAL PROTEIN', 'g/L', MFT_B, [[days(0, 14, 'Under 15 days'), '51', '80'], [days(15, 365, '15 days – 1 year'), '43', '69'],
    [years(1, 6), '59', '73'], [years(6, 9), '62', '75'], [years(9), '63', '78']]),
  ...rows('ALBUMIN', 'g/L', MFT_B, [[days(0, 28, 'Under 29 days'), '25', '35'], [days(29, 182, '1 – 6 months'), '28', '40'],
    [to(183, 17, '6 months – 16 years'), '30', '45'], [years(17, 18), '34', '48'], [ADULT, '35', '50']]),
  ...rows('GLOBULIN', 'g/L', MFT_B, [[ANY, '15', '42']]),
  ...rows('ALBUMIN GLOBULIN RATIO', undefined, TEXTBOOK, [[ADULT, '1.0', '2.2']]),
  ...rows('TOTAL BILIRUBIN', 'umol/L', MFT_B, [[{ fromDays: 29, ageLabel: 'From 29 days' }, null, '21', undefined, ghana('2.9 – 25.8')]]),
  ...rows('DIRECT BILIRUBIN', 'umol/L', MFT_B, [[days(0, 28, 'Under 29 days'), '1', '13'], [to(29, 18, '29 days – 17 years'), '1', '8'], [ADULT, null, '5']]),
  ...rows('INDIRECT BILIRUBIN', 'umol/L', TEXTBOOK, [[{ fromDays: 29, ageLabel: 'From 29 days' }, null, '17']]),
  ...rows('ALT', 'U/L', MFT_B, [[days(0, 28, 'Under 29 days'), null, '90'], [{ fromDays: 29, ageLabel: 'From 29 days' }, null, '50', 'male', ghana('8 – 54')],
    [{ fromDays: 29, ageLabel: 'From 29 days' }, null, '35', 'female', ghana('6 – 51')]]),
  ...rows('AST', 'U/L', MFT_B, [[days(0, 14, 'Under 15 days'), '20', '98'], [to(15, 3, '15 days – 2 years'), '16', '69'],
    [years(3), null, '50', 'male', ghana('17 – 60')], [years(3), null, '35', 'female', ghana('13 – 48')]]),
  ...rows('ALP', 'U/L', MFT_B, [[days(0, 14, 'Under 15 days'), '83', '248'], [days(15, 365, '15 days – 1 year'), '122', '469'], [years(1, 10), '142', '335'],
    [years(10, 13), '129', '417'], [years(13, 15), '57', '254', 'female'], [years(13, 15), '116', '468', 'male'], [years(15, 17), '50', '136', 'female'],
    [years(15, 17), '82', '331', 'male'], [years(17, 18), '45', '130', 'female'], [years(17, 18), '55', '149', 'male'], [ADULT, '30', '130', undefined, ghana('85 – 241')]]),
  ...rows('GGT', 'U/L', MFT_B, [[days(0, 14, 'Under 15 days'), '17', '175'], [days(15, 365, '15 days – 1 year'), '5', '101'], [years(1, 11), '4', '24'],
    [years(11, 19), '4', '31'], [years(19), '10', '71', 'male'], [years(19), '6', '42', 'female']]),
  ...rows('LDH', 'U/L', MFT_B, [[days(0, 14, 'Under 15 days'), '30', '1143'], [days(15, 365, '15 days – 1 year'), '169', '435'], [years(1, 10), '196', '314'],
    [years(10, 15), '163', '279', 'male'], [years(10, 15), '163', '269', 'female'], [years(15), '139', '249']]),

  /* ---- Glucose and glycaemic control -------------------------------------- */
  ...rows('GLUCOSE', 'mmol/L', MFT_B, [[days(0, 1, 'Under 2 days'), '2.0', '6.1'], [days(2, 7, '2 – 7 days'), '2.6', '6.1'],
    [to(8, 18, '8 days – 17 years'), '3.0', '6.5'], [ADULT, '4.1', '5.6', undefined, 'Fasting. A random sample is read against a different threshold.']]),
  ...rows('HBA1C', '%', 'American Diabetes Association', [[ANY, '4.0', '5.6']]),
  ...rows('HBA1C', 'mmol/mol', MFT_B, [[ANY, '20', '41']]),

  /* ---- Lipids -------------------------------------------------------------- */
  ...rows('TOTAL CHOLESTEROL', 'mmol/L', MFT_B, [[days(0, 14, 'Under 15 days'), '1.2', '3.2'], [days(15, 365, '15 days – 1 year'), '1.7', '6.1'], [years(1, 19), '2.9', '5.4']]),
  ...rows('TOTAL CHOLESTEROL', 'mmol/L', NCEP, [[years(19), null, '5.2', undefined, 'A desirable concentration, not a population interval.']]),
  ...rows('TRIGLYCERIDES', 'mmol/L', MFT_B, [[days(0, 14, 'Under 15 days'), '1.0', '3.3'], [days(15, 365, '15 days – 1 year'), '0.7', '3.2'], [years(1, 18), '0.5', '2.5']]),
  ...rows('TRIGLYCERIDES', 'mmol/L', NCEP, [[ADULT, null, '1.7']]),
  ...rows('HDL', 'mmol/L', MFT_B, [[days(0, 14, 'Under 15 days'), '0.2', '1.0'], [days(15, 365, '15 days – 1 year'), '0.0', '2.0'], [years(1, 4), '0.7', '1.7'],
    [years(4, 13), '0.8', '2.0'], [years(13, 18), '0.7', '2.0', 'female'], [years(13, 18), '0.7', '1.9', 'male']]),
  ...rows('HDL', 'mmol/L', NCEP, [[ADULT, '1.0', null, 'male'], [ADULT, '1.3', null, 'female']]),
  ...rows('LDL', 'mmol/L', MFT_B, [[to(0, 18, 'Under 18 years'), '1.3', '2.9']]),
  ...rows('LDL', 'mmol/L', NCEP, [[ADULT, null, '3.4']]),
  ...rows('VLDL', 'mmol/L', TEXTBOOK, [[ADULT, null, '0.8']]),
  ...rows('NON HDL CHOLESTEROL', 'mmol/L', NCEP, [[ADULT, null, '4.1']]),
  ...rows('CHOLESTEROL HDL RATIO', undefined, TEXTBOOK, [[ADULT, null, '5.0']]),

  /* ---- Cardiac, pancreatic and inflammatory --------------------------------- */
  ...rows('CK', 'U/L', MFT_B, [[days(0, 90, 'Under 3 months'), '1', '475'], [days(91, 365, '3 – 12 months'), '1', '250'],
    [years(1), '40', '320', 'male', ghana('93 – 786')], [years(1), '25', '200', 'female', ghana('58 – 476')]]),
  ...rows('CK-MB', 'U/L', TEXTBOOK, [[ADULT, null, '25']]),
  ...rows('MYOGLOBIN', 'ug/L', TEXTBOOK, [[ADULT, '28', '72', 'male'], [ADULT, '25', '58', 'female']]),
  ...rows('TROPONIN T', 'ng/L', MFT_B, [[ANY, null, '14', undefined, 'High-sensitivity assay.']]),
  ...rows('TROPONIN I', 'ug/L', TEXTBOOK, [[ANY, null, '0.04', undefined, 'Take the 99th percentile stated in the insert of the assay in use.']]),
  ...rows('NT-PROBNP', 'ng/L', MFT_B, [[ADULT, null, '400']]),
  ...rows('AMYLASE', 'U/L', TEXTBOOK, [[ADULT, '28', '100', undefined, ghana('32 – 139')]]),
  ...rows('LIPASE', 'U/L', MFT_B, [[ANY, '13', '60']]),
  ...rows('C-REACTIVE PROTEIN', 'mg/L', MFT_B, [[ANY, null, '5']]),
  ...rows('HS-CRP', 'mg/L', 'AHA and CDC statement', [[ADULT, null, '3.0', undefined, 'Average cardiovascular risk or lower.']]),
  ...rows('PROCALCITONIN', 'ug/L', MFT_B, [[{ fromDays: 4, ageLabel: 'From 4 days' }, null, '0.5', undefined, 'A decision threshold, not a population interval.']]),
  ...rows('RHEUMATOID FACTOR', 'IU/mL', TEXTBOOK, [[ADULT, null, '14']]),
  ...rows('ASO', 'IU/mL', TEXTBOOK, [[ADULT, null, '200']]),
  ...rows('URINE MICROALBUMIN', 'mg/L', TEXTBOOK, [[ADULT, null, '20']]),

  /* ---- Iron studies ---------------------------------------------------------- */
  ...rows('IRON', 'umol/L', MFT_B, [[days(28, 365, '4 weeks – 1 year'), '10.0', '30.0'], [years(1, 10), '5.0', '25.0'], [years(10, 18), '10.0', '25.0'],
    [ADULT, '5.8', '34.5', undefined, ghana('5.5 – 30.6')]]),
  ...rows('TIBC', 'umol/L', TEXTBOOK, [[ADULT, '45', '72']]),
  ...rows('UIBC', 'umol/L', TEXTBOOK, [[ADULT, '24.2', '70.1']]),
  ...rows('TRANSFERRIN', 'g/L', MFT_B, [[days(61, 365, '2 – 12 months'), '1.04', '2.24'], [years(1, 17), '2.20', '3.37'], [years(17), '2.00', '3.60']]),
  ...rows('TRANSFERRIN SATURATION', '%', MFT_B, [[ANY, '15', '45']]),
  ...rows('FERRITIN', 'ug/L', MFT_B, [[to(0, 5, 'Under 5 years'), '12', '400', 'male'], [years(5), '15', '400', 'male'],
    [to(0, 5, 'Under 5 years'), '12', '150', 'female'], [years(5), '15', '150', 'female']]),

  /* ---- Blood gases -------------------------------------------------------------- */
  ...rows('PH', undefined, TEXTBOOK, [[ANY, '7.35', '7.45', undefined, 'Arterial blood.']]),
  ...rows('PCO2', 'mmHg', TEXTBOOK, [[ANY, '35', '45', undefined, 'Arterial blood.']]),
  ...rows('PCO2', 'kPa', TEXTBOOK, [[ANY, '4.7', '6.0', undefined, 'Arterial blood.']]),
  ...rows('PO2', 'mmHg', TEXTBOOK, [[ANY, '80', '100', undefined, 'Arterial blood, breathing air.']]),
  ...rows('PO2', 'kPa', TEXTBOOK, [[ANY, '10.7', '13.3', undefined, 'Arterial blood, breathing air.']]),
  ...rows('BASE EXCESS', 'mmol/L', TEXTBOOK, [[ANY, '-2', '2']]),
  ...rows('LACTATE', 'mmol/L', MFT_B, [[ANY, '0.6', '2.5']]),
];

/* ============================================================================
   Coagulation
   ----------------------------------------------------------------------------
   More method-dependent than anything else here: a prothrombin time is only
   meaningful against the reagent and analyser that produced it, so these must
   be replaced with the intervals the laboratory's own reagent lot gives.
   ========================================================================= */
const COAGULATION: IntervalSeed[] = (() => {
  const bands = [days(0, 28, 'Under 29 days'), days(29, 182, '1 – 5 months'), days(183, 365, '6 – 11 months'), years(1, 6), years(6, 11), years(11, 18), ADULT];
  const by = (analyte: string, unit: string, limits: Array<[string | null, string]>) =>
    rows(analyte, unit, NBT_C, limits.map(([low, high], i) => [bands[i], low, high] as Entry));
  return [
    ...by('PROTHROMBIN TIME', 's', [['9.5', '12.6'], ['9.7', '12.8'], ['9.8', '13.0'], ['9.9', '13.4'], ['10.0', '14.6'], ['10.0', '14.1'], ['9.5', '13.0']]),
    ...by('APTT', 's', [['28', '46'], ['25', '41'], ['25', '41'], ['24', '39'], ['27', '39'], ['25', '38'], ['25', '37']]),
    ...by('FIBRINOGEN', 'g/L', [['1.4', '3.0'], ['1.4', '4.4'], ['1.5', '3.7'], ['1.6', '5.0'], ['1.7', '5.4'], ['1.7', '5.3'], ['2.0', '4.0']]),
    ...by('D-DIMER', 'ug/L', [[null, '1200'], [null, '878'], [null, '844'], [null, '780'], [null, '567'], [null, '580']]),
    ...rows('D-DIMER', 'ug/L', NBT_C, [[years(18, 60), null, '500'],
      [years(60, 70), null, '600', undefined, 'Above 50 years the limit is ten times the age; this is the limit at the start of the decade.'],
      [years(70, 80), null, '700'], [years(80), null, '800']]),
    ...rows('INR', undefined, NBT_C, [[ANY, '0.8', '1.2', undefined, 'Not on anticoagulant treatment.']]),
    ...rows('THROMBIN TIME', 's', MFT_H, [[ANY, '15.5', '19.4']]),
    ...rows('BLEEDING TIME', 'min', TEXTBOOK, [[ANY, '2', '7']]),
    ...rows('CLOTTING TIME', 'min', TEXTBOOK, [[ANY, '5', '10']]),
  ];
})();

/* ============================================================================
   Endocrinology, markers and vitamins
   ----------------------------------------------------------------------------
   Immunoassays differ between manufacturers more than any chemistry does. Each
   needs checking against the kit insert in use. Those that change with the
   menstrual cycle are printed as a statement of each phase and are not judged,
   because the report does not know the day of the cycle.
   ========================================================================= */
const FROM12 = years(12);
const ENDOCRINE: IntervalSeed[] = [
  ...rows('TSH', 'mU/L', MFT_B, [[days(4, 30, '4 – 30 days'), '1.23', '9.70'], [days(31, 365, '1 – 12 months'), '1.02', '6.80'], [years(1, 7), '0.70', '5.97'],
    [years(7, 12), '0.60', '4.84'], [years(12), '0.27', '4.20']]),
  ...rows('FREE T4', 'pmol/L', MFT_B, [[days(4, 30, '4 – 30 days'), '18.0', '31.0'], [days(31, 365, '1 – 12 months'), '14.0', '22.0'], [years(1, 7), '12.3', '22.8'],
    [years(7, 12), '12.5', '21.5'], [years(12), '11.3', '21.6']]),
  ...rows('FREE T3', 'pmol/L', MFT_B, [[days(4, 91, '4 days – 3 months'), '3.0', '9.3'], [days(92, 365, '3 – 12 months'), '3.3', '9.0'], [years(1, 6), '3.7', '8.5'],
    [years(6, 11), '3.9', '8.0'], [years(11, 18), '3.9', '7.7'], [ADULT, '3.1', '6.8']]),
  ...rows('T4', 'nmol/L', TEXTBOOK, [[ADULT, '66', '181']]),
  ...rows('T3', 'nmol/L', TEXTBOOK, [[ADULT, '1.3', '3.1']]),
  ...rows('PROLACTIN', 'mU/L', MFT_B, [
    [years(1, 2), '93', '1063', 'male'], [years(2, 5), '82', '967', 'male'], [years(5, 9), '69', '593', 'male'], [years(9, 12), '60', '750', 'male'],
    [years(12, 18), '65', '648', 'male'], [ADULT, '86', '324', 'male'],
    [years(1, 2), '96', '1165', 'female'], [years(2, 5), '81', '864', 'female'], [years(5, 9), '66', '630', 'female'], [years(9, 12), '65', '740', 'female'],
    [years(12, 18), '84', '813', 'female'], [ADULT, '102', '496', 'female', 'Not pregnant or breast-feeding.']]),
  ...rows('FSH', 'IU/L', MFT_B, [[days(0, 365, 'Under 1 year'), null, '3.1', 'male'], [years(1, 9), null, '2.0', 'male'], [years(9, 12), '0.4', '4.2', 'male'],
    [FROM12, '1.5', '12.4', 'male'], [days(0, 365, 'Under 1 year'), '1.6', '19.0', 'female'], [years(1, 9), '0.7', '5.8', 'female'], [years(9, 12), '0.5', '7.6', 'female']]),
  says('FSH', 'IU/L', MFT_B, FROM12, 'female', 'Follicular 3.5 – 12.5; mid-cycle 4.7 – 21.5; luteal 1.7 – 7.7; post-menopausal ≥ 25.8'),
  ...rows('LH', 'IU/L', NBT_B, [[days(0, 365, 'Under 1 year'), null, '6.8', 'male'], [years(1, 9), null, '2.0', 'male'], [years(9, 14), null, '3.3', 'male'],
    [years(14), '1.2', '8.6', 'male'], [days(0, 365, 'Under 1 year'), null, '3.3', 'female'], [years(1, 9), null, '2.0', 'female'], [years(9, 12), null, '8.0', 'female']]),
  says('LH', 'IU/L', NBT_B, FROM12, 'female', 'Follicular 2.1 – 10.9; mid-cycle 19.2 – 103; luteal 1.2 – 12.9; post-menopausal ≥ 16'),
  ...rows('ESTRADIOL', 'pmol/L', NBT_B, [[days(0, 365, 'Under 1 year'), null, '200'], [years(1, 12), null, '80'], [FROM12, null, '120', 'male']]),
  says('ESTRADIOL', 'pmol/L', NBT_B, FROM12, 'female', 'Follicular 80 – 420; mid-cycle 120 – 1900; luteal 130 – 900; post-menopausal ≤ 110'),
  ...rows('PROGESTERONE', 'nmol/L', NBT_B, [[days(0, 365, 'Under 1 year'), null, '20', 'male'], [years(1), null, '5', 'male'],
    [days(0, 365, 'Under 1 year'), null, '30', 'female'], [years(1, 12), null, '5', 'female']]),
  says('PROGESTERONE', 'nmol/L', NBT_B, FROM12, 'female', 'Follicular ≤ 4; luteal ≥ 12; post-menopausal ≤ 2'),
  ...rows('TESTOSTERONE', 'nmol/L', NBT_B, [[days(0, 365, 'Under 1 year'), null, '10.0', 'male'], [days(0, 365, 'Under 1 year'), null, '2.2', 'female'], [years(1, 9), null, '0.7'],
    [years(9, 10), null, '1.7']]),
  ...rows('TESTOSTERONE', 'nmol/L', MFT_B, [[years(10, 12), '0.1', '5.7', 'male'], [years(12, 14), '0.1', '21.5', 'male'], [years(14, 16), '1.1', '25.4', 'male'],
    [years(16, 18), '5.5', '28.6', 'male'], [years(18, 50), '8.6', '29.0', 'male'], [years(50), '6.7', '25.7', 'male'],
    [years(10, 12), '0.1', '1.1', 'female'], [years(12, 14), '0.2', '1.7', 'female'], [years(14, 16), '0.2', '1.8', 'female'], [years(16, 18), '0.3', '2.0', 'female'],
    [years(18, 51), '0.3', '1.9', 'female'], [years(51), '0.2', '1.1', 'female']]),
  ...rows('BETA HCG', 'IU/L', MFT_B, [[{ fromDays: 92, ageLabel: 'From 3 months' }, null, '4', undefined, 'Not pregnant.']]),
  ...rows('CORTISOL', 'nmol/L', MFT_B, [[ADULT, '100', '500', undefined, 'Sample taken between 08:30 and 11:30.']]),
  ...rows('PSA', 'ug/L', MFT_B, [[years(18, 50), null, '2.5', 'male'], [years(50, 60), null, '3.5', 'male'], [years(60, 70), null, '4.5', 'male'],
    [years(70, 80), null, '6.5', 'male']]),
  says('FREE PSA', 'ug/L', TEXTBOOK, ADULT, 'male', 'Read as a percentage of total PSA'),
  ...rows('AFP', 'kIU/L', MFT_B, [[to(274, 18, '9 months – 17 years'), null, '5'], [ADULT, null, '6']]),
  ...rows('CEA', 'ug/L', MFT_B, [[ANY, null, '5']]),
  ...rows('CA 125', 'kU/L', MFT_B, [[ANY, null, '34']]),
  ...rows('CA 19-9', 'kU/L', MFT_B, [[ANY, null, '33']]),
  ...rows('CA 15-3', 'kU/L', TEXTBOOK, [[ADULT, null, '30']]),
  ...rows('VITAMIN B12', 'ng/L', MFT_B, [[ANY, '197', '771']]),
  ...rows('FOLATE', 'ug/L', MFT_B, [[ANY, '3.9', '20.0']]),
  ...rows('VITAMIN D', 'nmol/L', MFT_B, [[ANY, '50', null, undefined, 'Sufficiency threshold, not a population interval.']]),
];

/* ============================================================================
   By analyser
   ----------------------------------------------------------------------------
   Used only for results from the analysers named, and only in the adults they
   were established on. Every other patient is read against the rows above.

   The Mindray BC-5150 manual states no intervals and tells the laboratory to
   select its own; HUMAN's and Biotecnica's inserts could not be obtained.
   Those analysers are read against the general rows until the laboratory
   enters its own.
   ========================================================================= */
const SYSMEX = { analysers: ['sysmex_xn'] };
const A1 = years(18, 41); const A2 = years(41, 61); const A3 = years(61);
const three = (analyte: string, unit: string, limits: Array<[string, string]>) => rows(analyte, unit, XN,
  [[A1, ...limits[0]], [A2, ...limits[1]], [A3, ...limits[2]]], SYSMEX);
/** Men in three age bands, then women in the same three. */
const six = (analyte: string, unit: string, limits: Array<[string, string]>) => rows(analyte, unit, XN,
  limits.map((pair, i) => [[A1, A2, A3][i % 3], ...pair, i < 3 ? 'male' : 'female'] as Entry), SYSMEX);
const one = (analyte: string, unit: string, low: string, high: string) => rows(analyte, unit, XN, [[ADULT, low, high]], SYSMEX);
const two = (analyte: string, unit: string, man: [string, string], woman: [string, string]) => rows(analyte, unit, XN,
  [[ADULT, ...man, 'male'], [ADULT, ...woman, 'female']], SYSMEX);

const pair = (analysers: string[], source: string) => (analyte: string, unit: string, man: [string | null, string], woman: [string | null, string], note?: string) =>
  (man[0] === woman[0] && man[1] === woman[1]
    ? rows(analyte, unit, source, [[ADULT, ...man, undefined, note]], { analysers })
    : rows(analyte, unit, source, [[ADULT, ...man, 'male', note], [ADULT, ...woman, 'female', note]], { analysers }));
const elitech = pair(['selectra_pro', 'flexor'], ELITECH);
const abx = pair(['abx_pentra'], ABX);

const BY_ANALYSER: IntervalSeed[] = [
  ...one('WBC', X9, '3.89', '9.23'),
  ...six('RBC', '10^6/uL', [['4.30', '5.57'], ['4.24', '5.65'], ['3.74', '5.31'], ['3.83', '4.86'], ['3.66', '4.76'], ['3.61', '5.00']]),
  ...six('HGB', 'g/dL', [['13.9', '16.7'], ['13.2', '16.9'], ['11.8', '16.6'], ['12.1', '14.9'], ['11.9', '14.2'], ['11.5', '14.1']]),
  ...six('HCT', '%', [['39.2', '51.7'], ['39.1', '51.3'], ['35.9', '50.6'], ['34.8', '44.3'], ['34.3', '43.5'], ['34.0', '42.5']]),
  ...three('MCV', 'fL', [['81.3', '100.1'], ['86.5', '101.8'], ['88.1', '104.1']]),
  ...three('MCH', 'pg', [['26.0', '33.6'], ['27.2', '33.6'], ['27.8', '34.5']]),
  ...two('MCHC', 'g/dL', ['31.5', '34.7'], ['30.6', '33.8']),
  ...six('PLT', X9, [['157', '403'], ['147', '421'], ['141', '390'], ['168', '389'], ['158', '389'], ['144', '354']]),
  ...three('RDW-SD', 'fL', [['35.3', '48.7'], ['38.3', '51.6'], ['38.6', '50.3']]),
  ...three('RDW-CV', '%', [['11.2', '15.6'], ['11.4', '15.3'], ['11.4', '13.9']]),
  ...one('PDW', 'fL', '9.3', '16.7'),
  ...one('MPV', 'fL', '9.1', '12.6'),
  ...one('P-LCR', '%', '17.2', '46.3'),
  ...six('PCT', '%', [['0.12', '0.35'], ['0.16', '0.39'], ['0.14', '0.34'], ['0.19', '0.38'], ['0.21', '0.39'], ['0.16', '0.33']]),
  ...one('NEUT#', X9, '1.78', '6.04'),
  ...one('NEUT%', '%', '40.8', '70.4'),
  ...three('LYMPH#', X9, [['1.39', '3.15'], ['1.24', '3.05'], ['1.01', '2.75']]),
  ...one('LYMPH%', '%', '20.1', '46.8'),
  ...two('MONO#', X9, ['0.29', '0.72'], ['0.24', '0.72']),
  ...six('MONO%', '%', [['4.2', '11.4'], ['4.9', '10.4'], ['4.3', '11.1'], ['4.0', '10.6'], ['4.8', '11.2'], ['4.4', '10.6']]),
  ...two('EO#', X9, ['0.04', '0.58'], ['0.01', '0.59']),
  ...two('EO%', '%', ['0.7', '8.9'], ['0.2', '10.2']),
  ...one('BASO#', X9, '0.01', '0.09'),
  ...one('BASO%', '%', '0.2', '1.5'),
  // The publication prints the reticulocyte count and percentage in each other's rows.
  ...three('RET%', '%', [['0.86', '2.55'], ['0.99', '2.11'], ['0.97', '2.72']]),
  ...two('RET#', '10^9/L', ['40', '120'], ['40', '110']),

  ...abx('HGB', 'g/dL', ['13.5', '16.5'], ['12.0', '15.0']),
  ...abx('HCT', '%', ['41', '50'], ['37', '45']),
  ...abx('RBC', '10^6/uL', ['4.37', '5.63'], ['3.90', '5.10']),
  ...abx('MCV', 'fL', ['83', '101'], ['84', '94']),
  ...abx('MCH', 'pg', ['26', '34'], ['27', '34']),
  ...abx('MCHC', 'g/dL', ['32', '35'], ['32', '35']),
  ...abx('RDW-CV', '%', ['12', '16'], ['12', '14']),
  ...abx('PLT', X9, ['145', '355'], ['150', '330']),
  ...abx('WBC', X9, ['4.7', '9.6'], ['4.9', '12.3']),
  ...abx('LYMPH%', '%', ['23', '47'], ['19', '41']),
  ...abx('MONO%', '%', ['3', '6'], ['2', '6']),
  ...abx('GRAN%', '%', ['49', '74'], ['53', '79']),

  /*
   * The enzymes whose limits depend on the formulation of the kit (alkaline
   * phosphatase, amylase, CK and LDH) are left out: the published figures are
   * for reagents that have since been replaced by IFCC ones, and read against
   * a current kit they would call an abnormal result normal.
   */
  ...elitech('ALT', 'U/L', [null, '40'], [null, '40']),
  ...elitech('AST', 'U/L', [null, '46'], [null, '46']),
  ...elitech('GGT', 'U/L', [null, '55'], [null, '38']),
  ...elitech('TOTAL PROTEIN', 'g/L', ['60', '78'], ['60', '78']),
  ...elitech('ALBUMIN', 'g/L', ['35', '52'], ['35', '52']),
  ...elitech('TOTAL BILIRUBIN', 'umol/L', ['5', '21'], ['5', '21']),
  ...elitech('DIRECT BILIRUBIN', 'umol/L', [null, '4'], [null, '4']),
  ...elitech('TOTAL CHOLESTEROL', 'mmol/L', [null, '5.0'], [null, '5.0']),
  ...elitech('GLUCOSE', 'mmol/L', ['4.0', '6.0'], ['4.0', '6.0'], 'Fasting.'),
  ...elitech('IRON', 'umol/L', ['9.0', '30.0'], ['9.0', '30.0']),
  ...elitech('TRIGLYCERIDES', 'mmol/L', [null, '1.7'], [null, '1.7']),
  ...elitech('UREA', 'mmol/L', ['2.0', '7.0'], ['2.0', '7.0']),
  ...elitech('CREATININE', 'umol/L', ['71', '115'], ['53', '106']),
  ...elitech('URIC ACID', 'umol/L', ['208', '428'], ['155', '357']),
  ...elitech('PHOSPHATE', 'mmol/L', ['0.9', '1.5'], ['0.9', '1.5']),
];

/** Every interval this system ships with. */
export const REFERENCE_INTERVALS: IntervalSeed[] = [
  ...FBC, ...CHEMISTRY, ...COAGULATION, ...ENDOCRINE, ...BY_ANALYSER,
];

/** Raised whenever the shipped intervals change, so registers written before take the new ones. */
export const INTERVAL_SET = 2;

/** The parameters the first set covered. A register that held it and has none of one has had it removed. */
export const FIRST_SET_PARAMETERS = [
  'WBC', 'RBC', 'HGB', 'HCT', 'MCV', 'MCH', 'MCHC', 'RDW-CV', 'RDW-SD', 'PLT', 'MPV', 'PDW', 'P-LCR', 'PCT',
  'NEUT#', 'LYMPH#', 'MONO#', 'EO#', 'BASO#', 'NEUT%', 'LYMPH%', 'MONO%', 'EO%', 'BASO%', 'IG#', 'IG%', 'RET%', 'RET#',
  'NRBC#', 'NRBC%', 'UREA', 'CREATININE', 'SODIUM', 'POTASSIUM', 'CHLORIDE', 'BICARBONATE', 'CALCIUM', 'PHOSPHATE',
  'MAGNESIUM', 'URIC ACID', 'TOTAL PROTEIN', 'ALBUMIN', 'GLOBULIN', 'TOTAL BILIRUBIN', 'DIRECT BILIRUBIN',
  'INDIRECT BILIRUBIN', 'ALT', 'AST', 'ALP', 'GAMMA GT', 'LDH', 'GLUCOSE', 'HBA1C', 'TOTAL CHOLESTEROL', 'TRIGLYCERIDES',
  'HDL CHOLESTEROL', 'LDL CHOLESTEROL', 'VLDL CHOLESTEROL', 'CK', 'CK-MB', 'TROPONIN I', 'AMYLASE', 'LIPASE',
  'C-REACTIVE PROTEIN', 'IRON', 'TIBC', 'UIBC', 'FERRITIN', 'TRANSFERRIN', 'PROTHROMBIN TIME', 'INR', 'APTT',
  'THROMBIN TIME', 'FIBRINOGEN', 'D-DIMER', 'BLEEDING TIME', 'CLOTTING TIME', 'TSH', 'FREE T4', 'FREE T3', 'T4', 'T3',
  'PROLACTIN', 'TESTOSTERONE', 'CORTISOL', 'LH', 'FSH', 'PROGESTERONE', 'ESTRADIOL', 'BETA HCG', 'PSA', 'VITAMIN B12',
  'FOLATE', 'VITAMIN D',
] as const;
