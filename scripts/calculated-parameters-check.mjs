/**
 * The parameters a laboratory reports but no analyser measures.
 *
 * ----------------------------------------------------------------------------
 * Two things have to be true at once
 * ----------------------------------------------------------------------------
 * THE SAME SPECIMEN MUST GIVE THE SAME ANSWER whichever analyser reported it.
 * CKD-EPI is defined for creatinine in mg/dL and the SI urea/creatinine ratio
 * for both in mmol/L, so every input is converted to the unit its equation was
 * written for before the equation sees it. A machine configured in SI and one
 * configured in conventional units feed the same equation the same number, and
 * the laboratory keeps one equation rather than two.
 *
 * A FORMULA IS TEXT SOMEBODY TYPED, and it is evaluated on the server. It is
 * read by a parser that understands arithmetic and nothing else: no property
 * access, no calls to anything not on its short list, no loops. The injection
 * attempts below are the point of that parser, not a formality.
 *
 * Everything else follows from being honest about what is not known: a
 * calculation missing an input produces nothing and says what it wants, rather
 * than producing a number from a default.
 *
 *   npx tsx scripts/calculated-parameters-check.mjs
 */
import { evaluateFormula, formulaNames, checkFormula } from '../shared/constants/formulaEngine.ts';
import { BUILT_IN_FORMULAS, activeFormulas } from '../shared/constants/clinicalFormulas.ts';
import { calculate } from '../shared/constants/calculationEngine.ts';
import { mergePatient } from '../shared/constants/patientContext.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const value = (expression, vars = {}) => evaluateFormula(expression, vars).value;
const reading = (analyte, v, unit, alt) =>
  ({ analyte, code: analyte, value: v, unit, ...(alt ? { altUnit: alt[0], altFactor: alt[1] } : {}) });
const got = (outcome, name) => outcome.results.find(r => r.analyte === name);
const waiting = (outcome, name) => outcome.pending.find(p => p.analyte === name);

console.log('\nArithmetic, and the order of it');
console.log('-------------------------------');
check('2+3*4 is 14', value('2+3*4') === 14);
check('2^3^2 is 512, the exponent binding to the right', value('2^3^2') === 512);
check('a negative exponent is read', Math.abs(value('2^-1') - 0.5) < 1e-9);
check('a conditional picks a branch', value('x>5 ? 10 : 20', { x: 9 }) === 10);
check('min, max and round', value('round(min(3,1,2)+max(1,2),2)') === 3);

console.log('\nA formula is text somebody typed');
console.log('--------------------------------');
for (const attempt of [
  'process.exit(1)', 'global', 'this', 'constructor', 'require("fs")',
  'a.b', 'a["b"]', '[1,2]', '{}', 'function(){}', 'while(1){}', '1;2', 'x=>x', '`x`',
]) check(`"${attempt}" is refused`, !evaluateFormula(attempt, { a: 1, x: 1 }).ok);
check('division by zero is refused rather than returning infinity',
  !evaluateFormula('1/x', { x: 0 }).ok);
check('an unbalanced bracket is refused', !evaluateFormula('(1+2').ok);
check('something left over at the end is refused', !evaluateFormula('1 2').ok);
check('an unknown function is refused', !evaluateFormula('frobnicate(2)').ok);
/*
 * Two layers, and each is checked. The reader refuses a character that has no
 * meaning and says which; the grammar refuses anything the reader let past.
 * Either alone would stop the attempts above, which is the intention.
 */
const stray = evaluateFormula('a @ b', { a: 1, b: 2 });
check('a character with no meaning is refused by the reader', !stray.ok);
check('and the refusal names it', String(stray.error).includes('@'), String(stray.error));

console.log('\nWhat is missing is named, never defaulted');
console.log('-----------------------------------------');
const gaps = evaluateFormula('a + b + c', { a: 1 });
check('nothing is produced', !gaps.ok);
check('and EVERY missing name is listed, not just the first',
  JSON.stringify(gaps.missing) === JSON.stringify(['b', 'c']), JSON.stringify(gaps.missing));
check('a null is missing', !evaluateFormula('a+1', { a: null }).ok);
check('a zero is a real value', evaluateFormula('a+1', { a: 0 }).value === 1);
check('a formula can be read for its names without being run',
  JSON.stringify(formulaNames('urea/creatinine').sort()) === JSON.stringify(['creatinine', 'urea']));
check('and checked before it is saved', checkFormula('a*2+b').ok && !checkFormula('a*').ok);

/* ========================================================================== */
const PATIENT = mergePatient({ lis: { sex: 'Male', birthDate: '05-03-1960', age: '66' }, specimenDate: '2026-11-26' });

