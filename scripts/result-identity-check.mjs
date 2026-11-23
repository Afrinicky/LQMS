/**
 * Who a result belongs to, and what unit it is in.
 *
 * Both were got wrong on a live bench on the same afternoon, and each on its
 * own is enough to put a false result into a patient's record.
 *
 * THE UNIT. A form asked for urea in mmol/L and showed its own normal range
 * beside the box: 1.67 to 8.35. The analyser had sent 25.28887 mg/dL. Nothing
 * compared the two units, so 25.28887 was typed into a field that believed it
 * was holding mmol/L — three times the top of its own range, for a patient
 * whose urea was 4.2 and entirely normal. Creatinine went in the same way:
 * 1.15691 mg/dL into a box expecting umol/L, where the true figure is 102.
 * Both readings were real, both boxes were real, and both records were false.
 *
 * THE PATIENT. The form wrote the patient number in full, AR-A05-AAX4821; the
 * analyser had been given AAX4821, because that is all it had room for. Those
 * are the same patient. Compared as text they merely resemble each other, so
 * a correct match reported itself as "close, not identical" and stopped — on
 * every form, all day. And the export names the patient on every single line,
 * but nothing read it, so the printed report showed a row of dashes where the
 * name and identifier should be.
 *
 * The fixture is this laboratory's own export with the names, identifiers and
 * date replaced. Every analytical field — value, unit, factor, limits, flag —
 * is exactly as the analyser wrote it, including the two samples where
 * somebody typed a name into the identifier box.
 *
 *   npx tsx scripts/result-identity-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseBt1500Export } from '../server/services/instrumentBridge/protocols.ts';
import { demographicsOf } from '../server/services/resultFiller/demographics.ts';
import { readingsOf, corroborate } from '../server/services/resultFiller/pending.ts';
import { planFromScan } from '../server/services/resultFiller/matching.ts';
import { classifyToken, identifierCore, sameIdentity, sameName } from '../shared/constants/identity.ts';
import { reconcileUnit, mayFill, needsUnitConfirmation, settledAutomatically } from '../shared/constants/unitReconcile.ts';
import { compareIdentifiers } from '../shared/constants/resultFiller.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const here = path.dirname(fileURLToPath(import.meta.url));
const CSV = fs.readFileSync(path.join(here, '..', 'tests', 'fixtures', 'bt1500_export_units.csv'), 'latin1');
const samples = parseBt1500Export(CSV);

/* ========================================================================== */
console.log('\nTelling one kind of value from another');
console.log('--------------------------------------');
for (const [value, kind] of [
  ['2611002770', 'barcode'], ['AR-A05-AAX4821', 'patient_id'], ['AAX4821', 'patient_id'],
  ['aax4821', 'patient_id'], ['003', 'sample_number'], ['FELIX', 'name'],
  ['ADWOA TESTER', 'name'], ['BABY OF EXAMPLE', 'name'], ['1.15691', 'measurement'],
]) check(`${value} reads as a ${kind.replace('_', ' ')}`, classifyToken(value).kind === kind, classifyToken(value).kind);
check('a reading is never treated as an identifier', classifyToken('25.28887').kind === 'measurement');
check('and a long number is not mistaken for a reading', classifyToken('2611002770').kind === 'barcode');

console.log('\nThe part of a patient number that identifies');
console.log('--------------------------------------------');
for (const [written, core] of [
  ['AR-A05-AAX4821', 'AAX4821'], ['AAX4821', 'AAX4821'], ['ar-a05-aax4821', 'AAX4821'],
  ['UW-A11-AAB1109', 'AAB1109'],
]) check(`${written} is patient ${core}`, identifierCore(written) === core, String(identifierCore(written)));

console.log('\nThe match that reported itself as "close, not identical"');
console.log('--------------------------------------------------------');
check('the long and short forms are the same patient', sameIdentity('AR-A05-AAX4821', 'AAX4821') === 'core');
check('and the filler now treats them as a match, not a near miss',
  compareIdentifiers('AR-A05-AAX4821', 'AAX4821') === 'core', compareIdentifiers('AR-A05-AAX4821', 'AAX4821'));
/*
 * A laboratory that asked for exact text comparison is not overruled by this.
 * It chose strictness and keeps it.
 */
check('a laboratory set to "exactly as typed" is not loosened',
  compareIdentifiers('AR-A05-AAX4821', 'AAX4821', 'none') !== 'core',
  compareIdentifiers('AR-A05-AAX4821', 'AAX4821', 'none'));
check('two genuinely different patients still disagree',
  sameIdentity('AR-A05-AAX4821', 'AR-A05-AAJ5735') === 'different');
check('a barcode is never matched to a patient number',
  sameIdentity('2611002770', 'AAX4821') === 'different');
check('a prefix on its own identifies nobody', sameIdentity('AR-A05', 'AR-A05-AAX4821') !== 'core');

