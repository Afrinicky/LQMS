/**
 * Harmonising a reading: the unit it is written in, and the precision.
 *
 * ----------------------------------------------------------------------------
 * What was wrong
 * ----------------------------------------------------------------------------
 * THE UNIT. `units.ts` converts anything that is a matter of scale and refuses
 * everything that needs a molar mass, which is correct on its own terms — but
 * it left the system able to convert mg/dL to umol/L only where the ANALYSER
 * published a factor. Any analyser can be configured to report creatinine
 * either way, so a reading that could not be filled depended on which machine
 * sent it rather than on anything about the measurement. The molar mass is not
 * a guess once the analyte is known, so it is named per analyte and the
 * arithmetic goes through the base units `units.ts` already defines.
 *
 * THE PRECISION. An analyser transmits every figure its arithmetic produced.
 * Albumin arrived as 2.47643 g/dL and filled a g/L field as 24.7643, beside a
 * reference range reading 39.70-49.50. Total protein filled as 51.1208, ALT as
 * 56.33367, gamma GT as 144.91462. None of those are wrong and none are
 * reportable.
 *
 * ----------------------------------------------------------------------------
 * Two traps this holds shut
 * ----------------------------------------------------------------------------
 * UREA IS NOT BUN — a factor of 2.14 between them, and the BT1500 sends both
 * for the same specimen.
 *
 * mEq/L IS NOT mmol/L FOR EVERY ION — the same for sodium, twice the value for
 * calcium, and `units.ts` gives both units one base, so a check for "the same
 * unit" passed calcium straight through unconverted.
 *
 *   npx tsx scripts/result-harmonisation-check.mjs
 */
import { analyteConversion, analyteMass } from '../shared/constants/analyteConversion.ts';
import { reconcileUnit, mayFill, settledAutomatically } from '../shared/constants/unitReconcile.ts';
import { decimalsFor, formatResult, setPrecisionOverrides, MAX_DECIMALS } from '../shared/constants/reportingPrecision.ts';
import { identifyAnalyte } from '../shared/constants/analyteIdentity.ts';
import { canonicalAnalyte, matchAnalyte, MATCH_FILL_THRESHOLD } from '../shared/constants/formIntelligence.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const near = (a, b, tol = 0.002) => Number.isFinite(a) && Math.abs(a - b) / Math.abs(b) < tol;
const factor = (analyte, from, to) => analyteConversion(analyte, from, to)?.factor;
const fill = (value, readingUnit, fieldUnit, analyte, declaredUnit, declaredFactor) =>
  reconcileUnit({ value, readingUnit, fieldUnit, analyte, declaredUnit, declaredFactor });

console.log('\nThe factors, against the published constants');
console.log('--------------------------------------------');
for (const [analyte, from, to, want] of [
  ['Creatinine', 'mg/dL', 'umol/L', 88.4],
  ['Urea', 'mg/dL', 'mmol/L', 0.1665],
  ['BUN', 'mg/dL', 'mmol/L', 0.357],
  ['Glucose', 'mg/dL', 'mmol/L', 0.05551],
  ['Total bilirubin', 'mg/dL', 'umol/L', 17.10],
  ['Uric acid', 'mg/dL', 'umol/L', 59.48],
  ['Calcium', 'mg/dL', 'mmol/L', 0.2495],
  ['Magnesium', 'mg/dL', 'mmol/L', 0.4114],
  ['Phosphate', 'mg/dL', 'mmol/L', 0.3229],
  ['Total cholesterol', 'mg/dL', 'mmol/L', 0.02586],
  ['Triglycerides', 'mg/dL', 'mmol/L', 0.01129],
  ['Iron', 'ug/dL', 'umol/L', 0.1791],
  ['Cortisol', 'ug/dL', 'nmol/L', 27.59],
]) check(`${analyte}: ${from} to ${to} is ${want}`, near(factor(analyte, from, to), want), String(factor(analyte, from, to)));

console.log('\nUrea and BUN are different measurements');
console.log('---------------------------------------');
/*
 * One specimen, both reported: urea 21.42979 mg/dL and BUN 10.01392 mg/dL.
 * Converted with their own factors they must agree on the urea concentration;
 * converted with each other's they differ by 2.14.
 */