console.log('\nThe same specimen, two analysers, two unit conventions');
console.log('------------------------------------------------------');
const conventional = calculate({ formulas: BUILT_IN_FORMULAS, patient: PATIENT, readings: [
  reading('Urea', '33.87826', 'mg/dL'), reading('Creatinine', '0.81046', 'mg/dL'),
] });
const si = calculate({ formulas: BUILT_IN_FORMULAS, patient: PATIENT, readings: [
  reading('Urea', '5.641', 'mmol/L'), reading('Creatinine', '71.65', 'umol/L'),
] });
check('the urea creatinine ratio comes out of the mg/dL panel', Boolean(got(conventional, 'Urea creatinine ratio')));
check('and out of the SI panel', Boolean(got(si, 'Urea creatinine ratio')));
check('as the same number, which is the whole point',
  got(conventional, 'Urea creatinine ratio').value === got(si, 'Urea creatinine ratio').value,
  `${got(conventional, 'Urea creatinine ratio')?.value} vs ${got(si, 'Urea creatinine ratio')?.value}`);
check('the eGFR likewise', got(conventional, 'eGFR').value === got(si, 'eGFR').value,
  `${got(conventional, 'eGFR')?.value} vs ${got(si, 'eGFR')?.value}`);
check('the ratio is the SI molar one, about 79',
  Math.abs(Number(got(conventional, 'Urea creatinine ratio').unroundedValue) - 78.7) < 1,
  got(conventional, 'Urea creatinine ratio')?.value);
// One decimal place, per the entry in reportingPrecision. The laboratory can
// set its own under Reporting precision; what is guarded here is that the
// table is applied at all, rather than the raw quotient being written.
check('and is written to one decimal place', got(conventional, 'Urea creatinine ratio').value === '78.7',
  got(conventional, 'Urea creatinine ratio')?.value);
check('eGFR for a 66-year-old man at 0.81 mg/dL is about 97',
  Math.abs(Number(got(conventional, 'eGFR').unroundedValue) - 97) < 3, got(conventional, 'eGFR')?.value);

console.log('\nEvery result carries where it came from');
console.log('---------------------------------------');
const egfr = got(conventional, 'eGFR');
check('the equation is kept with the result', egfr.expression.includes('142'));
check('and its source cited', /CKD-EPI 2021/.test(egfr.source));
check('the patient details used are named', egfr.patientUsed.age === 66 && egfr.patientUsed.sex === 'Male',
  JSON.stringify(egfr.patientUsed));
const ratio = got(conventional, 'Urea creatinine ratio');
check('each input records what arrived and what was used',
  ratio.inputs.every(i => i.received && i.receivedUnit === 'mg/dL' && i.unit === 'mmol/L'),
  JSON.stringify(ratio.inputs));

console.log('\nWhat it refuses to do');
console.log('---------------------');
const noPatient = calculate({ formulas: BUILT_IN_FORMULAS, readings: [
  reading('Creatinine', '0.81', 'mg/dL'), reading('Urea', '33.9', 'mg/dL'),
] });
check('with no age or sex, no eGFR is produced', !got(noPatient, 'eGFR'));
check('it is listed as waiting, naming both', 
  JSON.stringify(waiting(noPatient, 'eGFR').missingPatient.sort()) === JSON.stringify(['age', 'sex']),
  JSON.stringify(waiting(noPatient, 'eGFR')?.missingPatient));
/*
 * And the calculation that needs no patient still runs. A form is not held up
 * because a different box on it is waiting for something.
 */
check('while a calculation needing no patient still runs', Boolean(got(noPatient, 'Urea creatinine ratio')));

const child = calculate({ formulas: BUILT_IN_FORMULAS, readings: [reading('Creatinine', '0.4', 'mg/dL')],
  patient: mergePatient({ lis: { sex: 'Female', age: '7' }, specimenDate: '2026-11-26' }) });
check('no adult eGFR equation is applied to a child', !got(child, 'eGFR'));
check('and the reason is given', /adult/i.test(String(waiting(child, 'eGFR')?.note)));

const unconvertible = calculate({ formulas: BUILT_IN_FORMULAS, patient: PATIENT, readings: [
  reading('Urea', '33.9', 'U/L'), reading('Creatinine', '0.81', 'mg/dL'),
] });
check('a reading in a unit the equation cannot take counts as missing',
  !got(unconvertible, 'Urea creatinine ratio')
  && waiting(unconvertible, 'Urea creatinine ratio').missingResults.includes('Urea'),
  JSON.stringify(waiting(unconvertible, 'Urea creatinine ratio')));

console.log('\nA value supplied by hand completes one');
console.log('--------------------------------------');
const withWeight = BUILT_IN_FORMULAS.map(f => (f.key === 'creatinine_clearance_cockcroft' ? { ...f, active: true } : f));
check('without a weight, creatinine clearance asks for one',
  waiting(calculate({ formulas: withWeight, patient: PATIENT, readings: [reading('Creatinine', '0.81', 'mg/dL')] }),
    'Creatinine clearance').missingPatient.includes('weight'));
