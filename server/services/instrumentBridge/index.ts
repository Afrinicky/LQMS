/**
 * The analyser bridge.
 *
 * THE FIRST RULE, and the one every decision below serves: an existing
 * transmission that works must not be disturbed.
 *
 * This laboratory's first haematology analyser talks to the national LHIMS
 * middleware and that link carries patient results. So the bridge is built to
 * stay out of its way, and it enforces that rather than trusting a person to
 * remember:
 *
 *   · A link recorded as LHIMS's is never started. Not "started carefully" —
 *     never. It sits in the register marked `blocked` so the laboratory can see
 *     the system knows about it and is leaving it alone.
 *
 *   · Before binding anything, the port is checked against every LHIMS-owned
 *     link, and refused if it collides. A typo in a port number must not be
 *     able to take the patient-results link down.
 *
 *   · The bridge is never IN the path. It does not proxy, intercept or relay
 *     the working link. It opens its OWN listener for analysers that transmit
 *     nowhere today — the second haematology analyser and both chemistry
 *     analysers — which is pure gain: three machines that currently reach
 *     nothing start reaching SECHLIMS, and nothing that works is touched.
 *
 *   · One link never affects another. Each has its own server, its own framer
 *     and its own error handling; a chemistry analyser sending rubbish cannot
 *     stop the haematology link, and a port that will not bind fails that link
 *     alone.
 *
 * Forwarding a copy ONWARD to the LHIMS middleware exists, and is off. It is
 * how LHIMS could eventually carry all four analysers, but that is a decision
 * the laboratory takes deliberately once this has proved itself — and it is
 * refused outright for a link LHIMS already receives, because two copies of one
 * result is a worse failure than none.
 */
import net from 'node:net';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  decodeExport, detectProtocol, drainFramer, effectiveProtocol, framerFor, parseFor, printableBytes,
  splitTransmissions, Bt1500Framer, STX, type Framer, type AnalyserMessage,
} from './protocols.js';

/**
 * How often to ask a polled analyser whether it has anything.
 *
 * Fifteen seconds is a compromise between a bench waiting for a result and a
 * serial line carrying needless traffic. It only sets the floor: a report
 * always triggers the next request immediately, so a batch arrives at the
 * speed of the connection rather than one every fifteen seconds.
 */
const BT1500_POLL_MS = 15_000;
import {
  LINK_CLOSE_AFTER_MS, LINK_FOLDER_POLL_MS, LINK_IDLE_FLUSH_MS, LINK_MAX_FRAME_BYTES, LINK_RECONNECT_MS,
  SERIAL_MAX_RETRY_MS,
  classifyMessage, linkForwards, linkIsOurs, mapAnalyte, modeIsPassive,
} from '../../../shared/constants/instruments.js';
import {
  LHIMS_MAX_ATTEMPTS, LHIMS_TAP_FILENAME, LHIMS_TAP_MAX_CATCHUP_BYTES, LHIMS_TAP_POLL_MS, LHIMS_TAP_START_AT_END,
  lhimsAccepted, lhimsMeasureId, lhimsResultUrl, lhimsSafeUrl,
} from '../../../shared/constants/lhims.js';
import { queueForMother } from '../meshForwarder.js';
import { noteGraphs } from './graphics.js';
import { alreadyRecorded, parkControlRun, recordTransmission } from './intake.js';
import { diagnoseWatchPath } from './watchPath.js';
import { describeSerialFault, listSerialPorts, type SerialFault } from './serialPort.js';
import { convertValue } from '../../../shared/constants/units.js';

/**
 * Which unit this laboratory keeps a parameter in, if it has said.
 *
 * Looked up by the parameter's own name first and then by the analyser's code,
 * so a laboratory can set it once for Reticulocytes rather than once for every
 * mnemonic that reaches it. Nothing configured means nothing is rescaled.
 */
function unitWanted(map: Record<string, string>, analyte: string, code: string): string | null {
  if (!map) return null;
  for (const key of [analyte, code]) {
    if (!key) continue;
    const want = map[key] ?? map[String(key).toUpperCase()] ?? map[String(key).toLowerCase()];
    if (want && String(want).trim()) return String(want).trim();
  }
  return null;
}

/* ============================================================================
   Where the client's log actually is
   ----------------------------------------------------------------------------
   Somebody setting a link up types where the LHIMS client lives — `C:\Sysmex`.
   That is a folder, and it is the honest answer to "where is the client": the
   log is the file inside it. Refusing it, or worse, accepting it and then
   silently following a folder as though it were a file, costs an afternoon and
   explains nothing. A folder is read as "the log in here"; a file is read as
   itself.
   ========================================================================= */

/** Names a client's append log goes by, best first. */
const LOG_NAMES = [LHIMS_TAP_FILENAME, 'LHIMSDataOutput.txt', 'DataInput.txt', 'data.txt'];

export interface TapTarget {
  /** The file to follow, once a folder has been resolved to what is in it. */
  file: string | null;
  /** What was decided, in words, for the screen and the link's state. */
  note: string;
  /** True when the path given was a folder and a file inside it was chosen. */
  resolvedFromFolder: boolean;
}

export function resolveTapTarget(target?: string | null): TapTarget {
  const given = String(target ?? '').trim();
  if (!given) return { file: null, note: `No path to the client's ${LHIMS_TAP_FILENAME} is set.`, resolvedFromFolder: false };

  let stat: fs.Stats;
  try { stat = fs.statSync(given); }
  catch { return { file: null, note: `${given} cannot be reached from this host.`, resolvedFromFolder: false }; }

  if (stat.isFile()) return { file: given, note: `Following ${given}.`, resolvedFromFolder: false };
  if (!stat.isDirectory()) return { file: null, note: `${given} is not a file this host can read.`, resolvedFromFolder: false };

  let names: string[] = [];
  try { names = fs.readdirSync(given); } catch {
    return { file: null, note: `${given} is a folder this host cannot list.`, resolvedFromFolder: true };
  }

  // The client's own log, by name, whatever case the file system uses.
  for (const wanted of LOG_NAMES) {
    const found = names.find(n => n.toLowerCase() === wanted.toLowerCase());
    if (found) {
      return {
        file: path.join(given, found),
        note: `${given} is a folder, so its ${found} is being followed.`,
        resolvedFromFolder: true,
      };
    }
  }

  // Nothing named like a client log. The most recently written text file in the
  // folder is the next best answer, and saying which one was chosen matters
  // more than choosing it.
  const candidates = names
    .filter(n => /\.(txt|log|dat)$/i.test(n))
    .map(n => {
      const full = path.join(given, n);
      try { const st = fs.statSync(full); return st.isFile() ? { full, n, at: st.mtimeMs } : null; }
      catch { return null; }
    })
    .filter(Boolean) as Array<{ full: string; n: string; at: number }>;
  candidates.sort((a, b) => b.at - a.at);

  if (candidates.length) {
    return {
      file: candidates[0].full,
      note: `${given} is a folder with no ${LHIMS_TAP_FILENAME} in it, so its most recent log, ${candidates[0].n}, is being followed.`,
      resolvedFromFolder: true,
    };
  }

  return {
    file: null,
    note: `${given} is a folder, and there is no ${LHIMS_TAP_FILENAME} in it. Switch WRITE_TO_FILE on in the client, or point this link straight at the file it writes.`,
    resolvedFromFolder: true,
  };
}

/* ============================================================================
   What the bridge has just done
   ----------------------------------------------------------------------------
   A transmission is a conversation, and until now the only trace of one was a
   row appearing in a table some seconds later. The LHIMS client puts the
   conversation on the screen as it happens — connected, message received,
   message sent, result transmitted — and a laboratory watching a sample run
   can see whether it worked without waiting or guessing.

   This is the same thing: a ring of the last few hundred events, in memory,
   that the screen reads from a cursor. In memory on purpose — it is a window
   onto what is happening now, not a record. The record is `instrument_messages`
   and it is written first, before any of this.
   ========================================================================= */
export type BridgeEventLevel = 'info' | 'in' | 'out' | 'ok' | 'warn' | 'error';

export interface BridgeEvent {
  id: number;
  at: string;
  linkId: number;
  level: BridgeEventLevel;
  text: string;
  /** The transmission itself, where there is one, trimmed for a screen. */
  detail?: string | null;
}

const EVENT_RING = 400;

/* ============================================================================
   Handing a recorded transmission on
   ----------------------------------------------------------------------------
   The bridge's job ends when a message is written down. Where that message
   goes next — a hospital information system, a second laboratory system, a
   folder somebody imports from — is the middleware's job, and the two are kept
   apart deliberately: the bridge must keep working whether or not anything is
   listening here.

   So this is an OBSERVER, not a dependency. It is registered by the middleware
   engine at startup, it is called after the message is safely recorded, and it
   is wrapped so that nothing it does can affect the transmission that produced
   it. A middleware that throws, hangs or is simply absent costs the bridge
   nothing at all.
   ========================================================================= */
export interface RecordedMessage {
  linkId: number;
  instrumentMessageId: number;
  protocol: string;
  kind: string;
  sampleId: string | null;
  lotNumber: string | null;
  instrument: string | null;
  runAt: string | null;
  results: Array<{ analyte: string; code: string; value: string; unit: string | null; flag: string | null }>;
  raw: string;
}

type MessageObserver = (message: RecordedMessage) => void;

let messageObserver: MessageObserver | null = null;

/** Register the one observer. Passing null removes it. */
export function observeMessages(observer: MessageObserver | null): void {
  messageObserver = observer;
}

type DB = any;
type DbGetter = () => DB;

interface LinkRow {
  id: number; link_code: string; name: string;
  equipment_id: number | null; section_id: number | null;
  profile_key: string | null; role: string; mode: string; protocol: string;
  listen_host: string | null; listen_port: number | null;
  remote_host: string | null; remote_port: number | null;
  watch_path: string | null;
  analyte_map: string | null; unit_map: string | null; control_patterns: string | null;
  forward_enabled: number; forward_host: string | null; forward_port: number | null;
  close_after_message?: number;
  last_peer_mac?: string | null;
  peer_conflict?: string | null;
  forward_target: string | null;
  lhims_url: string | null; lhims_username: string | null; lhims_password: string | null;
  lhims_map_key: string | null; measure_map: string | null; outbound_unit_map: string | null;
  tap_path: string | null; tap_offset: number | null;
  // An analyser on the other end of an RS-232 cable rather than the network.
  serial_path?: string | null; serial_baud?: number | null;
  serial_data_bits?: number | null; serial_stop_bits?: number | null;
  serial_parity?: string | null; serial_flow?: string | null;
  // 'listen' waits to be sent results; 'ask' runs the polled dialogue.
  poll_mode?: string | null;
  // Fetching, for the modes that can be asked rather than only pushed to.
  fetch_enabled: number; fetch_interval_seconds: number | null;
  file_pattern: string | null; archive_path: string | null; delete_after_read: number;
  auto_start: number; is_active: number;
}

/* ============================================================================
   Which device is actually answering for an address
   ----------------------------------------------------------------------------
   Two machines configured with the same IP address is the quietest fault a
   hospital network has. Everything works until the two disagree about who owns
   the address, and then a connection that has been running all morning is reset
   by a machine that knows nothing about it. From inside an application it looks
   like the analyser dropping the link for no reason — which is exactly what the
   laboratory sees, and exactly what it cannot diagnose.

   The host's own neighbour table knows the answer. Looking it up costs one
   command per connection and turns an unexplainable reset into a sentence.
   ========================================================================= */
const MAC_PATTERN = /\b([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5})\b/i;

function run(command: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    try {
      execFile(command, args, { timeout: 2_000, windowsHide: true }, (error, stdout) => {
        resolve(error ? '' : String(stdout ?? ''));
      });
    } catch { resolve(''); }
  });
}

/** The hardware address answering for an IP, as this host currently believes. */
export async function hardwareAddressOf(ip: string): Promise<string | null> {
  const address = String(ip ?? '').replace(/^::ffff:/i, '').replace(/:\d+$/, '').trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return null;
  for (const [command, args] of [
    ['arp', ['-a', address]],        // Windows, macOS
    ['ip', ['neigh', 'show', address]],
    ['arp', ['-n', address]],
  ] as Array<[string, string[]]>) {
    const output = await run(command, args);
    for (const line of output.split(/\r?\n/)) {
      if (!line.includes(address)) continue;
      const found = line.match(MAC_PATTERN);
      if (found) return found[1].toLowerCase().replace(/-/g, ':');
    }
  }
  return null;
}

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try { return (JSON.parse(value) ?? fallback) as T; } catch { return fallback; }
}

