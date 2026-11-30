/**
 * Reading the patient off a LHIMS result page, and remembering where.
 *
 * ----------------------------------------------------------------------------
 * What this establishes
 * ----------------------------------------------------------------------------
 * LHIMS labels most of its result page and labels none of the part that
 * matters. The patient's name is a heading, the sex and age are bare text
 * beneath it, the date of birth is bare text under that, and the patient
 * number sits under the photograph with no caption at all. The specimen is in
 * a table of its own further down.
 *
 * Three faults from the bench are guarded here.
 *
 *   An age was read as a bare number, so "11 Month(s)" came back as eleven
 *   YEARS and an infant was handed an adult's reference intervals.
 *
 *   The panel showed the first name alone, because that is all a BT1500 is
 *   given, while the page itself carried all three.
 *
 *   The sex and the age were not read at all on some pages, and the
 *   analyser's own figures stood in — including a date of birth that made a
 *   twenty-two-year-old zero years old.
 *
 * And the memory: where a detail was found is written down against the form,
 * tried first on the next visit, and still checked by shape, so a page that
 * has been redesigned reads correctly rather than reading stale.
 *
 *   npx tsx scripts/lhims-demographics-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAge, ageAt, agesAgree } from '../shared/constants/patientAge.ts';
import { mergePatient, splitName } from '../shared/constants/patientContext.ts';
import { reconcileUnit, mayFill } from '../shared/constants/unitReconcile.ts';
import { sameUnit } from '../shared/constants/units.ts';
import { shapeOf } from '../server/services/resultFiller/pageMemory.ts';
import { canonicalAnalyte, matchAnalyte, MATCH_FILL_THRESHOLD } from '../shared/constants/formIntelligence.ts';
import { BUILT_IN_FORMULAS } from '../shared/constants/clinicalFormulas.ts';

const seenFormulas = new Set();

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

/* ============================================================================
   The age, in every unit a register writes one in
   ========================================================================= */
console.log('\nAn age is a number AND a unit');
console.log('-----------------------------');
const age = text => parseAge(text);

check('21 Year(s) is twenty-one years', age('21 Year(s)')?.years === 21);
check('and every way of spelling it reads the same',
  ['20Years', '20 Years', '20 YEARS', '20 year(s)', '20 YEAR(S)', '20yrs', '20 yr', '20 Year(s)']
    .every(t => age(t)?.years === 20 && age(t)?.unit === 'year'),
  ['20Years', '20 Years', '20 YEARS', '20 year(s)', '20 YEAR(S)', '20yrs', '20 yr']
    .map(t => `${t}=${age(t)?.years}`).join(' '));

/*
 * The fault this exists for. Read as a bare number these are 11, 36 and 0
 * YEARS, and an eleven-month-old is then given an adult's reference
 * intervals and an adult's eGFR.
 */
check('11 Month(s) is eleven MONTHS, not eleven years',
  age('11 Month(s)')?.unit === 'month' && age('11 Month(s)')?.months === 11 && age('11 Month(s)')?.years === 0,
  JSON.stringify(age('11 Month(s)')));
check('36 Week(s) is thirty-six WEEKS, not thirty-six years',
  age('36 Week(s)')?.unit === 'week' && age('36 Week(s)')?.days === 252 && age('36 Week(s)')?.years === 0,
  JSON.stringify(age('36 Week(s)')));
check('0 Day(s) is a newborn', age('0 Day(s)')?.unit === 'day' && age('0 Day(s)')?.days === 0);
check('1 Week(s) is seven days', age('1 Week(s)')?.days === 7);
check('4 Year(s) is four years', age('4 Year(s)')?.years === 4);

console.log('\nThe conversions between them');
console.log('----------------------------');
check('12 months make a year', age('12 Month(s)')?.years === 1 && age('24 Month(s)')?.years === 2);
check('7 days make a week', age('14 Day(s)')?.days === 14 && age('2 Week(s)')?.days === 14);
check('4 weeks make about a month', age('4 Week(s)')?.months === 0 && age('5 Week(s)')?.months === 1);
check('and a year of weeks is a year', age('53 Week(s)')?.years === 1, JSON.stringify(age('53 Week(s)')));

