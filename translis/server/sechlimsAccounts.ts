/**
 * Accounts copied from SECHLIMS.
 *
 * A laboratory that runs SECHLIMS already keeps its people there: their
 * usernames and passwords, their designations and their signatures. TransLis
 * reads them, from the SECHLIMS database on this computer or from a SECHLIMS
 * backup, and copies the accounts that may use it.
 *
 * It only ever reads, and it never reads in place. Even a read-only SQLite
 * connection leaves -shm and -wal files beside the database it opens, so
 * SECHLIMS's database is first copied into this installation's own folder and
 * the copy is what is opened. A backup is read from inside the archive in the
 * same way. Nothing is written to SECHLIMS, and nothing is restored over
 * anything here.
 *
 * Who is copied:
 *   - an administrator account in SECHLIMS becomes an Administrator here;
 *   - a clinical account, one whose grade is a bench grade (scientist,
 *     technician, assistant, intern), becomes Staff, who fill results;
 *   - nobody else.
 *
 * An account whose username this installation already has keeps what this
 * installation holds. Only usernames new to it are copied, so copying again
 * later adds the people SECHLIMS has gained since and changes nobody.
 *
 * A copied account has no staff record, as no TransLis account has: its
 * designation and signature are kept in rf_report_signers, where the report
 * signing that both products share reads them for such an account.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3';
import multer from 'multer';
import type { Request, RequestHandler } from 'express';
import { dataRoot, dbPath, getDb, uploadRoot } from '../../server/db/database.js';
import { safeStoredFilename } from '../../server/utils/safeFilename.js';
import { audit } from '../../server/services/auditService.js';
import { matchPrimaryRole } from '../../shared/constants/roles.js';
import { PLACEMENT_GRACE_DAYS, isTimeLimited } from '../../shared/constants/personnel.js';
import { ADMIN_PROFILE, STAFF_PROFILE } from './brand.js';
import { seedTransLis } from './seed.js';

/* ------------------------------------------------------------------ types */

/**
 * What becomes of one SECHLIMS account.
 *
 *   copy          copied, as Staff or as Administrator
 *   here          this installation already has the username
 *   suspended     the account, or its staff record, is not active in SECHLIMS
 *   ended         a time-limited placement that has ended, which SECHLIMS
 *                 itself no longer lets sign in
 *   not_clinical  its grade is not a clinical one
 *   no_grade      SECHLIMS records no grade for it
 *   unreadable    its password is not held in a form this installation can check
 */
export type AccountOutcome = 'copy' | 'here' | 'suspended' | 'ended' | 'not_clinical' | 'no_grade' | 'unreadable';

type Profile = typeof ADMIN_PROFILE | typeof STAFF_PROFILE;

/** One account as the review shows it. Never carries the password. */
export interface FoundAccount {
  username: string;
  fullName: string;
  designation: string | null;
  /** The grade SECHLIMS records, by its canonical name. */
  grade: string | null;
  profile: Profile | null;
  signature: 'on_file' | 'none' | 'unreadable';
  outcome: AccountOutcome;
}

interface HeldAccount extends FoundAccount {
  passwordHash: string;
  /** The signature image, kept in the reading's own folder until it is copied. */
  signatureFile: string | null;
  signatureType: string | null;
  signatureName: string | null;
}

export interface ReadingSource {
  kind: 'local' | 'backup';
  /** The folder read, or the backup's file name. */
  name: string;
  /** When the backup was taken, as its manifest states it. */
  takenAt: string | null;
}

interface Reading {
  token: string;
  folder: string;
  userId: number;
  readAt: number;
  source: ReadingSource;
  accounts: HeldAccount[];
}

/* ------------------------------------------------------ where SECHLIMS is */

/**
 * The folder names SECHLIMS keeps its data under. The installed application
 * names its folder after the product or after the package, depending on how it
 * was built, so both are looked for.
 */
const SECHLIMS_FOLDERS = ['SECH_LIMS by Nickland', 'sech-lims-by-nickland'];
const SECHLIMS_DATABASE = 'sech_lims.sqlite';