check('given one, it is produced',
  Boolean(got(calculate({ formulas: withWeight, patient: PATIENT, manual: { weight: 70 },
    readings: [reading('Creatinine', '0.81', 'mg/dL')] }), 'Creatinine clearance')));

console.log('\nChemistry, lipids and the guards');
console.log('--------------------------------');
const chem = calculate({ formulas: BUILT_IN_FORMULAS, patient: PATIENT, readings: [
  reading('Total protein', '5.11208', 'g/dL'), reading('Albumin', '2.47643', 'g/dL'),
  reading('Calcium', '9.6', 'mg/dL'), reading('Sodium', '140', 'mmol/L'),
  reading('Chloride', '104', 'mmol/L'), reading('Bicarbonate', '24', 'mmol/L'),
] });
check('globulin is total protein minus albumin, in g/L', got(chem, 'Globulin').value === '26');
check('the albumin globulin ratio follows from them',
  Math.abs(Number(got(chem, 'Albumin globulin ratio').unroundedValue) - 0.94) < 0.02);
check('the anion gap is 12', got(chem, 'Anion gap').value === '12');
check('corrected calcium takes albumin in g/L whatever was sent',
  Math.abs(Number(got(chem, 'Corrected calcium').unroundedValue) - 2.70) < 0.02,
  got(chem, 'Corrected calcium')?.value);
check('and is written to two places', got(chem, 'Corrected calcium').value.split('.')[1]?.length === 2);

const friedewald = BUILT_IN_FORMULAS.map(f => (f.key === 'ldl_friedewald' ? { ...f, active: true } : f));
const lipids = r => calculate({ formulas: friedewald, patient: PATIENT, readings: [
  reading('Total cholesterol', '200', 'mg/dL'), reading('HDL cholesterol', '50', 'mg/dL'),
  reading('Triglycerides', r, 'mg/dL'),
] });
check('Friedewald LDL is produced at a normal triglyceride',
  Math.abs(Number(got(lipids('150'), 'LDL cholesterol').unroundedValue) - 3.11) < 0.05);
check('and refused above the limit it is valid to', !got(lipids('500'), 'LDL cholesterol'));
check('with the limit named', /4\.5/.test(String(waiting(lipids('500'), 'LDL cholesterol')?.note)));

console.log('\nOne equation per parameter');
console.log('--------------------------');
const bothRatios = BUILT_IN_FORMULAS.map(f => (f.key === 'urea_creatinine_ratio_mass' ? { ...f, active: true } : f));
check('two equations for one parameter yield one result',
  calculate({ formulas: bothRatios, patient: PATIENT, readings: [
    reading('Urea', '33.87826', 'mg/dL'), reading('Creatinine', '0.81046', 'mg/dL'),
  ] }).results.filter(r => r.analyte === 'Urea creatinine ratio').length === 1);
check('and activeFormulas is what enforces it',
  activeFormulas(bothRatios).filter(f => f.group === 'urea_creatinine_ratio').length === 1);
/*
 * A parameter the analyser measured is the laboratory's result. A calculated
 * second opinion must never quietly replace it.
 */
check('a parameter the analyser measured is not recalculated',
  !got(calculate({ formulas: BUILT_IN_FORMULAS, patient: PATIENT,
    readings: [reading('Total protein', '5.1', 'g/dL'), reading('Albumin', '2.5', 'g/dL'), reading('Globulin', '2.6', 'g/dL')],
    measured: new Set(['GLOBULIN']) }), 'Globulin'));

console.log('\nThe catalogue itself');
console.log('--------------------');
check('every built-in formula parses', BUILT_IN_FORMULAS.every(f => checkFormula(f.expression).ok),
  JSON.stringify(BUILT_IN_FORMULAS.filter(f => !checkFormula(f.expression).ok).map(f => f.key)));
check('every guard parses', BUILT_IN_FORMULAS.every(f => !f.validWhen || checkFormula(f.validWhen).ok));
check('every name a formula reads is something it declares',
  BUILT_IN_FORMULAS.every(f => {
    const supplied = new Set(['female', 'male', 'age', ...f.inputs.map(i => i.name), ...f.needs]);
    return formulaNames(f.expression).every(name => supplied.has(name));
  }),
  JSON.stringify(BUILT_IN_FORMULAS.filter(f => {
    const supplied = new Set(['female', 'male', 'age', ...f.inputs.map(i => i.name), ...f.needs]);
    return !formulaNames(f.expression).every(name => supplied.has(name));
  }).map(f => f.key)));
check('every input declares the unit its equation expects',
  BUILT_IN_FORMULAS.every(f => f.inputs.every(i => i.unit !== undefined)));
check('every formula cites a source', BUILT_IN_FORMULAS.every(f => f.source.trim().length > 10));
check('every key is unique', new Set(BUILT_IN_FORMULAS.map(f => f.key)).size === BUILT_IN_FORMULAS.length);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
