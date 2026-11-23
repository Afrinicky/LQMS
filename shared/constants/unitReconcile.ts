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
 *   DECLARED    the units differ, no general rule connects them, but the
 *               ANALYSER published the factor between them. mg/dL and umol/L
 *               measure different kinds of thing and need a molar mass; the
 *               machine knows its own and states it, so that is used and
 *               attributed.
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

export const UNIT_VERDICTS = ['same', 'converted', 'declared', 'unstated', 'mismatch'] as const;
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
  return verdict === 'same' || verdict === 'converted' || verdict === 'declared';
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
  factorSource?: 'arithmetic' | 'analyser';
  /** One line to show beside the box, or in the alert. */
  note: string;
}

function tidy(value: unknown): string {
  return String(value ?? '').trim();
}

/** Trim the floating-point dust a conversion leaves, keeping the bench's precision. */
function present(n: number, like: string): string {
  if (!Number.isFinite(n)) return String(n);
  const decimals = (like.split('.')[1] ?? '').length;
  const places = Math.min(6, Math.max(2, decimals));
  const fixed = n.toFixed(places);
  // 1.230000 reads worse than 1.23, and a trailing zero is not precision.
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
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
}): UnitReconciliation {
  const receivedValue = tidy(options.value);
  const receivedUnit = tidy(options.readingUnit) || null;
  const fieldUnit = tidy(options.fieldUnit) || null;
  const base = { value: receivedValue, receivedValue, receivedUnit, fieldUnit };

  // The form asks for nothing in particular. Common on a plain text field, and
  // not an error — but not something to fill silently either.
  if (!fieldUnit) {
    return {
      ...base, verdict: 'unstated',
      note: receivedUnit
        ? `This field does not state a unit. The analyser sent ${receivedUnit}; confirm the form expects that before filling.`
        : 'Neither this field nor the transmission states a unit. Confirm before filling.',
    };
  }

  // The analyser said nothing. Filling a stated box from an unstated reading is
  // the same gamble in the other direction.
  if (!receivedUnit) {
    return {
      ...base, verdict: 'unstated',
      note: `This field expects ${fieldUnit}; the transmission carries no unit. Confirm the reading is already in ${fieldUnit}.`,
    };
  }

  if (sameUnit(receivedUnit, fieldUnit)) {
    return { ...base, verdict: 'same', factor: 1, note: `Both in ${fieldUnit}.` };
  }

  // Arithmetic that holds for any analyte: g/dL to g/L, 10^9/L to 10^3/uL.
  const converted = convertValue(receivedValue, receivedUnit, fieldUnit);
  if (converted.ok && converted.value !== undefined) {
    return {
      ...base, verdict: 'converted',
      value: present(converted.value, receivedValue),
      factor: converted.factor ?? null, factorSource: 'arithmetic',
      note: `Converted from ${receivedUnit} to ${fieldUnit} (x${converted.factor}).`,
    };
  }

  // No general rule reaches it. The analyser may still have published one.
  const declaredUnit = tidy(options.declaredUnit) || null;
  const declaredFactor = Number(options.declaredFactor);
  if (declaredUnit && Number.isFinite(declaredFactor) && declaredFactor !== 0 && sameUnit(declaredUnit, fieldUnit)) {
    const n = Number(receivedValue);
    if (Number.isFinite(n)) {
      return {
        ...base, verdict: 'declared',
        value: present(n * declaredFactor, receivedValue),
        factor: declaredFactor, factorSource: 'analyser',
        note: `Converted from ${receivedUnit} to ${fieldUnit} using the factor the analyser published for this parameter (x${declaredFactor}).`,
      };
    }
  }

  return {
    ...base, verdict: 'mismatch',
    note: `This field expects ${fieldUnit} and the analyser sent ${receivedUnit}. `
      + `${converted.note ?? 'They cannot be reconciled automatically.'} Nothing has been filled into it.`,
  };
}
