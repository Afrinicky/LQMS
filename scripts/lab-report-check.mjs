/**
 * The laboratory report: ranges, headings, paging, graphs and what was signed.
 *
 * Checked against a TransLis host started here with an empty database, and
 * against the pages a browser draws. Every patient and result is invented.
 *
 *   1. Every parameter of every examination has a reference range for an adult
 *      man and an adult woman, and a result is read against the range for the
 *      patient's age and sex and for the analyser that produced it.
 *   2. What the laboratory sets comes before what the system ships, and is
 *      never replaced by it.
 *   3. IP messages and graphs are not printed as results, and every result is
 *      under the heading of its examination.
 *   4. An examination stays on one page until it cannot be read on one. What
 *      is carried over keeps the same heading, and nothing is lost or repeated.
 *   5. Nothing on the page is drawn over anything else.
 *   6. Graphs switched on after a result arrived are found when it is printed.
 *   7. An authorised report prints as it was signed.
 *
 *   npx tsx scripts/lab-report-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-report-check-'));
process.env.SECH_LIMS_DATA_DIR = root;
process.env.SECH_LIMS_DB_PATH = path.join(root, 'translis.db');
await import('../translis/server/boot.ts');
const { createTransLisServer } = await import('../translis/server/index.ts');
const { getDb } = await import('../server/db/database.ts');
const { recordTransmission } = await import('../server/services/instrumentBridge/intake.ts');
const { parseAstm } = await import('../server/services/instrumentBridge/protocols.ts');
const graphics = await import('../server/services/instrumentBridge/graphics.ts');
const labReport = await import('../server/services/labReport.ts');
const { seedShippedIntervals, rangeKey } = await import('../server/services/resultFiller/referenceRanges.ts');
const { DEFAULT_REPORT_TESTS } = await import('../shared/constants/reportTests.ts');
const { pickRange } = await import('../shared/constants/labReport.ts');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

/** A plain PNG of the given size. */
function png(width = 260, height = 220) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc((width + 1) * height, 200))), chunk('IEND', Buffer.alloc(0))]);
}

const server = await new Promise(resolve => { const s = createTransLisServer().listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}/api`;
let token = null;
async function call(method, url, body, form) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${url}`, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* a page */ }
  return { status: res.status, json, text };
}
await call('POST', '/translis/setup/initialize', { username: 'admin1', password: 'password1', fullName: 'Ama Owusu', mode: 'direct', lisName: 'LHIMS', retentionDays: 90 });
token = (await call('POST', '/auth/login', { username: 'admin1', password: 'password1' })).json?.token;
const db = getDb();
seedShippedIntervals(db);

const folder = path.join(root, 'graphs');
fs.mkdirSync(path.join(folder, '20261220'), { recursive: true });
const linkId = Number(db.prepare(`INSERT INTO instrument_links (link_code, name, mode, protocol, role, graphs_enabled)
    VALUES ('XN', 'Sysmex XN-550', 'server', 'astm', 'sechlims_only', 0)`).run().lastInsertRowid);
try { db.prepare("UPDATE instrument_links SET profile_key = 'sysmex_xn' WHERE id = ?").run(linkId); } catch { /* read from the analyser's name instead */ }

