/**
 * Who the patient is, assembled from everything that knows.
 *
 * ----------------------------------------------------------------------------
 * Why
 * ----------------------------------------------------------------------------
 * A derived result often needs the patient and not only the specimen. An
 * eGFR needs an age and a sex; a corrected calcium needs an albumin and
 * nothing else. The analyser frequently has neither: a BT1500 export carries
 * a name and a number and no date of birth at all, and a Sysmex is given
 * whatever the bench typed into it.
 *
 * The result-entry page has all of it, printed at the top, because the LIS
 * knows the patient. So the page is read as well, and the two are put
 * together here — one place, so the filler, the report and the calculations
 * cannot come to three different conclusions about the same person.
 *
 * ----------------------------------------------------------------------------
 * The rules
 * ----------------------------------------------------------------------------
 * THE LIS IS PREFERRED. It is the patient register; the analyser holds
 * whatever it was handed at the bench.
 *
 * A DISAGREEMENT IS NOT RESOLVED, IT IS REPORTED. Two sources differing on
 * sex or date of birth may mean the wrong patient, and picking the more
 * authoritative one would hide exactly the case worth seeing.
 *
 * AGE IS AT THE SPECIMEN, NOT TODAY. A result belongs to the day the sample
 * was taken. A LIS prints the age the patient is now, which for a sample
 * drawn months ago is a different number and, across a birthday that crosses
 * a paediatric band, a different reference interval.
 */

import { type Age, parseAge, ageAt, agesAgree } from './patientAge.js';

export type { Age } from './patientAge.js';

export type DemographicSource = 'lis' | 'analyser' | 'manual' | 'derived';

export interface PatientContext {
  patientId: string | null;
  patientName: string | null;
  /**
   * The name in parts.
   *
   * The panel used to show only what the analyser held, which for a BT1500 is
   * the first name alone. The register holds all of them and they are read
   * and shown, because half a name on a result is how two patients become
   * one.
   */
  firstName: string | null;
  middleNames: string | null;
  lastName: string | null;
  /** 'M' or 'F'. Anything else is carried as stated and not interpreted. */
  sex: 'M' | 'F' | null;
  /** ISO yyyy-mm-dd. */
  birthDate: string | null;
  /** Whole years at the specimen date, where that can be worked out. */
  age: number | null;
  /**
   * The same age as the register states it: 11 months, 36 weeks, 0 days.
   *
   * `age` above is whole years and is what an equation and an adult reference
   * interval want. It is 0 for every infant, which is correct and useless for
   * telling a newborn from a toddler, so the stated age is carried whole.
   */
  ageDetail: Age | null;
  /** Where each field came from. */
  sources: Partial<Record<keyof Omit<PatientContext, 'sources' | 'conflicts' | 'notes'>, DemographicSource>>;
  /** Fields two sources disagreed about. Nothing is chosen for these. */
  conflicts: Array<{ field: string; lis: string; analyser: string }>;
  notes: string[];
}

export const EMPTY_PATIENT: PatientContext = {
  patientId: null, patientName: null, firstName: null, middleNames: null, lastName: null,
  sex: null, birthDate: null, age: null, ageDetail: null,
  sources: {}, conflicts: [], notes: [],
};

/** What one source says. Every field optional; most sources have few. */
export interface DemographicInput {
  patientId?: string | null;
  patientName?: string | null;
  /** The name in parts, where the source gave enough to split it. */
  firstName?: string | null;
  middleNames?: string | null;
  lastName?: string | null;
  sex?: string | null;
  birthDate?: string | null;
  /**
   * The age as the source STATES it, unit and all: '22 Year(s)',
   * '11 Month(s)', '36 Week(s)'. Not a number of years — see patientAge.
   */
  age?: string | number | null;
}

/**
 * The specimen itself, as the result page records it.
 *
 * Read off the Sample Details table and carried with the patient because it
 * belongs to the same act: the barcode identifies the tube, and the
 * collection date and time are when the sample was drawn, which is the moment
 * the age and every reference interval belong to.
 */
export interface SpecimenDetails {
  sampleBarcode: string | null;
  sampleName: string | null;
  sampleStatus: string | null;
  collectionDate: string | null;
  collectionTime: string | null;
  collectionLocation: string | null;
}

