/**
 * Telling a barcode from a patient number from a person's name.
 *
 * Every analyser in a laboratory is set up by a different person on a
 * different day, and none of them agree on which box holds what. One machine
 * is given the sample barcode and nothing else; the next is given the folder
 * number; a third has one free text field, so whoever is at the bench types
 * the patient's name into it. A reading that arrives under "FELIX" is not a
 * broken transmission — it is a real sample, identified the only way that
 * machine allowed.
 *
 * So nothing here assumes a field holds what its name suggests. A value is
 * read for what it LOOKS like, and the laboratory's two real shapes are
 * unmistakable:
 *
 *   2611002770        a barcode: digits only, and long
 *   AR-A05-AAX4821    a patient number, whose unique part is AAX4821
 *   AAX4821           the same patient number, written short
 *   ADWOA TESTER       a name: letters, no digits
 *   1.15691           a reading, and never an identifier
 *
 * The prefix on a patient number is a facility and a site — AR, A05 — and the
 * same patient is written with it in one system and without it in another.
 * Treating those as different numbers is what made a correct match report
 * itself as "close, not identical" and sent somebody to check by hand. They
 * are the same patient, and the part that says so is the last segment.
 *
 * None of this ever decides on its own that two samples are the same. It says
 * what a value is and which part of it identifies; how many separate markers
 * must agree before results are filled is decided where the filling happens.
 */

export type TokenKind =
  /** Digits only and long enough to be a scanned barcode. */
  | 'barcode'
  /** Letters and digits together: a patient or laboratory number. */
  | 'patient_id'
  /** Digits only, too short to be a barcode: a bench sequence number. */
  | 'sample_number'
  /** Letters only: a person. */
  | 'name'
  /** A number with a decimal point, or a number carrying a unit. */
  | 'measurement'
  | 'unknown';

export interface IdentityToken {
  raw: string;
  kind: TokenKind;
  /**
   * The part that actually identifies, uppercased — AAX4821 out of
   * AR-A05-AAX4821. Null where the value identifies nothing.
   */
  core: string | null;
}

/** A barcode is this many digits or more. Below it, a bench sequence number. */
const BARCODE_MIN_DIGITS = 8;
const BARCODE_MAX_DIGITS = 24;

/** The shortest run of characters that can carry an identity on its own. */
const CORE_MIN = 4;

const SEPARATORS = /[\s\-_/\\.,:;|]+/;

function tidy(value: unknown): string {
  return String(value ?? '').trim();
}

/** Is this a reading rather than anything that identifies a sample? */
export function looksLikeMeasurement(value: unknown): boolean {
  const text = tidy(value);
  if (!text) return false;
  // 1.15691, -0.5, 1,234.5 — a decimal point is the giveaway. A whole number
  // is NOT claimed as a reading: a barcode is a whole number too.
  if (/^[+-]?\d{1,3}(,\d{3})*\.\d+$/.test(text) || /^[+-]?\d+\.\d+$/.test(text)) return true;
  // 25.3 mg/dL, 104 mEq/L — a number with a unit after it.
  if (/^[+-]?\d+(\.\d+)?\s*(mg|g|ug|µg|mmol|umol|µmol|mol|meq|iu|u|ng|pg|fl|pg|%)\s*\/?\s*(dl|l|ml|dL|L)?$/i.test(text)) return true;
  return false;
}

/** Digits only, and long enough that nobody typed it by hand. */
export function looksLikeBarcode(value: unknown): boolean {
  const text = tidy(value).replace(/[\s-]/g, '');
  return /^\d+$/.test(text) && text.length >= BARCODE_MIN_DIGITS && text.length <= BARCODE_MAX_DIGITS;
}

/**
 * Letters and the punctuation names carry, and no digits at all.
 *
 * "BABY OF EXAMPLE" and "O'BRIEN" are names; "AAX4821" is not, because no
 * patient number is ever all letters and no name ever carries digits.
 */
export function looksLikeName(value: unknown): boolean {
  const text = tidy(value);
  if (text.length < 2 || text.length > 80) return false;
  if (/\d/.test(text)) return false;
  return /^[A-Za-z][A-Za-z'’.\-\s]*[A-Za-z.]$/.test(text);
}

/**
 * The part of an identifier that identifies.
 *
 * AR-A05-AAX4821 is a facility, a site and a patient. The patient is the last
 * segment that carries both letters and digits, and it is what two systems
 * holding the same person will always agree on. Where there are no segments,
 * the whole value is its own core.
 */
export function identifierCore(value: unknown): string | null {
  const text = tidy(value).toUpperCase();
  if (!text) return null;
  if (looksLikeMeasurement(text)) return null;

  const barcode = text.replace(/[\s-]/g, '');
  if (looksLikeBarcode(barcode)) return barcode;

  const segments = text.split(SEPARATORS).filter(Boolean);
  if (!segments.length) return null;

  // Read from the end: the specific part is written last.
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    const hasLetter = /[A-Z]/.test(segment);
    const hasDigit = /\d/.test(segment);
    if (hasLetter && hasDigit && segment.length >= CORE_MIN) return segment;
  }

  /*
   * Nothing carried both. A single segment is its own core — a bare bench
   * number like 003, or a name typed into the identifier box — but a value
   * made of several segments has no one part that identifies it, so the
   * whole of it, punctuation removed, is compared instead.
   */
  if (segments.length === 1) return segments[0];
  return text.replace(/[^A-Z0-9]/g, '') || null;
}

