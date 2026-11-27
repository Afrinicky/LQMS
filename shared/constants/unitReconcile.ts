/**
 * Does this reading belong in this box, in the unit the box is asking for?
 *
 * A result page states its units. The analyser states its own. Nothing was
 * comparing them, and the consequence was not a wrong display but a wrong
 * clinical record: a urea of 25.29 mg/dL typed into a field labelled mmol/L,
 * on a form whose own normal range reads 1.67–8.35. Twenty-five is three times
 * the top of that range in the units the form believes it is holding, and the
 * patient had a urea of 4.2. The number was real, the box was real, and the
 * result was still false.
 *
 * So a fill now has to answer the question before it happens:
 *
 *   SAME        the units agree. Fill it.
 *   CONVERTED   the units differ and the arithmetic is certain. Convert it,
 *               and say so beside the box.
 *   ANALYTE     the units differ and only a molar mass connects them, which
 *               is known for this analyte. mg/dL and umol/L measure different
 *               kinds of thing; once the analyte is named the mass is not a
 *               guess. This is what lets any analyser's mg/dL creatinine fill
 *               a umol/L field, whichever machine sent it.
 *   DECLARED    as above, but using a factor the ANALYSER itself published
 *               for that parameter. Preferred where the two agree; where they
 *               materially disagree nothing is filled, because one of them is
 *               describing a different measurement.
 *   UNSTATED    the form does not say what it wants. Fill only on a person
 *               saying so.
 *   MISMATCH    the units differ and nothing can honestly connect them.
 *               Nothing is filled until somebody decides.
 *
 * The one rule that governs all of it: a reading is never written into a box
 * in a unit it is not in. Where that cannot be guaranteed, the box is left
 * alone and the reason is shown.
 */
import { convertValue, sameUnit } from './units.js';
import { analyteConversion } from './analyteConversion.js';
import { formatResult } from './reportingPrecision.js';

export const UNIT_VERDICTS = ['same', 'converted', 'declared', 'analyte', 'unstated', 'mismatch'] as const;
export type UnitVerdict = (typeof UNIT_VERDICTS)[number];

/**
 * May a reading go into this box at all?
 *
 * Only a stated CONTRADICTION stops a fill. Most result forms in use name no
 * unit anywhere — the unit lives in the printed label, or in the reader's
 * head — and refusing those would withhold nearly every field on nearly every
 * form, which does not make the laboratory safer: it sends the bench back to
 * typing results in by hand, which is the thing this tool exists to replace
 * and the less accurate of the two.
 *
 * So an unstated unit is filled and declared; two units that disagree are
 * not filled at all.
 */
export function mayFill(verdict: UnitVerdict): boolean {
  return verdict !== 'mismatch';
}

/** Filled, but with nothing to check it against, so a person should look. */
export function needsUnitConfirmation(verdict: UnitVerdict): boolean {
  return verdict === 'unstated';
}

/** Converted or passed through on evidence; nothing to ask anybody. */
export function settledAutomatically(verdict: UnitVerdict): boolean {
  return verdict === 'same' || verdict === 'converted' || verdict === 'declared' || verdict === 'analyte';
}

export interface UnitReconciliation {
  verdict: UnitVerdict;
  /** The value to write, already in the field's unit where that was possible. */
  value: string;
  /** The reading exactly as the analyser sent it. */
  receivedValue: string;
  receivedUnit: string | null;
  /** What the form asked for, where it said. */
  fieldUnit: string | null;
  /** The multiplier used, where one was. */
  factor?: number | null;
  /** Who the factor came from, where one was used. */
  factorSource?: 'arithmetic' | 'analyser' | 'analyte';
  /** The molar mass or valence the arithmetic rested on, where it did. */
  basis?: string;
  /** The reading as written for reporting, before precision was applied. */
  unroundedValue?: string;
  /** Decimal places applied, where any were. */
  decimals?: number | null;
  /** One line to show beside the box, or in the alert. */
  note: string;
}