/**
 * Where Windows actually put the files, when it did not put them where it was
 * told.
 *
 * A folder under Program Files, Windows or ProgramData is protected. A 32-bit
 * program that writes there without administrator rights and without a modern
 * manifest is not refused — Windows quietly redirects the write into a private
 * copy under the user's own profile, and tells the program it succeeded. Older
 * analyser software does exactly this, which is how an export can report
 * success onto a folder that stays empty for everybody else.
 *
 * Nothing is read from here. The configured folder is the configured folder,
 * and silently reading a different one would be worse than reading nothing.
 * But the redirected copy is named on the screen, because otherwise the only
 * visible fact is an empty folder and the analyser insisting it exported.
 */
function virtualStoreTwin(dir: string): { path: string; files: number } | null {
  if (process.platform !== 'win32') return null;
  const m = /^[A-Za-z]:[\\/]+(Program Files \(x86\)|Program Files|Windows|ProgramData)[\\/]+(.*)$/i.exec(dir);
  if (!m) return null;
  const local = process.env.LOCALAPPDATA;
  if (!local) return null;
  const twin = path.join(local, 'VirtualStore', m[1], m[2]);
  try {
    if (!fs.statSync(twin).isDirectory()) return null;
    return { path: twin, files: fs.readdirSync(twin).length };
  } catch { return null; }
}

/** What one sweep of a watched folder found. */
interface SweepResult {
  /** Files read in full and ingested. */
  read: number;
  /** Files in the folder, of any name. */
  files: number;
  /** Of those, the ones the pattern accepted. */
  matched: number;
  /** Matched, but still being written when we looked. */
  waiting: number;
  /** Matched, but read on an earlier sweep. */
  already: number;
}

/**
 * How soon to look again at a folder that held a file still being written.
 * Longer than the two seconds a file must hold still, so one return visit is
 * normally enough.
 */
const FOLDER_SETTLE_RECHECK_MS = 2_500;

/**
 * What one part of a file pattern was meant to say.
 *
 * Whoever sets a link up types what the files are: "txt". Taken literally that
 * is a filename, it matches nothing a real analyser ever writes, and the folder
 * is swept past in silence. An extension on its own is therefore read as an
 * extension, however it was written.
 *
 *   txt    .txt    *.TXT     ->  *.txt     (every file of that extension)
 *   out.txt                  ->  out.txt   (that file)
 *   Export*.TXT              ->  unchanged (already a glob)
 *
 * The rule is narrow on purpose: a part that already carries a wildcard, or a
 * dot with something in front of it, is left exactly as typed, because someone
 * who writes a filename means that file.
 */
export function globFor(part: string): string {
  const text = part.trim();
  if (!text) return text;
  if (/[*?]/.test(text)) return text;
  // ".txt" and "txt" — an extension with nothing in front of it.
  if (/^\.?[A-Za-z0-9]+$/.test(text)) return `*.${text.replace(/^\./, '')}`;
  return text;
}

/* ============================================================================
   One link
   ========================================================================= */
class Link {
  readonly id: number;
  private getDb: DbGetter;
  private emit: (level: BridgeEventLevel, text: string, detail?: string | null) => void;
  private row: LinkRow;
  private server: net.Server | null = null;
  private socket: net.Socket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** How long this link waits before trying its serial port again. */
  private serialBackoffMs = LINK_RECONNECT_MS;
  /**
   * The BT1500 asks for nothing and offers nothing until it is asked.
   *
   * Every other analyser here transmits when it has something; this one holds
   * its reports until a host collects them, so the link has to keep asking.
   * The timer does that while a connection is up, and is cleared with the rest
   * when the link stops.
   */
  private pollTimer: NodeJS.Timeout | null = null;
  private idleTimers = new Map<net.Socket, NodeJS.Timeout>();
  private watcher: fs.FSWatcher | null = null;
  /** Only set when the folder could not be watched and must be polled instead. */
  private folderPollTimer: NodeJS.Timeout | null = null;
  /** Files seen but not yet settled, so a half-written one is never read. */
  private settling = new Map<string, { size: number; mtimeMs: number; firstSeen: number }>();
  /** The one pending return visit for files that were still being written. */
  private resweepTimer: ReturnType<typeof setTimeout> | null = null;
  private tapTimer: NodeJS.Timeout | null = null;
  private tapOffset = 0;
  private tapCarry = '';
  private stopping = false;
  /**
   * Whether this link actually opened anything.
   *
   * A blocked link is held in the bridge's map so its state can be reported,
   * but it has no socket and never will. Saying "running" next to the link
   * carrying patient results would be exactly the wrong thing to tell somebody
   * looking at this screen, so the two are kept apart.
   */
  private opened = false;

  /** The file actually being followed, once a folder has been resolved. */
  private tapFile: string | null = null;
  /** The last state written, so the live log carries changes rather than noise. */
  private lastState = '';
  /** How many messages this link has actually RECORDED since it started. */
  private ingested = 0;

  constructor(getDb: DbGetter, row: LinkRow, emit: (linkId: number, level: BridgeEventLevel, text: string, detail?: string | null) => void) {
    this.getDb = getDb;
    this.row = row;
    this.id = row.id;
    this.emit = (level, text, detail) => emit(row.id, level, text, detail);
  }

  private setState(state: string, detail?: string | null, error?: string | null) {
    const signature = `${state}|${detail ?? ''}`;
    if (signature !== this.lastState) {
      this.lastState = signature;
      this.emit(state === 'error' ? 'error' : state === 'blocked' ? 'warn' : 'info', detail || state);
    }
    try {
      this.getDb().prepare(`UPDATE instrument_links SET state = ?, state_detail = ?,
          last_error = COALESCE(?, last_error), updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(state, detail ?? null, error ?? null, this.id);
    } catch { /* a state note must never take the link down */ }
  }

  /**
   * Take a changed setting without re-opening anything.
   *
   * What a parameter is CALLED is not a socket. Restarting a link to pick up a
   * renamed analyte would close the listener, drop whatever the analyser had
   * open, and on a machine that does not re-dial by itself would cost the
   * laboratory a walk across the room — for a change that affects nothing but
   * how an arriving code is read. Only the settings that are safe to change
   * mid-connection are taken this way; anything touching the address, the
   * port, the protocol or the mode still goes through a restart.
   */
  applySettings(row: LinkRow): void {
    this.row = {
      ...this.row,
      name: row.name,
      profile_key: row.profile_key,
      analyte_map: row.analyte_map,
      unit_map: row.unit_map,
      control_patterns: row.control_patterns,
      measure_map: row.measure_map,
      outbound_unit_map: row.outbound_unit_map,
      lhims_map_key: row.lhims_map_key,
      lhims_url: row.lhims_url,
      lhims_username: row.lhims_username,
      lhims_password: row.lhims_password,
      forward_enabled: row.forward_enabled,
      forward_host: row.forward_host,
      forward_port: row.forward_port,
      forward_target: row.forward_target,
      close_after_message: row.close_after_message,
    };
  }

  /** What this link is set to, for the screen that shows it beside the log. */
  snapshot(): Record<string, unknown> {
    return {
      id: this.id, name: this.row.name, mode: this.row.mode, role: this.row.role,
      protocol: this.row.protocol, listenHost: this.row.listen_host, listenPort: this.row.listen_port,
      remoteHost: this.row.remote_host, remotePort: this.row.remote_port,
      watchPath: this.row.watch_path, tapPath: this.row.tap_path,
      followingFile: this.tapFile, offset: this.tapOffset,
    };
  }

  start(): void {
    this.stopping = false;
    this.opened = false;
    // A clash is reported until somebody has acted on it; starting the link
    // again is that act, and the next two connections prove whether it worked.
    this.peerHardware.clear();
    try { this.getDb().prepare('UPDATE instrument_links SET peer_conflict = NULL WHERE id = ?').run(this.id); }
    catch { /* the warning will simply be raised again */ }

    // The guard that matters. A link belonging to LHIMS is not started, and
    // the register says so rather than leaving somebody to wonder.
    if (!linkIsOurs(this.row.role, this.row.mode)) {
      this.setState('blocked', 'LHIMS owns this link. SECHLIMS is deliberately not binding or dialling it, so the existing transmission is untouched.');
      return;
    }
    if (!this.row.is_active) { this.setState('stopped', 'Switched off'); return; }
    this.opened = true;

    if (this.row.mode === 'lhims_tap') return this.startTap();
    if (this.row.mode === 'file_drop') return this.startWatcher();
    if (this.row.mode === 'client') return this.startClient();
    if (this.row.mode === 'serial') return this.startSerial();
    return this.startServer();
  }

  /* ---------------------------------------------------------------- server */
  private startServer(): void {
    const port = Number(this.row.listen_port);
    if (!Number.isFinite(port) || port <= 0) {
      this.setState('error', 'No port set for this link.', 'No port set');
      this.opened = false;
      return;
    }

    // Never bind a port an LHIMS-owned link uses. A mistyped port must not be
    // able to steal the patient-results link's socket.
    const clash = this.getDb().prepare(`SELECT name FROM instrument_links
        WHERE id != ? AND role = 'lhims_owned' AND is_active = 1
          AND (listen_port = ? OR remote_port = ?)`).get(this.id, port, port) as any;
    if (clash) {
      this.setState('blocked',
        `Port ${port} is recorded as belonging to "${clash.name}", which LHIMS owns. This link has not been started — change its port, or correct the other link's record.`,
        `Port ${port} reserved for an LHIMS-owned link`);
      this.opened = false;
      return;
    }

    const server = net.createServer(socket => this.attach(socket, 'inbound'));
    server.on('error', (error: NodeJS.ErrnoException) => {
      this.opened = false;
      const message = error.code === 'EADDRINUSE'
        ? `Port ${port} is already in use on this machine. Something else — very likely the LHIMS client — is listening on it. Give this link a different port; do not stop the other program.`
        : error.message;
      this.setState('error', message, message);
      this.server = null;
      // A port that is busy now may be free later, but retrying forever on a
      // port somebody else owns is how you end up racing them for it. One
      // clear failure, left for a person to resolve.
    });
    server.on('close', () => { if (!this.stopping) this.setState('stopped', 'The listener closed.'); });

    try {
      const host = this.row.listen_host?.trim() || undefined;
      server.listen(port, host, () => {
        this.setState('listening', `Waiting for ${this.row.name} on ${host ?? 'every interface'}:${port}`);
      });
      this.server = server;
    } catch (error) {
      this.setState('error', (error as Error).message, (error as Error).message);
    }
  }

  /* ---------------------------------------------------------------- client */
  private startClient(): void {
    const host = this.row.remote_host?.trim();
    const port = Number(this.row.remote_port);
    if (!host || !Number.isFinite(port) || port <= 0) {
      this.setState('error', 'No analyser address set for this link.', 'No address set');
      this.opened = false;
      return;
    }

    // Do not dial an analyser LHIMS is already speaking to. Most analysers
    // accept one host connection; a second one can drop the first.
    const clash = this.getDb().prepare(`SELECT name FROM instrument_links
        WHERE id != ? AND role = 'lhims_owned' AND is_active = 1
          AND remote_host = ? AND remote_port = ?`).get(this.id, host, port) as any;
    if (clash) {
      this.setState('blocked',
        `${host}:${port} is recorded as "${clash.name}", which LHIMS owns. Dialling it could drop the existing connection, so this link has not been started.`,
        'Analyser reserved for an LHIMS-owned link');
      this.opened = false;
      return;
    }

    const connect = () => {
      if (this.stopping) return;
      this.setState('connecting', `Connecting to ${host}:${port}`);
      const socket = net.createConnection({ host, port }, () => {
        this.setState('connected', `Connected to ${host}:${port}`);
        this.getDb().prepare('UPDATE instrument_links SET last_connected_at = CURRENT_TIMESTAMP WHERE id = ?').run(this.id);
      });
      this.attach(socket, `${host}:${port}`);
      socket.on('close', () => {
        this.socket = null;
        if (this.stopping) return;
        this.setState('connecting', `Lost the connection; retrying every ${Math.round(LINK_RECONNECT_MS / 1000)}s`);
        this.reconnectTimer = setTimeout(connect, LINK_RECONNECT_MS);
      });
      socket.on('error', error => {
        this.setState('error', (error as Error).message, (error as Error).message);
      });
      this.socket = socket;
    };
    connect();
  }