console.log('\nNames, however they were typed in');
console.log('---------------------------------');
check('surname first or given name first is one person', sameName('TESTER ADWOA', 'ADWOA TESTER'));
check('a fuller record of the same person agrees', sameName('ADWOA TESTER', 'TESTER ADWOA AKUA'));
check('a shared surname alone is NOT the same person', !sameName('ADWOA TESTER', 'KOFI TESTER'));
check('two different people do not agree', !sameName('ADWOA TESTER', 'YAA EXAMPLE'));

console.log('\nThe patient the export named all along');
console.log('--------------------------------------');
const named = samples.map(m => ({ m, d: demographicsOf(m.raw, m.runAt) }));
check('every sample in the file carries a name', named.every(x => x.d.patientName),
  JSON.stringify(named.filter(x => !x.d.patientName).map(x => x.m.sampleId)));
const withId = named.filter(x => x.d.patientId);
check('and every sample with a real identifier carries it',
  withId.length === named.filter(x => classifyToken(String(x.m.sampleId)).kind !== 'name').length,
  `${withId.length} of ${named.length}`);
/*
 * Two samples in this file were booked with a name typed into the identifier
 * box. That is not a malformed transmission — it is the only identifier that
 * machine was given — but it must never be filed as an identifier.
 */
const nameOnly = named.filter(x => classifyToken(String(x.m.sampleId)).kind === 'name');
check('a name typed into the identifier box is recognised as a name', nameOnly.length === 2, String(nameOnly.length));
check('and is never filed as an identifier', nameOnly.every(x => x.d.patientId === null),
  JSON.stringify(nameOnly.map(x => x.d.patientId)));
check('but is still carried, so the sample is not anonymous',
  nameOnly.every(x => x.d.patientName), JSON.stringify(nameOnly.map(x => x.d.patientName)));

console.log('\nTwo markers, not one');
console.log('--------------------');
const subject = named.find(x => x.d.patientId && x.d.patientName);
const tx = { id: 1, sampleId: subject.m.sampleId, readings: readingsOf({
  parsed_values: JSON.stringify(subject.m.results.map(r => ({
    analyte: r.code, code: r.code, value: r.value, unit: r.unit, flag: r.flag,
    ...(r.altUnit && r.altFactor ? { altUnit: r.altUnit, altFactor: r.altFactor } : {}),
  }))), profile_key: 'bt1500', analyte_map: '{}',
}), demographics: subject.d };

const full = `AR-A05-${subject.d.patientId}`;
const both = corroborate([full, subject.d.patientName], tx);
check('the patient number corroborates across the two spellings',
  both.some(m => m.kind === 'identifier' && m.agreement === 'core'), JSON.stringify(both));
check('the name corroborates as a second, independent marker',
  both.some(m => m.kind === 'name'), JSON.stringify(both));
check('so two markers agree', both.length >= 2, String(both.length));
check('the identifier alone leaves only one marker',
  corroborate([full], tx).length === 1, String(corroborate([full], tx).length));
check('a wrong name on the right number does not corroborate',
  corroborate([full, 'SOMEBODY ELSE'], tx).filter(m => m.kind === 'name').length === 0);
check('a reading on the page is never counted as a marker',
  corroborate([full, '25.28887', '1.15691'], tx).length === 1,
  JSON.stringify(corroborate([full, '25.28887', '1.15691'], tx)));

console.log('\nThe unit the box is asking for');
console.log('------------------------------');
const UREA = { index: 0, label: 'UREA', unit: 'mmol/L', referenceText: '1.67-8.35', current: '', kind: 'text' };
const CREA = { index: 1, label: 'CREATININE', unit: 'umol/L', referenceText: '44-106', current: '', kind: 'text' };
const renal = named.find(x => x.m.results.some(r => r.code === 'UREA') && x.m.results.some(r => r.code === 'CRE'));
const renalTx = { id: 2, sampleId: renal.m.sampleId, demographics: renal.d, readings: readingsOf({
  parsed_values: JSON.stringify(renal.m.results.map(r => ({
    analyte: r.code, code: r.code, value: r.value, unit: r.unit, flag: r.flag,
    ...(r.altUnit && r.altFactor ? { altUnit: r.altUnit, altFactor: r.altFactor } : {}),
  }))), profile_key: 'bt1500', analyte_map: '{}',
}) };
const sentUrea = renal.m.results.find(r => r.code === 'UREA').value;
const sentCrea = renal.m.results.find(r => r.code === 'CRE').value;

const plan = planFromScan(renalTx, [UREA, CREA], { fields: [], aliases: new Map() });
const box = Object.fromEntries(plan.assignments.map(a => [a.fieldLabel, a]));
check('urea is offered for the mmol/L box', Boolean(box.UREA));
check('and NOT as the mg/dL figure the analyser sent', box.UREA?.value !== sentUrea,
  `${box.UREA?.value} vs sent ${sentUrea}`);
check('it is the mg/dL reading times the analyser’s own factor',
  Math.abs(Number(box.UREA.value) - Number(sentUrea) * 0.1665) < 0.01,
  `${box.UREA.value} vs ${Number(sentUrea) * 0.1665}`);
