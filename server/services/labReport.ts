/**
 * A transmitted result, as the document a laboratory hands over.
 *
 * The register already shows that a message arrived and where it went. This
 * answers the other question people actually ask of it — "what did the report
 * say?" — by laying one transmission out the way the laboratory issues it: the
 * letterhead, the patient and specimen, every parameter with its unit, the
 * flag, the reference range it was read against, and whatever the instrument
 * said about the sample in its own words.
 *
 * One examination to a page. A transmission is sorted into the examinations
 * the laboratory defined under Result Reports, Tests — a full blood count, a
 * renal panel, a lipid profile — and each prints on a page of its own, sized to
 * fit that one page. Every page carries the patient, the specimen dates, the
 * report number and its page number, as ISO 15189 asks of a report.
 *
 * Four rules hold the document honest.
 *
 *   A MEASURED VALUE IS PRINTED AS RECEIVED. Nothing the analyser sent is
 *   recalculated, rounded again or replaced.
 *
 *   A CALCULATED VALUE SAYS SO. Where the laboratory chose to report a
 *   calculated parameter with an examination, it is worked out by the same
 *   engine the Result Filler uses and marked as calculated beneath its name.
 *   A calculation that could not be made is listed with the reason rather
 *   than left out.
 *
 *   NOTHING IS INVENTED. A detail no source supplied prints as a dash, and a
 *   detail a person entered by hand is marked as entered by hand.
 *
 *   THE APPEARANCE IS CONFIGURATION. Letterhead, crest, colours, columns and
 *   paper are a template row, so a laboratory changes its report without
 *   changing this system, and a second site keeps its own.
 *
 * PDF is the browser's own print-to-PDF, as everywhere else in SECHLIMS: a
 * laboratory host that never sees the internet must still be able to produce
 * one, and every machine already has a PDF printer.
 */
import {
  DEFAULT_COLUMN_ALIGNMENT, DEFAULT_TEMPLATE, REPORT_COLUMNS, REPORT_COLUMN_LABELS, TEXT_FONTS, ageInDays, ageToDays, flagMeaning,
  fontStack, normaliseLayout, normaliseTextStyles, outsideRange, pageMargins, pickRange, spacingDefault, textDefaults,
  type LayoutPart, type ReferenceRange, type ReportColumn, type ReportTemplate, type TextPart,
} from '../../shared/constants/labReport.js';
import {
  FORMER_OTHER_CODE, PATIENT_DETAIL_LABELS, groupByTest, parameterKey,
  type PatientDetail, type ReportTest,
} from '../../shared/constants/reportTests.js';
import type { DemographicInput, PatientContext, SpecimenDetails } from '../../shared/constants/patientContext.js';
import { calculate, type CalculationOutcome } from '../../shared/constants/calculationEngine.js';
import { analyteKey } from '../../shared/constants/formIntelligence.js';
import { SHIPPED_MARK, rangeFactor, rangeKey, scaledLimit } from './resultFiller/referenceRanges.js';
import { demographicsOf, type Demographics } from './resultFiller/demographics.js';
import { readingsOf } from './resultFiller/pending.js';
import { splitReferenceRange } from './instrumentBridge/protocols.js';
import { allFormulas } from './clinicalFormulaStore.js';
import { loadTests } from './reportTests.js';
import { keptDetails, manualFrom, missingDetails, patientFrom, type KeptDetails } from './reportPatients.js';
import {
  KNOWN_GRAPHICS, MESSAGE_GROUP_LABELS, messageGroup, messageText, messageWasRaised, namesPicture,
  readingKind, readingKindOverrides, readingKindSet, type MessageGroup,
} from '../../shared/constants/analyserFlags.js';
import { graphPictures, graphsFor } from './instrumentBridge/graphics.js';
import { currentRelease, reportComments, signedPage, type ReportComment, type ReportRelease } from './reportRelease.js';
import { toSVG } from 'bwip-js/node';

type DB = any;

/* ============================================================================
   Reading the record
   ========================================================================= */
export interface ReportParameter {
  code: string;
  analyte: string;
  value: string;
  unit: string | null;
  /**
   * The flag this report prints, derived from the range printed beside it.
   *
   * It used to be the analyser's own mark, which produced a report that
   * contradicted itself: a haematocrit of 40.4 arrived flagged N, because the
   * instrument holds 37-47, and was printed beside this laboratory's 42-52,
   * where it is plainly low. Two honest numbers, one impossible document. The
   * flag now follows the range on the page, so the two can never disagree.
   */
  flag: string | null;
  /** What the instrument itself marked it, kept on the record, not printed. */
  analyserFlag: string | null;
  referenceLow: string | null;
  referenceHigh: string | null;
  referenceText: string | null;
  /** The sex or age band the range was set for, where it was set for one. */
  referencePopulation: string | null;
  /** Set only where the laboratory holds a range and the value falls outside it. */
  outside: 'high' | 'low' | null;
}

/** One line of a printed table: a measured parameter, or a calculated one. */
export interface ReportRow extends ReportParameter {
  calculated: boolean;
  /** The method the laboratory set for this parameter under Tests. */
  method: string | null;
}

/** One of the analyser's graphs: a scattergram or a distribution curve. */
export interface ReportGraph {
  /** The channel as the analyser names it: SCAT_WDF, DIST_RBC. */
  code: string;
  /** As printed above the frame: WDF, RBC. */
  label: string;
  /** The picture, as a data URI; null where none has arrived, and the frame is printed empty. */
  image: string | null;
}

/** Where a detail of the request came from. */
export type DetailSource = 'manual' | 'page' | 'analyser' | null;

/** Where a detail of the patient came from: as for the request, or worked out from another. */
export type PatientSource = 'manual' | 'page' | 'analyser' | 'derived';

function statedRange(range: ReferenceRange): string {
  if (range.low != null && range.high != null) return `${range.low} – ${range.high}`;
  return range.low != null ? `≥ ${range.low}` : range.high != null ? `≤ ${range.high}` : '';
}

/** What a value is read against: the range that fits the patient, and which side of it the value falls. */
type Judge = (names: string[], value: string, unit: string | null, sent: string | null) =>
  Omit<ReportParameter, 'code' | 'analyte' | 'value' | 'unit' | 'analyserFlag'>;

/** One examination, as one page. */
export interface ReportSection {
  testCode: string;
  name: string;
  specimen: string | null;
  method: string | null;
  rows: ReportRow[];
  /** The equations behind the calculated rows. Kept with the data; the page marks the row Calculated. */
  equations: Array<{ name: string; source: string }>;
  /** Calculated parameters chosen for this examination that could not be worked out, and why. */
  withheld: Array<{ name: string; reason: string }>;
  /** Whether the heading comes from the Tests register. Where it does not, it was worked out from the parameters. */
  registered: boolean;
  /** Whether this examination prints the analyser's graphs, as set under Tests. */
  graphs: boolean;
  /** The examination's interpretation, as set under Tests. */
  interpretation: string | null;
  /** The graph frames printed beside the results on this page. */
  frames: ReportGraph[];
  /** The analyser's interpretive messages that belong on this page. */
  findings: Array<{ group: MessageGroup; label: string; text: string }>;
  /** What the analyser said about the sample in its own words, where it belongs on this page. */
  spoken: string[];
}

/** The patient as the report prints them, with where each detail came from. */
export interface ReportPatient {
  patientId: string | null;
  patientName: string | null;
  /** 'Male' or 'Female'. */
  sex: string | null;
  /** As stated: '45 years', '11 months'. */
  age: string | null;
  birthDate: string | null;
  /** Details a person entered by hand. */
  byHand: PatientDetail[];
  /** Where each detail printed came from. An age worked out from the date of birth is 'derived'. */
  sources: Partial<Record<PatientDetail, PatientSource>>;
  enteredBy: string | null;
  enteredAt: string | null;
  /** Details the report is not printed without, that nobody has supplied. */
  missing: PatientDetail[];
  notes: string[];
}

export interface ReportData {
  id: number;
  sampleId: string | null;
  lotNumber: string | null;
  kind: string;
  receivedAt: string;
  runAt: string | null;
  instrumentName: string | null;
  linkName: string | null;
  equipmentName: string | null;
  sectionName: string | null;
  peer: string | null;
  deliveries: Array<{ destination: string; state: string; at: string | null }>;
  mwStatus: string | null;
  /** What the analyser itself was told about the patient. */
  demographics: Demographics;
  /** The patient as printed: the analyser, the result page and anything entered by hand, merged. */
  patient: ReportPatient;
  /** Hand-entered details kept with this transmission, where there are any. */
  kept: KeptDetails | null;
  /**
   * The specimen and the request, as far as they are known, and where each
   * detail came from: entered by hand, read off the result page, or sent by
   * the analyser.
   */
  specimen: {
    collectedAt: string | null;
    sampleName: string | null;
    ward: string | null;
    doctor: string | null;
    sources: { collectedAt: DetailSource; ward: DetailSource; doctor: DetailSource };
  };
  /** The measured parameters, as transmitted. */
  parameters: ReportParameter[];
  /** What was worked out from them, whether or not an examination reports it. */
  calculated: Array<{ analyte: string; value: string; unit: string | null; formulaKey: string }>;
  /** The pages: one per examination. */
  sections: ReportSection[];
  /** The analyser's interpretive messages, as transmitted. */
  instrumentMessages: string[];
  /**
   * The interpretive messages the analyser actually raised, grouped as its own
   * printout groups them. These are not measurements and are never printed as
   * though they were: see shared/constants/analyserFlags.ts.
   */
  findings: Array<{ group: MessageGroup; label: string; text: string }>;
  /** Every graph this transmission named, with its picture where one has arrived. */
  graphics: ReportGraph[];
  /** Whether this transmission's graphs are kept: its analyser's link keeps them. */
  graphsKept: boolean;
  /** The comment written on each examination, by test code. */
  comments: Record<string, ReportComment>;
  /** The authorisation the report carries, where somebody has authorised it. */
  release: ReportRelease | null;
  /** The address the QR code opens. Set by whoever prints the report. */
  link: string | null;
}

const ROW_SQL = `SELECT m.id, m.sample_id, m.lot_number, m.kind, m.received_at, m.instrument_run_at,
      m.instrument_name, m.parsed_values, m.raw_message, m.peer, m.link_id,
      l.name AS link_name, l.profile_key, l.analyte_map, l.graphs_enabled, l.reading_kinds,
      e.name AS equipment_name, s.name AS section_name,
      x.id AS mw_id, x.status AS mw_status
    FROM instrument_messages m
    LEFT JOIN instrument_links l ON l.id = m.link_id
    LEFT JOIN equipment_items e ON e.id = l.equipment_id
    LEFT JOIN sections s ON s.id = l.section_id
    LEFT JOIN mw_messages x ON x.instrument_message_id = m.id`;

/**
 * The ranges a result is read against, keyed by parameter.
 *
 * Two registers, in order of authority. The ranges the laboratory set FOR THE
 * REPORT come first; where it has set none for a parameter, the verification
 * module's own reference intervals are used, so a laboratory that recorded them
 * there years ago does not type them twice.
 *
 * For a report authorised before its ranges were kept with the authorisation,
 * the ranges as they stood on that day: none added since, and those a later set
 * of shipped intervals has replaced.
 *
 * Loaded once per report rather than per parameter, and narrowed to this
 * patient afterwards — an adult male haemoglobin range read against a newborn
 * is a wrong range printed with authority.
 */
function rangeIndex(db: DB, signedAt: string | null = null): Map<string, ReferenceRange[]> {
  const index = new Map<string, ReferenceRange[]>();
  const add = (key: string, range: ReferenceRange) => {
    if (!key) return;
    const held = index.get(key);
    if (held) held.push(range);
    else index.set(key, [range]);
  };

  try {
    const rows = (signedAt
      ? db.prepare(`SELECT * FROM rf_reference_ranges WHERE is_active = 1 AND datetime(created_at) <= datetime(?)
          AND (superseded_at IS NULL OR datetime(superseded_at) > datetime(?)) ORDER BY id`).all(signedAt, signedAt)
      : db.prepare('SELECT * FROM rf_reference_ranges WHERE is_active = 1 AND superseded_at IS NULL ORDER BY id').all()) as any[];
    for (const row of rows) {
      // Keyed from the name at read time rather than from the stored column,
      // so a register written before the key was corrected still answers.
      add(rangeKey(row.analyte), {
        id: Number(row.id),
        analyte: String(row.analyte),
        sex: (row.sex || 'any') as ReferenceRange['sex'],
        ageMinDays: row.age_min_days == null ? null : Number(row.age_min_days),
        ageMaxDays: row.age_max_days == null ? null : Number(row.age_max_days),
        ageLabel: row.age_label ?? null,
        low: row.low ?? null,
        high: row.high ?? null,
        textValue: row.text_value ?? null,
        unit: row.unit ?? null,
        source: row.source ?? null,
        note: row.note ?? null,
        analyser: row.profile_key || null,
        shipped: row.source === SHIPPED_MARK && !row.updated_at,
      });
    }
  } catch { /* a database without the table falls through to the register below */ }

  try {
    const rows = db.prepare(`SELECT analyte, population, lower_limit, upper_limit, unit, clinical_decision_limit
        FROM reference_interval_records WHERE status = 'active' ORDER BY id`).all() as any[];
    for (const row of rows) {
      const key = rangeKey(row.analyte);
      /*
       * Only where the report's own register says nothing the laboratory set
       * for this parameter: an interval it recorded under Verification &
       * Validation stands before one that came with the system.
       */
      if (!key || index.get(key)?.some(range => !range.shipped && range.id !== undefined)) continue;
      const population = String(row.population ?? '').trim().toLowerCase();
      // An interval recorded for adults is not read against a child.
      const adults = /\badults?\b/.test(population) && !/child|paediatric|pediatric|infant|neonat/.test(population);
      add(key, {
        analyte: String(row.analyte),
        sex: population.includes('male') && !population.includes('female') ? 'male'
          : population.includes('female') ? 'female' : 'any',
        ageMinDays: adults ? ageToDays(18, 'years') : null,
        ageMaxDays: null,
        ageLabel: row.population ?? null,
        low: row.lower_limit == null ? null : String(row.lower_limit),
        high: row.upper_limit == null ? null : String(row.upper_limit),
        textValue: row.clinical_decision_limit ? String(row.clinical_decision_limit) : null,
        unit: row.unit ?? null,
        source: 'Verification & Validation',
        note: null,
      });
    }
  } catch { /* the report prints dashes rather than failing */ }

  return index;
}

