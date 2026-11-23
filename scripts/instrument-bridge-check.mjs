/**
 * The analyser bridge, proved against simulated analysers.
 *
 * The claim being tested is a safety claim as much as a feature claim: SECHLIMS
 * can take the analysers that transmit to nothing today, WITHOUT going anywhere
 * near the link the LHIMS middleware is using for patient results.
 *
 * So this plays real traffic — a Sysmex ASTM transmission and a Mindray HL7
 * one — at live TCP links, and then attacks the safety rules directly: it tries
 * to start an LHIMS-owned link, tries to steal its port, tries to dial its
 * analyser, and tries to forward a copy back to LHIMS from a link LHIMS already
 * has. Every one of those must be refused.
 *
 *   npm run api        (in one terminal)
 *   node scripts/instrument-bridge-check.mjs
 */
import net from 'node:net';
import fs from 'node:fs';

const BASE = process.env.API || 'http://127.0.0.1:4430/api';
const PW = 'Passw0rd!test';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const j = async (p, o = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    method: o.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const wait = ms => new Promise(r => setTimeout(r, ms));

const st = await j('/setup/status');
if (!st.json?.setupComplete) {
  await j('/setup/initialize', { method: 'POST', body: { facilityName: 'Bridge Lab', username: 'admin', password: PW, fullName: 'Admin User' } });
}
const A = (await j('/auth/login', { method: 'POST', body: { username: 'admin', password: PW } })).json?.token;
if (!A) { console.error('Could not sign in — is the API running on ' + BASE + '?'); process.exit(1); }

const stamp = Date.now().toString(36).toUpperCase();
// Ports are unique per run. The system correctly refuses to give two links the
// same port, so a re-run against a database that already holds this script's
// links must not ask for the ports they are using.
const PORT_BASE = 15400 + (Date.now() % 400) * 10;
const PORT_HAEM2 = PORT_BASE + 1;   // the second haematology analyser — transmits to nothing today
const PORT_CHEM1 = PORT_BASE + 2;   // chemistry analyser 1 — transmits to nothing today
const PORT_HL7 = PORT_BASE + 3;
const PORT_LHIMS = PORT_BASE + 9;   // stands in for the port the LHIMS client owns

/* ==========================================================================
   ASTM: what a Sysmex actually puts on the wire
   ======================================================================== */
const ENQ = 0x05, ACK = 0x06, EOT = 0x04, STX = 0x02, ETX = 0x03;

function astmFrame(n, text) {
  const body = Buffer.from(`${n % 8}${text}`, 'latin1');
  const withEtx = Buffer.concat([body, Buffer.from([ETX])]);
  let sum = 0; for (const b of withEtx) sum = (sum + b) & 0xff;
  return Buffer.concat([
    Buffer.from([STX]), withEtx,
    Buffer.from(`${sum.toString(16).toUpperCase().padStart(2, '0')}\r\n`, 'latin1'),
  ]);
}

/** Speak ASTM at a listening bridge, honouring the handshake it expects. */
function sendAstm(port, records) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let index = -1;         // -1 = waiting for the ACK to our ENQ
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('the bridge did not answer in time')); }, 8000);

    socket.on('connect', () => socket.write(Buffer.from([ENQ])));
    socket.on('data', chunk => {
      for (const byte of chunk) {
        if (byte !== ACK) continue;
        index++;
        if (index < records.length) socket.write(astmFrame(index + 1, records[index]));
        else {
          socket.write(Buffer.from([EOT]));
          clearTimeout(timer);
          setTimeout(() => { socket.end(); resolve(); }, 200);
          return;
        }
      }
    });
    socket.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

/** Speak HL7 over MLLP. */
function sendHl7(port, message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('no ACK from the bridge')); }, 8000);
    socket.on('connect', () => {
      socket.write(Buffer.concat([Buffer.from([0x0b]), Buffer.from(message, 'latin1'), Buffer.from([0x1c, 0x0d])]));
    });
    socket.on('data', chunk => {
      const text = chunk.toString('latin1');
      if (text.includes('MSA')) {
        clearTimeout(timer);
        setTimeout(() => { socket.end(); resolve(text); }, 100);
      }
    });
    socket.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

/* ==========================================================================
   0. The scene: an LHIMS-owned link that must be left alone
   ======================================================================== */
console.log('\n[0] Recording the link LHIMS already owns, so the system knows to stay away');

const sections = (await j('/sections', { token: A })).json ?? [];
const sectionId = sections.find(s => /haemat/i.test(s.name))?.id ?? sections[0]?.id;

const haem1 = (await j('/equipment', { token: A, method: 'POST', body: {
  name: `Sysmex XN-550 (LHIMS) ${stamp}`, equipmentCategory: 'analyser', sectionId, status: 'operational',
} })).json?.id;
const haem2 = (await j('/equipment', { token: A, method: 'POST', body: {
  name: `Sysmex XN-330 (second) ${stamp}`, equipmentCategory: 'analyser', sectionId, status: 'operational',
} })).json?.id;
const chem1 = (await j('/equipment', { token: A, method: 'POST', body: {
  name: `Selectra Pro S ${stamp}`, equipmentCategory: 'analyser', sectionId, status: 'operational',
} })).json?.id;

const lhimsLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Haematology 1 — LHIMS ${stamp}`, equipmentId: haem1, sectionId,
  profileKey: 'sysmex_xn', role: 'lhims_owned', mode: 'server', protocol: 'astm',
  listenPort: PORT_LHIMS, remoteHost: '10.10.0.9', remotePort: PORT_LHIMS,
} });
check('the LHIMS-owned link can be recorded', lhimsLink.status === 201, JSON.stringify(lhimsLink.json)?.slice(0, 160));
check('and the bridge marks it as left alone rather than running',
  lhimsLink.json?.state === 'blocked', `${lhimsLink.json?.state}`);
check('saying plainly why', /LHIMS/i.test(String(lhimsLink.json?.state_detail ?? '')), lhimsLink.json?.state_detail);
// On the row that matters most, "running" must never be shown next to a link
// the bridge has deliberately not opened.
check('and never reports itself as running', lhimsLink.json?.running === false, `running=${lhimsLink.json?.running}`);

/* ==========================================================================
   1. The safety rules, attacked directly
   ======================================================================== */
console.log('\n[1] Trying to disturb the working link — every one of these must be refused');

const started = await j(`/instrument-links/${lhimsLink.json.id}/start`, { token: A, method: 'POST' });
check('starting an LHIMS-owned link is refused', started.status === 400, `${started.status}`);
check('and the refusal explains the risk',
  /working today|disturb|not open/i.test(String(started.json?.error ?? '')), started.json?.error);

const portTheft = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Port thief ${stamp}`, role: 'sechlims_only', mode: 'server', protocol: 'astm', listenPort: PORT_LHIMS,
} });
check('a second link cannot take the port LHIMS is using', portTheft.status === 400, `${portTheft.status}`);
check('and is told which link owns it',
  /LHIMS|owns/i.test(String(portTheft.json?.error ?? '')), portTheft.json?.error);

const dialTheft = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Dial thief ${stamp}`, role: 'sechlims_only', mode: 'client', protocol: 'astm',
  remoteHost: '10.10.0.9', remotePort: PORT_LHIMS,
} });
check('nor dial the analyser LHIMS is connected to', dialTheft.status === 400, `${dialTheft.status}`);
check('because a second host connection can drop the first',
  /one host connection|drop/i.test(String(dialTheft.json?.error ?? '')), dialTheft.json?.error);

const doubleSend = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Double sender ${stamp}`, role: 'lhims_owned', mode: 'server', protocol: 'astm',
  listenPort: PORT_BASE + 8,
  // Everything else filled in, so what it trips on is the safety rule and not
  // a missing field.
  forwardEnabled: true, forwardTarget: 'lhims_api',
  lhimsUrl: 'http://10.10.0.5/', lhimsUsername: 'lhims', lhimsMapKey: 'sysmex_xs500i',
} });
check('forwarding to LHIMS from a link LHIMS already has is refused', doubleSend.status === 400, `${doubleSend.status}`);
check('because it would send the same result twice',
  /twice/i.test(String(doubleSend.json?.error ?? '')), doubleSend.json?.error);

/* ==========================================================================
   2. The second haematology analyser — pure gain, nothing existing touched
   ======================================================================== */
console.log('\n[2] The second haematology analyser, which transmits to nothing today');

const haemLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Haematology 2 ${stamp}`, equipmentId: haem2, sectionId,
  profileKey: 'sysmex_xn', role: 'sechlims_only', mode: 'server', protocol: 'astm',
  listenPort: PORT_HAEM2, controlPatterns: ['QC', 'QC1', 'QC2', 'XbarM'],
} });
check('it can be given its own link on its own port', haemLink.status === 201, JSON.stringify(haemLink.json)?.slice(0, 160));
await wait(400);
const haemState = (await j('/instrument-links', { token: A })).json?.find(l => l.id === haemLink.json.id);
check('and the bridge is listening for it', haemState?.state === 'listening', `${haemState?.state}: ${haemState?.state_detail}`);

// A patient sample, exactly as a Sysmex sends one.
await sendAstm(PORT_HAEM2, [
  'H|\\^&|||XN-550^1.0|||||||P|1|20260829103000',
  'P|1||||^^||||||||||||||||||||||||||',
  'O|1|SC260829-0142||^^^^FBC|R||20260829102800|||||||||||||||||F',
  'R|1|^^^WBC|6.21|10*3/uL||N||F||||20260829102900',
  'R|2|^^^RBC|4.55|10*6/uL||N||F||||20260829102900',
  'R|3|^^^HGB|13.4|g/dL||N||F||||20260829102900',
  'R|4|^^^PLT|248|10*3/uL||N||F||||20260829102900',
  'L|1|N',
]);
await wait(600);

let messages = (await j(`/instrument-links/${haemLink.json.id}/messages`, { token: A })).json ?? [];
const patient = messages.find(m => m.sample_id === 'SC260829-0142');
check('a patient transmission is received and recorded', Boolean(patient), `${messages.length} message(s)`);
check('with all four results read', patient?.result_count === 4, `${patient?.result_count}`);
check('and is NOT mistaken for a control', patient?.kind === 'patient', patient?.kind);
check('the analyser\'s mnemonics are mapped to the system\'s analytes',
  patient?.parsed_values?.some(v => v.code === 'HGB' && v.analyte === 'Haemoglobin'),
  JSON.stringify(patient?.parsed_values?.map(v => `${v.code}->${v.analyte}`)));

/*
 * A reading transmitted with its own reference interval keeps it.
 *
 * R-6 is the reference ranges field, and the parser has always read it, but
 * for a long time nothing carried it past the parser into the stored reading —
 * so the report could never fall back to it. That fallback is the whole
 * provision for a sample whose patient has no date of birth on file: this
 * laboratory's intervals are age-banded, an unknown age fits none of them, and
 * the analyser's own interval is then the only one there is. Dropped in
 * between, a report for such a sample prints a result with no range beside it
 * and no flag, which is the quietest way to lose an abnormal result.
 */
await sendAstm(PORT_HAEM2, [
  'H|\\^&|||XN-550^1.0|||||||P|1|20260829113000',
  'P|1||||^^||||||||||||||||||||||||||',
  'O|1|SC260829-0199||^^^^FBC|R||20260829112800|||||||||||||||||F',
  'R|1|^^^WBC|6.21|10*3/uL|4.0 to 10.0|N||F||||20260829112900',
  'R|2|^^^HGB|19.8|g/dL|13.0 to 17.0|H||F||||20260829112900',
  'L|1|N',
]);
await wait(600);
const ranged = ((await j(`/instrument-links/${haemLink.json.id}/messages`, { token: A })).json ?? [])
  .find(m => m.sample_id === 'SC260829-0199');
const rangedBy = Object.fromEntries((ranged?.parsed_values ?? []).map(v => [v.code, v]));
check('a transmitted reference interval survives into the stored reading',
  rangedBy.WBC?.referenceRange === '4.0 to 10.0', JSON.stringify(rangedBy.WBC));
check('and so does the analyser\'s own flag beside it',
  rangedBy.HGB?.referenceRange === '13.0 to 17.0' && rangedBy.HGB?.flag === 'H',
  JSON.stringify(rangedBy.HGB));

// The same analyser, running its control.
await sendAstm(PORT_HAEM2, [
  'H|\\^&|||XN-550^1.0|||||||P|1|20260829080000',
  'P|1||||QC2^^||||||||||||||||||||||||||',
  'O|1|QC2||^^^^FBC|R||20260829075500|||||||||||||||||F',
  'R|1|^^^WBC|7.24|10*3/uL||N||F||||20260829075800',
  'R|2|^^^HGB|13.6|g/dL||N||F||||20260829075800',
  'R|3|^^^PLT|251|10*3/uL||N||F||||20260829075800',
  'C|1|I|QC LOT HC26041|G',
  'L|1|N',
]);
await wait(600);

messages = (await j(`/instrument-links/${haemLink.json.id}/messages`, { token: A })).json ?? [];
const control = messages.find(m => m.sample_id === 'QC2');
check('a control transmission is recognised as a control', control?.kind === 'control', control?.kind);
check('and its lot is picked out of the comment record', control?.lot_number === 'HC26041', control?.lot_number);

const waiting = (await j('/iqc/portal/feed-messages', { token: A })).json ?? [];
const parked = waiting.find(m => m.sample_id === 'QC2');
check('it is parked on the IQC bench, not accepted behind anybody\'s back',
  Boolean(parked) && parked.status !== 'accepted', `${parked?.status}`);
check('and says why it could not be matched to a control material',
  parked?.status === 'unmatched' && /no active control material/i.test(String(parked?.status_note ?? '')),
  parked?.status_note);

/* ==========================================================================
   3. The chemistry analyser — the one LHIMS never supported
   ======================================================================== */
console.log('\n[3] A chemistry analyser, which the LHIMS middleware was never written for');

const chemLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Chemistry 1 ${stamp}`, equipmentId: chem1, sectionId,
  profileKey: 'selectra_pro', role: 'sechlims_only', mode: 'server', protocol: 'astm',
  listenPort: PORT_CHEM1,
} });
check('it gets its own link too', chemLink.status === 201);
await wait(400);

await sendAstm(PORT_CHEM1, [
  'H|\\^&|||Selectra ProS^2.1|||||||P|1|20260829094500',
  'O|1|CTRL-NORM||^^^^CHEM|R||20260829094000|||||||||||||||||F',
  'R|1|^^^GLU|5.4|mmol/L||N||F',
  'R|2|^^^CREA|88|umol/L||N||F',
  'R|3|^^^ALT|31|U/L||N||F',
  'L|1|N',
]);
await wait(600);

const chemMessages = (await j(`/instrument-links/${chemLink.json.id}/messages`, { token: A })).json ?? [];
check('chemistry results arrive', chemMessages.length >= 1, `${chemMessages.length}`);
check('mapped through the chemistry profile',
  chemMessages[0]?.parsed_values?.some(v => v.code === 'CREA' && v.analyte === 'Creatinine'),
  JSON.stringify(chemMessages[0]?.parsed_values?.map(v => `${v.code}->${v.analyte}`)));
check('and CTRL-NORM is read as a control', chemMessages[0]?.kind === 'control', chemMessages[0]?.kind);

// The haematology link must be entirely unaffected by anything chemistry did.
const haemAfter = (await j('/instrument-links', { token: A })).json?.find(l => l.id === haemLink.json.id);
check('the haematology link is untouched by the chemistry one',
  haemAfter?.state === 'listening' || haemAfter?.state === 'connected', `${haemAfter?.state}`);
check('both analysers are live at the same time — the thing LHIMS cannot do',
  ['listening', 'connected'].includes(haemAfter?.state)
  && ['listening', 'connected'].includes((await j('/instrument-links', { token: A })).json?.find(l => l.id === chemLink.json.id)?.state));

/* ==========================================================================
   4. HL7, for the newer analysers
   ======================================================================== */
console.log('\n[4] An HL7 analyser');

