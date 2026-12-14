/**
 * A cabled analyser that will not open, and what the laboratory is told.
 *
 * ----------------------------------------------------------------------------
 * The case this reproduces
 * ----------------------------------------------------------------------------
 * A Sysmex XN-550 was wired to a host with a serial cable and the link pointed
 * at COM4. The register showed the link running. It also showed it failing.
 * The live log filled, every fifteen seconds, with one line:
 *
 *     COM4 could not be opened: Open (SetCommState): Unknown error code 31
 *
 * Three separate faults are in that sentence, and this proves each is gone.
 *
 *   ONE. The link was counted as RUNNING. `start()` sets `opened` optimistically
 *   and the serial failure path never cleared it, so the overview showed
 *   "1 running" and "1 failing" for the same link, and the diagnostic reported
 *   a link that had never opened a port as up.
 *
 *   TWO. `attach` ran whatever the open had done. A port that never opened was
 *   given framing, idle timers and a silence report, and the register was told
 *   the analyser had connected — which is why it "showed connected for a short
 *   period" before failing. Every retry attached again.
 *
 *   THREE. The message said nothing anybody could act on. Reaching SetCommState
 *   at all means the port EXISTS and was opened; what failed was configuring
 *   the device behind it. That is an adapter or driver fault, and no setting on
 *   the link screen can mend it — but the log invited somebody to spend an
 *   afternoon trying baud rates.
 *
 *   npx tsx scripts/serial-link-check.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeSerialFault, listSerialPorts, probeSerialPort } from '../server/services/instrumentBridge/serialPort.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const PTY_RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'serial-pty-relay.py');

const ENQ = 0x05, ACK = 0x06, EOT = 0x04, STX = 0x02, ETX = 0x03;

/** One ASTM frame, as an analyser puts it on the wire. */
function astmFrame(n, text) {
  const body = Buffer.from(`${n % 8}${text}\r`, 'latin1');
  const withEtx = Buffer.concat([body, Buffer.from([ETX])]);
  let sum = 0; for (const b of withEtx) sum = (sum + b) & 0xff;
  return Buffer.concat([
    Buffer.from([STX]), withEtx,
    Buffer.from(`${sum.toString(16).toUpperCase().padStart(2, '0')}\r\n`, 'latin1'),
  ]);
}

const WINDOWS_PORTS = [
  { path: 'COM3', label: 'FTDI · USB Serial Port (COM3)' },
  { path: 'COM4', label: 'Prolific · Prolific USB-to-Serial Comm Port (COM4)' },
];

/* ============================================================================
   The laboratory's own line, word for word
   ========================================================================= */
console.log('\nOpen (SetCommState): Unknown error code 31');
console.log('------------------------------------------');
{
  const fault = describeSerialFault('COM4', 'Open (SetCommState): Unknown error code 31', WINDOWS_PORTS);
  const said = `${fault.note} ${fault.fix ?? ''}`;

  check('it says the port exists and was opened', /exists on this computer and was opened/i.test(fault.note), fault.note);
  check('it does not blame the COM number', !/wrong COM|no such port/i.test(said));
  check('it names the device behind the port', said.includes('Prolific USB-to-Serial Comm Port (COM4)'), fault.note);
  check('it sends somebody to Device Manager', /Device Manager/.test(said));
  check('it names the fault people actually meet', /Code 10|counterfeit/i.test(said));
  check('it says the link screen cannot mend it',
    /not in the cable, the COM number or any setting on this screen/i.test(said), fault.note);
  check('the state line is readable', fault.label === 'The adapter is not working', fault.label);
  check('and it is not retried as though it would heal', fault.transient === false);
  check('nothing of the raw error survives into the sentence',
    !/SetCommState|error code 31/i.test(said), said);
}

/* ============================================================================
   The fault that IS about the settings must not be confused with it
   ========================================================================= */
console.log('\nOpen (SetCommState): The parameter is incorrect 87');
console.log('--------------------------------------------------');
{
  const fault = describeSerialFault('COM4', 'Open (SetCommState): The parameter is incorrect 87', WINDOWS_PORTS);
  const said = `${fault.note} ${fault.fix ?? ''}`;
  check('this one does point at the settings', /baud rate, data bits, parity or stop bits/i.test(said), said);
  check('and offers the setting every analyser here supports', /9600 baud, 8 data bits, no parity, 1 stop bit/.test(said));
  check('it does not send anybody to Device Manager', !/Device Manager/.test(said));
  check('the two are told apart', fault.label !== 'The adapter is not working', fault.label);
}

/* ============================================================================
   A port this computer does not have
   ========================================================================= */
console.log('\nThere is no such port here');
console.log('--------------------------');
{
  const fault = describeSerialFault('COM9', 'Opening COM9: File not found', WINDOWS_PORTS);
  const said = `${fault.note} ${fault.fix ?? ''}`;
  check('it says there is no such port', /no port called COM9/i.test(said), fault.note);
  check('it lists what this computer can actually see', said.includes('COM3') && said.includes('COM4'), fault.note);
  check("it explains the mistake that causes this", /port on the ANALYSER, not on this\s+computer/i.test(said), fault.note);
  check('a port that may yet appear is retried normally', fault.transient === true);
}