const FBC = [
  ['WBC', '11.84', '10*3/uL'], ['RBC', '3.92', '10*6/uL'], ['HGB', '10.6', 'g/dL'], ['HCT', '32.8', '%'],
  ['MCV', '83.7', 'fL'], ['MCH', '27.0', 'pg'], ['MCHC', '32.3', 'g/dL'], ['PLT', '412', '10*3/uL'],
  ['RDW-SD', '44.1', 'fL'], ['RDW-CV', '15.2', '%'], ['PDW', '11.2', 'fL'], ['MPV', '9.8', 'fL'], ['P-LCR', '22.6', '%'], ['PCT', '0.40', '%'],
  ['NEUT#', '8.62', '10*3/uL'], ['LYMPH#', '2.21', '10*3/uL'], ['MONO#', '0.71', '10*3/uL'], ['EO#', '0.24', '10*3/uL'], ['BASO#', '0.06', '10*3/uL'],
  ['NEUT%', '72.8', '%'], ['LYMPH%', '18.7', '%'], ['MONO%', '6.0', '%'], ['EO%', '2.0', '%'], ['BASO%', '0.5', '%'],
  ['IG#', '0.04', '10*3/uL'], ['IG%', '0.3', '%'], ['NRBC#', '0.00', '10*3/uL'], ['NRBC%', '0.0', '/100WBC'], ['MICROR', '4.1', '%'], ['MACROR', '3.9', '%'],
];
const GRAPHS = ['WDF', 'WDF-CBC', 'RET', 'PLT-F'];
function receive(sample, born = '19870314', sex = 'F') {
  const file = name => `PNG&R&20261220&R&2026_12_20_08_42_${sample}_${name.replace('-', '_')}.PNG`;
  const text = [
    'H|\\^&|||XN-550^00-23^11001^^^^12345678||||||||E1394-97',
    `P|1||TST-000123||OWUSU^AKUA||${born}|${sex}`,
    `O|1||^^ ${sample}^B|^^^^WBC|||||||N||||||||||||||F`,
    ...FBC.map(([code, value, unit], i) => `R|${i + 1}|^^^^${code}^1|${value}|${unit}||N||||||20261220084200`),
    'R|40|^^^^Anemia|1|||A||||||20261220084200',
    'R|41|^^^^Positive_Diff|||||A||||||20261220084200',
    'R|42|^^^^Positive_Morph|||||A||||||20261220084200',
    'R|43|^^^^Left_Shift?|10|||||||||20261220084200',
    ...GRAPHS.map((name, i) => `R|${50 + i}|^^^^SCAT_${name}|${file(name)}|||N||||||20261220084200`),
    `R|58|^^^^DIST_RBC|${file('RBC')}|||N||||||20261220084200`,
    `R|59|^^^^DIST_PLT|${file('PLT')}|||N||||||20261220084200`,
    'L|1|N',
  ].join('\r');
  for (const name of [...GRAPHS, 'RBC', 'PLT']) {
    fs.writeFileSync(path.join(folder, '20261220', `2026_12_20_08_42_${sample}_${name.replace('-', '_')}.PNG`), png());
  }
  const [message] = parseAstm(text);
  const id = recordTransmission(db, {
    linkId, peer: '127.0.0.1', raw: text, sampleId: message.sampleId, lotNumber: null,
    instrument: message.instrument, runAt: message.runAt,
    values: message.results.map(r => ({ analyte: r.code, code: r.code, value: r.value, unit: r.unit, flag: r.flag })),
    kind: 'patient', fingerprint: null, forwardStatus: 'not_required',
  });
  graphics.noteGraphs(() => db, id, linkId, text);
  return id;
}
const rowOf = (id, code) => labReport.collectReport(db, id).sections.flatMap(section => section.rows).find(row => row.code === code);

