/**
 * The graphs an analyser draws, kept with the result.
 *
 * A Sysmex XN names each scattergram and distribution curve in its result
 * records and writes the picture to a folder on its own computer. What has to
 * be true, checked here against a real database and real files:
 *
 *   1. Every graph a transmission names is found, whichever separator the
 *      analyser wrote, framed or not, and named as the parser names the reading.
 *   2. A picture sent inside the message (HL7 encapsulated data, Base64 in an
 *      ASTM value) is read without any folder.
 *   3. A reference can only ever name a file inside the link's folder: a path
 *      the analyser puts in front of the file name is dropped.
 *   4. A link whose graphs are switched off keeps no picture, and notes what was
 *      named, so that switching them on finds it.
 *   5. A picture already on disk is kept at once, from the date folder or the
 *      folder itself.
 *   6. A picture still being written is waited for, and kept once complete.
 *   7. A picture that never appears is given up on after the wait.
 *   8. A file that is not a picture is refused, and is not kept.
 *   9. Another host's graphs are kept only where they are pictures.
 *  10. Correcting a link's folder looks again for what it missed.
 *  11. The folder check says what it found.
 *  12. TransLis's retention purge takes the pictures with the result.
 *
 *   npx tsx scripts/analyser-graphs-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graphs-check-'));
process.env.SECH_LIMS_DB_PATH = path.join(root, 'sechlims.db');
process.env.SECH_LIMS_DATA_DIR = root;

const { getDb, ensureDataDirs } = await import('../server/db/database.ts');
const graphs = await import('../server/services/instrumentBridge/graphics.ts');
const { recordTransmission } = await import('../server/services/instrumentBridge/intake.ts');
const { parseAstm } = await import('../server/services/instrumentBridge/protocols.ts');
const { purgeExpired } = await import('../translis/server/settings.ts');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

/** A real PNG of the given size, so the completeness test is honest. */
function png(width = 4, height = 3) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 0; header[10] = 0; header[11] = 0; header[12] = 0;
  const rows = Buffer.alloc((width + 1) * height, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const settle = () => new Promise(resolve => setTimeout(resolve, 150));

ensureDataDirs();
const db = getDb();
const getter = () => db;

const folder = path.join(root, 'graphs');
fs.mkdirSync(path.join(folder, '20260923'), { recursive: true });

const linkOn = Number(db.prepare(`INSERT INTO instrument_links (link_code, name, mode, protocol, role, graphs_enabled, graph_folder)
    VALUES ('G-ON', 'Haematology', 'server', 'astm', 'sechlims_only', 1, ?)`).run(folder).lastInsertRowid);
const linkOff = Number(db.prepare(`INSERT INTO instrument_links (link_code, name, mode, protocol, role, graphs_enabled, graph_folder)
    VALUES ('G-OFF', 'Haematology 2', 'server', 'astm', 'sechlims_only', 0, ?)`).run(folder).lastInsertRowid);

/** An XN transmission, invented, naming its pictures the way the analyser does. */
function transmission(sample, separator = '&', extra = '') {
  const file = name => `PNG${separator}R${separator}20260923${separator}R${separator}2026_09_23_07_42_${sample}_${name}.PNG`;
  return [
    'H|\\^&|||XN-550^00-23^11001^^^^12345678||||||||E1394-97',
    'P|1|||||^^^^|U||||||^',
    `O|1||^^ ${sample}^B|^^^^WBC\\^^^^RBC|||||||N||||||||||||||F`,
    'R|1|^^^^WBC^1|6.42|10*3/uL||N||||||20260923074200',
    'R|2|^^^^HGB^1|13.1|g/dL||N||||||20260923074200',
    `R|27|^^^^SCAT_WDF|${file('WDF')}|||N||||||20260923074200`,
    `R|28|^^^^SCAT_WDF-CBC|${file('WDF_CBC')}|||N||||||20260923074200`,
    `R|29|^^^^DIST_RBC|${file('RBC')}|||N||||||20260923074200`,
    `R|30|^^^^DIST_PLT|${file('PLT')}|||N||||||20260923074200`,
    extra,
    'L|1|N',
  ].filter(Boolean).join('\r');
}

/** Record a transmission the way the bridge does, and note its graphs. */
async function receive(text, linkId) {
  const [message] = parseAstm(text);
  const id = recordTransmission(db, {
    linkId, peer: '127.0.0.1', raw: text, sampleId: message.sampleId, lotNumber: null,
    instrument: message.instrument, runAt: message.runAt,
    values: message.results.map(r => ({ analyte: r.code, code: r.code, value: r.value, unit: r.unit, flag: r.flag })),
    kind: 'patient', fingerprint: null, forwardStatus: 'not_required',
  });
  graphs.noteGraphs(getter, id, linkId, text);
  await settle();
  return id;
}

const rowsOf = id => db.prepare('SELECT channel, reference, state, mime_type, image, note FROM instrument_message_graphics WHERE instrument_message_id = ? ORDER BY channel').all(id);

console.log('Reading a transmission for its graphs');
{
  const named = graphs.graphsNamedIn(transmission('S1001'));
  check('four graphs are found in an XN transmission', named.length === 4, JSON.stringify(named.map(g => g.channel)));
  check('each is named as the parser names the reading',
    named.map(g => g.channel).sort().join() === 'DIST_PLT,DIST_RBC,SCAT_WDF,SCAT_WDF-CBC');
  const wdf = named.find(g => g.channel === 'SCAT_WDF');
  check('the reference keeps the date folder and the file', wdf?.reference === '20260923/2026_09_23_07_42_S1001_WDF.PNG', wdf?.reference);
  const caret = graphs.graphsNamedIn(transmission('S1002', '^'));
  check('carets in place of ampersands are read the same', caret.find(g => g.channel === 'SCAT_WDF')?.reference === '20260923/2026_09_23_07_42_S1002_WDF.PNG');
  const framed = transmission('S1003').split('\r').map((line, i) => `\x02${(i + 1) % 8}${line}\r\x03AB\r\n`).join('');
  check('a framed transmission is read the same', graphs.graphsNamedIn(framed).length === 4);
  check('measurements are not taken for graphs', !named.some(g => g.channel === 'WBC' || g.channel === 'HGB'));

  const sneaky = 'R|31|^^^^SCAT_WNR|PNG&R&..&..&..&Windows&System32&evil.PNG|||N\rR|32|^^^^SCAT_RET|PNG&R&C:\\Sysmex\\..\\..\\secret.png|||N';
  const traversal = graphs.graphsNamedIn(sneaky);
  check('a path in front of the file name is dropped', traversal.every(g => !g.reference.includes('..') && !g.reference.includes('\\') && !g.reference.includes(':')),
    JSON.stringify(traversal.map(g => g.reference)));

  const picture = png(8, 8).toString('base64');
  const hl7 = `MSH|^~\\&|BC-5380|Mindray|||20260923074200||ORU^R01|1|P|2.3.1\rPID|1||S2001\rOBX|1|NM|6690-2^WBC^LN||6.4|10*3/uL|4.0-10.0|N|||F\rOBX|2|ED|15000^WBC Histogram. PNG^99MRC||^Image^PNG^Base64^${picture}||||||F`;
  const embedded = graphs.graphsNamedIn(hl7);
  check('a picture sent inside an HL7 message is read', embedded.length === 1 && embedded[0].image?.length > 0 && embedded[0].mimeType === 'image/png',
    JSON.stringify(embedded.map(g => ({ c: g.channel, m: g.mimeType }))));
  const inAstm = graphs.graphsNamedIn(`R|40|^^^^SCAT_WDF|${picture}|||N`);
  check('a picture sent as Base64 in an ASTM value is read', inAstm[0]?.image?.length > 0 && !inAstm[0].reference);
}

console.log('\nKeeping the pictures');
{
  // On disk before the result arrives: two in the date folder, one beside it.
  fs.writeFileSync(path.join(folder, '20260923', '2026_09_23_07_42_S3001_WDF.PNG'), png(6, 6));
  fs.writeFileSync(path.join(folder, '20260923', '2026_09_23_07_42_S3001_WDF_CBC.PNG'), png(5, 5));
  fs.writeFileSync(path.join(folder, '2026_09_23_07_42_S3001_RBC.PNG'), png(4, 4));
  // Half written: the end of the picture is not there yet.
  const whole = png(7, 7);
  const half = path.join(folder, '20260923', '2026_09_23_07_42_S3001_PLT.PNG');
  fs.writeFileSync(half, whole.subarray(0, whole.length - 20));

  const id = await receive(transmission('S3001'), linkOn);
  let rows = rowsOf(id);
  const state = channel => rows.find(row => row.channel === channel)?.state;
  check('a picture in the date folder is kept at once', state('SCAT_WDF') === 'received' && state('SCAT_WDF-CBC') === 'received');
  check('a picture beside the date folders is found too', state('DIST_RBC') === 'received');
  check('the kept picture is the file, byte for byte',
    Buffer.compare(Buffer.from(rows.find(row => row.channel === 'SCAT_WDF').image), fs.readFileSync(path.join(folder, '20260923', '2026_09_23_07_42_S3001_WDF.PNG'))) === 0);
  check('a picture still being written is waited for', state('DIST_PLT') === 'waiting', state('DIST_PLT'));

  fs.writeFileSync(half, whole);
  await graphs.collectGraphsNow(getter);
  rows = rowsOf(id);
  check('and kept once it is complete', state('DIST_PLT') === 'received', state('DIST_PLT'));

  const pictures = graphs.graphPictures(db, id);
  check('the report is given each picture as something it can draw', pictures.size === 4 && [...pictures.values()].every(uri => uri.startsWith('data:image/png;base64,')));
}

console.log('\nWhat is not kept');
{
  const off = await receive(transmission('S4001'), linkOff);
  const named = rowsOf(off);
  check('a link whose graphs are off keeps no picture', named.every(row => !row.image && row.state !== 'received'));
  check('and notes what the analyser named', named.length === 4, String(named.length));

  fs.writeFileSync(path.join(folder, '20260923', '2026_09_23_07_42_S5001_WDF.PNG'), 'this is a text file and nothing else at all');
  const id = await receive(transmission('S5001'), linkOn);
  const wdf = rowsOf(id).find(row => row.channel === 'SCAT_WDF');
  check('a file that is not a picture is refused', wdf?.state === 'refused' && !wdf.image, wdf?.state);

  // Never written: past the wait, it is given up on.
  db.prepare("UPDATE instrument_message_graphics SET created_at = datetime('now', '-10 minutes') WHERE instrument_message_id = ? AND state = 'waiting'").run(id);
  await graphs.collectGraphsNow(getter);
  const missing = rowsOf(id).filter(row => row.channel !== 'SCAT_WDF');
  check('a picture that never appears is given up on', missing.length === 3 && missing.every(row => row.state === 'not_found'),
    JSON.stringify(missing.map(row => row.state)));

  // The folder is corrected; what the link missed in the last day is looked for again.
  const corrected = path.join(root, 'corrected');
  fs.mkdirSync(corrected, { recursive: true });
  fs.writeFileSync(path.join(corrected, '2026_09_23_07_42_S5001_RBC.PNG'), png(3, 3));
  db.prepare('UPDATE instrument_links SET graph_folder = ? WHERE id = ?').run(corrected, linkOn);
  const again = graphs.lookAgain(db, linkOn);
  check('correcting the folder looks again for what was missed', again === 3, String(again));
  await graphs.collectGraphsNow(getter);
  check('and finds it in the corrected folder', rowsOf(id).find(row => row.channel === 'DIST_RBC')?.state === 'received');
  db.prepare('UPDATE instrument_links SET graph_folder = ? WHERE id = ?').run(folder, linkOn);
}

console.log('\nAnother host\'s graphs');
{
  const id = recordTransmission(db, {
    linkId: null, peer: 'mesh:child', raw: 'R|1|^^^^WBC|6.0', sampleId: 'S6001', lotNumber: null,
    instrument: 'XN-550', runAt: null, values: [], kind: 'patient', fingerprint: 'abc', forwardStatus: 'not_required',
  });
  const kept = graphs.keepGraphs(db, id, [
    { channel: 'SCAT_WDF', state: 'received', image: png(3, 3).toString('base64') },
    { channel: 'SCAT_WNR', state: 'received', image: Buffer.from('<svg onload=alert(1)>').toString('base64') },
    { channel: 'DIST_RBC', state: 'not_found', note: 'Never appeared.' },
  ]);
  check('a picture from another host is kept', rowsOf(id).find(row => row.channel === 'SCAT_WDF')?.state === 'received');
  check('what is not a picture is not kept, whoever sent it', !rowsOf(id).some(row => row.channel === 'SCAT_WNR') && kept === 2, String(kept));
  const transfer = graphs.graphsForTransfer(db, id);
  check('graphs go on to another host with their pictures', transfer.length === 2 && transfer.find(g => g.channel === 'SCAT_WDF')?.image);
}

console.log('\nThe folder check');
{
  const found = await graphs.checkGraphFolder(folder);
  check('the folder check counts the pictures, date folders included', found.ok && found.pictures >= 5, JSON.stringify(found));
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const none = await graphs.checkGraphFolder(empty);
  check('an empty folder is said to be empty, with what to check', none.ok && none.pictures === 0 && Boolean(none.fix));
  const absent = await graphs.checkGraphFolder(path.join(root, 'no-such-folder'));
  check('a folder that is not there is said not to be', !absent.ok);
}

console.log('\nRetention');
{
  db.prepare("UPDATE instrument_messages SET received_at = datetime('now', '-400 days')").run();
  const before = Number(db.prepare('SELECT COUNT(*) AS n FROM instrument_message_graphics').get().n);
  purgeExpired(db, 30);
  const after = Number(db.prepare('SELECT COUNT(*) AS n FROM instrument_message_graphics').get().n);
  check('the retention purge takes the pictures with the result', before > 0 && after === 0, `${before} -> ${after}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
