/**
 * The BT1500's export file, and the three ways to read it wrongly.
 *
 * A BT1500 has no interface of its own: it is driven by software on an
 * attached PC, and that software holds the serial port. Two programs cannot
 * hold one COM port, so taking results over the cable means displacing the
 * software the laboratory runs the analyser with. The same software will write
 * every result to a folder instead — "Fixed Length (separator |)" or "CSV
 * Format (separator ;)" under Export Data — and a folder can be read by
 * anything. That is the route this covers.
 *
 * Both options are the same twenty-four fields and differ only in separator,
 * so both are read, and this proves they come out identical.
 *
 * Three traps are held shut here. Each would produce a plausible wrong number
 * rather than an error, which is the only kind of defect worth this much
 * scaffolding:
 *
 *   The result is in the FIRST unit. Field 15 is the reading in field 11.
 *   Field 14 is the factor to field 13's unit and field 18 is that converted
 *   value — which the analyser leaves at 0. A reader that took field 18 would
 *   file every result as zero.
 *
 *   The minimum and maximum are in that same first unit, so they belong with
 *   the reading. The export carries no date of birth, so this laboratory's
 *   age-banded intervals cannot be applied to it and the analyser's own range
 *   is the only one there is. It has to survive as far as the report.
 *
 *   One line is one result, not one sample. A panel is consecutive lines under
 *   one patient code; a file is a whole morning. Ungrouped, a report would be
 *   printed per analyte.
 *
 * The fixtures are this laboratory's own two files with the names, sample
 * codes and run date replaced. Every analytical field — value, unit, factor,
 * flag, minimum, maximum — is exactly as the analyser wrote it.
 *
 *   npx tsx scripts/bt1500-export-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseBt1500Export, looksLikeBt1500Export, looksLikeBt1500,
  detectProtocol, parseFor, splitTransmissions, splitReferenceRange,
} from '../server/services/instrumentBridge/protocols.ts';
import { mapAnalyte, LINK_PROTOCOLS, LINK_PROTOCOL_LABELS } from '../shared/constants/instruments.ts';
import { globFor } from '../server/services/instrumentBridge/index.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const here = path.dirname(fileURLToPath(import.meta.url));
const read = f => fs.readFileSync(path.join(here, '..', 'tests', 'fixtures', f), 'latin1');
const FIXED = read('bt1500_export_fixed.txt');
const CSV = read('bt1500_export.csv');

console.log('\nThe protocol is offered at all');
console.log('------------------------------');
check('the export file is a protocol a link can be set to', LINK_PROTOCOLS.includes('bt1500_file'));
check('and it is named for what it is, not for the manufacturer',
  /export file/i.test(LINK_PROTOCOL_LABELS.bt1500_file), LINK_PROTOCOL_LABELS.bt1500_file);

console.log('\nRecognising the file');
console.log('--------------------');
for (const [label, text] of [['fixed-width', FIXED], ['CSV', CSV]]) {
  check(`${label}: recognised as an export file`, looksLikeBt1500Export(text));
  check(`${label}: detected without being told`, detectProtocol(text) === 'bt1500_file', String(detectProtocol(text)));
}
check('plain CSV is not mistaken for one', !looksLikeBt1500Export('name,value,unit\nALB,4.1,g/dL'));
check('an ASTM report is not mistaken for one', !looksLikeBt1500Export('1H|\\^&|||Host\r2P|1\r3R|1|^^^ALB|4.1|g/dL\r'));
check('the export file is not mistaken for the serial dialogue', !looksLikeBt1500(FIXED));
/*
 * The file is taken whole and only once it has stopped arriving. A folder
 * sweep reads a complete file; a stream of one is not a stream of records with
 * a terminator, so holding a partial file back is the only safe reading.
 */
check('a file still arriving is held back',
  splitTransmissions(FIXED, 'bt1500_file').complete.length === 0);
check('and a complete one is taken in one piece',
  splitTransmissions(FIXED, 'bt1500_file', { final: true }).complete.length === 1);
check('taken whole, so every sample in it is read',
  parseFor('bt1500_file', splitTransmissions(FIXED, 'bt1500_file', { final: true }).complete[0]).length === 12);

