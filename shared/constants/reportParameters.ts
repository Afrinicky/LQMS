/**
 * Parameters a report knows by name beyond the analyte dictionary.
 *
 * The dictionary in formIntelligence.ts is what the Result Filler reads a form
 * by, and widening it would change which boxes it fills. These are only for
 * the report: so that a thyroid or a clotting result finds its examination
 * and its reference range whichever of its usual names the analyser sent.
 */
import { analyteKey, canonicalAnalyte, DISCIPLINE_OF } from './formIntelligence.js';

export interface ReportParameterEntry {
  name: string;
  discipline: 'haematology' | 'chemistry' | 'coagulation' | 'immunoassay';
  aliases: string[];
}

export const REPORT_PARAMETERS: ReportParameterEntry[] = [
  { name: 'MICROR', discipline: 'haematology', aliases: ['MICRO-R', 'MICRO R', 'MICROCYTIC RBC'] },
  { name: 'MACROR', discipline: 'haematology', aliases: ['MACRO-R', 'MACRO R', 'MACROCYTIC RBC'] },
  { name: 'HYPO-HE', discipline: 'haematology', aliases: ['HYPO HE', '%HYPO-HE'] },
  { name: 'HYPER-HE', discipline: 'haematology', aliases: ['HYPER HE', '%HYPER-HE'] },
  { name: 'RBC-HE', discipline: 'haematology', aliases: ['RBC HE'] },
  { name: 'DELTA-HE', discipline: 'haematology', aliases: ['DELTA HE'] },
  { name: 'IPF', discipline: 'haematology', aliases: ['IPF%', 'IMMATURE PLATELET FRACTION'] },
  { name: 'FRC%', discipline: 'haematology', aliases: [] },
  { name: 'FRC#', discipline: 'haematology', aliases: [] },
  { name: 'P-LCC', discipline: 'haematology', aliases: ['PLCC'] },

  { name: 'HBA1C', discipline: 'chemistry', aliases: ['A1C', 'HB A1C', 'GLYCATED HAEMOGLOBIN', 'GLYCATED HEMOGLOBIN', 'GLYCOSYLATED HAEMOGLOBIN'] },
  { name: 'C-REACTIVE PROTEIN', discipline: 'chemistry', aliases: ['CRP', 'C REACTIVE PROTEIN'] },
  { name: 'HS-CRP', discipline: 'chemistry', aliases: ['HSCRP', 'HIGH SENSITIVITY CRP'] },
  { name: 'PROCALCITONIN', discipline: 'chemistry', aliases: ['PCT PROCALCITONIN'] },
  { name: 'IRON', discipline: 'chemistry', aliases: ['FE', 'SERUM IRON'] },
  { name: 'TIBC', discipline: 'chemistry', aliases: ['TOTAL IRON BINDING CAPACITY'] },
  { name: 'UIBC', discipline: 'chemistry', aliases: ['UNSATURATED IRON BINDING CAPACITY'] },
  { name: 'FERRITIN', discipline: 'chemistry', aliases: ['FER', 'FERR'] },
  { name: 'TRANSFERRIN', discipline: 'chemistry', aliases: ['TRF', 'TRSF'] },
  { name: 'TROPONIN I', discipline: 'chemistry', aliases: ['CTNI', 'TNI', 'TROP I', 'CARDIAC TROPONIN I'] },
  { name: 'TROPONIN T', discipline: 'chemistry', aliases: ['CTNT', 'TNT', 'TROP T', 'CARDIAC TROPONIN T'] },
  { name: 'MYOGLOBIN', discipline: 'chemistry', aliases: ['MYO'] },
  { name: 'NT-PROBNP', discipline: 'chemistry', aliases: ['NT PROBNP', 'PROBNP'] },
  { name: 'LACTATE', discipline: 'chemistry', aliases: ['LAC', 'LACTIC ACID'] },
  { name: 'PCO2', discipline: 'chemistry', aliases: ['P CO2'] },
  { name: 'PO2', discipline: 'chemistry', aliases: ['P O2'] },
  { name: 'BASE EXCESS', discipline: 'chemistry', aliases: ['BE', 'BEB'] },
  { name: 'URINE MICROALBUMIN', discipline: 'chemistry', aliases: ['MICROALBUMIN', 'MALB'] },
  { name: 'RHEUMATOID FACTOR', discipline: 'chemistry', aliases: ['RF'] },
  { name: 'ASO', discipline: 'chemistry', aliases: ['ASLO', 'ANTISTREPTOLYSIN O'] },

  { name: 'PROTHROMBIN TIME', discipline: 'coagulation', aliases: ['PT', 'PT SEC', 'PT-S'] },
  { name: 'INR', discipline: 'coagulation', aliases: ['PT-INR', 'PT INR'] },
  { name: 'APTT', discipline: 'coagulation', aliases: ['PTT', 'APTT SEC', 'ACTIVATED PARTIAL THROMBOPLASTIN TIME'] },
  { name: 'THROMBIN TIME', discipline: 'coagulation', aliases: ['TT'] },
  { name: 'FIBRINOGEN', discipline: 'coagulation', aliases: ['FIB', 'FBG', 'FIBC'] },
  { name: 'D-DIMER', discipline: 'coagulation', aliases: ['D DIMER', 'DDIMER', 'DD'] },
  { name: 'BLEEDING TIME', discipline: 'coagulation', aliases: [] },
  { name: 'CLOTTING TIME', discipline: 'coagulation', aliases: [] },

  { name: 'TSH', discipline: 'immunoassay', aliases: ['THYROID STIMULATING HORMONE', 'THYROTROPIN'] },
  { name: 'FREE T4', discipline: 'immunoassay', aliases: ['FT4', 'FREE THYROXINE'] },
  { name: 'FREE T3', discipline: 'immunoassay', aliases: ['FT3', 'FREE TRIIODOTHYRONINE'] },
  { name: 'T4', discipline: 'immunoassay', aliases: ['TT4', 'TOTAL T4', 'THYROXINE'] },
  { name: 'T3', discipline: 'immunoassay', aliases: ['TT3', 'TOTAL T3', 'TRIIODOTHYRONINE'] },
  { name: 'LH', discipline: 'immunoassay', aliases: ['LUTEINISING HORMONE', 'LUTEINIZING HORMONE'] },
  { name: 'FSH', discipline: 'immunoassay', aliases: ['FOLLICLE STIMULATING HORMONE'] },
  { name: 'PROLACTIN', discipline: 'immunoassay', aliases: ['PRL', 'PROL'] },
  { name: 'PROGESTERONE', discipline: 'immunoassay', aliases: ['PROG', 'PRG'] },
  { name: 'ESTRADIOL', discipline: 'immunoassay', aliases: ['E2', 'OESTRADIOL'] },
  { name: 'TESTOSTERONE', discipline: 'immunoassay', aliases: ['TESTO', 'TES'] },
  { name: 'BETA HCG', discipline: 'immunoassay', aliases: ['BHCG', 'B-HCG', 'HCG', 'HCG+B', 'TOTAL BETA HCG'] },
  { name: 'CORTISOL', discipline: 'immunoassay', aliases: ['CORT'] },
  { name: 'PSA', discipline: 'immunoassay', aliases: ['TPSA', 'TOTAL PSA', 'PROSTATE SPECIFIC ANTIGEN'] },
  { name: 'FREE PSA', discipline: 'immunoassay', aliases: ['FPSA'] },
  { name: 'AFP', discipline: 'immunoassay', aliases: ['ALPHA FETOPROTEIN'] },
  { name: 'CEA', discipline: 'immunoassay', aliases: ['CARCINOEMBRYONIC ANTIGEN'] },
  { name: 'CA 125', discipline: 'immunoassay', aliases: ['CA125', 'CA-125'] },
  { name: 'CA 15-3', discipline: 'immunoassay', aliases: ['CA153', 'CA15-3', 'CA 153'] },
  { name: 'CA 19-9', discipline: 'immunoassay', aliases: ['CA199', 'CA19-9', 'CA 199'] },
  { name: 'VITAMIN B12', discipline: 'immunoassay', aliases: ['B12', 'VIT B12', 'COBALAMIN'] },
  { name: 'FOLATE', discipline: 'immunoassay', aliases: ['FOL', 'FOLIC ACID'] },
  { name: 'VITAMIN D', discipline: 'immunoassay', aliases: ['25-OH VITAMIN D', 'VIT D', '25OHD', 'VITD'] },
];

