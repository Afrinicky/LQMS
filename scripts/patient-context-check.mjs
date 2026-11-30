/**
 * Who the patient is, and where each detail came from.
 *
 * A derived result often needs the patient and not only the specimen: an
 * eGFR needs an age and a sex, and the analyser usually has neither. A
 * BT1500 export carries a name and a number and no date of birth at all.
 * The LIS has all of it, printed at the top of the very page being filled.
 *
 * Two things this has to get right, and both are easy to get wrong quietly:
 *
 *   THE AGE BELONGS TO THE SPECIMEN. A LIS prints the age the patient is
 *   today. A sample drawn in June and entered in November belongs to the age
 *   they were in June, which across a birthday is a different number and
 *   across a paediatric band a different reference interval.
 *
 *   A DISAGREEMENT IS REPORTED, NOT RESOLVED. Two sources differing on sex or
 *   date of birth may mean the wrong patient, and quietly preferring the more
 *   authoritative one hides exactly the case worth seeing.
 *
 * The page scraper is exercised in a real browser, against a page laid out
 * the way the LIS lays one out — a labelled block and an unlabelled header —
 * running the extension's own code rather than a copy of it.
 *
 *   npx tsx scripts/patient-context-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mergePatient, readBirthDate, readSex, readAge, ageOn, missingFor,
} from '../shared/constants/patientContext.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

console.log('\nReading what a page prints');
console.log('--------------------------');
check('Male and Female are read', readSex('Male') === 'M' && readSex('Female') === 'F');
check('and nothing else is turned into a sex', readSex('NA') === null && readSex('') === null);
check('"66 Year(s)" is 66 years', readAge('66 Year(s)') === 66);

console.log('\nDates, in whichever order the LIS writes them');
console.log('---------------------------------------------');
check('17-09-1984 can only be day first', readBirthDate('17-09-1984').date === '1984-09-17');
check('an ISO date is taken as written', readBirthDate('1960-03-05').date === '1960-03-05');
/*
 * 05-03-1960 is 5 March or 3 May and the date alone cannot say which. The age
 * printed beside it can: only one reading gives 66 at the specimen date.
 */
check('an ambiguous date is settled by the age printed beside it',
  readBirthDate('05-03-1960', 66, '2026-11-26').date === '1960-03-05');
check('with nothing to settle it, day first is taken and said to be assumed',
  readBirthDate('05-03-1960').date === '1960-03-05' && readBirthDate('05-03-1960').assumed);

console.log('\nThe age is the age at the specimen');
console.log('----------------------------------');
check('born 1984-09-17, sampled 2026-06-14, is 41', ageOn('1984-09-17', '2026-06-14') === 41);
check('the day before the birthday is still 41', ageOn('1984-09-17', '2026-09-16') === 41);
check('the birthday itself is 42', ageOn('1984-09-17', '2026-09-17') === 42);
const stale = mergePatient({
  lis: { sex: 'Male', birthDate: '17-09-1984', age: '42 Year(s)' },
  specimenDate: '2026-06-14 09:00',
});
check('a page showing 42 today gives 41 at a June specimen', stale.age === 41, String(stale.age));
check('and the difference is stated rather than hidden',
  stale.notes.some(note => note.includes('42') && note.includes('41')), JSON.stringify(stale.notes));

console.log('\nThe two sources together');
console.log('------------------------');
const whole = mergePatient({
  lis: { patientId: 'AR-A09-AAX4821', patientName: 'KWAME TESTER', sex: 'Male', birthDate: '05-03-1960', age: '66 Year(s)' },
  analyser: { patientId: 'AAX4821', patientName: 'KWAME TESTER' },
  specimenDate: '2026-11-26 13:39',
});
check('the page supplies the sex the analyser never had', whole.sex === 'M' && whole.sources.sex === 'lis');
check('and the age, worked out rather than taken on trust',
  whole.age === 66 && whole.sources.age === 'derived');
check('the full patient number is preferred to the short form', whole.patientId === 'AR-A09-AAX4821');
check('and nothing is in conflict', whole.conflicts.length === 0);

const clash = mergePatient({
  lis: { sex: 'Female', birthDate: '11-11-1995' },
  analyser: { sex: 'Male', birthDate: '17-09-1984' },
  specimenDate: '2026-11-26',
});
/*
 * The page is the patient's record and the analyser holds whatever was typed
 * at the bench. Where they disagree the page is taken and the analyser's
 * value is IGNORED — not raised. A warning beside a detail the system has
 * already decided correctly is noise on a panel that exists for speed, and
 * it was appearing on patients whose page said exactly the right thing.
 *
 * The disagreement is still written down, because it belongs on the record.
 */
check('a sex that disagrees is decided by the page, not raised',
  clash.sex === 'F' && clash.conflicts.length === 0, JSON.stringify([clash.sex, clash.conflicts]));
check('and is written down as a note',
  clash.notes.some(n => /sex/i.test(n) && /page is used/i.test(n)), JSON.stringify(clash.notes));