  /* ---------------------------------------------------------------- serial */
  /**
   * An analyser wired to this computer by an RS-232 cable.
   *
   * Everything else here reaches an analyser across the network. This one does
   * not touch the network at all: the instrument is on the other end of a
   * cable, and the operating system presents it as a port — COM1 on Windows,
   * /dev/ttyUSB0 on Linux. A Biotecnica BT1500 connects this way.
   *
   * The serial driver is loaded only when a link actually needs it. It is a
   * native module, and a host that has never wired an analyser directly should
   * not fail to start because a package it has no use for would not build. If
   * it is missing the link says so in words somebody can act on, and every
   * other link on the host carries on untouched.
   *
   * Once the port is open it is handed to the same `attach` every network link
   * uses, through a small adapter, so framing, acknowledgement, the idle
   * flush, the silence report and BT1500 polling all behave identically. A
   * serial link is a different wire, not a different protocol stack.
   */
  private startSerial(): void {
    const path = this.row.serial_path?.trim();
    if (!path) {
      this.setState('error', 'No serial port set for this link.', 'No serial port set');
      this.opened = false;
      return;
    }

    const settings = {
      path,
      baudRate: Number(this.row.serial_baud) || 9600,
      dataBits: (Number(this.row.serial_data_bits) || 8) as 7 | 8,
      stopBits: (Number(this.row.serial_stop_bits) || 1) as 1 | 2,
      parity: String(this.row.serial_parity || 'none') as 'none' | 'even' | 'odd',
      rtscts: String(this.row.serial_flow || 'hardware') === 'hardware',
      xon: String(this.row.serial_flow) === 'software',
      xoff: String(this.row.serial_flow) === 'software',
      autoOpen: false,
    };
    const described = `${path} at ${settings.baudRate} ${settings.dataBits}${settings.parity[0].toUpperCase()}${settings.stopBits}`;

    /*
     * One timer, and a patience that grows.
     *
     * Two things were wrong here. Each failure assigned `this.reconnectTimer`
     * without clearing what was already in it, so a failed open and a close
     * arriving together left two timers running and only one handle to cancel
     * — and every pass round doubled it. And a port Windows refuses to
     * configure was retried every fifteen seconds for as long as the host was
     * switched on, writing the same line into the log some six thousand times
     * a day. A fault that cannot come right on its own is now reported once
     * and then checked ever more slowly, up to a few minutes, so that an
     * adapter somebody has actually repaired is still picked up without
     * anybody restarting anything.
     */
    const reopen = (fault: SerialFault | null) => {
      if (this.stopping) return;
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.serialBackoffMs = fault && !fault.transient
        ? Math.min(SERIAL_MAX_RETRY_MS, Math.max(LINK_RECONNECT_MS, this.serialBackoffMs) * 2)
        : LINK_RECONNECT_MS;
      this.reconnectTimer = setTimeout(() => { void open(); }, this.serialBackoffMs);
    };

    const open = async () => {
      if (this.stopping) return;
      this.setState('connecting', `Opening ${described}`);

      let SerialPort: any;
      try {
        ({ SerialPort } = await import('serialport'));
      } catch {
        this.setState('error',
          'The serial driver is not installed on this computer, so a cabled analyser cannot be opened. '
          + 'Install the application\'s dependencies (npm install) and start it again. Nothing else on this host is affected.',
          'Serial driver not installed');
        this.opened = false;
        return;
      }

      const port = new SerialPort(settings);

      /*
       * The adapter. `attach` wants the handful of things a socket does, and a
       * serial port does all of them under other names or not at all —
       * keep-alive and a peer address mean nothing on a cable. Rather than
       * reshape the code path that carries results for every working analyser
       * on this host, the port is given the shape that path already expects.
       */
      const line: any = {
        setKeepAlive: () => undefined,
        remoteAddress: undefined,
        remotePort: undefined,
        get destroyed() { return !port.isOpen; },
        write: (chunk: Buffer) => { try { port.write(chunk); } catch { /* the close handler reports it */ } },
        end: () => { try { port.close(() => undefined); } catch { /* already gone */ } },
        destroy: () => { try { port.close(() => undefined); } catch { /* already gone */ } },
        on: (event: string, handler: (...args: any[]) => void) => { port.on(event, handler); return line; },
      };

      port.open(async (error: Error | null) => {
        if (!error) return;
        /*
         * What went wrong, in words, with what to do about it. Which fault it
         * is — no such port, a port another program holds, a port whose
         * device will not take settings — is read from where Windows gave up,
         * and the telling apart lives in serialPort.ts with the reasoning.
         *
         * The port list is read HERE, at the moment of the failure, rather
         * than taken from what was configured: an adapter that has fallen off
         * the bus is absent from it, and that absence is half the answer.
         */
        const { ports } = await listSerialPorts();
        const fault = describeSerialFault(path, error.message, ports);
        /*
         * A link whose port never opened is NOT running, and must not be
         * counted as one. Leaving this set is what put "1 running" beside
         * "1 failing" on the same screen, above a link that had never once
         * opened its port.
         */
        this.opened = false;
        this.setState('error', fault.fix ? `${fault.note} ${fault.fix}` : fault.note, fault.label);
        reopen(fault);
      });

      port.on('open', () => {
        this.opened = true;
        this.serialBackoffMs = LINK_RECONNECT_MS;
        this.setState('connected', `Open on ${described}`);
        try {
          this.getDb().prepare('UPDATE instrument_links SET last_connected_at = CURRENT_TIMESTAMP WHERE id = ?').run(this.id);
        } catch { /* not worth dropping a link over */ }

        /*
         * Only now is the link wired up.
         *
         * `attach` used to run whatever the open had done, so a port that
         * never opened was given framing, idle timers and a silence report,
         * and the register was told the analyser was connected. That is why a
         * link against a dead adapter reported itself connected for a moment
         * before failing, and why each retry left another set of handlers
         * behind on a port that was already gone.
         */
        this.attach(line as unknown as net.Socket, described);
        this.socket = line as unknown as net.Socket;
      });

      port.on('close', () => {
        this.socket = null;
        this.opened = false;
        if (this.stopping) return;
        this.setState('connecting', `The serial port closed; reopening every ${Math.round(LINK_RECONNECT_MS / 1000)}s`);
        reopen(null);
      });
    };

    void open();
  }

  /* ------------------------------------------------------- the LHIMS tap */
  /**
   * Follow the LHIMS client's own append log.
   *
   * This is how the analyser LHIMS owns reaches SECHLIMS without being
   * disturbed. The middleware, with WRITE_TO_FILE switched on, appends every
   * message it receives to LHIMSDataInput.txt before it does anything else with
   * it. We open that file read-only, remember where we got to, and read what
   * has been added — exactly what `tail -f` does.
   *
   * It cannot affect the transmission. No port is bound, no socket is opened,
   * nothing is intercepted, and the file is never written to or locked. If this
   * host is switched off for a week, the LHIMS client carries on and we simply
   * pick up from our offset when it comes back.
   *
   * Polling rather than fs.watch on purpose: the file usually lives on a
   * network share, and watch events over SMB are unreliable in exactly the way
   * that loses a result.
   */
  private startTap(): void {
    const given = this.row.tap_path?.trim();
    if (!given) {
      this.setState('error', 'No path set to the LHIMS client\'s log file.', 'No path set');
      this.opened = false;
      return;
    }

    // A folder is the answer most people give to "where is the client", so a
    // folder is resolved to the log inside it rather than followed as though a
    // directory had bytes to read. Following a folder is how a link reports
    // "following, from byte 0" for ever while nothing arrives.
    const target = resolveTapTarget(given);
    this.tapFile = target.file;
    if (!target.file) {
      this.setState('error', target.note, target.note);
      this.opened = false;
      return;
    }
    if (target.resolvedFromFolder) this.emit('info', target.note);

    // Where to begin. Stored per link so a restart resumes rather than
    // re-reading a year of history, and the first start begins at the end
    // because the point is to follow what happens from now on.
    const stored = Number(this.row.tap_offset ?? 0);
    try {
      const size = fs.existsSync(target.file) ? fs.statSync(target.file).size : 0;
      this.tapOffset = stored > 0 ? Math.min(stored, size) : (LHIMS_TAP_START_AT_END ? size : 0);
    } catch { this.tapOffset = 0; }

    const poll = () => {
      if (this.stopping) return;
      try { this.readTap(); }
      catch (error) { this.setState('error', `Reading ${this.tapFile}: ${(error as Error).message}`, (error as Error).message); }
    };
    this.tapTimer = setInterval(poll, LHIMS_TAP_POLL_MS);
    poll();
    this.setState('following',
      `Following ${target.file} from byte ${this.tapOffset}. Read-only — the LHIMS client's own transmission is untouched.`);
  }

  /**
   * Begin again from the start of the log.
   *
   * Following a file starts at its end, because the point is to follow what
   * happens from now on — but a laboratory that has just connected a link, or
   * has just had one fixed, quite reasonably wants what the client already
   * wrote. Nothing is duplicated by doing it: every transmission is fingerprinted
   * as it is recorded, so a message that has been read once is recognised and
   * skipped however many times the log is read again.
   */
  rewind(): { ok: boolean; read: number; note: string } {
    if (this.row.mode !== 'lhims_tap') {
      return { ok: false, read: 0, note: 'Only a link following a client\'s log can be read again from the beginning.' };
    }
    const target = resolveTapTarget(this.row.tap_path);
    if (!target.file) return { ok: false, read: 0, note: target.note };
    this.tapFile = target.file;
    this.tapOffset = 0;
    this.tapCarry = '';
    try { this.getDb().prepare('UPDATE instrument_links SET tap_offset = 0 WHERE id = ?').run(this.id); } catch { /* best effort */ }
    this.emit('info', `Reading ${target.file} again from the beginning. Anything already recorded is recognised and skipped.`);
    const before = this.ingested;
    // Everything from here is ground already covered, so a transmission that
    // matches one already stored is a re-read rather than a second delivery.
    this.rereading = true;
    try { this.readTap(); }
    catch (error) { return { ok: false, read: 0, note: (error as Error).message }; }
    finally { this.rereading = false; }
    const read = this.ingested - before;
    return { ok: true, read, note: read ? `${read} message(s) read from the log.` : 'Nothing in the log that had not already been recorded.' };
  }

  private readTap(): void {
    const file = this.tapFile;
    if (!file) return;
    if (!fs.existsSync(file)) {
      this.setState('error', `${file} is not there. Check WRITE_TO_FILE is set to Yes in the LHIMS client, and that the share is reachable.`);
      return;
    }
    const size = fs.statSync(file).size;

    // The client was reinstalled, or somebody emptied the log. Starting over is
    // right; carrying a stale offset would skip everything until it grew past it.
    if (size < this.tapOffset) {
      this.tapOffset = 0;
      this.tapCarry = '';
      this.setState('following', `${file} was truncated or replaced; following it again from the beginning.`);
    }
    if (size === this.tapOffset) return;

    /**
     * Catch up, rather than creep.
     *
     * One chunk per look is fine while a link is keeping pace and useless once
     * it is not. These logs run to hundreds of megabytes: a link that has been
     * off overnight, or has just been asked to read from the start, was reading
     * half a megabyte every three seconds — so a hundred megabytes behind meant
     * ten minutes before the bench saw anything, with the screen saying
     * "following" throughout. It now reads until it has caught up.
     *
     * Bounded, because a file something else is appending to as fast as this
     * reads it would otherwise never let go: at the cap it stops, having made
     * real progress, and the next look continues.
     */
    let readThisTime = 0;
    let found = 0;
    const handle = fs.openSync(file, 'r');
    try {
      while (this.tapOffset < size && readThisTime < LHIMS_TAP_MAX_CATCHUP_BYTES) {
        const want = Math.min(size - this.tapOffset, LINK_MAX_FRAME_BYTES);
        const buffer = Buffer.alloc(want);
        const read = fs.readSync(handle, buffer, 0, want, this.tapOffset);
        if (read <= 0) break;
        this.tapOffset += read;
        readThisTime += read;
        this.tapCarry += buffer.subarray(0, read).toString('latin1');

        // The client appends whole transmissions, each ending in its ASTM
        // terminator record — wrapped in the protocol's own framing, because
        // what the client writes down is what it received off the wire. The
        // splitter takes that framing off before looking for the terminator;
        // without that, every transmission reads as unfinished and is held back
        // for ever.
        const { complete, remainder } = splitTransmissions(this.tapCarry, this.row.protocol);
        if (remainder.length > LINK_MAX_FRAME_BYTES) {
          // Held text this large is not one transmission. Say so rather than
          // dropping it in silence, which is how this failed before.
          this.emit('warn', `Held ${remainder.length} bytes from the log without finding the end of a transmission. Starting again from here — check the link's protocol matches what the client writes.`);
          this.tapCarry = '';
        } else {
          this.tapCarry = remainder;
        }
        for (const text of complete) {
          if (text.trim()) this.ingest(text, 'lhims-client-log');
        }
        found += complete.length;
      }
    } finally {
      fs.closeSync(handle);
    }

    /**
     * Where to resume, which is NOT where reading stopped.
     *
     * Whatever is held in `tapCarry` was read but not yet understood — the
     * beginning of a transmission the client had not finished writing. It lives
     * in memory and nowhere else, so a bookmark pointing past it loses exactly
     * that transmission when the host restarts, and the bench never learns a
     * run went missing. The bookmark is therefore the start of the held text,
     * so a restart picks the half-written transmission up from its first byte.
     */
    const resumeAt = Math.max(0, this.tapOffset - this.tapCarry.length);
    if (readThisTime > 0) {
      try {
        this.getDb().prepare('UPDATE instrument_links SET tap_offset = ? WHERE id = ?').run(resumeAt, this.id);
      } catch { /* the offset is an optimisation, not the record */ }
    }
    if (found) {
      const behind = size - this.tapOffset;
      this.setState('following', `Following ${file}. ${found} message(s) read just now.`
        + (behind > 0 ? ` ${behind.toLocaleString()} byte(s) still to catch up on.` : ''));
    }
  }

