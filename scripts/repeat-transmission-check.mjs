/**
 * A second delivery is not an echo of the first.
 *
 * ----------------------------------------------------------------------------
 * What this is about
 * ----------------------------------------------------------------------------
 * A chemistry analyser writing to a watched folder does not send one file per
 * result. It writes a file per sweep, and each file repeats what it has
 * already sent plus whatever has finished since — a renal file at 11:24, then
 * at 11:26 the same renal results with the lipids added.
 *
 * Both are new files and both are new deliveries. Matched on CONTENT alone,
 * the second looked like the first seen again and was refused. The form asked
 * for cholesterol, the stored transmission carried none, and the panel
 * reported that nothing in the transmission matched the form. The lipids were
 * on the analyser, in the folder, and nowhere in the laboratory's record.
 *
 * The same rule refused repeat tests: a sample run a second time is a second
 * delivery, and the laboratory needs both on the record with the newer one in
 * front.
 *
 * A re-read is now what it says: the SAME source offering the same thing
 * again — one file swept twice, or a log rewound and read from the start.
 *
 *   npx tsx scripts/repeat-transmission-check.mjs
 */
import { getDb } from '../server/db/database.ts';
import { recordTransmission, alreadyRecorded } from '../server/services/instrumentBridge/intake.ts';
import { parseAstm } from '../server/services/instrumentBridge/protocols.ts';
import { findTransmissions } from '../server/services/resultFiller/pending.ts';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const db = getDb();
const LINK = 1;
const SAMPLE = 'ZZCHECK001';
const clean = () => db.prepare('DELETE FROM instrument_messages WHERE sample_id = ?').run(SAMPLE);
clean();

/* ============================================================================
   The analyser's own file, as the HumaStar writes it
   ========================================================================= */
const header = `H|\\^&|||HS300SR^V1.0|||||Host||P|1|20261210111845
P|1||${SAMPLE}|OPD|TESTPATIENT|SURNAME|20261210|FEMALE|||||||||||`;

const RENAL = `${header}
O|1|||CREA-1|False|||||||Serum|||||
R|1|CREA-1||µmol / L||||67.86||||20261210104339|
O|2|||UREA|False|||||||Serum|||||
R|1|UREA||mmol / L||||5.1||||20261210104404|
L||N`;

const WITH_LIPIDS = `${header}
O|1|||CREA-1|False|||||||Serum|||||
R|1|CREA-1||µmol / L||||67.86||||20261210104339|
O|2|||UREA|False|||||||Serum|||||
R|1|UREA||mmol / L||||5.1||||20261210104404|
O|3|||CHOL|False|||||||Serum|||||
R|1|CHOL||mmol / L||||7.75||||20261210104848|
O|4|||HDL-C|False|||||||Serum|||||
R|1|HDL-C||mmol / L||||1.3||||20261210104436|
O|5|||TG|False|||||||Serum|||||
R|1|TG||mmol / L||||1.18||||20261210104452|
O|6|||LDLC|False|||||||Serum|||||
R|1|LDLC||mmol / L||||5.91||||00010101000000|
O|7|||VLDL|False|||||||Serum|||||
R|1|VLDL||mmol / L||||0.54||||00010101000000|
L||N`;

console.log('\nThe analyser’s file is read whole');
console.log('----------------------------------');
{
  const [renal] = parseAstm(RENAL);
  const [full] = parseAstm(WITH_LIPIDS);
  check('the renal file carries two results', renal?.results.length === 2, String(renal?.results.length));
  check('and names the sample', renal?.sampleId === SAMPLE, String(renal?.sampleId));
  /*
   * One patient record, eight order records, eight results. Reading each
   * order as a new sample would file seven single-result samples under the
   * method names, which is what the parser is written to avoid.
   */
  check('the later file carries all seven, as one sample',
    full?.results.length === 7 && full?.sampleId === SAMPLE,
    `${full?.results.length} result(s) under ${full?.sampleId}`);
  check('including every lipid',
    ['CHOL', 'HDL-C', 'TG', 'LDLC', 'VLDL'].every(code => full.results.some(r => r.code === code)),
    JSON.stringify(full.results.map(r => r.code)));
}

/* ============================================================================
   What counts as a re-read
   ========================================================================= */
console.log('\nA re-read is the same source offering the same thing again');
console.log('-----------------------------------------------------------');
const store = (peer, hash, values = []) => recordTransmission(db, {
  linkId: LINK, peer, raw: 'x', sampleId: SAMPLE, lotNumber: null,
  instrument: 'HS300SR', runAt: null, values, kind: 'patient', fingerprint: hash,
});

store('file:0170_261210_1124.astm', 'HASH-RENAL');
check('the same file swept again is skipped',
  alreadyRecorded(db, LINK, 'HASH-RENAL', 'file:0170_261210_1124.astm'));
/*
 * The fault. A watched folder keeps a per-file record of what it has read,
 * so a file is never read twice anyway; matching on content as well could
 * only ever refuse something new.
 */
check('a DIFFERENT file carrying the same content is stored',
  !alreadyRecorded(db, LINK, 'HASH-RENAL', 'file:0170_261210_1126.astm'),
  'a repeat run would be lost');
check('and one carrying more is certainly stored',
  !alreadyRecorded(db, LINK, 'HASH-LIPIDS', 'file:0170_261210_1126.astm'));
check('a log rewound and read from the start is still skipped',
  alreadyRecorded(db, LINK, 'HASH-RENAL'),
  'rewinding a tap must not duplicate what it already read');

/* ============================================================================
   Both on the record, newest in front
   ========================================================================= */
console.log('\nBoth deliveries are kept, and the newer one leads');
console.log('--------------------------------------------------');
clean();
const reading = (code, value, unit) => ({ analyte: code, code, value, unit, flag: null });
store('file:0170_261210_1124.astm', 'H1', [reading('CREA-1', '67.86', 'umol/L'), reading('UREA', '5.1', 'mmol/L')]);
store('file:0170_261210_1126.astm', 'H2', [
  reading('CREA-1', '67.86', 'umol/L'), reading('UREA', '5.1', 'mmol/L'),
  reading('CHOL', '7.75', 'mmol/L'), reading('HDL-C', '1.3', 'mmol/L'),
  reading('TG', '1.18', 'mmol/L'), reading('LDLC', '5.91', 'mmol/L'), reading('VLDL', '0.54', 'mmol/L'),
]);

const offered = findTransmissions(db, {
  identifier: SAMPLE, lookbackHours: 72, messageKind: 'patient', normaliser: 'alnum',
});
check('both deliveries are on the record', offered.length === 2, String(offered.length));
check('the most recent is offered first',
  offered[0]?.readings?.length === 7, JSON.stringify(offered.map(t => t.readings.length)));
check('and it is the one carrying the lipids',
  ['CHOL', 'HDL-C', 'TG', 'LDLC', 'VLDL'].every(code => offered[0].readings.some(r => r.code === code)),
  JSON.stringify((offered[0]?.readings ?? []).map(r => r.code)));
check('the earlier one is still there to look at',
  offered[1]?.readings?.length === 2, String(offered[1]?.readings?.length));

clean();
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
