/**
 * How old the patient is, in whatever the register chose to say it in.
 *
 * ----------------------------------------------------------------------------
 * Why this is not a number
 * ----------------------------------------------------------------------------
 * A laboratory information system writes an age in the unit that suits the
 * patient. An adult is "21 Year(s)". A baby is "11 Month(s)", "36 Week(s)" or
 * "0 Day(s)", because years would say nothing useful about either.
 *
 * Read as a bare number, those become 11, 36 and 0 YEARS — and an eleven-month
 * -old is then handed an adult's reference intervals and an adult's eGFR. The
 * unit is not decoration; it is half the value, and this module refuses to
 * read one without the other.
 *
 * ----------------------------------------------------------------------------
 * What counts as a unit
 * ----------------------------------------------------------------------------
 * Whatever the screen says. LHIMS writes "Year(s)", but the same field has
 * been seen as Years, YEARS, year(s), YEAR(S), yrs and yr, with and without a
 * space, and nothing is case-sensitive. A bare number carries no unit at all
 * and is taken as years, because that is what a page writes when it does not
 * expect to be asked — but it is recorded as assumed, so a caller can tell the
 * difference between a stated year and a guessed one.
 *
 * ----------------------------------------------------------------------------
 * The arithmetic
 * ----------------------------------------------------------------------------
 * 7 days to a week, 12 months to a year. A month is not a fixed number of days
 * — 28, 29, 30 or 31 — so months are held as months and converted to years by
 * division, never through a day count that would drift. Days and weeks ARE
 * fixed, and convert through days. The calendar is used wherever a date of
 * birth is known, because a real date beats any average.
 */

export type AgeUnit = 'year' | 'month' | 'week' | 'day';

export interface Age {
  /** As the register wrote it: 11 for '11 Month(s)'. */
  value: number;
  unit: AgeUnit;
  /** Whole years, which is what a reference interval and an equation want. */
  years: number;
  /** Whole months, for the intervals that are defined in them. */
  months: number;
  /** Days, where the unit makes that exact; null for years and months. */
  days: number | null;
  /** True when no unit was written and years were assumed. */
  assumedUnit: boolean;
  /** As it will be shown to a person: '11 months', '21 years'. */
  label: string;
}

const DAYS_IN_WEEK = 7;
const MONTHS_IN_YEAR = 12;

/*
 * Every spelling of every unit, longest first so 'years' is tried before 'y'
 * and 'mo' is never matched inside 'month'. '(s)' and a plain 's' are both
 * plural markers and neither changes the meaning.
 */
const UNIT_WORDS: Array<[AgeUnit, string[]]> = [
  ['year', ['years', 'year', 'yrs', 'yr', 'y']],
  ['month', ['months', 'month', 'mths', 'mth', 'mons', 'mon', 'mos', 'mo', 'm']],
  ['week', ['weeks', 'week', 'wks', 'wk', 'w']],
  ['day', ['days', 'day', 'dys', 'dy', 'd']],
];

/** The unit a word names, or null. Case and plural markers are ignored. */
export function ageUnitOf(word: unknown): AgeUnit | null {
  const text = String(word ?? '').toLowerCase().replace(/[().\s]/g, '');
  if (!text) return null;
  for (const [unit, spellings] of UNIT_WORDS) {
    if (spellings.includes(text)) return unit;
  }
  return null;
}

/*
 * A number, then optionally a unit. The unit may be stuck to the number
 * ('20yrs'), spaced from it ('20 Year(s)'), bracketed, dotted or capitalised
 * any way at all. A decimal is accepted because some registers write '1.5
 * Year(s)'.
 */
const AGE_PATTERN = /(\d{1,3}(?:\.\d{1,2})?)\s*([A-Za-z]{1,6})?\s*(?:\(\s*s\s*\)|s\b)?/i;

/**
 * Read an age off a screen.
 *
 * Returns null for anything that is not an age, including a bare number out of
 * human range and the empty strings a register writes when it holds nothing.
 */
export function parseAge(raw: unknown): Age | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  const match = AGE_PATTERN.exec(text);
  if (!match) return null;

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;

  /*
   * A word after the number only counts when it IS a unit. '21 Year(s)' and
   * '21' are both ages; '21 Retail' is a number that happens to sit beside a
   * word, and reading it as 21 years would be inventing a patient detail.
   */
  const written = match[2] ? ageUnitOf(match[2]) : null;
  if (match[2] && !written) return null;
  const unit: AgeUnit = written ?? 'year';

  return build(value, unit, !written);
}

