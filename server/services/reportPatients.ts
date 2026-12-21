/**
 * Patient details entered by hand, kept with the result.
 *
 * Where the patient register, the result page and the analyser between them
 * did not say who a sample belongs to, how old they are or their sex, a person
 * supplies it. What they type is kept against that one transmission, so every
 * later print and fill uses it, and each report marks it as entered by hand
 * and by whom. Nothing read from elsewhere is copied here: the record holds
 * what a person said and nothing the system worked out for itself.
 */
import { mergePatient, readSex, type DemographicInput, type PatientContext } from '../../shared/constants/patientContext.js';
import { parseAge } from '../../shared/constants/patientAge.js';
import {
  PATIENT_DETAIL_LABELS, REQUIRED_PATIENT_DETAILS, type PatientDetail,
} from '../../shared/constants/reportTests.js';
import type { Demographics } from './resultFiller/demographics.js';
import { withdrawRelease } from './reportRelease.js';

type DB = any;

export interface KeptDetails {
  patientId: string | null;
  patientName: string | null;
  sex: 'M' | 'F' | null;
  birthDate: string | null;
  /** As stated: '45 years', '11 months'. */
  age: string | null;
  /** The ward or clinic that sent the sample. */
  ward: string | null;
  /** The clinician who requested the examination. */
  doctor: string | null;
  /** When the sample was drawn: `2026-12-20 08:10`, or a date alone. */
  collectedAt: string | null;
  enteredBy: string | null;
  enteredAt: string | null;
}

const FIELDS = ['patientId', 'patientName', 'sex', 'birthDate', 'age'] as const;

/**
 * Details a report prints where somebody supplies them, and prints without.
 * Kept apart from the patient's details, so a form that edits only those
 * leaves these as they were.
 */
export const OPTIONAL_FIELDS = ['ward', 'doctor', 'collectedAt'] as const;
export type OptionalDetail = (typeof OPTIONAL_FIELDS)[number];

export function keptDetails(db: DB, messageId: number): KeptDetails | null {
  try {
    const row = db.prepare(`SELECT p.*, COALESCE(NULLIF(u.full_name, ''), u.username) AS by_name,
          COALESCE(NULLIF(v.full_name, ''), v.username) AS updated_name
        FROM rf_report_patients p
        LEFT JOIN users u ON u.id = p.entered_by
        LEFT JOIN users v ON v.id = p.updated_by
        WHERE p.instrument_message_id = ?`).get(messageId) as any;
    if (!row) return null;
    const kept: KeptDetails = {
      patientId: row.patient_id ?? null,
      patientName: row.patient_name ?? null,
      sex: row.sex === 'M' || row.sex === 'F' ? row.sex : null,
      birthDate: row.birth_date ?? null,
      age: row.age ?? null,
      ward: row.ward ?? null,
      doctor: row.doctor ?? null,
      collectedAt: row.collected_at ?? null,
      enteredBy: row.updated_name ?? row.by_name ?? null,
      enteredAt: row.updated_at ?? row.entered_at ?? null,
    };
    return [...FIELDS, ...OPTIONAL_FIELDS].some(field => kept[field]) ? kept : null;
  } catch { return null; }
}

/**
 * When the sample was drawn, as typed: a date, or a date and a time.
 * Returns the stored form, `2026-12-20 08:10`, or a reason it cannot be read.
 */
function collectionMoment(value: string | null): { at: string | null } | { error: string } {
  if (!value) return { at: null };
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(value);
  if (!match) return { error: 'Give the collection time as a date and, if known, a time.' };
  const [, day, hour, minute] = match;
  if (!Number.isFinite(Date.parse(`${day}T00:00:00Z`))) return { error: 'Give the collection time as a date and, if known, a time.' };
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59)) {
    return { error: 'Give the collection time as a date and, if known, a time.' };
  }
  const at = hour === undefined ? day : `${day} ${hour.padStart(2, '0')}:${minute}`;
  // A sample is not drawn tomorrow. A day of grace allows for clocks set a little ahead.
  if (Date.parse(`${day}T00:00:00Z`) > Date.now() + 86_400_000) return { error: 'The collection time is in the future.' };
  return { at };
}

