/**
 * Results too extreme to calculate from.
 *
 * ----------------------------------------------------------------------------
 * What this establishes
 * ----------------------------------------------------------------------------
 * A urea:creatinine ratio divided by a creatinine of 8 umol/L is
 * arithmetically fine and clinically meaningless. The division is not the
 * problem; the creatinine is. A diluted sample, a short draw or a decimal
 * point in the wrong place produces a ratio that reaches a patient's record
 * looking like a finding nobody questioned.
 *
 * So a reading outside the laboratory's limits holds the calculations that
 * depend on it, and nothing else: the measured values populate as usual on
 * the same click. The person at the bench confirms the reading or leaves it.
 *
 *   npx tsx scripts/extreme-values-check.mjs
 */
import {
  DEFAULT_EXTREME_LIMITS, judgeReading, findingToken, normaliseLimits,
  setExtremeLimits, extremeLimits, limitsAreCustom,
} from '../shared/constants/extremeValues.ts';
import { calculate } from '../shared/constants/calculationEngine.ts';
import { activeFormulas, BUILT_IN_FORMULAS } from '../shared/constants/clinicalFormulas.ts';
import { mergePatient } from '../shared/constants/patientContext.ts';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

console.log('\nJudging one reading');
console.log('-------------------');
check('a creatinine below the floor is extreme', judgeReading('Creatinine', 'umol/L', 8)?.bound === 'below');
check('and one above it is not', judgeReading('Creatinine', 'umol/L', 87) === null);
check('the same creatinine in mg/dL is judged by the mg/dL limit',
  judgeReading('Creatinine', 'mg/dL', 0.09)?.bound === 'below'
  && judgeReading('Creatinine', 'mg/dL', 0.98) === null);
/*
 * 15 umol/L and 0.17 mg/dL are the same creatinine. A limit read against the
 * wrong unit is wrong by a factor of 88, which is the whole reason a limit
 * carries its unit.
 */
check('a umol/L reading is NOT judged against the mg/dL limit',
  judgeReading('Creatinine', 'umol/L', 0.5)?.bound === 'below'
  && judgeReading('Creatinine', 'mg/dL', 20) === null,
  'a unit mix-up would make 20 mg/dL extreme and 0.5 umol/L fine');
check('a urea past the ceiling is extreme', judgeReading('Urea', 'mmol/L', 80)?.bound === 'above');
check('and urea has no floor, because a low urea is a real finding',
  judgeReading('Urea', 'mmol/L', 0.4) === null);
check('a parameter with no limit is never extreme', judgeReading('Sodium', 'mmol/L', 1) === null);
check('a unit nobody set a limit in is left alone', judgeReading('Creatinine', 'mg/L', 0.1) === null);
check('text is not a reading', judgeReading('Creatinine', 'umol/L', 'low') === null);

console.log('\nThe message a person reads');
console.log('--------------------------');
const found = judgeReading('Creatinine', 'umol/L', 8);
check('says the value, the limit and the unit',
  /8/.test(found.message) && /15/.test(found.message) && /umol\/L/.test(found.message), found?.message);
check('and why it is being asked about', /diluted|short sample/i.test(found.message));

console.log('\nAn agreement is about one reading, not one parameter');
console.log('-----------------------------------------------------');
check('the token carries the value',
  findingToken(judgeReading('Creatinine', 'umol/L', 8))
  !== findingToken(judgeReading('Creatinine', 'umol/L', 4)));
check('and is stable for the same reading',
  findingToken(judgeReading('Creatinine', 'umol/L', 8))
  === findingToken(judgeReading('CREATININE', 'UMOL/L', 8)));

/* ========================================================================== */
console.log('\nWhat is held, and what still populates');
console.log('---------------------------------------');
const patient = mergePatient({ lis: { sex: 'Female', age: '29 Year(s)' }, specimenDate: '2026-11-30 14:24' });
const run = (creatinine, confirmed = []) => calculate({
  formulas: activeFormulas(BUILT_IN_FORMULAS),
  readings: [
    { code: 'CREA', analyte: 'Creatinine', value: creatinine, unit: 'umol/L' },
    { code: 'UREA', analyte: 'Urea', value: '7.5', unit: 'mmol/L' },
  ],
  patient,
  measured: new Set(['CREATININE', 'UREA']),
  confirmedExtremes: confirmed,
});

const ordinary = run('86.87');
check('an ordinary creatinine calculates both',
  ordinary.results.some(r => r.analyte === 'eGFR')
  && ordinary.results.some(r => r.analyte === 'Urea creatinine ratio'),
  JSON.stringify(ordinary.results.map(r => r.analyte)));