console.log('\nWhat is not an age');
console.log('------------------');
check('a number beside a word that is not a unit', age('21 Retail') === null);
check('an insurance number', age('40000001') === null);
check('nothing at all', age('') === null && age('NA') === null);
check('a bare number is years, and says it assumed that',
  age('72')?.years === 72 && age('72')?.assumedUnit === true);

/* ============================================================================
   The age on the day of the specimen, from a date of birth
   ========================================================================= */
console.log('\nFrom a date of birth, counted on the calendar');
console.log('---------------------------------------------');
const on = '2026-11-27 09:59';
check('an adult is given in years', ageAt('2004-04-08', on)?.label === '22 years', ageAt('2004-04-08', on)?.label);
check('a toddler in months', ageAt('2025-06-27', on)?.label === '17 months', ageAt('2025-06-27', on)?.label);
check('a newborn in days', ageAt('2026-11-20', on)?.label === '7 days', ageAt('2026-11-20', on)?.label);
check('a date in the future is not an age', ageAt('2030-01-01', on) === null);
check('a stated age and a date of birth are checked against each other',
  agesAgree(parseAge('22 Year(s)'), ageAt('2004-04-08', on))
  && !agesAgree(parseAge('22 Year(s)'), ageAt('1990-04-08', on)));

/* ============================================================================
   The name, whole
   ========================================================================= */
console.log('\nAll of the name, not the first of it');
console.log('------------------------------------');
const split = splitName('AKUA BOATENG MENSAH');
check('the given name', split.firstName === 'AKUA');
check('the middle name', split.middleNames === 'BOATENG');
check('the family name', split.lastName === 'MENSAH');
check('two names leave no middle name', splitName('AKUA MENSAH').middleNames === null);
check('one name is a given name alone', splitName('AKUA').lastName === null);

/*
 * The bench case: the analyser holds the first name only, the register holds
 * all three. The parts must come from the source that supplied the whole
 * name, never half from each.
 */
const named = mergePatient({
  lis: { patientName: 'AKUA BOATENG MENSAH', sex: 'Female', age: '22 Year(s)' },
  analyser: { patientName: 'AKUA' },
});
check('the register’s whole name is preferred to the analyser’s first name',
  named.patientName === 'AKUA BOATENG MENSAH', String(named.patientName));
check('and its parts come from that same name',
  named.firstName === 'AKUA' && named.middleNames === 'BOATENG' && named.lastName === 'MENSAH',
  JSON.stringify([named.firstName, named.middleNames, named.lastName]));

/* ============================================================================
   Whose age wins
   ========================================================================= */
console.log('\nThe register is the age; the analyser is a fallback');
console.log('---------------------------------------------------');
/*
 * The fault: the analyser had been given a date of birth nobody checked, the
 * page's own date had not been read, and because a date of birth outranks a
 * stated age the analyser's silently overrode the register's 22 — putting
 * "0 yr" beside a twenty-two-year-old.
 */
const overridden = mergePatient({
  lis: { sex: 'Female', age: '22 Year(s)' },
  analyser: { age: '0', birthDate: '2026-06-01' },
  specimenDate: on,
});
check('an analyser date of birth the page contradicts is discarded',
  overridden.age === 22, `${overridden.age}`);
check('and the panel is told why', overridden.notes.some(n => /analyser/i.test(n) && /page is used/i.test(n)),
  JSON.stringify(overridden.notes));

const agreeing = mergePatient({
  lis: { sex: 'Female', age: '66 Year(s)' }, analyser: { birthDate: '1960-03-05' }, specimenDate: on,
});
check('an analyser date of birth the page agrees with is used',
  agreeing.age === 66 && agreeing.sources.age === 'derived', `${agreeing.age} via ${agreeing.sources.age}`);

const onlyAnalyser = mergePatient({ lis: {}, analyser: { birthDate: '1960-03-05' }, specimenDate: on });
check('and so is one the page says nothing about', onlyAnalyser.age === 66, `${onlyAnalyser.age}`);

const infant = mergePatient({ lis: { sex: 'Male', age: '11 Month(s)' }, analyser: {}, specimenDate: on });
check('an infant stays an infant through the merge',
  infant.age === 0 && infant.ageDetail?.label === '11 months', JSON.stringify(infant.ageDetail));

/* ============================================================================
   The analyser is ignored where the page has spoken
   ========================================================================= */