/** What one value is, as far as its shape can say. */
export function classifyToken(value: unknown): IdentityToken {
  const raw = tidy(value);
  if (!raw) return { raw, kind: 'unknown', core: null };
  if (looksLikeMeasurement(raw)) return { raw, kind: 'measurement', core: null };
  if (looksLikeBarcode(raw)) return { raw, kind: 'barcode', core: identifierCore(raw) };
  if (looksLikeName(raw)) return { raw, kind: 'name', core: null };

  const bare = raw.replace(/[\s-]/g, '');
  if (/^\d+$/.test(bare)) return { raw, kind: 'sample_number', core: bare };
  if (/[A-Za-z]/.test(raw) && /\d/.test(raw)) return { raw, kind: 'patient_id', core: identifierCore(raw) };
  return { raw, kind: 'unknown', core: identifierCore(raw) };
}

export type IdentityAgreement =
  /** The same characters, or the same once spacing and case are ignored. */
  | 'exact'
  /** The same patient written two ways: AR-A05-AAX4821 and AAX4821. */
  | 'core'
  /** One ends with the other, which may be the same thing or may not. */
  | 'partial'
  | 'different';

/**
 * Do these two values identify the same thing?
 *
 * A reading is never an identifier, and a name is never compared with a
 * number: "ADWOA TESTER" and "AAX4821" disagreeing says nothing, and treating
 * it as a contradiction would block every sample in the building.
 */
export function sameIdentity(a: unknown, b: unknown): IdentityAgreement {
  const rawA = tidy(a);
  const rawB = tidy(b);
  if (!rawA || !rawB) return 'different';
  if (rawA === rawB) return 'exact';

  const tokenA = classifyToken(rawA);
  const tokenB = classifyToken(rawB);
  if (tokenA.kind === 'measurement' || tokenB.kind === 'measurement') return 'different';

  // Two names are compared as names, not as strings of characters.
  if (tokenA.kind === 'name' && tokenB.kind === 'name') {
    return sameName(rawA, rawB) ? 'exact' : 'different';
  }
  // A name against a number is not a disagreement; it is two different facts.
  if (tokenA.kind === 'name' || tokenB.kind === 'name') return 'different';

  const flatA = rawA.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const flatB = rawB.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (flatA && flatA === flatB) return 'exact';

  const coreA = tokenA.core;
  const coreB = tokenB.core;
  if (coreA && coreB && coreA === coreB) return 'core';

  /*
   * Nothing further is claimed as the same patient.
   *
   * It is tempting to also accept one value simply ENDING with the other —
   * AAX4821 inside ARA05AAX4821 with the separators run together. That rule
   * cannot tell a prefix from a truncation: MWTLL5H9 also ends RFMWTLL5H9,
   * and those are two different samples. A prefix is recognised because it
   * was WRITTEN as one, with separators; a bare suffix stays what it has
   * always been here — a near miss, which stops and asks.
   */
  if (flatA.length >= CORE_MIN && flatB.length >= CORE_MIN
    && (flatA.endsWith(flatB) || flatB.endsWith(flatA))) return 'partial';
  return 'different';
}

/** The words of a name, uppercased, in no particular order. */
function nameWords(value: unknown): string[] {
  return tidy(value).toUpperCase().split(/[^A-Z]+/).filter(word => word.length > 1);
}

/**
 * Are these the same person?
 *
 * Analysers are given a name in whatever order the operator typed it, and
 * forms print it the other way round. "TESTER ADWOA" and "ADWOA TESTER" are one
 * person, so the words are compared as a set rather than as a sentence.
 *
 * A name is corroboration, never identification: two people share a surname,
 * and "BABY OF MUSAH" is half the neonatal unit. One word in common is
 * therefore not agreement unless that is the whole of both names.
 */
export function sameName(a: unknown, b: unknown): boolean {
  const wordsA = nameWords(a);
  const wordsB = nameWords(b);
  if (!wordsA.length || !wordsB.length) return false;
  const setB = new Set(wordsB);
  const shared = wordsA.filter(word => setB.has(word));
  if (!shared.length) return false;
  // Every word of the shorter name appears in the longer one: "ADWOA TESTER"
  // against "TESTER ADWOA AKUA" is the same person recorded more fully.
  const shorter = Math.min(wordsA.length, wordsB.length);
  return shared.length >= shorter;
}

/**
 * How much of a name two records share, where they do not agree outright.
 * Used only to describe a near miss, never to accept one.
 */
export function nameOverlap(a: unknown, b: unknown): number {
  const wordsA = nameWords(a);
  const wordsB = nameWords(b);
  if (!wordsA.length || !wordsB.length) return 0;
  const setB = new Set(wordsB);
  return wordsA.filter(word => setB.has(word)).length;
}