console.log('\nOne line is one result, one sample is one message');
console.log('------------------------------------------------');
const fixed = parseBt1500Export(FIXED);
const csv = parseBt1500Export(CSV);
check('69 result lines became 12 samples', fixed.length === 12, String(fixed.length));
check('and all 69 results were kept', fixed.reduce((n, m) => n + m.results.length, 0) === 69);
check('parseFor routes the protocol to this parser', parseFor('bt1500_file', FIXED).length === 12);
check('each sample keeps only the lines it was built from',
  fixed.every(m => m.raw.split('\n').length === m.results.length));
check('and no sample carries another’s lines',
  fixed.every(m => m.raw.split('\n').every(l => l.startsWith(String(m.sampleId)))));
check('the run time is read from the file, not the clock',
  fixed.every(m => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(m.runAt))), String(fixed[0]?.runAt));

/*
 * The same patient bled twice in one morning is two samples. Keyed on the
 * patient code alone, the second run's results would be appended to the first
 * and a report would carry twelve results where six were measured.
 */
const sep = FIXED.includes('|') ? '|' : ';';
const twoLines = FIXED.split(/\r?\n/).filter(l => l.trim()).slice(0, 2);
const repeated = [...twoLines, ...twoLines.map(l => {
  const f = l.split(sep); f[5] = '23:59:59'; return f.join(sep);
})].join('\n');
const twice = parseBt1500Export(repeated);
check('a patient run twice is two samples, not one', twice.length === 2, String(twice.length));
check('and each holds only its own results', twice.every(m => m.results.length === 2));

console.log('\nThe reading is the measured one, in the unit it was measured in');
console.log('---------------------------------------------------------------');
const byCode = m => Object.fromEntries(m.results.map(r => [r.code, r]));
const lipids = byCode(fixed.find(m => m.results.some(r => r.code === 'HDL')));
const hdl = lipids.HDL;
check('HDL is the value in field 15', hdl?.value === '69.24382', String(hdl?.value));
check('in the unit of field 11', hdl?.unit === 'mg/dL', String(hdl?.unit));
/*
 * The arithmetic that proves which field was read. 69.24382 mg/dL x 0.0259 is
 * 1.79 mmol/L: the same sample either way, but only one of them was measured,
 * and field 18 — where the converted value would sit — is 0.
 */
check('and not the converted value, which the analyser leaves at zero',
  Math.abs(Number(hdl?.value) * 0.0259 - 1.793) < 0.01 && hdl?.value !== '0.00000');
check('no result came through as zero', fixed.every(m => m.results.every(r => Number(r.value) !== 0)),
  JSON.stringify(fixed.flatMap(m => m.results).filter(r => Number(r.value) === 0).slice(0, 2)));
check('every result carries a unit', fixed.every(m => m.results.every(r => r.unit)));

console.log('\nThe analyser’s own reference range');
console.log('-----------------------------------');
check('the range is read from fields 23 and 24', hdl?.referenceRange === '50.00000 to 200.00000', String(hdl?.referenceRange));
check('and splits into a low and a high the report can print',
  splitReferenceRange(hdl?.referenceRange).low === '50.00000'
  && splitReferenceRange(hdl?.referenceRange).high === '200.00000');
check('every result arrived with one', fixed.every(m => m.results.every(r => r.referenceRange)));
/*
 * The analyser holds sex-specific creatinine limits and sends the ones that
 * apply to each sample. Collapsing them to a single range would hand half the
 * laboratory's patients the wrong interval.
 */
const creatinines = [...new Set(fixed.flatMap(m => m.results.filter(r => r.code === 'CRE').map(r => r.referenceRange)))];
check('a parameter sent with different limits per sample keeps each of them',
  creatinines.length >= 2, JSON.stringify(creatinines));
/*
 * A range of zero to zero is the analyser declining to state one, not an
 * interval from nothing to nothing. Reported as a range, every result in the
 * file would be flagged high.
 */
const blanked = (() => {
  const f = CSV.split(/\r?\n/)[0].split(';');
  f[22] = '0.00000'; f[23] = '0.00000';
  return f.join(';');
})();
check('a range of nothing to nothing is not reported as a range',
  parseBt1500Export(blanked)[0]?.results[0]?.referenceRange === null,
  String(parseBt1500Export(blanked)[0]?.results[0]?.referenceRange));

