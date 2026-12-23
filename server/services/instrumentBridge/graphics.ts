/**
 * The graphs an analyser drew for a result: scattergrams and distribution
 * curves.
 *
 * A Sysmex XN does not send a graph. It sends a result record that names the
 * graph and the picture file it wrote on its own computer:
 *
 *   R|27|^^^^SCAT_WDF|PNG&R&20260923&R&2026_09_23_07_42_<sample>_WDF.PNG|||N||F||||…
 *
 * The parser keeps the first component ("PNG"), which is right for a result
 * and says nothing about where the picture is. This reads the record again,
 * whole, finds the file in the folder the link was given, and keeps the
 * picture with the result. A few analysers send the picture itself inside the
 * message, as HL7 encapsulated data or as Base64 in the value; that is kept the
 * same way and needs no folder.
 *
 * Nothing here can affect a transmission. The message is stored before any of
 * this runs, and a picture that never arrives leaves an empty, labelled frame
 * on the report rather than a missing result.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cleanTransmission, testCode } from './protocols.js';
import {
  readingKind, readingKindFor, readingKindOverrides, type ReadingKind,
} from '../../../shared/constants/analyserFlags.js';
import { diagnoseWatchPathAsync } from './watchPath.js';
import { meshFetch, meshHeaders, meshSettings, MESH_MAX_ATTEMPTS } from '../mesh.js';

type DB = any;
type DbGetter = () => DB;

/** No graph is this large. Anything that is was not written as one. */
export const GRAPH_MAX_BYTES = 2 * 1024 * 1024;

/**
 * How long a named picture is looked for.
 *
 * An analyser usually writes the picture before it sends the result, so the
 * first look finds it. A slow share, or an analyser that writes afterwards,
 * is given five minutes.
 */
export const GRAPH_WAIT_MS = 5 * 60_000;

const SWEEP_MS = 15_000;
const BATCH = 30;

const PICTURE_FILE = /\.(png|jpe?g|gif|bmp)$/i;
const DATE_FOLDER = /^\d{8}$/;
const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

export type GraphState = 'waiting' | 'received' | 'not_found' | 'refused';

export interface NamedGraph {
  /** The analyser's own name for it, as the parser records the reading: SCAT_WDF, DIST_RBC. */
  channel: string;
  /** The picture file, relative to the link's folder: `20260923/…_WDF.PNG`. */
  reference: string | null;
  /** The picture itself, when the analyser sent it inside the message. */
  image: Buffer | null;
  mimeType: string | null;
}

export interface KeptGraph {
  channel: string;
  reference: string | null;
  mimeType: string | null;
  image: Buffer | null;
  state: GraphState;
  note: string | null;
}

/* ============================================================================
   Reading a transmission for the graphs it names
   ========================================================================= */

/** What kind of picture these bytes are, from their first bytes alone. */
export function pictureType(bytes: Buffer | null | undefined): string | null {
  if (!bytes || bytes.length < 8) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) return 'image/bmp';
  return null;
}

/**
 * Has the whole picture been written?
 *
 * A file read while the analyser is still writing it is a picture with its
 * lower half missing, and it would be kept as though it were the graph. Each
 * format says where it ends, so a short one is looked at again later.
 */
function pictureComplete(bytes: Buffer, type: string): boolean {
  if (type === 'image/png') return bytes.length > 16 && bytes.subarray(bytes.length - 8).equals(PNG_END);
  if (type === 'image/jpeg') return bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  if (type === 'image/gif') return bytes[bytes.length - 1] === 0x3b;
  if (type === 'image/bmp') return bytes.length >= bytes.readUInt32LE(2);
  return true;
}

