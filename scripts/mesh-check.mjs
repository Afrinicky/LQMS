/**
 * One laboratory, several hosts.
 *
 * ----------------------------------------------------------------------------
 * What this is about
 * ----------------------------------------------------------------------------
 * A unit with two analysers runs two machines, because each piece of analyser
 * software insists on the computer it was installed on. A patient whose
 * chemistry ran on one and whose haematology ran on the other has to be
 * filled twice, from two screens.
 *
 * None of it is compulsory. Every installation of either product stands on
 * its own and stays that way until an administrator says otherwise, and can
 * be set back again. A laboratory that wants nothing to do with this does
 * nothing, and nothing changes for it.
 *
 * Where it IS wanted, one host is named the mother. A child keeps every
 * transmission it receives and also sends a copy to her; when a bench asks its own host for a
 * sample that host does not hold, the host asks the mother. The extension
 * keeps talking to the host it was installed from, and nothing in the browser
 * is reconfigured.
 *
 * What has to be true, and is checked here against TWO REAL HOSTS on two real
 * databases talking over a real socket:
 *
 *   1. A child's transmission reaches the mother, and the mother files it
 *      under the child it came from.
 *   2. Offering the same transmission twice stores one. (A child re-offers
 *      whenever the answer is lost on the way back.)
 *   3. A child whose mother is switched off loses nothing: the transmission
 *      is stored here, marked waiting, and goes when she answers.
 *   4. A child fetches from the mother a sample it does not hold, and stores
 *      it exactly as a transmission read from its own analyser.
 *   5. What a child already holds is not fetched back as a second copy.
 *   6. The wrong shared word is refused.
 *   7. A host that is not a mother answers nothing.
 *   8. A mother who accepts the connection and then says nothing does not
 *      hang the bench: the lookup gives up in seconds and the page fills from
 *      what this host holds.
 *   9. A host nobody has arranged anything for is standalone, offers nothing
 *      and asks nobody — even with a mother sitting there answering.
 *  10. A host taken back out of the arrangement stops sending and stops
 *      asking, and keeps everything it had.
 *
 *   npx tsx scripts/mesh-check.mjs
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-check-'));
const motherDb = path.join(root, 'mother', 'sechlims.db');
const childDb = path.join(root, 'child', 'sechlims.db');
const SECRET = 'correct-horse-battery';
const PORT = 4471;

// The child host is THIS process, so its database must be chosen before the
// database module is imported.
process.env.SECH_LIMS_DB_PATH = childDb;
process.env.SECH_LIMS_DATA_DIR = path.join(root, 'child');
fs.mkdirSync(path.join(root, 'child'), { recursive: true });
fs.mkdirSync(path.join(root, 'mother'), { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

/**
 * Is anything already answering on the ports this check uses?
 *
 * It must not run if there is. A leftover host from an earlier run answers
 * the very requests this check expects to fail, and the phase that proves a
 * child loses nothing while its mother is switched off passes against a
 * mother that is quietly still running.
 */
async function portIsFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '127.0.0.1');
  });
}

/* ============================================================================
   The mother, in a process of her own
   ========================================================================= */
function startMother(port = PORT, role = 'mother', secret = SECRET) {
  return new Promise((resolve, reject) => {
    const host = spawn('npx', ['tsx', 'scripts/mesh-host.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SECH_LIMS_DB_PATH: motherDb,
        SECH_LIMS_DATA_DIR: path.join(root, 'mother'),
        MESH_PORT: String(port),
        MESH_ROLE: role,
        MESH_SECRET: secret,
        MESH_NAME: 'Chemistry bench',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      /*
       * Its own process group. `npx` starts the host in a child of its own,
       * so killing the handle kills the wrapper and leaves the server
       * listening — which once made this check pass against a host it
       * believed it had switched off. The group is killed, not the wrapper.
       */
      detached: true,
    });
    started.add(host);
    let said = '';
    const giveUp = setTimeout(() => reject(new Error(`the mother never started: ${said}`)), 90_000);
    host.stdout.on('data', chunk => {
      said += String(chunk);
      if (said.includes('listening')) { clearTimeout(giveUp); resolve(host); }
    });
    host.stderr.on('data', chunk => { said += String(chunk); });
    host.on('exit', code => { clearTimeout(giveUp); reject(new Error(`the mother exited ${code}: ${said}`)); });
  });
}