/**
 * What a person typed, checked. An empty field means "not entered by hand".
 *
 * The ward, the requesting clinician and the collection time are replaced only
 * where the request names them, so a form that edits the patient alone leaves
 * them as they were.
 */
export function detailsPayload(body: any): { error: string } | { details: Omit<KeptDetails, 'enteredBy' | 'enteredAt'>; optional: OptionalDetail[] } {
  const text = (value: unknown, limit: number) => {
    const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
    return raw ? raw.slice(0, limit) : null;
  };

  const sexText = text(body?.sex, 12);
  const sex = sexText ? readSex(sexText) : null;
  if (sexText && !sex) return { error: 'Give the sex as Male or Female.' };

  const ageText = text(body?.age, 24);
  const age = ageText ? parseAge(ageText) : null;
  if (ageText && !age) return { error: 'Give the age as a number with its unit, such as 45 years or 11 months.' };

  const birthText = text(body?.birthDate, 10);
  if (birthText) {
    const born = Date.parse(`${birthText}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birthText) || !Number.isFinite(born)) {
      return { error: 'Give the date of birth as a date.' };
    }
    if (born > Date.now()) return { error: 'The date of birth is in the future.' };
  }

  const collected = collectionMoment(text(body?.collectedAt, 16));
  if ('error' in collected) return { error: collected.error };

  return {
    details: {
      patientId: text(body?.patientId, 60),
      patientName: text(body?.patientName, 120),
      sex,
      birthDate: birthText,
      age: age ? age.label : null,
      ward: text(body?.ward, 80),
      doctor: text(body?.doctor, 120),
      collectedAt: collected.at,
    },
    optional: OPTIONAL_FIELDS.filter(field => body != null && typeof body === 'object' && field in body),
  };
}

/**
 * Keep what a person entered for one transmission.
 *
 * The whole set is replaced: a field left empty is no longer held by hand, and
 * the report goes back to whatever the register, the page or the analyser
 * said. Returns what was held before and after, for the audit trail.
 */
export function saveKeptDetails(
  db: DB,
  messageId: number,
  given: Omit<KeptDetails, 'ward' | 'doctor' | 'collectedAt' | 'enteredBy' | 'enteredAt'>
    & Partial<Pick<KeptDetails, OptionalDetail>>,
  userId: number,
  optional: readonly OptionalDetail[] = [],
): { before: KeptDetails | null; after: KeptDetails | null } {
  const before = keptDetails(db, messageId);
  // An optional detail the request did not name stays as it was.
  const details = {
    ...given,
    ward: optional.includes('ward') ? given.ward ?? null : before?.ward ?? null,
    doctor: optional.includes('doctor') ? given.doctor ?? null : before?.doctor ?? null,
    collectedAt: optional.includes('collectedAt') ? given.collectedAt ?? null : before?.collectedAt ?? null,
  };
  const empty = [...FIELDS, ...OPTIONAL_FIELDS].every(field => !details[field]);
  if (empty) {
    db.prepare('DELETE FROM rf_report_patients WHERE instrument_message_id = ?').run(messageId);
    withdrawIfChanged(db, messageId, before, null, userId);
    return { before, after: null };
  }
  const existing = db.prepare('SELECT id FROM rf_report_patients WHERE instrument_message_id = ?').get(messageId) as any;
  if (existing) {
    db.prepare(`UPDATE rf_report_patients SET patient_id = ?, patient_name = ?, sex = ?, birth_date = ?, age = ?,
        ward = ?, doctor = ?, collected_at = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(details.patientId, details.patientName, details.sex, details.birthDate, details.age,
        details.ward, details.doctor, details.collectedAt, userId, existing.id);
  } else {
    db.prepare(`INSERT INTO rf_report_patients
        (instrument_message_id, patient_id, patient_name, sex, birth_date, age, ward, doctor, collected_at, entered_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(messageId, details.patientId, details.patientName, details.sex, details.birthDate, details.age,
        details.ward, details.doctor, details.collectedAt, userId);
  }
  const after = keptDetails(db, messageId);
  withdrawIfChanged(db, messageId, before, after, userId);
  return { before, after };
}

/**
 * An authorised report whose details change is no longer the report that was
 * signed, so its authorisation is withdrawn.
 */
function withdrawIfChanged(db: DB, messageId: number, before: KeptDetails | null, after: KeptDetails | null, userId: number): void {
  const changed = [...FIELDS, ...OPTIONAL_FIELDS].some(field => (before?.[field] ?? null) !== (after?.[field] ?? null));
  if (changed) withdrawRelease(db, messageId, userId, 'The patient\u2019s details were changed after the report was authorised.');
}

/**
 * Merge what a person typed now with what was kept before. What is typed now wins.
 */
export function manualFrom(kept: KeptDetails | null, typed?: DemographicInput | null): DemographicInput | null {
  const out: DemographicInput = {};
  for (const field of FIELDS) {
    const now = String((typed as any)?.[field] ?? '').trim();
    const held = (kept as any)?.[field];
    if (now) (out as any)[field] = now;
    else if (held) (out as any)[field] = held;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The patient, from every source, with what a person entered by hand first.
 *
 * One rule is added to the usual merge. A date of birth normally outranks a
 * stated age, because the age is then worked out at the specimen date. But an
 * age a person CORRECTED by hand is a statement that the date of birth on file
 * is wrong, so where an age was entered by hand without a date of birth, any
 * date of birth read from elsewhere is set aside and the age entered is used.
 * Without this the correction would be silently ignored.
 */
export function patientFrom(options: {
  analyser?: Demographics | DemographicInput | null;
  lis?: DemographicInput | null;
  manual?: DemographicInput | null;
  specimenDate?: string | null;
}): PatientContext {
  const manual = options.manual ?? null;
  const ageByHand = Boolean(String(manual?.age ?? '').trim()) && !String(manual?.birthDate ?? '').trim();
  const strip = (source: DemographicInput | Demographics | null | undefined): DemographicInput | null => {
    if (!source) return null;
    const input: DemographicInput = {
      patientId: (source as any).patientId ?? null,
      patientName: (source as any).patientName ?? null,
      firstName: (source as any).firstName ?? null,
      middleNames: (source as any).middleNames ?? null,
      lastName: (source as any).lastName ?? null,
      sex: (source as any).sex ?? null,
      birthDate: (source as any).birthDate ?? null,
      age: (source as any).age ?? null,
    };
    if (ageByHand) input.birthDate = null;
    return input;
  };
  const patient = mergePatient({
    lis: strip(options.lis),
    analyser: strip(options.analyser),
    manual,
    specimenDate: options.specimenDate ?? null,
  });
  if (ageByHand && (options.lis?.birthDate || (options.analyser as any)?.birthDate)) {
    patient.notes.push('The age was entered by hand, so the date of birth on file was not used.');
  }
  return patient;
}

/** The details a report will not be printed without, that nobody has supplied. */
export function missingDetails(patient: PatientContext): PatientDetail[] {
  return REQUIRED_PATIENT_DETAILS.filter(field => {
    if (field === 'age') return patient.age === null && !patient.ageDetail;
    if (field === 'sex') return patient.sex === null;
    return !String(patient[field] ?? '').trim();
  });
}

export function describeMissing(missing: PatientDetail[]): string {
  return missing.map(field => PATIENT_DETAIL_LABELS[field]).join(', ');
}