/** The analyser's own interpretive text — "Lymphocytosis", "Blasts?" and so on. */
function interpretiveMessages(demographics: Demographics, raw: string | null): string[] {
  const found = [...demographics.comments];
  const text = String(raw ?? '');
  // Sysmex and several others carry IP messages as comment records; some write
  // them as a flagging segment instead. Both are text about this sample.
  for (const line of text.split(/[\r\n\x02\x03]+/)) {
    const match = line.match(/^\d?C\|\d+\|[^|]*\|([^|]+)\|/);
    if (match) {
      const value = match[1].replace(/\^/g, ' ').trim();
      if (value && !found.includes(value)) found.push(value);
    }
  }
  return found.filter(line => line.length > 1).slice(0, 16);
}

/**
 * A picture, if the analyser sent one with the channel name.
 *
 * Sysmex transmits a scattergram as image data where it is configured to
 * transmit one at all, and sends only the channel name where it is not. Both
 * are normal, so this returns null rather than treating an absent picture as a
 * fault — and accepts only what is already an image, because a report that
 * renders arbitrary transmitted text as a source URL is a report that can be
 * made to fetch whatever a sender likes.
 */
function imageFrom(value: unknown): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^data:image\/(png|jpeg|jpg|gif|bmp|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(text)) {
    return text.replace(/\s+/g, '');
  }
  // Bare base64, which is how some analysers send it. PNG, JPEG and GIF are
  // recognised by the bytes their encodings always begin with.
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(text)) {
    const flat = text.replace(/\s+/g, '');
    if (flat.startsWith('iVBORw0KGgo')) return `data:image/png;base64,${flat}`;
    if (flat.startsWith('/9j/')) return `data:image/jpeg;base64,${flat}`;
    if (flat.startsWith('R0lGOD')) return `data:image/gif;base64,${flat}`;
  }
  return null;
}

/**
 * A graph's name as it is printed above its frame: the channel without the
 * kind of graph it is, which the frame itself shows. SCAT_WDF prints as WDF,
 * DIST_RBC as RBC — as the analyser's own printout labels them.
 */
function graphLabel(code: unknown, analyte?: unknown): string {
  const raw = String(code ?? '').trim() || String(analyte ?? '').trim();
  const short = raw.replace(/^(scattergram|histogram|scat|dist)[\s_-]*/i, '').replace(/_/g, ' ').trim();
  return short || messageText(code, analyte);
}

/** The channel a graph is filed under, whatever the spacing or case it arrived in. */
const channelKey = (code: unknown): string => String(code ?? '').trim().toUpperCase().replace(/\s+/g, '');

/**
 * When the sample was drawn, as the result page states it.
 *
 * Pages write dd-mm-yyyy, and a bare 27-11-2026 parses as nothing at all.
 * Where the order cannot be told apart, day first is taken, as everywhere else
 * in this system.
 */