console.log('\nA disagreement is not a question');
console.log('--------------------------------');
/*
 * The bench saw "Female - 29 years AGE DIFFERS" on a patient whose page said
 * exactly 29. The system had already decided correctly and was warning about
 * it anyway, on a panel whose whole purpose is speed. The page is the
 * patient's record: where the analyser disagrees it is ignored, and the
 * disagreement is written down rather than raised.
 */
const disagreeing = mergePatient({
  lis: { sex: 'Female', age: '32 Year(s)', birthDate: '05-03-1994' },
  analyser: { sex: 'Male', age: '0', birthDate: '2026-06-01' },
  specimenDate: '2026-11-30 14:24',
});
check('the page decides the age', disagreeing.age === 32, String(disagreeing.age));
check('the page decides the sex', disagreeing.sex === 'F', String(disagreeing.sex));
check('the page decides the date of birth', disagreeing.birthDate === '1994-03-05', String(disagreeing.birthDate));
check('and nothing is raised as a conflict', disagreeing.conflicts.length === 0,
  JSON.stringify(disagreeing.conflicts));
check('while the disagreement is still on the record',
  disagreeing.notes.some(n => /analyser/i.test(n) && /page is used/i.test(n)),
  JSON.stringify(disagreeing.notes));

/* ============================================================================
   Every calculated parameter can reach its box
   ========================================================================= */
console.log('\nA calculated parameter is matched like a measured one');
console.log('------------------------------------------------------');
/*
 * The eGFR populated on some service templates and not others. A calculated
 * result is matched to its box by the same dictionary as a measured one, and
 * nine of the fifteen were not in it — so they filled only where a form
 * happened to spell the row close enough to the equation's own name. A
 * template writing "E.G.F.R" or the name in full was silently left blank.
 */
for (const formula of BUILT_IN_FORMULAS) {
  if (seenFormulas.has(formula.name)) continue;
  seenFormulas.add(formula.name);
  check(`${formula.name} is in the dictionary`, canonicalAnalyte(formula.name) !== null,
    'a form asking for it by another name cannot be matched');
}
for (const [calculated, field] of [
  ['eGFR', 'E.G.F.R'],
  ['eGFR', 'ESTIMATED GLOMERULAR FILTRATION RATE'],
  ['eGFR', 'eGFR (CKD-EPI)'],
  ['Urea creatinine ratio', 'UREA/CREATININE RATIO'],
  ['Corrected calcium', 'ADJUSTED CALCIUM'],
  ['Non-HDL cholesterol', 'NON-HDL'],
  ['Transferrin saturation', 'TSAT'],
]) {
  check(`${calculated} reaches a box labelled ${field}`,
    matchAnalyte(calculated, calculated, field).score >= MATCH_FILL_THRESHOLD,
    String(matchAnalyte(calculated, calculated, field).score));
}
/* Still conservative: an abbreviation two parameters share is left out. */
check('A/G is still refused, being an antigen elsewhere',
  matchAnalyte('Albumin globulin ratio', 'Albumin globulin ratio', 'A/G RATIO').score < MATCH_FILL_THRESHOLD);

/* ============================================================================
   The memory keeps no patient detail
   ========================================================================= */
console.log('\nWhat the memory is allowed to keep');
console.log('----------------------------------');
check('a name becomes a shape', shapeOf('AKUA BOATENG MENSAH') === 'AAAA AAAAAAA AAAAAA', String(shapeOf('AKUA BOATENG MENSAH')));
check('an age becomes a shape', shapeOf('22 Year(s)') === 'NN Aaaa(a)', String(shapeOf('22 Year(s)')));
check('a patient number becomes a shape', shapeOf('AS-A07-BBB1234') === 'AA-ANN-AAANNNN', String(shapeOf('AS-A07-BBB1234')));
check('a date becomes a shape', shapeOf('08-04-2004') === 'NN-NN-NNNN');
check('nothing becomes nothing', shapeOf('') === null && shapeOf(null) === null);
check('no digit of any value survives',
  !/\d/.test([shapeOf('AKUA BOATENG MENSAH'), shapeOf('22 Year(s)'), shapeOf('AS-A07-BBB1234'), shapeOf('08-04-2004')].join('')));

/* ============================================================================
   The real scraper, against a real LHIMS result page, in a real browser
   ----------------------------------------------------------------------------
   The page below is the shape of LHIMS's updatePathologyServiceTemplate.php
   with every identifying field replaced by an invented one.
   ========================================================================= */