  /* ------------------------------------------------------------ file drop */
  /**
   * A watched folder, swept as well as watched.
   *
   * The old arrangement only ever saw files CREATED while the watcher was
   * running. Everything already sitting in the folder when the link started was
   * invisible — permanently — and so was everything written while this host was
   * switched off. A laboratory that pointed a link at a folder holding a
   * fortnight of exports got nothing, with no error to explain it, which is the
   * worst way for a feature to fail.
   *
   * So the folder is swept on start, on a schedule, and whenever somebody asks;
   * the watcher stays because it makes an arriving file land in seconds rather
   * than at the next sweep. Both paths go through the same sweep, so a file
   * cannot be read twice by being both watched and swept.
   */
  private startWatcher(): void {
    const dir = this.row.watch_path?.trim();
    // Why it cannot be read matters more than that it cannot. A path typed off
    // the analyser's own screen is the usual answer, and it is the one answer
    // the old message ("does not exist") hid completely.
    const verdict = diagnoseWatchPath(dir);
    if (!verdict.ok) {
      this.setState('error', verdict.fix ? `${verdict.note} ${verdict.fix}` : verdict.note, verdict.note);
      return;
    }

    /*
     * Watching is an optimisation; sweeping is the feature.
     *
     * A folder on another computer is reached over SMB, and SMB cannot always
     * be watched — fs.watch throws or simply never fires, depending on the
     * server. The old order treated that as fatal: the throw skipped the sweep
     * entirely, so a link whose folder was perfectly readable reported an error
     * and read nothing, for the whole life of the link. The sweep runs first
     * now, and a folder that cannot be watched is polled rather than failed.
     */
    let watching = false;
    try {
      this.watcher = fs.watch(dir!, (_event, filename) => {
        if (!filename) return;
        // Give the analyser a moment to finish writing before reading it. The
        // sweep decides what is actually new, so a burst of events for one file
        // costs a directory listing rather than a duplicated result.
        setTimeout(() => { try { this.sweepFolder(); } catch { /* reported by the sweep */ } }, 750);
      });
      watching = true;
    } catch { /* polled instead, and said so below */ }

    // Polling is not the scheduled fetch: that is a setting somebody has to
    // have switched on, and a folder nobody can watch must not depend on it.
    if (!watching) {
      if (this.folderPollTimer) clearInterval(this.folderPollTimer);
      this.folderPollTimer = setInterval(() => {
        try { this.sweepFolder(); } catch { /* reported by the sweep */ }
      }, LINK_FOLDER_POLL_MS);
    }

    try {
      const found = this.sweepFolder();
      const how = watching ? '' : ` It cannot be watched for changes, so it is looked at every ${LINK_FOLDER_POLL_MS / 1000} seconds instead.`;
      this.setState('listening', (found.read
        ? `Watching ${dir}. ${found.read} file(s) read on starting.`
        : `Watching ${dir}. ${this.folderSays(found)}`) + how);
    } catch (error) {
      this.setState('error', (error as Error).message, (error as Error).message);
    }
  }

  /**
   * Does this file name look like something the analyser exports?
   *
   * The pattern is typed by whoever set the link up, and what they type is
   * "txt". Read as a glob that is a filename — it matches a file CALLED txt
   * and nothing else — so every export in the folder was silently passed over,
   * the link sat there saying it was listening, and no result ever arrived.
   * Nothing was broken and nothing was reported, which is the worst shape a
   * fault can take.
   *
   * So a bare extension is read as one: `txt`, `.txt` and `*.txt` all mean
   * "files ending .txt". Something with a dot in the middle of it — `out.txt`,
   * `Export*.TXT` — is a name or a glob and keeps its exact meaning, because a
   * person who typed a filename meant that file.
   */
  private matchesPattern(name: string): boolean {
    const pattern = this.row.file_pattern?.trim();
    // No pattern means every file. A folder an analyser writes into usually
    // holds nothing else, and refusing files because they were not named in
    // advance loses results for a configuration nobody knew they had to fill in.
    if (!pattern) return true;
    const parts = pattern.split(/[,;\s]+/).map(p => p.trim()).filter(Boolean);
    if (!parts.length) return true;
    return parts.some(part => {
      const glob = globFor(part);
      const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${escaped}$`, 'i').test(name);
    });
  }

  /**
   * Read whatever in the folder has not been read.
   *
   * The whole safety of this rests on `instrument_files`. A file is identified
   * by its name, its size and its own modification time, so looking again picks
   * up what was missed without ingesting yesterday's results a second time —
   * and a file genuinely replaced by a newer version of itself reads as new,
   * because it is. Re-reading a control run is not a harmless duplicate: it
   * puts a point on a Levey-Jennings chart that never happened.
   *
   * Returns what the sweep saw, so the screen can say why nothing was read
   * rather than only that nothing was.
   */
  private sweepFolder(): SweepResult {
    const none: SweepResult = { read: 0, files: 0, matched: 0, waiting: 0, already: 0 };
    const dir = this.row.watch_path?.trim();
    if (!dir || !fs.existsSync(dir)) return none;
    const db = this.getDb();

    let names: string[] = [];
    try { names = fs.readdirSync(dir); }
    catch (error) {
      this.setState('error', `Reading ${dir}: ${(error as Error).message}`, (error as Error).message);
      return none;
    }

    let read = 0, files = 0, matched = 0, waiting = 0, already = 0;
    for (const name of names.sort()) {
      let isFile = false;
      try { isFile = fs.statSync(path.join(dir, name)).isFile(); } catch { /* counted below */ }
      if (isFile) files++;
      if (!this.matchesPattern(name)) continue;
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
        if (!stat.isFile()) continue;
      } catch { continue; }
      matched++;

      // A file still being written to has its size change under us, and half a
      // transmission parses as a shorter one rather than as an error, so a file
      // has to be seen to have stopped changing before it is read.
      //
      // "Modified less than two seconds ago" was how that was judged, and it
      // does not survive the folder being on another computer: the modification
      // time comes from the ANALYSER's clock and the comparison from this
      // host's. A few minutes of drift either way and every file reads as
      // written in the future — age permanently negative, permanently "still
      // being written", permanently skipped. A folder of results, a running
      // link, no error, and nothing read.
      //
      // So a file is settled when WE have seen it twice, two seconds apart,
      // unchanged. Both halves of that come from this host's own clock, and the
      // analyser's can say what it likes.
      const age = Date.now() - stat.mtimeMs;
      if (age < 0 || age < 2_000) {
        const before = this.settling.get(name);
        if (before && before.size === stat.size && before.mtimeMs === stat.mtimeMs) {
          if (Date.now() - before.firstSeen < 2_000) { waiting++; continue; }
          // Settled: it has not changed in the two seconds we watched it.
        } else {
          this.settling.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, firstSeen: Date.now() });
          waiting++;
          continue;
        }
      }
      this.settling.delete(name);

      const modified = new Date(stat.mtimeMs).toISOString();
      try {
        const seen = db.prepare(`SELECT id FROM instrument_files
            WHERE link_id = ? AND file_name = ? AND file_size = ? AND modified_at = ?`)
          .get(this.id, name, stat.size, modified);
        if (seen) { already++; continue; }
      } catch { /* without the table, fall through and read it */ }

      let messages = 0;
      let outcome = 'read';
      let note: string | null = null;
      // A watched folder offers the same file again every time it is looked at,
      // so a transmission matching one already stored is a re-read.
      this.rereading = true;
      try {
        const text = decodeExport(fs.readFileSync(full));
        if (text.trim()) {
          // One file may hold several transmissions, exactly as the tap's log
          // does, so it is split the same way rather than parsed as one.
          // A file has ended: it will not grow, so an export whose last
          // transmission carries no terminator is a whole one, not half of one.
          const { complete } = splitTransmissions(text, this.row.protocol, { final: true });
          const chunks = complete.length ? complete : [text];
          for (const chunk of chunks) if (chunk.trim()) messages += this.ingest(chunk, `file:${name}`);
        } else {
          outcome = 'empty';
          note = 'The file held nothing.';
        }
      } catch (error) {
        outcome = 'error';
        note = (error as Error).message;
        this.setState('error', `Reading ${name}: ${note}`, note);
      } finally {
        this.rereading = false;
      }

      try {
        db.prepare(`INSERT OR IGNORE INTO instrument_files
            (link_id, file_name, file_size, modified_at, message_count, outcome, note)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(this.id, name, stat.size, modified, messages, outcome, note);
      } catch { /* the read happened; not recording it costs one re-read */ }

      if (outcome !== 'error') {
        read++;
        this.disposeOf(full, name);
      }
    }

    /*
     * Anything still settling has to be looked at again, and nothing else will
     * do it.
     *
     * A file is only read once we have seen it unchanged for two seconds. The
     * watcher gives us exactly one look, 750ms after the last write — by which
     * time the file is a second old, so it goes on the settling list and the
     * sweep ends. Writing has stopped, so no further event ever comes, and the
     * poll timer only runs for folders that could not be watched at all. The
     * result: on a folder that CAN be watched, a file dropped in was recorded
     * as pending and then never looked at again. The link said it was
     * listening, the folder held the results, and nothing arrived until
     * somebody pressed Look now — which is exactly what was reported from the
     * bench.
     *
     * So the sweep now schedules its own return visit whenever it left
     * something waiting.
     */
    if (waiting > 0) this.sweepAgainSoon();
    return { read, files, matched, waiting, already };
  }

  /**
   * Why nothing was read, in the one sentence the bench needs.
   *
   * "Nothing new in the folder" was all this ever said, and it is the same
   * sentence whether the folder is empty, whether the pattern excluded every
   * file in it, or whether everything there was read yesterday. Those need
   * three different things done about them, and the commonest by far is the
   * pattern — a folder full of exports, a link saying it is listening, and a
   * sentence that sends somebody to look at the analyser instead of at the one
   * field that is wrong.
   */
  private folderSays(swept: SweepResult): string {
    const pattern = this.row.file_pattern?.trim();
    if (!swept.files) {
      const twin = virtualStoreTwin(this.row.watch_path?.trim() ?? '');
      if (twin?.files) {
        return `The folder is empty, but Windows has been redirecting this program\u2019s writes: `
          + `${twin.files} file(s) are at ${twin.path}. Point this link there, or run the analyser `
          + `software as administrator so it writes where it is told.`;
      }
      return 'The folder is empty.';
    }
    if (!swept.matched) {
      return pattern
        ? `${swept.files} file(s) in the folder, none matching "${pattern}". `
          + `Write the pattern as an extension, for instance *.TXT, or clear the field to read every file.`
        : `${swept.files} file(s) in the folder, none of them readable.`;
    }
    if (swept.waiting && !swept.already) {
      return `${swept.waiting} file(s) still being written. They are read as soon as they stop changing.`;
    }
    if (swept.already) {
      return `Nothing new. ${swept.already} file(s) here were read before`
        + (swept.waiting ? `, and ${swept.waiting} are still being written.` : '.');
    }
    return 'Nothing new in the folder.';
  }

  /**
   * Look at the folder once more, shortly, because something was still being
   * written last time. One timer, however many files are waiting.
   */
  private sweepAgainSoon(): void {
    if (this.resweepTimer) return;
    this.resweepTimer = setTimeout(() => {
      this.resweepTimer = null;
      try { this.sweepFolder(); } catch { /* reported by the sweep */ }
    }, FOLDER_SETTLE_RECHECK_MS);
    if (typeof this.resweepTimer.unref === 'function') this.resweepTimer.unref();
  }