console.log('Reference ranges');
{
  const rows = (await call('GET', '/transmission-reports/ranges')).json?.rows ?? [];
  check('the shipped ranges are on the register', rows.length > 500, String(rows.length));
  const asRange = row => ({
    sex: row.sex, ageMinDays: row.age_min_days, ageMaxDays: row.age_max_days, low: row.low, high: row.high,
    textValue: row.text_value, analyser: row.profile_key, shipped: row.source === 'Shipped default', isActive: row.is_active !== 0,
  });
  const without = [];
  for (const test of DEFAULT_REPORT_TESTS) {
    for (const member of [...test.members, ...test.calculated]) {
      const held = rows.filter(row => rangeKey(row.analyte) === rangeKey(member)).map(asRange);
      // Prostate-specific antigen is a test for men only.
      for (const sex of /PSA/.test(member) ? ['male'] : ['male', 'female']) if (!pickRange(held, { sex, ageDays: 40 * 365 }, null)) without.push(`${test.testCode} ${member} ${sex}`);
    }
  }
  check('every parameter of every examination has one for the adults it is for', without.length === 0, without.join(', '));
  check('every range names where it came from', rows.every(row => String(row.note ?? '').trim()), rows.find(row => !row.note)?.analyte);
  check('offering them again adds nothing', seedShippedIntervals(db).added === 0);

  const woman = receive('S1001');
  const newborn = receive('S1002', '20261218', 'M');
  const adult = rowOf(woman, 'HGB');
  const baby = rowOf(newborn, 'HGB');
  check('haemoglobin is read against the range for the age and sex',
    adult.referenceLow && baby.referenceLow && adult.referenceLow !== baby.referenceLow, `${adult.referenceLow} / ${baby.referenceLow}`);
  check('a low haemoglobin is flagged low and a high white count high', adult.flag === 'L' && rowOf(woman, 'WBC').flag === 'H');
  const general = rows.filter(row => rangeKey(row.analyte) === rangeKey('WBC') && !row.profile_key).map(asRange);
  const xn = rows.filter(row => rangeKey(row.analyte) === rangeKey('WBC') && row.profile_key === 'sysmex_xn').map(asRange);
  const own = pickRange([...general, ...xn], { sex: 'female', ageDays: 39 * 365 }, 'sysmex_xn');
  check('a Sysmex XN result is read against the XN range', own?.analyser === 'sysmex_xn' && rowOf(woman, 'WBC').referenceLow === own.low, `${rowOf(woman, 'WBC').referenceLow} / ${own?.low}`);

  const added = await call('POST', '/transmission-reports/ranges', { analyte: 'WBC', sex: 'any', low: '3.0', high: '12.0', unit: '10*3/uL' });
  check('the laboratory sets its own', added.status === 201, added.text);
  check('and it is used before the shipped one', rowOf(woman, 'WBC').referenceHigh === '12.0' && rowOf(woman, 'WBC').flag !== 'H');
  const shipped = rows.find(row => row.analyte === 'TSH');
  await call('PUT', `/transmission-reports/ranges/${shipped.id}`, { high: '4.8' });
  db.prepare('DELETE FROM rf_reference_range_sets').run();
  seedShippedIntervals(db);
  const kept = ((await call('GET', '/transmission-reports/ranges')).json?.rows ?? []).filter(row => row.analyte === 'TSH');
  check('a shipped range the laboratory changed is never replaced',
    kept.find(row => row.id === shipped.id)?.high === '4.8' && kept.length === rows.filter(row => row.analyte === 'TSH').length);
  await call('DELETE', `/transmission-reports/ranges/${added.json?.id}`);
}

console.log('\nHeadings and messages');
const id = receive('S2001');
{
  const print = async () => (await call('GET', `/transmission-reports/${id}/print?toolbar=0`)).text;
  const report = labReport.collectReport(db, id);
  const codes = report.sections.flatMap(section => section.rows.map(row => row.code));
  check('the count is one examination', report.sections.length === 1 && report.sections[0].testCode === 'FBC', report.sections.map(s => s.testCode).join());
  check('no message or graph is among the results', !codes.some(code => /SCAT|DIST|POSITIVE|ANEMIA|SHIFT/i.test(code)), codes.join());
  check('nothing is headed Other examinations', !/other examinations/i.test(await print()));
  db.prepare(`UPDATE instrument_links SET reading_kinds = '{"MICROR":"message","MACROR":"message"}' WHERE id = ?`).run(linkId);
  const mapped = labReport.collectReport(db, id);
  check('a code set as an IP message is printed as one, under the same examination',
    mapped.sections.length === 1 && !mapped.sections[0].rows.some(row => /^M[AI]CROR$/.test(row.code))
      && ['MICROR', 'MACROR'].every(code => mapped.sections[0].findings.some(finding => finding.text.toUpperCase().includes(code))),
    JSON.stringify(mapped.sections.map(s => [s.testCode, s.findings])));
  db.prepare('UPDATE instrument_links SET reading_kinds = NULL WHERE id = ?').run(linkId);
}

