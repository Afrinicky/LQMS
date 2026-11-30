/**
 * Running the formulae against one specimen.
 *
 * ----------------------------------------------------------------------------
 * The one rule that makes this safe
 * ----------------------------------------------------------------------------
 * Every input is converted to the unit its equation was written for BEFORE the
 * equation sees it. CKD-EPI is defined for creatinine in mg/dL; the SI
 * urea/creatinine ratio for both in mmol/L. An analyser sending creatinine in
 * umol/L therefore feeds the same equation the same number as one sending
 * mg/dL, and a laboratory never keeps two versions of an equation because two
 * of its machines are configured differently.
 *
 * Where a conversion cannot be made honestly, the parameter counts as missing.
 * It does not fall back to the number as it arrived, which would put a figure
 * in mg/dL through an equation expecting mmol/L and produce a plausible wrong
 * answer — the whole class of fault this work exists to end.
 *
 * ----------------------------------------------------------------------------
 * What comes out
 * ----------------------------------------------------------------------------
 * A result carries its formula, the inputs it used with their units, and the
 * conversion applied to each. A result that could NOT be produced carries what
 * it was waiting for, so the panel can ask for it rather than quietly
 * reporting nothing.
 */
import { evaluateFormula } from './formulaEngine.js';
import { activeFormulas, type ClinicalFormula } from './clinicalFormulas.js';
import { reconcileUnit } from './unitReconcile.js';
import { decimalsFor, formatResult } from './reportingPrecision.js';
import { judgeReading, findingToken, type ExtremeFinding } from './extremeValues.js';
import { analyteKey } from './formIntelligence.js';
import { canonicalAnalyte } from './formIntelligence.js';
import type { PatientContext } from './patientContext.js';

export interface MeasuredReading {
  code?: string | null;
  analyte?: string | null;
  value?: unknown;
  unit?: string | null;
  altUnit?: string | null;
  altFactor?: number | null;
}

export interface CalculatedResult {
  formulaKey: string;
  /** What it is, as a result field would name it. */
  analyte: string;
  aliases: string[];
  unit: string | null;
  /** Ready to be written into a form, at its reporting precision. */
  value: string;
  /** Before precision was applied. */
  unroundedValue: string;
  /** Every input, with what it was and what it became. */
  inputs: Array<{ name: string; analyte: string; received: string; receivedUnit: string | null; used: string; unit: string | null }>;
  /** The equation, and where it comes from. */
  expression: string;
  source: string;
  /** Patient details used, so the provenance is complete. */
  patientUsed: Record<string, string | number>;
}

export interface PendingCalculation {
  formulaKey: string;
  analyte: string;
  aliases: string[];
  unit: string | null;
  /** Parameters the specimen does not carry. */
  missingResults: string[];
  /** Patient details nobody has supplied: 'age', 'sex', 'weight'. */
  missingPatient: string[];
  /** A guard that did not hold, where that is why nothing was produced. */
  note: string | null;
  /**
   * Readings too extreme to calculate from, which a person has not yet
   * agreed to. Present means this is held FOR AN ANSWER, not for a missing
   * input: everything it needs is here, and somebody has to look first.
   */
  extremes?: ExtremeFinding[];
}

export interface CalculationOutcome {
  results: CalculatedResult[];
  pending: PendingCalculation[];
}

/** The patient details an expression may read, as numbers. */
function patientVariables(patient: PatientContext | null, manual: Record<string, number> = {}):
{ vars: Record<string, number>; used: Record<string, string | number> } {
  const vars: Record<string, number> = {};
  const used: Record<string, string | number> = {};
  if (patient?.age !== null && patient?.age !== undefined) { vars.age = patient.age; used.age = patient.age; }
  if (patient?.sex) {
    vars.female = patient.sex === 'F' ? 1 : 0;
    vars.male = patient.sex === 'M' ? 1 : 0;
    used.sex = patient.sex === 'F' ? 'Female' : 'Male';
  }
  for (const [name, value] of Object.entries(manual)) {
    if (Number.isFinite(value)) { vars[name] = value; used[name] = value; }
  }
  return { vars, used };
}

/** Which patient details a formula still wants. */
function patientGaps(formula: ClinicalFormula, vars: Record<string, number>): string[] {
  return formula.needs.filter(need => {
    if (need === 'sex') return vars.female === undefined;
    return vars[need] === undefined;
  });
}

/** Find the reading for an input, by this system's own name for the parameter. */
function findReading(readings: MeasuredReading[], analyte: string): MeasuredReading | null {
  const wanted = analyteKey(canonicalAnalyte(analyte) ?? analyte);
  if (!wanted) return null;
  for (const reading of readings) {
    const named = canonicalAnalyte(reading.analyte ?? '') ?? reading.analyte ?? '';
    if (analyteKey(named) === wanted) return reading;
    const byCode = canonicalAnalyte(reading.code ?? '') ?? reading.code ?? '';
    if (byCode && analyteKey(byCode) === wanted) return reading;
  }
  return null;
}

/**
 * Run every active formula against one specimen.
 *
 * `already` names parameters the analyser itself reported, so a formula does
 * not produce a second opinion about something already measured — a directly
 * measured LDL is the laboratory's result and a calculated one must not
 * silently replace it.
 */