export const EMPTY_SPECIMEN: SpecimenDetails = {
  sampleBarcode: null, sampleName: null, sampleStatus: null,
  collectionDate: null, collectionTime: null, collectionLocation: null,
};

function tidy(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * A full name in parts: first, any middle names, last.
 *
 * Nothing is reordered. A register that writes the family name first would be
 * mis-split by any rule, and guessing which convention a page follows is
 * worse than carrying the name as written.
 */
export function splitName(full: unknown): { firstName: string | null; middleNames: string | null; lastName: string | null } {
  const parts = tidy(full).split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: null, middleNames: null, lastName: null };
  return {
    firstName: parts[0],
    middleNames: parts.slice(1, -1).join(' ') || null,
    lastName: parts.length > 1 ? parts[parts.length - 1] : null,
  };
}

/** 'Male', 'M', 'female', 'F' — and nothing invented from anything else. */
export function readSex(value: unknown): 'M' | 'F' | null {
  const text = tidy(value).toUpperCase();
  if (!text) return null;
  if (/^M(ALE)?$/.test(text)) return 'M';
  if (/^F(EMALE)?$/.test(text)) return 'F';
  return null;
}

/**
 * A whole number of years out of '72', '66 Year(s)', '72 yrs' — and out of
 * '11 Month(s)' and '36 Week(s)', which are 0.
 *
 * The unit used to be optional here, so every age was read as years: an
 * eleven-month-old came back as 11 and was given an adult's reference
 * intervals. `parseAge` will not read a number without deciding what it
 * counts. Where the finer figure matters, read `ageDetail` instead.
 */
export function readAge(value: unknown): number | null {
  return parseAge(value)?.years ?? null;
}

/** The age exactly as the source states it, unit and all. */
export function readAgeDetail(value: unknown): Age | null {
  return parseAge(value);
}

/**
 * A date of birth, in whichever order the LIS writes it.
 *
 * `17-09-1984` can only be day first. `05-03-1960` cannot be told apart on its
 * own, so where the page ALSO states an age the two readings are tried and the
 * one that agrees is taken — which settles it from the page's own evidence
 * rather than from an assumption about the country. With no age to check
 * against, day-first is taken, since that is what every LIS seen here writes,
 * and the reading is noted as assumed.
 */
export function readBirthDate(value: unknown, statedAge?: number | null, on?: string | null):
{ date: string | null; assumed: boolean } {
  const text = tidy(value);
  if (!text) return { date: null, assumed: false };

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (iso) return { date: pad(iso[1], iso[2], iso[3]), assumed: false };

  const parts = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (!parts) return { date: null, assumed: false };
  const first = Number(parts[1]);
  const second = Number(parts[2]);
  const year = parts[3];

  if (first > 12 && second <= 12) return { date: pad(year, parts[2], parts[1]), assumed: false };
  if (second > 12 && first <= 12) return { date: pad(year, parts[1], parts[2]), assumed: false };

  const dayFirst = pad(year, parts[2], parts[1]);
  const monthFirst = pad(year, parts[1], parts[2]);
  if (Number.isInteger(statedAge as number)) {
    const a = ageOn(dayFirst, on);
    const b = ageOn(monthFirst, on);
    if (a === statedAge && b !== statedAge) return { date: dayFirst, assumed: false };
    if (b === statedAge && a !== statedAge) return { date: monthFirst, assumed: false };
  }
  return { date: dayFirst, assumed: dayFirst !== monthFirst };
}

function pad(year: string, month: string, day: string): string | null {
  const m = Number(month);
  const d = Number(day);
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Whole years between a birth date and a given day, or today. */
export function ageOn(birthDate: string | null, on?: string | null): number | null {
  if (!birthDate) return null;
  const born = Date.parse(`${birthDate}T00:00:00Z`);
  const at = on ? Date.parse(`${String(on).replace(' ', 'T').slice(0, 19)}Z`) : Date.now();
  if (!Number.isFinite(born) || !Number.isFinite(at) || at < born) return null;
  const b = new Date(born);
  const d = new Date(at);
  let years = d.getUTCFullYear() - b.getUTCFullYear();
  const before = d.getUTCMonth() < b.getUTCMonth()
    || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate());
  if (before) years--;
  return years >= 0 && years < 130 ? years : null;
}