/** A picture sent whole as Base64, or null when this is not one. */
function embeddedPicture(text: string): { image: Buffer; mimeType: string } | null {
  const compact = String(text ?? '').replace(/\s+/g, '');
  if (compact.length < 64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const image = Buffer.from(compact, 'base64');
  const mimeType = pictureType(image);
  if (!mimeType || image.length > GRAPH_MAX_BYTES) return null;
  return { image, mimeType };
}

/**
 * The picture a value points to or carries.
 *
 * The reference is split on every separator an analyser uses inside a value —
 * Sysmex writes `PNG&R&20260923&R&file.PNG`, and some transcriptions turn the
 * ampersands into carets — and only two parts of it are kept: an eight-digit
 * date folder and the file's own name. Everything else an analyser might put
 * in front of them, a drive or a path on its own disk, is dropped, so a
 * reference can only ever name a file inside the folder the link was given.
 */
function pictureIn(value: string): Omit<NamedGraph, 'channel'> {
  const parts = String(value ?? '').split(/[\^&\\~]/).map(part => part.trim()).filter(Boolean);
  for (const part of parts) {
    const embedded = embeddedPicture(part);
    if (embedded) return { reference: null, ...embedded };
  }
  const file = parts.map(part => part.split(/[\\/]/).pop() ?? '').find(name => PICTURE_FILE.test(name));
  if (!file) return { reference: null, image: null, mimeType: null };
  const folder = parts.find(part => DATE_FOLDER.test(part));
  return { reference: folder ? `${folder}/${file}` : file, image: null, mimeType: null };
}

/**
 * Every graph a transmission names, with the file or picture it came with.
 *
 * Read from the transmission as it arrived, before anything is stored, because
 * the stored copy is cut at sixty thousand characters and a picture sent
 * inside the message is often longer than that on its own.
 *
 * Which channels are graphs is decided by the code, or as the laboratory set
 * it for the link under Parameter mappings, which `kindOf` answers.
 */
export function graphsNamedIn(raw: string, kindOf: (code: string) => ReadingKind = readingKind): NamedGraph[] {
  const found = new Map<string, NamedGraph>();
  const lines = cleanTransmission(String(raw ?? '')).split(/[\r\n]+/);

  for (const line of lines) {
    const record = line.trim().split('|');
    const type = (record[0] ?? '').replace(/^\d+/, '').toUpperCase();

    if (type === 'R') {
      // Named as the parser names the reading, so the report can put the
      // picture beside the channel it read from the same record.
      const channel = testCode(record[2] ?? '') || testCode(record[3] ?? '');
      if (!channel || kindOf(channel) !== 'graphic') continue;
      const picture = pictureIn(record[3] ?? '');
      if (picture.reference || picture.image) found.set(channel, { channel, ...picture });
      continue;
    }

    if (type === 'OBX') {
      const parts = (record[3] ?? '').split('^').map(part => part.trim()).filter(Boolean);
      const channel = parts.length > 1 ? parts[1] : parts[0] ?? '';
      if (!channel) continue;
      const valueType = (record[2] ?? '').trim().toUpperCase();
      const value = record[5] ?? '';
      // Encapsulated data is a picture whatever the analyser calls it;
      // anything else is a graph only when its name says so.
      if (valueType === 'ED') {
        // Source ^ type ^ subtype ^ encoding ^ data.
        const components = value.split('^');
        const embedded = embeddedPicture(components[4] ?? components[components.length - 1] ?? '');
        if (embedded) found.set(channel, { channel, reference: null, ...embedded });
        continue;
      }
      if (kindOf(channel) !== 'graphic') continue;
      const picture = pictureIn(value);
      if (picture.reference || picture.image) found.set(channel, { channel, ...picture });
    }
  }
  return [...found.values()];
}

/* ============================================================================
   Keeping them
   ========================================================================= */

function linkGraphSettings(db: DB, linkId: number | null): { enabled: boolean; folder: string } {
  if (!linkId) return { enabled: false, folder: '' };
  try {
    const row = db.prepare('SELECT graphs_enabled, graph_folder FROM instrument_links WHERE id = ?').get(linkId) as any;
    return { enabled: Boolean(row?.graphs_enabled), folder: String(row?.graph_folder ?? '').trim() };
  } catch { return { enabled: false, folder: '' }; }
}

/** Which codes are graphs on this link: by the code, or as the laboratory set it. */
function linkKindOf(db: DB, linkId: number | null): (code: string) => ReadingKind {
  if (!linkId) return readingKind;
  try {
    const row = db.prepare('SELECT reading_kinds FROM instrument_links WHERE id = ?').get(linkId) as any;
    const overrides = readingKindOverrides(row?.reading_kinds);
    return code => readingKindFor(overrides, code);
  } catch { return readingKind; }
}

/** Is this host a child whose copy of this message is going to the mother? */
function travelsToMother(db: DB, getDb: DbGetter, messageId: number): boolean {
  try {
    if (meshSettings(getDb).role !== 'child') return false;
    const row = db.prepare('SELECT mesh_status FROM instrument_messages WHERE id = ?').get(messageId) as any;
    return row?.mesh_status === 'pending' || row?.mesh_status === 'sent';
  } catch { return false; }
}

/**
 * Note the graphs a newly recorded transmission names.
 *
 * Called by the bridge straight after the transmission is stored. The names are
 * noted whatever the link's setting, so that a report can say why its graphs
 * are missing and the pictures can be collected when somebody switches graphs
 * on or enters the folder afterwards. Pictures are kept only for a link whose
 * graphs are switched on.
 */
export function noteGraphs(getDb: DbGetter, messageId: number, linkId: number | null, raw: string): void {
  if (!messageId) return;
  try {
    const db = getDb();
    const { enabled } = linkGraphSettings(db, linkId);
    const named = graphsNamedIn(raw, linkKindOf(db, linkId))
      .map(graph => (enabled ? graph : { ...graph, image: null, mimeType: null }));
    if (!named.length) return;

    const insert = db.prepare(`INSERT OR IGNORE INTO instrument_message_graphics
        (instrument_message_id, channel, reference, mime_type, image, state, received_at, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = new Date().toISOString();
    for (const graph of named) {
      insert.run(messageId, graph.channel, graph.reference, graph.mimeType, graph.image,
        graph.image ? 'received' : 'waiting', graph.image ? now : null, null);
    }
    if (named.some(graph => graph.image) && travelsToMother(db, getDb, messageId)) {
      db.prepare(`UPDATE instrument_message_graphics SET mesh_status = 'pending'
          WHERE instrument_message_id = ? AND state = 'received'`).run(messageId);
    }
    // The picture is normally already on disk; look now rather than at the next sweep.
    if (enabled) void collect(getDb, messageId);
  } catch { /* the result is stored; its graphs are the lesser half */ }
}

/**
 * Store graphs another host sent with a transmission.
 *
 * Only pictures are kept. A graph the other host is still waiting for arrives
 * later on its own, through the same route.
 */
export function keepGraphs(db: DB, messageId: number, graphs: unknown): number {
  if (!messageId || !Array.isArray(graphs)) return 0;
  let kept = 0;
  const upsert = db.prepare(`INSERT INTO instrument_message_graphics
      (instrument_message_id, channel, reference, mime_type, image, state, note, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(instrument_message_id, channel) DO UPDATE SET
        reference = excluded.reference, mime_type = excluded.mime_type, image = excluded.image,
        state = excluded.state, note = excluded.note, received_at = excluded.received_at`);
  for (const given of graphs.slice(0, 24) as any[]) {
    const channel = String(given?.channel ?? '').trim().slice(0, 60);
    if (!channel) continue;
    const state = ['received', 'not_found', 'refused'].includes(given?.state) ? given.state as GraphState : null;
    if (!state) continue;
    let image: Buffer | null = null;
    let mimeType: string | null = null;
    if (state === 'received') {
      image = Buffer.from(String(given?.image ?? ''), 'base64');
      mimeType = pictureType(image);
      // What is not a picture is not stored as one, whoever sent it.
      if (!mimeType || image.length > GRAPH_MAX_BYTES) continue;
    }
    upsert.run(messageId, channel, given?.reference ? String(given.reference).slice(0, 260) : null,
      mimeType, image, state, given?.note ? String(given.note).slice(0, 300) : null);
    kept++;
  }
  return kept;
}

/** The graphs kept for one transmission. */
export function graphsFor(db: DB, messageId: number): KeptGraph[] {
  try {
    return (db.prepare(`SELECT channel, reference, mime_type, image, state, note
        FROM instrument_message_graphics WHERE instrument_message_id = ? ORDER BY id`).all(messageId) as any[])
      .map(row => ({
        channel: String(row.channel),
        reference: row.reference ?? null,
        mimeType: row.mime_type ?? null,
        image: row.image ? Buffer.from(row.image) : null,
        state: row.state as GraphState,
        note: row.note ?? null,
      }));
  } catch { return []; }
}

/** The same, as another host is sent them: pictures in Base64. */
export function graphsForTransfer(db: DB, messageId: number): Array<Record<string, unknown>> {
  return graphsFor(db, messageId)
    .filter(graph => graph.state !== 'waiting')
    .map(graph => ({
      channel: graph.channel, reference: graph.reference, state: graph.state, note: graph.note,
      image: graph.image ? graph.image.toString('base64') : null,
    }));
}

/** Each channel's picture as something a page can draw. */
export function graphPictures(db: DB, messageId: number): Map<string, string> {
  const pictures = new Map<string, string>();
  for (const graph of graphsFor(db, messageId)) {
    if (graph.state === 'received' && graph.image && graph.mimeType) {
      pictures.set(graph.channel, `data:${graph.mimeType};base64,${graph.image.toString('base64')}`);
    }
  }
  return pictures;
}

/* ============================================================================
   Finding the pictures
   ========================================================================= */

/** Where a reference may be, inside the folder and nowhere else. */
function candidatesFor(folder: string, reference: string): string[] {
  const root = path.resolve(folder);
  const parts = reference.split('/');
  const file = path.basename(parts[parts.length - 1] ?? '');
  if (!PICTURE_FILE.test(file)) return [];
  const dated = parts.length > 1 && DATE_FOLDER.test(parts[0]) ? path.join(root, parts[0], file) : null;
  return [dated, path.join(root, file)]
    .filter((candidate): candidate is string => Boolean(candidate))
    .filter(candidate => path.resolve(candidate).startsWith(root + path.sep));
}

type Look = { state: 'received'; image: Buffer; mimeType: string }
  | { state: 'waiting' | 'refused'; note: string };

async function lookFor(folder: string, reference: string): Promise<Look> {
  for (const candidate of candidatesFor(folder, reference)) {
    let size = 0;
    try {
      const stat = await fs.promises.stat(candidate);
      if (!stat.isFile()) continue;
      size = stat.size;
    } catch { continue; }
    if (size > GRAPH_MAX_BYTES) {
      return { state: 'refused', note: `${path.basename(candidate)} is larger than a graph can be, so it was not kept.` };
    }
    let bytes: Buffer;
    try { bytes = await fs.promises.readFile(candidate); }
    catch (error) { return { state: 'waiting', note: `${path.basename(candidate)} could not be read: ${(error as Error).message}` }; }
    const mimeType = pictureType(bytes);
    if (!mimeType) {
      // A file still being created has no header yet; give it time.
      if (bytes.length < 8) return { state: 'waiting', note: `${path.basename(candidate)} is still being written.` };
      return { state: 'refused', note: `${path.basename(candidate)} is not a picture this system can print.` };
    }
    if (!pictureComplete(bytes, mimeType)) return { state: 'waiting', note: `${path.basename(candidate)} is still being written.` };
    return { state: 'received', image: bytes, mimeType };
  }
  return { state: 'waiting', note: `${reference} has not appeared in ${folder} yet.` };
}

let running = false;
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Look for the pictures that are still awaited — for one message, or for all.
 */
async function collect(getDb: DbGetter, messageId?: number): Promise<void> {
  let db: DB;
  try { db = getDb(); } catch { return; }
  let waiting: any[] = [];
  try {
    waiting = db.prepare(`SELECT g.id, g.instrument_message_id, g.reference, g.created_at, m.link_id
        FROM instrument_message_graphics g
        JOIN instrument_messages m ON m.id = g.instrument_message_id
        JOIN instrument_links l ON l.id = m.link_id
        WHERE g.state = 'waiting' AND l.graphs_enabled = 1 AND TRIM(IFNULL(l.graph_folder, '')) <> ''
          ${messageId ? 'AND g.instrument_message_id = ?' : ''}
        ORDER BY g.id DESC LIMIT ?`).all(...(messageId ? [messageId, BATCH] : [BATCH])) as any[];
  } catch { return; }

  for (const row of waiting) {
    const settings = linkGraphSettings(db, row.link_id);
    const age = Date.now() - Date.parse(String(row.created_at).replace(' ', 'T') + (String(row.created_at).endsWith('Z') ? '' : 'Z'));
    const expired = Number.isFinite(age) && age > GRAPH_WAIT_MS;

    let look: Look;
    if (!row.reference) look = { state: 'refused', note: 'The analyser named no picture file.' };
    else look = await lookFor(settings.folder, String(row.reference));

    try {
      if (look.state === 'received') {
        db.prepare(`UPDATE instrument_message_graphics
            SET state = 'received', image = ?, mime_type = ?, note = NULL, attempts = attempts + 1,
                received_at = CURRENT_TIMESTAMP WHERE id = ?`).run(look.image, look.mimeType, row.id);
      } else if (look.state === 'refused' || expired) {
        db.prepare(`UPDATE instrument_message_graphics
            SET state = ?, note = ?, attempts = attempts + 1 WHERE id = ?`)
          .run(look.state === 'refused' ? 'refused' : 'not_found', look.note, row.id);
      } else {
        db.prepare('UPDATE instrument_message_graphics SET note = ?, attempts = attempts + 1 WHERE id = ?')
          .run(look.note, row.id);
        continue;
      }
      if (travelsToMother(db, getDb, row.instrument_message_id)) {
        db.prepare("UPDATE instrument_message_graphics SET mesh_status = 'pending' WHERE id = ?").run(row.id);
      }
    } catch { /* looked at again on the next sweep */ }
  }
}

/**
 * Send the mother the graphs of transmissions she already holds.
 *
 * After the message, never before it: she files a graph against the
 * transmission it belongs to, and refuses one for a transmission she has not
 * received.
 */
async function sendToMother(getDb: DbGetter): Promise<void> {
  const settings = meshSettings(getDb);
  if (settings.role !== 'child' || !settings.motherUrl || !settings.secret) return;
  const db = getDb();
  let pending: any[] = [];
  try {
    pending = db.prepare(`SELECT g.id, g.channel, g.reference, g.image, g.state, g.note, m.message_hash
        FROM instrument_message_graphics g
        JOIN instrument_messages m ON m.id = g.instrument_message_id
        WHERE g.mesh_status = 'pending' AND g.mesh_attempts < ? AND m.mesh_status = 'sent'
        ORDER BY g.id LIMIT ?`).all(MESH_MAX_ATTEMPTS, BATCH) as any[];
  } catch { return; }

  for (const graph of pending) {
    try {
      const response = await meshFetch(`${settings.motherUrl}/api/mesh/graphs`, {
        method: 'POST',
        headers: meshHeaders(settings),
        body: JSON.stringify({
          fingerprint: graph.message_hash ?? null,
          graphs: [{
            channel: graph.channel, reference: graph.reference, state: graph.state, note: graph.note,
            image: graph.image ? Buffer.from(graph.image).toString('base64') : null,
          }],
        }),
      });
      if (response.ok) {
        db.prepare("UPDATE instrument_message_graphics SET mesh_status = 'sent' WHERE id = ?").run(graph.id);
        continue;
      }
      db.prepare('UPDATE instrument_message_graphics SET mesh_attempts = mesh_attempts + 1 WHERE id = ?').run(graph.id);
      if (response.status === 401 || response.status === 404) break;
    } catch {
      db.prepare('UPDATE instrument_message_graphics SET mesh_attempts = mesh_attempts + 1 WHERE id = ?').run(graph.id);
      break;
    }
  }
}

async function sweep(getDb: DbGetter): Promise<void> {
  if (running) return;
  running = true;
  try {
    await collect(getDb);
    await sendToMother(getDb);
  } catch { /* tried again on the next sweep */ }
  finally { running = false; }
}

/** Look for awaited pictures now, rather than at the next sweep. */
export function collectGraphsNow(getDb: DbGetter): Promise<void> {
  return sweep(getDb);
}

/** Start looking for awaited pictures. Safe to call twice. */
export function startGraphCollector(getDb: DbGetter): void {
  if (timer) return;
  timer = setInterval(() => { void sweep(getDb); }, SWEEP_MS);
  if (typeof timer === 'object' && timer && 'unref' in timer) (timer as any).unref();
}

export function stopGraphCollector(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/**
 * Look again for the pictures a link missed in the last day.
 *
 * Called when a link's graph settings are saved. A folder that was mistyped is
 * corrected by somebody who has just watched a morning's graphs fail to
 * appear, and the correction should bring them back.
 */
export function lookAgain(db: DB, linkId: number): number {
  try {
    return Number(db.prepare(`UPDATE instrument_message_graphics
        SET state = 'waiting', attempts = 0, note = NULL, created_at = CURRENT_TIMESTAMP
        WHERE (state = 'not_found' OR (state = 'refused' AND note = 'Graphs were switched off for this analyser.'))
          AND instrument_message_id IN (
          SELECT id FROM instrument_messages WHERE link_id = ? AND received_at >= datetime('now', '-1 day'))`)
      .run(linkId).changes ?? 0);
  } catch { return 0; }
}

/* ============================================================================
   Graphs for a report about to be read or printed
   ========================================================================= */

/** How long a report waits for its pictures. A folder on a computer that is away answers slowly. */
const REPORT_WAIT_MS = 2_000;
/** How long before a picture that was not there is looked for again. */
const LOOK_AGAIN_MS = 30_000;
const looked = new Map<number, number>();

/**
 * Collect what this transmission's graphs still lack, before its report is
 * drawn: names not noted because the result came before graphs were switched
 * on, and pictures that were not in the folder when they were last looked for.
 * Never fails and never holds a report for more than two seconds.
 */
export async function graphsForReport(getDb: DbGetter, messageId: number): Promise<void> {
  try {
    const db = getDb();
    const row = db.prepare('SELECT link_id, raw_message FROM instrument_messages WHERE id = ?').get(messageId) as any;
    if (!row?.link_id) return;
    const settings = linkGraphSettings(db, row.link_id);
    if (!settings.enabled) return;
    const held = graphsFor(db, messageId);
    if (!held.length) noteGraphs(getDb, messageId, Number(row.link_id), String(row.raw_message ?? ''));
    else if (held.every(graph => graph.state === 'received') || !settings.folder) return;
    const last = looked.get(messageId) ?? 0;
    if (Date.now() - last < LOOK_AGAIN_MS) return;
    if (looked.size > 500) looked.clear();
    looked.set(messageId, Date.now());
    db.prepare(`UPDATE instrument_message_graphics SET state = 'waiting'
        WHERE instrument_message_id = ? AND reference IS NOT NULL
          AND (state = 'not_found' OR (state = 'refused' AND note = 'Graphs were switched off for this analyser.'))`).run(messageId);
    let clock: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      collect(getDb, messageId),
      new Promise<void>(resolve => { clock = setTimeout(resolve, REPORT_WAIT_MS); }),
    ]);
    clearTimeout(clock);
  } catch { /* the report prints with the pictures it has */ }
}

export interface GraphStanding {
  linkId: number;
  analyser: string;
  /** Whether every graph named is held. */
  ok: boolean;
  /** What stands in the way and where it is put right, or that nothing does. */
  note: string;
}

const LINK_SCREEN = 'Analyser Links';

/** Why a transmission's graphs are not all held, or null where they are. */
function missingGraphs(settings: { enabled: boolean; folder: string }, analyser: string, held: KeptGraph[], named: number): string | null {
  if (!named) return `${analyser} named no graph in this result. Set the analyser to send its graphs with each result.`;
  if (!settings.enabled) {
    return `Graphs are switched off for ${analyser}. Switch them on under ${LINK_SCREEN}, Graphs, and enter the folder the analyser saves its pictures in.`;
  }
  const lacking = held.filter(graph => graph.state !== 'received');
  if (!lacking.length) return null;
  if (!settings.folder) return `No pictures folder is set for ${analyser}. Enter it under ${LINK_SCREEN}, Graphs.`;
  return lacking[0].note ?? `${lacking.length} of ${held.length} pictures have not arrived from ${analyser}.`;
}

/** Why this transmission's graphs are not all held, or null where they are. */
export function graphsStanding(db: DB, messageId: number): string | null {
  try {
    const row = db.prepare(`SELECT m.link_id, m.raw_message, l.name FROM instrument_messages m
        LEFT JOIN instrument_links l ON l.id = m.link_id WHERE m.id = ?`).get(messageId) as any;
    if (!row) return null;
    const held = graphsFor(db, messageId);
    if (!row.link_id) return held.length ? null : 'The site that sent this result sent no graphs with it.';
    const named = held.length || graphsNamedIn(String(row.raw_message ?? ''), linkKindOf(db, row.link_id)).length;
    return missingGraphs(linkGraphSettings(db, row.link_id), String(row.name ?? 'the analyser'), held, named);
  } catch { return null; }
}

/** How graphs stand for each analyser that names them, judged on its latest result. */
export function graphsByAnalyser(db: DB): GraphStanding[] {
  try {
    const links = db.prepare('SELECT id, name, graphs_enabled FROM instrument_links WHERE is_active = 1 ORDER BY name').all() as any[];
    const latest = db.prepare(`SELECT id, raw_message FROM instrument_messages
        WHERE link_id = ? AND result_count > 0 AND IFNULL(kind, '') <> 'control' ORDER BY id DESC LIMIT 1`);
    return links.flatMap(link => {
      const message = latest.get(link.id) as any;
      const held = message ? graphsFor(db, Number(message.id)) : [];
      const named = held.length || (message ? graphsNamedIn(String(message.raw_message ?? ''), linkKindOf(db, link.id)).length : 0);
      // An analyser that draws no graphs, with graphs never asked of it, has nothing to say here.
      if (!named && !link.graphs_enabled) return [];
      const note = !message ? 'No result has been received yet.'
        : missingGraphs(linkGraphSettings(db, link.id), String(link.name), held, named);
      return [{ linkId: Number(link.id), analyser: String(link.name), ok: note === null, note: note ?? 'The graphs of its latest result were received.' }];
    });
  } catch { return []; }
}

/**
 * Is this a folder pictures can be read from, and does it hold any?
 *
 * What the link form's check asks. The folder is diagnosed as a watched folder
 * is — the same mistakes are made typing either — and then counted: an empty
 * folder is a finding worth stating, because it usually means the analyser is
 * not set to write pictures.
 */
export async function checkGraphFolder(folder: string): Promise<{
  ok: boolean; note: string; fix?: string; pictures: number; newest: string | null;
}> {
  const verdict = await diagnoseWatchPathAsync(folder);
  if (!verdict.ok) return { ok: false, note: verdict.note, fix: verdict.fix, pictures: 0, newest: null };

  const root = path.resolve(String(folder).trim());
  let pictures = 0;
  let newest: { name: string; at: number } | null = null;
  const count = async (dir: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    // The newest date folders first, and only a few: a busy analyser keeps years of them.
    const folders = entries.filter(entry => entry.isDirectory() && DATE_FOLDER.test(entry.name))
      .map(entry => entry.name).sort().reverse().slice(0, 3);
    for (const entry of entries) {
      if (!entry.isFile() || !PICTURE_FILE.test(entry.name)) continue;
      pictures++;
      try {
        const stat = await fs.promises.stat(path.join(dir, entry.name));
        if (!newest || stat.mtimeMs > newest.at) newest = { name: path.relative(root, path.join(dir, entry.name)), at: stat.mtimeMs };
      } catch { /* counted, not dated */ }
    }
    if (depth < 1) for (const name of folders) await count(path.join(dir, name), depth + 1);
  };
  await count(root, 0);

  if (!pictures) {
    return {
      ok: true, pictures: 0, newest: null,
      note: 'The folder can be read and holds no pictures yet.',
      fix: 'Check that the analyser is set to save graphs as picture files, and to save them in this folder.',
    };
  }
  const found = newest as { name: string; at: number } | null;
  return {
    ok: true, pictures, newest: found?.name ?? null,
    note: `The folder can be read and holds ${pictures} picture${pictures === 1 ? '' : 's'}`
      + (found ? `; the newest is ${found.name}.` : '.'),
  };
}