/** Every host this check started, so none outlives it. */
const started = new Set();

function stop(host) {
  if (!host) return;
  started.delete(host);
  try { process.kill(-host.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { host.kill('SIGKILL'); } catch { /* already gone */ }
}

// A check that throws half way through must not leave a server behind either.
process.on('exit', () => { for (const host of [...started]) stop(host); });

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/* ============================================================================
   The child, here
   ========================================================================= */
const { getDb } = await import('../server/db/database.ts');
const { saveMeshSettings, forgetMeshSettings, meshSettings, secretMatches } = await import('../server/services/mesh.ts');
const { queueForMother, flushToMother, pullFromMother } = await import('../server/services/meshForwarder.ts');
const { recordTransmission } = await import('../server/services/instrumentBridge/intake.ts');

const db = getDb();
const SAMPLE = 'ZZMESH0001';
const OTHER = 'ZZMESH0002';

function asChild(motherUrl, secret = SECRET) {
  forgetMeshSettings();
  return saveMeshSettings(getDb, { role: 'child', motherUrl, secret, hostName: 'Haematology bench' });
}

/** A transmission arriving on the child, exactly as its bridge records one. */
function ingest(sampleId, readings, fingerprint) {
  const id = recordTransmission(db, {
    linkId: null, peer: 'folder:/analyser/out',
    raw: `H|\\^&|||CHECK|||||Host||P|1|20261210111845\nP|1||${sampleId}|||||||||||||||`,
    sampleId, lotNumber: null, instrument: 'Check analyser',
    runAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    values: readings, kind: 'patient', fingerprint, forwardStatus: 'not_required',
  });
  queueForMother(getDb, id);
  return id;
}

const READINGS = [
  { code: 'CREA-1', analyte: 'Creatinine', value: '67.86', unit: 'umol/L', flag: null },
  { code: 'UREA', analyte: 'Urea', value: '5.1', unit: 'mmol/L', flag: null },
];
const LIPIDS = [
  { code: 'CHOL', analyte: 'Cholesterol', value: '7.75', unit: 'mmol/L', flag: null },
];

let mother = null;
let silent = null;
const motherHolds = () => new Database(motherDb, { readonly: true });

try {
  for (const port of [PORT, PORT + 1, PORT + 2]) {
    if (!await portIsFree(port)) {
      console.error(`\n  Something is already answering on 127.0.0.1:${port}. `
        + 'Stop it and run this again: this check cannot tell a switched-off mother '
        + 'from one that is still listening.\n');
      process.exit(2);
    }
  }

  /* ==========================================================================
     3. The mother is switched off. Nothing is lost.
     ====================================================================== */
  console.log('\nThe mother is switched off');
  asChild(`http://127.0.0.1:${PORT}`);
  ingest(SAMPLE, READINGS, 'fp-renal');
  const whileDown = await flushToMother(getDb);
  check('the transmission is still waiting, not discarded', whileDown.pending === 1,
    `${whileDown.pending} waiting`);
  check('the child still holds it for its own benches',
    db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get(SAMPLE).n === 1);
  const attempts = db.prepare('SELECT mesh_attempts a, mesh_error e FROM instrument_messages WHERE sample_id = ?').get(SAMPLE);
  check('the failure is counted and recorded', attempts.a === 1 && Boolean(attempts.e), JSON.stringify(attempts));

  /* ==========================================================================
     1 and 2. She answers. It goes, once.
     ====================================================================== */
  console.log('\nThe mother answers');
  mother = await startMother();
  const sent = await flushToMother(getDb);
  check('nothing is left waiting', sent.pending === 0, `${sent.pending} waiting`);
  {
    const held = motherHolds();
    const rows = held.prepare('SELECT * FROM instrument_messages WHERE sample_id = ?').all(SAMPLE);
    check('the mother holds it', rows.length === 1, `${rows.length} rows`);
    check('she knows which host it came from', rows[0]?.mesh_origin === 'Haematology bench', rows[0]?.mesh_origin);
    check('it is filed against no link of hers', rows[0]?.link_id === null, String(rows[0]?.link_id));
    check('the child is named in the peer', String(rows[0]?.peer ?? '').startsWith('mesh:'), rows[0]?.peer);
    check('the results came with it', JSON.parse(rows[0]?.parsed_values ?? '[]').length === 2);
    const child = held.prepare('SELECT * FROM mesh_children').all();
    check('she keeps a register of her children', child.length === 1 && child[0].messages_received === 1,
      JSON.stringify(child));
    held.close();
  }

  // Offered again, as a child does when the answer is lost on the way back.
  db.prepare("UPDATE instrument_messages SET mesh_status = 'pending' WHERE sample_id = ?").run(SAMPLE);
  await flushToMother(getDb);
  {
    const held = motherHolds();
    const n = held.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get(SAMPLE).n;
    check('offered twice, she stores one', n === 1, `${n} rows`);
    const register = held.prepare('SELECT messages_received m FROM mesh_children').get();
    check('and does not count it twice', register.m === 1, String(register.m));
    held.close();
  }

  /* ==========================================================================
     4 and 5. A bench asks for a sample this host never saw.
     ====================================================================== */
  console.log('\nA sample this host does not hold');
  // Put it on the mother only, as though it had come from a third machine.
  {
    const held = new Database(motherDb);
    const row = held.prepare('SELECT * FROM instrument_messages WHERE sample_id = ?').get(SAMPLE);
    held.prepare(`INSERT INTO instrument_messages
        (link_id, peer, raw_message, sample_id, lot_number, instrument_name, instrument_run_at,
         result_count, parsed_values, kind, forward_status, message_hash, mesh_status, mesh_origin)
        VALUES (NULL, 'mesh:other', ?, ?, NULL, 'Other analyser', ?, ?, ?, 'patient', 'not_required', 'fp-lipids', 'received', 'Chemistry bench')`)
      .run(row.raw_message.replace(SAMPLE, OTHER), OTHER, row.instrument_run_at, LIPIDS.length, JSON.stringify(LIPIDS));
    held.close();
  }

  const before = db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get(OTHER).n;
  const pulled = await pullFromMother(getDb, [OTHER], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  const after = db.prepare('SELECT * FROM instrument_messages WHERE sample_id = ?').all(OTHER);
  check('the child had never seen it', before === 0);
  check('it asked the mother and kept what came back', pulled.asked && pulled.stored === 1, JSON.stringify(pulled));
  check('the child now holds it', after.length === 1, `${after.length} rows`);
  check('with its results', JSON.parse(after[0]?.parsed_values ?? '[]').length === 1);
  check('marked as having come from the mother', after[0]?.mesh_status === 'received', after[0]?.mesh_status);
  check('and not queued back to her', after[0]?.mesh_status !== 'pending');

  const again = await pullFromMother(getDb, [OTHER], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  check('asked again, it is not stored twice', again.stored === 0
    && db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get(OTHER).n === 1);

  // What the child sent her must not come back as a second copy of itself.
  const own = await pullFromMother(getDb, [SAMPLE], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  check("a child's own transmission does not return as a duplicate",
    own.stored === 0 && db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get(SAMPLE).n === 1,
    JSON.stringify(own));

  /* ==========================================================================
     6. The wrong word.
     ====================================================================== */
  console.log('\nThe wrong shared word');
  const refused = await fetch(`http://127.0.0.1:${PORT}/api/mesh/hello`, {
    headers: { 'x-mesh-secret': 'not-the-word-at-all', 'x-mesh-host-key': 'k', 'x-mesh-host-name': 'Impostor' },
  });
  check('she refuses it', refused.status === 401, String(refused.status));
  const none = await fetch(`http://127.0.0.1:${PORT}/api/mesh/hello`);
  check('she refuses no word at all', none.status === 401, String(none.status));
  check('a shorter word is not a prefix match', !secretMatches(SECRET.slice(0, 5), SECRET));
  check('the right word is accepted', secretMatches(SECRET, SECRET));
  const impostor = motherHolds();
  check('a refused caller is not entered in the register',
    impostor.prepare("SELECT COUNT(*) n FROM mesh_children WHERE name = 'Impostor'").get().n === 0);
  impostor.close();

  /* ==========================================================================
     7. A host that is not a mother.
     ====================================================================== */
  console.log('\nA host that is not a mother');
  stop(mother);
  await wait(400);
  mother = await startMother(PORT + 1, 'standalone', SECRET);
  const notMother = await fetch(`http://127.0.0.1:${PORT + 1}/api/mesh/hello`, { headers: { 'x-mesh-secret': SECRET } });
  check('it answers nothing, even with the right word', notMother.status === 404, String(notMother.status));
  const offered = await fetch(`http://127.0.0.1:${PORT + 1}/api/mesh/transmissions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-mesh-secret': SECRET },
    body: JSON.stringify({ fingerprint: 'fp-x', sampleId: 'ZZMESH0003', values: [] }),
  });
  check('and takes no transmission', offered.status === 404, String(offered.status));
  stop(mother);
  mother = null;

  /* ==========================================================================
     8. A mother who accepts and then says nothing.
     ====================================================================== */
  console.log('\nA mother who accepts the connection and says nothing');
  silent = net.createServer(socket => { socket.on('error', () => {}); /* and no answer, ever */ });
  await new Promise(resolve => silent.listen(PORT + 2, '127.0.0.1', resolve));
  asChild(`http://127.0.0.1:${PORT + 2}`);
  const started = Date.now();
  const hung = await pullFromMother(getDb, ['ZZMESH0009'], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  const took = Date.now() - started;
  check('the bench is not left waiting', took < 6_000, `${took} ms`);
  check('and the page fills from what this host holds', hung.stored === 0);

  /* ==========================================================================
     9. A host nobody arranged anything for.
     ====================================================================== */
  console.log('\nA host nobody has arranged anything for');
  silent.close();
  silent = null;
  mother = await startMother();

  // As it arrives: no role, no address, no word.
  forgetMeshSettings();
  db.prepare("DELETE FROM settings WHERE key = 'mesh.settings'").run();
  forgetMeshSettings();
  check('it is standalone', meshSettings(getDb).role === 'standalone', meshSettings(getDb).role);

  const aloneId = ingest('ZZMESH0004', READINGS, 'fp-alone');
  const alone = db.prepare('SELECT mesh_status s FROM instrument_messages WHERE id = ?').get(aloneId);
  check('a transmission is not marked to be sent anywhere', alone.s === 'not_required', alone.s);
  check('nothing is waiting to go', (await flushToMother(getDb)).pending === 0);

  const askedNobody = await pullFromMother(getDb, ['ZZMESH0002'], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  check('and nobody is asked, though a mother is sitting there answering',
    askedNobody.asked === false && askedNobody.stored === 0, JSON.stringify(askedNobody));
  {
    const held = motherHolds();
    check('the mother never heard from it',
      held.prepare("SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = 'ZZMESH0004'").get().n === 0);
    held.close();
  }

  /* ==========================================================================
     10. A host taken back out of it.
     ====================================================================== */
  console.log('\nA host taken back out of the arrangement');
  asChild(`http://127.0.0.1:${PORT}`);
  const leavingId = ingest('ZZMESH0005', READINGS, 'fp-leaving');
  const beforeLeaving = db.prepare('SELECT COUNT(*) n FROM instrument_messages').get().n;

  forgetMeshSettings();
  saveMeshSettings(getDb, { role: 'standalone' });
  check('it is standalone again', meshSettings(getDb).role === 'standalone');
  check('it keeps every transmission it had',
    db.prepare('SELECT COUNT(*) n FROM instrument_messages').get().n === beforeLeaving);
  check('including the one it had not yet sent',
    db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE id = ?').get(leavingId).n === 1);
  check('nothing more is sent', (await flushToMother(getDb)).pending === 1);
  {
    const held = motherHolds();
    check('so the mother never receives it',
      held.prepare("SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = 'ZZMESH0005'").get().n === 0);
    held.close();
  }
  const afterLeaving = await pullFromMother(getDb, ['ZZMESH0002'], { lookbackHours: 72, kind: 'any', normaliser: 'alnum' });
  check('and nothing more is asked of her', afterLeaving.asked === false);

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
} finally {
  stop(mother);
  if (silent) silent.close();
  try { db.close(); } catch { /* going away anyway */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temporary folder */ }
}

process.exit(fail ? 1 : 0);