export function calculate(options: {
  formulas: ClinicalFormula[];
  readings: MeasuredReading[];
  patient?: PatientContext | null;
  /** Values a person typed in for this fill: weight, or an age nobody holds. */
  manual?: Record<string, number>;
  /** Parameters the analyser measured, which are never recalculated. */
  measured?: Set<string>;
  /**
   * Tokens from extreme readings a person has looked at and accepted. A
   * token carries the value, so agreeing to a creatinine of 8 on this
   * specimen says nothing about the next specimen's 4.
   */
  confirmedExtremes?: string[];
}): CalculationOutcome {
  const results: CalculatedResult[] = [];
  const pending: PendingCalculation[] = [];
  const { vars: patientVars, used: patientUsed } = patientVariables(options.patient ?? null, options.manual ?? {});
  const measured = options.measured ?? new Set<string>();
  const agreed = new Set(options.confirmedExtremes ?? []);

  for (const formula of activeFormulas(options.formulas)) {
    const identity = { formulaKey: formula.key, analyte: formula.name, aliases: formula.aliases, unit: formula.unit };

    // Already measured on this specimen: the analyser's own result stands.
    if (measured.has(analyteKey(formula.name))) continue;

    const vars: Record<string, number> = { ...patientVars };
    const inputs: CalculatedResult['inputs'] = [];
    const missingResults: string[] = [];
    // Readings this equation depends on that are outside the laboratory's
    // limits and have not been agreed to.
    const extremes: ExtremeFinding[] = [];

    for (const input of formula.inputs) {
      const reading = findReading(options.readings, input.analyte);
      if (!reading || String(reading.value ?? '').trim() === '') { missingResults.push(input.analyte); continue; }

      /*
       * The same reconciliation a filled field goes through, so a conversion
       * into an equation is the conversion into a form: one arithmetic, one
       * set of molar masses, one place to be wrong or right.
       */
      const harmonised = reconcileUnit({
        value: reading.value,
        readingUnit: reading.unit,
        fieldUnit: input.unit,
        declaredUnit: reading.altUnit,
        declaredFactor: reading.altFactor,
        analyte: input.analyte,
      });
      if (harmonised.verdict === 'mismatch') { missingResults.push(input.analyte); continue; }

      const numeric = Number(harmonised.unroundedValue ?? harmonised.value);
      if (!Number.isFinite(numeric)) { missingResults.push(input.analyte); continue; }

      /*
       * Judged AS THE ANALYSER SENT IT first, and then as the equation uses
       * it.
       *
       * Two equations can want the same analyte in different units: the SI
       * urea:creatinine ratio works in mmol/L and CKD-EPI in mg/dL, so a
       * limit checked only after conversion fires for one and not the other
       * — which held the eGFR on an impossible creatinine and let the ratio
       * built on the same figure through at 938. The received reading is one
       * number whatever is about to be done with it, so that is what is
       * judged, and the message quotes what the bench will recognise.
       */
      const extreme = judgeReading(input.analyte, reading.unit, reading.value)
        ?? judgeReading(input.analyte, input.unit, numeric);
      if (extreme && !agreed.has(findingToken(extreme))
        && !extremes.some(seen => findingToken(seen) === findingToken(extreme))) {
        extremes.push(extreme);
      }

      vars[input.name] = numeric;
      inputs.push({
        name: input.name,
        analyte: input.analyte,
        received: String(reading.value ?? ''),
        receivedUnit: reading.unit ?? null,
        used: String(numeric),
        unit: input.unit,
      });
    }

    const missingPatient = patientGaps(formula, vars);
    if (missingResults.length || missingPatient.length) {
      pending.push({ ...identity, missingResults, missingPatient, note: null });
      continue;
    }

    /*
     * Everything this equation needs is here, and one of its inputs is a
     * figure no calculation should be built on without somebody looking.
     *
     * Held rather than refused: a laboratory that has looked and means it
     * says so, and the result is then produced. Nothing else waits — the
     * measured values fill as usual, and only the calculations that actually
     * depend on the extreme reading are held.
     */
    if (extremes.length) {
      pending.push({
        ...identity,
        missingResults: [],
        missingPatient: [],
        note: extremes.map(e => e.message).join(' '),
        extremes,
      });
      continue;
    }

    // A guard that does not hold is not a failure; it is the equation saying
    // it does not apply to this specimen.
    if (formula.validWhen) {
      const guard = evaluateFormula(formula.validWhen, vars);
      if (!guard.ok) { pending.push({ ...identity, missingResults: [], missingPatient: [], note: guard.error ?? null }); continue; }
      if (!guard.value) {
        pending.push({ ...identity, missingResults: [], missingPatient: [], note: formula.invalidNote ?? 'This formula does not apply to this specimen.' });
        continue;
      }
    }

    const outcome = evaluateFormula(formula.expression, vars);
    if (!outcome.ok) {
      pending.push({
        ...identity,
        missingResults: (outcome.missing ?? []).map(name =>
          formula.inputs.find(i => i.name === name)?.analyte ?? name),
        missingPatient: (outcome.missing ?? []).filter(name => formula.needs.includes(name)),
        note: outcome.missing?.length ? null : (outcome.error ?? null),
      });
      continue;
    }

    const unrounded = String(Number(outcome.value!.toPrecision(12)));
    /*
     * A calculated figure is never written out raw.
     *
     * A measured reading with no precision rule is left exactly as the
     * analyser sent it, which is right: that is somebody's measurement. A
     * CALCULATED one has no such provenance — it is a quotient this system
     * produced, and 3.87596899224 in a results box is the arithmetic showing
     * through. Where the table has no rule for it, two places is used.
     */
    const written = decimalsFor(formula.name, formula.unit) === null
      ? Number(unrounded).toFixed(2)
      : formatResult(unrounded, formula.name, formula.unit);
    results.push({
      ...identity,
      value: written,
      unroundedValue: unrounded,
      inputs,
      expression: formula.expression,
      source: formula.source,
      patientUsed: Object.fromEntries(Object.entries(patientUsed)
        .filter(([key]) => formula.needs.includes(key) || formula.expression.includes(key))),
    });
  }
  return { results, pending };
}