function tidy(value: unknown): string {
  return String(value ?? '').trim();
}

function round6(n: number): number {
  return Number(n.toPrecision(6));
}

/**
 * The reading as a report writes it, with the unrounded figure kept beside it.
 *
 * Nothing is lost: the value the analyser sent is on the record untouched, and
 * this is only how it is written into a form.
 */
function rounded(value: number | string, analyte: unknown, unit: unknown):
Pick<UnitReconciliation, 'value' | 'unroundedValue' | 'decimals'> {
  const raw = typeof value === 'number' ? trimFloat(value) : String(value ?? '').trim();
  const written = formatResult(raw, analyte, unit);
  return { value: written, unroundedValue: raw, decimals: written === raw ? null : countDecimals(written) };
}

function countDecimals(text: string): number {
  return (text.split('.')[1] ?? '').length;
}

/** 0.26730000000000004 is not a reading anybody took. */
function trimFloat(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  return String(Number(n.toPrecision(12)));
}

/**
 * Reconcile one reading against one box.
 *
 * `declaredUnit`/`declaredFactor` are the analyser's own statement that this
 * reading may also be expressed in that unit by multiplying. They are used
 * only when the units genuinely cannot be reconciled by arithmetic, and the
 * note always says the analyser is the source, because a conversion nobody can
 * trace is not better than no conversion.
 */