  /**
   * What becomes of a file once it has been read.
   *
   * Both options are off by default, and deliberately so: the analyser's export
   * is the laboratory's own record of what it sent, and a bridge that deletes
   * it by default destroys the only copy the first time it misreads something.
   * A folder that is never cleared is a housekeeping problem; a folder that
   * clears itself is a lost result.
   */
  private disposeOf(full: string, name: string): void {
    const archive = this.row.archive_path?.trim();
    try {
      if (archive) {
        fs.mkdirSync(archive, { recursive: true });
        // Stamped, because analysers reuse file names and an archive that
        // overwrites yesterday's export is not an archive.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.renameSync(full, path.join(archive, `${stamp}_${name}`));
      } else if (this.row.delete_after_read) {
        fs.unlinkSync(full);
      }
    } catch (error) {
      this.setState('error', `Could not move ${name} aside: ${(error as Error).message}`);
    }
  }

  /**
   * Look now, rather than waiting to be spoken to.
   *
   * Everything about this bridge was built around being pushed to, which is how
   * transmission normally works and leaves two things impossible: proving a new
   * link works without waiting for the analyser to decide to send something,
   * and catching up after the host has been off for an afternoon.
   *
   * Only the modes that can be asked answer it. A listening socket has nothing
   * to fetch — the analyser holds that — and saying so plainly is better than a
   * button that appears to do something and does not.
   */
  fetchNow(): { ok: boolean; read: number; note: string } {
    if (!linkIsOurs(this.row.role, this.row.mode)) {
      return { ok: false, read: 0, note: 'LHIMS owns this link. SECHLIMS does not open it, and fetching would mean opening it.' };
    }
    const stamp = (note: string, read: number) => {
      try {
        this.getDb().prepare(`UPDATE instrument_links SET last_fetch_at = CURRENT_TIMESTAMP,
            last_fetch_note = ? WHERE id = ?`).run(note, this.id);
      } catch { /* the note is for the screen, not the record */ }
      return { ok: true, read, note };
    };

    if (this.row.mode === 'file_drop') {
      const swept = this.sweepFolder();
      return stamp(swept.read
        ? `${swept.read} new file(s) read from the folder.`
        : this.folderSays(swept), swept.read);
    }
    if (this.row.mode === 'lhims_tap') {
      if (!this.tapFile) {
        const target = resolveTapTarget(this.row.tap_path);
        if (!target.file) return { ok: false, read: 0, note: target.note };
        this.tapFile = target.file;
      }
      const before = this.tapOffset;
      const read = this.ingested;
      try { this.readTap(); }
      catch (error) { return { ok: false, read: 0, note: (error as Error).message }; }
      const gained = this.tapOffset - before;
      const messages = this.ingested - read;
      return stamp(
        messages > 0 ? `${messages} message(s) read from the client's log.`
          : gained > 0 ? `Read ${gained} new byte(s) from the client's log; no complete transmission in them yet.`
          : 'Nothing new in the log.',
        messages);
    }
    /*
     * A polled analyser is the one case where "fetch now" does something real
     * over a socket: the BT1500 is holding its reports until it is asked, so
     * asking is exactly what this button is for.
     */
    if (this.row.protocol === 'bt1500') {
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        return { ok: false, read: 0, note: 'Not connected to the analyser at the moment, so it cannot be asked. The link keeps retrying.' };
      }
      socket.write(Buffer.from([STX]));
      /*
       * Asking once, even on a link that is set to wait. That is the point of
       * the button here: it is how a laboratory finds out which kind of
       * installation it has without changing a setting and waiting to see.
       */
      return stamp(
        String(this.row.poll_mode ?? 'listen') === 'ask'
          ? 'Asked the analyser for its next report. Anything it is holding will arrive in a moment.'
          : 'Asked the analyser once. This link is set to wait to be sent results, so if a report comes back now, '
            + 'the analyser\'s software answers requests and the link can be switched to asking for them.',
        0);
    }
    if (this.row.mode === 'client') {
      // Dialling out IS the fetch, so the honest answer is whether the
      // connection is up — not a pretence that a message was pulled.
      const live = Boolean(this.socket && !this.socket.destroyed);
      return { ok: live, read: 0, note: live
        ? 'Connected to the analyser and listening for what it sends. This link pulls nothing on demand; the analyser decides when to transmit.'
        : 'Not connected to the analyser at the moment. It will keep retrying.' };
    }
    return { ok: false, read: 0, note: 'This link waits for the analyser to connect to it, so there is nothing to fetch. The analyser decides when to transmit.' };
  }

  /* -------------------------------------------------------------- the wire */
  private attach(socket: net.Socket, label: string): void {
    const peer = socket.remoteAddress ? `${socket.remoteAddress}:${socket.remotePort}` : label;
    const framer: Framer = framerFor(this.row.protocol, LINK_MAX_FRAME_BYTES);
    socket.setKeepAlive(true, 30_000);

    /*
     * What this connection actually did, so that a silent one can be told from
     * a misunderstood one.
     *
     * "It connected and nothing happened" was the whole of what the log could
     * say, and it covers two completely different faults: an analyser that
     * sent nothing, and an analyser that sent something this end could not
     * make a message out of. They need opposite actions from the laboratory,
     * so they are now different lines.
     */
    const openedAt = Date.now();
    let bytes = 0;
    let taken = 0;
    let firstBytes: Buffer | null = null;

    // In server mode the connection exists by the time this runs. A dialled
    // one does not: its own connect handler says so, and saying it here as
    // well announced a connection to an analyser that then refused it.
    if (this.row.mode === 'server') {
      this.emit('info', `${peer} connected`);
      this.setState('connected', `${this.row.name} connected from ${peer}`);
      try {
        this.getDb().prepare('UPDATE instrument_links SET last_connected_at = CURRENT_TIMESTAMP WHERE id = ?').run(this.id);
      } catch { /* not worth dropping a connection over */ }
      // After the handshake, so the host's neighbour table has an entry.
      setTimeout(() => { void this.noteHardware(socket.remoteAddress ?? ''); }, 600);
    }

    /** Send what the framer wants sent, and write down exactly what that was. */
    const answer = (replies: Buffer[]) => {
      if (!replies.length) return;
      for (const reply of replies) { if (!socket.destroyed) socket.write(reply); }
      // The reply itself, in the log. An analyser that rejects an
      // acknowledgement leaves no trace anywhere else, and a laboratory cannot
      // be asked to take on faith what was sent back to its machine.
      this.emit('out', `${replies.length} acknowledgement(s) sent back to ${peer}`,
        replies.map(reply => printableBytes(reply)).join('\n'));
    };

    /*
      * Hanging up, for the analyser that is waiting to be hung up on.
      *
      * Armed only after something has actually been received, and pushed back
      * by anything that arrives afterwards, so a machine that sends three
      * messages in a row finishes all three before the connection goes.
      */
    let hangUp: NodeJS.Timeout | null = null;
    const closeWhenQuiet = () => {
      if (!this.row.close_after_message || this.row.mode !== 'server') return;
      if (hangUp) clearTimeout(hangUp);
      hangUp = setTimeout(() => {
        hangUp = null;
        if (socket.destroyed) return;
        this.emit('info',
          `Closed the connection to ${peer} now the transmission is acknowledged, as this link is set to. `
          + 'The analyser dials again by itself for the next sample.');
        // end(), not destroy(): the acknowledgement still in the write queue
        // goes out first, and the analyser sees an orderly close rather than a
        // connection that simply vanished.
        socket.end();
      }, LINK_CLOSE_AFTER_MS);
    };

    /*
     * Asking the BT1500 for what it is holding.
     *
     * One exchange collects at most one report, so after a report arrives the
     * next request goes out straight away and the queue drains at the speed of
     * the wire rather than of the timer. When the analyser answers that it has
     * nothing, the timer takes over again.
     */
    /*
     * Only ask if this link is set to ask.
     *
     * The BT1500 has no interface of its own: Biotecnica's software on the
     * attached PC is what speaks to a LIS, and in most laboratories somebody
     * presses "send to RS232" there and the results are pushed across. Sending
     * STX at such an installation every fifteen seconds puts bytes into its
     * receiver that it never asked for and cannot use. So a link waits unless
     * it has been told to ask, and the framer still answers a handshake the
     * analyser's software opens — which is how a pushed result arrives.
     */
    const asks = String(this.row.poll_mode ?? 'listen') === 'ask';
    const polled = (framer instanceof Bt1500Framer && asks) ? framer : null;
    const askAgain = (why: string) => {
      if (!polled || socket.destroyed || this.stopping) return;
      const opening = polled.poll();
      socket.write(opening);
      this.emit('out', `Asked ${peer} for the next report (${why})`, printableBytes(opening));
    };
    if (polled) {
      askAgain('the connection opened');
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = setInterval(() => {
        if (socket.destroyed) return;
        // Never interrupt an exchange already in flight.
        if (!polled.busy) askAgain('routine poll');
      }, BT1500_POLL_MS);
    }

    socket.on('data', chunk => {
      bytes += chunk.length;
      if (!firstBytes) firstBytes = Buffer.from(chunk.subarray(0, 400));
      if (hangUp) { clearTimeout(hangUp); hangUp = null; }
      try {
        const { replies, messages } = framer.push(chunk);
        // Answer first. An analyser that does not get its ACK stops sending,
        // and every millisecond spent parsing before replying is a millisecond
        // it spends waiting.
        answer(replies);
        for (const message of messages) { taken++; this.ingest(message, peer); }
        if (messages.length) { closeWhenQuiet(); askAgain('a report was collected'); }
      } catch (error) {
        this.setState('error', `Reading from ${peer}: ${(error as Error).message}`, (error as Error).message);
      }
      this.resetIdle(socket, framer, peer, () => { taken++; closeWhenQuiet(); });
    });

    socket.on('close', () => {
      if (hangUp) { clearTimeout(hangUp); hangUp = null; }
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
      this.clearIdle(socket);
      // Whatever arrived but was never terminated is still a record. A link
      // that drops mid-transmission should not silently lose the sample.
      try {
        const left = drainFramer(framer);
        answer(left.replies);
        for (const message of left.messages) { taken++; this.ingest(message, peer); }
      } catch { /* nothing more can be done for it */ }
      this.emit('info', `${peer} disconnected`);
      if (!taken) this.reportSilence(peer, Date.now() - openedAt, bytes, firstBytes);
      if (this.row.mode === 'server' && !this.stopping) {
        this.setState('listening', `${peer} disconnected; still listening`);
      }
    });

    socket.on('error', error => {
      const { text, hint } = this.explainDrop(error as NodeJS.ErrnoException, peer, taken);
      this.setState('error', text, (error as Error).message);
      if (hint) this.emit('warn', hint);
      socket.destroy();
    });
  }

  /**
   * Some analysers have no end-of-transmission marker, so a pause in the
   * stream is what says "that was the whole thing".
   *
   * Which analysers those are is the framer's business, not the link's. Asking
   * the configured protocol instead meant a link set to "work it out" never
   * armed this at all: it would decide the message was plain text, hold every
   * byte until the socket closed, and answer the analyser with nothing in the
   * meantime — which is exactly how a machine concludes its result was lost.
   */
  private resetIdle(socket: net.Socket, framer: Framer, peer: string, counted?: () => void): void {
    this.clearIdle(socket);
    const waiting = typeof framer.needsIdleFlush === 'function'
      ? framer.needsIdleFlush()
      : this.row.protocol === 'delimited';
    if (!waiting) return;
    this.idleTimers.set(socket, setTimeout(() => {
      try {
        const left = drainFramer(framer);
        for (const reply of left.replies) { if (!socket.destroyed) socket.write(reply); }
        if (left.replies.length) {
          this.emit('out', `${left.replies.length} acknowledgement(s) sent back to ${peer}`,
            left.replies.map(reply => printableBytes(reply)).join('\n'));
        }
        for (const message of left.messages) { counted?.(); this.ingest(message, peer); }
      } catch (error) {
        this.emit('warn', `Could not read what ${peer} left behind: ${(error as Error).message}`);
      }
    }, LINK_IDLE_FLUSH_MS));
  }

  /**
   * Record which device answered for the analyser's address, and say so loudly
   * when the answer changes.
   *
   * One address answered by two different machines explains, on its own, every
   * symptom of this fault: a connection that works, then is reset by a machine
   * that never opened it, then works again the moment somebody makes the
   * analyser announce itself afresh. Nothing inside SECHLIMS can repair it —
   * but the laboratory can, in a minute, once somebody says what it is.
   */
  private async noteHardware(remote: string): Promise<void> {
    const address = String(remote ?? '').replace(/^::ffff:/i, '');
    if (!address || address === '127.0.0.1') return;
    let mac: string | null = null;
    try { mac = await hardwareAddressOf(address); } catch { mac = null; }
    if (!mac) return;

    const known = this.peerHardware.get(address);
    this.peerHardware.set(address, mac);
    try {
      this.getDb().prepare('UPDATE instrument_links SET last_peer_mac = ? WHERE id = ?').run(mac, this.id);
    } catch { /* a note, not the transmission */ }
    if (!known || known === mac) return;

    const note = `${address} answered from ${known} before and from ${mac} now`;
    try {
      this.getDb().prepare('UPDATE instrument_links SET peer_conflict = ? WHERE id = ?').run(note, this.id);
    } catch { /* as above */ }
    this.emit('error',
      `Two different devices are answering for ${address}. It was ${known}, and it is now ${mac}. `
      + 'Two machines sharing one address is what makes a connection work, stop for no reason, and come back '
      + 'when the analyser is reconnected by hand. Give the analyser an address nothing else on the network '
      + 'uses, and the transmissions will stay up.', note);
  }

  /** Which hardware address each peer has been seen at, to notice a clash. */
  private peerHardware = new Map<string, string>();

  /**
   * What a dropped connection means, in words, and what to do about it.
   *
   * "read ECONNRESET" is the operating system's way of saying the other end
   * went away without closing, and on a laboratory bench it has one overwhelmingly
   * common cause: an analyser that has transmitted, been acknowledged, and is
   * waiting for the computer to hang up. It waits, gives up, abandons the link —
   * and then will not transmit again until somebody walks to the machine and
   * presses reconnect. There is a setting for exactly that, and the moment the
   * symptom appears is the moment to name it.
   */
  private explainDrop(error: NodeJS.ErrnoException, peer: string, delivered: number): { text: string; hint: string | null } {
    if (error.code === 'ECONNRESET') {
      const waiting = this.row.mode === 'server' && delivered > 0 && !this.row.close_after_message;
      return {
        text: `${peer} dropped the connection without closing it. SECHLIMS is still listening.`,
        /*
         * Two causes, in the order they actually occur. A connection reset by
         * something that is not the analyser is overwhelmingly a network fault,
         * and the commonest of those by far is two machines sharing one
         * address — which SECHLIMS now watches for by itself. Only after that
         * is it worth asking whether this analyser is the kind that expects to
         * be hung up on, because most are not: an analyser whose manual says it
         * holds a persistent connection should simply be left alone.
         */
        hint: waiting
          ? 'A connection reset after a result has gone through is usually the network rather than the analyser. '
            + 'Check first that no other machine is using the analyser\u2019s address: on this computer run '
            + '"arp -a" and compare the hardware address against the analyser\u2019s own Details screen. '
            + 'If the address is the analyser\u2019s alone and it still has to be reconnected by hand before each '
            + 'result, this is one of the analysers that waits to be hung up on \u2014 set "After each transmission" '
            + 'on this link to close the connection. Leave it on hold for an analyser whose manual says it keeps a '
            + 'persistent connection, as the HumaCount 5D does.'
          : null,
      };
    }
    if (error.code === 'ETIMEDOUT') {
      return { text: `${peer} stopped answering, so the connection was given up.`, hint: null };
    }
    if (error.code === 'EPIPE') {
      return { text: `${peer} closed the connection while SECHLIMS was still writing to it.`, hint: null };
    }
    return { text: `${peer}: ${error.message}`, hint: null };
  }

  /**
   * A connection that produced no message, accounted for.
   *
   * Two different faults wear the same face in a log, and the laboratory has
   * to tell them apart before it can do anything: an analyser that opened a
   * connection and sent nothing is an analyser nobody has told to transmit,
   * while one that sent bytes this end made nothing of is a protocol or a
   * framing the link has wrong. The first needs the machine's own send button;
   * the second needs the bytes, which are printed here.
   */
  private reportSilence(peer: string, heldMs: number, bytes: number, sample: Buffer | null): void {
    const held = heldMs >= 1_000 ? `${Math.round(heldMs / 1000)}s` : `${heldMs}ms`;
    if (!bytes) {
      this.emit('warn',
        `${peer} was connected for ${held} and sent nothing. The connection is working; the analyser has not been `
        + 'asked to transmit, or has nothing waiting to send.');
      return;
    }
    this.emit('warn',
      `${peer} sent ${bytes} byte(s) in ${held} but nothing that forms a complete message. `
      + `This link is set to ${String(this.row.protocol ?? 'auto').toUpperCase()}; what arrived is shown here.`,
      sample ? printableBytes(sample) : null);
  }

  private clearIdle(socket: net.Socket): void {
    const timer = this.idleTimers.get(socket);
    if (timer) { clearTimeout(timer); this.idleTimers.delete(socket); }
  }

  /* -------------------------------------------------------------- ingest */
  /**
   * One complete transmission, recorded and routed.
   *
   * Everything is written down verbatim first, before any attempt to
   * understand it. A message nobody could map is exactly what is needed in
   * order to map it, and an analyser that says something unexpected overnight
   * should leave evidence rather than a gap.
   */
  private ingest(text: string, peer: string): number {
    const db = this.getDb();
    this.emit('in', `New message received from ${peer}`, text.slice(0, 2_000));

    // What the message actually is, rather than what the link was told it
    // would be. A configured protocol is honoured; it is only when it yields
    // nothing that the message is re-read as the shape it really has — which
    // is the difference between an analyser nobody has set up correctly
    // transmitting anyway, and a link that receives messages and understands
    // none of them.
    let protocol = effectiveProtocol(this.row.protocol, text);
    let parsed: AnalyserMessage[] = [];
    try { parsed = parseFor(protocol, text); }
    catch (error) { this.setState('error', `Could not read a message from ${peer}: ${(error as Error).message}`); }

    if (!parsed.some(m => m.results.length)) {
      const detected = detectProtocol(text);
      if (detected && detected !== protocol) {
        try {
          const retry = parseFor(detected, text);
          if (retry.some(m => m.results.length)) {
            this.emit('warn', `This link is set to ${protocol.toUpperCase()}, but the message is ${detected.toUpperCase()}. It has been read as ${detected.toUpperCase()}; set the link's protocol to match, or to "work it out".`);
            parsed = retry;
            protocol = detected;
          }
        } catch { /* the first reading stands */ }
      }
    }

    const linkMap = json<Record<string, string>>(this.row.analyte_map, {});
    const unitMap = json<Record<string, string>>(this.row.unit_map, {});
    const patterns = json<string[]>(this.row.control_patterns, []);
    // Every control material this laboratory has registered, so a run named
    // only by its own lot is recognised without anybody configuring a pattern.
    const known = this.knownControlIds(db);

    // A transmission with nothing parseable in it is still recorded, so the
    // bench can look at what actually arrived.
    let recorded = 0;
    const toStore = parsed.length ? parsed : [{
      sampleId: null, lotNumber: null, instrument: null, runAt: null, results: [], controlHint: null, raw: text,
    } as AnalyserMessage];

    for (const message of toStore) {
      const values = message.results.map(result => {
        const analyte = mapAnalyte(result.code, linkMap, this.row.profile_key);
        /*
         * The scale this laboratory keeps this parameter in.
         *
         * An analyser's transmitted unit need not be its displayed one, and a
         * Sysmex proves it: RET# on the screen is 267.3 x10^9/L and on the
         * wire is 0.2673 x10^6/uL. Recorded as it arrived, the bench reads a
         * number that contradicts the analyser in front of them and quality
         * control charts it against a target a thousandfold away.
         *
         * Where the laboratory has said which unit it keeps, and the arithmetic
         * is certain, the reading is rescaled and both the original and the
         * factor are kept beside it — a conversion nobody can audit is not
         * better than no conversion. Where the arithmetic is NOT certain, the
         * reading is left exactly as it came and carries the reason, because a
         * plausible wrong number is the one outcome worth avoiding entirely.
         */
        const want = unitWanted(unitMap, analyte, result.code);
        const outcome = want ? convertValue(result.value, result.unit, want) : null;
        if (outcome?.ok && outcome.changed) {
          return {
            analyte, code: result.code,
            value: String(outcome.value), unit: want, flag: result.flag,
            originalValue: result.value, originalUnit: result.unit, unitFactor: outcome.factor,
            /*
             * The range the analyser sent with the reading, where it sent one.
             *
             * It is kept verbatim and NOT rescaled with the reading. A range in
             * the transmitted unit beside a value in another unit would read as
             * normal when it is not, so a converted reading surrenders its
             * transmitted range and falls back to this laboratory's own.
             */
            ...(result.referenceRange ? { referenceRangeOriginal: result.referenceRange } : {}),
          };
        }
        return {
          analyte, code: result.code,
          value: result.value, unit: result.unit, flag: result.flag,
          // Unconverted, so the analyser's own range still describes this
          // reading and the report may print it where the laboratory has none
          // that fits the patient.
          ...(result.referenceRange ? { referenceRange: result.referenceRange } : {}),
          // The analyser's own second unit and factor, where it published them.
          // This is what lets a reading in mg/dL be filled into a form asking
          // for umol/L without anybody guessing at a molar mass.
          ...(result.altUnit && result.altFactor
            ? { altUnit: result.altUnit, altFactor: result.altFactor }
            : {}),
          ...(outcome && !outcome.ok && result.unit
            ? { unitNote: `Kept in ${result.unit}: ${outcome.note}` }
            : {}),
        };
      });

      const verdict = classifyMessage({
        sampleId: message.sampleId,
        lotNumber: message.lotNumber,
        controlHint: message.controlHint,
        knownControlIds: known,
      }, patterns);
      const kind = message.results.length === 0 ? 'unknown' : verdict.control ? 'control' : 'patient';

      /**
       * The same transmission READ twice is not two runs. A transmission SENT
       * twice is.
       *
       * That distinction was missing, and it cost the bench its control runs.
       * An X-bar M file holds the analyser's stored moving averages with a
       * stored timestamp, so transmitting it twice in a row — which is exactly
       * what somebody does when the first attempt appears not to have worked —
       * sends byte-for-byte the same thing. It was recognised as a duplicate
       * and dropped, the waiting screen was watching for a row above the mark
       * it took when it armed, no row appeared, and the bench watched a
       * countdown run out while the analyser insisted it had sent the results.
       *
       * Following a log forward cannot re-read anything: the offset only ever
       * moves on, so every byte reaching here has never been seen before and
       * what it carries is a genuine delivery. Re-reading is a different act
       * and is still guarded — reading a log again from the start, or sweeping
       * a folder whose files are still sitting in it.
       *
       * The asymmetry is deliberate. Nothing here accepts a run; a duplicate
       * waits on the IQC board where a person can reject it in one click. A
       * run that never arrives is invisible, and the laboratory concludes
       * transmission is broken.
       */
      const fingerprint = this.fingerprint(message, text);
      if (this.rereading && fingerprint && alreadyRecorded(db, this.id, fingerprint, peer)) {
        this.emit('info', `Already recorded — ${message.sampleId ?? 'this transmission'} was read before, so it has not been stored again.`);
        continue;
      }

      let messageId = 0;
      try {
        // Recorded through the one intake every road in uses, so a transmission
        // read off a socket and one posted to a feed are the same record.
        messageId = recordTransmission(db, {
          /*
           * The message's OWN text, not the whole transmission it arrived in.
           *
           * One socket message is one patient, so for every protocol that
           * streams these were the same thing and `text` was harmless. A file
           * is not: one export holds a whole morning, the parser returns a
           * message per sample, and recording the file against each of them
           * put eleven patients into eleven records that each claimed all
           * eleven. Nothing read that until the patient's name was read back
           * out of it — and then every report from the file was headed with
           * the first patient in it, beside another patient's sample number
           * and another patient's results.
           */
          linkId: this.id, peer, raw: message.raw || text,
          sampleId: message.sampleId, lotNumber: message.lotNumber,
          instrument: message.instrument, runAt: message.runAt,
          values, kind, fingerprint,
          forwardStatus: linkForwards(this.row.role, this.row.forward_enabled) ? 'pending' : 'not_required',
        });
        /*
         * A child sends a copy to the mother. Marked here rather than sent
         * here: the transmission is safely stored first, and the forwarder
         * carries it when it can, so a mother who is switched off delays
         * results rather than losing them.
         */
        queueForMother(this.getDb, messageId);
        /*
         * The graphs the analyser named, read from the transmission as it
         * arrived: the stored copy is cut short, and a picture sent inside the
         * message is often longer than the cut on its own. Nothing is kept for
         * a link whose graphs are switched off.
         */
        noteGraphs(this.getDb, messageId, this.id, message.raw || text);
      } catch (error) {
        // Losing the database is not a reason to drop the connection; the next
        // message may well land.
        this.setState('error', `Could not record a message: ${(error as Error).message}`);
        this.emit('error', `Could not record the message: ${(error as Error).message}`);
        continue;
      }

      if (kind === 'unknown') {
        this.emit('warn', `Nothing readable in this message — it was read as ${protocol.toUpperCase()} and no result came out of it. It is kept in full under Messages.`);
      } else {
        this.emit('ok',
          `${kind === 'control' ? 'Control run' : 'Patient result'} ${message.sampleId ?? '(no sample id)'} — `
          + `${values.length} parameter${values.length === 1 ? '' : 's'} read (${verdict.because})`);
      }

      if (kind === 'control') this.routeControl(db, messageId, message, values);

      // Recorded, so the middleware may have it. Nothing below this line can
      // affect the transmission: the message is already in the database, and an
      // observer that fails is an observer's problem.
      if (messageObserver) {
        try {
          messageObserver({
            linkId: this.id,
            instrumentMessageId: messageId,
            protocol,
            kind,
            sampleId: message.sampleId ?? null,
            lotNumber: message.lotNumber ?? null,
            instrument: message.instrument ?? null,
            runAt: message.runAt ?? null,
            results: values,
            // This message's own text, for the same reason as above.
            raw: message.raw || text,
          });
        } catch (error) {
          this.emit('warn', `The middleware could not take this message on: ${(error as Error).message}. It is recorded here in full.`);
        }
      }

      recorded++;
      // Counted here rather than on arrival, so "3 message(s) read" means three
      // runs are on the bench — not three transmissions seen and two of them
      // recognised as ground already covered.
      this.ingested++;
    }
    return recorded;
  }

  /**
   * Is this read going back over ground already covered?
   *
   * True while a log is being read again from its beginning, and while a folder
   * is swept — a file still sitting in a watched folder is offered again every
   * time the folder is looked at. False while a log is followed forward, where
   * the offset guarantees every byte is new.
   */
  private rereading = false;

  /** Is this link reading something somebody else wrote down, rather than a socket? */
  private fromAFile(): boolean {
    return this.row.mode === 'lhims_tap' || this.row.mode === 'file_drop';
  }

  /**
   * What makes this transmission itself.
   *
   * The analyser's own words for the run — which sample, from which machine, at
   * which moment, with which values — rather than the raw bytes, so a client
   * that re-wrote its log with the framing changed is still recognised as having
   * said the same thing twice.
   */
  private fingerprint(message: AnalyserMessage, text: string): string {
    const parts = message.results.length
      ? [message.sampleId ?? '', message.lotNumber ?? '', message.instrument ?? '', message.runAt ?? '',
         message.results.map(r => `${r.code}=${r.value}@${r.completedAt ?? ''}`).join(';')]
      : [text.trim()];
    return crypto.createHash('sha1').update(parts.join('|'), 'utf8').digest('hex');
  }

  /**
   * The identifiers of every control material this laboratory has registered.
   *
   * Read fresh rather than cached: a lot added this morning should be
   * recognised this morning, and the query is a handful of rows.
   */
  private knownControlIds(db: DB): string[] {
    try {
      const rows = db.prepare(`SELECT lot_number, material_code FROM iqc_materials WHERE is_active = 1`).all() as any[];
      return rows.flatMap(r => [r.lot_number, r.material_code]).filter(Boolean).map(String);
    } catch { return []; }
  }

  /**
   * A control run reaching the bench.
   *
   * It is parked, never accepted. An analyser message is evidence that a
   * control was run — not a decision that it passed, and not permission to
   * release patient results. That decision belongs to a person, and the IQC
   * board is where they make it.
   */
  private routeControl(db: DB, messageId: number, message: AnalyserMessage, values: any[]): void {
    try {
      // Which control it is, and the parking of it, are the same for every road
      // in — see `intake.ts`.
      const { material } = parkControlRun(db, {
        instrumentMessageId: messageId, linkId: this.id,
        raw: message.raw, sampleId: message.sampleId, lotNumber: message.lotNumber,
        runAt: message.runAt, values, equipmentId: this.row.equipment_id ?? null,
      });
      this.emit(material ? 'ok' : 'warn', material
        ? `Waiting on the IQC bench as ${material.material_name ?? material.material_code ?? 'a registered control'} — nothing is accepted until somebody accepts it.`
        : `No registered control material matched "${message.sampleId ?? message.lotNumber ?? 'this run'}". It is waiting on the IQC bench to be matched by hand.`);
    } catch (error) {
      this.setState('error', `Could not park a control run: ${(error as Error).message}`);
      this.emit('error', `Could not park the control run: ${(error as Error).message}`);
    }
  }

  /** Did this link actually open a socket, a listener or a watcher? */
  isOpen(): boolean { return this.opened; }

  stop(): void {
    this.stopping = true;
    this.opened = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.tapTimer) { clearInterval(this.tapTimer); this.tapTimer = null; }
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    if (this.socket) { this.socket.destroy(); this.socket = null; }
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
    if (this.folderPollTimer) { clearInterval(this.folderPollTimer); this.folderPollTimer = null; }
    this.settling.clear();
    if (this.resweepTimer) { clearTimeout(this.resweepTimer); this.resweepTimer = null; }
    if (this.server) { this.server.close(); this.server = null; }
    this.setState('stopped', 'Stopped');
  }
}