const flat = (value: unknown): string => String(value ?? '').toUpperCase().replace(/[^A-Z0-9%#+]/g, '');
const BY_NAME = new Map<string, ReportParameterEntry>();
for (const entry of REPORT_PARAMETERS) {
  for (const name of [entry.name, ...entry.aliases]) if (!BY_NAME.has(flat(name))) BY_NAME.set(flat(name), entry);
}

/** This system's name for a parameter: the dictionary's, or the report's own. Null where neither knows it. */
export function reportParameterName(name: unknown): string | null {
  const known = canonicalAnalyte(name);
  if (known) return known;
  return BY_NAME.get(flat(name))?.name ?? null;
}

/** The comparable form of a parameter name, whatever an analyser called it. */
export function reportParameterKey(...names: unknown[]): string {
  for (const name of names) {
    if (!String(name ?? '').trim()) continue;
    const known = reportParameterName(name);
    if (known) return analyteKey(known);
  }
  for (const name of names) {
    const text = String(name ?? '').trim();
    if (text) return analyteKey(text);
  }
  return '';
}

/** Which bench a parameter belongs to, or null where nothing here knows it. */
export function reportDiscipline(...names: unknown[]): string | null {
  for (const name of names) {
    const known = canonicalAnalyte(name);
    if (known) return DISCIPLINE_OF.get(known) ?? null;
    const own = BY_NAME.get(flat(name));
    if (own) return own.discipline;
  }
  return null;
}