const asUrea = 21.42979 * factor('Urea', 'mg/dL', 'mmol/L');
const asBun = 10.01392 * factor('BUN', 'mg/dL', 'mmol/L');
check('both readings of one specimen give the same urea', Math.abs(asUrea - asBun) < 0.05,
  `${asUrea.toFixed(3)} vs ${asBun.toFixed(3)}`);
check('their factors differ by 2.14',
  near(factor('BUN', 'mg/dL', 'mmol/L') / factor('Urea', 'mg/dL', 'mmol/L'), 2.1433, 0.01));
check('and they are not treated as the same parameter',
  identifyAnalyte('urea').key !== identifyAnalyte('bun').key,
  `${identifyAnalyte('urea').key} vs ${identifyAnalyte('bun').key}`);
check('while BUN’s own spellings still agree with each other',
  identifyAnalyte('BUN').key === identifyAnalyte('blood urea nitrogen').key);

console.log('\nEquivalents: the same unit, and not the same number');
console.log('---------------------------------------------------');
check('calcium 2.4 mmol/L fills a mEq/L field as 4.8', fill('2.4', 'mmol/L', 'mEq/L', 'Calcium').value === '4.8',
  fill('2.4', 'mmol/L', 'mEq/L', 'Calcium').value);
check('and the other way, 4.8 mEq/L is 2.40 mmol/L', fill('4.8', 'mEq/L', 'mmol/L', 'Calcium').value === '2.40');
check('magnesium is divalent too', fill('0.9', 'mmol/L', 'mEq/L', 'Magnesium').value === '1.8');
check('sodium is not, so 140 stays 140', fill('140', 'mmol/L', 'mEq/L', 'Sodium').value === '140');
check('nor potassium', fill('4.2', 'mmol/L', 'mEq/L', 'Potassium').value === '4.2');
check('nor chloride', fill('104', 'mEq/L', 'mmol/L', 'Chloride').value === '104');

console.log('\nWhichever analyser sent it');
console.log('--------------------------');
/*
 * None of these publish a conversion factor. Every one of them can be set to
 * report in either unit, so the conversion depends on the analyte and not on
 * the machine.
 */
for (const [value, from, to, analyte, want] of [
  ['1.15691', 'mg/dL', 'umol/L', 'Creatinine', '102'],
  ['98', 'mg/dL', 'mmol/L', 'Glucose', '5.4'],
  ['200', 'mg/dL', 'mmol/L', 'Total cholesterol', '5.17'],
  ['150', 'mg/dL', 'mmol/L', 'Triglycerides', '1.69'],
  ['9.6', 'mg/dL', 'mmol/L', 'Calcium', '2.40'],
  ['72', 'umol/L', 'mg/dL', 'Creatinine', '0.81'],
]) {
  const outcome = fill(value, from, to, analyte);
  check(`${analyte} ${value} ${from} fills ${want} ${to}`, outcome.value === want, `${outcome.value} (${outcome.verdict})`);
}
check('and each conversion names the molar mass it rests on',
  Boolean(fill('1.0', 'mg/dL', 'umol/L', 'Creatinine').basis));
check('an analyte nothing is known about is still refused',
  fill('5', 'U/L', 'umol/L', 'Widgetase').verdict === 'mismatch');
check('and so is a conversion no mass could bridge',
  fill('5', 'U/L', 'umol/L', 'Creatinine').verdict === 'mismatch');

console.log('\nWhere the analyser states a factor of its own');
console.log('---------------------------------------------');
const agrees = fill('0.16368', 'mg/dL', 'umol/L', 'Total bilirubin', 'umol/L', 17.0);
check('a factor that agrees is used and attributed to the analyser',
  agrees.verdict === 'declared' && agrees.factorSource === 'analyser', `${agrees.verdict}/${agrees.factorSource}`);
check('and the agreement is recorded', /standard factor/i.test(String(agrees.basis)), String(agrees.basis));
/*
 * A factor that contradicts the analyte is not a rounding difference. Either
 * the parameter is mapped to the wrong analyte or the assay reports something
 * else, and filling either number would be choosing which without evidence.
 */
const clashes = fill('1.0', 'mg/dL', 'umol/L', 'Creatinine', 'umol/L', 17.0);
check('a factor that contradicts the analyte fills nothing', clashes.verdict === 'mismatch', clashes.verdict);
check('and the refusal quotes both figures', /17/.test(clashes.note) && /88\.4/.test(clashes.note), clashes.note);
check('a one per cent difference is tolerated as rounding',
  fill('1.0', 'mg/dL', 'umol/L', 'Creatinine', 'umol/L', 88.0).verdict === 'declared');