/* ============================================================================
   The bridge
   ========================================================================= */
export class InstrumentBridge {
  private getDb: DbGetter;
  private links = new Map<number, Link>();
  private forwardTimer: NodeJS.Timeout | null = null;
  private fetchTimer: NodeJS.Timeout | null = null;
  private started = false;
  /** The last few hundred things that happened, for the screen watching them. */
  private ring: BridgeEvent[] = [];
  private nextEventId = 1;

  constructor(getDb: DbGetter) { this.getDb = getDb; }

  /** Write one line into the live log. Never throws; it is a window, not a record. */
  private record(linkId: number, level: BridgeEventLevel, text: string, detail?: string | null): void {
    this.ring.push({
      id: this.nextEventId++,
      at: new Date().toISOString(),
      linkId, level, text,
      detail: detail ? String(detail).slice(0, 4_000) : null,
    });
    if (this.ring.length > EVENT_RING) this.ring.splice(0, this.ring.length - EVENT_RING);
  }

  /**
   * What has happened since the screen last looked.
   *
   * A cursor rather than a window of time, so a browser that was asleep for a
   * minute catches up rather than missing the transmission it was waiting for.
   */
  events(linkId: number | null, after = 0): { events: BridgeEvent[]; cursor: number; configuration: Record<string, unknown> | null } {
    const since = Number.isFinite(after) ? Number(after) : 0;
    const events = this.ring.filter(e => e.id > since && (linkId == null || e.linkId === linkId));
    const link = linkId == null ? null : this.links.get(linkId);
    return {
      events,
      cursor: this.ring.length ? this.ring[this.ring.length - 1].id : since,
      configuration: link ? link.snapshot() : null,
    };
  }