function collectedAt(date: string | null | undefined, time: string | null | undefined): string | null {
  const raw = String(date ?? '').trim();
  if (!raw) return null;
  const parts = raw.split(/[-/.]/).map(part => part.trim());
  if (parts.length !== 3) return null;
  const pad = (value: string) => value.padStart(2, '0');
  const iso = parts[0].length === 4
    ? `${parts[0]}-${pad(parts[1])}-${pad(parts[2])}`
    : Number(parts[1]) > 12
      ? `${parts[2]}-${pad(parts[0])}-${pad(parts[1])}`
      : `${parts[2]}-${pad(parts[1])}-${pad(parts[0])}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) return null;
  const clock = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(String(time ?? ''));
  if (!clock) return iso;
  let hour = Number(clock[1]) % 12;
  if (/pm/i.test(clock[3] ?? '') || (!clock[3] && Number(clock[1]) >= 12)) hour += 12;
  return `${iso} ${String(hour % 24).padStart(2, '0')}:${clock[2]}`;
}

/** How old the patient was at the specimen, in days, for choosing a range. */
function ageDaysOf(patient: PatientContext, specimenDate: string | null): number | null {
  if (patient.birthDate) {
    const days = ageInDays(patient.birthDate, specimenDate);
    if (days !== null) return days;
  }
  const detail = patient.ageDetail;
  if (detail) {
    if (detail.days !== null && detail.days !== undefined) return detail.days;
    if (detail.unit === 'month') return Math.floor(detail.months * 30.436875);
    return Math.floor(detail.years * 365.2425);
  }
  return patient.age === null ? null : Math.floor(patient.age * 365.2425);
}

export interface CollectOptions {
  /** What the result page said about the patient, when the report is printed from the filler. */
  lis?: DemographicInput | null;
  /** The specimen, as the result page records it. */
  specimen?: Partial<SpecimenDetails> | null;
  /** The requesting clinician, as the result page names them. */
  requestedBy?: string | null;
  /** Patient details typed for this print and not yet kept. */
  manual?: DemographicInput | null;
  /** Extreme readings a person has looked at and agreed to calculate from. */
  confirmedExtremes?: string[];
  /** The examinations to lay the report out by. Read from the register when absent. */
  tests?: ReportTest[];
}

export function collectReport(db: DB, id: number, given: CollectOptions = {}): ReportData | null {
  const row = db.prepare(`${ROW_SQL} WHERE m.id = ?`).get(id) as any;
  if (!row) return null;

  /*
   * An authorised report prints as it was signed. What the result page said
   * at that moment is kept with the authorisation and stands in for whatever
   * a later print supplies, so a copy printed away from the LHIMS page names
   * the same patient and the same specimen as the one that was signed.
   */
  const signed = signedPage(db, Number(row.id));
  const options: CollectOptions = signed
    ? {
      ...given, lis: signed.lis, specimen: signed.specimen, requestedBy: signed.requestedBy,
      manual: null, confirmedExtremes: signed.confirmedExtremes,
    }
    : given;

  // Named, so a record written against a whole file still reads back the
  // patient this report is about and no other.
  const demographics = demographicsOf(row.raw_message, row.instrument_run_at ?? row.received_at, row.sample_id);
  const kept = keptDetails(db, Number(row.id));
  /*
   * Each detail of the request from the first source that has it. What a
   * person entered by hand comes first, because entering it is a statement
   * that the other sources are wrong or silent; then the result page; then
   * whatever the analyser was told.
   */
  const first = (...candidates: Array<[unknown, DetailSource]>): [string | null, DetailSource] => {
    for (const [value, source] of candidates) {
      // An analyser fills a detail it does not have with its own separators, "^^^", which is no ward and no doctor.
      const text = String(value ?? '').replace(/\^+/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) return [text, source];
    }
    return [null, null];
  };
  const [ward, wardFrom] = first(
    [kept?.ward, 'manual'], [options.specimen?.collectionLocation, 'page'], [demographics.ward, 'analyser']);
  const [doctor, doctorFrom] = first(
    [kept?.doctor, 'manual'], [options.requestedBy, 'page'], [demographics.doctor, 'analyser']);
  const [drawn, drawnFrom] = first(
    [kept?.collectedAt, 'manual'], [collectedAt(options.specimen?.collectionDate, options.specimen?.collectionTime), 'page']);
  const specimen: ReportData['specimen'] = {
    collectedAt: drawn,
    sampleName: String(options.specimen?.sampleName ?? '').trim() || null,
    ward,
    doctor,
    sources: { collectedAt: drawnFrom, ward: wardFrom, doctor: doctorFrom },
  };
  // The age and every range belong to the day the sample was drawn, where that
  // is known, and otherwise to the day it was run.
  const specimenDate = specimen.collectedAt ?? row.instrument_run_at ?? row.received_at ?? null;
  const manual = manualFrom(kept, options.manual ?? null);
  const merged = patientFrom({ analyser: demographics, lis: options.lis ?? null, manual, specimenDate });

  // Authorised before its examinations were kept with it: read against the ranges of that day.
  const index = rangeIndex(db, signed && !signed.sections ? currentRelease(db, Number(row.id))?.signedAt ?? null : null);
  const forRanges = { sex: merged.sex, ageDays: ageDaysOf(merged, specimenDate) };

  /*
   * One channel, three kinds of thing.
   *
   * An analyser sends measurements, interpretive messages and the names of its
   * graphics down the same wire. Printing all three in a table headed RESULT
   * put "Iron_Deficiency? 80" on a patient report beside a reference range,
   * where 80 reads as a measured quantity and is nothing of the sort. They are
   * separated here, once, so everything downstream gets the right kind. A code
   * the laboratory has set under Parameter mappings is read as it was set.
   */
  const readings = readingsOf(row);
  const kindsSet = readingKindOverrides(row.reading_kinds);
  const findings: ReportData['findings'] = [];
  const graphics: ReportData['graphics'] = [];
  const measurements: typeof readings = [];
  for (const reading of readings) {
    // A reading whose value names a picture file is a graph, whatever the analyser calls the channel.
    const kind = readingKindSet(kindsSet, reading.code)
      ?? (namesPicture(reading.value) ? 'graphic' : readingKind(reading.code, reading.analyte));
    if (kind === 'message') {
      // Only what the analyser actually suspected. The XN transmits its whole
      // panel every run with a zero against everything it did not.
      if (messageWasRaised(reading.value, reading.flag, reading.code, reading.analyte)) {
        const group = messageGroup(reading.code, reading.analyte);
        /*
         * A quantity the laboratory prints among the messages keeps its value:
         * the name on its own would read as something the analyser found.
         */
        const quantity = readingKind(reading.code, reading.analyte) === 'measurement' && String(reading.value ?? '').trim()
          ? ` ${String(reading.value).trim()}${reading.unit ? ` ${reading.unit}` : ''}` : '';
        findings.push({
          group, label: MESSAGE_GROUP_LABELS[group], text: `${messageText(reading.code, reading.analyte)}${quantity}`,
        });
      }
      continue;
    }
    if (kind === 'graphic') {
      // The channel is recorded whether or not a picture came with it: the
      // name alone is what reserves the graph's frame on the page.
      graphics.push({
        code: reading.code,
        label: graphLabel(reading.code, reading.analyte),
        image: imageFrom(reading.value),
      });
      continue;
    }
    measurements.push(reading);
  }

  /** Read a value against the range that fits this patient. */
  const judge: Judge = (names, value, unit, sentRangeText) => {
    // Looked up by the analyser's own mnemonic, by this system's name for it,
    // and by what the dictionary calls it — so a range set once under HGB is
    // found for a result that arrived as Haemoglobin.
    let candidates: ReferenceRange[] = [];
    for (const name of names) {
      candidates = index.get(rangeKey(name)) ?? [];
      if (candidates.length) break;
    }
    /*
     * A parameter reported in two units that no arithmetic joins, as HbA1c is
     * in % and in mmol/mol, has a range for each. The one in the result's own
     * unit is preferred.
     */
    const factorOf = (range: ReferenceRange): number | null => {
      if (!range.unit) return 1;
      // A result sent without a unit is taken to be in the unit the laboratory set its own range in.
      if (!String(unit ?? '').trim()) return range.shipped ? null : 1;
      return rangeFactor(names.find(name => name) ?? range.analyte, range.unit, unit);
    };
    const reference = pickRange(candidates.filter(range => factorOf(range) !== null), forRanges, row.profile_key ?? null)
      ?? pickRange(candidates, forRanges, row.profile_key ?? null);
    const factor = reference ? factorOf(reference) : null;

    /*
     * Which range this result is read against, and why.
     *
     * The laboratory's own intervals are banded by age, so a patient whose age
     * nobody knows cannot be read against any of them — a band that excludes
     * the patient is not an approximation, and one that ignores age is a
     * different clinical statement. In that case the analyser's own
     * transmitted range is the only range anybody has, so it is used and the
     * report says so. Where the age IS known, the laboratory's interval is the
     * one that belongs on its own report, and the analyser's is the fallback
     * for a parameter the laboratory has not set one for.
     */
    const sent = splitReferenceRange(sentRangeText);
    const sentRange = (sent.low !== null || sent.high !== null) ? sent : null;
    const ageKnown = forRanges.ageDays != null;
    const useSent = sentRange !== null && (ageKnown ? reference === null : true);
    const low = useSent ? sentRange.low : reference && factor !== null ? scaledLimit(reference.low, factor) : null;
    const high = useSent ? sentRange.high : reference && factor !== null ? scaledLimit(reference.high, factor) : null;
    const outside = outsideRange(value, low, high);
    /*
     * A range in a unit the result cannot be read in is shown with its unit
     * and the result is not judged against it.
     */
    const stated = !reference || useSent ? null
      : reference.textValue ? [reference.textValue, factor === null || factor !== 1 ? reference.unit : null].filter(Boolean).join(' ')
        : factor === null ? [statedRange(reference), reference.unit && writtenUnit(reference.unit)].filter(Boolean).join(' ') : null;
    return {
      /*
       * H or L against the range on this page, and nothing where there is no
       * range to judge against — a blank is honest, an N would claim the
       * result had been checked and found normal when nothing checked it.
       */
      flag: outside === 'high' ? 'H' : outside === 'low' ? 'L' : (low || high ? 'N' : null),
      referenceLow: low,
      referenceHigh: high,
      referenceText: stated,
      /*
       * Who the range belongs to. A range taken from the analyser is marked as
       * such, because a reader comparing this report with another one from the
       * same laboratory is entitled to know that this result was not read
       * against the laboratory's own interval.
       */
      referencePopulation: useSent
        ? 'as transmitted by the analyser'
        : reference && (reference.sex !== 'any' || reference.ageLabel)
          ? [reference.sex !== 'any' ? reference.sex : '', reference.ageLabel ?? ''].filter(Boolean).join(' · ')
          : null,
      outside,
    };
  };

  const parameters: ReportParameter[] = measurements.map(reading => ({
    code: reading.code,
    analyte: reading.analyte,
    value: reading.value,
    unit: reading.unit,
    analyserFlag: reading.flag,
    ...judge([reading.analyte, reading.code], reading.value, reading.unit, reading.referenceRange ?? null),
  }));

  /*
   * The parameters nobody measured, worked out by the engine the Result
   * Filler uses, with the patient as this report knows them — so a value
   * printed here is the value that would be filled into the form.
   *
   * A control run has no patient and nothing is calculated for it.
   */
  const measured = new Set<string>();
  for (const reading of measurements) {
    const key = analyteKey(reading.analyte ?? reading.code ?? '');
    if (key) measured.add(key);
  }
  let outcome: CalculationOutcome = { results: [], pending: [] };
  if (row.kind !== 'control') {
    try {
      outcome = calculate({
        formulas: allFormulas(),
        readings: measurements,
        patient: merged,
        manual: {},
        measured,
        confirmedExtremes: (options.confirmedExtremes ?? []).map(token => String(token).slice(0, 80)).slice(0, 20),
      });
    } catch { outcome = { results: [], pending: [] }; }
  }

  const analyserName = row.instrument_name ?? row.equipment_name ?? row.link_name ?? null;
  const sections = sectionsOf(parameters, outcome, options.tests ?? loadTests(db), judge, row.section_name ?? analyserName);

  /*
   * The graphs. A local analyser's graphs are kept where its link keeps them;
   * a transmission relayed from another site carries the graphs that site
   * kept, or none. Every channel the analyser named gets a frame, with its
   * picture where the picture has arrived.
   */
  const keptGraphs = graphsFor(db, Number(row.id));
  const graphsKept = row.link_id != null ? Number(row.graphs_enabled ?? 0) === 1 : keptGraphs.length > 0;
  const pictures = graphPictures(db, Number(row.id));
  const channels = new Map<string, ReportGraph>();
  for (const graphic of graphics) {
    const key = channelKey(graphic.code);
    if (key && !channels.has(key)) channels.set(key, { ...graphic, image: pictures.get(graphic.code) ?? pictures.get(key) ?? graphic.image });
  }
  for (const graph of keptGraphs) {
    const key = channelKey(graph.channel);
    if (!key || channels.has(key)) continue;
    // A channel the laboratory set to be a result or a message is not a graph.
    const set = readingKindSet(kindsSet, graph.channel);
    if (set && set !== 'graphic') continue;
    channels.set(key, { code: graph.channel, label: graphLabel(graph.channel), image: pictures.get(graph.channel) ?? null });
  }
  // In the order the analyser's own printout draws them.
  const rank = (code: string) => {
    const at = KNOWN_GRAPHICS.indexOf(channelKey(code));
    return at < 0 ? KNOWN_GRAPHICS.length : at;
  };
  const allGraphs = [...channels.values()].sort((a, b) => rank(a.code) - rank(b.code));
  const spoken = interpretiveMessages(demographics, row.raw_message);
  if (signed?.sections) {
    // As signed, with the pictures that have arrived for the frames it was signed with.
    const picture = new Map(allGraphs.map(graph => [channelKey(graph.code), graph.image]));
    sections.splice(0, sections.length, ...(signed.sections as ReportSection[]).map(section => ({
      ...section,
      frames: section.frames.map(frame => ({ ...frame, image: picture.get(channelKey(frame.code)) ?? null })),
    })));
  } else {
    if (graphsKept) placeGraphs(sections, allGraphs);
    placeMessages(sections, findings, spoken);
  }

  let deliveries: ReportData['deliveries'] = [];
  if (row.mw_id) {
    try {
      deliveries = (db.prepare(`SELECT d.state, d.delivered_at, dest.name AS destination
          FROM mw_deliveries d LEFT JOIN mw_destinations dest ON dest.id = d.destination_id
          WHERE d.message_id = ? ORDER BY d.id`).all(row.mw_id) as any[])
        .map(d => ({ destination: d.destination ?? 'Destination', state: String(d.state), at: d.delivered_at ?? null }));
    } catch { deliveries = []; }
  }

  const byHand = (['patientName', 'patientId', 'sex', 'age', 'birthDate'] as PatientDetail[])
    .filter(field => merged.sources[field] === 'manual'
      || (field === 'age' && merged.sources.age === 'derived' && merged.sources.birthDate === 'manual'));
  const patientSources: ReportPatient['sources'] = {};
  for (const field of ['patientName', 'patientId', 'sex', 'age', 'birthDate'] as PatientDetail[]) {
    const from = merged.sources[field];
    if (from) patientSources[field] = from === 'lis' ? 'page' : from;
  }

  return {
    id: Number(row.id),
    sampleId: row.sample_id ?? null,
    lotNumber: row.lot_number ?? null,
    kind: String(row.kind ?? 'unknown'),
    receivedAt: String(row.received_at),
    runAt: row.instrument_run_at ?? null,
    instrumentName: row.instrument_name ?? null,
    linkName: row.link_name ?? null,
    equipmentName: row.equipment_name ?? null,
    sectionName: row.section_name ?? null,
    peer: row.peer ?? null,
    deliveries,
    mwStatus: row.mw_status ?? null,
    demographics,
    patient: {
      patientId: merged.patientId,
      patientName: merged.patientName,
      sex: merged.sex === 'M' ? 'Male' : merged.sex === 'F' ? 'Female' : (demographics.sex || null),
      age: merged.ageDetail?.label ?? (merged.age === null ? null : `${merged.age} years`),
      birthDate: merged.birthDate,
      byHand,
      sources: patientSources,
      enteredBy: byHand.length ? kept?.enteredBy ?? null : null,
      enteredAt: byHand.length ? kept?.enteredAt ?? null : null,
      missing: row.kind === 'control' ? [] : missingDetails(merged),
      notes: merged.notes,
    },
    kept,
    specimen,
    parameters: signed?.sections ? sections.flatMap(section => section.rows.filter(item => !item.calculated)) : parameters,
    calculated: outcome.results.map(result => ({
      analyte: result.analyte, value: result.value, unit: result.unit, formulaKey: result.formulaKey,
    })),
    sections,
    instrumentMessages: spoken,
    findings,
    graphics: allGraphs,
    graphsKept,
    comments: commentsOn(sections, reportComments(db, Number(row.id))),
    release: currentRelease(db, Number(row.id)),
    link: null,
  };
}

/**
 * The comments by examination. One written under "Other examinations", a
 * heading reports no longer carry, prints with the last examination that has
 * none of its own, so nothing written on a report is lost from it.
 */
function commentsOn(sections: ReportSection[], comments: Record<string, ReportComment>): Record<string, ReportComment> {
  const former = comments[FORMER_OTHER_CODE];
  if (!former || sections.some(section => section.testCode === FORMER_OTHER_CODE)) return comments;
  const home = [...sections].reverse().find(section => !comments[section.testCode]);
  return home ? { ...comments, [home.testCode]: { ...former, testCode: home.testCode } } : comments;
}

/** The examinations of a report as an authorisation keeps them: everything printed but the pictures, which are kept with the result. */
export function signedSections(report: ReportData): ReportSection[] {
  return report.sections.map(section => ({ ...section, frames: section.frames.map(frame => ({ ...frame, image: null })) }));
}

/*
 * Which page a graph or a message belongs on.
 *
 * A graph is printed beside the parameter it pictures: the white-cell
 * scattergrams beside the white count, the red-cell curve beside the red
 * count. On a full blood count that is one page; a laboratory that reports the
 * differential as an examination of its own gets its scattergrams there. A
 * message goes the same way, and anything with no parameter of its own goes on
 * the white-cell page, or the first.
 */
const GRAPH_ANCHORS: Array<[RegExp, string[]]> = [
  [/^(WDF|WNR|WPC|WBC)/, ['WBC']],
  [/^RET/, ['RET#', 'RET%', 'RBC']],
  [/^RBC/, ['RBC', 'HGB']],
  [/^PLT/, ['PLT']],
];
const DEFAULT_ANCHORS = ['WBC', 'RBC', 'HGB', 'PLT'];

/** The first page of the examination that holds one of these parameters, among those allowed. */
function pageFor(sections: ReportSection[], anchors: string[], allowed: (section: ReportSection) => boolean): ReportSection | null {
  const eligible = sections.filter(allowed);
  if (!eligible.length) return null;
  for (const anchor of anchors) {
    const key = parameterKey(anchor);
    if (!key) continue;
    const holder = eligible.find(section => section.rows.some(row => parameterKey(row.analyte, row.code) === key));
    if (holder) return holder;
  }
  return eligible[0];
}

function placeGraphs(sections: ReportSection[], graphs: ReportGraph[]): void {
  for (const graph of graphs) {
    const label = graph.label.toUpperCase().replace(/\s+/g, '');
    const anchors = GRAPH_ANCHORS.find(([pattern]) => pattern.test(label))?.[1] ?? DEFAULT_ANCHORS;
    pageFor(sections, anchors, section => section.graphs)?.frames.push(graph);
  }
}

function placeMessages(sections: ReportSection[], findings: ReportData['findings'], spoken: string[]): void {
  const anchors: Record<MessageGroup, string[]> = { wbc: ['WBC'], rbc: ['RBC', 'HGB'], plt: ['PLT'], other: ['WBC'] };
  for (const finding of findings) pageFor(sections, anchors[finding.group] ?? ['WBC'], () => true)?.findings.push(finding);
  if (spoken.length) pageFor(sections, ['WBC'], () => true)?.spoken.push(...spoken);
}

/** The first sentence of an equation's source: what it is, without the commentary. */
function equationName(source: string | null | undefined): string {
  const text = String(source ?? '').trim();
  if (!text) return '';
  const stop = text.search(/\.\s/);
  return stop > 0 ? text.slice(0, stop + 1) : text;
}

/**
 * The pages a transmission prints as: one examination to each.
 *
 * The measured parameters are sorted into the laboratory's examinations, and
 * each examination then gains the calculated parameters chosen for it. A
 * calculated parameter is printed once, on the first page that asks for it.
 */
function sectionsOf(
  parameters: ReportParameter[],
  outcome: CalculationOutcome,
  tests: ReportTest[],
  judge: Judge,
  measuredAt: string | null,
): ReportSection[] {
  const groups = groupByTest(parameters, parameter => parameterKey(parameter.analyte, parameter.code), tests, {
    nameOf: parameter => parameter.code || parameter.analyte, heading: measuredAt,
  });
  const printedCalculations = new Set<string>();
  const sections: ReportSection[] = [];

  for (const group of groups) {
    const methods = new Map(Object.entries(group.test?.memberMethods ?? {})
      .map(([name, method]) => [parameterKey(name), String(method ?? '').trim()] as const)
      .filter(([key, method]) => key && method));
    const rows: ReportRow[] = group.items.map(parameter => ({
      ...parameter, calculated: false, method: methods.get(parameterKey(parameter.analyte, parameter.code)) ?? null,
    }));
    const equations: ReportSection['equations'] = [];
    const withheld: ReportSection['withheld'] = [];

    for (const name of group.test?.calculated ?? []) {
      const key = parameterKey(name);
      if (!key || printedCalculations.has(key)) continue;
      // Measured by the analyser: its own result stands, and is already here.
      if (rows.some(row => parameterKey(row.analyte, row.code) === key)) continue;

      const result = outcome.results.find(item => parameterKey(item.analyte) === key);
      if (result) {
        printedCalculations.add(key);
        rows.push({
          code: result.analyte,
          analyte: result.analyte,
          value: result.value,
          unit: result.unit,
          analyserFlag: null,
          calculated: true,
          method: methods.get(key) ?? null,
          ...judge([result.analyte, ...(result.aliases ?? [])], result.value, result.unit, null),
        });
        const source = equationName(result.source);
        if (source) equations.push({ name: result.analyte, source });
        continue;
      }

      /*
       * Chosen for this examination but not worked out. A calculation whose
       * inputs this specimen does not carry simply does not apply; one that
       * had its inputs and was still not made is listed, with the reason, so
       * an absent eGFR is never mistaken for one nobody asked for.
       */
      const waiting = outcome.pending.find(item => parameterKey(item.analyte) === key);
      if (!waiting || (waiting.missingResults ?? []).length) continue;
      printedCalculations.add(key);
      const reason = waiting.extremes?.length
        ? `${waiting.note ?? 'A reading it depends on is outside the laboratory\u2019s limits.'} Not calculated until somebody has checked that reading.`
        : waiting.missingPatient?.length
          ? `It needs the patient\u2019s ${waiting.missingPatient.join(' and ')}, which no source supplied.`
          : waiting.note ?? 'It does not apply to this specimen.';
      withheld.push({ name: waiting.analyte, reason });
    }

    sections.push({
      testCode: group.testCode,
      name: group.name,
      specimen: group.test?.specimen?.trim() || null,
      method: group.test?.method?.trim() || null,
      registered: Boolean(group.test),
      graphs: Boolean(group.test?.graphs),
      interpretation: String(group.test?.interpretation ?? '').trim() || null,
      rows, equations, withheld, frames: [], findings: [], spoken: [],
    });
  }

  // A transmission with nothing measured still prints, as one page that says so.
  if (!sections.length) {
    sections.push({
      testCode: 'LAB', name: measuredAt || 'Laboratory results', specimen: null, method: null,
      rows: [], equations: [], withheld: [], registered: false,
      graphs: false, interpretation: null, frames: [], findings: [], spoken: [],
    });
  }
  return sections;
}

/* ============================================================================
   The template
   ========================================================================= */
export function loadTemplate(db: DB, code?: string | null): ReportTemplate {
  let row: any = null;
  try {
    row = code
      ? db.prepare('SELECT * FROM rf_report_templates WHERE template_code = ?').get(code)
      : db.prepare('SELECT * FROM rf_report_templates ORDER BY is_default DESC, id LIMIT 1').get();
  } catch { row = null; }

  const facility = registeredFacility(db);
  if (!row) return { ...DEFAULT_TEMPLATE, facility: DEFAULT_TEMPLATE.facility || facility };
  return templateFromRow(row, facility);
}

/** The laboratory's registered name, which a template with no facility of its own prints. */
export function registeredFacility(db: DB): string {
  try {
    return String((db.prepare('SELECT facility_name FROM laboratory_profile WHERE id = 1').get() as any)?.facility_name ?? '');
  } catch { return ''; /* a report without a facility name still prints */ }
}

/**
 * A template from its row: as stored, or as a design not yet saved, which the
 * Design tab previews in the same columns.
 */
export function templateFromRow(row: any, facility = ''): ReportTemplate {
  const columns = (() => {
    try { return JSON.parse(row.columns ?? '') as ReportColumn[]; } catch { return DEFAULT_TEMPLATE.columns; }
  })();
  // A switch a database written before it existed does not hold reads as its default.
  const on = (value: unknown, fallback: boolean) => (value == null ? fallback : Number(value) === 1);

  return {
    id: Number(row.id),
    templateCode: String(row.template_code),
    name: String(row.name),
    organisation: row.organisation ?? '',
    facility: row.facility || facility,
    addressLine: row.address_line ?? '',
    contactLine: row.contact_line ?? '',
    reportTitle: row.report_title ?? '',
    footerText: row.footer_text ?? '',
    logoDataUri: row.logo_data_uri ?? null,
    accentColour: row.accent_colour || DEFAULT_TEMPLATE.accentColour,
    textColour: row.text_colour || DEFAULT_TEMPLATE.textColour,
    headerStyle: row.header_style || DEFAULT_TEMPLATE.headerStyle,
    font: row.font || DEFAULT_TEMPLATE.font,
    paper: row.paper || DEFAULT_TEMPLATE.paper,
    density: row.density || DEFAULT_TEMPLATE.density,
    marginMm: Number(row.margin_mm ?? DEFAULT_TEMPLATE.marginMm),
    columns: Array.isArray(columns) && columns.length ? columns : DEFAULT_TEMPLATE.columns,
    showLogo: Number(row.show_logo) === 1,
    showFlagLegend: Number(row.show_flag_legend) === 1,
    showInstrumentMessages: Number(row.show_instrument_messages) === 1,
    showSignature: Number(row.show_signature) === 1,
    signatureLine: row.signature_line || DEFAULT_TEMPLATE.signatureLine,
    showDeliveryState: Number(row.show_delivery_state) === 1,
    showRangePopulation: Number(row.show_range_population) === 1,
    showBarcode: on(row.show_barcode, DEFAULT_TEMPLATE.showBarcode),
    showQr: on(row.show_qr, DEFAULT_TEMPLATE.showQr),
    showCrestWatermark: on(row.show_crest_watermark, DEFAULT_TEMPLATE.showCrestWatermark),
    showMethods: on(row.show_methods, DEFAULT_TEMPLATE.showMethods),
    showInterpretation: on(row.show_interpretation, DEFAULT_TEMPLATE.showInterpretation),
    showComment: on(row.show_comment, DEFAULT_TEMPLATE.showComment),
    showEndOfReport: on(row.show_end_of_report, DEFAULT_TEMPLATE.showEndOfReport),
    showProvenance: on(row.show_provenance, DEFAULT_TEMPLATE.showProvenance),
    showGraphs: on(row.show_graphs, DEFAULT_TEMPLATE.showGraphs),
    showReportTitle: on(row.show_report_title, DEFAULT_TEMPLATE.showReportTitle),
    showBirthDate: on(row.show_birth_date, DEFAULT_TEMPLATE.showBirthDate),
    showWard: on(row.show_ward, DEFAULT_TEMPLATE.showWard),
    showRequestedBy: on(row.show_requested_by, DEFAULT_TEMPLATE.showRequestedBy),
    showCollected: on(row.show_collected, DEFAULT_TEMPLATE.showCollected),
    showAnalysed: on(row.show_analysed, DEFAULT_TEMPLATE.showAnalysed),
    showSpecimen: on(row.show_specimen, DEFAULT_TEMPLATE.showSpecimen),
    showTestMethod: on(row.show_test_method, DEFAULT_TEMPLATE.showTestMethod),
    showAnalyserName: on(row.show_analyser_name, DEFAULT_TEMPLATE.showAnalyserName),
    watermark: row.watermark ?? '',
    disclaimer: row.disclaimer ?? '',
    textStyles: normaliseTextStyles(row.text_styles),
    layout: normaliseLayout(row.layout),
    isDefault: Number(row.is_default) === 1,
  };
}

/* ============================================================================
   Rendering
   ========================================================================= */
function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const dash = '<span class="none">—</span>';
const show = (value: unknown): string => {
  const text = String(value ?? '').trim();
  return text ? esc(text) : dash;
};

/** `2026-09-16 11:17:24` as the report prints it. */
function stamp(value: string | null | undefined): string {
  if (!value) return '';
  const text = String(value).replace('T', ' ');
  return text.slice(0, 19);
}

/** To the minute: what a reader compares, without seconds nobody reads. */
function minute(value: string | null | undefined): string {
  return value ? stamp(value).slice(0, 16) : '';
}

function dayOf(value: string | null | undefined): string {
  return value ? String(value).replace('T', ' ').slice(0, 10) : '';
}

/** This moment, on this machine's clock, as the report prints a date and time. */
function nowStamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/**
 * What this document is called.
 *
 * The template's own title wins. Otherwise the laboratory section that owns the
 * analyser names it, because a haematology analyser's report is a haematology
 * report and saying so is what makes the document recognisable.
 */
function titleOf(data: ReportData, template: ReportTemplate): string {
  if (template.reportTitle.trim()) return template.reportTitle.trim().toUpperCase();
  if (data.kind === 'control') return 'QUALITY CONTROL REPORT';
  const section = String(data.sectionName ?? '').trim();
  if (section) return `${section.toUpperCase()} REPORT`;
  return 'LABORATORY REPORT';
}

/** The report number: the transmission, then the examination. Unique, and on every page. */
function reportNumber(data: ReportData, section: ReportSection): string {
  return `${data.id}-${section.testCode}`;
}

interface PageContext {
  page: number;
  pages: number;
  issued: string;
  printedBy: string | null;
}

/**
 * A barcode or a QR code, drawn here as a picture.
 *
 * Drawn on the host rather than fetched, because a laboratory host that never
 * sees the internet still prints both. Anything the symbology cannot carry —
 * a sample number with characters Code 128 has no code for — prints no code at
 * all rather than a wrong one.
 */
function codePicture(kind: 'code128' | 'qrcode', text: string): string | null {
  try {
    const svg = kind === 'code128'
      ? toSVG({ bcid: 'code128', text, height: 9, scale: 2, includetext: false })
      : toSVG({ bcid: 'qrcode', text });
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  } catch { return null; }
}

/** The contact line, one item to a line: telephone, e-mail, web address. */
function contactLines(contact: string): string[] {
  return String(contact ?? '').split(/\s*(?:\||·|•|;|\n)\s*/).map(part => part.trim()).filter(Boolean).slice(0, 4);
}

function headerBlock(template: ReportTemplate): string {
  const crest = template.showLogo && template.logoDataUri
    ? `<div class="crest"><img src="${esc(template.logoDataUri)}" alt="" /></div>` : '';

  if (template.headerStyle === 'letterhead') {
    const titles = [
      template.facility && `<div class="fac">${esc(template.facility)}</div>`,
      template.organisation && `<div class="org">${esc(template.organisation)}</div>`,
      template.addressLine && `<div class="addr">${esc(template.addressLine)}</div>`,
    ].filter(Boolean).join('');
    const contacts = contactLines(template.contactLine).map(line => `<div>${esc(line)}</div>`).join('');
    return `<header class="head letterhead${crest ? '' : ' no-crest'}">
  ${crest}
  <div class="titles">${titles}</div>
  ${contacts ? `<div class="contact">${contacts}</div>` : ''}
</header>`;
  }

  const lines = [
    template.organisation && `<div class="org">${esc(template.organisation)}</div>`,
    template.facility && `<div class="fac">${esc(template.facility)}</div>`,
    template.addressLine && `<div class="addr">${esc(template.addressLine)}</div>`,
    template.contactLine && `<div class="addr">${esc(template.contactLine)}</div>`,
  ].filter(Boolean).join('\n');
  return `<header class="head ${esc(template.headerStyle)}${crest ? '' : ' no-crest'}">
  ${template.headerStyle === 'minimal' ? '' : crest}
  <div class="titles">${lines}</div>
</header>`;
}

/** A detail a person entered by hand is marked so, wherever it is printed. */
function valueCell(value: string | null | undefined, byHand: boolean): string {
  return `${show(value)}${byHand && String(value ?? '').trim() ? '<em class="byhand">by hand</em>' : ''}`;
}

/**
 * Who the result belongs to, what was asked for and when.
 *
 * The patient on the left, as large as the page allows, because the name is
 * what a reader checks first. Then the request — the sample number, with its
 * barcode, the ward and the requesting clinician — then the dates, and at the
 * far right the QR code that opens this report on a laboratory screen.
 */
function identityBlock(data: ReportData, section: ReportSection, template: ReportTemplate, context: PageContext): string {
  const line = (label: string, value: string) => `<div class="kv"><span>${esc(label)}</span><strong>${value}</strong></div>`;
  // An authorised report was issued when it was signed; the footer says when this copy was printed.
  const reported = line('Reported', show(data.release ? minute(data.release.signedAt) : context.issued));
  const number = line('Report No.', esc(reportNumber(data, section)));

  if (data.kind === 'control') {
    return `<section class="identity control" aria-label="Control">
  <div class="col who"><div class="name">${show(data.sampleId)}</div>${line('Control lot', show(data.lotNumber))}</div>
  <div class="col">${line('Run', show(minute(data.runAt ?? data.receivedAt)))}${reported}${number}</div>
</section>`;
  }

  const p = data.patient;
  const hand = (field: PatientDetail) => p.byHand.includes(field);
  const ageSex = [p.age, p.sex].filter(value => String(value ?? '').trim());
  const ageSexHand = hand('age') || hand('sex');

  const sample = String(data.sampleId ?? '').trim();
  const barcode = template.showBarcode && sample ? codePicture('code128', sample) : null;
  const qr = template.showQr && data.link ? codePicture('qrcode', data.link) : null;

  return `<section class="identity${qr ? ' has-qr' : ''}" aria-label="Patient and request">
  <div class="col who">
    <div class="name">${valueCell(p.patientName, hand('patientName'))}</div>
    <div class="agesex">${ageSex.length ? `${ageSex.map(esc).join(' · ')}${ageSexHand ? '<em class="byhand">by hand</em>' : ''}` : dash}</div>
    ${line(PATIENT_DETAIL_LABELS.patientId, valueCell(p.patientId, hand('patientId')))}
    ${p.birthDate && template.showBirthDate ? line(PATIENT_DETAIL_LABELS.birthDate, valueCell(p.birthDate, hand('birthDate'))) : ''}
  </div>
  <div class="col request">
    ${barcode ? `<div class="barcode"><img src="${barcode}" alt="" /></div>` : ''}
    ${line('Sample No.', show(sample))}
    ${template.showWard ? line('Ward', show(data.specimen.ward)) : ''}
    ${template.showRequestedBy ? line('Requested by', show(data.specimen.doctor)) : ''}
  </div>
  <div class="col dates">
    ${template.showCollected ? line('Collected', show(minute(data.specimen.collectedAt))) : ''}
    ${template.showAnalysed ? line('Analysed', show(minute(data.runAt ?? data.receivedAt))) : ''}
    ${reported}
    ${number}
  </div>
  ${qr ? `<div class="qr"><img src="${qr}" alt="" /></div>` : ''}
</section>`;
}

/** The examination, and what it was measured on and how. */
function titleBlock(data: ReportData, section: ReportSection, template: ReportTemplate): string {
  const analyser = data.instrumentName ?? data.equipmentName ?? data.linkName ?? '';
  const specimen = section.specimen ?? data.specimen.sampleName;
  const facts = [
    template.showSpecimen && specimen && `<span><b>Specimen</b> ${esc(specimen)}</span>`,
    template.showTestMethod && section.method && `<span><b>Method</b> ${esc(section.method)}</span>`,
    template.showAnalyserName && analyser && `<span><b>Analyser</b> ${esc(analyser)}</span>`,
  ].filter(Boolean).join('');
  return `<div class="titlebar">
  <h1 class="exam">${esc(section.name)}</h1>
  ${facts ? `<div class="facts">${facts}</div>` : ''}
</div>`;
}

function referenceCell(parameter: ReportParameter, template: ReportTemplate): string {
  const population = template.showRangePopulation && parameter.referencePopulation
    ? `<span class="pop">${esc(parameter.referencePopulation)}</span>` : '';
  const { referenceLow: low, referenceHigh: high } = parameter;
  if (low != null && high != null) return `<span class="range">${esc(low)} – ${esc(high)}</span>${population}`;
  // A limit on one side only is said as one: a dash with nothing after it reads as a range cut short.
  if (low != null || high != null) return `<span class="range">${low != null ? `≥ ${esc(low)}` : `≤ ${esc(high)}`}</span>${population}`;
  if (parameter.referenceText) return `${esc(parameter.referenceText)}${population}`;
  return dash;
}

/**
 * A unit as a report writes it. An analyser transmits plain characters, so
 * 10^3/µL arrives as "10*3/uL" and µmol/L as "umol/L". The unit is the same;
 * only its spelling is brought to standard notation.
 */
export function writtenUnit(unit: string): string {
  const raised: Record<string, string> = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
  return unit.trim()
    .replace(/\b(?:x\s*)?10\s*(?:\*{1,2}|\^|E\+?)\s*0?(\d{1,2})(?=\s*\/|$)/gi, (_, power: string) => `10${[...power].map(digit => raised[digit]).join('')}`)
    .replace(/(^|\/)(?:u|\u03bc|mc)(?=(?:l|g|mol|kat|IU|U)\b)/gi, '$1\u00b5')
    .replace(/\b1\.73\s*m\^?2\b/i, '1.73 m²');
}

/**
 * How the width of the table is shared between its columns, as percentages.
 *
 * Each column takes what its longest entry needs, and what is left over is
 * divided so that the space between one column's text and the next is the same
 * across the table. Where that space falls depends on the alignment: beside a
 * column set to the left it is on its right, beside one set to the right on its
 * left, and a centred column has it on both sides. A column given a width under
 * Design has none here.
 */
function columnShares(section: ReportSection, template: ReportTemplate, columns: ReportColumn[]): Partial<Record<ReportColumn, number>> {
  const { columnWidths, columnAlign, spacing } = template.layout;
  const longest = (texts: Array<string | null | undefined>, limit: number) =>
    Math.min(limit, texts.reduce((most, text) => Math.max(most, String(text ?? '').length), 0));
  const rows = section.rows;
  // In characters of the results' own type.
  const needed: Record<ReportColumn, number> = {
    parameter: longest(['Parameter', ...rows.map(row => (row.calculated ? row.analyte : (row.code || row.analyte)))], 30) * 1.12,
    result: longest(['Result', ...rows.map(row => row.value)], 24),
    flag: longest(['Flag', ...rows.map(row => row.flag)], 8),
    unit: longest(['Unit', ...rows.map(row => (row.unit ? writtenUnit(row.unit) : ''))], 18) * 0.95,
    reference: longest(['Reference range', ...rows.map(row => row.referenceText
      ?? `${row.referenceLow ?? ''} – ${row.referenceHigh ?? ''}`),
    ...(template.showRangePopulation ? rows.map(row => String(row.referencePopulation ?? '').slice(0, Math.ceil(String(row.referencePopulation ?? '').length * 0.85))) : [])], 36) * 0.95,
    method: longest(['Method', ...rows.map(row => row.method)], 28) * 0.95,
  };
  const beside = (index: number) => (columns[index] ? columnAlign[columns[index]] : null);
  const spare = columns.map((column, index) => {
    if (columnAlign[column] === 'center') return beside(index - 1) === 'center' || beside(index + 1) === 'center' ? 1 : 2;
    if (columnAlign[column] === 'right') return beside(index - 1) === 'right' || index === 0 ? 1 : 0;
    if (index === columns.length - 1) return 0.7;
    return beside(index + 1) === 'center' ? 0 : 1;
  });
  // The width of the page in the same characters, a little under two millimetres each.
  const box = pageBox(template);
  const graphs = template.showGraphs && section.frames.length ? 1 - (template.layout.sizes.graphs ?? 43) / 100 - 0.02 : 1;
  const between = spacing.column ?? spacingDefault('column', template.density);
  const size = template.textStyles.results.size ?? textDefaults('results', template).size;
  const character = 0.19 * size;
  const page = (box.widthMm - box.margins.left - box.margins.right) * graphs / character;
  const natural = columns.map(column => needed[column] + between / character);
  const left = Math.max(0, page - natural.reduce((sum, width) => sum + width, 0));
  const parts = spare.reduce((sum, part) => sum + part, 0) || 1;
  const widths = natural.map((width, index) => width + left * spare[index] / parts);
  const total = widths.reduce((sum, width) => sum + width, 0);
  return Object.fromEntries(columns
    .map((column, index) => [column, Math.round(widths[index] / total * 1000) / 10] as const)
    .filter(([column]) => columnWidths[column] == null));
}

function parameterTable(data: ReportData, section: ReportSection, template: ReportTemplate): string {
  if (!section.rows.length) {
    return `<p class="empty">No parameter could be read out of this transmission.</p>`;
  }
  const columns = template.columns.length ? template.columns : DEFAULT_TEMPLATE.columns;
  const shares = columnShares(section, template, columns);
  const head = columns.map(column => `<th class="c-${column}"${shares[column] ? ` style="width: ${shares[column]}%"` : ''}>${esc(column === 'reference' ? 'Reference range' : REPORT_COLUMN_LABELS[column])}</th>`).join('');

  const body = section.rows.map(row => {
    const meaning = flagMeaning(row.flag);
    const tone = meaning === 'none' ? '' : ` t-${meaning}`;
    const cell = (column: ReportColumn): string => {
      /*
       * One name per row, the abbreviation the bench and the clinician both
       * use. Beneath it, small: how it was measured, where the laboratory set
       * a method, and that it was calculated, where it was — a calculated
       * value always says so.
       */
      if (column === 'parameter') {
        const beneath = [
          row.calculated ? 'Calculated' : '',
          template.showMethods && row.method && !columns.includes('method') ? row.method : '',
        ].filter(Boolean).join(' · ');
        return `<td class="c-parameter">${esc(row.calculated ? row.analyte : (row.code || row.analyte))}`
          + `${beneath ? `<span class="sub${beneath.length > 34 ? ' long' : ''}">${esc(beneath)}</span>` : ''}</td>`;
      }
      if (column === 'result') return `<td class="c-result${tone}">${show(row.value)}</td>`;
      // The flag follows the range printed beside it, so a reader can check
      // one against the other and always find them agreeing.
      if (column === 'flag') return `<td class="c-flag${tone || ' t-none'}">${row.flag ? esc(row.flag) : ''}</td>`;
      if (column === 'unit') return `<td class="c-unit">${row.unit ? esc(writtenUnit(row.unit)) : ''}</td>`;
      if (column === 'reference') return `<td class="c-reference">${referenceCell(row, template)}</td>`;
      return `<td class="c-method">${esc(row.calculated ? 'Calculated' : (row.method ?? data.instrumentName ?? data.equipmentName ?? ''))}</td>`;
    };
    return `<tr${row.calculated ? ' class="is-calculated"' : ''}>${columns.map(cell).join('')}</tr>`;
  }).join('\n');

  return `<table class="results"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Beneath the table: what each flag printed means, and what could not be calculated. */
function notesBlock(section: ReportSection, template: ReportTemplate): string {
  const lines: string[] = [];

  if (template.showFlagLegend) {
    const used = new Map<string, string>();
    for (const row of section.rows) {
      if (!row.flag) continue;
      const meaning = flagMeaning(row.flag);
      used.set(row.flag, meaning === 'high' ? 'Above the reference range'
        : meaning === 'low' ? 'Below the reference range'
        : meaning === 'critical' ? 'Critical'
        : meaning === 'none' ? 'Within the reference range' : 'Outside the reference range');
    }
    if (used.size) {
      // Always in the same order, whichever flag happens to come first.
      const rank = (flag: string) => ['high', 'low', 'critical', 'abnormal', 'none'].indexOf(flagMeaning(flag));
      const ordered = Array.from(used.entries()).sort((a, b) => rank(a[0]) - rank(b[0]));
      lines.push(`<p class="legend">${ordered.map(([flag, meaning]) => `<span><b>${esc(flag)}</b> ${esc(meaning)}</span>`).join('')}</p>`);
    }
  }

  if (section.withheld.length) {
    lines.push(`<p class="withheld">${section.withheld.map(item => `<span><b>${esc(item.name)}</b> not reported. ${esc(item.reason)}</span>`).join(' ')}</p>`);
  }
  return lines.length ? `<div class="notes">${lines.join('')}</div>` : '';
}

/**
 * The analyser's graphs, beside the results they picture.
 *
 * One frame for every graph the analyser named, labelled as its own printout
 * labels it. A picture that has not arrived leaves its frame empty rather than
 * closing the gap, so the page reads the same whether or not it came.
 */
function graphsBlock(section: ReportSection): string {
  if (!section.frames.length) return '';
  const wide = section.frames.length > 6;
  return `<div class="graphs${wide ? ' three' : ''}">${section.frames.map(graph => `<figure>
  <figcaption>${esc(graph.label)}</figcaption>
  ${graph.image ? `<img class="pic" src="${esc(graph.image)}" alt="${esc(graph.label)}" />` : '<div class="pic"></div>'}
</figure>`).join('')}</div>`;
}

/**
 * What the analyser suspected, laid out the way its own printout lays it out.
 *
 * These are interpretive messages, not results, so they are sentences grouped
 * by the part of the count they concern, with no numbers beside them.
 */
function findingsBlock(section: ReportSection, template: ReportTemplate): string {
  if (!template.showInstrumentMessages) return '';
  const groups: MessageGroup[] = ['wbc', 'rbc', 'plt', 'other'];
  const blocks = groups.map(group => {
    const lines = section.findings.filter(finding => finding.group === group);
    if (!lines.length) return '';
    return `<div class="ipm"><h5>${esc(group === 'other' ? 'IP message' : `${MESSAGE_GROUP_LABELS[group]} IP message`)}</h5>`
      + `<ul>${lines.map(line => `<li>${esc(line.text)}</li>`).join('')}</ul></div>`;
  }).filter(Boolean);
  const spoken = section.spoken.length
    ? `<div class="ipm"><h5>Analyser messages</h5><ul>${section.spoken.map(line => `<li>${esc(line)}</li>`).join('')}</ul></div>`
    : '';
  if (!blocks.length && !spoken) return '';
  return `<section class="messages">${blocks.join('')}${spoken}</section>`;
}

/**
 * The interpretation set for the examination, or the comment written on this
 * report. Each is a part of its own, so either can be placed where the
 * laboratory wants it. Printed once, beneath the last of the examination's
 * results.
 */
function remarkBlock(data: ReportData, section: ReportSection, template: ReportTemplate, which: 'interpretation' | 'comment'): string {
  if (which === 'interpretation') {
    if (!template.showInterpretation || !section.interpretation) return '';
    return `<section class="remarks r-interpretation"><div class="remark"><h4>Interpretation</h4><p>${esc(section.interpretation)}</p></div></section>`;
  }
  const comment = data.comments[section.testCode];
  if (!template.showComment || !comment) return '';
  return `<section class="remarks r-comment"><div class="remark"><h4>Comment</h4><p>${esc(comment.text)}</p></div></section>`;
}

/**
 * Who released the report.
 *
 * Signed, it carries the signature applied when the report was authorised,
 * with the name, designation and moment of authorisation. Unsigned, it says
 * plainly that it is not authorised, and leaves the space.
 */
function signatureBlock(data: ReportData, template: ReportTemplate): string {
  if (!template.showSignature || data.kind === 'control') return '';
  const release = data.release;
  const caption = `<div class="sig-caption">${esc(template.signatureLine || 'Authorised by')}</div>`;
  if (!release) {
    return `<section class="sign"><div class="sig unsigned">${caption}<div class="sig-space"></div>
  <div class="sig-name">Not authorised</div></div></section>`;
  }
  return `<section class="sign"><div class="sig">${caption}
  <div class="sig-space">${release.signature ? `<img src="${esc(release.signature)}" alt="" />` : ''}</div>
  <div class="sig-name">${esc(release.signerName)}</div>
  ${release.designation ? `<div class="sig-role">${esc(release.designation)}</div>` : ''}
  <div class="sig-when">Authorised ${esc(minute(release.signedAt))}</div>
</div></section>`;
}

function footerBlock(data: ReportData, template: ReportTemplate, context: PageContext): string {
  const received = [
    data.linkName && `Received from ${esc(data.linkName)}`,
    data.receivedAt && `at ${esc(minute(data.receivedAt))}`,
  ].filter(Boolean).join(' ');
  const printed = `Printed ${esc(context.issued)}${context.printedBy ? ` by ${esc(context.printedBy)}` : ''}`;
  const delivery = template.showDeliveryState && data.deliveries.length
    ? `<div class="delivery">${data.deliveries.map(d => `${esc(d.destination)}: ${esc(d.state)}${d.at ? ` (${esc(minute(d.at))})` : ''}`).join(' · ')}</div>`
    : '';
  return `<footer class="foot">
  <div class="foot-row">
    <span>${template.footerText ? esc(template.footerText) : ''}</span>
    <span class="pageno">Page ${context.page} of ${context.pages}</span>
  </div>
  ${template.showProvenance ? `<div class="provenance"><span>${printed}</span><span>${received}</span></div>` : ''}
  ${delivery}
</footer>`;
}

/** Rows above which a page is set closer, so a full count still fits one sheet. */
const DENSE_ROWS = 20;

/** One examination, as one complete page. */
function renderSheet(data: ReportData, section: ReportSection, template: ReportTemplate, context: PageContext): string {
  const dense = template.density === 'compact' || section.rows.length > DENSE_ROWS;
  const last = context.page === context.pages;
  const crestMark = template.showCrestWatermark && template.logoDataUri
    ? `<div class="crestmark"><img src="${esc(template.logoDataUri)}" alt="" /></div>` : '';
  const graphs = template.showGraphs ? graphsBlock(section) : '';

  // Between the letterhead and the footer, each part where the layout puts it.
  const part = (name: LayoutPart): string => {
    switch (name) {
      case 'title': return template.showReportTitle ? `<div class="doctitle">${esc(titleOf(data, template))}</div>` : '';
      case 'identity': return identityBlock(data, section, template, context);
      case 'examination': return titleBlock(data, section, template);
      case 'results': return `<div class="results-area${graphs ? ' with-graphs' : ''}">
    <div class="table-col">
      ${parameterTable(data, section, template)}
      ${notesBlock(section, template)}
    </div>
    ${graphs}
  </div>`;
      case 'messages': return findingsBlock(section, template);
      case 'interpretation': return remarkBlock(data, section, template, 'interpretation');
      case 'comment': return remarkBlock(data, section, template, 'comment');
      case 'disclaimer': return template.disclaimer ? `<p class="disclaimer">${esc(template.disclaimer)}</p>` : '';
      case 'space': return '<div class="grow"></div>';
      case 'end': return last && template.showEndOfReport ? '<p class="end"><span>End of report</span></p>' : '';
      case 'signature': return signatureBlock(data, template);
    }
  };

  return `<article class="sheet${dense ? ' dense' : ''} style-${esc(template.headerStyle)}" data-report="${data.id}">
  <div class="page">
  ${crestMark}
  ${template.watermark ? `<div class="watermark">${esc(template.watermark)}</div>` : ''}
  ${headerBlock(template)}
  ${template.layout.order.map(part).filter(Boolean).join('\n  ')}
  ${footerBlock(data, template, context)}
  </div>
</article>`;
}

/** Every page one transmission prints as, numbered within it. */
export function renderReportPage(data: ReportData, template: ReportTemplate, options: { issued?: string; printedBy?: string | null } = {}): string {
  const issued = options.issued ?? nowStamp();
  const pages = data.sections.length;
  return data.sections.map((section, index) => renderSheet(data, section, template, {
    page: index + 1, pages, issued, printedBy: options.printedBy ?? null,
  })).join('\n');
}

/**
 * The paper, and the part of it a page may use.
 *
 * A sheet is drawn a millimetre short of the paper, because a page box of
 * exactly the paper's height is rounded up by some printers into a second,
 * blank page.
 *
 * A4 and Letter each carry the other as `alternate`. The two are close enough
 * that a printer is often loaded with one while the design names the other,
 * and a page drawn for the wrong one is shrunk by the printer and centred:
 * that is what turned a margin of 13 mm into one of 23. The page is therefore
 * able to lay itself out on whichever of the two it is printed on.
 */
interface PageBox { widthMm: number; heightMm: number; contentMm: number }

const PAPERS = { A4: { w: 210, h: 297 }, Letter: { w: 215.9, h: 279.4 }, A5: { w: 148, h: 210 } } as const;

function pageBox(template: ReportTemplate): PageBox & { margins: ReturnType<typeof pageMargins>; alternate: PageBox | null } {
  const margins = pageMargins(template);
  const boxOf = (paper: { w: number; h: number }): PageBox => {
    const heightMm = round(paper.h - 1);
    return { widthMm: paper.w, heightMm, contentMm: round(heightMm - margins.top - margins.bottom) };
  };
  const alternate = template.paper === 'A4' ? PAPERS.Letter : template.paper === 'Letter' ? PAPERS.A4 : null;
  return { ...boxOf(PAPERS[template.paper] ?? PAPERS.A4), margins, alternate: alternate ? boxOf(alternate) : null };
}

/** The smallest a page may be drawn to keep an examination on it: results no smaller than 6.5 points. */
function smallestScale(template: ReportTemplate): number {
  const size = template.textStyles.results.size ?? textDefaults('results', template).size;
  return round(Math.min(0.95, Math.max(0.5, 6.5 / size)));
}

/* ============================================================================
   The design's own settings, as rules added after the standard ones
   ----------------------------------------------------------------------------
   Only what was set is written, so a design nobody has adjusted prints exactly
   as the standard rules draw it. Each selector is at least as specific as the
   standard rule it replaces, and comes after it.
   ========================================================================= */
const round = (value: number) => Math.round(value * 100) / 100;
const pointsToPx = (points: number) => points * 4 / 3;

/** Every cell of the results table except a flagged one, whose colour and weight say what the flag means. */
const UNFLAGGED_CELL = '.sheet table.results td:not(.t-high):not(.t-low):not(.t-critical):not(.t-abnormal)';

/**
 * Where each part's text is drawn. `sizes` holds every element of the part
 * with its standard size in pixels, the first being the one the size set
 * names; the others keep their proportion to it.
 */
function textTargets(part: TextPart, template: ReportTemplate): {
  sizes: Array<[string, number]>; colour: string[]; weight: string[]; emphasis: string[]; family: string[];
} {
  const letterhead = template.headerStyle === 'letterhead';
  switch (part) {
    case 'labName': {
      const at = ['.sheet .head .fac'];
      return { sizes: [['.sheet .head .fac', letterhead ? 21.33 : 17.33]], colour: at, weight: at, emphasis: at, family: at };
    }
    case 'address': {
      const at = ['.sheet .head .org', '.sheet .head .addr', '.sheet .head .contact'];
      return {
        sizes: [['.sheet .head .addr', 11.33], ['.sheet .head .org', letterhead ? 11.33 : 12], ['.sheet .head .contact', 11.33]],
        colour: at, weight: at, emphasis: at, family: at,
      };
    }
    case 'reportTitle': {
      const at = ['.sheet .doctitle'];
      return { sizes: [['.sheet .doctitle', 12]], colour: at, weight: at, emphasis: at, family: at };
    }
    case 'examHeading': {
      const at = ['.sheet .exam'];
      return { sizes: [['.sheet .exam', 16]], colour: at, weight: at, emphasis: at, family: at };
    }
    case 'patient': {
      const values = ['.sheet .identity .name', '.sheet .identity .agesex', '.sheet .identity .kv strong'];
      return {
        sizes: [['.sheet .identity .kv strong', 12], ['.sheet .identity .name', 15.33], ['.sheet .identity .agesex', 12.67],
          ['.sheet .identity .kv span', 10], ['.sheet .identity .byhand', 9.33]],
        colour: values, weight: values, emphasis: values, family: ['.sheet .identity'],
      };
    }
    case 'results':
      return {
        sizes: [['.sheet table.results td', 12.67], ['.sheet.dense table.results td', 12], ['.sheet table.results th', 10.67],
          ['.sheet table.results td.c-parameter .sub', 10], ['.sheet table.results td.c-reference .pop', 10]],
        colour: [UNFLAGGED_CELL], weight: [UNFLAGGED_CELL], emphasis: ['.sheet table.results td'],
        family: ['.sheet table.results th', '.sheet table.results td'],
      };
    case 'remarks':
      return {
        sizes: [['.sheet .remark p', 12], ['.sheet .remark h4', 10.67]],
        colour: ['.sheet .remark p'], weight: ['.sheet .remark p'], emphasis: ['.sheet .remark p'], family: ['.sheet .remark'],
      };
    case 'signature':
      return {
        sizes: [['.sheet .sig-name', 12.67], ['.sheet .sig-role', 11.33], ['.sheet .sig-when', 10.67], ['.sheet .sig-caption', 10.67]],
        // "Not authorised" keeps its own muted look, whatever the signer's style.
        colour: ['.sheet .sig:not(.unsigned) .sig-name', '.sheet .sig-role'],
        weight: ['.sheet .sig:not(.unsigned) .sig-name'],
        emphasis: ['.sheet .sig-name', '.sheet .sig-role'], family: ['.sheet .sig'],
      };
    case 'footer':
      return {
        sizes: [['.sheet .foot', 10.67]],
        colour: ['.sheet .foot', '.sheet .foot .provenance', '.sheet .foot .delivery', '.sheet .foot .pageno'],
        weight: ['.sheet .foot'], emphasis: ['.sheet .foot'], family: ['.sheet .foot'],
      };
  }
}

/** The typeface, size, colour and emphasis set for each part. */
function textCss(template: ReportTemplate): string {
  const rules: string[] = [];
  for (const part of Object.keys(template.textStyles) as TextPart[]) {
    const style = template.textStyles[part];
    const at = textTargets(part, template);
    const stack = TEXT_FONTS.find(font => font.key === style.font)?.stack;
    if (stack) rules.push(`${at.family.join(', ')} { font-family: ${stack}; }`);
    if (style.size != null) {
      const scale = pointsToPx(style.size) / at.sizes[0][1];
      for (const [selector, standard] of at.sizes) rules.push(`${selector} { font-size: ${round(standard * scale)}px; }`);
      if (part === 'patient') {
        rules.push(`.sheet .identity .kv span, .sheet .identity .kv strong { line-height: ${round(17 * scale)}px; }`);
      }
    }
    if (style.colour) rules.push(`${at.colour.join(', ')} { color: ${style.colour}; }`);
    if (style.bold != null && style.bold !== textDefaults(part, template).bold) {
      rules.push(`${at.weight.join(', ')} { font-weight: ${style.bold ? 700 : 400}; }`);
    }
    if (style.italic) rules.push(`${at.emphasis.join(', ')} { font-style: italic; }`);
    if (style.underline) rules.push(`${at.emphasis.join(', ')} { text-decoration: underline; }`);
  }
  return rules.join('\n');
}

/** Where the parts that can be aligned are set, and the size of each picture. */
function layoutCss(template: ReportTemplate): string {
  const { align, sizes, columnWidths, columnAlign, spacing } = template.layout;
  const rules: string[] = [];
  for (const column of REPORT_COLUMNS) {
    if (columnWidths[column] != null) rules.push(`.sheet table.results .c-${column} { width: ${columnWidths[column]}mm; }`);
    if (columnAlign[column] !== DEFAULT_COLUMN_ALIGNMENT[column]) {
      rules.push(`.sheet table.results .c-${column} { text-align: ${columnAlign[column]}; }`);
    }
  }
  if (spacing.row != null) {
    rules.push(`.sheet table.results.results td { padding-top: ${round(spacing.row / 2)}mm; padding-bottom: ${round(spacing.row / 2)}mm; }`);
  }
  if (spacing.column != null) {
    rules.push(`.sheet table.results.results th, .sheet table.results.results td { padding-left: ${round(spacing.column / 2)}mm; padding-right: ${round(spacing.column / 2)}mm; }`);
  }
  const flex = { left: 'flex-start', center: 'center', right: 'flex-end' } as const;

  if (align.title !== 'center') rules.push(`.sheet .doctitle { text-align: ${align.title}; }`);
  if (align.examination !== 'center') {
    rules.push(`.sheet .titlebar { text-align: ${align.examination}; }`);
    rules.push(`.sheet .facts { justify-content: ${flex[align.examination]}; }`);
  }
  if (align.disclaimer !== 'left') rules.push(`.sheet .disclaimer { text-align: ${align.disclaimer}; }`);
  // The words sit where they are set, with the rule running to the other side.
  if (align.end === 'left') rules.push('.sheet .end::before { display: none; }');
  if (align.end === 'right') rules.push('.sheet .end::after { display: none; }');
  if (align.signature !== 'right') rules.push(`.sheet .sign { justify-content: ${flex[align.signature]}; }`);

  if (sizes.crest != null) {
    const mm = sizes.crest;
    rules.push(`.sheet .head .crest img { max-width: ${mm}mm; max-height: ${mm}mm; }`);
    rules.push(`.sheet .head.letterhead .crest img { height: ${mm}mm; max-height: none; max-width: ${round(mm * 32 / 21)}mm; }`);
    rules.push(`.sheet .head:not(.no-crest):not(.letterhead):not(.minimal):not(.left):not(.banded) { grid-template-columns: ${round(mm + 0.5)}mm minmax(0, 1fr) ${round(mm + 0.5)}mm; }`);
    rules.push(`.sheet .head.left:not(.no-crest), .sheet .head.banded:not(.no-crest) { grid-template-columns: ${round(mm + 0.5)}mm minmax(0, 1fr); }`);
  }
  if (sizes.barcode != null) rules.push(`.sheet .identity .barcode img { height: ${sizes.barcode}mm; }`);
  if (sizes.qr != null) {
    rules.push(`.sheet .identity .qr img { width: ${sizes.qr}mm; height: ${sizes.qr}mm; }`);
  }
  if (sizes.graphs != null) rules.push(`.sheet .results-area.with-graphs { grid-template-columns: minmax(0, 1fr) ${sizes.graphs}%; }`);
  if (sizes.signature != null) {
    const mm = sizes.signature;
    rules.push(`.sheet .sig { width: ${round(Math.max(64, mm * 4 + 12))}mm; }`);
    rules.push(`.sheet .sig-space { height: ${round(mm + 1)}mm; }`);
    rules.push(`.sheet .sig-space img { max-height: ${mm}mm; max-width: ${round(mm * 4)}mm; }`);
  }
  return rules.join('\n');
}

function styles(template: ReportTemplate): string {
  const box = pageBox(template);
  const { margins, alternate } = box;
  const accent = template.accentColour;
  const row = (density: ReportTemplate['density']) => round(spacingDefault('row', density) / 2);
  const between = round(spacingDefault('column', template.density) / 2);
  const onPaper = (paper: PageBox, suffix: string) => `.sheet { width: ${paper.widthMm}mm; min-height: ${paper.heightMm}mm; }
  .page { zoom: var(--fit${suffix}, 1); --closer: var(--rows${suffix}, 1); min-height: calc(${paper.contentMm}mm / var(--fit${suffix}, 1)); }`;
  /*
   * A page that insisted on A4 was shrunk and centred by a printer holding
   * Letter. Left open between the two, it is laid out on the paper the print
   * dialog holds, by the rules for each further down.
   */
  return `@page { size: ${alternate ? 'auto' : template.paper}; margin: 0; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; padding: 0; background: #e9edf3; color: ${template.textColour};
  font-family: ${fontStack(template.font)}; font-size: 12px; line-height: 1.35; }
.toolbar { background: #eef3fb; border-bottom: 1px solid #c9d8ef; padding: 9px 14px; display: flex; gap: 12px; align-items: center; font-size: 12px; font-family: Arial, sans-serif; }
.toolbar button { font: inherit; padding: 6px 16px; border: 1px solid ${accent}; background: ${accent}; color: #fff; border-radius: 4px; cursor: pointer; }
.toolbar span { color: #44506a; }

/* One examination to a sheet, each sheet one page. */
${onPaper(box, '')}
.sheet { position: relative; background: #fff; margin: 14px auto;
  padding: ${margins.top}mm ${margins.right}mm ${margins.bottom}mm ${margins.left}mm;
  box-shadow: 0 2px 14px rgba(16, 28, 54, 0.14); overflow: hidden; }
.page { position: relative; display: flex; flex-direction: column; }
.page > .grow { flex: 1 1 auto; min-height: 6px; }
.page > * { position: relative; }
.watermark { position: absolute !important; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 68px; font-weight: 700; color: ${accent}; opacity: 0.07; transform: rotate(-26deg);
  letter-spacing: 0.08em; pointer-events: none; z-index: 0; }
.crestmark { position: absolute !important; left: 0; right: 0; top: 36%; display: flex; justify-content: center;
  pointer-events: none; z-index: 0; }
.crestmark img { width: 92mm; max-height: 92mm; object-fit: contain; opacity: 0.055; }

/* The letterhead. */
.head { display: grid; grid-template-columns: 66px minmax(0, 1fr) 66px; align-items: center; gap: 12px;
  padding-bottom: 8px; border-bottom: 2px solid ${accent}; }
.head .crest img { max-width: 64px; max-height: 64px; object-fit: contain; display: block; }
.head .titles { grid-column: 2; text-align: center; }
.head.no-crest { grid-template-columns: minmax(0, 1fr); }
.head.no-crest .titles { grid-column: 1; }
.head .org { font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${accent}; }
.head .fac { font-size: 17.33px; font-weight: 700; line-height: 1.25; }
.head .addr { font-size: 11.33px; color: #374151; }
.head.centred .titles { font-family: "Times New Roman", Times, Georgia, serif; }
.head.centred .fac, .head.centred .org { text-transform: uppercase; letter-spacing: 0.04em; }
.head.left { grid-template-columns: 66px minmax(0, 1fr); }
.head.left .titles, .head.left.no-crest .titles { text-align: left; }
.head.banded { border-bottom: 0; grid-template-columns: 66px minmax(0, 1fr); }
.head.banded .titles { background: ${accent}; color: #fff; padding: 8px 12px; border-radius: 4px; }
.head.banded .org, .head.banded .fac, .head.banded .addr { color: #fff; }
.head.minimal { grid-template-columns: minmax(0, 1fr); border-bottom-width: 1px; }
.head.minimal .titles { grid-column: 1; text-align: left; }

/* Letterhead: the crest and the laboratory's name on the left, its contacts on
   the right, a band of the laboratory's colour beneath. */
.head.letterhead { grid-template-columns: auto minmax(0, 1fr) auto; gap: 14px; padding-bottom: 9px;
  border-bottom: 3.5px solid ${accent}; }
.head.letterhead.no-crest { grid-template-columns: minmax(0, 1fr) auto; }
.head.letterhead .crest img { height: 21mm; width: auto; max-width: 32mm; }
.head.letterhead .titles { grid-column: auto; text-align: left; }
.head.letterhead .fac { font-size: 21.33px; line-height: 1.15; color: ${accent}; letter-spacing: 0.005em; }
.head.letterhead .org { margin-top: 2px; font-size: 11.33px; color: #374151; }
.head.letterhead .addr { margin-top: 1px; font-size: 11.33px; }
.head.letterhead .contact { font-size: 11.33px; color: #374151; text-align: right; line-height: 1.4; white-space: nowrap; }

.doctitle { margin: 6px 0 5px; text-align: center; font-size: 12px; font-weight: 700; letter-spacing: 0.1em;
  text-transform: uppercase; color: #374151; }

/* Who the result belongs to, what was asked for, and when. */
.identity { display: flex; flex-wrap: wrap; gap: 6px 0; overflow: hidden;
  border: 1px solid #c7cdd6; border-radius: 4px; padding: 7px 10px; }
/* Each part takes the width its own text needs and the spare room is shared
   between them. Where larger text leaves too little, a part moves to a line of
   its own, so nothing is ever printed over anything else. The rule of the
   first part on a line falls outside the box and is not seen. */
.identity .col { flex: 1 1 auto; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 1.5px 8px; align-content: start;
  min-width: 0; max-width: 100%; margin-left: -11px; padding: 0 12px 0 10px; border-left: 1px solid #d4dae4; }
.identity .col.who { flex: 1.3 1 52mm; }
.identity.control .col { flex: 1 1 40%; }
.identity .col > .name, .identity .col > .agesex, .identity .col > .barcode { grid-column: 1 / -1; }
.identity .name { font-size: 15.33px; font-weight: 700; line-height: 1.2; color: #111827; overflow-wrap: anywhere; }
.identity .agesex { font-size: 12.67px; font-weight: 600; color: #1f2937; margin-bottom: 1px; }
.identity .kv { display: contents; }
.identity .kv span { font-size: 10px; line-height: 17px; color: #4b5563; white-space: nowrap; }
.identity .kv strong { font-size: 12px; line-height: 17px; font-weight: 600; color: #111827; max-width: 58mm; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.identity .dates .kv strong { white-space: nowrap; }
.identity .barcode img { height: 8.5mm; max-width: 100%; display: block; object-fit: contain; object-position: left center; }
.identity .barcode { margin-bottom: 1px; }
.identity .qr { flex: 0 0 auto; display: flex; align-items: center; justify-content: flex-end; margin-left: -1px; border-left: 1px solid #d4dae4; padding-left: 9px; }
.identity .qr img { width: 17mm; height: 17mm; display: block; }
.byhand { margin-left: 5px; font-style: normal; font-weight: 400; font-size: 9.33px; color: #92400e;
  border: 1px solid #d99a5b; border-radius: 3px; padding: 0 3px; white-space: nowrap; vertical-align: 1px; }

/* The examination. */
.titlebar { margin: 8px 0 5px; text-align: center; }
.exam { margin: 0; font-size: 16px; line-height: 1.2; font-weight: 700; color: ${accent}; letter-spacing: 0.02em; text-transform: uppercase; }
.facts { margin-top: 2px; display: flex; justify-content: center; flex-wrap: wrap; gap: 2px 16px; font-size: 11.33px; color: #1f2937; }
.facts b { font-weight: 400; color: #4b5563; margin-right: 3px; }
${template.font === 'mixed' ? `.head .titles, .exam, .doctitle, table.results th { font-family: "Times New Roman", Times, Georgia, serif; }` : ''}
${template.font === 'mono-values' ? `.c-result, .c-reference, .c-unit { font-family: ui-monospace, "Courier New", monospace; }` : ''}

/* The results, with the analyser's graphs beside them where it drew any. */
.results-area { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0 14px; align-items: start; }
.results-area.with-graphs { grid-template-columns: minmax(0, 1fr) 43%; }
.table-col { min-width: 0; }
/* The width of each column is worked out with the table, from what it holds. */
table.results { width: 100%; border-collapse: collapse; }
table.results thead tr { background: ${accent}; }
table.results th { font-size: 10.67px; color: #fff; background: ${accent}; padding: 1mm ${between}mm; font-weight: 700; white-space: nowrap; }
table.results td { padding: calc(${row('comfortable')}mm * var(--closer, 1)) ${between}mm; border-bottom: 1px solid #d8dde5; vertical-align: top; font-size: 12.67px; line-height: 1.25; }
.sheet.dense table.results td { padding-top: calc(${row('compact')}mm * var(--closer, 1)); padding-bottom: calc(${row('compact')}mm * var(--closer, 1)); font-size: 12px; }
.sheet.dense table.results th { padding-top: 0.8mm; padding-bottom: 0.8mm; }
table.results tr:last-child td { border-bottom: 1px solid #6b7280; }
${REPORT_COLUMNS.map(column => `.c-${column} { text-align: ${DEFAULT_COLUMN_ALIGNMENT[column]}; }`).join('\n')}
.c-result, .c-flag, .c-unit, .c-reference .range { font-variant-numeric: tabular-nums; white-space: nowrap; }
td.c-result { font-weight: 600; }
td.c-flag { font-weight: 700; }
td.c-flag.t-none { font-weight: 400; color: #4b5563; }
td.c-unit, td.c-reference, td.c-method { color: #1f2937; }
td.c-reference .pop { display: block; font-size: 10px; color: #4b5563; }
td.c-parameter { font-weight: 600; }
/* The line beneath a name runs on under the result, which has nothing there, so a long method does not widen the column. */
td.c-parameter .sub { display: block; width: 0; min-width: 100%; white-space: nowrap; font-weight: 400; font-size: 10px; line-height: 1.2; color: #4b5563; }
td.c-parameter .sub.long { white-space: normal; }
td.t-high, td.t-critical { color: #b91c1c; font-weight: 700; }
td.t-low { color: #1d4ed8; font-weight: 700; }
td.t-abnormal { color: #b45309; font-weight: 700; }
.none { color: #6b7280; font-weight: 400; }
.empty { font-size: 12px; color: #374151; padding: 10px 0; }
.notes { margin-top: 5px; display: flex; flex-direction: column; gap: 2px; }
.legend { margin: 0; font-size: 10.67px; color: #374151; display: flex; gap: 4px 14px; flex-wrap: wrap; }
.legend b { color: ${accent}; margin-right: 3px; }
.withheld { margin: 0; font-size: 10.67px; color: #374151; line-height: 1.4; }
.withheld b { color: #1f2937; }

/* The analyser's graphs: a frame each, labelled as its own printout labels them. */
.graphs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.graphs.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.graphs figure { margin: 0; border: 1px solid #c7cdd6; border-radius: 3px; background: #fff;
  overflow: hidden; break-inside: avoid; }
.graphs figcaption { padding: 1px 5px; font-size: 10px; font-weight: 700; color: #1f2937;
  border-bottom: 1px solid #e5e7eb; background: #f8fafc; }
.graphs .pic { display: block; width: 100%; aspect-ratio: 1 / 0.8; object-fit: contain; }

/* What the analyser suspected, as its own printout groups it. */
.messages { margin-top: 8px; padding-top: 5px; border-top: 1px solid #d1d5db; display: flex; gap: 6px 20px; flex-wrap: wrap; align-items: flex-start; }
.ipm { min-width: 150px; flex: 1 1 150px; }
.ipm h5 { margin: 0 0 2px; font-size: 10.67px; color: ${accent}; }
.ipm ul { margin: 0; padding-left: 16px; font-size: 12px; }
.ipm li { margin: 0 0 1px; }

/* The interpretation and the comment. */
.remarks { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.remarks + .remarks { margin-top: 6px; }
/* A part moved away from the one it normally follows keeps its distance from its new neighbour. */
.page > :not(.doctitle) + .identity { margin-top: 8px; }
.page > :not(.titlebar) + .results-area { margin-top: 8px; }
.remark { border-left: 2.5px solid ${accent}; padding: 1px 0 1px 9px; }
.remark h4 { margin: 0 0 1px; font-size: 10.67px; color: ${accent}; }
.remark p { margin: 0; font-size: 12px; color: #1f2937; white-space: pre-line; line-height: 1.38; }
.disclaimer { margin: 8px 0 0; font-size: 10.67px; color: #374151; }

.end { margin: 8px 0 0; display: flex; align-items: center; gap: 10px; font-size: 10.67px; font-weight: 700; color: #4b5563; }
.end::before, .end::after { content: ''; flex: 1 1 auto; border-top: 1px solid #d1d5db; }

/* Who released the report. */
.sign { display: flex; justify-content: flex-end; margin-top: 8px; }
.sig { width: 64mm; text-align: center; }
.sig-caption { font-size: 10.67px; color: #4b5563; }
.sig-space { height: 14mm; display: flex; align-items: flex-end; justify-content: center; border-bottom: 1px solid #374151; }
.sig-space img { max-height: 13mm; max-width: 52mm; object-fit: contain; display: block; }
.sig-name { margin-top: 3px; font-size: 12.67px; font-weight: 700; color: #111827; }
.sig-role { font-size: 11.33px; color: #1f2937; }
.sig-when { font-size: 10.67px; color: #4b5563; font-variant-numeric: tabular-nums; }
.sig.unsigned .sig-name { font-weight: 600; color: #4b5563; }

.foot { margin-top: 8px; border-top: 1px solid #9ca3af; padding-top: 4px; font-size: 10.67px; line-height: 1.3; color: #374151; }
.foot-row { display: flex; justify-content: space-between; gap: 12px; }
.pageno { font-weight: 700; white-space: nowrap; color: #111827; }
.provenance { margin-top: 2px; display: flex; justify-content: space-between; gap: 12px; color: #4b5563; }
.delivery { margin-top: 2px; color: #4b5563; }
.sheet.style-letterhead .foot { border-bottom: 3.5px solid ${accent}; padding-bottom: 4px; }

/* As set under Design: the layout, then the text styles. */
${layoutCss(template)}
${textCss(template)}

@media print {
  body { background: #fff; }
  .toolbar { display: none; }
  .sheet { margin: 0; box-shadow: none; break-after: page; page-break-after: always; }
  .sheet:last-of-type { break-after: auto; page-break-after: auto; }
}
${alternate ? `/* Printed on the other of A4 and Letter, the page lays itself out on that paper. */
@media print and (${alternate.heightMm < box.heightMm ? 'max' : 'min'}-height: ${round((alternate.heightMm + box.heightMm) / 2)}mm) {
  ${onPaper(alternate, '-alternate')}
}` : ''}
/* While the pages are being measured. */
.measuring .page { min-height: 0; }
.measuring .page > .grow { min-height: 6px; }
${alternate ? `.on-alternate .sheet { width: ${alternate.widthMm}mm; }
.on-alternate .page { zoom: var(--fit-alternate, 1); --closer: var(--rows-alternate, 1); }` : ''}`;
}

/**
 * Keep each examination to one sheet of paper, and to a second only when it
 * cannot be read on one.
 *
 * Each page is measured as drawn. Where it runs over, the rows of the results
 * are brought closer together, and then the whole page is drawn smaller, down to the smallest size at which the results can still be read; scaling
 * changes where lines wrap, so a page is measured again at each scale tried
 * and the largest that fits is kept. Only an examination too long even for
 * that continues on another page, which carries the same headings, and the
 * first page is filled before anything moves to the second.
 *
 * The scale is worked out for the paper the design names and, for A4 and
 * Letter, for the other of the two, because the paper in the printer is not
 * known until it prints. The page rules above choose between them.
 *
 * Run when the page loads and again just before it prints, so the measurement
 * is of the page actually printed.
 */
const fitScript = (template: ReportTemplate) => {
  const box = pageBox(template);
  const settings = {
    room: box.contentMm, alternate: box.alternate?.contentMm ?? null, smallest: smallestScale(template),
    // How close the rows may come before the page is drawn smaller. A spacing the laboratory set is kept.
    closest: template.layout.spacing.row == null ? 0.3 : 1,
  };
  return `(function () {
  var SET = ${JSON.stringify(settings)};
  var MM = 96 / 25.4;
  var root = document.documentElement;

  /* The largest value of one setting at which the page still fits, or 0 where even the least does not. */
  function largest(page, name, least, room) {
    function height(value) {
      page.style.setProperty(name, String(value));
      return page.getBoundingClientRect().height;
    }
    var natural = height(1);
    if (natural <= room) return 1;
    if (height(least) > room) return 0;
    var fits = least, over = 1, value = Math.max(least, Math.min(0.999, room / natural));
    for (var step = 0; step < 9; step += 1) {
      if (height(value) <= room) fits = value; else over = value;
      value = (fits + over) / 2;
    }
    fits = Math.floor(fits * 1000) / 1000;
    page.style.setProperty(name, String(fits));
    return fits;
  }

  /* The rows are brought closer first, and the page drawn smaller only when that is not enough. */
  function scaleOf(page, suffix, room, smallest) {
    page.style.setProperty('--fit' + suffix, '1');
    if (SET.closest < 1 && largest(page, '--rows' + suffix, SET.closest, room)) return 1;
    if (SET.closest < 1) page.style.setProperty('--rows' + suffix, String(SET.closest));
    return largest(page, '--fit' + suffix, smallest, room);
  }

  function strip(sheet, selector) {
    var found = sheet.querySelectorAll(selector);
    for (var i = 0; i < found.length; i += 1) found[i].remove();
  }

  /* Move what does not fit to a page of its own, under the same headings. */
  function carryOver(sheet, room) {
    var rows = sheet.querySelectorAll('table.results tbody tr');
    if (rows.length < 2) return null;
    var next = sheet.cloneNode(true);
    strip(sheet, '.messages, .remarks, .withheld, .end');
    strip(next, '.graphs');
    var area = next.querySelector('.results-area');
    if (area) area.classList.remove('with-graphs');
    var page = sheet.querySelector('.page');
    // Filled at a size a little under the design's own, so the examination takes the fewest pages.
    page.style.setProperty('--fit', String(Math.min(1, Math.max(SET.smallest, 0.85))));
    var body = sheet.querySelector('table.results tbody');
    var kept = rows.length;
    var tall = page.getBoundingClientRect().height;
    while (kept > 1 && tall > room) {
      kept -= 1; body.removeChild(rows[kept]);
      var now = page.getBoundingClientRect().height;
      // The graphs beside the results are the taller: moving results on frees nothing more.
      if (now >= tall) { body.appendChild(rows[kept]); kept += 1; break; }
      tall = now;
    }
    // Everything fitted once the remarks moved on: the next page still carries a result above them.
    if (kept === rows.length) { kept -= 1; body.removeChild(rows[kept]); }
    var moved = next.querySelectorAll('table.results tbody tr');
    for (var i = 0; i < kept; i += 1) moved[i].remove();
    sheet.parentNode.insertBefore(next, sheet.nextSibling);
    return next;
  }

  function number() {
    var sheets = document.querySelectorAll('.sheet');
    var totals = {}, at = {};
    for (var i = 0; i < sheets.length; i += 1) totals[sheets[i].dataset.report] = (totals[sheets[i].dataset.report] || 0) + 1;
    for (var j = 0; j < sheets.length; j += 1) {
      var report = sheets[j].dataset.report;
      at[report] = (at[report] || 0) + 1;
      var label = sheets[j].querySelector('.pageno');
      if (label) label.textContent = 'Page ' + at[report] + ' of ' + totals[report];
    }
    var count = document.querySelector('[data-pages]');
    if (count) count.textContent = sheets.length + (sheets.length === 1 ? ' page' : ' pages');
  }

  function fit() {
    root.classList.add('measuring');
    var sheets = Array.prototype.slice.call(document.querySelectorAll('.sheet'));
    for (var i = 0; i < sheets.length && i < 400; i += 1) {
      var sheet = sheets[i];
      var page = sheet.querySelector('.page');
      if (!page) continue;
      if (!scaleOf(page, '', SET.room * MM, SET.smallest)) {
        var next = carryOver(sheet, SET.room * MM);
        if (next) sheets.splice(i + 1, 0, next);
        if (!scaleOf(page, '', SET.room * MM, SET.smallest)) page.style.setProperty('--fit', String(SET.smallest));
      }
    }
    if (SET.alternate) {
      root.classList.add('on-alternate');
      for (var k = 0; k < sheets.length; k += 1) {
        var other = sheets[k].querySelector('.page');
        // The paper is not the one designed for, so it may be drawn a little smaller still before it is cut.
        if (other && !scaleOf(other, '-alternate', SET.alternate * MM, SET.smallest * 0.85)) {
          other.style.setProperty('--fit-alternate', String(SET.smallest * 0.85));
        }
      }
      root.classList.remove('on-alternate');
    }
    root.classList.remove('measuring');
    number();
  }
  fit();
  window.addEventListener('load', fit);
  window.addEventListener('beforeprint', fit);
})();`;
};

export interface RenderOptions {
  autoprint?: boolean;
  /** Draw the browser toolbar above the sheet. Off for Word, on for the screen. */
  toolbar?: boolean;
  printedBy?: string | null;
  /** Carry the script that keeps each page to one sheet. Off for Word, which runs none. */
  script?: boolean;
}

/** One or many reports as a complete HTML document. */
export function renderReportDocument(reports: ReportData[], template: ReportTemplate, options: RenderOptions = {}): string {
  const title = reports.length === 1
    ? `${titleOf(reports[0], template)}${reports[0].sampleId ? ` — ${reports[0].sampleId}` : ''}`
    : `Laboratory reports (${reports.length})`;
  const pages = reports.reduce((sum, report) => sum + report.sections.length, 0);
  const toolbar = options.toolbar === false ? '' : `<div class="toolbar">
  <button onclick="window.print()">Print / Save as PDF</button>
  <span>${esc(reports.length)} report${reports.length === 1 ? '' : 's'}, <span data-pages>${esc(pages)} page${pages === 1 ? '' : 's'}</span>${options.printedBy ? ` · prepared by ${esc(options.printedBy)}` : ''}</span>
</div>`;
  const issued = nowStamp();

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<style>${styles(template)}</style>
</head><body>
${toolbar}
${reports.map(report => renderReportPage(report, template, { issued, printedBy: options.printedBy ?? null })).join('\n')}
${options.script === false ? '' : `<script>${fitScript(template)}</script>`}
${options.autoprint ? '<script>window.addEventListener("load", () => setTimeout(() => window.print(), 350));</script>' : ''}
</body></html>`;
}

/* ============================================================================
   The same report as a workbook
   ========================================================================= */
export const REPORT_HEADERS = [
  'Sample', 'Patient ID', 'Patient', 'Sex', 'Age', 'Ward', 'Doctor',
  'Analyser', 'Run at', 'Received at', 'Kind',
  'Parameter', 'Code', 'Result', 'Unit', 'Flag', 'Reference low', 'Reference high',
] as const;

export function reportRows(reports: ReportData[]): unknown[][] {
  const rows: unknown[][] = [];
  for (const report of reports) {
    const d = report.demographics;
    const lead = [
      report.sampleId ?? '', d.patientId ?? '', d.patientName ?? '', d.sex ?? '', d.age ?? '',
      d.ward ?? '', d.doctor ?? '',
      report.instrumentName ?? report.equipmentName ?? report.linkName ?? '',
      stamp(report.runAt), stamp(report.receivedAt), report.kind,
    ];
    if (!report.parameters.length) { rows.push([...lead, '', '', '', '', '', '', '']); continue; }
    for (const parameter of report.parameters) {
      rows.push([...lead, parameter.analyte, parameter.code, parameter.value,
        parameter.unit ?? '', parameter.flag ?? '', parameter.referenceLow ?? '', parameter.referenceHigh ?? '']);
    }
  }
  return rows;
}

/** A filename a person can find again: the sample, then the day. */
export function reportFilename(reports: ReportData[], extension: string): string {
  if (reports.length === 1) {
    const sample = String(reports[0].sampleId ?? reports[0].id).replace(/[^\w.-]+/g, '_');
    return `Lab_report_${sample}_${dayOf(reports[0].receivedAt)}.${extension}`;
  }
  return `Lab_reports_${reports.length}_${new Date().toISOString().slice(0, 10)}.${extension}`;
}