export function reconcileUnit(options: {
  value: unknown;
  readingUnit: unknown;
  fieldUnit: unknown;
  declaredUnit?: unknown;
  declaredFactor?: number | null;
  /**
   * What the reading IS, which is what makes a molar mass knowable. Without
   * it the behaviour is exactly as before: only scale changes and the
   * analyser's own published factor.
   */
  analyte?: unknown;
}): UnitReconciliation {
  const receivedValue = tidy(options.value);
  const receivedUnit = tidy(options.readingUnit) || null;
  const fieldUnit = tidy(options.fieldUnit) || null;
  const base = { value: receivedValue, receivedValue, receivedUnit, fieldUnit };

  /*
   * The form asks for nothing in particular. Common on a plain text field, and
   * not an error — but not something to populate silently either.
   *
   * It is still ROUNDED. An unknown unit is a reason to ask somebody; it is
   * not a reason to write a raw quotient. A dimensionless parameter — a ratio
   * — has no unit by its nature and so always arrives here, which is how the
   * urea:creatinine ratio reached a form as 79.9573560768 while its reporting
   * precision said one decimal place. Precision is keyed on the parameter, and
   * the parameter is known even when the unit is not.
   */
  if (!fieldUnit) {
    return {
      ...base, verdict: 'unstated',
      ...rounded(receivedValue, options.analyte, receivedUnit),
      note: receivedUnit
        ? `This field does not state a unit. The analyser sent ${receivedUnit}; confirm the form expects that before populating.`
        : 'Neither this field nor the transmission states a unit. Confirm before populating.',
    };
  }

  // The analyser said nothing. Populating a stated box from an unstated
  // reading is the same gamble in the other direction — and rounded for the
  // same reason, against the unit the FORM states, since that is the one the
  // value is about to be written in.
  if (!receivedUnit) {
    return {
      ...base, verdict: 'unstated',
      ...rounded(receivedValue, options.analyte, fieldUnit),
      note: `This field expects ${fieldUnit}; the transmission carries no unit. Confirm the reading is already in ${fieldUnit}.`,
    };
  }

  /*
   * The analyte's own arithmetic is asked FIRST, because two units can look
   * identical to a general rule and not be.
   *
   * `units.ts` gives mmol/L and mEq/L the same base, which is right for the
   * monovalent ions it was written for: 140 mmol/L of sodium is 140 mEq/L.
   * Calcium carries two charges, so 2.4 mmol/L is 4.8 mEq/L, and a check for
   * "the same unit" would have passed 2.4 straight through.
   */
  const byAnalyte = analyteConversion(options.analyte, receivedUnit, fieldUnit);
  const n = Number(receivedValue);

  if (byAnalyte && byAnalyte.factor !== 1 && Number.isFinite(n) && sameUnit(receivedUnit, fieldUnit)) {
    return {
      ...base, verdict: 'analyte',
      ...rounded(n * byAnalyte.factor, options.analyte, fieldUnit),
      factor: byAnalyte.factor, factorSource: 'analyte', basis: byAnalyte.basis,
      note: `Converted from ${receivedUnit} to ${fieldUnit} for ${String(options.analyte)} (x${round6(byAnalyte.factor)}). ${byAnalyte.basis}`,
    };
  }

  if (sameUnit(receivedUnit, fieldUnit)) {
    return { ...base, verdict: 'same', factor: 1, ...rounded(receivedValue, options.analyte, fieldUnit),
      note: `Both in ${fieldUnit}.` };
  }

  // Arithmetic that holds for any analyte: g/dL to g/L, 10^9/L to 10^3/uL.
  const converted = convertValue(receivedValue, receivedUnit, fieldUnit);
  if (converted.ok && converted.value !== undefined) {
    return {
      ...base, verdict: 'converted',
      ...rounded(converted.value, options.analyte, fieldUnit),
      factor: converted.factor ?? null, factorSource: 'arithmetic',
      note: `Converted from ${receivedUnit} to ${fieldUnit} (x${converted.factor}).`,
    };
  }

  const declaredUnit = tidy(options.declaredUnit) || null;
  const rawDeclared = Number(options.declaredFactor);
  const declared = declaredUnit && Number.isFinite(rawDeclared) && rawDeclared !== 0
    && sameUnit(declaredUnit, fieldUnit) ? rawDeclared : null;

  /*
   * Where the analyser published its own factor as well, the two are checked
   * against each other. Agreement is the ordinary case and worth nothing in
   * particular. Disagreement is not a rounding difference — it means the
   * assay is reporting something other than what it was taken for, or the
   * parameter is mapped to the wrong analyte — and filling either number
   * would be guessing which.
   */
  if (declared !== null && byAnalyte && Number.isFinite(n)) {
    const drift = Math.abs(declared - byAnalyte.factor) / Math.abs(byAnalyte.factor);
    if (drift > 0.02) {
      return {
        ...base, verdict: 'mismatch',
        note: `The analyser states a factor of ${declared} from ${receivedUnit} to ${fieldUnit} for this `
          + `parameter, but ${String(options.analyte) || 'this analyte'} converts by ${round6(byAnalyte.factor)}. `
          + 'They disagree by more than rounding, so either the parameter is mapped to the wrong analyte or the '
          + 'assay reports something else. Nothing has been populated into it.',
      };
    }
  }

  if (declared !== null && Number.isFinite(n)) {
    return {
      ...base, verdict: 'declared',
      ...rounded(n * declared, options.analyte, fieldUnit),
      factor: declared, factorSource: 'analyser',
      basis: byAnalyte ? `Agrees with the standard factor for ${String(options.analyte)}.` : undefined,
      note: `Converted from ${receivedUnit} to ${fieldUnit} using the factor the analyser published for this parameter (x${declared}).`,
    };
  }

  if (byAnalyte && Number.isFinite(n)) {
    return {
      ...base, verdict: 'analyte',
      ...rounded(n * byAnalyte.factor, options.analyte, fieldUnit),
      factor: byAnalyte.factor, factorSource: 'analyte', basis: byAnalyte.basis,
      note: `Converted from ${receivedUnit} to ${fieldUnit} for ${String(options.analyte)} (x${round6(byAnalyte.factor)}). ${byAnalyte.basis}`,
    };
  }

  return {
    ...base, verdict: 'mismatch',
    note: `This field expects ${fieldUnit} and the analyser sent ${receivedUnit}. `
      + `${converted.note ?? 'They cannot be reconciled automatically.'} Nothing has been populated into it.`,
  };
}