console.log('\nGraphs');
{
  const before = labReport.collectReport(db, id);
  check('with the analyser\'s graphs switched off, none is kept', !before.graphics.some(graph => graph.image));
  const answer = await call('POST', `/transmission-reports/${id}/prepare`, {});
  check('the print window says why there are none', /graph/i.test(JSON.stringify(answer.json?.graphsNote ?? answer.json?.graphs ?? '')), JSON.stringify(answer.json?.graphsNote));
  db.prepare('UPDATE instrument_links SET graphs_enabled = 1, graph_folder = ? WHERE id = ?').run(folder, linkId);
  graphics.lookAgain(db, linkId);
  const page = (await call('GET', `/transmission-reports/${id}/print?toolbar=0`)).text;
  const drawn = (page.match(/<img class="pic"/g) ?? []).length;
  check('switched on afterwards, all six are on the next print', drawn === 6, String(drawn));
}

console.log('\nPages');
const { chromium } = createRequire(import.meta.url)('playwright');
let browser;
try { browser = await chromium.launch(); }
catch { browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' }); }
const template = labReport.loadTemplate(db, null);
async function drawn(name, data, design = template, paper = 'A4') {
  const page = await browser.newPage({ viewport: { width: 900, height: 1200 } });
  await page.setContent(labReport.renderReportDocument([data], design, { toolbar: false, printedBy: 'Ama Owusu' }), { waitUntil: 'load' });
  const measured = await page.evaluate(() => [...document.querySelectorAll('.sheet')].map(sheet => {
    const boxes = [...sheet.querySelectorAll('.page > *:not(.grow):not(.watermark):not(.crestmark)')].map(el => el.getBoundingClientRect()).filter(box => box.height > 0);
    const figures = [...sheet.querySelectorAll('.graphs figure')].map(el => el.getBoundingClientRect());
    const parts = [...sheet.querySelectorAll('.identity .name, .identity .agesex, .identity .kv > *, .identity img')].flatMap(el => {
      if (el.tagName === 'IMG') return [el.getBoundingClientRect()];
      // The words themselves, not the box they are in.
      const range = document.createRange(); range.selectNodeContents(el); return [range.getBoundingClientRect()];
    }).filter(box => box.width > 0);
    const over = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const clash = list => list.some((a, i) => list.some((b, j) => j > i && over(a, b)));
    const inner = sheet.getBoundingClientRect();
    const size = parseFloat(getComputedStyle(sheet.querySelector('td.c-result')).fontSize) * Number(sheet.querySelector('.page').style.getPropertyValue('--fit') || 1);
    return {
      heading: sheet.querySelector('.exam')?.textContent, number: sheet.querySelector('.pageno')?.textContent,
      rows: [...sheet.querySelectorAll('table.results tbody tr')].map(row => row.firstElementChild.firstChild.textContent),
      messages: sheet.querySelectorAll('.messages').length,
      clash: clash(boxes) || clash(figures) || clash(parts), outside: boxes.some(box => box.bottom > inner.bottom || box.right > inner.right + 1),
      points: size * 0.75,
    };
  }));
  const pdf = (await page.pdf({ format: paper, printBackground: true })).toString('latin1');
  await page.close();
  const printed = (pdf.match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  check(`${name}: nothing is drawn over anything else or off the page`, measured.every(sheet => !sheet.clash && !sheet.outside));
  check(`${name}: ${paper} prints the same number of pages as are drawn`, printed === measured.length, `${printed} / ${measured.length}`);
  return measured;
}
{
  const full = await drawn('full blood count', labReport.collectReport(db, id));
  check('a full blood count with graphs and messages is on one page', full.length === 1 && full[0].rows.length === FBC.length, `${full.length} pages, ${full[0].rows.length} rows`);
  check('and its results are at least 6.5 points', full[0].points >= 6.5, full[0].points.toFixed(2));
  const letter = await drawn('full blood count', labReport.collectReport(db, id), template, 'Letter');
  check('and on one page of Letter', letter.length === 1);

  const long = labReport.collectReport(db, id);
  long.sections[0].rows = Array.from({ length: 90 }, (_, i) => ({ ...long.sections[0].rows[i % FBC.length], code: `T${i + 1}` }));
  const pages = await drawn('ninety results', long);
  const seen = pages.flatMap(page => page.rows);
  check('ninety results continue on another page', pages.length === 2, String(pages.length));
  check('under the same heading, numbered', pages.every((page, i) => page.heading === pages[0].heading && page.number === `Page ${i + 1} of ${pages.length}`));
  check('with every result once and in order', seen.join() === long.sections[0].rows.map(row => row.code).join());
  check('and the messages once, after the last result', pages.map(page => page.messages).join() === [...Array(pages.length - 1).fill(0), 1].join());

  const named = labReport.collectReport(db, id);
  named.patient.patientName = 'AKUA SERWAA AKOSUA OWUSU-ANSAH NYARKO-BOATENG';
  named.sampleId = 'ACC-2612200042-REFERRAL-01';
  named.link = 'http://192.0.2.10:4431/r/SQexampleToken0123456789';
  await drawn('long names', named, { ...template, showQr: true, showBarcode: true });
}

console.log('\nThe layout set under Design');
{
  const saved = await call('PUT', '/transmission-reports/templates/DEFAULT', {
    ...template, layout: {
      ...template.layout, margins: { top: 6, bottom: 7, left: 8, right: 9 },
      columnWidths: { ...template.layout.columnWidths, parameter: 40 }, columnAlign: { ...template.layout.columnAlign, result: 'left' },
      spacing: { row: 0.6, column: 4 },
    },
  });
  check('margins, widths, alignment and spacing are saved', saved.status === 200, `${saved.status} ${saved.text.slice(0, 120)}`);
  const page = (await call('GET', `/transmission-reports/${id}/print?toolbar=0`)).text;
  check('and the report is printed with them', page.includes('padding: 6mm 9mm 7mm 8mm') && page.includes('.c-parameter { width: 40mm; }')
    && page.includes('.c-result { text-align: left; }') && page.includes('padding-top: 0.3mm'));
}

console.log('\nWhat was signed');
{
  const form = new FormData();
  form.append('file', new Blob([png(40, 12)], { type: 'image/png' }), 'signature.png');
  await call('POST', '/translis/me/signature', undefined, form);
  const released = await call('POST', `/transmission-reports/${id}/release`, {});
  check('the report is authorised', released.status === 201, `${released.status} ${released.text.slice(0, 160)}`);
  const signed = rowOf(id, 'WBC');
  const added = await call('POST', '/transmission-reports/ranges', { analyte: 'WBC', sex: 'any', low: '1.0', high: '99.0', unit: '10*3/uL' });
  const after = rowOf(id, 'WBC');
  check('a range changed later does not alter it', after.referenceHigh === signed.referenceHigh && after.flag === signed.flag, `${signed.referenceHigh} -> ${after.referenceHigh}`);
  check('it still carries its graphs', labReport.collectReport(db, id).sections[0].frames.every(frame => frame.image));
  check('a report not yet authorised takes the new range', rowOf(receive('S3001'), 'WBC').referenceHigh === '99.0');
  await call('DELETE', `/transmission-reports/ranges/${added.json?.id}`);
}

console.log('\nThe other formats');
{
  const word = await call('GET', `/transmission-reports/export.docx?ids=${id}`);
  check('the report is exported as a Word file', word.status === 200 && word.text.startsWith('PK'), String(word.status));
  const sheet = await call('GET', `/transmission-reports/export.xlsx?ids=${id}`);
  check('and as a workbook', sheet.status === 200 && sheet.text.startsWith('PK'), String(sheet.status));
}

await browser.close();
server.close();
console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