/* ============================================================================
   Held by something else, and refused by this computer — different answers
   ========================================================================= */
console.log('\nHeld, and refused');
console.log('-----------------');
{
  const busy = describeSerialFault('COM4', 'Opening COM4: Access denied', WINDOWS_PORTS);
  check('a held port keeps the answer a BT1500 needs',
    /one program at each end/i.test(busy.note) && /virtual ports/i.test(busy.fix ?? ''), busy.note);

  const denied = describeSerialFault('/dev/ttyUSB0', 'Error: Permission denied, cannot open /dev/ttyUSB0', []);
  check('a permissions refusal is not reported as another program',
    !/another program/i.test(denied.note), denied.note);
  check('and names the group that fixes it', /dialout/.test(denied.fix ?? ''), denied.fix);
}

/* ============================================================================
   The same fault as the laboratory's, on this machine, for real
   ----------------------------------------------------------------------------
   Windows says SetCommState; Linux says the device would not answer an ioctl.
   One fault, one answer. /dev/null opens and then refuses to be configured,
   which is precisely the shape of the laboratory's COM4.
   ========================================================================= */
console.log('\nAgainst real devices on this machine');
console.log('------------------------------------');
{
  const missing = await probeSerialPort({
    path: '/dev/ttyNOTREAL', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', rtscts: false,
  });
  check('a port that is not there is reported as not there',
    !missing.ok && /no port called \/dev\/ttyNOTREAL/i.test(missing.note), missing.note);

  const unconfigurable = await probeSerialPort({
    path: '/dev/null', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', rtscts: false,
  });
  check('a device that opens and will not take settings is told apart from a missing one',
    !unconfigurable.ok && /was opened, but/i.test(unconfigurable.note), unconfigurable.note);
  check('and is sent to the adapter, not to the settings',
    /Device Manager|adapter/i.test(`${unconfigurable.note} ${unconfigurable.fix ?? ''}`), unconfigurable.note);

  const { ports, note } = await listSerialPorts();
  check('the port list reads without throwing', Array.isArray(ports), String(note));
}

/* ============================================================================
   The three live faults, in the bridge itself
   ========================================================================= */
console.log('\nA link whose port never opens');
console.log('-----------------------------');
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-check-'));
  process.env.SECH_LIMS_DATA_DIR = root;
  process.env.SECH_LIMS_DB_PATH = path.join(root, 'sechlims.db');
  const { getDb } = await import('../server/db/database.ts');
  const { getBridge } = await import('../server/services/instrumentBridge/index.ts');
  const db = getDb();

  const name = `Serial check ${Date.now().toString(36)}`;
  const info = db.prepare(`INSERT INTO instrument_links
      (name, link_code, role, mode, protocol, serial_path, serial_baud, serial_data_bits,
       serial_stop_bits, serial_parity, serial_flow, is_active)
      VALUES (?, ?, 'ours', 'serial', 'auto', '/dev/ttyNOTREAL', 9600, 8, 1, 'none', 'none', 1)`)
    .run(name, `SC${Date.now().toString(36).toUpperCase()}`);
  const id = Number(info.lastInsertRowid);

  const bridge = getBridge(getDb);
  bridge.restart(id);
  await new Promise(resolve => setTimeout(resolve, 1_500));

  const row = db.prepare('SELECT state, state_detail, last_error FROM instrument_links WHERE id = ?').get(id);
  check('the link reports itself as failed', row.state === 'error', `${row.state}: ${row.state_detail}`);
  check('it is NOT also reported as running', bridge.isRunning(id) === false,
    'the overview showed "1 running" beside "1 failing" for this very link');
  check('the detail is the sentence, not the error code',
    /no port called \/dev\/ttyNOTREAL/i.test(String(row.state_detail)), row.state_detail);
  check('it never claimed to be connected',
    !/connected/i.test(String(row.state_detail)), row.state_detail);

  /*
   * The phantom connection.
   *
   * `attach` used to run whether or not the port had opened, which gave a
   * dead port framing, idle timers, a silence report and a disconnection
   * notice — and set the link's socket to it. That is what the laboratory saw
   * as "connected for a short period". Each retry attached another one.
   *
   * What proves it is gone: after several failed attempts the log holds the
   * failure and nothing else. A port that never opened cannot have
   * disconnected, and cannot have been silent at us.
   */
  await new Promise(resolve => setTimeout(resolve, 1_200));
  const log = bridge.events(id).events.map(entry => `${entry.level}: ${entry.text}`);
  const phantom = log.filter(entry => /disconnected|sent nothing|silent|connected from/i.test(entry));
  check('a port that never opened never reports a connection',
    phantom.length === 0, phantom.slice(0, 3).join(' | '));
  check('nor is it wired up as one',
    !log.some(entry => /acknowledgement/i.test(entry)), log.slice(0, 3).join(' | '));

  bridge.stopLink(id);
  await new Promise(resolve => setTimeout(resolve, 200));
  check('stopping it leaves nothing behind', bridge.isRunning(id) === false);
  db.prepare('DELETE FROM instrument_links WHERE id = ?').run(id);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temporary folder */ }
}