const hl7Link = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Mindray BC-5800 ${stamp}`, sectionId, profileKey: 'mindray_bc5800',
  role: 'sechlims_only', mode: 'server', protocol: 'hl7', listenPort: PORT_HL7,
} });
check('an HL7 link starts', hl7Link.status === 201);
await wait(400);

const ack = await sendHl7(PORT_HL7, [
  'MSH|^~\\&|Mindray|BC-5800|SECHLIMS|LAB|20260829110000||ORU^R01|MSG00021|P|2.3.1',
  'PID|1||QC1||Control^Level1',
  'OBR|1||QC1|00001^Automated Count^99MRC|||20260829105500',
  'OBX|1|NM|6690-2^WBC^LN||7.15|10*9/L|4.0-10.0|N|||F',
  'OBX|2|NM|718-7^HGB^LN||13.2|g/dL|11.0-16.0|N|||F',
  'OBX|3|NM|777-3^PLT^LN||245|10*9/L|150-400|N|||F',
].join('\r'));
check('the analyser gets its HL7 acknowledgement', /MSA\|AA/.test(ack), ack.slice(0, 80));
await wait(600);

const hl7Messages = (await j(`/instrument-links/${hl7Link.json.id}/messages`, { token: A })).json ?? [];
check('the HL7 message is read', hl7Messages.length >= 1, `${hl7Messages.length}`);
check('its three results are picked out', hl7Messages[0]?.result_count === 3, `${hl7Messages[0]?.result_count}`);
check('the OBX identifiers map to analytes',
  hl7Messages[0]?.parsed_values?.some(v => v.analyte === 'Haemoglobin'),
  JSON.stringify(hl7Messages[0]?.parsed_values?.map(v => `${v.code}->${v.analyte}`)));
check('and QC1 is read as a control', hl7Messages[0]?.kind === 'control', hl7Messages[0]?.kind);

/* ==========================================================================
   5. Proving a mapping before trusting it
   ======================================================================== */
console.log('\n[5] Trying a transmission without an analyser in the room');

const dry = await j(`/instrument-links/${haemLink.json.id}/simulate`, { token: A, method: 'POST', body: {
  text: [
    'H|\\^&|||XN-550^1.0|||||||P|1|20260829120000',
    'O|1|QC1||^^^^FBC|R||20260829115500|||||||||||||||||F',
    'R|1|^^^HGB|13.9|g/dL||N||F',
    'R|2|^^^WEIRDCODE|42|x||N||F',
    'L|1|N',
  ].join('\r\n'),
} });
check('a pasted transmission can be tried without recording anything', dry.status === 200);
check('it says what each code would become',
  dry.json?.messages?.[0]?.results?.some(r => r.code === 'HGB' && r.analyte === 'Haemoglobin' && r.mapped === true));
check('and shows an unrecognised code as itself rather than inventing a name',
  dry.json?.messages?.[0]?.results?.some(r => r.code === 'WEIRDCODE' && r.analyte === 'WEIRDCODE' && r.mapped === false));
check('it says whether the message would be treated as a control',
  dry.json?.messages?.[0]?.wouldBeTreatedAs === 'control', dry.json?.messages?.[0]?.wouldBeTreatedAs);

const before = (await j(`/instrument-links/${haemLink.json.id}/messages`, { token: A })).json?.length ?? 0;
await j(`/instrument-links/${haemLink.json.id}/simulate`, { token: A, method: 'POST', body: { text: 'H|\\^&|||X|||||||P|1\rL|1|N' } });
const after = (await j(`/instrument-links/${haemLink.json.id}/messages`, { token: A })).json?.length ?? 0;
check('trying a message really does not record one', before === after, `${before} then ${after}`);

/* ==========================================================================
   6. Telling a control from a patient
   ======================================================================== */
console.log('\n[6] The distinction everything rests on');

const boundary = await j(`/instrument-links/${haemLink.json.id}/simulate`, { token: A, method: 'POST', body: {
  text: [
    'H|\\^&|||XN|||||||P|1',
    'O|1|SC2024QCX0031||^^^^FBC|R||20260829120000|||||||||||||||||F',
    'R|1|^^^HGB|12.1|g/dL||N||F',
    'L|1|N',
  ].join('\r\n'),
} });
check('a patient sample whose number merely CONTAINS "QC" is not swept into the QC record',
  boundary.json?.messages?.[0]?.wouldBeTreatedAs === 'patient',
  `${boundary.json?.messages?.[0]?.wouldBeTreatedAs} for SC2024QCX0031`);

const hyphenated = await j(`/instrument-links/${haemLink.json.id}/simulate`, { token: A, method: 'POST', body: {
  text: ['H|\\^&|||XN|||||||P|1', 'O|1|QC-2||^^^^FBC|R||20260829120000|||||||||||||||||F', 'R|1|^^^HGB|13.0|g/dL||N||F', 'L|1|N'].join('\r\n'),
} });
check('but one genuinely named QC-2 is', hyphenated.json?.messages?.[0]?.wouldBeTreatedAs === 'control',
  `${hyphenated.json?.messages?.[0]?.wouldBeTreatedAs} for QC-2`);

/* ==========================================================================
   6b. The acknowledgement an analyser actually reads
   --------------------------------------------------------------------------
   A result that reaches SECHLIMS and is answered badly is worse than one that
   never arrives: the analyser decides the transmission failed and stops
   sending. So the reply is read back byte for byte, as the machine reads it.
   ======================================================================== */
console.log('\n[6b] The acknowledgement');

const PORT_ACK = PORT_BASE + 4;
const ackLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `Humacount 5D ${stamp}`, sectionId,
  role: 'sechlims_only', mode: 'server', protocol: 'auto', listenPort: PORT_ACK,
} });
check('a link that works the protocol out for itself starts', ackLink.status === 201,
  JSON.stringify(ackLink.json)?.slice(0, 160));
await wait(500);

/*
 * The MSH a Dymind-built counter sends, control id and all. It is the shape
 * that matters: the reply has to echo THIS field and no other.
 */
const DYMIND_ID = `20250924_213756_${stamp}`;
const dymind = [
  `MSH|^~\\&|DF5x|Dymind|||20261027181312||ORU^R01|${DYMIND_ID}|P|2.3.1||||||UNICODE`,
  `PID|1|||${`26090${stamp}`.slice(0, 10)}|Boafo^Kendrick|||Male`,
  `OBR|1||${`26090${stamp}`.slice(0, 10)}|01001^Automated Count^99MRC||20261027181300`,
  'OBX|1|NM|6690-2^WBC^LN||7.42|10*9/L|4.0-10.0|N|||F',
  'OBX|2|NM|718-7^HGB^LN||13.8|g/dL|11.0-16.0|N|||F',
].join('\r');

const dymindAck = await sendHl7(PORT_ACK, dymind);
const ackBody = dymindAck.replace(/^\x0b/, '').replace(/\x1c\r?$/, '');
const ackSegments = ackBody.split('\r');

check('the analyser is answered', /MSA\|AA/.test(ackBody), ackBody.slice(0, 120));
check('the acknowledgement names the message it answers',
  ackSegments.some(seg => seg === `MSA|AA|${DYMIND_ID}`),
  JSON.stringify(ackSegments));
check('every segment is terminated, the last one included',
  ackBody.endsWith('\r') && ackSegments.filter(Boolean).length === 2,
  JSON.stringify(ackBody));
check('the acknowledgement carries a control id of its own',
  (ackSegments[0] ?? '').split('|')[9] !== DYMIND_ID && Boolean((ackSegments[0] ?? '').split('|')[9]),
  ackSegments[0]);
check('and answers in the version the analyser spoke',
  (ackSegments[0] ?? '').split('|')[11] === '2.3.1', ackSegments[0]);
check('its message type answers the trigger that was sent',
  (ackSegments[0] ?? '').split('|')[8] === 'ACK^R01', ackSegments[0]);

await wait(700);
const ackMessages = (await j(`/instrument-links/${ackLink.json.id}/messages`, { token: A })).json ?? [];
check('and the result itself is recorded', ackMessages.length >= 1, `${ackMessages.length}`);

/* ---- a control run, which the analyser marks Q -------------------------- */
/*
 * The HumaCount's manual: "In an ACK message, the processing ID is consistent
 * with the received message", and a QC response "differs from a counting result
 * response message only in the value of MSH-11, which is Q". Answering a
 * control run with P acknowledges something the analyser never sent.
 */
const QC_ID = `QC_${stamp}`;
const qcAck = await sendHl7(PORT_ACK, [
  `MSH|^~\\&|DF5x|Dymind|||20261027181312||ORU^R01|${QC_ID}|Q|2.3.1||||||UNICODE`,
  `OBR|1||QC1|00002^Manual Count^99MRC`,
  'OBX|1|NM|6690-2^WBC^LN||7.42|10*9/L|4.0-10.0|N|||F',
].join('\r'));
const qcBody = qcAck.replace(/^\x0b/, '').replace(/\x1c\r?$/, '');
check('a control run is acknowledged as a control run, not as a patient result',
  (qcBody.split('\r')[0] ?? '').split('|')[10] === 'Q', qcBody.split('\r')[0]);
check('and it still names the message it answers',
  qcBody.includes(`MSA|AA|${QC_ID}`), qcBody.slice(0, 160));
check('the acknowledgement says which character set it is in',
  /\|UNICODE/.test(qcBody.split('\r')[0] ?? ''), qcBody.split('\r')[0]);

/* ---- an MSH a field short, which several counters send ------------------ */
const SHORT_ID = `SHORT_${stamp}`;
const shortAck = await sendHl7(PORT_ACK, [
  `MSH|^~\\&|DF5x|Dymind||20261027181312||ORU^R01|${SHORT_ID}|P|2.3.1`,
  `OBR|1||SH${stamp}|01001^Automated Count^99MRC`,
  'OBX|1|NM|6690-2^WBC^LN||5.10|10*9/L|4.0-10.0|N|||F',
].join('\r'));
check('an MSH that is a field short is still answered with ITS control id',
  shortAck.includes(`MSA|AA|${SHORT_ID}`), shortAck.replace(/[\x0b\x1c]/g, '').slice(0, 160));

/* ---- HL7 sent with no MLLP wrapper at all ------------------------------ */
const BARE_ID = `BARE_${stamp}`;
const bare = await new Promise((resolve, reject) => {
  const socket = net.createConnection({ host: '127.0.0.1', port: PORT_ACK });
  const timer = setTimeout(() => { socket.destroy(); resolve(''); }, 9000);
  socket.on('connect', () => socket.write([
    `MSH|^~\\&|DF5x|Dymind|||20261027181500||ORU^R01|${BARE_ID}|P|2.3.1`,
    `OBR|1||BR${stamp}|01001^Automated Count^99MRC`,
    'OBX|1|NM|6690-2^WBC^LN||6.60|10*9/L|4.0-10.0|N|||F',
  ].join('\r'), 'latin1'));
  socket.on('data', chunk => {
    clearTimeout(timer);
    setTimeout(() => { socket.end(); resolve(chunk.toString('latin1')); }, 150);
  });
  socket.on('error', e => { clearTimeout(timer); reject(e); });
});
check('an analyser that sends HL7 without the MLLP wrapper is still answered',
  bare.includes(`MSA|AA|${BARE_ID}`), bare.slice(0, 160) || '(nothing came back)');
check('and the reply is unwrapped too, as that analyser expects',
  Boolean(bare) && !bare.startsWith('\x0b'), JSON.stringify(bare.slice(0, 12)));
await wait(900);
const bareMessages = (await j(`/instrument-links/${ackLink.json.id}/messages`, { token: A })).json ?? [];
check('its result is recorded like any other',
  bareMessages.some(m => String(m.raw_message ?? '').includes(BARE_ID)), `${bareMessages.length} message(s)`);

/* ---- a connection that says nothing ------------------------------------ */
await new Promise(resolve => {
  const socket = net.createConnection({ host: '127.0.0.1', port: PORT_ACK });
  socket.on('connect', () => setTimeout(() => { socket.end(); resolve(); }, 700));
  socket.on('error', () => resolve());
});
await wait(600);
const quietLog = (await j(`/instrument-links/${ackLink.json.id}/events`, { token: A })).json ?? [];
const quietText = JSON.stringify(quietLog);
check('a connection that sends nothing says so in the log',
  /connected for .* and sent nothing/.test(quietText), quietText.slice(-300));

/* ---- the role is what decides where results go -------------------------- */
const contradiction = await j(`/instrument-links/${ackLink.json.id}`, { token: A, method: 'PUT', body: {
  forwardEnabled: true, forwardTarget: 'tcp', forwardHost: '10.10.0.9', forwardPort: 3121,
} });
const afterSave = (await j('/instrument-links', { token: A })).json?.find(l => l.id === ackLink.json.id);
check('a SECHLIMS-only link cannot be made to carry results to LHIMS',
  Number(afterSave?.forward_enabled ?? 0) === 0,
  `${contradiction.status} forward_enabled=${afterSave?.forward_enabled}`);

/* ==========================================================================
   6c. What happens to the connection after a transmission
   --------------------------------------------------------------------------
   Two kinds of analyser. One holds a connection all day; the other sends,
   waits to be acknowledged, waits for the computer to hang up, and — left
   waiting — abandons the link until somebody presses reconnect on the machine.
   The link carries the choice, and this proves both halves of it.
   ======================================================================== */
console.log('\n[6c] Holding the connection, or letting it go');

/** Transmit, then report what the socket did for the next few seconds. */
function transmitAndWatch(port, message, waitMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const seen = { acked: false, endedByServer: false, stillOpen: false };
    const finish = () => { socket.destroy(); resolve(seen); };
    const timer = setTimeout(() => { seen.stillOpen = !seen.endedByServer; finish(); }, waitMs);
    socket.on('connect', () => socket.write(
      Buffer.concat([Buffer.from([0x0b]), Buffer.from(message, 'latin1'), Buffer.from([0x1c, 0x0d])])));
    socket.on('data', chunk => { if (chunk.toString('latin1').includes('MSA')) seen.acked = true; });
    // A FIN from SECHLIMS arrives as the end of our readable side.
    socket.on('end', () => { seen.endedByServer = true; clearTimeout(timer); setTimeout(finish, 50); });
    socket.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

const hl7For = id => [
  `MSH|^~\\&|DF5x|Dymind|||20261027181312||ORU^R01|${id}|P|2.3.1`,
  `OBR|1||${id}|01001^Automated Count^99MRC`,
  'OBX|1|NM|6690-2^WBC^LN||7.42|10*9/L|4.0-10.0|N|||F',
].join('\r');

const held = await transmitAndWatch(PORT_ACK, hl7For(`HOLD_${stamp}`), 6_000);
check('by default the connection is left open after a transmission',
  held.acked && held.stillOpen && !held.endedByServer, JSON.stringify(held));

const switched = await j(`/instrument-links/${ackLink.json.id}`, { token: A, method: 'PUT', body: {
  closeAfterMessage: true,
} });
check('a link can be set to hang up once the result is acknowledged',
  switched.status === 200 && Number(switched.json?.close_after_message ?? 0) === 1,
  `${switched.status} ${JSON.stringify(switched.json?.close_after_message)}`);
await wait(900);

const letGo = await transmitAndWatch(PORT_ACK, hl7For(`CLOSE_${stamp}`), 9_000);
check('and then SECHLIMS closes it itself, after acknowledging',
  letGo.acked && letGo.endedByServer, JSON.stringify(letGo));
await wait(600);
const afterClose = (await j(`/instrument-links/${ackLink.json.id}/messages`, { token: A })).json ?? [];
check('the result still arrived in full',
  afterClose.some(m => String(m.raw_message ?? '').includes(`CLOSE_${stamp}`)), `${afterClose.length} message(s)`);

/* ---- an analyser that aborts the way this one does --------------------- */
/*
 * The exact symptom from the bench: transmit, be acknowledged, then abandon the
 * connection with a reset rather than closing it. What the log says about that
 * is the whole of what a laboratory has to go on.
 */
await j(`/instrument-links/${ackLink.json.id}`, { token: A, method: 'PUT', body: { closeAfterMessage: false } });
await wait(800);
await new Promise((resolve, reject) => {
  const socket = net.createConnection({ host: '127.0.0.1', port: PORT_ACK });
  socket.on('connect', () => socket.write(Buffer.concat([
    Buffer.from([0x0b]), Buffer.from(hl7For(`RESET_${stamp}`), 'latin1'), Buffer.from([0x1c, 0x0d])])));
  socket.on('data', () => setTimeout(() => {
    // A reset, not a close — which is what the analyser sends.
    if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
    else socket.destroy();
    resolve();
  }, 300));
  socket.on('error', () => resolve());
  setTimeout(() => { socket.destroy(); reject(new Error('no acknowledgement came back')); }, 8_000);
});
await wait(1_200);
const dropLog = JSON.stringify((await j(`/instrument-links/${ackLink.json.id}/events`, { token: A })).json ?? []);
check('a connection the analyser abandons is explained in words, not in errno',
  /dropped the connection without closing it/.test(dropLog), dropLog.slice(-400));
check('and the one setting that answers it is named',
  /After each transmission/.test(dropLog), dropLog.slice(-400));

/* ---- an analyser that sends two messages down one connection ----------- */
const batch = await new Promise((resolve, reject) => {
  const socket = net.createConnection({ host: '127.0.0.1', port: PORT_ACK });
  const frame = text => Buffer.concat([Buffer.from([0x0b]), Buffer.from(text, 'latin1'), Buffer.from([0x1c, 0x0d])]);
  let acks = 0;
  const timer = setTimeout(() => { socket.destroy(); resolve({ acks, closed: false }); }, 12_000);
  socket.on('connect', () => {
    socket.write(frame(hl7For(`BATCH1_${stamp}`)));
    // The second one arrives a second later, well inside the quiet window.
    setTimeout(() => { if (!socket.destroyed) socket.write(frame(hl7For(`BATCH2_${stamp}`))); }, 1_000);
  });
  socket.on('data', chunk => { acks += (chunk.toString('latin1').match(/MSA/g) ?? []).length; });
  socket.on('end', () => { clearTimeout(timer); setTimeout(() => { socket.destroy(); resolve({ acks, closed: true }); }, 50); });
  socket.on('error', e => { clearTimeout(timer); reject(e); });
});
await wait(800);
const bothIn = (await j(`/instrument-links/${ackLink.json.id}/messages`, { token: A })).json ?? [];
check('hanging up waits for an analyser that sends more than one message',
  batch.acks >= 2
  && bothIn.some(m => String(m.raw_message ?? '').includes(`BATCH1_${stamp}`))
  && bothIn.some(m => String(m.raw_message ?? '').includes(`BATCH2_${stamp}`)),
  JSON.stringify(batch));

await j(`/instrument-links/${ackLink.json.id}`, { token: A, method: 'PUT', body: { closeAfterMessage: false } });
await wait(700);

/* ==========================================================================
   6d. A HumaStar, both ways its own manual validates
   --------------------------------------------------------------------------
   HUMAN's interface manual offers two routes and validates both: the ASTM file
   its HI software writes to an Output Worklist folder when a worksheet is
   approved, and — from software 1.5 — ASTM over TCP on a port the analyser
   listens on. The third, a RESTful API, the manual says outright is not
   validated by HUMAN, so nothing here depends on it.

   The payload is the manual's own worked example, including the sentinel it
   writes for a test that was scheduled and never run.
   ======================================================================== */
console.log('\n[6d] A HumaStar, both ways');

const HUMASTAR_RECORDS = [
  'H|\\^&|||HS300SR^V1.0|||||Host||P|1|20261029134056',
  `P|1||HS${stamp}1||HS${stamp}1|||MALE||||||||||||||||||||||`,
  'O|1|||GOT|False||||||||Serum|||||||||||||',
  'R|1|GOT||U / 1||||125.0||||20261029134012|',
  'O|2|||GLU|False||||||||Serum|||||||||||||',
  'R|1|GLU||mg / dL||||92.4||||20261029134015|',
  // Scheduled, never run: the vendor writes this sentinel, and it is not a result.
  'O|3|||CHOL|False||||||||Serum|||||||||||||',
  'R|1|CHOL||mg / dL||||-99000000000||||00010101000000|',
  `P|2||Serodos-${stamp}||Serodos-${stamp}|||Control||||||||||||||||||||`,
  'O|1|||GOT|False||||||||Serum|||||||||||||',
  'R|1|GOT||U / 1||||12.0||||20261029134042|',
  'L||N',
];

/* ---- the file the HI software writes ----------------------------------- */
const HUMASTAR_DIR = `/tmp/humastar-${stamp}`;
fs.mkdirSync(HUMASTAR_DIR, { recursive: true });

const fileLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `HumaStar 300SR file ${stamp}`, sectionId, profileKey: 'humastar_300sr',
  role: 'sechlims_only', mode: 'file_drop', protocol: 'astm',
  watchPath: HUMASTAR_DIR, filePattern: '*.astm, *.txt',
} });
check('a link can watch the analyser’s Output Worklist', fileLink.status === 201,
  JSON.stringify(fileLink.json)?.slice(0, 160));
await wait(600);

fs.writeFileSync(`${HUMASTAR_DIR}/WL${stamp}.astm`, HUMASTAR_RECORDS.join('\r\n'));
await wait(2_800);
await j(`/instrument-links/${fileLink.json.id}/fetch`, { token: A, method: 'POST', body: {} });
await wait(900);

const fromFile = (await j(`/instrument-links/${fileLink.json.id}/messages`, { token: A })).json ?? [];
check('the approved worksheet is read out of the folder', fromFile.length >= 1, `${fromFile.length} message(s)`);

const hsPatient = fromFile.find(m => String(m.sample_id ?? '').includes(`HS${stamp}1`));
const hsControl = fromFile.find(m => String(m.sample_id ?? '').toUpperCase().includes('SERODOS'));
check('the sample identifier is taken from the patient record, where this analyser puts it',
  Boolean(hsPatient), JSON.stringify(fromFile.map(m => m.sample_id)));
check('every test on that sample is one result, not one message each',
  (hsPatient?.parsed_values ?? []).length === 3,
  JSON.stringify((hsPatient?.parsed_values ?? []).map(v => `${v.code}=${v.value}`)));
check('the readings are the numbers the analyser measured',
  (hsPatient?.parsed_values ?? []).find(v => v.code === 'GOT')?.value === '125.0'
  && (hsPatient?.parsed_values ?? []).find(v => v.code === 'GLU')?.value === '92.4',
  JSON.stringify((hsPatient?.parsed_values ?? []).map(v => `${v.code}=${v.value}`)));
check('a test that was scheduled and never run carries no result',
  (hsPatient?.parsed_values ?? []).find(v => v.code === 'CHOL')?.value === '',
  JSON.stringify((hsPatient?.parsed_values ?? []).find(v => v.code === 'CHOL')));
check('the method names are read through the profile',
  (hsPatient?.parsed_values ?? []).find(v => v.code === 'GOT')?.analyte === 'AST',
  JSON.stringify((hsPatient?.parsed_values ?? []).map(v => `${v.code}->${v.analyte}`)));
check('and the control request is recognised as a control',
  hsControl?.kind === 'control', `${control?.kind} for ${hsControl?.sample_id}`);

/* ---- ASTM over TCP, the analyser listening ----------------------------- */
/*
 * From software 1.5 the HI software listens and the LIS dials it, so here the
 * test plays the ANALYSER: it listens, waits to be dialled, and then transmits
 * with the ENQ/ACK handshake exactly as the manual's state diagram describes.
 */
const ANALYSER_PORT = PORT_BASE + 7;
const analyser = net.createServer(socket => {
  let index = -1;
  socket.on('data', chunk => {
    for (const byte of chunk) {
      if (byte !== ACK) continue;
      index++;
      if (index < HUMASTAR_RECORDS.length) socket.write(astmFrame(index + 1, HUMASTAR_RECORDS[index]));
      else { socket.write(Buffer.from([EOT])); setTimeout(() => socket.end(), 200); return; }
    }
  });
  socket.on('error', () => {});
  // The analyser opens the conversation once the LIS has connected.
  setTimeout(() => { if (!socket.destroyed) socket.write(Buffer.from([ENQ])); }, 300);
});
await new Promise(resolve => analyser.listen(ANALYSER_PORT, '127.0.0.1', resolve));

const tcpLink = await j('/instrument-links', { token: A, method: 'POST', body: {
  name: `HumaStar 300SR tcp ${stamp}`, sectionId, profileKey: 'humastar_300sr',
  role: 'sechlims_only', mode: 'client', protocol: 'astm',
  remoteHost: '127.0.0.1', remotePort: ANALYSER_PORT,
} });
check('a link can dial the analyser, as ASTM over TCP needs', tcpLink.status === 201,
  JSON.stringify(tcpLink.json)?.slice(0, 160));
await wait(3_000);

const fromTcp = (await j(`/instrument-links/${tcpLink.json.id}/messages`, { token: A })).json ?? [];
const tcpPatient = fromTcp.find(m => String(m.sample_id ?? '').includes(`HS${stamp}1`));
check('the same transmission arrives over TCP', Boolean(tcpPatient),
  JSON.stringify(fromTcp.map(m => m.sample_id)));
check('with the same readings',
  (tcpPatient?.parsed_values ?? []).find(v => v.code === 'GOT')?.value === '125.0',
  JSON.stringify((tcpPatient?.parsed_values ?? []).map(v => `${v.code}=${v.value}`)));

await j(`/instrument-links/${tcpLink.json.id}/stop`, { token: A, method: 'POST' });
await j(`/instrument-links/${fileLink.json.id}/stop`, { token: A, method: 'POST' });
await new Promise(resolve => analyser.close(resolve));

/* ---- the address a technician is sent to type in ----------------------- */
const hostInfo = (await j('/instrument-links/host', { token: A })).json ?? {};
const offered = hostInfo.addresses ?? [];
check('this computer offers an address to type into the analyser', offered.length > 0,
  JSON.stringify(offered));
check('and every address says what it is',
  offered.every(a => typeof a.kind === 'string' && typeof a.note === 'string'), JSON.stringify(offered));
check('a remote-access address is never the one offered first when an ordinary one exists',
  !(offered[0]?.kind === 'remote' && offered.some(a => a.kind === 'lan')), JSON.stringify(offered));

/* ==========================================================================
   7. Stopping cleanly
   ======================================================================== */
console.log('\n[7] Stopping');

for (const id of [haemLink.json.id, chemLink.json.id, hl7Link.json.id, ackLink.json.id]) {
  await j(`/instrument-links/${id}/stop`, { token: A, method: 'POST' });
}
await wait(300);
const stopped = (await j('/instrument-links', { token: A })).json ?? [];
check('every link we started is stopped',
  [haemLink.json.id, chemLink.json.id, hl7Link.json.id].every(id => stopped.find(l => l.id === id)?.running === false));
check('and the LHIMS-owned link is still exactly where it was: left alone',
  stopped.find(l => l.id === lhimsLink.json.id)?.state === 'blocked');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