console.log('\nReading a LHIMS result page');
console.log('---------------------------');

const PAGE = `<!doctype html><html><body>
<div class="panel-heading">Patient Details</div>
<div class="tab">Basic Information</div>
<div class="row">
  <div class="col-photo">
    <img alt=""><div class="pid">AS-A07-BBB1234</div>
    <span class="label label-danger">GHS 100.00 Due</span>
  </div>
  <div class="col-admin-name">
    <label><b>Patient Name</b></label>
    <select><option>Select Patient Name</option><option>AKUA BOATENG MENSAH</option></select>
    <span>Patient No.</span>
  </div>
  <div class="col-basics">
    <h4>AKUA BOATENG MENSAH</h4>
    <div>Female <i class="fa fa-pencil"></i> - 22 Year(s) <i class="fa fa-pencil"></i></div>
    <div>08-04-2004 <i class="fa fa-calendar"></i></div>
    <div><b>Allergies:</b> -</div><div><b>Patient Tags:</b></div>
  </div>
  <div class="col-admin">
    <div><b>Membership Type:</b> Retail</div>
    <div><b>Attendance Date:</b> 27-11-2026</div>
    <div><b>NHIA No.</b> 40000001</div>
    <div><b>Health Insurance Number:</b> 40000001</div>
    <div><b>Birth Certificate Number :</b> NA</div>
  </div>
  <div class="col-flags">
    <div><b>Blood Group:</b> NA</div><div><b>Is Deceased ?</b> No</div>
    <div><b>Is Pregnant ?</b> No</div><div><b>Is Staff Patient ?:</b> No</div>
  </div>
</div>
<div class="panel-heading">Sample Details</div>
<table class="table">
  <thead><tr><th>Sr No</th><th>Sample Name</th><th>Sample Status</th><th>Sample Barcode</th>
  <th>Collection Date</th><th>Collection Time</th><th>Collection Location</th></tr></thead>
  <tbody><tr><td>1</td><td>Blood</td><td>Accepted</td><td>9900112233</td>
  <td>27-11-2026</td><td>09:59 AM</td><td>St Elizabeth Hospital</td></tr></tbody>
</table>
<div class="panel-heading">Service Parameters</div>
<table class="table">
  <tr><td>UREA*</td><td><input name="urea"></td><td><select><option>mmol/L</option></select></td><td>1.67-8.35</td></tr>
  <tr><td>Urea Creatinine Ratio*</td><td><input name="ucr"></td><td></td><td>40-100</td></tr>
</table>
</body></html>`;

/* An infant, to prove the unit survives the whole way through the page. */
const INFANT_PAGE = PAGE
  .replace('22 Year(s)', '11 Month(s)')
  .replace('08-04-2004', '10-01-2026')
  .replace('AKUA BOATENG MENSAH', 'KOFI ASANTE');

let chromium = null;
try {
  const { createRequire } = await import('node:module');
  chromium = createRequire(import.meta.url)('playwright').chromium;
} catch {
  try { chromium = (await import('playwright')).chromium; } catch { chromium = null; }
}
if (!chromium) {
  console.log('  SKIP  the page checks need Playwright, which is not installed here');
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'extension', 'bubble.js'), 'utf8');