function build(value: number, unit: AgeUnit, assumedUnit: boolean): Age | null {
  let years: number;
  let months: number;
  let days: number | null;

  if (unit === 'year') {
    years = Math.floor(value);
    months = Math.floor(value * MONTHS_IN_YEAR);
    days = null;
  } else if (unit === 'month') {
    months = Math.floor(value);
    years = Math.floor(months / MONTHS_IN_YEAR);
    days = null;
  } else if (unit === 'week') {
    days = Math.floor(value * DAYS_IN_WEEK);
    months = monthsFromDays(days);
    years = Math.floor(months / MONTHS_IN_YEAR);
  } else {
    days = Math.floor(value);
    months = monthsFromDays(days);
    years = Math.floor(months / MONTHS_IN_YEAR);
  }

  // Nobody is 130. A number beyond that is a barcode, a weight or a typo.
  if (years < 0 || years >= 130) return null;

  return { value, unit, years, months, days, assumedUnit, label: labelFor(value, unit) };
}

/*
 * Days to whole months, through the mean length of a calendar month.
 *
 * Only used where the register gave days or weeks and no date of birth, which
 * is the newborn case: the answer is 0 or 1 months and the averaging cannot
 * mislead. Where a date of birth is known, ageAt below counts the calendar
 * instead and this is not called.
 */
const MEAN_DAYS_IN_MONTH = 30.436875;

function monthsFromDays(days: number): number {
  return Math.floor(days / MEAN_DAYS_IN_MONTH);
}

function labelFor(value: number, unit: AgeUnit): string {
  const plural = value === 1 ? unit : `${unit}s`;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${plural}`;
}

/** An age built from a unit and a number rather than parsed from a screen. */
export function ageOf(value: number, unit: AgeUnit): Age | null {
  return Number.isFinite(value) ? build(value, unit, false) : null;
}

/**
 * The age on a given day, counted on the calendar.
 *
 * Exact, because both dates are real: no mean month length is involved. Under
 * a month old the answer is given in days, under two years in months, and in
 * years after that — which is how a laboratory states an age and how a
 * paediatric reference interval is indexed.
 */
export function ageAt(birthDate: string | null | undefined, on?: string | null): Age | null {
  if (!birthDate) return null;
  const born = Date.parse(`${String(birthDate).slice(0, 10)}T00:00:00Z`);
  const at = on ? Date.parse(`${String(on).replace(' ', 'T').slice(0, 19)}Z`) : Date.now();
  if (!Number.isFinite(born) || !Number.isFinite(at) || at < born) return null;

  const b = new Date(born);
  const d = new Date(at);
  const days = Math.floor((at - born) / 86400000);

  let months = (d.getUTCFullYear() - b.getUTCFullYear()) * MONTHS_IN_YEAR + (d.getUTCMonth() - b.getUTCMonth());
  if (d.getUTCDate() < b.getUTCDate()) months--;
  if (months < 0) months = 0;
  const years = Math.floor(months / MONTHS_IN_YEAR);
  if (years >= 130) return null;

  if (days < 31) return { value: days, unit: 'day', years: 0, months: 0, days, assumedUnit: false, label: labelFor(days, 'day') };
  if (months < 24) return { value: months, unit: 'month', years, months, days, assumedUnit: false, label: labelFor(months, 'month') };
  return { value: years, unit: 'year', years, months, days, assumedUnit: false, label: labelFor(years, 'year') };
}

/**
 * Do a stated age and a date of birth describe the same person?
 *
 * Used to settle which way round an ambiguous date is written, and to notice
 * a register whose two fields disagree. The tolerance is the unit the age was
 * stated in: a page saying "21 Year(s)" is making a claim good to the year,
 * not to the day, and demanding better of it would reject every correct date.
 */
export function agesAgree(stated: Age | null, fromBirth: Age | null): boolean {
  if (!stated || !fromBirth) return false;
  if (stated.unit === 'year') return Math.abs(stated.years - fromBirth.years) <= 1;
  if (stated.unit === 'month') return Math.abs(stated.months - fromBirth.months) <= 1;
  if (stated.days !== null && fromBirth.days !== null) return Math.abs(stated.days - fromBirth.days) <= 7;
  return stated.months === fromBirth.months;
}