/**
 * Put the sources together.
 *
 * `specimenDate` is when the sample was taken — the analyser's run time where
 * there is one. The age is worked out at that moment, because that is the age
 * the result belongs to.
 */
export function mergePatient(options: {
  lis?: DemographicInput | null;
  analyser?: DemographicInput | null;
  manual?: DemographicInput | null;
  specimenDate?: string | null;
}): PatientContext {
  const out: PatientContext = { ...EMPTY_PATIENT, sources: {}, conflicts: [], notes: [] };
  const lis = options.lis ?? {};
  const analyser = options.analyser ?? {};
  const manual = options.manual ?? {};
  const specimen = tidy(options.specimenDate) || null;

  /*
   * Order of preference: something a person typed in deliberately, then the
   * patient register, then whatever the analyser was handed.
   */
  const pick = <T>(field: keyof PatientContext, readers: Array<[DemographicSource, T | null]>): T | null => {
    for (const [source, value] of readers) {
      if (value !== null && value !== undefined && value !== '') {
        (out.sources as Record<string, DemographicSource>)[field as string] = source;
        return value;
      }
    }
    return null;
  };

  out.patientId = pick('patientId', [
    ['manual', tidy(manual.patientId) || null],
    ['lis', tidy(lis.patientId) || null],
    ['analyser', tidy(analyser.patientId) || null],
  ]);
  out.patientName = pick('patientName', [
    ['manual', tidy(manual.patientName) || null],
    ['lis', tidy(lis.patientName) || null],
    ['analyser', tidy(analyser.patientName) || null],
  ]);
  /*
   * The parts come from whichever source supplied the whole name, so a
   * register's 'AKUA BOATENG MENSAH' is never split across an analyser's
   * 'AKUA'. Where that source gave no parts, the whole name is split here.
   */
  const named = [manual, lis, analyser].find(source => tidy(source.patientName)) ?? {};
  const split = splitName(tidy(named.patientName));
  out.firstName = tidy(named.firstName) || split.firstName;
  out.middleNames = tidy(named.middleNames) || split.middleNames;
  out.lastName = tidy(named.lastName) || split.lastName;

  const lisSex = readSex(lis.sex);
  const analyserSex = readSex(analyser.sex);
  const manualSex = readSex(manual.sex);
  /*
   * The page is the patient's record. The analyser holds whatever was typed
   * at the bench, which is often a short form, often stale and sometimes
   * somebody else's.
   *
   * So where the two disagree the page is taken and the analyser's value is
   * IGNORED — not flagged. A warning beside a detail the system has already
   * decided correctly is noise on a panel whose whole purpose is speed, and
   * it was appearing on patients whose page said exactly the right thing.
   * The disagreement is still written down, as a note, because it belongs on
   * the record; it is simply not raised as a question.
   */
  if (lisSex && analyserSex && lisSex !== analyserSex) {
    out.notes.push(`The analyser was given the sex as ${analyserSex === 'F' ? 'Female' : 'Male'}; `
      + `the page says ${lisSex === 'F' ? 'Female' : 'Male'}. The page is used.`);
  }
  out.sex = pick('sex', [['manual', manualSex], ['lis', lisSex], ['analyser', analyserSex]]);

  const lisAgeDetail = parseAge(lis.age);
  const analyserAgeDetail = parseAge(analyser.age);
  const manualAgeDetail = parseAge(manual.age);
  const lisAge = lisAgeDetail?.years ?? null;
  const analyserAge = analyserAgeDetail?.years ?? null;
  /*
   * An age the analyser was given is kept and used — many are told the age at
   * the bench, and it is the only one there is when the register has no date
   * of birth. Where both state one and they differ, the register is taken.
   */
  if (lisAge !== null && analyserAge !== null && lisAge !== analyserAge) {
    out.notes.push(`The analyser was given an age of ${analyserAgeDetail?.label ?? analyserAge}; `
      + `the page says ${lisAgeDetail?.label ?? lisAge}. The page is used.`);
  }
  const lisBirth = readBirthDate(lis.birthDate, lisAge, specimen);
  const analyserBirth = readBirthDate(analyser.birthDate, analyserAge, specimen);
  const manualBirth = readBirthDate(manual.birthDate, readAge(manual.age), specimen);
  if (lisBirth.date && analyserBirth.date && lisBirth.date !== analyserBirth.date) {
    out.notes.push(`The analyser was given a date of birth of ${analyserBirth.date}; `
      + `the page says ${lisBirth.date}. The page is used.`);
  }
  /*
   * An analyser's date of birth is discarded where it disagrees with the age
   * the register states.
   *
   * This is the fault that put "0 yr" beside a twenty-one-year-old. The
   * analyser had been given a birth date nobody checked, the page's own date
   * had not been read, so the analyser's won — and because a date of birth
   * outranks a stated age below, it silently overrode the register's 21.
   *
   * The register is the patient's record; the analyser holds whatever was
   * typed at the bench. Where they contradict each other about how old
   * somebody is, the register is right.
   */
  const analyserBirthContradictsLis = Boolean(
    analyserBirth.date && !lisBirth.date && lisAgeDetail
    && !agesAgree(lisAgeDetail, ageAt(analyserBirth.date, specimen)),
  );
  if (analyserBirthContradictsLis) {
    out.notes.push(`The analyser's date of birth ${analyserBirth.date} gives an age the page contradicts `
      + `(the page says ${lisAgeDetail!.label}). The page is used.`);
  }
  if (lisBirth.assumed) {
    out.notes.push(`The date of birth ${tidy(lis.birthDate)} was read as day first. Nothing on the page settles the order.`);
  }
  out.birthDate = pick('birthDate', [
    ['manual', manualBirth.date],
    ['lis', lisBirth.date],
    ['analyser', analyserBirthContradictsLis ? null : analyserBirth.date],
  ]);

  /*
   * Age at the specimen, from the date of birth, in preference to any age a
   * source states. A LIS prints the age the patient is TODAY; a sample drawn
   * weeks ago belongs to the age they were then, and across a birthday that
   * is a different number and sometimes a different reference interval.
   */
  const computedDetail = ageAt(out.birthDate, specimen);
  const computed = computedDetail?.years ?? null;
  if (computedDetail !== null) {
    out.age = computedDetail.years;
    out.ageDetail = computedDetail;
    out.sources.age = 'derived';
    if (lisAge !== null && lisAge !== computed) {
      out.notes.push(`The page shows ${lisAge}; at the specimen date the patient was ${computed}. `
        + 'The specimen date is used.');
    }
    /*
     * A date of birth outranks any stated age, so an analyser's own figure is
     * not used here — but a real disagreement with it is worth saying, since
     * one of the two records belongs to somebody else. A year either way is
     * ordinary rounding and is passed over.
     */
    if (analyserAge !== null && Math.abs(analyserAge - computed) > 1) {
      out.notes.push(`The analyser was given an age of ${analyserAge}; the date of birth gives ${computed} `
        + 'at the specimen date. The date of birth is used.');
    }
  } else {
    /*
     * No date of birth anywhere. The stated age is taken, in the order a
     * stated age is worth trusting, and it is carried in the unit it was
     * stated in so that an infant stays an infant.
     */
    const stated = pick<Age>('age', [
      ['manual', manualAgeDetail], ['lis', lisAgeDetail], ['analyser', analyserAgeDetail],
    ]);
    out.ageDetail = stated;
    out.age = stated?.years ?? null;
    if (out.age !== null && !specimen) {
      out.notes.push('No date of birth, so the age is the one stated rather than the age at the specimen.');
    }
    if (stated && stated.unit !== 'year') {
      out.notes.push(`The page states the age as ${stated.label}, which is ${stated.years} whole year(s).`);
    }
  }
  return out;
}

/** Fields a calculation needs that this context does not have. */
export function missingFor(context: PatientContext, needs: string[]): string[] {
  const has: Record<string, boolean> = {
    age: context.age !== null,
    sex: context.sex !== null,
    birthDate: Boolean(context.birthDate),
  };
  return needs.filter(need => has[need] === false);
}