/** One function, lifted verbatim out of the extension so the real code runs. */
function lift(name) {
  const start = source.indexOf(`\n  function ${name}(`);
  if (start < 0) throw new Error(`${name} is no longer in bubble.js — this check is testing nothing.`);
  let depth = 0, started = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') { depth++; started = true; }
    else if (source[i] === '}') { depth--; if (started && depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`${name} could not be read out of bubble.js.`);
}
function liftBlock(pattern, what) {
  const match = pattern.exec(source);
  if (!match) throw new Error(`${what} is no longer in bubble.js — this check is testing nothing.`);
  return match[0];
}

const harness = (memory, patientId = 'AS-A07-BBB1234') => `
  const MEMORY = ${JSON.stringify(memory)};
  const PATIENT_ID = ${JSON.stringify(patientId)};
  const squash = v => String(v ?? '').replace(/[\\u00a0\\s]+/g, ' ').trim();
  const elements = { host: null };
  const state = { adapter: { memory: MEMORY } };
  function textOf(el) {
    if (!el) return '';
    if ('value' in el && el.tagName !== 'BUTTON') return String(el.value ?? '').trim();
    return squash(el.textContent);
  }
  ${liftBlock(/const DEMOGRAPHIC_LABELS = \[[\s\S]*?\n  \];/, 'DEMOGRAPHIC_LABELS')}
  ${liftBlock(/const AGE_SHAPE = .*;/, 'AGE_SHAPE')}
  ${liftBlock(/const SEX_SHAPE = .*;/, 'SEX_SHAPE')}
  ${liftBlock(/const DATE_SHAPE = .*;/, 'DATE_SHAPE')}
  ${liftBlock(/const NOT_A_NAME = .*;/, 'NOT_A_NAME')}
  ${liftBlock(/const PLACEHOLDER = .*;/, 'PLACEHOLDER')}
  ${liftBlock(/const FIELD_CAPTION = .*;/, 'FIELD_CAPTION')}
  ${liftBlock(/const FIELD_SHAPES = \{[\s\S]*?\n  \};/, 'FIELD_SHAPES')}
  let demographicsTrace = [];
  ${lift('looksLikeName')}
  ${lift('splitName')}
  ${lift('traceFound')}
  ${lift('traceMissed')}
  ${lift('recalledPlaces')}
  ${lift('readRemembered')}
  ${lift('cssPathOf')}
  ${lift('pickBirthDate')}
  ${lift('isoFromLoose')}
  ${lift('pad')}
  ${lift('readSampleDetails')}
  ${lift('blockText')}
  ${lift('holdsIdentifier')}
  ${lift('readPatientHeader')}
  ${lift('detectDemographics')}
  const out = detectDemographics([{ kind: 'patient', value: PATIENT_ID, label: 'Patient' }]);
  return { out, trace: demographicsTrace };
`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(PAGE);
  const first = await page.evaluate(new Function(harness([])));
  const read = first.out;

  check('the whole name is read off the page', read.patientName === 'AKUA BOATENG MENSAH', String(read.patientName));
  /*
   * LHIMS puts a Patient Name dropdown on the result page whose first option
   * reads "Select Patient Name", and the caption walk took that as the
   * patient — so the panel named the dropdown's instruction where the page's
   * own heading said who the patient was.
   */
  check('a dropdown\u2019s own instruction is not taken for a name',
    read.patientName !== 'Select Patient Name', String(read.patientName));
  /*
   * "Patient No." is a column heading, and the panel showed it where the
   * patient's name belongs on a page whose own heading said who she was.
   */
  check('a field caption is not taken for a name either',
    read.patientName !== 'Patient No.', String(read.patientName));
  check('and split into its parts',
    read.firstName === 'AKUA' && read.middleNames === 'BOATENG' && read.lastName === 'MENSAH',
    JSON.stringify([read.firstName, read.middleNames, read.lastName]));
  check('"Basic Information" is not taken for a name', read.patientName !== 'Basic Information');
  check('the sex is read', read.sex === 'Female', String(read.sex));
  check('the age is read WITH its unit', read.age === '22 Year(s)', String(read.age));
  check('the date of birth is read, and not the attendance date',
    read.birthDate === '08-04-2004', String(read.birthDate));
  check('the patient number is read', read.patientId === 'AS-A07-BBB1234', String(read.patientId));

  check('the sample barcode is read', read.sampleBarcode === '9900112233', String(read.sampleBarcode));
  check('the collection date is read', read.specimenDate === '27-11-2026', String(read.specimenDate));
  check('the collection time is read, not the next column heading',
    read.collectionTime === '09:59 AM', String(read.collectionTime));
  check('the collection location is read', read.collectionLocation === 'St Elizabeth Hospital');
  check('the sample name is read', read.sampleName === 'Blood');

  /* The whole point: the page and the analyser together. */
  const merged = mergePatient({
    lis: read,
    analyser: { patientName: 'AKUA', age: '0', birthDate: '2026-06-01' },
    specimenDate: '2026-11-27 09:59',
  });
  check('end to end, the patient is 22 and not 0', merged.age === 22, `${merged.age}`);
  check('end to end, the name is whole', merged.patientName === 'AKUA BOATENG MENSAH');
  check('end to end, the sex is known', merged.sex === 'F');

  /* An infant, where reading the unit is the whole of the matter. */
  await page.setContent(INFANT_PAGE);
  const baby = (await page.evaluate(new Function(harness([])))).out;
  check('an infant\u2019s age is read as months', baby.age === '11 Month(s)', String(baby.age));
  const babyMerged = mergePatient({ lis: baby, analyser: {}, specimenDate: '2026-11-27 09:59' });
  check('and survives the merge as months',
    babyMerged.age === 0 && babyMerged.ageDetail?.label === '10 months',
    JSON.stringify(babyMerged.ageDetail));

  /* ---------------------------------------------------------------- memory */
  console.log('\nWhat the form taught it');
  console.log('-----------------------');
  const learned = first.trace.filter(e => String(e.locator).startsWith('css:'));
  check('where each detail was found is reported back', learned.length >= 4,
    JSON.stringify(first.trace.map(e => `${e.field}@${e.strategy}`)));
  check('the name is remembered by its own element',
    learned.some(e => e.field === 'patientName' && /h4$/.test(e.locator)),
    JSON.stringify(learned.find(e => e.field === 'patientName')));
  check('the sample table is remembered by column heading',
    first.trace.some(e => e.field === 'sampleBarcode' && e.locator === 'column:Sample Barcode'));

  const memory = learned.map(e => ({ field: e.field, strategy: e.strategy, locator: e.locator, taught: false }));
  await page.setContent(PAGE);
  const second = await page.evaluate(new Function(harness(memory)));
  check('a second visit reads the same values from the remembered places',
    second.out.patientName === 'AKUA BOATENG MENSAH' && second.out.sex === 'Female'
    && second.out.age === '22 Year(s)' && second.out.birthDate === '08-04-2004',
    JSON.stringify(second.out));
  /*
   * The block that holds the sex also holds the name, the age and the date.
   * A remembered PLACE must still be read through the shape, or the sex
   * comes back as the whole paragraph.
   */
  check('and a remembered place is still read through the shape',
    second.out.sex === 'Female' && !/Year/.test(String(second.out.sex)), String(second.out.sex));

  /* A page that has been redesigned must read correctly, not read stale. */
  const MOVED = PAGE.replace('<h4>AKUA BOATENG MENSAH</h4>', '<h2>AKUA BOATENG MENSAH</h2>');
  await page.setContent(MOVED);
  const moved = await page.evaluate(new Function(harness(memory)));
  check('a form that has been redesigned still reads correctly',
    moved.out.patientName === 'AKUA BOATENG MENSAH' && moved.out.age === '22 Year(s)',
    JSON.stringify(moved.out));
  check('and the place that stopped working is reported as a miss',
    moved.trace.some(e => e.missed), JSON.stringify(moved.trace.filter(e => e.missed)));
  /* ============================================================================
     The patient on the page, not another patient on the page
     ----------------------------------------------------------------------------
     A result page carries more than one person's details. A picker, a previous
     -visits list or an inline editor can hold a name, a sex, an age and a date
     in a tighter block than the patient's own — and the block with the most of
     those, tightest first, was then somebody else.

     The bench saw "Female - 18 months" and a stranger's name on a male infant.
     Sex drives eGFR and every paediatric reference interval.
     ========================================================================= */
  console.log('\nThe block that is actually this patient');
  console.log('---------------------------------------');

  const CROWDED = `<!doctype html><html><body>
  <div class="picker">
    <span>Nana Othername</span>
    <span>Female</span>
    <span>34 Year(s)</span>
    <span>03-03-1992</span>
  </div>
  <div class="row">
    <div class="col-photo"><div class="pid">AR-A05-TEST9999</div></div>
    <div class="col-basics">
      <h4>KWAME TESTPATIENT ADDO</h4>
      <div>Male
        <select name="sex"><option>Select Gender</option><option selected>Male</option><option>Female</option></select>
      </div>
      <div>- 18 Month(s)</div>
      <div>28-05-2025</div>
    </div>
    <div class="col-admin"><div><b>Attendance Date:</b> 28-11-2026</div></div>
  </div>
  </body></html>`;

  {
    await page.setContent(CROWDED);
    const crowded = (await page.evaluate(new Function(harness([], 'AR-A05-TEST9999')))).out;

    check('the sex is this patient\u2019s, not another row\u2019s',
      crowded.sex === 'Male', String(crowded.sex));
    check('the name is this patient\u2019s', crowded.patientName === 'KWAME TESTPATIENT ADDO',
      String(crowded.patientName));
    check('the age is this patient\u2019s', crowded.age === '18 Month(s)', String(crowded.age));
    check('and the date of birth is this patient\u2019s',
      crowded.birthDate === '28-05-2025', String(crowded.birthDate));

    const asInfant = mergePatient({ lis: crowded, analyser: {}, specimenDate: '2026-11-28 15:02' });
    check('so the merged patient is a male infant',
      asInfant.sex === 'M' && asInfant.ageDetail?.label === '18 months',
      JSON.stringify([asInfant.sex, asInfant.ageDetail?.label]));

    /*
     * A control's options are the choices on offer, not this patient's
     * details. An inline sex editor listing Female before Male contributed
     * both words to the block, and the first one found won.
     */
    await page.setContent(`<!doctype html><html><body><div class="row">
      <div class="pid">AR-A05-TEST9999</div>
      <h4>KOFI TESTPATIENT</h4>
      <div>Sex:
        <select name="sex"><option>Female</option><option selected>Male</option></select>
      </div>
      <div>18 Month(s)</div><div>28-05-2025</div>
    </div></body></html>`);
    const chooser = (await page.evaluate(new Function(harness([], 'AR-A05-TEST9999')))).out;
    check('an unselected option is not read as the patient\u2019s sex',
      chooser.sex === 'Male', String(chooser.sex));

    /*
     * textContent runs adjacent elements together, so a sex in its own span
     * beside a name in another read as "MensahMale" and the word boundary
     * that finds it was not there.
     */
    await page.setContent('<!doctype html><html><body><div class="row">'
      + '<div class="pid">AR-A05-TEST9999</div>'
      + '<span>AMA TESTPATIENT</span><span>Female</span><span>18 Month(s)</span><span>28-05-2025</span>'
      + '</div></body></html>');
    const abutting = (await page.evaluate(new Function(harness([], 'AR-A05-TEST9999')))).out;
    check('details in abutting elements are still read',
      abutting.sex === 'Female' && abutting.age === '18 Month(s)',
      JSON.stringify([abutting.sex, abutting.age]));
  }
} finally {
  await browser.close();
}