  /** Read a followed log again from its beginning. */
  rewind(linkId: number): { ok: boolean; read: number; note: string } {
    const link = this.links.get(linkId);
    if (!link) return { ok: false, read: 0, note: 'That link is not running. Start it first.' };
    return link.rewind();
  }

  /** Start every active link the laboratory has asked to run on its own. */
  start(): void {
    if (this.started) return;
    this.started = true;

    let rows: LinkRow[] = [];
    try {
      rows = this.getDb().prepare('SELECT * FROM instrument_links WHERE is_active = 1 AND auto_start = 1').all() as LinkRow[];
    } catch { return; }

    // Mark everything stopped first, so a state left over from a host that was
    // switched off mid-transmission does not read as live.
    try { this.getDb().prepare("UPDATE instrument_links SET state = 'stopped' WHERE state != 'blocked'").run(); }
    catch { /* the links below set their own state anyway */ }

    for (const row of rows) this.startLink(row);
    if (rows.length) console.log(`[bridge] ${rows.length} analyser link(s) started`);

    // Onward forwarding to LHIMS, for links that have been told to. Idle when
    // none has, which is the default.
    this.forwardTimer = setInterval(() => { void this.drainForwardQueue(); }, 20_000);

    // Looking, for the links that have been told to look. One timer that wakes
    // every thirty seconds and decides which links are due, rather than a timer
    // per link: a laboratory with a dozen folders should not be running a dozen
    // clocks, and one sweep that throws must not stop the others.
    this.fetchTimer = setInterval(() => { this.runDueFetches(); }, 30_000);
  }

  /**
   * Sweep the links whose interval has elapsed.
   *
   * The interval is kept on the link rather than shared, because a folder an
   * analyser writes to every few minutes and a log that is appended to all day
   * do not want the same cadence, and polling a network share harder than it
   * needs is how a share starts refusing connections.
   */
  private runDueFetches(): void {
    let rows: Array<{ id: number; fetch_interval_seconds: number | null; last_fetch_at: string | null }> = [];
    try {
      // Following a client's log is allowed on an LHIMS-owned analyser — it is
      // the one arrangement that touches nothing — so it must be allowed to be
      // looked at too. Excluding it by role alone left the one link that most
      // needs catching up as the only one that never was.
      rows = this.getDb().prepare(`SELECT id, fetch_interval_seconds, last_fetch_at FROM instrument_links
          WHERE is_active = 1 AND fetch_enabled = 1 AND mode IN ('file_drop', 'lhims_tap')
            AND (role != 'lhims_owned' OR mode = 'lhims_tap')`).all() as any[];
    } catch { return; }

    const now = Date.now();
    for (const row of rows) {
      const link = this.links.get(row.id);
      if (!link) continue;
      const every = Math.max(30, Number(row.fetch_interval_seconds ?? 300)) * 1000;
      const last = row.last_fetch_at ? Date.parse(String(row.last_fetch_at).replace(' ', 'T') + 'Z') : 0;
      if (Number.isFinite(last) && now - last < every) continue;
      // One link's sweep failing is one link's problem.
      try { link.fetchNow(); }
      catch (error) { console.error(`[bridge] scheduled fetch on link ${row.id}:`, (error as Error).message); }
    }
  }

  /**
   * Look now, on one link, because somebody asked.
   *
   * A link that is not running is started for the attempt rather than refused:
   * "fetch" on a stopped link means "go and look", and telling somebody to
   * start it first before it can look in a folder is a step that exists only
   * because of how this was built.
   */
  fetchNow(linkId: number): { ok: boolean; read: number; note: string } {
    let link = this.links.get(linkId);
    if (!link) {
      let row: LinkRow | undefined;
      try { row = this.getDb().prepare('SELECT * FROM instrument_links WHERE id = ?').get(linkId) as LinkRow; }
      catch { return { ok: false, read: 0, note: 'That link could not be read.' }; }
      if (!row) return { ok: false, read: 0, note: 'That link no longer exists.' };
      if (!row.is_active) return { ok: false, read: 0, note: 'This link is switched off.' };
      link = new Link(this.getDb, row, (id, level, text, detail) => this.record(id, level, text, detail));
      this.links.set(linkId, link);
    }
    return link.fetchNow();
  }