console.log('\nThe decimal places, on the readings that went out');
console.log('-------------------------------------------------');
for (const [value, from, to, analyte, want, declaredUnit, declaredFactor] of [
  ['2.47643', 'g/dL', 'g/l', 'Albumin', '25'],
  ['5.11208', 'g/dL', 'g/l', 'Total protein', '51'],
  ['56.33367', 'U/L', 'U/L', 'ALT', '56'],
  ['53.81767', 'U/L', 'U/L', 'AST', '54'],
  ['144.91462', 'U/L', 'U/L', 'Gamma GT', '145'],
  ['0.16368', 'mg/dL', 'umol/L', 'Total bilirubin', '2.8', 'umol/L', 17.0],
  ['33.87826', 'mg/dL', 'mmol/L', 'Urea', '5.6'],
  ['0.81046', 'mg/dL', 'umol/L', 'Creatinine', '72'],
]) {
  const outcome = fill(value, from, to, analyte, declaredUnit, declaredFactor);
  check(`${analyte} ${value} ${from} is written ${want}`, outcome.value === want, outcome.value);
}
check('creatinine keeps two places in mg/dL and none in umol/L',
  decimalsFor('Creatinine', 'mg/dL') === 2 && decimalsFor('Creatinine', 'umol/L') === 0);
check('urea keeps one place in mmol/L', decimalsFor('Urea', 'mmol/L') === 1);
check('enzymes are whole numbers', decimalsFor('ALT', 'U/L') === 0 && decimalsFor('Gamma GT', 'U/L') === 0);

console.log('\nNothing invented, and nothing lost');
console.log('----------------------------------');
const kept = fill('2.47643', 'g/dL', 'g/l', 'Albumin');
check('the analyser’s own figure survives beside the rounded one',
  kept.unroundedValue === '24.7643' && kept.receivedValue === '2.47643',
  JSON.stringify({ written: kept.value, unrounded: kept.unroundedValue, received: kept.receivedValue }));
check('and the unit it arrived in', kept.receivedUnit === 'g/dL');
/*
 * Rounding must never turn a real reading into "none detected". 0.004 mg/dL of
 * creatinine written to two places is 0.00, which is a different claim.
 */
check('a reading that would round to zero keeps enough places',
  formatResult('0.004', 'Creatinine', 'mg/dL') === '0.004', formatResult('0.004', 'Creatinine', 'mg/dL'));
check('a true zero is still zero', formatResult('0', 'Creatinine', 'mg/dL') === '0.00');
check('an unknown unit leaves the figure exactly as it came',
  formatResult('1.23456', 'Widgetase', 'squiggles') === '1.23456');
check('a reading that is not a number is untouched', formatResult('****', 'Creatinine', 'umol/L') === '****');
check('nothing is ever written past the ceiling', MAX_DECIMALS === 4);

console.log('\nA laboratory that reports differently');
console.log('-------------------------------------');
setPrecisionOverrides({ 'CREATININE|UMOL/L': 1, ALT: 2 });
check('an override by analyte and unit applies', decimalsFor('Creatinine', 'umol/L') === 1);
check('an override by analyte alone applies to every unit of it', decimalsFor('ALT', 'U/L') === 2);
check('and it reaches the fill', fill('0.81046', 'mg/dL', 'umol/L', 'Creatinine').value === '71.6',
  fill('0.81046', 'mg/dL', 'umol/L', 'Creatinine').value);
setPrecisionOverrides({ 'CREATININE|UMOL/L': 99 });
check('a nonsensical override is ignored rather than obeyed', decimalsFor('Creatinine', 'umol/L') === 0);
setPrecisionOverrides({});
check('cleared, the convention returns', decimalsFor('Creatinine', 'umol/L') === 0 && decimalsFor('ALT', 'U/L') === 0);

console.log('\nThe existing behaviour, unchanged');
console.log('---------------------------------');
check('matching units still simply fill', fill('4.2', 'mmol/L', 'mmol/L', 'Potassium').verdict === 'same');
check('a plain scale change is still arithmetic',
  fill('13.4', 'g/dL', 'g/L', 'Haemoglobin').factorSource === 'arithmetic');