check('and holds nothing', !ordinary.pending.some(p => p.extremes?.length));

const extreme = run('8');
const heldNames = extreme.pending.filter(p => p.extremes?.length).map(p => p.analyte);
check('an extreme creatinine holds the eGFR', heldNames.includes('eGFR'), JSON.stringify(heldNames));
/*
 * The one that matters. The ratio works in mmol/L and CKD-EPI in mg/dL, so a
 * limit checked only AFTER conversion held the eGFR and let the ratio
 * through at 938 on the very same creatinine.
 */
check('and the urea creatinine ratio, which divides by it',
  heldNames.includes('Urea creatinine ratio'), JSON.stringify(heldNames));
check('neither is produced meanwhile',
  !extreme.results.some(r => r.analyte === 'eGFR' || r.analyte === 'Urea creatinine ratio'),
  JSON.stringify(extreme.results.map(r => r.analyte)));
check('the reading is quoted as the analyser sent it, not as converted',
  extreme.pending.find(p => p.extremes?.length)?.extremes[0].unit === 'umol/L',
  JSON.stringify(extreme.pending.find(p => p.extremes?.length)?.extremes[0]));

const token = findingToken(extreme.pending.find(p => p.extremes?.length).extremes[0]);
const agreed = run('8', [token]);
check('confirming it produces them', agreed.results.some(r => r.analyte === 'eGFR')
  && agreed.results.some(r => r.analyte === 'Urea creatinine ratio'),
  JSON.stringify(agreed.results.map(r => r.analyte)));
check('and the agreement does not carry to another specimen',
  run('4', [token]).pending.some(p => p.extremes?.length));

/*
 * A calculation that does not touch the extreme reading is not held by it.
 * Nothing waits on a question it has no part in.
 */
const mixed = calculate({
  formulas: activeFormulas(BUILT_IN_FORMULAS),
  readings: [
    { code: 'CREA', analyte: 'Creatinine', value: '8', unit: 'umol/L' },
    { code: 'UREA', analyte: 'Urea', value: '7.5', unit: 'mmol/L' },
    { code: 'ALB', analyte: 'Albumin', value: '41', unit: 'g/L' },
    { code: 'TP', analyte: 'Total protein', value: '71', unit: 'g/L' },
  ],
  patient,
  measured: new Set(['CREATININE', 'UREA', 'ALBUMIN', 'TOTAL PROTEIN']),
});
check('a calculation that does not use the extreme reading still runs',
  mixed.results.some(r => r.analyte === 'Globulin'),
  JSON.stringify(mixed.results.map(r => r.analyte)));

/* ========================================================================== */
console.log('\nWhat an administrator may set');
console.log('-----------------------------');
check('the built-in limits are used until one is saved', !limitsAreCustom());
setExtremeLimits(normaliseLimits([{ analyte: 'POTASSIUM', unit: 'mmol/L', low: 1.5, high: 9, note: 'Check the sample.' }]));
check('a saved limit replaces them', limitsAreCustom() && extremeLimits().length === 1);
check('and is applied', judgeReading('Potassium', 'mmol/L', 1)?.bound === 'below');
check('while a parameter no longer listed is no longer judged',
  judgeReading('Creatinine', 'umol/L', 8) === null);
setExtremeLimits(null);
check('cleared, the built-in limits return',
  !limitsAreCustom() && judgeReading('Creatinine', 'umol/L', 8)?.bound === 'below');

const refuses = (what, rules) => {
  try { normaliseLimits(rules); return false; } catch { return true; }
};
check('a limit with no parameter is refused', refuses('no analyte', [{ unit: 'umol/L', low: 1 }]));
check('a limit with no unit is refused', refuses('no unit', [{ analyte: 'CREATININE', low: 1 }]));
check('a limit with neither bound is refused', refuses('no bounds', [{ analyte: 'X', unit: 'u' }]));
check('a floor above the ceiling is refused',
  refuses('inverted', [{ analyte: 'X', unit: 'u', low: 10, high: 2 }]));
check('the same parameter and unit twice is refused',
  refuses('duplicate', [{ analyte: 'X', unit: 'u', low: 1 }, { analyte: 'x', unit: 'U', high: 9 }]));
check('a bound that is not a number is refused',
  refuses('text', [{ analyte: 'X', unit: 'u', low: 'low' }]));
check('a limit with one bound is accepted', normaliseLimits([{ analyte: 'X', unit: 'u', high: 9 }]).length === 1);
check('and every default survives its own validation',
  normaliseLimits(DEFAULT_EXTREME_LIMITS).length === DEFAULT_EXTREME_LIMITS.length);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