/* ============================================================================
   And a cable that DOES open still carries results
   ----------------------------------------------------------------------------
   The failure path was restructured — `attach` now runs inside the open
   handler rather than beside it — so the working case has to be proved, not
   assumed. A pseudo-terminal is a real serial port as far as the operating
   system is concerned: it opens, it takes settings, and bytes written into
   one end arrive at the other. An ASTM transmission is played into it and
   must come out as a stored result.
   ========================================================================= */
console.log('\nA cable that opens');
console.log('------------------');
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-live-'));
  process.env.SECH_LIMS_DATA_DIR = root;
  process.env.SECH_LIMS_DB_PATH = path.join(root, 'sechlims.db');
  const { getDb } = await import('../server/db/database.ts');
  const { getBridge } = await import('../server/services/instrumentBridge/index.ts');
  const db = getDb();

  // A pseudo-terminal is a real serial port as far as the operating system is
  // concerned: it opens, it takes settings, and bytes written at one end arrive
  // at the other. The relay holds the master end and speaks for the analyser.
  const relay = spawn('python3', ['-I', '-u', PTY_RELAY], { stdio: ['pipe', 'pipe', 'pipe'] });
  const devicePath = await new Promise((resolve, reject) => {
    let said = '';
    relay.stderr.on('data', chunk => {
      said += String(chunk);
      if (said.includes('\n')) resolve(said.trim());
    });
    setTimeout(() => reject(new Error('the pseudo-terminal never opened')), 5_000);
  });

  const probe = await probeSerialPort({
    path: devicePath, baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', rtscts: false,
  });
  check('a working port is reported as working', probe.ok, probe.note);
  check('and says so plainly', /opened at 9600 8N1/.test(probe.note), probe.note);

  const name = `Serial live ${Date.now().toString(36)}`;
  const info = db.prepare(`INSERT INTO instrument_links
      (name, link_code, role, mode, protocol, serial_path, serial_baud, serial_data_bits,
       serial_stop_bits, serial_parity, serial_flow, is_active)
      VALUES (?, ?, 'ours', 'serial', 'astm', ?, 9600, 8, 1, 'none', 'none', 1)`)
    .run(name, `SL${Date.now().toString(36).toUpperCase()}`, devicePath);
  const id = Number(info.lastInsertRowid);

  const bridge = getBridge(getDb);
  bridge.restart(id);
  await new Promise(resolve => setTimeout(resolve, 1_200));

  const openRow = db.prepare('SELECT state, state_detail FROM instrument_links WHERE id = ?').get(id);
  check('the link opens the cable', bridge.isRunning(id) === true, String(openRow.state_detail));
  check('and says it is open', openRow.state === 'connected', `${openRow.state}: ${openRow.state_detail}`);

  /* The analyser's side of the ASTM handshake, down the cable: ENQ, then one
     framed record per acknowledgement, then EOT. Every value here is invented.  */
  const records = [
    'H|\\^&|||CHECK^1|||||Host||P|1|20261214120000',
    'P|1||ZZSERIAL01|||||||||||||||',
    'O|1|ZZSERIAL01||^^^WBC|R||||||||||||||||||F',
    'R|1|^^^WBC|7.4|10*9/L||N||F||||20261214120000',
    'L|1|N',
  ];
  const acknowledged = await new Promise(resolve => {
    let sent = -1;            // -1 = waiting for the answer to ENQ
    let acks = 0;
    const done = setTimeout(() => resolve(acks), 6_000);
    relay.stdout.on('data', chunk => {
      for (const byte of chunk) {
        if (byte !== ACK) continue;
        acks++;
        sent++;
        if (sent < records.length) relay.stdin.write(astmFrame(sent + 1, records[sent]));
        else { relay.stdin.write(Buffer.from([EOT])); clearTimeout(done); setTimeout(() => resolve(acks), 600); return; }
      }
    });
    relay.stdin.write(Buffer.from([ENQ]));
  });

  check('the host answers the analyser on the cable', acknowledged === records.length + 1,
    `${acknowledged} acknowledgements`);

  const stored = db.prepare('SELECT COUNT(*) n FROM instrument_messages WHERE sample_id = ?').get('ZZSERIAL01');
  check('what the analyser sent down the cable is stored', stored.n === 1, `${stored.n} rows`);
  check('once, not once for every reconnection', stored.n <= 1, `${stored.n} rows`);

  const live = bridge.events(id).events.map(e => e.text || '').join(' | ');
  check('and the live log shows the transmission', /ZZSERIAL01|message|received/i.test(live), live.slice(0, 160));

  bridge.stopLink(id);
  try { relay.kill(); } catch { /* already gone */ }
  db.prepare('DELETE FROM instrument_links WHERE id = ?').run(id);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temporary folder */ }
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