check('a stated contradiction still fills nothing', !mayFill('mismatch'));
check('an unstated unit still fills and is flagged',
  mayFill('unstated') && reconcileUnit({ value: '5', readingUnit: 'mmol/L', fieldUnit: '' }).verdict === 'unstated');
check('an analyte conversion settles itself, like the others', settledAutomatically('analyte'));

/*
 * The matching dictionary, which is a different table from the conversion one
 * above and has to agree with it.
 *
 * Two faults from the bench are guarded here. An analyser that sends its
 * bilirubins run together — IndBil, TotBil, DirBil — matched nothing, so the
 * parameter could neither be filled nor added. And BUN sat in the dictionary
 * as a synonym of urea, which it is not: the two differ by a factor of 2.14,
 * and a ratio built on the confusion read 41.8 where it should have read 19.5.
 */
console.log('\nThe matching dictionary');
console.log('-----------------------');
const canon = label => canonicalAnalyte(label);
check('IndBil is indirect bilirubin', canon('IndBil') === 'INDIRECT BILIRUBIN', String(canon('IndBil')));
check('and so are IND BIL and I.BIL',
  canon('IND BIL') === 'INDIRECT BILIRUBIN' && canon('I.BIL') === 'INDIRECT BILIRUBIN',
  `${canon('IND BIL')} / ${canon('I.BIL')}`);
check('TotBil is total bilirubin', canon('TotBil') === 'TOTAL BILIRUBIN', String(canon('TotBil')));
check('DirBil is direct bilirubin', canon('DirBil') === 'DIRECT BILIRUBIN', String(canon('DirBil')));
check('and the indirect bilirubin it resolves to has a stated precision',
  decimalsFor(canon('IndBil'), 'umol/L') === 1 && decimalsFor(canon('IndBil'), 'mg/dL') === 2,
  `${decimalsFor(canon('IndBil'), 'umol/L')} / ${decimalsFor(canon('IndBil'), 'mg/dL')}`);
check('a run-together code still matches a spaced field label',
  matchAnalyte('IndBil', '', 'Indirect Bilirubin').score >= MATCH_FILL_THRESHOLD,
  String(matchAnalyte('IndBil', '', 'Indirect Bilirubin').score));

check('urea is urea', canon('Urea') === 'UREA', String(canon('Urea')));
check('BUN is BUN, not urea', canon('BUN') === 'BUN', String(canon('BUN')));
check('blood urea nitrogen is BUN', canon('Blood Urea Nitrogen') === 'BUN', String(canon('Blood Urea Nitrogen')));
check('serum urea is urea', canon('Serum Urea') === 'UREA', String(canon('Serum Urea')));
check('and a urea field is never filled from a BUN reading',
  matchAnalyte('BUN', 'Blood urea nitrogen', 'Urea').score < MATCH_FILL_THRESHOLD,
  String(matchAnalyte('BUN', 'Blood urea nitrogen', 'Urea').score));

/*
 * Every parameter the filler can write has a stated precision, calculated
 * parameters included, because a quotient written raw is the fault that sent
 * a ratio out to ten decimal places.
 */
console.log('\nCalculated parameters are written to a stated precision');
console.log('-------------------------------------------------------');
check('the urea creatinine ratio to one decimal place', decimalsFor('UREA CREATININE RATIO', '') === 1,
  String(decimalsFor('UREA CREATININE RATIO', '')));
check('the BUN creatinine ratio likewise', decimalsFor('BUN CREATININE RATIO', '') === 1,
  String(decimalsFor('BUN CREATININE RATIO', '')));
check('the cholesterol HDL ratio likewise', decimalsFor('CHOLESTEROL HDL RATIO', '') === 1,
  String(decimalsFor('CHOLESTEROL HDL RATIO', '')));
check('creatinine clearance as a whole number', decimalsFor('CREATININE CLEARANCE', 'mL/min') === 0,
  String(decimalsFor('CREATININE CLEARANCE', 'mL/min')));
check('and an administrator may set any of them',
  (() => {
    setPrecisionOverrides({ 'UREA CREATININE RATIO|': 2 });
    const set = decimalsFor('UREA CREATININE RATIO', '');
    setPrecisionOverrides({});
    return set === 2 && decimalsFor('UREA CREATININE RATIO', '') === 1;
  })());

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