/* ============================================================================
   The eGFR box, and the unit its template happens to state
   ----------------------------------------------------------------------------
   The ratio beside it populated and the eGFR did not, on the same patient and
   the same creatinine. The ratio's box states no unit at all; the eGFR's said
   ml/min/1.73m^2 where the equation says mL/min/1.73m2, and a unit that
   cannot be reconciled is a mismatch, which is refused rather than written.

   They are the same unit. So is 1.73m2, 1.73 m^2, 1.73m² and 1.73sqm, and a
   template may write any of them.
   ========================================================================= */
console.log('\nEvery way a template writes the eGFR unit');
console.log('-----------------------------------------');
for (const unit of ['mL/min/1.73m2', 'ml/min/1.73m^2', 'ml/min/1.73m2',
  'mL/min/1.73 m^2', 'mL/min/1.73m\u00b2', 'ml/min/1.73sqm', 'ml/min per 1.73m2']) {
  const outcome = reconcileUnit({ value: '80', readingUnit: 'mL/min/1.73m2', fieldUnit: unit, analyte: 'eGFR' });
  check(`a box stating ${unit} is populated`, mayFill(outcome.verdict), outcome.verdict);
}
/*
 * mL/min is NOT the same unit: that is a raw clearance, not one normalised
 * to body surface area. Refusing it is correct, and quietly equating them
 * would put one quantity in the other's box.
 */
check('a box stating mL/min alone is still refused, being a different quantity',
  !mayFill(reconcileUnit({ value: '80', readingUnit: 'mL/min/1.73m2', fieldUnit: 'mL/min', analyte: 'eGFR' }).verdict));

/*
 * The trap the normaliser was written around. 10^9 flattened reads as one
 * hundred and nine, which is a different unit and a silently wrong one.
 */
console.log('\nAnd the exponents that must NOT be flattened');
console.log('--------------------------------------------');
check('10^9/L and 10^6/uL stay different units', !sameUnit('10^9/L', '10^6/uL'));
check('10^9/L is not one hundred and nine per litre', !sameUnit('10^9/L', '109/L'));
check('while the ways of writing it still agree',
  sameUnit('10^9/L', '10*9/L') && sameUnit('10^9/L', 'x10(9)/L') && sameUnit('10^9/L', '10e9/L'));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