function applicationData(): string {
  const home = os.homedir();
  return process.platform === 'win32'
    ? (process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'));
}

function changedAt(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch { return null; }
}

/** SECHLIMS's data folder on this computer, when SECHLIMS is installed here. */
export function localSechlims(): { found: boolean; folder: string | null } {
  const own = path.resolve(dbPath);
  const candidates = SECHLIMS_FOLDERS
    .map(name => path.join(applicationData(), name, 'local-data'))
    .map(folder => {
      const database = path.join(folder, SECHLIMS_DATABASE);
      if (path.resolve(database) === own) return null;
      const main = changedAt(database);
      if (main === null) return null;
      return { folder, at: Math.max(main, changedAt(`${database}-wal`) ?? 0) };
    })
    .filter((candidate): candidate is { folder: string; at: number } => candidate !== null)
    .sort((a, b) => b.at - a.at);
  return candidates[0] ? { found: true, folder: candidates[0].folder } : { found: false, folder: null };
}

/* ---------------------------------------------------------------- readings */

/** How long a reading waits for its copy before it is discarded. */
const READING_LIFETIME_MS = 30 * 60 * 1000;
/** The largest signature image copied, as for one uploaded here. */
const SIGNATURE_LIMIT = 5 * 1024 * 1024;

const readings = new Map<string, Reading>();

/** Where readings are kept while they wait: inside this installation's own folder. */
function importRoot(): string {
  return path.join(dataRoot, 'sechlims-import');
}

function newFolder(): string {
  fs.mkdirSync(importRoot(), { recursive: true });
  return fs.mkdtempSync(path.join(importRoot(), 'reading-'));
}

function discard(token: string): void {
  const reading = readings.get(token);
  readings.delete(token);
  if (reading) fs.rmSync(reading.folder, { recursive: true, force: true });
}

function sweep(): void {
  const now = Date.now();
  for (const [token, reading] of readings) {
    if (now - reading.readAt > READING_LIFETIME_MS) discard(token);
  }
}

/** Remove what an earlier run of this host left in the import folder. */
export function clearLeftoverReadings(): void {
  const held = new Set([...readings.values()].map(reading => path.basename(reading.folder)));
  let names: string[] = [];
  try { names = fs.readdirSync(importRoot()); } catch { return; }
  for (const name of names) {
    if (!held.has(name)) fs.rmSync(path.join(importRoot(), name), { recursive: true, force: true });
  }
}

function hold(reading: Omit<Reading, 'token' | 'readAt'>): Reading {
  sweep();
  // One reading for each administrator at a time: reading again replaces it.
  for (const [token, held] of readings) if (held.userId === reading.userId) discard(token);
  const token = crypto.randomBytes(16).toString('hex');
  const full: Reading = { ...reading, token, readAt: Date.now() };
  readings.set(token, full);
  return full;
}

function readingFor(token: unknown, userId: number): Reading | null {
  sweep();
  const reading = readings.get(String(token ?? ''));
  return reading && reading.userId === userId ? reading : null;
}

/** Discard a reading without copying from it. */
export function cancelReading(token: unknown, userId: number): void {
  const reading = readingFor(token, userId);
  if (reading) discard(reading.token);
}

/** A reading as the review shows it: the passwords and file paths stay here. */
export function shownReading(reading: Reading) {
  const rank: Record<AccountOutcome, number> = {
    copy: 0, here: 1, suspended: 2, ended: 3, not_clinical: 4, no_grade: 5, unreadable: 6,
  };
  const accounts: FoundAccount[] = reading.accounts
    .map(({ username, fullName, designation, grade, profile, signature, outcome }) =>
      ({ username, fullName, designation, grade, profile, signature, outcome }))
    .sort((a, b) => rank[a.outcome] - rank[b.outcome] || a.fullName.localeCompare(b.fullName));
  return { reading: reading.token, source: reading.source, accounts };
}

/* ------------------------------------------------------- reading SECHLIMS */

const BCRYPT = /^\$2[abxy]\$\d\d\$[./A-Za-z0-9]{53}$/;

const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (iso: string, days: number) =>
  new Date(new Date(`${iso}T00:00:00Z`).getTime() + days * 864e5).toISOString().slice(0, 10);

/** A designation as it will print: one line, of a sane length. */
function oneLine(value: unknown, length = 80): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, length) : null;
}