  /**
   * What the whole bridge is doing, in one answer.
   *
   * Built for the screen that asks "is analyser transmission working?" — a
   * question nobody could answer without opening every link in turn and
   * reading its state.
   */
  overview(): Record<string, unknown> {
    const db = this.getDb();
    const blank = { links: 0, running: 0, blocked: 0, failing: 0, messagesToday: 0, controlsWaiting: 0, forwardPending: 0, forwardFailed: 0, lastMessageAt: null as string | null };
    try {
      const links = db.prepare('SELECT * FROM instrument_links WHERE is_active = 1').all() as LinkRow[];
      const counts = db.prepare(`SELECT
          (SELECT COUNT(*) FROM instrument_messages WHERE date(received_at) = date('now')) AS today,
          (SELECT MAX(received_at) FROM instrument_messages) AS last_at,
          (SELECT COUNT(*) FROM iqc_feed_messages WHERE status IN ('matched','unmatched')) AS waiting,
          -- Only the links that carry results onward have anything outstanding.
          -- A link whose role was changed afterwards must never deliver what it
          -- queued, so counting it would be reporting work that will never happen.
          (SELECT COUNT(*) FROM instrument_messages m JOIN instrument_links l ON l.id = m.link_id
             WHERE m.forward_status = 'pending' AND l.role = 'shared_forward') AS pending,
          (SELECT COUNT(*) FROM instrument_messages m JOIN instrument_links l ON l.id = m.link_id
             WHERE m.forward_status = 'failed' AND l.role = 'shared_forward') AS failed`).get() as any;
      return {
        links: links.length,
        // A blocked link is not a broken one: it is the bridge deliberately
        // staying away from the transmission LHIMS owns, and counting it as a
        // failure would make the screen say something is wrong when the most
        // important safety rule in the system is working.
        running: links.filter(l => this.isRunning(l.id)).length,
        blocked: links.filter(l => (l as any).state === 'blocked').length,
        failing: links.filter(l => (l as any).state === 'error').length,
        messagesToday: Number(counts?.today ?? 0),
        lastMessageAt: counts?.last_at ?? null,
        controlsWaiting: Number(counts?.waiting ?? 0),
        forwardPending: Number(counts?.pending ?? 0),
        forwardFailed: Number(counts?.failed ?? 0),
      };
    } catch { return blank; }
  }

  private startLink(row: LinkRow): void {
    const existing = this.links.get(row.id);
    if (existing) existing.stop();
    const link = new Link(this.getDb, row, (id, level, text, detail) => this.record(id, level, text, detail));
    this.links.set(row.id, link);
    try { link.start(); }
    catch (error) {
      // One link failing to start must never stop the others.
      console.error(`[bridge] link "${row.name}" failed to start:`, (error as Error).message);
    }
  }

  /** Restart one link after its settings changed. */
  /**
   * A settings change that cannot affect the connection, applied to the
   * running link. Falls back to a restart only for a link that is not running,
   * where there is nothing to disturb.
   */
  refreshSettings(linkId: number): void {
    let row: LinkRow | undefined;
    try { row = this.getDb().prepare('SELECT * FROM instrument_links WHERE id = ?').get(linkId) as LinkRow; }
    catch { return; }
    if (!row) return;
    const link = this.links.get(linkId);
    if (!link) return;
    link.applySettings(row);
    this.record(linkId, 'info', 'Parameter names reloaded. The connection was not disturbed.');
  }

  restart(linkId: number): void {
    let row: LinkRow | undefined;
    try { row = this.getDb().prepare('SELECT * FROM instrument_links WHERE id = ?').get(linkId) as LinkRow; }
    catch { return; }
    if (!row) { this.stopLink(linkId); return; }
    if (!row.is_active) { this.stopLink(linkId); return; }
    this.startLink(row);
  }

  stopLink(linkId: number): void {
    const link = this.links.get(linkId);
    if (link) { link.stop(); this.links.delete(linkId); }
  }

  stop(): void {
    for (const link of this.links.values()) link.stop();
    this.links.clear();
    if (this.forwardTimer) { clearInterval(this.forwardTimer); this.forwardTimer = null; }
    if (this.fetchTimer) { clearInterval(this.fetchTimer); this.fetchTimer = null; }
    this.started = false;
  }

  /**
   * Is this link actually running?
   *
   * A blocked link is held so its state can be reported, but it has opened
   * nothing — and telling somebody the LHIMS link is "running" is precisely
   * the misunderstanding this whole design exists to prevent.
   */
  isRunning(linkId: number): boolean {
    const link = this.links.get(linkId);
    return Boolean(link && link.isOpen());
  }

  /**
   * Carry results into LHIMS, for the links told to.
   *
   * This is the same HTTP call the LHIMS middleware makes — api/update_result.php
   * with a specimen id, a measure id and a value — so a result posted from here
   * lands in exactly the field the middleware would have put it in. It is how
   * the three analysers the middleware never carried can start reaching LHIMS,
   * without the middleware changing at all.
   *
   * Store and forward: the message is written down first and delivered
   * afterwards, so LHIMS being unreachable costs a delay and nothing else.
   * Attempts are capped, because a message that has failed five times is a
   * configuration problem and retrying it forever only hides that.
   */
  private async drainForwardQueue(): Promise<void> {
    let pending: any[] = [];
    try {
      pending = this.getDb().prepare(`SELECT m.*, l.forward_host, l.forward_port, l.forward_target,
            l.lhims_url, l.lhims_username, l.lhims_password, l.lhims_map_key, l.measure_map,
            l.outbound_unit_map, l.name AS link_name, l.role
          FROM instrument_messages m JOIN instrument_links l ON l.id = m.link_id
          WHERE m.forward_status = 'pending' AND l.forward_enabled = 1 AND l.role = 'shared_forward'
            AND m.forward_attempts < ?
          ORDER BY m.id LIMIT 25`).all(LHIMS_MAX_ATTEMPTS) as any[];
    } catch { return; }
    if (!pending.length) return;

    for (const message of pending) {
      // A link LHIMS already receives must never be delivered to it: that would
      // post the same result twice, and a duplicated haemoglobin in a patient
      // record is a worse failure than a missing one.
      if (message.role === 'lhims_owned') {
        this.markForward(message.id, 'failed', 'This link belongs to LHIMS already; delivering it would store the same result twice.');
        continue;
      }
      // Only patient results go to LHIMS. A control run is quality control,
      // belongs on the IQC board, and has no patient record to be filed under.
      if (message.kind !== 'patient') {
        this.markForward(message.id, 'not_required', null);
        continue;
      }
      try {
        const outcome = message.forward_target === 'tcp'
          ? await this.deliverByTcp(message)
          : await this.deliverToLhims(message);
        this.markForward(message.id, this.settle(outcome, message), outcome.note);
      } catch (error) {
        this.markForward(message.id, this.settle({ status: 'retry', note: null }, message), (error as Error).message);
      }
    }
  }

  /**
   * What a delivery attempt means for the message's state.
   *
   * The distinction that matters: a REFUSAL is usually temporary — LHIMS
   * restarting, the network dropping — and deserves another go, whereas a
   * message with no specimen identifier or no address to send to will fail
   * identically forever and only wastes attempts. So 'retry' keeps the message
   * pending until the cap, and only then admits defeat; 'failed' is reserved
   * for the problems a person has to fix.
   */
  private settle(outcome: { status: string; note: string | null }, message: any): string {
    if (outcome.status !== 'retry') return outcome.status;
    const attempts = Number(message.forward_attempts ?? 0) + 1;
    return attempts >= LHIMS_MAX_ATTEMPTS ? 'failed' : 'pending';
  }

  /**
   * One message, delivered result by result.
   *
   * A parameter with no measure id is NOT sent. LHIMS storing a haemoglobin
   * under whatever id happened to be nearby is far worse than LHIMS not storing
   * it, so the unmapped codes are named in the status instead and the message
   * is marked partly delivered — visible, and fixable, rather than silently wrong.
   */
  private async deliverToLhims(message: any): Promise<{ status: string; note: string | null }> {
    if (!message.lhims_url || !message.lhims_username) {
      return { status: 'failed', note: 'No LHIMS address or username is set on this link.' };
    }
    const specimenId = String(message.sample_id ?? '').trim();
    if (!specimenId) {
      return { status: 'failed', note: 'This message carries no specimen identifier, so LHIMS has nothing to file it under.' };
    }

    const values: any[] = json<any[]>(message.parsed_values, []);
    if (!values.length) return { status: 'not_required', note: 'Nothing in this message to deliver.' };

    const overrides = json<Record<string, number>>(message.measure_map, {});
    /*
     * The unit the RECEIVER keeps each parameter in.
     *
     * The scale SECHLIMS holds a result in need not be the scale LHIMS files
     * it under, and delivering a number into a field that means something else
     * by it is the same error as recording it wrongly — only now it is in
     * somebody's patient record. Where the laboratory has said what the
     * receiver expects and the arithmetic is certain, the number is rescaled
     * for delivery. Where it is not certain, the result is NOT delivered: it
     * is refused and named, exactly as an unmapped parameter is, because a
     * silent delivery in the wrong scale is the one thing worse than a gap.
     */
    const outboundUnits = json<Record<string, string>>(message.outbound_unit_map, {});
    const credentials = { username: String(message.lhims_username), password: String(message.lhims_password ?? '') };

    let delivered = 0;
    const unmapped: string[] = [];
    const refused: string[] = [];

    for (const value of values) {
      const measureId = lhimsMeasureId(String(value.code ?? value.analyte ?? ''), overrides, message.lhims_map_key);
      if (!measureId) { unmapped.push(String(value.code ?? value.analyte ?? '?')); continue; }

      let raw = String(value.value ?? '').trim();
      if (!raw) continue;

      const wanted = unitWanted(outboundUnits, String(value.analyte ?? ''), String(value.code ?? ''));
      if (wanted && String(value.unit ?? '').trim()) {
        const outcome = convertValue(raw, value.unit, wanted);
        if (!outcome.ok) {
          refused.push(`${value.code ?? value.analyte}: ${outcome.note}`);
          continue;
        }
        if (outcome.changed) raw = String(outcome.value);
      }
      // How many decimal places the analyser reported, so LHIMS stores the
      // number as it was measured rather than rounded.
      const decimals = raw.includes('.') ? Math.min(4, raw.split('.')[1].length) : 0;

      const url = lhimsResultUrl(String(message.lhims_url), credentials, {
        specimenId, measureId, value: raw, decimals,
      });
      const answer = await this.httpGet(url);
      if (lhimsAccepted(answer)) delivered++;
      else refused.push(`${value.code}: ${answer.slice(0, 40) || 'no answer'}`);
    }

    const notes: string[] = [];
    if (delivered) notes.push(`${delivered} result(s) delivered`);
    if (unmapped.length) notes.push(`no LHIMS measure id for ${unmapped.slice(0, 8).join(', ')}${unmapped.length > 8 ? '…' : ''} — map these on the link`);
    if (refused.length) notes.push(`LHIMS refused ${refused.slice(0, 4).join('; ')}`);

    // Nothing got through, but every parameter was mapped and addressed: that
    // is LHIMS refusing or unreachable, so it is worth another go rather than
    // being written off.
    if (delivered === 0 && refused.length) {
      return { status: 'retry', note: notes.join('. ') || null };
    }
    // Nothing got through and nothing was even mappable: retrying identical
    // calls will not help, and the unmapped codes are named for somebody to fix.
    if (delivered === 0) {
      return { status: 'failed', note: notes.join('. ') || 'Nothing in this message could be mapped to a LHIMS measure id.' };
    }
    const status = (unmapped.length || refused.length) ? 'partial' : 'sent';
    return { status, note: notes.join('. ') || null };
  }

  /** A plain TCP hand-off, for a middleware that wants the raw transmission. */
  private async deliverByTcp(message: any): Promise<{ status: string; note: string | null }> {
    if (!message.forward_host || !message.forward_port) {
      return { status: 'failed', note: 'No address is set on this link to hand the message to.' };
    }
    await this.sendOnward(String(message.forward_host), Number(message.forward_port), message.raw_message ?? '');
    return { status: 'sent', note: null };
  }

  /** One GET, with a timeout, never throwing on a refusal. */
  private async httpGet(url: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      return (await response.text()).trim();
    } catch (error) {
      // The safe URL, so a password never reaches a log or a screen.
      throw new Error(`${lhimsSafeUrl(url)} — ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private markForward(messageId: number, status: string, error: string | null): void {
    try {
      this.getDb().prepare(`UPDATE instrument_messages SET forward_status = ?, forward_error = ?,
          forward_attempts = forward_attempts + 1,
          forwarded_at = CASE WHEN ? IN ('sent', 'partial') THEN CURRENT_TIMESTAMP ELSE forwarded_at END
          WHERE id = ?`).run(status, error, status, messageId);
    } catch { /* the next sweep will try again */ }
  }

  private sendOnward(host: string, port: number, raw: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const done = (error?: Error) => {
        socket.removeAllListeners();
        socket.destroy();
        error ? reject(error) : resolve();
      };
      socket.setTimeout(10_000, () => done(new Error(`${host}:${port} did not answer within 10 seconds`)));
      socket.on('error', error => done(error as Error));
      socket.on('connect', () => {
        socket.write(raw, 'latin1', () => setTimeout(() => done(), 250));
      });
    });
  }
}

let bridge: InstrumentBridge | null = null;

export function getBridge(getDb: DbGetter): InstrumentBridge {
  if (!bridge) bridge = new InstrumentBridge(getDb);
  return bridge;
}

/** The running bridge, if one has been started. Used by the routes. */
export function currentBridge(): InstrumentBridge | null { return bridge; }