check('a date of birth that disagrees likewise',
  clash.birthDate === '1995-11-11'
  && clash.notes.some(n => /date of birth/i.test(n) && /page is used/i.test(n)),
  JSON.stringify([clash.birthDate, clash.notes]));
check('and the register is still what is used, having said so',
  clash.sex === 'F' && clash.birthDate === '1995-11-11');

console.log('\nWhat is absent stays absent');
console.log('---------------------------');
const bare = mergePatient({ analyser: { patientName: 'SOMEBODY' }, specimenDate: '2026-11-26' });
check('no sex is invented', bare.sex === null);
check('no age is invented', bare.age === null);
check('and a calculation is told exactly what it lacks',
  JSON.stringify(missingFor(bare, ['age', 'sex'])) === JSON.stringify(['age', 'sex']));
check('while what IS known is not reported missing',
  missingFor(whole, ['age', 'sex']).length === 0);
/*
 * An age the analyser carries is not thrown away. It is the only age there is
 * when the register holds no date of birth, and where both state one the
 * register is taken and the difference reported.
 */
const fromAnalyser = mergePatient({ analyser: { age: '54' }, specimenDate: '2026-11-26' });
check('an age the analyser sent is used when nothing else has one',
  fromAnalyser.age === 54 && fromAnalyser.sources.age === 'analyser', JSON.stringify(fromAnalyser.age));
const ageClash = mergePatient({ lis: { age: '60 Year(s)' }, analyser: { age: '54' }, specimenDate: '2026-11-26' });
check('where the two disagree the register is taken', ageClash.age === 60 && ageClash.sources.age === 'lis');
check('and the disagreement is noted rather than raised',
  ageClash.conflicts.length === 0
  && ageClash.notes.some(n => /analyser was given an age/i.test(n)),
  JSON.stringify([ageClash.conflicts, ageClash.notes]));
const agreeing = mergePatient({ lis: { age: '60' }, analyser: { age: '60' }, specimenDate: '2026-11-26' });
check('agreeing ages raise nothing and say nothing', agreeing.conflicts.length === 0
  && !agreeing.notes.some(n => /analyser was given an age/i.test(n)), JSON.stringify(agreeing.notes));
const dated = mergePatient({
  lis: { birthDate: '05-03-1960', age: '66' }, analyser: { age: '40' }, specimenDate: '2026-11-26',
});
check('a date of birth outranks an age the analyser was given', dated.age === 66);
check('but a wildly different one is said out loud',
  dated.notes.some(note => note.includes('40')), JSON.stringify(dated.notes));

const typed = mergePatient({ lis: { sex: 'Female' }, manual: { sex: 'Male' }, specimenDate: '2026-11-26' });
check('a detail entered by hand takes precedence, and is marked as entered',
  typed.sex === 'M' && typed.sources.sex === 'manual');

/* ==========================================================================
   The page itself
   ======================================================================== */
console.log('\nReading it off a real page');
console.log('--------------------------');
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

/** A const declaration, lifted the same way. */
function liftConst(name) {
  const start = source.indexOf(`\n  const ${name} = [`);
  if (start < 0) throw new Error(`${name} is no longer in bubble.js — this check is testing nothing.`);
  let depth = 0, started = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '[') { depth++; started = true; }
    else if (source[i] === ']') { depth--; if (started && depth === 0) return `${source.slice(start, i + 1)};`; }
  }
  throw new Error(`${name} could not be read out of bubble.js.`);
}

/** A const or block, lifted verbatim so the real code runs. */
function liftBlock(pattern) {
  const match = pattern.exec(source);
  if (!match) throw new Error(`${pattern} is no longer in bubble.js — this check is testing nothing.`);
  return match[0];
}

const harness = `
  ${liftConst('DEMOGRAPHIC_LABELS')}
  const squash = value => String(value ?? '').replace(/[\\u00a0\\s]+/g, ' ').trim();
  const elements = { host: null };
  function textOf(el) {
    if (!el) return '';
    if ('value' in el && el.tagName !== 'BUTTON') return String(el.value ?? '').trim();
    return squash(el.textContent);
  }
  const state = { adapter: { memory: [] } };
  let demographicsTrace = [];
  ${liftBlock(/const AGE_SHAPE = .*;/)}
  ${liftBlock(/const SEX_SHAPE = .*;/)}
  ${liftBlock(/const DATE_SHAPE = .*;/)}
  ${liftBlock(/const NOT_A_NAME = .*;/)}
  ${liftBlock(/const PLACEHOLDER = .*;/)}
  ${liftBlock(/const FIELD_CAPTION = .*;/)}
  ${liftBlock(/const FIELD_SHAPES = \{[\s\S]*?\n  \};/)}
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
  ${lift('detectDemographics')}
  ${lift('blockText')}
  ${lift('holdsIdentifier')}
  ${lift('readPatientHeader')}
  return detectDemographics([]);
`;