/** The kind of image a signature file holds, read from its first bytes. */
function imageType(bytes: Buffer): { mime: string; ext: string } | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return { mime: 'image/gif', ext: 'gif' };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/** A stored file name SECHLIMS wrote, and nothing that could reach outside its folder. */
function plainName(value: unknown): string | null {
  const name = String(value ?? '');
  if (!name || name !== path.basename(name) || name.startsWith('.') || /[\\/\0]/.test(name)) return null;
  return name;
}

type SignatureSource = (storedName: string, area: 'uploads' | 'evidence') => Buffer | null;

/**
 * The accounts in a copy of a SECHLIMS database.
 *
 * SECHLIMS has gained columns over its releases, so each is asked for only
 * where the database has it, and a backup from an older release reads as well
 * as one from this release.
 */
function readAccounts(file: string, signatureOf: SignatureSource, folder: string): HeldAccount[] {
  const source = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const columns = (table: string) => new Set(
      (source.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name),
    );
    const users = columns('users');
    const roles = columns('roles');
    if (!['id', 'username', 'password_hash', 'full_name', 'role_id'].every(name => users.has(name)) || !roles.has('name')) {
      throw new Error('That database is not a SECHLIMS database.');
    }
    const staff = columns('staff');
    const files = columns('files');
    const signers = columns('rf_report_signers');
    const positions = columns('positions');
    const assignments = columns('staff_position_assignments');
    const linked = users.has('staff_id') && staff.has('id');
    const adminFlag = roles.has('is_administrator')
      ? 'r.is_administrator'
      : "CASE WHEN r.name = 'System Administrator' THEN 1 ELSE 0 END";

    const people = source.prepare(`SELECT u.id, u.username, u.password_hash AS passwordHash, u.full_name AS fullName,
        ${users.has('is_active') ? 'u.is_active' : '1'} AS active,
        r.name AS roleName, ${adminFlag} AS roleAdmin,
        ${linked ? 'u.staff_id' : 'NULL'} AS staffId
      FROM users u LEFT JOIN roles r ON r.id = u.role_id
      ORDER BY u.id`).all() as Array<{
        id: number; username: unknown; passwordHash: unknown; fullName: unknown; active: unknown;
        roleName: string | null; roleAdmin: unknown; staffId: number | null;
      }>;

    const column = (name: string, as: string) => staff.has(name) ? `s.${name} AS ${as}` : `NULL AS ${as}`;
    const staffRecord = linked ? source.prepare(`SELECT s.full_name AS fullName, ${column('is_active', 'active')},
        ${column('designation', 'designation')}, ${column('job_title', 'jobTitle')}, ${column('cadre', 'cadre')},
        ${column('personnel_category', 'category')}, ${column('appointment_type', 'appointment')},
        ${column('placement_end_date', 'placementEnd')}, ${column('signature_file_id', 'signatureFileId')},
        ${staff.has('primary_role_id') ? 'g.name' : 'NULL'} AS grade
      FROM staff s ${staff.has('primary_role_id') ? 'LEFT JOIN roles g ON g.id = s.primary_role_id' : ''}
      WHERE s.id = ?`) : null;

    // An account with no staff record keeps its designation and signature here, as in TransLis.
    const signerRecord = signers.has('user_id')
      ? source.prepare(`SELECT ${signers.has('designation') ? 'designation' : 'NULL'} AS designation,
          ${signers.has('signature_file_id') ? 'signature_file_id' : 'NULL'} AS signatureFileId
        FROM rf_report_signers WHERE user_id = ?`)
      : null;

    const fileRecord = files.has('stored_name') ? source.prepare(`SELECT original_name AS originalName, stored_name AS storedName,
        ${files.has('storage_area') ? 'storage_area' : "'uploads'"} AS area FROM files WHERE id = ?`) : null;

    // SECHLIMS reads a person's access off the senior post they hold, when the
    // post carries an access profile; a post can make its holder an administrator.
    const postsQuery = linked && positions.has('access_profile_role_id') && assignments.has('staff_id') && assignments.has('position_id')
      ? source.prepare(`SELECT ${adminFlag} AS admin
          FROM staff_position_assignments spa
          JOIN positions p ON p.id = spa.position_id
          JOIN roles r ON r.id = p.access_profile_role_id
          WHERE spa.staff_id = ?
            ${assignments.has('is_active') ? 'AND spa.is_active = 1' : ''}
            ${positions.has('is_active') ? 'AND p.is_active = 1' : ''}
          ORDER BY ${assignments.has('assignment_type') ? "CASE spa.assignment_type WHEN 'primary' THEN 0 ELSE 1 END," : ''} spa.id`)
      : null;

    const here = new Set((getDb().prepare('SELECT LOWER(username) AS name FROM users').all() as Array<{ name: string }>)
      .map(row => row.name));

    let saved = 0;
    return people.map(person => {
      const record = person.staffId != null && staffRecord ? staffRecord.get(person.staffId) as {
        fullName: unknown; active: unknown; designation: unknown; jobTitle: unknown; cadre: unknown;
        category: string | null; appointment: string | null; placementEnd: unknown; signatureFileId: number | null; grade: string | null;
      } | undefined : undefined;
      const signer = !record && signerRecord ? signerRecord.get(person.id) as
        { designation: unknown; signatureFileId: number | null } | undefined : undefined;

      const username = String(person.username ?? '');
      const fullName = oneLine(person.fullName, 200) ?? oneLine(record?.fullName, 200) ?? username;
      const designation = record ? oneLine(record.designation) ?? oneLine(record.jobTitle) : oneLine(signer?.designation);
      const posts = record && postsQuery ? postsQuery.all(person.staffId) as Array<{ admin: unknown }> : [];
      const administrator = Number(person.roleAdmin) === 1 || Number(posts[posts.length - 1]?.admin) === 1;
      const grade = matchPrimaryRole(record?.grade, person.roleName, record?.designation, record?.jobTitle, record?.cadre);
      const profile: Profile | null = administrator ? ADMIN_PROFILE : grade?.bench ? STAFF_PROFILE : null;

      const active = Number(person.active) === 1 && (!record || record.active == null || Number(record.active) === 1);
      const placementEnd = record?.placementEnd ? String(record.placementEnd).slice(0, 10) : '';
      const ended = Boolean(record && /^\d{4}-\d{2}-\d{2}$/.test(placementEnd)
        && isTimeLimited(record.category, record.appointment)
        && plusDays(placementEnd, PLACEMENT_GRACE_DAYS) <= today());
      const hash = String(person.passwordHash ?? '');

      const outcome: AccountOutcome = here.has(username.toLowerCase()) ? 'here'
        : !active ? 'suspended'
          : ended ? 'ended'
            : !profile ? (grade ? 'not_clinical' : 'no_grade')
              : !username || !BCRYPT.test(hash) ? 'unreadable'
                : 'copy';

      const account: HeldAccount = {
        username, fullName, designation,
        grade: administrator ? null : grade?.name ?? null,
        profile,
        signature: 'none',
        outcome,
        passwordHash: hash,
        signatureFile: null, signatureType: null, signatureName: null,
      };

      // A signature is fetched only for an account that will be copied.
      const signatureFileId = record ? record.signatureFileId : signer?.signatureFileId ?? null;
      if (outcome === 'copy' && signatureFileId != null && fileRecord) {
        account.signature = 'unreadable';
        const held = fileRecord.get(signatureFileId) as { originalName: unknown; storedName: unknown; area: unknown } | undefined;
        const stored = plainName(held?.storedName);
        const bytes = stored ? signatureOf(stored, held?.area === 'evidence' ? 'evidence' : 'uploads') : null;
        const type = bytes && bytes.length <= SIGNATURE_LIMIT ? imageType(bytes) : null;
        if (bytes && type) {
          const kept = path.join(folder, `signature-${++saved}.${type.ext}`);
          fs.writeFileSync(kept, bytes);
          account.signature = 'on_file';
          account.signatureFile = kept;
          account.signatureType = type.mime;
          account.signatureName = oneLine(held?.originalName, 120) ?? `signature.${type.ext}`;
        }
      }
      return account;
    });
  } catch (e) {
    const code = String((e as { code?: unknown })?.code ?? '');
    if (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT')) {
      throw new Error('That file is not a SECHLIMS database that can be read.');
    }
    throw e;
  } finally {
    source.close();
  }
}