console.log('\nFlags, as the analyser marked them');
console.log('----------------------------------');
const flagged = fixed.flatMap(m => m.results.filter(r => r.flag));
check('31 of the 69 results were flagged', flagged.length === 31, String(flagged.length));
check('and the marks are the analyser’s own',
  flagged.every(r => /^[+~-]+$/.test(String(r.flag))), JSON.stringify([...new Set(flagged.map(r => r.flag))]));
/*
 * A flag has to agree with the range printed beside it, or the report tells
 * the bench two different things about one number.
 */
const raised = flagged.filter(r => r.flag === '+');
check('a result flagged high is above the high limit it was sent with',
  raised.length > 0 && raised.every(r => Number(r.value) > Number(splitReferenceRange(r.referenceRange).high)),
  JSON.stringify(raised.filter(r => Number(r.value) <= Number(splitReferenceRange(r.referenceRange).high)).slice(0, 2)));
const low = flagged.filter(r => r.flag === '-');
check('and one flagged low is below the low limit',
  low.every(r => Number(r.value) < Number(splitReferenceRange(r.referenceRange).low)),
  JSON.stringify(low.filter(r => Number(r.value) >= Number(splitReferenceRange(r.referenceRange).low)).slice(0, 2)));

console.log('\nThe codes this analyser uses');
console.log('----------------------------');
const named = code => mapAnalyte(code, {}, 'bt1500');
for (const [code, expected] of [
  ['TCHO', 'Total cholesterol'], ['TRG', 'Triglycerides'], ['LDLC', 'LDL cholesterol'],
  ['HDL', 'HDL cholesterol'], ['VLDL', 'VLDL cholesterol'], ['IBIL', 'Indirect bilirubin'],
  ['CRE', 'Creatinine'], ['UREA', 'Urea'], ['ALB', 'Albumin'], ['TP', 'Total protein'],
  ['ALT', 'ALT'], ['AST', 'AST'], ['ALP', 'ALP'], ['GGT', 'Gamma GT'],
  ['TBIL', 'Total bilirubin'], ['DBIL', 'Direct bilirubin'],
]) check(`${code} is named ${expected}`, named(code) === expected, named(code));
const codes = [...new Set(fixed.flatMap(m => m.results.map(r => r.code)))];
check('every code in the file resolves to a name', codes.every(c => Boolean(named(c))),
  JSON.stringify(codes.filter(c => !named(c))));
/*
 * AST, ALT and ALP are themselves the names this system keeps those parameters
 * under, so resolving to themselves is the right answer. Every other code in
 * the file has to expand, or it reaches the bench as an analyser mnemonic
 * nobody filed a test under.
 */
check('and only the codes that are already the standard abbreviation stay as they are',
  JSON.stringify(codes.filter(c => named(c) === c).sort()) === JSON.stringify(['ALP', 'ALT', 'AST']),
  JSON.stringify(codes.filter(c => named(c) === c).sort()));

/*
 * What the person setting the link up types into the pattern field, and what
 * it has to mean. A bench typed "txt" and every export in the folder was
 * passed over in silence, because read literally that is a file CALLED txt.
 */
console.log('\nThe file pattern, as a bench writes it');
console.log('--------------------------------------');
for (const [typed, means] of [
  ['txt', '*.txt'], ['.txt', '*.txt'], ['TXT', '*.TXT'], ['csv', '*.csv'],
  ['*.txt', '*.txt'], ['*.TXT', '*.TXT'], ['Export*.TXT', 'Export*.TXT'],
  ['out.txt', 'out.txt'], ['Export20261123.TXT', 'Export20261123.TXT'],
]) check(`"${typed}" means ${means}`, globFor(typed) === means, globFor(typed));

console.log('\nThe two export formats are one format');
console.log('-------------------------------------');
const shape = list => list.map(m => [m.sampleId, m.runAt,
  m.results.map(r => [r.code, r.value, r.unit, r.flag, r.referenceRange])]);
check('fixed-width and CSV yield identical results',
  JSON.stringify(shape(fixed)) === JSON.stringify(shape(csv)));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