/*
 * The page as the LIS draws it: a heading, then the sex, age and date of
 * birth as bare text with no captions, and the rest in labelled rows.
 */
const PAGE = `<!doctype html><html><body>
  <div id="patient">
    <div class="photo"><span>AR-A09-AAX4821</span></div>
    <div class="basics">
      <h3>KWAME TESTER</h3>
      <div>Male - 66 Year(s)</div>
      <div>05-03-1960</div>
    </div>
    <div class="admin">
      <div><b>Attendance Date:</b> 26-11-2026</div>
      <div><b>NHIA No.</b> 00000000</div>
      <div><b>Blood Group:</b> NA</div>
      <div><b>Is Deceased ?</b> No</div>
    </div>
  </div>
  <table><tr><td>UREA</td><td><input name="urea"></td><td>mmol/L</td></tr></table>
</body></html>`;

/* A second layout: everything labelled, nothing to infer. */
const LABELLED = `<!doctype html><html><body>
  <dl>
    <dt>Patient Name</dt><dd>ADWOA TESTER</dd>
    <dt>Gender</dt><dd>Female</dd>
    <dt>D.O.B.</dt><dd>1995-11-11</dd>
    <dt>Specimen Date</dt><dd>2026-11-26</dd>
  </dl>
</body></html>`;

/*
 * A real browser, where there is one. Playwright is not a dependency of this
 * project — it is present on the machines that have it — so where it is
 * absent the page checks are reported as not run rather than failing a build
 * over a tool that was never required.
 */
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

const browser = await chromium.launch();
try {
  const page = await browser.newPage();

  await page.setContent(PAGE);
  const header = await page.evaluate(new Function(harness));
  check('the sex is read from an unlabelled patient header', header.sex === 'Male', JSON.stringify(header));
  /*
   * WITH its unit. A bare '66' was what this used to assert, and reading an
   * age without its unit is how '11 Month(s)' became eleven years old.
   */
  check('and the age, with the unit it was written in',
    header.age === '66 Year(s)', JSON.stringify(header.age));
  check('and the date of birth', header.birthDate === '05-03-1960', JSON.stringify(header));
  /*
   * The attendance date is elsewhere on the same page. It must not be taken
   * for the date of birth, which is what reading "the first date on the page"
   * would have done.
   */
  check('the attendance date is not mistaken for the date of birth',
    header.birthDate !== '26-11-2026', JSON.stringify(header.birthDate));
  check('and is itself read, from its own label', header.specimenDate === '26-11-2026', JSON.stringify(header.specimenDate));
  check('"NA" is not carried as a value', !Object.values(header).includes('NA'), JSON.stringify(header));

  await page.setContent(LABELLED);
  const labelled = await page.evaluate(new Function(harness));
  check('a fully labelled page is read from its labels',
    labelled.sex === 'Female' && labelled.birthDate === '1995-11-11' && labelled.patientName === 'ADWOA TESTER',
    JSON.stringify(labelled));

  /*
   * Together: what the page gave, merged with what the analyser gave, at the
   * specimen date the analyser stamped.
   */
  const merged = mergePatient({
    lis: { sex: header.sex, birthDate: header.birthDate, age: header.age, patientName: 'KWAME TESTER' },
    analyser: { patientId: 'AAX4821' },
    specimenDate: '2026-11-26 13:39',
  });
  check('read off the page and merged, the patient is male, 66',
    merged.sex === 'M' && merged.age === 66, JSON.stringify({ sex: merged.sex, age: merged.age }));
  check('with the ambiguous date settled by the age on the page', merged.birthDate === '1960-03-05');
  check('and an eGFR would now have everything it needs',
    missingFor(merged, ['age', 'sex']).length === 0);

  /*
   * A page where the LIS has the field but nothing in it. "NA" is the absence
   * of a value, and carried through it would become a sex, then a note that
   * the two sources disagree about one.
   */
  await page.setContent(`<!doctype html><html><body><dl>
    <dt>Gender</dt><dd>NA</dd>
    <dt>D.O.B.</dt><dd>-</dd>
    <dt>Patient Name</dt><dd>ADWOA TESTER</dd>
  </dl></body></html>`);
  const empty = await page.evaluate(new Function(harness));
  check('a field holding "NA" is read as holding nothing',
    empty.sex === undefined, JSON.stringify(empty));
  check('and a field holding a dash likewise', empty.birthDate === undefined, JSON.stringify(empty));
  check('while the field beside them is still read', empty.patientName === 'ADWOA TESTER');
  check('so nothing invents a sex the register never gave',
    mergePatient({ lis: { sex: empty.sex }, analyser: { sex: 'Male' } }).conflicts.length === 0);

  await page.setContent('<!doctype html><html><body><p>Nothing here.</p></body></html>');
  const nothing = await page.evaluate(new Function(harness));
  check('a page with no patient on it yields nothing rather than guesses',
    Object.keys(nothing).length === 0, JSON.stringify(nothing));
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