check('which lands inside the range the form prints beside it',
  Number(box.UREA.value) > 1.67 && Number(box.UREA.value) < 8.35, box.UREA.value);
check('creatinine likewise is not the mg/dL figure', box.CREATININE?.value !== sentCrea);
check('it is that reading times 88.4',
  Math.abs(Number(box.CREATININE.value) - Number(sentCrea) * 88.4) < 0.1,
  `${box.CREATININE.value} vs ${Number(sentCrea) * 88.4}`);
check('and lands inside the form’s own 44 to 106',
  Number(box.CREATININE.value) > 44 && Number(box.CREATININE.value) < 106, box.CREATININE.value);
check('each conversion says it came from the analyser, not from a guess',
  [box.UREA, box.CREATININE].every(a => a.units.factorSource === 'analyser'));
check('nothing was held back on this form', plan.unitReview.length === 0);

console.log('\nWhen the arithmetic cannot be had');
console.log('---------------------------------');
const blind = { ...renalTx, readings: renalTx.readings.map(r => ({ ...r, altUnit: null, altFactor: null })) };
const blindPlan = planFromScan(blind, [UREA, CREA], { fields: [], aliases: new Map() });
check('without a published factor, NOTHING is offered', blindPlan.assignments.length === 0,
  JSON.stringify(blindPlan.assignments.map(a => a.fieldLabel)));
check('both boxes are held back instead', blindPlan.unitReview.length === 2);
check('each named as a unit mismatch', blindPlan.unitReview.every(a => a.units.verdict === 'mismatch'));
check('and each reason names both units',
  blindPlan.unitReview.every(a => /mg\/dL/.test(a.units.note) && /(mmol|umol)\/L/.test(a.units.note)),
  JSON.stringify(blindPlan.unitReview.map(a => a.units.note)));

console.log('\nWhat must still fill, simply and at once');
console.log('----------------------------------------');
const asSent = planFromScan(renalTx, [{ ...UREA, unit: 'mg/dL' }], { fields: [], aliases: new Map() });
check('a form already asking for mg/dL fills unchanged',
  asSent.assignments[0]?.value === sentUrea && asSent.assignments[0]?.units.verdict === 'same',
  JSON.stringify(asSent.assignments[0]?.units));
const enzymes = named.find(x => x.m.results.some(r => r.code === 'AST'));
const enzTx = { id: 3, sampleId: enzymes.m.sampleId, demographics: enzymes.d, readings: readingsOf({
  parsed_values: JSON.stringify(enzymes.m.results.map(r => ({
    analyte: r.code, code: r.code, value: r.value, unit: r.unit, flag: r.flag,
  }))), profile_key: 'bt1500', analyte_map: '{}',
}) };
const enzPlan = planFromScan(enzTx, [
  { index: 0, label: 'AST', unit: 'U/L', referenceText: '', current: '', kind: 'text' },
  { index: 1, label: 'ALT', unit: 'U/L', referenceText: '', current: '', kind: 'text' },
], { fields: [], aliases: new Map() });
check('an enzyme panel in matching units fills straight through',
  enzPlan.assignments.length === 2 && enzPlan.unitReview.length === 0,
  `${enzPlan.assignments.length} filled, ${enzPlan.unitReview.length} held`);

console.log('\nWhen a unit is not stated at all');
console.log('--------------------------------');
/*
 * A form naming no unit is the ordinary case, not a fault. It is filled —
 * withholding every such field would stop the tool being used at all, and the
 * bench would go back to typing results in by hand, which is less accurate
 * than what this replaces. But it is named, so whoever confirms the fill is
 * told which values nothing checked.
 */
const bare = planFromScan(renalTx, [{ ...UREA, unit: null }], { fields: [], aliases: new Map() });
check('a box with no unit is still filled', bare.assignments.length === 1, JSON.stringify(bare.assignments.length));
check('and is reported as unverified rather than passed over',
  bare.unitUnverified.length === 1 && bare.unitUnverified[0].units.verdict === 'unstated',
  JSON.stringify(bare.unitUnverified.map(a => a.units.verdict)));
check('it is not held back as a mismatch', bare.unitReview.length === 0);
check('only a stated contradiction stops a fill',
  mayFill('same') && mayFill('unstated') && !mayFill('mismatch'));
check('and only an unstated unit asks to be looked at',
  needsUnitConfirmation('unstated') && !needsUnitConfirmation('same') && !needsUnitConfirmation('declared'));
check('a conversion settles itself',
  settledAutomatically('declared') && settledAutomatically('converted') && !settledAutomatically('unstated'));
check('a factor of zero never empties a reading',
  reconcileUnit({ value: '30.7', readingUnit: 'U/L', fieldUnit: 'umol/L', declaredUnit: '', declaredFactor: 0 }).value === '30.7');
check('a published factor to some OTHER unit is not used',
  reconcileUnit({ value: '1.15', readingUnit: 'mg/dL', fieldUnit: 'mmol/L', declaredUnit: 'umol/L', declaredFactor: 88.4 }).verdict === 'mismatch');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