function removeDatabase(file: string): void {
  for (const ext of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${file}${ext}`, { force: true });
}

/** A file's size and time of change, to tell whether it changed while it was copied. */
function fingerprint(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch { return 'absent'; }
}

/**
 * Copy SECHLIMS's database, and its write-ahead log, into a reading's folder.
 *
 * SECHLIMS may be running and writing as this runs. A copy taken while either
 * file changed is taken again, a few times, before giving up.
 */
async function copyDatabase(sechlims: string, folder: string): Promise<string> {
  const source = path.join(sechlims, SECHLIMS_DATABASE);
  const target = path.join(folder, SECHLIMS_DATABASE);
  const parts = ['', '-wal'];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const before = parts.map(ext => fingerprint(`${source}${ext}`));
    removeDatabase(target);
    for (const [index, ext] of parts.entries()) {
      if (before[index] === 'absent') continue;
      // A read stream rather than a file copy: SQLite holds the file open, and
      // a stream reads it under the sharing SQLite allows.
      await pipeline(fs.createReadStream(`${source}${ext}`), fs.createWriteStream(`${target}${ext}`));
    }
    const after = parts.map(ext => fingerprint(`${source}${ext}`));
    if (before.every((value, index) => value === after[index])) return target;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  removeDatabase(target);
  throw new Error('SECHLIMS kept writing to its database while it was being read. Try again in a moment, or choose a SECHLIMS backup.');
}

/** Read SECHLIMS on this computer. */
export async function readLocal(userId: number): Promise<Reading> {
  const local = localSechlims();
  if (!local.found || !local.folder) {
    throw new Error('SECHLIMS was not found on this computer. Choose a SECHLIMS backup instead.');
  }
  const sechlims = local.folder;
  const folder = newFolder();
  try {
    const file = await copyDatabase(sechlims, folder);
    const accounts = readAccounts(file, (storedName, area) => {
      const image = path.join(sechlims, area, storedName);
      try {
        const stat = fs.statSync(image);
        return stat.isFile() && stat.size <= SIGNATURE_LIMIT ? fs.readFileSync(image) : null;
      } catch { return null; }
    }, folder);
    removeDatabase(file);
    return hold({ folder, userId, source: { kind: 'local', name: sechlims, takenAt: null }, accounts });
  } catch (e) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw e;
  }
}

/** adm-zip is loaded only when a backup is read, as SECHLIMS loads it for a restore. */
async function loadAdmZip(): Promise<any> {
  const mod: any = await import('adm-zip');
  return mod.default ?? mod;
}

/** Read a SECHLIMS backup archive. The archive itself is left for its caller to remove. */
export async function readBackup(zipPath: string, fileName: string, userId: number): Promise<Reading> {
  const AdmZip = await loadAdmZip();
  let zip: any;
  try { zip = new AdmZip(zipPath); } catch { throw new Error('That file is not a readable ZIP archive.'); }
  const database = zip.getEntry(`database/${SECHLIMS_DATABASE}`);
  if (!database || database.isDirectory) {
    throw new Error('That archive is not a SECHLIMS backup: it holds no SECHLIMS database.');
  }
  let takenAt: string | null = null;
  const manifest = zip.getEntry('backup-manifest.json');
  if (manifest) {
    try {
      const stated = JSON.parse(zip.readAsText(manifest)) as { createdAt?: unknown };
      takenAt = typeof stated.createdAt === 'string' && !Number.isNaN(Date.parse(stated.createdAt)) ? stated.createdAt : null;
    } catch { takenAt = null; }
  }
  const folder = newFolder();
  try {
    const file = path.join(folder, SECHLIMS_DATABASE);
    fs.writeFileSync(file, database.getData());
    const accounts = readAccounts(file, (storedName, area) => {
      const entry = zip.getEntry(`${area}/${storedName}`);
      if (!entry || entry.isDirectory || Number(entry.header?.size ?? 0) > SIGNATURE_LIMIT) return null;
      try { return entry.getData() as Buffer; } catch { return null; }
    }, folder);
    removeDatabase(file);
    return hold({
      folder, userId,
      source: { kind: 'backup', name: oneLine(path.basename(fileName), 200) ?? 'SECHLIMS backup', takenAt },
      accounts,
    });
  } catch (e) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw e;
  }
}

/** The backup an administrator chose, received into this installation's import folder. */
const backupUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        fs.mkdirSync(importRoot(), { recursive: true });
        cb(null, importRoot());
      } catch (e) { cb(e as Error, ''); }
    },
    filename: (_req, _file, cb) => cb(null, `upload-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.zip`),
  }),
  // A backup carries every upload and every piece of evidence, as SECHLIMS's own restore allows for.
  limits: { fileSize: 1024 * 1024 * 1024, files: 1 },
});

/** Receive an optional backup, refusing one that is too large in words rather than a stack trace. */
export const receiveBackup: RequestHandler = (req, res, next) => {
  backupUpload.single('file')(req, res, error => {
    if (!error) return next();
    const tooLarge = (error as { code?: string }).code === 'LIMIT_FILE_SIZE';
    res.status(400).json({ error: tooLarge ? 'That backup is larger than 1 GB and was not read.' : 'That backup could not be received.' });
  });
};

/* ---------------------------------------------------------------- copying */

/**
 * Copy the accounts a reading found to copy.
 *
 * Checked again against this installation as it stands now: a username
 * created here since the reading is left as it is.
 */
export function copyAccounts(req: Request, token: unknown): {
  copied: Array<{ username: string; fullName: string; profile: string }>;
  left: number;
} | null {
  const reading = readingFor(token, req.user!.id);
  if (!reading) return null;
  const db = getDb();
  seedTransLis(db);
  const roleId = (name: string) => Number((db.prepare('SELECT id FROM roles WHERE name = ?').get(name) as { id: number }).id);
  const here = new Set((db.prepare('SELECT LOWER(username) AS name FROM users').all() as Array<{ name: string }>)
    .map(row => row.name));
  fs.mkdirSync(uploadRoot, { recursive: true });

  const written: string[] = [];
  const copied: Array<{ id: number; account: HeldAccount; signatureFileId: number | null }> = [];
  try {
    db.transaction(() => {
      for (const account of reading.accounts) {
        if (account.outcome !== 'copy' || !account.profile) continue;
        if (here.has(account.username.toLowerCase())) { account.outcome = 'here'; continue; }
        const created = db.prepare(
          'INSERT INTO users (username, password_hash, full_name, role_id, is_active) VALUES (?, ?, ?, ?, 1)',
        ).run(account.username, account.passwordHash, account.fullName, roleId(account.profile));
        const id = Number(created.lastInsertRowid);
        here.add(account.username.toLowerCase());

        let signatureFileId: number | null = null;
        if (account.signatureFile && account.signatureType) {
          const storedName = safeStoredFilename(path.basename(account.signatureFile));
          const target = path.join(uploadRoot, storedName);
          fs.copyFileSync(account.signatureFile, target);
          written.push(target);
          signatureFileId = Number(db.prepare(
            'INSERT INTO files (original_name, stored_name, mime_type, size_bytes, storage_area, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(account.signatureName ?? storedName, storedName, account.signatureType, fs.statSync(target).size, 'uploads', req.user!.id)
            .lastInsertRowid);
        }
        if (account.designation || signatureFileId !== null) {
          db.prepare(`INSERT INTO rf_report_signers (user_id, designation, signature_file_id, updated_by, updated_at)
              VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(user_id) DO UPDATE SET designation = excluded.designation,
                signature_file_id = excluded.signature_file_id, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
            .run(id, account.designation, signatureFileId, req.user!.id);
        }
        copied.push({ id, account, signatureFileId });
      }
    })();
  } catch (e) {
    for (const file of written) fs.rmSync(file, { force: true });
    throw e;
  }

  for (const { id, account, signatureFileId } of copied) {
    audit(req, {
      action: 'copy_from_sechlims', entity: 'translis_account', entityId: id,
      newValue: {
        username: account.username, fullName: account.fullName, profile: account.profile,
        designation: account.designation, signatureFileId, source: reading.source,
      },
    });
  }
  const left = reading.accounts.length - copied.length;
  discard(reading.token);
  return {
    copied: copied.map(({ account }) => ({ username: account.username, fullName: account.fullName, profile: account.profile! })),
    left,
  };
}
