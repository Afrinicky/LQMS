import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { SYNCABLE_TABLES } from './syncableTables.js';
import { CONFIG_LISTS } from '../../shared/constants/configLists.js';
import { BUILTIN_SOUNDS, DEFAULT_SOUND_FOR_EVENT } from '../../shared/constants/activities.js';
import { DECON_FRAMEWORKS } from '../../shared/constants/routineWork.js';
import { seedCompetencyFrameworks } from './seedCompetency.js';
import { seedOrientationFrameworks } from './seedOrientation.js';
import { seedSupplierEvaluationFrameworks } from './seedSupplierEvaluation.js';
import { backfillSupervisingPosts } from '../services/unitPosts.js';
import {
  PRIMARY_ROLES, matchPrimaryRole, primaryRoleByName, isBenchGradeTitle,
} from '../../shared/constants/roles.js';

// Filesystem layout is sourced from the centralized config module so every path
// is env-configurable (SECH_LIMS_DATA_DIR / SECH_LIMS_DB_PATH) from one place.
export const dataRoot = config.db.dataDir;
export const uploadRoot = path.join(dataRoot, 'uploads');
export const evidenceRoot = path.join(dataRoot, 'evidence');
/**
 * Where backups land by default. A laboratory can point them somewhere else —
 * a second disk, a folder on the hospital server — from the settings screen;
 * see backupFolder() in services/backupService.ts, which every backup path goes
 * through. This stays as the fallback and as the folder that is always created.
 */
export const defaultBackupRoot = path.join(dataRoot, 'backups');
/** @deprecated Read backupFolder() instead, so a configured folder is honoured. */
export const backupRoot = defaultBackupRoot;
export const configRoot = path.join(dataRoot, 'config');
export const dbPath = config.db.sqlitePath;

let db: Database.Database | undefined;

export function ensureDataDirs() {
  for (const dir of [dataRoot, uploadRoot, evidenceRoot, defaultBackupRoot, configRoot]) fs.mkdirSync(dir, { recursive: true });
}

/* ==========================================================================
   The access epoch
   --------------------------------------------------------------------------
   Working out what one person may do means reading the access profile, the
   individual overrides, the position mapping and the module switches, then
   folding four invariants over every key and action — a dozen queries and
   several thousand map entries. A single screen asks that question hundreds of
   times: once per route guard, once per dashboard tile, once for the list of
   modules the sidebar may show. Rebuilding it for each of them is what made
   the dashboards take seconds to appear.

   So the resolver caches the map it builds, and this counter is how it knows
   when to throw it away. Anything the resolver reads bumps it on write.

   The bump is intercepted at the statement rather than called at each write
   site, because a site that forgot to call it would hand somebody a permission
   they no longer have — or withhold one they were just granted — and no test
   would catch it. Here it cannot be forgotten: the statement itself carries
   the tables it touches.
   ========================================================================= */
// `acting_unit_heads` and `sections` are here because standing in for a unit
// head now carries that post's access: appointing somebody, ending the
// appointment, or changing who substantively heads the unit all change what
// somebody may do, and a permission that lags behind the record is not a
// performance problem but a security one.
const ACCESS_INPUT_TABLES = /\b(role_permissions|user_permission_overrides|permissions|positions|staff_position_assignments|system_modules|users|roles|acting_unit_heads|sections)\b/i;
const IS_WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i;
let accessEpochValue = 1;
/** Changes whenever anything the permission resolver reads has been written. */
export function accessEpoch() { return accessEpochValue; }
/** Force every cached access decision to be rebuilt (used when the DB is swapped). */
export function bumpAccessEpoch() { accessEpochValue++; }

function watchAccessInputs(connection: Database.Database) {
  const originalPrepare = connection.prepare.bind(connection);
  const originalExec = connection.exec.bind(connection);
  (connection as { prepare: typeof originalPrepare }).prepare = ((sql: string) => {
    const statement = originalPrepare(sql);
    if (!IS_WRITE.test(sql) || !ACCESS_INPUT_TABLES.test(sql)) return statement;
    const run = statement.run.bind(statement);
    (statement as { run: typeof run }).run = ((...args: unknown[]) => {
      const result = run(...args as Parameters<typeof run>);
      if (result.changes > 0) accessEpochValue++;
      return result;
    }) as typeof run;
    return statement;
  }) as typeof originalPrepare;
  (connection as { exec: typeof originalExec }).exec = ((sql: string) => {
    const result = originalExec(sql);
    if (IS_WRITE.test(sql) && ACCESS_INPUT_TABLES.test(sql)) accessEpochValue++;
    return result;
  }) as typeof originalExec;
}

export function getDb() {
  if (!db) {
    ensureDataDirs();
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    watchAccessInputs(db);
    migrate(db);
  }
  return db;
}

// Close the active SQLite connection and release the file handles so the
// on-disk database file can be safely overwritten (e.g. during a restore).
// The next getDb() call transparently reopens and re-migrates the database.
export function closeDb() {
  if (db) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch { /* checkpoint is best-effort */ }
    try {
      db.close();
    } catch { /* already closed */ }
    db = undefined;
    // A reopened database is a different set of grants until proven otherwise.
    accessEpochValue++;
  }
}

function migrate(database: Database.Database) {
  database.exec(`
CREATE TABLE IF NOT EXISTS roles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT, is_system INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, full_name TEXT NOT NULL, role_id INTEGER NOT NULL REFERENCES roles(id), staff_id INTEGER REFERENCES staff(id), is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS auth_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), token TEXT NOT NULL UNIQUE, device_id TEXT, ip_address TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS permissions (id INTEGER PRIMARY KEY AUTOINCREMENT, module_key TEXT NOT NULL, action TEXT NOT NULL, label TEXT NOT NULL, UNIQUE(module_key, action));
CREATE TABLE IF NOT EXISTS role_permissions (id INTEGER PRIMARY KEY AUTOINCREMENT, role_id INTEGER NOT NULL REFERENCES roles(id), permission_id INTEGER NOT NULL REFERENCES permissions(id), allowed INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'Role default', UNIQUE(role_id, permission_id));
CREATE TABLE IF NOT EXISTS position_permissions (id INTEGER PRIMARY KEY AUTOINCREMENT, position_id INTEGER NOT NULL REFERENCES positions(id), permission_id INTEGER NOT NULL REFERENCES permissions(id), allowed INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'Position default', UNIQUE(position_id, permission_id));
CREATE TABLE IF NOT EXISTS user_permission_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), permission_id INTEGER NOT NULL REFERENCES permissions(id), allowed INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'Manual override', reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, permission_id));
CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY AUTOINCREMENT, device_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'desktop', status TEXT NOT NULL DEFAULT 'pending', paired_user_id INTEGER REFERENCES users(id), last_seen_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS laboratory_profile (id INTEGER PRIMARY KEY CHECK (id = 1), facility_name TEXT NOT NULL, short_name TEXT, host_mode INTEGER NOT NULL DEFAULT 1, host_api_port INTEGER NOT NULL DEFAULT 4317, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS departments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, is_active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sections (id INTEGER PRIMARY KEY AUTOINCREMENT, department_id INTEGER REFERENCES departments(id), name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, UNIQUE(department_id, name));
CREATE TABLE IF NOT EXISTS locations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT, is_active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL UNIQUE, description TEXT, reports_to_position_id INTEGER REFERENCES positions(id), default_section_id INTEGER REFERENCES sections(id), is_active INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS staff (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_no TEXT UNIQUE, full_name TEXT NOT NULL, email TEXT, phone TEXT, section_id INTEGER REFERENCES sections(id), is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS staff_position_assignments (id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER NOT NULL REFERENCES staff(id), position_id INTEGER NOT NULL REFERENCES positions(id), assignment_type TEXT NOT NULL DEFAULT 'primary', starts_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, ends_at TEXT, is_active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS technical_authorizations (id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER REFERENCES staff(id), position_id INTEGER REFERENCES positions(id), module_key TEXT NOT NULL, section_id INTEGER REFERENCES sections(id), level TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at TEXT);
CREATE TABLE IF NOT EXISTS approval_routes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, module_key TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS approval_route_steps (id INTEGER PRIMARY KEY AUTOINCREMENT, route_id INTEGER NOT NULL REFERENCES approval_routes(id), step_order INTEGER NOT NULL, position_id INTEGER REFERENCES positions(id), role_id INTEGER REFERENCES roles(id), action TEXT NOT NULL DEFAULT 'approve');
CREATE TABLE IF NOT EXISTS system_modules (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, label TEXT NOT NULL, path TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, alerts_paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY AUTOINCREMENT, original_name TEXT NOT NULL, stored_name TEXT NOT NULL UNIQUE, mime_type TEXT, size_bytes INTEGER NOT NULL, storage_area TEXT NOT NULL DEFAULT 'uploads', uploaded_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS documents (id INTEGER PRIMARY KEY AUTOINCREMENT, document_code TEXT, title TEXT NOT NULL, document_type TEXT, owner_position_id INTEGER REFERENCES positions(id), status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS document_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id INTEGER NOT NULL REFERENCES documents(id), version_label TEXT NOT NULL, file_id INTEGER REFERENCES files(id), effective_date TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS document_attestations (id INTEGER PRIMARY KEY AUTOINCREMENT, document_version_id INTEGER NOT NULL REFERENCES document_versions(id), staff_id INTEGER NOT NULL REFERENCES staff(id), attested_at TEXT, status TEXT NOT NULL DEFAULT 'pending');
CREATE TABLE IF NOT EXISTS evidence_files (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES files(id), module_key TEXT NOT NULL, record_type TEXT NOT NULL, record_id TEXT NOT NULL, notes TEXT, linked_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS record_links (id INTEGER PRIMARY KEY AUTOINCREMENT, source_module_key TEXT NOT NULL, source_record_type TEXT NOT NULL, source_record_id TEXT NOT NULL, target_module_key TEXT NOT NULL, target_record_type TEXT NOT NULL, target_record_id TEXT NOT NULL, notes TEXT);
CREATE TABLE IF NOT EXISTS equipment_items (id INTEGER PRIMARY KEY AUTOINCREMENT, equipment_number TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT, manufacturer TEXT, model TEXT, serial_number TEXT, location_id INTEGER REFERENCES locations(id), department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), status TEXT NOT NULL DEFAULT 'operational', calibration_due_date TEXT, last_service_date TEXT, next_service_due TEXT, assigned_to_staff_id INTEGER REFERENCES staff(id), created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, contact TEXT, phone TEXT, email TEXT, address TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS inventory_items (id INTEGER PRIMARY KEY AUTOINCREMENT, item_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT, supplier_id INTEGER REFERENCES suppliers(id), location_id INTEGER REFERENCES locations(id), quantity INTEGER NOT NULL DEFAULT 0, unit TEXT, status TEXT NOT NULL DEFAULT 'available', reorder_level INTEGER NOT NULL DEFAULT 0, expiry_date TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS monitoring_records (id INTEGER PRIMARY KEY AUTOINCREMENT, monitoring_number TEXT NOT NULL UNIQUE, parameter TEXT NOT NULL, target_range TEXT, actual_value TEXT, unit TEXT, sample_date TEXT NOT NULL, location_id INTEGER REFERENCES locations(id), department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), status TEXT NOT NULL DEFAULT 'reported', notes TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS safety_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_number TEXT NOT NULL UNIQUE, incident_date TEXT NOT NULL, location_id INTEGER REFERENCES locations(id), department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), reported_by_staff_id INTEGER REFERENCES staff(id), description TEXT NOT NULL, category TEXT, severity TEXT, status TEXT NOT NULL DEFAULT 'open', corrective_action TEXT, reported_to TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS actions (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, module_key TEXT NOT NULL, source_module TEXT, source_record_id TEXT, description TEXT, status TEXT NOT NULL DEFAULT 'Not started', priority TEXT NOT NULL DEFAULT 'normal', assigned_to_staff_id INTEGER REFERENCES staff(id), due_date TEXT, evidence_required INTEGER NOT NULL DEFAULT 0, completion_notes TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS nonconforming_events (id INTEGER PRIMARY KEY AUTOINCREMENT, nc_number TEXT NOT NULL UNIQUE, event_date TEXT NOT NULL, detected_by_staff_id INTEGER REFERENCES staff(id), department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), source_module TEXT, source_record_id TEXT, title TEXT NOT NULL, description TEXT, category TEXT, severity TEXT, impact_level TEXT, immediate_correction TEXT, patient_or_service_impact TEXT, status TEXT NOT NULL DEFAULT 'open', reviewer_staff_id INTEGER REFERENCES staff(id), reviewed_at TEXT, closure_notes TEXT, closed_by_staff_id INTEGER REFERENCES staff(id), closed_at TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS complaints (id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_number TEXT NOT NULL UNIQUE, received_date TEXT NOT NULL, source TEXT, complainant_type TEXT, complainant_name TEXT, contact TEXT, department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), category TEXT, title TEXT NOT NULL, description TEXT, assigned_to_staff_id INTEGER REFERENCES staff(id), acknowledgement_status TEXT NOT NULL DEFAULT 'pending', investigation_summary TEXT, root_cause TEXT, correction TEXT, capa_required INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'new', closure_summary TEXT, closed_by_staff_id INTEGER REFERENCES staff(id), closed_at TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS risks (id INTEGER PRIMARY KEY AUTOINCREMENT, risk_number TEXT NOT NULL UNIQUE, department_id INTEGER REFERENCES departments(id), section_id INTEGER REFERENCES sections(id), risk_area TEXT NOT NULL, risk_description TEXT, cause TEXT, consequence TEXT, existing_controls TEXT, likelihood INTEGER, severity INTEGER, detectability INTEGER, risk_score INTEGER, risk_level TEXT, mitigation_plan TEXT, responsible_staff_id INTEGER REFERENCES staff(id), review_due_date TEXT, residual_likelihood INTEGER, residual_severity INTEGER, residual_detectability INTEGER, residual_score INTEGER, residual_level TEXT, status TEXT NOT NULL DEFAULT 'active', created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS capa_records (id INTEGER PRIMARY KEY AUTOINCREMENT, capa_number TEXT NOT NULL UNIQUE, source_module TEXT, source_record_id TEXT, nc_id INTEGER REFERENCES nonconforming_events(id), complaint_id INTEGER REFERENCES complaints(id), risk_id INTEGER REFERENCES risks(id), title TEXT NOT NULL, problem_summary TEXT, root_cause TEXT, corrective_action TEXT, preventive_action TEXT, responsible_staff_id INTEGER REFERENCES staff(id), due_date TEXT, priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'open', verification_notes TEXT, verified_by_staff_id INTEGER REFERENCES staff(id), verified_at TEXT, effectiveness_required INTEGER NOT NULL DEFAULT 0, effectiveness_due_date TEXT, effectiveness_review_notes TEXT, effectiveness_status TEXT DEFAULT 'pending', closed_by_staff_id INTEGER REFERENCES staff(id), closed_at TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS risk_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, risk_id INTEGER NOT NULL REFERENCES risks(id), review_date TEXT NOT NULL, review_notes TEXT, risk_score INTEGER, risk_level TEXT, next_review_date TEXT, reviewed_by_staff_id INTEGER REFERENCES staff(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS capa_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, capa_id INTEGER NOT NULL REFERENCES capa_records(id), update_date TEXT NOT NULL, update_text TEXT, status TEXT, evidence_file_id INTEGER REFERENCES evidence_files(id), created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), module_key TEXT NOT NULL, title TEXT NOT NULL, message TEXT, status TEXT NOT NULL DEFAULT 'unread', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_user_id INTEGER, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT, old_value TEXT, new_value TEXT, ip_address TEXT, device_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS backup_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT NOT NULL, manifest TEXT NOT NULL, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
-- Every attempt to copy a backup off site, successful or not. "When did the
-- quality record last leave the building" is a question an assessor asks, and a
-- failed upload is part of the answer.
CREATE TABLE IF NOT EXISTS backup_sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name TEXT NOT NULL,
  destination TEXT NOT NULL DEFAULT 'google_drive',
  status TEXT NOT NULL,
  remote_id TEXT,
  size_bytes INTEGER,
  duration_ms INTEGER,
  message TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_backup_sync_file ON backup_sync_log(file_name, status);

-- Where copies of a backup are sent. A laboratory keeps as many as it has: a
-- folder on the hospital server, a bucket on its own MinIO, a cloud provider.
-- Credentials live in the secret column and never leave this machine.
CREATE TABLE IF NOT EXISTS backup_destinations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  last_result TEXT,
  last_attempt_at TEXT,
  last_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, module TEXT, document_type TEXT, source_record_id TEXT, version TEXT, status TEXT NOT NULL DEFAULT 'placeholder', file_path TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT);
CREATE TABLE IF NOT EXISTS dennis_document_chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id INTEGER NOT NULL REFERENCES dennis_documents(id), chunk_text TEXT NOT NULL, chunk_index INTEGER NOT NULL DEFAULT 0, page_number INTEGER, section_heading TEXT, embedding_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), title TEXT, mode TEXT NOT NULL DEFAULT 'offline-placeholder', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL REFERENCES dennis_conversations(id), role TEXT NOT NULL, content TEXT NOT NULL, cited_sources TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), module TEXT, source_record_id TEXT, suggestion_type TEXT, input_text TEXT, dennis_output TEXT NOT NULL, accepted INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_activity_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), module TEXT NOT NULL, action TEXT NOT NULL, dennis_mode TEXT NOT NULL DEFAULT 'offline-placeholder', status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS dennis_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, setting_key TEXT NOT NULL UNIQUE, setting_value TEXT NOT NULL, updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
`);

  // Migration: Add staff_id to users if it doesn't exist
  const tableInfo = database.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  const hasStaffId = tableInfo.some(col => col.name === 'staff_id');
  if (!hasStaffId) {
    database.exec('ALTER TABLE users ADD COLUMN staff_id INTEGER REFERENCES staff(id)');
  }
  const userNames = new Set(tableInfo.map(col => col.name));
  // Set when an administrator requires this person to choose a new password.
  // They sign in with the password they have, and the application will not let
  // them go anywhere until they have replaced it.
  if (!userNames.has('must_change_password')) {
    database.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  }

  // Which role is THE administrator.
  //
  // A handful of capabilities are reserved for an administrator rather than
  // granted through the permission matrix — correcting or removing a quality
  // record that has already been signed, for instance. Those need a definition
  // that does not depend on a role's name, since a laboratory may rename its
  // roles. The flag is set on the seeded System Administrator and can be moved
  // deliberately; `is_system` is a different thing and does not imply it.
  const roleColumns = database.prepare("PRAGMA table_info(roles)").all() as Array<{ name: string }>;
  // Sync log rows written before destinations existed have no destination_id;
  // they were all Google Drive, which is what the backfill says.
  const syncColumns = database.prepare("PRAGMA table_info(backup_sync_log)").all() as Array<{ name: string }>;
  if (syncColumns.length > 0 && !syncColumns.some(c => c.name === 'destination_id')) {
    database.exec('ALTER TABLE backup_sync_log ADD COLUMN destination_id INTEGER REFERENCES backup_destinations(id)');
  }
  // The name is written into the row as well as pointed at, so the history of
  // what was sent where still reads properly after a destination is removed —
  // "sent to Hospital server" is the fact worth keeping, and it must not
  // disappear along with the credentials.
  if (syncColumns.length > 0 && !syncColumns.some(c => c.name === 'destination_name')) {
    database.exec('ALTER TABLE backup_sync_log ADD COLUMN destination_name TEXT');
  }

  if (!roleColumns.some(c => c.name === 'is_administrator')) {
    database.exec('ALTER TABLE roles ADD COLUMN is_administrator INTEGER NOT NULL DEFAULT 0');
    database.exec("UPDATE roles SET is_administrator = 1 WHERE name = 'System Administrator'");
  }

  // ---------------------------------------------------------------------
  // One access model: profiles, and positions mapped onto them
  // ---------------------------------------------------------------------
  // Access used to come from a role AND a position AND a technical
  // authorization, each able only to ADD, so a role set to "no access" was
  // silently re-opened by either of the others and no screen could say what a
  // person could really do.
  //
  // There is now one cohort: the ACCESS PROFILE (a row in `roles`). An
  // organogram position may be mapped to a profile; when it is, that mapping
  // is what applies to the people holding the position. Nothing is combined,
  // so nothing can contradict.
  {
    const positionColumns = database.prepare("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
    if (positionColumns.length > 0 && !positionColumns.some(c => c.name === 'access_profile_role_id')) {
      database.exec('ALTER TABLE positions ADD COLUMN access_profile_role_id INTEGER REFERENCES roles(id)');
    }

    // A position is either an APPOINTED (core) role — the manager, his deputy,
    // the quality, safety, data and customer-service officers, the unit
    // supervisors and anything else the laboratory appoints — or a bench role
    // people are graded into. Only an appointed role carries a deputy, a
    // continuity plan and a place in the leadership list, so the distinction is
    // stored rather than guessed at on each screen. Existing rows are
    // classified once, from their title; after that it is the laboratory's own.
    if (positionColumns.length > 0 && !positionColumns.some(c => c.name === 'is_core')) {
      database.exec('ALTER TABLE positions ADD COLUMN is_core INTEGER NOT NULL DEFAULT 0');
      // The grade pass runs FIRST and the office pass second, because the
      // office word is the post and the grade word beside it is nearly always
      // the discipline the post is over. Run the other way round — as this
      // did — "Phlebotomy Unit Supervisor" matched '%phlebotom%' and was filed
      // as a bench grade, and so was "Internal Auditor", on '%intern%'.
      database.exec(`UPDATE positions SET is_core = 0 WHERE
        title LIKE '%scientist%' OR title LIKE '%technician%' OR title LIKE '%technologist%'
        OR title LIKE '%assistant%' OR title LIKE '%intern%' OR title LIKE '%student%'
        OR title LIKE '%trainee%' OR title LIKE '%phlebotom%' OR title LIKE '%attendant%'
        OR title LIKE '%orderly%' OR title LIKE '%aide%'`);
      database.exec(`UPDATE positions SET is_core = 1 WHERE
        (title LIKE '%manager%' OR title LIKE '%supervisor%' OR title LIKE '%officer%'
        OR title LIKE '%head%' OR title LIKE '%director%' OR title LIKE '%auditor%'
        OR title LIKE '%coordinator%' OR title LIKE '%administrator%')
        AND title NOT LIKE '%house officer%' AND title NOT LIKE '%houseman%'`);
    }

    // Fold whatever a laboratory had configured under the old "Position" tab
    // into a profile of its own, so the configuration is not lost — but leave
    // the position UNMAPPED. Mapping it would change, silently, which profile
    // its holders resolve to. The merged Access Control screen lists every
    // unmapped position so an administrator decides explicitly.
    const hasPositionGrants = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'position_permissions'",
    ).get() as { name: string } | undefined;
    const alreadyFolded = (database.prepare("SELECT value FROM settings WHERE key = 'accessProfilesMigrated'").get() as { value: string } | undefined)?.value;
    if (hasPositionGrants && alreadyFolded !== '1') {
      const granted = database.prepare(`
        SELECT DISTINCT pp.position_id AS positionId, p.title AS title
        FROM position_permissions pp JOIN positions p ON p.id = pp.position_id
        WHERE pp.allowed = 1
      `).all() as Array<{ positionId: number; title: string }>;
      for (const pos of granted) {
        const name = `${pos.title} (from position)`;
        database.prepare("INSERT OR IGNORE INTO roles (name, description, is_system) VALUES (?, ?, 0)")
          .run(name, `Access profile carried over from the ${pos.title} position when access control was unified.`);
        const profile = database.prepare('SELECT id FROM roles WHERE name = ?').get(name) as { id: number } | undefined;
        if (!profile) continue;
        const rows = database.prepare('SELECT permission_id, allowed FROM position_permissions WHERE position_id = ?')
          .all(pos.positionId) as Array<{ permission_id: number; allowed: number }>;
        for (const r of rows) {
          database.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id, allowed, source) VALUES (?, ?, ?, ?)')
            .run(profile.id, r.permission_id, r.allowed, 'Carried over from position');
        }
      }
      database.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('accessProfilesMigrated', '1', CURRENT_TIMESTAMP)").run();
      if (granted.length) {
        database.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, new_value) VALUES (NULL, ?, ?, ?)')
          .run('access_profiles_migrated', 'role_permissions', JSON.stringify({ positionsFolded: granted.map(g => g.title) }));
      }
    }
  }

  // ---------------------------------------------------------------------
  // Password reset requests.
  //
  // There is no email on a LAN Host, so a forgotten password is recovered by
  // asking an administrator, who verifies the person's identity in the room
  // and then approves. The approval IS the security boundary, so the request
  // records where it came from and every decision is audited.
  //
  //   claim_token  held only by the browser that asked; used to poll the
  //                decision. Requests for unknown usernames are stored too, so
  //                the response cannot be used to discover which accounts exist.
  //   reset_token  minted on approval, single use, short lived. It is handed
  //                only to the holder of the matching claim token.
  // ---------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS password_reset_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  requested_username TEXT NOT NULL,
  claim_token TEXT NOT NULL UNIQUE,
  reset_token TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  origin TEXT NOT NULL DEFAULT 'user',
  reason TEXT,
  ip_address TEXT,
  device_id TEXT,
  decided_by_user_id INTEGER REFERENCES users(id),
  decision_note TEXT,
  decided_at TEXT,
  completed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_password_resets_status ON password_reset_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_reset_requests(user_id, status);
`);
  // ---------------------------------------------------------------------
  // Editing a controlled document in Microsoft Word from a browser.
  //
  // The desktop application can hand a file to Word directly and watch it for
  // saves. A browser cannot: it has no path on disk to give, and Word will not
  // send the application's bearer token. So Word is handed a URL instead, and
  // the right to open and save through that URL travels in the URL itself as a
  // single-purpose token — bound to one file, one version, one person, and
  // expiring on its own.
  //
  // Nothing here is a second way in. The token names exactly one file, and the
  // save it authorises lands as a new document version attributed to the person
  // the token was minted for, exactly as a manual upload would.
  // ---------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS office_edit_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  version_id INTEGER NOT NULL REFERENCES document_versions(id),
  file_id INTEGER NOT NULL REFERENCES files(id),
  file_name TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  lock_token TEXT,
  saves INTEGER NOT NULL DEFAULT 0,
  last_saved_at TEXT,
  last_version_id INTEGER REFERENCES document_versions(id),
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_office_sessions_doc ON office_edit_sessions(document_id, version_id);
CREATE INDEX IF NOT EXISTS idx_office_sessions_expiry ON office_edit_sessions(expires_at);
`);
  const actionColumns = database.prepare("PRAGMA table_info(actions)").all() as Array<{ name: string }>;
  const actionNames = new Set(actionColumns.map(col => col.name));
  if (!actionNames.has('source_module')) database.exec('ALTER TABLE actions ADD COLUMN source_module TEXT');
  if (!actionNames.has('source_record_id')) database.exec('ALTER TABLE actions ADD COLUMN source_record_id TEXT');
  if (!actionNames.has('description')) database.exec('ALTER TABLE actions ADD COLUMN description TEXT');
  if (!actionNames.has('evidence_required')) database.exec('ALTER TABLE actions ADD COLUMN evidence_required INTEGER NOT NULL DEFAULT 0');
  if (!actionNames.has('completion_notes')) database.exec('ALTER TABLE actions ADD COLUMN completion_notes TEXT');

  // Phase 3: extend equipment_items with maintenance/calibration scheduling fields
  const equipmentColumns = database.prepare("PRAGMA table_info(equipment_items)").all() as Array<{ name: string }>;
  const equipmentNames = new Set(equipmentColumns.map(col => col.name));
  if (!equipmentNames.has('equipment_type')) database.exec('ALTER TABLE equipment_items ADD COLUMN equipment_type TEXT');
  if (!equipmentNames.has('maintenance_frequency')) database.exec('ALTER TABLE equipment_items ADD COLUMN maintenance_frequency TEXT');
  if (!equipmentNames.has('calibration_frequency')) database.exec('ALTER TABLE equipment_items ADD COLUMN calibration_frequency TEXT');
  if (!equipmentNames.has('next_maintenance_due')) database.exec('ALTER TABLE equipment_items ADD COLUMN next_maintenance_due TEXT');
  if (!equipmentNames.has('next_calibration_due')) database.exec('ALTER TABLE equipment_items ADD COLUMN next_calibration_due TEXT');
  if (!equipmentNames.has('responsible_staff_id')) database.exec('ALTER TABLE equipment_items ADD COLUMN responsible_staff_id INTEGER REFERENCES staff(id)');
  if (!equipmentNames.has('date_received')) database.exec('ALTER TABLE equipment_items ADD COLUMN date_received TEXT');
  if (!equipmentNames.has('date_commissioned')) database.exec('ALTER TABLE equipment_items ADD COLUMN date_commissioned TEXT');
  if (!equipmentNames.has('calibration_required')) database.exec('ALTER TABLE equipment_items ADD COLUMN calibration_required INTEGER NOT NULL DEFAULT 0');
  if (!equipmentNames.has('notes')) database.exec('ALTER TABLE equipment_items ADD COLUMN notes TEXT');
  // Phase 2 upgrade: fuller equipment records (supplier, provenance, service dates, criticality)
  if (!equipmentNames.has('supplier_name')) database.exec('ALTER TABLE equipment_items ADD COLUMN supplier_name TEXT');
  if (!equipmentNames.has('supplier_location')) database.exec('ALTER TABLE equipment_items ADD COLUMN supplier_location TEXT');
  if (!equipmentNames.has('supplier_contact')) database.exec('ALTER TABLE equipment_items ADD COLUMN supplier_contact TEXT');
  if (!equipmentNames.has('country_of_origin')) database.exec('ALTER TABLE equipment_items ADD COLUMN country_of_origin TEXT');
  if (!equipmentNames.has('condition_received')) database.exec('ALTER TABLE equipment_items ADD COLUMN condition_received TEXT');
  if (!equipmentNames.has('date_out_of_service')) database.exec('ALTER TABLE equipment_items ADD COLUMN date_out_of_service TEXT');
  if (!equipmentNames.has('criticality')) database.exec('ALTER TABLE equipment_items ADD COLUMN criticality TEXT');
  // Phase 6+: manufacturer's IFU as a first-class profile attachment.
  if (!equipmentNames.has('ifu_file_id')) database.exec('ALTER TABLE equipment_items ADD COLUMN ifu_file_id INTEGER REFERENCES files(id)');
  // Decommissioning & safe disposal record.
  if (!equipmentNames.has('decommissioned')) database.exec('ALTER TABLE equipment_items ADD COLUMN decommissioned INTEGER NOT NULL DEFAULT 0');
  if (!equipmentNames.has('decommissioned_at')) database.exec('ALTER TABLE equipment_items ADD COLUMN decommissioned_at TEXT');
  if (!equipmentNames.has('decommissioned_by_staff_id')) database.exec('ALTER TABLE equipment_items ADD COLUMN decommissioned_by_staff_id INTEGER REFERENCES staff(id)');
  if (!equipmentNames.has('decommission_reason')) database.exec('ALTER TABLE equipment_items ADD COLUMN decommission_reason TEXT');
  if (!equipmentNames.has('decontamination_confirmed')) database.exec('ALTER TABLE equipment_items ADD COLUMN decontamination_confirmed INTEGER NOT NULL DEFAULT 0');
  if (!equipmentNames.has('decontamination_method')) database.exec('ALTER TABLE equipment_items ADD COLUMN decontamination_method TEXT');
  if (!equipmentNames.has('decontamination_confirmed_by_staff_id')) database.exec('ALTER TABLE equipment_items ADD COLUMN decontamination_confirmed_by_staff_id INTEGER REFERENCES staff(id)');
  if (!equipmentNames.has('disposal_method')) database.exec('ALTER TABLE equipment_items ADD COLUMN disposal_method TEXT');
  if (!equipmentNames.has('disposal_date')) database.exec('ALTER TABLE equipment_items ADD COLUMN disposal_date TEXT');
  if (!equipmentNames.has('disposal_reference')) database.exec('ALTER TABLE equipment_items ADD COLUMN disposal_reference TEXT');
  if (!equipmentNames.has('disposal_evidence_file_id')) database.exec('ALTER TABLE equipment_items ADD COLUMN disposal_evidence_file_id INTEGER REFERENCES files(id)');
  // Equipment quality regime (ISO 15189): 'laboratory' items are the measuring /
  // examination equipment (analysers, pipettes, balances, centrifuges …) that
  // undergo IQC, verification/validation and measurement-uncertainty checks;
  // 'support' items are ancillary equipment (fridges, freezers, incubators, air
  // conditioners, UPS …) whose quality is assured by environmental monitoring,
  // temperature checks and preventive maintenance rather than analytical QC.
  if (!equipmentNames.has('equipment_class')) {
    database.exec("ALTER TABLE equipment_items ADD COLUMN equipment_class TEXT NOT NULL DEFAULT 'laboratory'");
    // Auto-classify existing records: anything that looks like support / ancillary
    // equipment is moved out of the analytical-QC lists so only true laboratory
    // equipment appears for IQC, verification, validation and uncertainty.
    database.exec(`UPDATE equipment_items SET equipment_class = 'support'
      WHERE lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%fridge%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%refrigerat%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%freezer%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%cold room%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%air cond%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%aircon%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '% a/c%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%incubator%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%water bath%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%oven%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%ups%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%generator%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%stabilizer%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%printer%'
         OR lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,'')) LIKE '%computer%'`);
  }

  // The two-value class above answers "does analytical QC apply?" but not
  // "what does this thing owe?" — a pipette needs traceable calibration and no
  // IQC, a fridge needs monitoring and neither. equipment_category carries that
  // distinction (see shared/constants/equipment.ts for the clauses); the legacy
  // class is kept in step with it so nothing that still reads it breaks.
  // Configurable dropdown lists ("picklists"). Display vocabularies the
  // laboratory owns — equipment categories, criticality, condition on receipt —
  // live here so they can be edited in Settings instead of in the source.
  database.exec(`CREATE TABLE IF NOT EXISTS config_options (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list_key TEXT NOT NULL,
    value TEXT NOT NULL,
    label TEXT NOT NULL,
    extra TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    is_system INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT,
    UNIQUE (list_key, value)
  )`);

  if (!equipmentNames.has('equipment_category')) {
    database.exec("ALTER TABLE equipment_items ADD COLUMN equipment_category TEXT");
    const hay = "lower(COALESCE(name,'') || ' ' || COALESCE(category,'') || ' ' || COALESCE(equipment_type,''))";
    // Most specific first: an item matching several patterns takes the earliest.
    database.exec(`UPDATE equipment_items SET equipment_category = CASE
        WHEN ${hay} LIKE '%glucomet%' OR ${hay} LIKE '%point of care%' OR ${hay} LIKE '%poct%' THEN 'poct'
        WHEN ${hay} LIKE '%pipette%' OR ${hay} LIKE '%balance%' OR ${hay} LIKE '%weighing%'
          OR ${hay} LIKE '%thermometer%' OR ${hay} LIKE '%timer%' OR ${hay} LIKE '%ph meter%' THEN 'measuring_device'
        WHEN ${hay} LIKE '%computer%' OR ${hay} LIKE '%laptop%' OR ${hay} LIKE '%server%'
          OR ${hay} LIKE '%printer%' OR ${hay} LIKE '%ups%' OR ${hay} LIKE '%network%' THEN 'it'
        WHEN equipment_class = 'support' THEN 'support'
        ELSE 'analyser' END
      WHERE equipment_category IS NULL`);
  }

  // The archetype carries the behaviour (does IQC/EQA apply?); the category
  // carries the name. For every row written before categories became
  // configurable the two are identical, so the backfill is a straight copy.
  if (!equipmentNames.has('equipment_archetype')) {
    database.exec("ALTER TABLE equipment_items ADD COLUMN equipment_archetype TEXT");
    database.exec("UPDATE equipment_items SET equipment_archetype = equipment_category WHERE equipment_archetype IS NULL");
  }

  // Seed the configurable lists once. Options a laboratory adds later sit
  // alongside these; the built-ins are marked is_system so they can be renamed
  // or deactivated but not deleted out from under the behaviour that needs them.
  {
    const has = database.prepare('SELECT COUNT(*) AS n FROM config_options WHERE list_key = ?');
    const ins = database.prepare('INSERT OR IGNORE INTO config_options (list_key, value, label, extra, sort_order, is_active, is_system) VALUES (?, ?, ?, ?, ?, 1, 1)');
    for (const list of CONFIG_LISTS) {
      if ((has.get(list.key) as { n: number }).n > 0) continue;
      list.seed.forEach((o, i) => ins.run(list.key, o.value, o.label, o.extra ? JSON.stringify(o.extra) : null, i));
    }
  }

  // Phase 3: extend inventory_items
  const inventoryColumns = database.prepare("PRAGMA table_info(inventory_items)").all() as Array<{ name: string }>;
  const inventoryNames = new Set(inventoryColumns.map(col => col.name));
  if (!inventoryNames.has('storage_requirement')) database.exec('ALTER TABLE inventory_items ADD COLUMN storage_requirement TEXT');
  if (!inventoryNames.has('department_id')) database.exec('ALTER TABLE inventory_items ADD COLUMN department_id INTEGER REFERENCES departments(id)');
  if (!inventoryNames.has('section_id')) database.exec('ALTER TABLE inventory_items ADD COLUMN section_id INTEGER REFERENCES sections(id)');
  if (!inventoryNames.has('minimum_stock')) database.exec('ALTER TABLE inventory_items ADD COLUMN minimum_stock INTEGER NOT NULL DEFAULT 0');
  if (!inventoryNames.has('is_active')) database.exec('ALTER TABLE inventory_items ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');

  // Phase 3: extend suppliers
  const supplierColumns = database.prepare("PRAGMA table_info(suppliers)").all() as Array<{ name: string }>;
  const supplierNames = new Set(supplierColumns.map(col => col.name));
  if (!supplierNames.has('contact_person')) database.exec('ALTER TABLE suppliers ADD COLUMN contact_person TEXT');
  if (!supplierNames.has('item_category')) database.exec('ALTER TABLE suppliers ADD COLUMN item_category TEXT');
  if (!supplierNames.has('evaluation_required')) database.exec('ALTER TABLE suppliers ADD COLUMN evaluation_required INTEGER NOT NULL DEFAULT 0');
  if (!supplierNames.has('last_evaluation_date')) database.exec('ALTER TABLE suppliers ADD COLUMN last_evaluation_date TEXT');
  if (!supplierNames.has('next_evaluation_due')) database.exec('ALTER TABLE suppliers ADD COLUMN next_evaluation_due TEXT');

  // Phase 3: extend safety_incidents
  const safetyColumns = database.prepare("PRAGMA table_info(safety_incidents)").all() as Array<{ name: string }>;
  const safetyNames = new Set(safetyColumns.map(col => col.name));
  if (!safetyNames.has('incident_type')) database.exec('ALTER TABLE safety_incidents ADD COLUMN incident_type TEXT');
  if (!safetyNames.has('title')) database.exec('ALTER TABLE safety_incidents ADD COLUMN title TEXT');
  if (!safetyNames.has('immediate_action')) database.exec('ALTER TABLE safety_incidents ADD COLUMN immediate_action TEXT');
  if (!safetyNames.has('persons_involved')) database.exec('ALTER TABLE safety_incidents ADD COLUMN persons_involved TEXT');
  if (!safetyNames.has('nc_id')) database.exec('ALTER TABLE safety_incidents ADD COLUMN nc_id INTEGER REFERENCES nonconforming_events(id)');
  if (!safetyNames.has('capa_id')) database.exec('ALTER TABLE safety_incidents ADD COLUMN capa_id INTEGER REFERENCES capa_records(id)');
  if (!safetyNames.has('closed_by_staff_id')) database.exec('ALTER TABLE safety_incidents ADD COLUMN closed_by_staff_id INTEGER REFERENCES staff(id)');
  if (!safetyNames.has('closed_at')) database.exec('ALTER TABLE safety_incidents ADD COLUMN closed_at TEXT');

  // Phase 3: new tables
  database.exec(`
CREATE TABLE IF NOT EXISTS equipment_maintenance_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  maintenance_date TEXT NOT NULL,
  maintenance_type TEXT NOT NULL,
  performed_by_staff_id INTEGER REFERENCES staff(id),
  findings TEXT,
  action_taken TEXT,
  next_due_date TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  evidence_file_id INTEGER REFERENCES files(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS equipment_breakdowns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  breakdown_date TEXT NOT NULL,
  reported_by_staff_id INTEGER REFERENCES staff(id),
  description TEXT NOT NULL,
  service_impact TEXT,
  immediate_action TEXT,
  equipment_status TEXT,
  repair_action TEXT,
  service_provider TEXT,
  return_to_service_date TEXT,
  verified_by_staff_id INTEGER REFERENCES staff(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
-- Equipment lifecycle: verification/validation, calibration and their editable
-- checklist question bank (Phase 3). No standard clause is hard-coded; the
-- question bank is seeded once with starter prompts the laboratory can edit.
CREATE TABLE IF NOT EXISTS equipment_checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_type TEXT NOT NULL,            -- 'verification_validation' | 'calibration' (extensible)
  prompt TEXT NOT NULL,
  guidance TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS equipment_checklist_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_type TEXT NOT NULL,               -- 'verification' | 'calibration'
  record_id INTEGER NOT NULL,
  item_id INTEGER REFERENCES equipment_checklist_items(id),
  prompt TEXT NOT NULL,                     -- prompt snapshot so later edits don't rewrite history
  response TEXT,                            -- 'yes' | 'no' | 'na'
  notes TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS equipment_verification_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verification_number TEXT NOT NULL UNIQUE,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  verification_type TEXT NOT NULL DEFAULT 'verification',   -- verification | validation
  performed_by_staff_id INTEGER REFERENCES staff(id),
  performed_date TEXT NOT NULL,
  conclusion TEXT,
  outcome TEXT,                             -- pass | conditional | fail
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  review_outcome TEXT,                      -- approved | rejected
  status TEXT NOT NULL DEFAULT 'completed', -- completed | reviewed
  evidence_file_id INTEGER REFERENCES files(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS reference_standards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  standard_type TEXT,                       -- certified_reference_material | reference_instrument | other
  identifier TEXT,
  certificate_number TEXT,
  traceable_to TEXT,
  valid_from TEXT,
  valid_until TEXT,
  custodian_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS equipment_calibration_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  calibration_number TEXT NOT NULL UNIQUE,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  calibration_date TEXT NOT NULL,
  calibration_mode TEXT,                    -- internal | external
  provider TEXT,
  certificate_number TEXT,
  traceability_reference TEXT,
  reference_standard_id INTEGER REFERENCES reference_standards(id),
  result TEXT,                              -- pass | fail | adjusted
  next_due_date TEXT,
  verified_before_use INTEGER,              -- for externally-calibrated items returned to use
  performed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  review_outcome TEXT,                      -- accepted | rejected
  status TEXT NOT NULL DEFAULT 'completed', -- completed | reviewed
  evidence_file_id INTEGER REFERENCES files(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
-- Equipment maintenance/servicing programme (Phase 4): each equipment can carry
-- one or more schedules that generate due/overdue states and roll forward when a
-- maintenance record is logged against them.
CREATE TABLE IF NOT EXISTS equipment_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  schedule_type TEXT NOT NULL DEFAULT 'preventive_maintenance',  -- preventive_maintenance | servicing
  frequency TEXT NOT NULL,                 -- daily | weekly | monthly | quarterly | biannual | annual | custom
  interval_days INTEGER,                    -- used when frequency = custom
  provider_type TEXT,                       -- internal | external
  provider_name TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  section_id INTEGER REFERENCES sections(id),
  task_description TEXT,
  last_done_date TEXT,
  next_due_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
-- Equipment adverse events (Phase 5): reportable incidents with investigation,
-- corrective action, follow-up, retrospective impact and external reporting,
-- linked into the nonconforming events & CAPA module.
CREATE TABLE IF NOT EXISTS equipment_adverse_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adverse_event_number TEXT NOT NULL UNIQUE,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  event_date TEXT NOT NULL,
  reported_by_staff_id INTEGER REFERENCES staff(id),
  event_type TEXT NOT NULL,
  severity TEXT,
  patient_harm TEXT,                        -- actual | potential | none
  description TEXT NOT NULL,
  immediate_action TEXT,
  investigation TEXT,
  investigated_by_staff_id INTEGER REFERENCES staff(id),
  investigation_date TEXT,
  corrective_action TEXT,
  follow_up TEXT,
  follow_up_date TEXT,
  retrospective_impact_required INTEGER NOT NULL DEFAULT 0,
  results_affected INTEGER NOT NULL DEFAULT 0,
  affected_period_from TEXT,
  affected_period_to TEXT,
  retrospective_impact_summary TEXT,
  reported_to_manufacturer INTEGER NOT NULL DEFAULT 0,
  reported_to_authority INTEGER NOT NULL DEFAULT 0,
  report_reference TEXT,
  report_date TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'open',       -- open | under_investigation | action_required | closed
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
-- Staff training & competence on a specific equipment (Phase 6). When competent
-- and authorised, this auto-populates the personnel competency assessment and
-- technical authorization records (linked by id below).
CREATE TABLE IF NOT EXISTS equipment_competencies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  training_date TEXT,
  trainer_staff_id INTEGER REFERENCES staff(id),
  assessment_method TEXT,
  assessment_date TEXT,
  assessor_staff_id INTEGER REFERENCES staff(id),
  outcome TEXT,                             -- competent | competent_with_supervision | not_yet_competent
  authorized INTEGER NOT NULL DEFAULT 0,
  authorization_level TEXT,
  competency_assessment_id INTEGER,
  technical_authorization_id INTEGER,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'recorded',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS monitoring_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  monitoring_type TEXT,
  parameter TEXT NOT NULL,
  unit TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  location_id INTEGER REFERENCES locations(id),
  lower_limit REAL,
  upper_limit REAL,
  warning_lower_limit REAL,
  warning_upper_limit REAL,
  critical_lower_limit REAL,
  critical_upper_limit REAL,
  frequency TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  reviewer_staff_id INTEGER REFERENCES staff(id),
  nc_trigger_enabled INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS monitoring_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitoring_item_id INTEGER NOT NULL REFERENCES monitoring_items(id),
  reading_date TEXT NOT NULL,
  reading_time TEXT,
  value REAL NOT NULL,
  entered_by_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'normal',
  comment TEXT,
  immediate_action TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS inventory_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id),
  batch_number TEXT,
  lot_number TEXT,
  supplier_id INTEGER REFERENCES suppliers(id),
  supplier_name TEXT,
  quantity_received REAL NOT NULL DEFAULT 0,
  quantity_available REAL NOT NULL DEFAULT 0,
  date_received TEXT NOT NULL,
  expiry_date TEXT,
  acceptance_status TEXT NOT NULL DEFAULT 'pending',
  acceptance_checked_by_staff_id INTEGER REFERENCES staff(id),
  acceptance_date TEXT,
  -- The shelf, fridge or store this delivery was put away on. See
  -- storage_locations, created further down this migration.
  storage_location_id INTEGER REFERENCES storage_locations(id),
  status TEXT NOT NULL DEFAULT 'available',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS inventory_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id),
  batch_id INTEGER REFERENCES inventory_batches(id),
  movement_type TEXT NOT NULL,
  quantity REAL NOT NULL,
  movement_date TEXT NOT NULL,
  issued_to_section_id INTEGER REFERENCES sections(id),
  received_by_staff_id INTEGER REFERENCES staff(id),
  reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS supplier_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  evaluation_date TEXT NOT NULL,
  evaluated_by_staff_id INTEGER REFERENCES staff(id),
  rating TEXT,
  findings TEXT,
  action_required TEXT,
  next_evaluation_date TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

  // Phase 4: IQC, EQA, Verification/Validation, Measurement Uncertainty
  database.exec(`
CREATE TABLE IF NOT EXISTS iqc_materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_code TEXT NOT NULL UNIQUE,
  material_name TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_name TEXT NOT NULL,
  analyte TEXT NOT NULL,
  lot_number TEXT NOT NULL,
  manufacturer TEXT,
  expiry_date TEXT,
  storage_condition TEXT,
  target_mean REAL,
  target_sd REAL,
  acceptable_low REAL,
  acceptable_high REAL,
  equipment_id INTEGER REFERENCES equipment_items(id),
  inventory_batch_id INTEGER REFERENCES inventory_batches(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS iqc_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iqc_material_id INTEGER NOT NULL REFERENCES iqc_materials(id),
  run_date TEXT NOT NULL,
  run_time TEXT,
  result_value REAL NOT NULL,
  entered_by_staff_id INTEGER REFERENCES staff(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  inventory_batch_id INTEGER REFERENCES inventory_batches(id),
  status TEXT NOT NULL DEFAULT 'accepted',
  rule_violation TEXT,
  comment TEXT,
  immediate_action TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS iqc_lot_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  old_iqc_material_id INTEGER REFERENCES iqc_materials(id),
  new_iqc_material_id INTEGER REFERENCES iqc_materials(id),
  change_date TEXT NOT NULL,
  reason TEXT,
  verification_summary TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS eqa_programs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  program_code TEXT NOT NULL UNIQUE,
  program_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_area TEXT NOT NULL,
  frequency TEXT,
  contact TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS eqa_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  eqa_program_id INTEGER NOT NULL REFERENCES eqa_programs(id),
  cycle_name TEXT NOT NULL,
  received_date TEXT,
  submission_due_date TEXT,
  submitted_date TEXT,
  result_received_date TEXT,
  performance_status TEXT,
  score TEXT,
  findings TEXT,
  corrective_action_required INTEGER NOT NULL DEFAULT 0,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  responsible_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS eqa_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  eqa_event_id INTEGER NOT NULL REFERENCES eqa_events(id),
  analyte_or_test TEXT NOT NULL,
  reported_result TEXT,
  expected_result TEXT,
  performance TEXT,
  comment TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS method_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verification_number TEXT NOT NULL UNIQUE,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  method_name TEXT NOT NULL,
  test_name TEXT NOT NULL,
  equipment_id INTEGER REFERENCES equipment_items(id),
  verification_type TEXT NOT NULL,
  reason TEXT,
  start_date TEXT,
  completion_date TEXT,
  parameters_assessed TEXT,
  acceptance_criteria TEXT,
  summary TEXT,
  conclusion TEXT,
  status TEXT NOT NULL DEFAULT 'in_progress',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS verification_experiments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verification_id INTEGER NOT NULL REFERENCES method_verifications(id),
  experiment_type TEXT NOT NULL,
  date_performed TEXT,
  sample_count INTEGER,
  results_summary TEXT,
  acceptance_met INTEGER NOT NULL DEFAULT 0,
  evidence_file_id INTEGER REFERENCES files(id),
  performed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS equipment_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id),
  verification_number TEXT NOT NULL UNIQUE,
  verification_type TEXT NOT NULL,
  verification_date TEXT NOT NULL,
  reason TEXT,
  acceptance_criteria TEXT,
  results_summary TEXT,
  conclusion TEXT,
  status TEXT NOT NULL DEFAULT 'in_progress',
  verified_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  evidence_file_id INTEGER REFERENCES files(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS measurement_uncertainty_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mu_number TEXT NOT NULL UNIQUE,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_name TEXT NOT NULL,
  analyte TEXT NOT NULL,
  method_name TEXT,
  equipment_id INTEGER REFERENCES equipment_items(id),
  calculation_date TEXT NOT NULL,
  data_period_start TEXT,
  data_period_end TEXT,
  source_data TEXT,
  mean_value REAL,
  sd_value REAL,
  cv_percent REAL,
  uncertainty_value REAL,
  expanded_uncertainty REAL,
  coverage_factor REAL,
  interpretation TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'draft',
  evidence_file_id INTEGER REFERENCES files(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // -------------------------------------------------------------------
  // IQC, restructured around how control actually works at the bench.
  //
  // The original model was one material = one analyte = one number, which
  // fits a single-analyte chemistry control and nothing else. A full blood
  // count runs one vial and reads eight parameters off it; a hepatitis B
  // surface antigen control is not a number at all, it is "reactive" and the
  // only question is whether it came out reactive. Both are IQC and both have
  // to be recordable without pretending to be the other.
  //
  //   iqc_materials   a LOT of control material: commercial or in-house,
  //                   at a level, for a test, with its control type
  //   iqc_analytes    what is measured on it — one row for a chemistry
  //                   control, eight for an FBC control, one qualitative
  //                   row for HBsAg
  //   iqc_runs        one occasion of running that control
  //   iqc_results     one analyte's reading within a run
  // -------------------------------------------------------------------
  const iqcMaterialColumns = database.prepare("PRAGMA table_info(iqc_materials)").all() as Array<{ name: string }>;
  const iqcMaterialNames = new Set(iqcMaterialColumns.map(c => c.name));
  const addMaterialColumn = (name: string, ddl: string) => {
    if (!iqcMaterialNames.has(name)) database.exec(`ALTER TABLE iqc_materials ADD COLUMN ${ddl}`);
  };
  // 'commercial' | 'in_house'
  addMaterialColumn('source', "source TEXT NOT NULL DEFAULT 'commercial'");
  // 'quantitative' | 'qualitative' | 'semi_quantitative'
  addMaterialColumn('control_type', "control_type TEXT NOT NULL DEFAULT 'quantitative'");
  // Level or designation: "Level 1 (Normal)", "Positive control", "Negative control"
  addMaterialColumn('level_label', 'level_label TEXT');
  addMaterialColumn('unit', 'unit TEXT');
  // How often the control must be run, so the schedule is part of the definition.
  addMaterialColumn('qc_frequency', "qc_frequency TEXT NOT NULL DEFAULT 'each_run'");
  // Which rule set applies: 'westgard_standard' | 'westgard_simple' | 'range_only' | 'match_expected'
  addMaterialColumn('rule_profile', "rule_profile TEXT NOT NULL DEFAULT 'westgard_standard'");
  // In-house preparation provenance (ISO 15189 §7.3.7.2 requires it be documented).
  addMaterialColumn('prepared_by_staff_id', 'prepared_by_staff_id INTEGER REFERENCES staff(id)');
  addMaterialColumn('preparation_date', 'preparation_date TEXT');
  addMaterialColumn('preparation_method', 'preparation_method TEXT');
  addMaterialColumn('base_material', 'base_material TEXT');
  addMaterialColumn('validation_summary', 'validation_summary TEXT');
  addMaterialColumn('stability_period', 'stability_period TEXT');
  addMaterialColumn('open_vial_expiry', 'open_vial_expiry TEXT');
  addMaterialColumn('instructions', 'instructions TEXT');

  database.exec(`
CREATE TABLE IF NOT EXISTS iqc_analytes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iqc_material_id INTEGER NOT NULL REFERENCES iqc_materials(id),
  analyte TEXT NOT NULL,
  unit TEXT,
  -- Quantitative / semi-quantitative
  target_mean REAL,
  target_sd REAL,
  acceptable_low REAL,
  acceptable_high REAL,
  decimal_places INTEGER NOT NULL DEFAULT 2,
  -- Qualitative: what this control must produce to pass
  expected_result TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (iqc_material_id, analyte)
);
CREATE INDEX IF NOT EXISTS idx_iqc_analytes_material ON iqc_analytes(iqc_material_id, display_order);

CREATE TABLE IF NOT EXISTS iqc_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_number TEXT,
  iqc_material_id INTEGER NOT NULL REFERENCES iqc_materials(id),
  run_date TEXT NOT NULL,
  run_time TEXT,
  shift TEXT,
  equipment_id INTEGER REFERENCES equipment_items(id),
  section_id INTEGER REFERENCES sections(id),
  operator_staff_id INTEGER REFERENCES staff(id),
  reagent_lot TEXT,
  -- 'in_control' | 'warning' | 'out_of_control'
  status TEXT NOT NULL DEFAULT 'in_control',
  rule_summary TEXT,
  -- The decision this run drives: may patient results be reported?
  patient_results_released INTEGER,
  release_decision_note TEXT,
  corrective_action TEXT,
  comment TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_iqc_runs_material ON iqc_runs(iqc_material_id, run_date);
CREATE INDEX IF NOT EXISTS idx_iqc_runs_status ON iqc_runs(status, run_date);
`);

  // Link existing results into the run/analyte model. Rows predating this keep
  // working: they simply have no run and no analyte row.
  const iqcResultCols = database.prepare("PRAGMA table_info(iqc_results)").all() as Array<{ name: string }>;
  const iqcResultCol = new Set(iqcResultCols.map(c => c.name));
  if (!iqcResultCol.has('iqc_run_id')) database.exec('ALTER TABLE iqc_results ADD COLUMN iqc_run_id INTEGER REFERENCES iqc_runs(id)');
  if (!iqcResultCol.has('iqc_analyte_id')) database.exec('ALTER TABLE iqc_results ADD COLUMN iqc_analyte_id INTEGER REFERENCES iqc_analytes(id)');
  if (!iqcResultCol.has('qualitative_result')) database.exec('ALTER TABLE iqc_results ADD COLUMN qualitative_result TEXT');
  if (!iqcResultCol.has('expected_result')) database.exec('ALTER TABLE iqc_results ADD COLUMN expected_result TEXT');
  // result_value is NOT NULL in the original schema, which a qualitative
  // reading has nothing to put in. SQLite cannot drop a NOT NULL constraint,
  // so qualitative rows store 0 and carry their meaning in qualitative_result.
  if (!iqcResultCol.has('is_qualitative')) database.exec('ALTER TABLE iqc_results ADD COLUMN is_qualitative INTEGER NOT NULL DEFAULT 0');

  // Phase 4 polish: extend iqc_results with z_score
  const iqcResultColumns = database.prepare("PRAGMA table_info(iqc_results)").all() as Array<{ name: string }>;
  const iqcResultNames = new Set(iqcResultColumns.map(col => col.name));
  if (!iqcResultNames.has('z_score')) database.exec('ALTER TABLE iqc_results ADD COLUMN z_score REAL');

  // Culture & sensitivity controls. A microbiology reference-strain control
  // carries an expected organism identity at the material level, and each of
  // its analytes is an antimicrobial agent with a test method and an expected
  // CLSI interpretive category alongside its zone/MIC QC range.
  const iqcMaterialCols = new Set((database.prepare("PRAGMA table_info(iqc_materials)").all() as Array<{ name: string }>).map(c => c.name));
  if (!iqcMaterialCols.has('expected_organism')) database.exec('ALTER TABLE iqc_materials ADD COLUMN expected_organism TEXT');
  // A C&S control does one of three jobs: identification, susceptibility, or
  // both. Null is read as 'both' for controls defined before this column.
  if (!iqcMaterialCols.has('cs_scope')) database.exec('ALTER TABLE iqc_materials ADD COLUMN cs_scope TEXT');
  const iqcAnalyteCols = new Set((database.prepare("PRAGMA table_info(iqc_analytes)").all() as Array<{ name: string }>).map(c => c.name));
  if (!iqcAnalyteCols.has('ast_method')) database.exec('ALTER TABLE iqc_analytes ADD COLUMN ast_method TEXT');
  if (!iqcAnalyteCols.has('expected_interpretation')) database.exec('ALTER TABLE iqc_analytes ADD COLUMN expected_interpretation TEXT');
  const iqcRunCols = new Set((database.prepare("PRAGMA table_info(iqc_runs)").all() as Array<{ name: string }>).map(c => c.name));
  if (!iqcRunCols.has('observed_organism')) database.exec('ALTER TABLE iqc_runs ADD COLUMN observed_organism TEXT');
  const iqcResultObsCols = new Set((database.prepare("PRAGMA table_info(iqc_results)").all() as Array<{ name: string }>).map(c => c.name));
  if (!iqcResultObsCols.has('interpretation_result')) database.exec('ALTER TABLE iqc_results ADD COLUMN interpretation_result TEXT');

  // EQA extended for microbiology. A reported line can be a plain analyte, an
  // organism identification, or a susceptibility category for one agent, so the
  // result carries its kind and (for susceptibility) the antimicrobial named.
  const eqaResultCols = new Set((database.prepare("PRAGMA table_info(eqa_results)").all() as Array<{ name: string }>).map(c => c.name));
  if (!eqaResultCols.has('result_kind')) database.exec('ALTER TABLE eqa_results ADD COLUMN result_kind TEXT');
  if (!eqaResultCols.has('antimicrobial')) database.exec('ALTER TABLE eqa_results ADD COLUMN antimicrobial TEXT');

  // Phase 5: Blood Bank Quality & Inventory Handover
  database.exec(`
CREATE TABLE IF NOT EXISTS blood_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unit_number TEXT NOT NULL UNIQUE,
  batch_number TEXT,
  blood_group TEXT NOT NULL,
  component_type TEXT NOT NULL,
  donor_type TEXT,
  collection_date TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  screening_hbsag TEXT,
  screening_hcv TEXT,
  screening_syphilis TEXT,
  screening_hiv TEXT,
  screening_status TEXT,
  current_status TEXT NOT NULL DEFAULT 'available',
  location_id INTEGER REFERENCES locations(id),
  refrigerator_monitoring_item_id INTEGER REFERENCES monitoring_items(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS blood_bank_handovers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  handover_number TEXT NOT NULL UNIQUE,
  handover_date TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  outgoing_staff_id INTEGER REFERENCES staff(id),
  incoming_staff_id INTEGER REFERENCES staff(id),
  blood_bank_unit_head_id INTEGER REFERENCES staff(id),
  total_units_available INTEGER NOT NULL DEFAULT 0,
  total_units_expiring_soon INTEGER NOT NULL DEFAULT 0,
  total_units_expired INTEGER NOT NULL DEFAULT 0,
  total_donations INTEGER NOT NULL DEFAULT 0,
  family_donor_count INTEGER NOT NULL DEFAULT 0,
  voluntary_donor_count INTEGER NOT NULL DEFAULT 0,
  commercial_paid_donor_count INTEGER NOT NULL DEFAULT 0,
  outside_campaign_donor_count INTEGER NOT NULL DEFAULT 0,
  total_transfusions INTEGER NOT NULL DEFAULT 0,
  total_discards INTEGER NOT NULL DEFAULT 0,
  donor_reactions_count INTEGER NOT NULL DEFAULT 0,
  transfusion_reactions_count INTEGER NOT NULL DEFAULT 0,
  issues_noted TEXT,
  outgoing_staff_signed_at TEXT,
  incoming_staff_signed_at TEXT,
  unit_head_reviewed_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS blood_handover_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  handover_id INTEGER NOT NULL REFERENCES blood_bank_handovers(id),
  blood_unit_id INTEGER REFERENCES blood_units(id),
  unit_number TEXT,
  batch_number TEXT,
  blood_group TEXT,
  component_type TEXT,
  collection_date TEXT,
  expiry_date TEXT,
  screening_hbsag TEXT,
  screening_hcv TEXT,
  screening_syphilis TEXT,
  screening_hiv TEXT,
  screening_status TEXT,
  unit_status_at_handover TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS blood_donation_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_number TEXT,
  campaign_date TEXT NOT NULL,
  location TEXT NOT NULL,
  organizer TEXT,
  total_screened INTEGER NOT NULL DEFAULT 0,
  total_collected INTEGER NOT NULL DEFAULT 0,
  family_donor_count INTEGER NOT NULL DEFAULT 0,
  voluntary_donor_count INTEGER NOT NULL DEFAULT 0,
  commercial_paid_donor_count INTEGER NOT NULL DEFAULT 0,
  rejected_or_deferred_count INTEGER NOT NULL DEFAULT 0,
  remarks TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS blood_donation_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  summary_date TEXT NOT NULL,
  handover_id INTEGER REFERENCES blood_bank_handovers(id),
  donor_type TEXT,
  number_screened INTEGER NOT NULL DEFAULT 0,
  number_accepted INTEGER NOT NULL DEFAULT 0,
  number_deferred INTEGER NOT NULL DEFAULT 0,
  number_collected INTEGER NOT NULL DEFAULT 0,
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS blood_transfusion_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  summary_date TEXT NOT NULL,
  handover_id INTEGER REFERENCES blood_bank_handovers(id),
  blood_group TEXT,
  component_type TEXT,
  number_transfused INTEGER NOT NULL DEFAULT 0,
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS blood_adverse_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_number TEXT NOT NULL UNIQUE,
  event_date TEXT NOT NULL,
  event_type TEXT NOT NULL,
  related_unit_id INTEGER REFERENCES blood_units(id),
  blood_group TEXT,
  donor_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  location_id INTEGER REFERENCES locations(id),
  reported_by_staff_id INTEGER REFERENCES staff(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  immediate_action TEXT,
  severity TEXT,
  outcome TEXT,
  investigation_summary TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  safety_incident_id INTEGER REFERENCES safety_incidents(id),
  status TEXT NOT NULL DEFAULT 'open',
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS blood_discards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discard_date TEXT NOT NULL,
  blood_unit_id INTEGER REFERENCES blood_units(id),
  unit_number TEXT,
  blood_group TEXT,
  component_type TEXT,
  reason TEXT NOT NULL,
  authorized_by_staff_id INTEGER REFERENCES staff(id),
  discarded_by_staff_id INTEGER REFERENCES staff(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

  // Phase 6: Monthly Reports & LHIMS Archive
  database.exec(`
CREATE TABLE IF NOT EXISTS lhims_import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_number TEXT NOT NULL UNIQUE,
  report_month INTEGER NOT NULL,
  report_year INTEGER NOT NULL,
  import_type TEXT NOT NULL,
  source_file_id INTEGER REFERENCES files(id),
  original_filename TEXT,
  file_hash TEXT,
  imported_by_staff_id INTEGER REFERENCES staff(id),
  imported_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  total_rows INTEGER NOT NULL DEFAULT 0,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  exception_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS lhims_import_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_batch_id INTEGER NOT NULL REFERENCES lhims_import_batches(id),
  row_number INTEGER,
  patient_type TEXT,
  request_date TEXT,
  sample_date TEXT,
  result_date TEXT,
  patient_id TEXT,
  patient_age TEXT,
  patient_sex TEXT,
  department_name TEXT,
  section_name TEXT,
  test_name TEXT,
  parameter_name TEXT,
  result_value TEXT,
  unit TEXT,
  sample_type TEXT,
  organism TEXT,
  antibiotic TEXT,
  susceptibility TEXT,
  raw_json TEXT,
  mapping_status TEXT NOT NULL DEFAULT 'unprocessed',
  exception_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS report_mapping_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mapping_name TEXT NOT NULL,
  source_pattern TEXT NOT NULL,
  source_field TEXT NOT NULL DEFAULT 'test_name',
  report_type TEXT NOT NULL,
  report_section TEXT NOT NULL,
  report_row TEXT NOT NULL,
  counting_rule TEXT NOT NULL DEFAULT 'count_rows',
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS monthly_report_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_number TEXT NOT NULL UNIQUE,
  report_month INTEGER NOT NULL,
  report_year INTEGER NOT NULL,
  report_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  generated_from_import_batch_ids TEXT,
  generated_by_staff_id INTEGER REFERENCES staff(id),
  generated_at TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  exception_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  final_file_id INTEGER REFERENCES files(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS monthly_report_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monthly_report_batch_id INTEGER NOT NULL REFERENCES monthly_report_batches(id),
  report_section TEXT NOT NULL,
  report_row TEXT NOT NULL,
  category TEXT,
  value_text TEXT,
  value_number REAL,
  source_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS monthly_report_exceptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_batch_id INTEGER NOT NULL REFERENCES lhims_import_batches(id),
  import_row_id INTEGER REFERENCES lhims_import_rows(id),
  exception_type TEXT NOT NULL,
  exception_message TEXT,
  suggested_mapping_rule_id INTEGER REFERENCES report_mapping_rules(id),
  status TEXT NOT NULL DEFAULT 'open',
  resolution_notes TEXT,
  resolved_by_staff_id INTEGER REFERENCES staff(id),
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS tat_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_batch_id INTEGER NOT NULL REFERENCES lhims_import_batches(id),
  request_id TEXT,
  patient_type TEXT,
  test_name TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  request_time TEXT,
  sample_received_time TEXT,
  verification_time TEXT,
  dispatch_time TEXT,
  tat_minutes INTEGER,
  target_minutes INTEGER,
  status TEXT,
  exception_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

  const tatColumns = database.prepare("PRAGMA table_info(tat_records)").all() as Array<{ name: string }>;
  const tatNames = new Set(tatColumns.map(col => col.name));
  if (!tatNames.has('section_name')) database.exec('ALTER TABLE tat_records ADD COLUMN section_name TEXT');
  if (!tatNames.has('department_name')) database.exec('ALTER TABLE tat_records ADD COLUMN department_name TEXT');

  // Phase 7: Document Control, Staff Declarations, Training, Competency, Duty Rosters
  const documentColumns = database.prepare("PRAGMA table_info(documents)").all() as Array<{ name: string }>;
  const documentNames = new Set(documentColumns.map(col => col.name));
  if (!documentNames.has('department_id')) database.exec('ALTER TABLE documents ADD COLUMN department_id INTEGER REFERENCES departments(id)');
  if (!documentNames.has('section_id')) database.exec('ALTER TABLE documents ADD COLUMN section_id INTEGER REFERENCES sections(id)');
  if (!documentNames.has('owner_staff_id')) database.exec('ALTER TABLE documents ADD COLUMN owner_staff_id INTEGER REFERENCES staff(id)');
  if (!documentNames.has('current_version_id')) database.exec('ALTER TABLE documents ADD COLUMN current_version_id INTEGER REFERENCES document_versions(id)');
  if (!documentNames.has('review_frequency_months')) database.exec('ALTER TABLE documents ADD COLUMN review_frequency_months INTEGER');
  if (!documentNames.has('next_review_date')) database.exec('ALTER TABLE documents ADD COLUMN next_review_date TEXT');
  if (!documentNames.has('access_level')) database.exec("ALTER TABLE documents ADD COLUMN access_level TEXT DEFAULT 'internal'");
  if (!documentNames.has('is_controlled')) database.exec('ALTER TABLE documents ADD COLUMN is_controlled INTEGER NOT NULL DEFAULT 1');
  if (!documentNames.has('created_by')) database.exec('ALTER TABLE documents ADD COLUMN created_by INTEGER REFERENCES users(id)');
  if (!documentNames.has('obsolete_reason')) database.exec('ALTER TABLE documents ADD COLUMN obsolete_reason TEXT');

  const versionColumns = database.prepare("PRAGMA table_info(document_versions)").all() as Array<{ name: string }>;
  const versionNames = new Set(versionColumns.map(col => col.name));
  if (!versionNames.has('version_number')) database.exec('ALTER TABLE document_versions ADD COLUMN version_number TEXT');
  if (!versionNames.has('revision_summary')) database.exec('ALTER TABLE document_versions ADD COLUMN revision_summary TEXT');
  if (!versionNames.has('prepared_by_staff_id')) database.exec('ALTER TABLE document_versions ADD COLUMN prepared_by_staff_id INTEGER REFERENCES staff(id)');
  if (!versionNames.has('reviewed_by_staff_id')) database.exec('ALTER TABLE document_versions ADD COLUMN reviewed_by_staff_id INTEGER REFERENCES staff(id)');
  if (!versionNames.has('approved_by_staff_id')) database.exec('ALTER TABLE document_versions ADD COLUMN approved_by_staff_id INTEGER REFERENCES staff(id)');
  if (!versionNames.has('review_date')) database.exec('ALTER TABLE document_versions ADD COLUMN review_date TEXT');
  if (!versionNames.has('obsolete_date')) database.exec('ALTER TABLE document_versions ADD COLUMN obsolete_date TEXT');
  if (!versionNames.has('obsolete_reason')) database.exec('ALTER TABLE document_versions ADD COLUMN obsolete_reason TEXT');
  if (!versionNames.has('approved_at')) database.exec('ALTER TABLE document_versions ADD COLUMN approved_at TEXT');
  if (!versionNames.has('created_by')) database.exec('ALTER TABLE document_versions ADD COLUMN created_by INTEGER REFERENCES users(id)');

  const attestationColumns = database.prepare("PRAGMA table_info(document_attestations)").all() as Array<{ name: string }>;
  const attestationNames = new Set(attestationColumns.map(col => col.name));
  if (!attestationNames.has('document_id')) database.exec('ALTER TABLE document_attestations ADD COLUMN document_id INTEGER REFERENCES documents(id)');
  if (!attestationNames.has('assigned_by_staff_id')) database.exec('ALTER TABLE document_attestations ADD COLUMN assigned_by_staff_id INTEGER REFERENCES staff(id)');
  if (!attestationNames.has('assigned_at')) database.exec('ALTER TABLE document_attestations ADD COLUMN assigned_at TEXT');
  if (!attestationNames.has('due_date')) database.exec('ALTER TABLE document_attestations ADD COLUMN due_date TEXT');
  if (!attestationNames.has('signature_file_id')) database.exec('ALTER TABLE document_attestations ADD COLUMN signature_file_id INTEGER REFERENCES files(id)');
  if (!attestationNames.has('notes')) database.exec('ALTER TABLE document_attestations ADD COLUMN notes TEXT');

  const authColumns = database.prepare("PRAGMA table_info(technical_authorizations)").all() as Array<{ name: string }>;
  const authNames = new Set(authColumns.map(col => col.name));
  if (!authNames.has('competency_assessment_id')) database.exec('ALTER TABLE technical_authorizations ADD COLUMN competency_assessment_id INTEGER');
  if (!authNames.has('created_by')) database.exec('ALTER TABLE technical_authorizations ADD COLUMN created_by INTEGER REFERENCES users(id)');
  if (!authNames.has('notes')) database.exec('ALTER TABLE technical_authorizations ADD COLUMN notes TEXT');

  database.exec(`
CREATE TABLE IF NOT EXISTS document_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  document_version_id INTEGER REFERENCES document_versions(id),
  review_date TEXT NOT NULL,
  review_outcome TEXT NOT NULL,
  review_notes TEXT,
  next_review_date TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  action_required INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS document_print_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  document_version_id INTEGER REFERENCES document_versions(id),
  printed_by_staff_id INTEGER REFERENCES staff(id),
  print_date TEXT NOT NULL,
  print_purpose TEXT,
  controlled_copy INTEGER NOT NULL DEFAULT 0,
  copy_number TEXT,
  watermark TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS document_distribution (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  document_version_id INTEGER REFERENCES document_versions(id),
  target_type TEXT NOT NULL,
  target_staff_id INTEGER REFERENCES staff(id),
  target_position_id INTEGER REFERENCES positions(id),
  target_section_id INTEGER REFERENCES sections(id),
  assigned_by_staff_id INTEGER REFERENCES staff(id),
  assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS staff_declarations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  declaration_number TEXT NOT NULL UNIQUE,
  declaration_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  document_id INTEGER REFERENCES documents(id),
  document_version_id INTEGER REFERENCES document_versions(id),
  staff_id INTEGER REFERENCES staff(id),
  signed_at TEXT,
  signature_file_id INTEGER REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'pending',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS training_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  training_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  training_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  trainer_staff_id INTEGER REFERENCES staff(id),
  training_date TEXT NOT NULL,
  start_time TEXT,
  end_time TEXT,
  location TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'planned',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS training_attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  training_event_id INTEGER NOT NULL REFERENCES training_events(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  attendance_status TEXT NOT NULL DEFAULT 'invited',
  signed_at TEXT,
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(training_event_id, staff_id)
);
CREATE TABLE IF NOT EXISTS competency_assessments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  competency_number TEXT NOT NULL UNIQUE,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  activity TEXT NOT NULL,
  assessment_method TEXT NOT NULL,
  assessor_staff_id INTEGER REFERENCES staff(id),
  assessment_date TEXT NOT NULL,
  outcome TEXT,
  findings TEXT,
  retraining_required INTEGER NOT NULL DEFAULT 0,
  next_assessment_due TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  authorization_recommendation TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS staff_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  document_type TEXT NOT NULL,
  title TEXT NOT NULL,
  file_id INTEGER REFERENCES files(id),
  issue_date TEXT,
  expiry_date TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending',
  verified_by_staff_id INTEGER REFERENCES staff(id),
  verified_at TEXT,
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS duty_rosters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roster_number TEXT NOT NULL UNIQUE,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  roster_start_date TEXT NOT NULL,
  roster_end_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  prepared_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS duty_roster_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roster_id INTEGER NOT NULL REFERENCES duty_rosters(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  duty_date TEXT NOT NULL,
  shift_name TEXT,
  start_time TEXT,
  end_time TEXT,
  duty_role TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

  // Phase 8: Internal Assessments, Meetings, Management Review, Quality Indicators, Continual Improvement
  database.exec(`
CREATE TABLE IF NOT EXISTS assessment_programs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  program_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  assessment_type TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  planned_start_date TEXT NOT NULL,
  planned_end_date TEXT,
  lead_assessor_staff_id INTEGER REFERENCES staff(id),
  scope TEXT,
  objectives TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assessment_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_number TEXT NOT NULL UNIQUE,
  assessment_program_id INTEGER NOT NULL REFERENCES assessment_programs(id),
  finding_date TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  finding_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence_summary TEXT,
  severity TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_number TEXT NOT NULL UNIQUE,
  meeting_type TEXT NOT NULL,
  title TEXT NOT NULL,
  meeting_date TEXT NOT NULL,
  start_time TEXT,
  end_time TEXT,
  location TEXT,
  chair_staff_id INTEGER REFERENCES staff(id),
  secretary_staff_id INTEGER REFERENCES staff(id),
  agenda TEXT,
  minutes TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS meeting_attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL REFERENCES meetings(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  attendance_status TEXT NOT NULL DEFAULT 'invited',
  signed_at TEXT,
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(meeting_id, staff_id)
);
CREATE TABLE IF NOT EXISTS meeting_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL REFERENCES meetings(id),
  action_id INTEGER NOT NULL REFERENCES actions(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(meeting_id, action_id)
);
CREATE TABLE IF NOT EXISTS management_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_period_start TEXT NOT NULL,
  review_period_end TEXT NOT NULL,
  review_date TEXT NOT NULL,
  chair_staff_id INTEGER REFERENCES staff(id),
  secretary_staff_id INTEGER REFERENCES staff(id),
  summary TEXT,
  conclusions TEXT,
  decisions TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS management_review_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  management_review_id INTEGER NOT NULL REFERENCES management_reviews(id),
  input_area TEXT NOT NULL,
  source_module TEXT,
  source_record_id TEXT,
  summary TEXT,
  issues TEXT,
  actions_required TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS quality_indicators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  indicator_code TEXT NOT NULL UNIQUE,
  indicator_name TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  description TEXT,
  numerator_definition TEXT,
  denominator_definition TEXT,
  target_value REAL,
  warning_threshold REAL,
  critical_threshold REAL,
  frequency TEXT NOT NULL,
  responsible_staff_id INTEGER REFERENCES staff(id),
  reviewer_staff_id INTEGER REFERENCES staff(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS quality_indicator_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  indicator_id INTEGER NOT NULL REFERENCES quality_indicators(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  numerator_value REAL,
  denominator_value REAL,
  calculated_value REAL,
  interpretation TEXT,
  status TEXT NOT NULL DEFAULT 'pending_review',
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS improvement_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  source_module TEXT,
  source_record_id TEXT,
  improvement_area TEXT NOT NULL,
  aim_statement TEXT NOT NULL,
  baseline_measure TEXT,
  target_measure TEXT,
  start_date TEXT,
  expected_completion_date TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'planned',
  outcome_summary TEXT,
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS improvement_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES improvement_projects(id),
  update_date TEXT NOT NULL,
  update_text TEXT,
  progress_status TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS assessment_checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_code TEXT,
  checklist_name TEXT NOT NULL,
  checklist_type TEXT NOT NULL,
  description TEXT,
  source_name TEXT,
  version_label TEXT,
  effective_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_editable INTEGER NOT NULL DEFAULT 1,
  marking_enabled INTEGER NOT NULL DEFAULT 0,
  total_possible_marks REAL,
  internal_threshold_label TEXT,
  internal_pass_mark REAL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assessment_checklist_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_id INTEGER NOT NULL REFERENCES assessment_checklists(id),
  section_code TEXT,
  section_title TEXT NOT NULL,
  section_description TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  section_possible_marks REAL,
  section_weight REAL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assessment_checklist_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_id INTEGER NOT NULL REFERENCES assessment_checklists(id),
  section_id INTEGER REFERENCES assessment_checklist_sections(id),
  question_code TEXT,
  question_text TEXT NOT NULL,
  guidance TEXT,
  expected_evidence TEXT,
  response_type TEXT NOT NULL DEFAULT 'met_partial_not_met',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_required INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  max_marks REAL,
  weight REAL,
  scoring_guidance TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assessment_selected_checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_program_id INTEGER NOT NULL REFERENCES assessment_programs(id),
  checklist_id INTEGER NOT NULL REFERENCES assessment_checklists(id),
  selection_mode TEXT NOT NULL,
  selected_by_staff_id INTEGER REFERENCES staff(id),
  selected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notes TEXT,
  marking_enabled_at_selection INTEGER NOT NULL DEFAULT 0,
  total_possible_marks_at_selection REAL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(assessment_program_id, checklist_id)
);
CREATE TABLE IF NOT EXISTS assessment_selected_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_program_id INTEGER NOT NULL REFERENCES assessment_programs(id),
  checklist_id INTEGER NOT NULL REFERENCES assessment_checklists(id),
  section_id INTEGER REFERENCES assessment_checklist_sections(id),
  question_id INTEGER NOT NULL REFERENCES assessment_checklist_questions(id),
  included INTEGER NOT NULL DEFAULT 1,
  planned_for_review INTEGER NOT NULL DEFAULT 1,
  question_text_at_selection TEXT,
  section_title_at_selection TEXT,
  max_marks_at_selection REAL,
  weight_at_selection REAL,
  scoring_guidance_at_selection TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(assessment_program_id, question_id)
);
CREATE TABLE IF NOT EXISTS assessment_question_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_program_id INTEGER NOT NULL REFERENCES assessment_programs(id),
  checklist_id INTEGER NOT NULL REFERENCES assessment_checklists(id),
  section_id INTEGER REFERENCES assessment_checklist_sections(id),
  question_id INTEGER NOT NULL REFERENCES assessment_checklist_questions(id),
  response TEXT NOT NULL,
  evidence_summary TEXT,
  finding_required INTEGER NOT NULL DEFAULT 0,
  finding_id INTEGER REFERENCES assessment_findings(id),
  marks_awarded REAL,
  max_marks_at_assessment REAL,
  score_comment TEXT,
  assessed_by_staff_id INTEGER REFERENCES staff(id),
  assessed_at TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(assessment_program_id, question_id)
);
CREATE TABLE IF NOT EXISTS assessment_question_response_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  response_id INTEGER NOT NULL REFERENCES assessment_question_responses(id),
  assessment_program_id INTEGER NOT NULL,
  question_id INTEGER NOT NULL,
  response TEXT,
  evidence_summary TEXT,
  finding_required INTEGER,
  marks_awarded REAL,
  max_marks_at_assessment REAL,
  score_comment TEXT,
  notes TEXT,
  snapshot_by_staff_id INTEGER REFERENCES staff(id),
  snapshot_by_user_id INTEGER REFERENCES users(id),
  snapshot_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS customer_stakeholders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stakeholder_number TEXT NOT NULL UNIQUE,
  stakeholder_name TEXT NOT NULL,
  stakeholder_type TEXT NOT NULL,
  organisation TEXT,
  contact_person TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS service_agreements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agreement_number TEXT NOT NULL UNIQUE,
  stakeholder_id INTEGER NOT NULL REFERENCES customer_stakeholders(id),
  agreement_title TEXT NOT NULL,
  service_scope TEXT NOT NULL,
  start_date TEXT,
  end_date TEXT,
  review_due_date TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  agreed_turnaround TEXT,
  reporting_format TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  attached_file_id INTEGER REFERENCES files(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS customer_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_number TEXT NOT NULL UNIQUE,
  feedback_date TEXT NOT NULL,
  feedback_type TEXT NOT NULL,
  source_channel TEXT,
  stakeholder_id INTEGER REFERENCES customer_stakeholders(id),
  contact_name TEXT,
  contact_detail TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  urgency TEXT,
  sentiment TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  assigned_to_staff_id INTEGER REFERENCES staff(id),
  acknowledgement_sent_at TEXT,
  follow_up_due_date TEXT,
  resolution_summary TEXT,
  complaint_id INTEGER REFERENCES complaints(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS satisfaction_surveys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  survey_number TEXT NOT NULL UNIQUE,
  survey_title TEXT NOT NULL,
  survey_type TEXT NOT NULL,
  description TEXT,
  audience TEXT,
  period_start TEXT,
  period_end TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS satisfaction_survey_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  survey_id INTEGER NOT NULL REFERENCES satisfaction_surveys(id),
  question_code TEXT,
  question_text TEXT NOT NULL,
  question_type TEXT NOT NULL,
  scale_min INTEGER,
  scale_max INTEGER,
  options_text TEXT,
  is_required INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS satisfaction_survey_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  survey_id INTEGER NOT NULL REFERENCES satisfaction_surveys(id),
  response_date TEXT NOT NULL,
  source_channel TEXT,
  stakeholder_id INTEGER REFERENCES customer_stakeholders(id),
  respondent_name TEXT,
  respondent_role TEXT,
  notes TEXT,
  overall_comment TEXT,
  feedback_id INTEGER REFERENCES customer_feedback(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS satisfaction_survey_answer_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  response_id INTEGER NOT NULL REFERENCES satisfaction_survey_responses(id),
  question_id INTEGER NOT NULL REFERENCES satisfaction_survey_questions(id),
  answer_text TEXT,
  answer_number REAL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(response_id, question_id)
);
CREATE TABLE IF NOT EXISTS customer_communication_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_number TEXT NOT NULL UNIQUE,
  communication_date TEXT NOT NULL,
  communication_type TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'outbound',
  channel TEXT,
  subject TEXT NOT NULL,
  message_summary TEXT NOT NULL,
  stakeholder_id INTEGER REFERENCES customer_stakeholders(id),
  feedback_id INTEGER REFERENCES customer_feedback(id),
  contact_name TEXT,
  contact_detail TEXT,
  staff_id INTEGER REFERENCES staff(id),
  attached_file_id INTEGER REFERENCES files(id),
  follow_up_due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS customer_focus_import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_number TEXT NOT NULL UNIQUE,
  import_type TEXT NOT NULL,
  source_file_id INTEGER REFERENCES files(id),
  original_filename TEXT,
  imported_by_staff_id INTEGER REFERENCES staff(id),
  imported_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  total_rows INTEGER NOT NULL DEFAULT 0,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  exception_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS customer_focus_import_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_batch_id INTEGER NOT NULL REFERENCES customer_focus_import_batches(id),
  row_number INTEGER,
  raw_json TEXT,
  mapped_target TEXT,
  mapped_target_id INTEGER,
  status TEXT NOT NULL DEFAULT 'unprocessed',
  exception_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS poct_sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_code TEXT,
  site_name TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  location_id INTEGER REFERENCES locations(id),
  service_area TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  contact_person TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code TEXT,
  site_id INTEGER NOT NULL REFERENCES poct_sites(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  device_name TEXT NOT NULL,
  device_type TEXT NOT NULL,
  manufacturer TEXT,
  model TEXT,
  serial_number TEXT,
  test_menu_summary TEXT,
  installation_date TEXT,
  last_service_date TEXT,
  next_service_due TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_code TEXT,
  test_name TEXT NOT NULL,
  sample_type TEXT,
  result_unit TEXT,
  method_summary TEXT,
  device_type TEXT,
  clinical_area TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_operator_authorizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  authorization_number TEXT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  site_id INTEGER REFERENCES poct_sites(id),
  device_id INTEGER REFERENCES poct_devices(id),
  test_id INTEGER REFERENCES poct_tests(id),
  competency_assessment_id INTEGER REFERENCES competency_assessments(id),
  authorization_level TEXT NOT NULL,
  authorized_by_staff_id INTEGER REFERENCES staff(id),
  authorized_date TEXT,
  expiry_date TEXT,
  restrictions TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_reagent_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lot_number TEXT NOT NULL,
  reagent_name TEXT NOT NULL,
  device_id INTEGER REFERENCES poct_devices(id),
  test_id INTEGER REFERENCES poct_tests(id),
  manufacturer TEXT,
  received_date TEXT,
  opened_date TEXT,
  expiry_date TEXT NOT NULL,
  storage_condition TEXT,
  inventory_batch_id INTEGER REFERENCES inventory_batches(id),
  status TEXT NOT NULL DEFAULT 'in_use',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_qc_materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_code TEXT,
  material_name TEXT NOT NULL,
  device_id INTEGER REFERENCES poct_devices(id),
  test_id INTEGER REFERENCES poct_tests(id),
  lot_number TEXT,
  manufacturer TEXT,
  expiry_date TEXT,
  target_value REAL,
  acceptable_low REAL,
  acceptable_high REAL,
  iqc_material_id INTEGER REFERENCES iqc_materials(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_qc_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qc_number TEXT NOT NULL UNIQUE,
  site_id INTEGER REFERENCES poct_sites(id),
  device_id INTEGER NOT NULL REFERENCES poct_devices(id),
  test_id INTEGER NOT NULL REFERENCES poct_tests(id),
  qc_material_id INTEGER REFERENCES poct_qc_materials(id),
  reagent_lot_id INTEGER REFERENCES poct_reagent_lots(id),
  qc_date TEXT NOT NULL,
  qc_time TEXT,
  result_value REAL,
  expected_result TEXT,
  interpretation TEXT,
  performed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  immediate_action TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'pending_review',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_eqa_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_number TEXT NOT NULL UNIQUE,
  site_id INTEGER REFERENCES poct_sites(id),
  device_id INTEGER REFERENCES poct_devices(id),
  test_id INTEGER NOT NULL REFERENCES poct_tests(id),
  eqa_program_id INTEGER REFERENCES eqa_programs(id),
  cycle_name TEXT NOT NULL,
  received_date TEXT,
  due_date TEXT,
  submitted_date TEXT,
  result_received_date TEXT,
  performance_status TEXT,
  findings TEXT,
  corrective_action_required INTEGER NOT NULL DEFAULT 0,
  responsible_staff_id INTEGER REFERENCES staff(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_maintenance_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintenance_number TEXT NOT NULL UNIQUE,
  site_id INTEGER REFERENCES poct_sites(id),
  device_id INTEGER NOT NULL REFERENCES poct_devices(id),
  maintenance_date TEXT NOT NULL,
  maintenance_type TEXT NOT NULL,
  description TEXT,
  performed_by_staff_id INTEGER REFERENCES staff(id),
  outcome TEXT,
  next_due_date TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS poct_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_number TEXT NOT NULL UNIQUE,
  incident_date TEXT NOT NULL,
  site_id INTEGER REFERENCES poct_sites(id),
  device_id INTEGER REFERENCES poct_devices(id),
  test_id INTEGER REFERENCES poct_tests(id),
  reported_by_staff_id INTEGER REFERENCES staff(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  immediate_action TEXT,
  severity TEXT NOT NULL,
  outcome TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'open',
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS notification_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_code TEXT,
  rule_name TEXT NOT NULL,
  module_key TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  due_field TEXT,
  reminder_days_before INTEGER,
  escalation_days_after INTEGER,
  target_role_key TEXT,
  target_position_id INTEGER REFERENCES positions(id),
  target_staff_id INTEGER REFERENCES staff(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS notification_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER NOT NULL REFERENCES notifications(id),
  event_type TEXT NOT NULL,
  event_note TEXT,
  actor_staff_id INTEGER REFERENCES staff(id),
  actor_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS review_calendar_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  calendar_number TEXT,
  module_key TEXT NOT NULL,
  record_type TEXT,
  record_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  due_date TEXT NOT NULL,
  item_type TEXT NOT NULL,
  responsible_staff_id INTEGER REFERENCES staff(id),
  responsible_position_id INTEGER REFERENCES positions(id),
  status TEXT NOT NULL DEFAULT 'pending',
  completed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS user_task_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_number TEXT,
  title TEXT NOT NULL,
  description TEXT,
  module_key TEXT,
  record_type TEXT,
  record_id TEXT,
  assigned_to_staff_id INTEGER REFERENCES staff(id),
  assigned_to_user_id INTEGER REFERENCES users(id),
  priority TEXT NOT NULL DEFAULT 'normal',
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  completed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS notification_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  staff_id INTEGER REFERENCES staff(id),
  module_key TEXT,
  in_app_enabled INTEGER NOT NULL DEFAULT 1,
  digest_enabled INTEGER NOT NULL DEFAULT 0,
  email_enabled INTEGER NOT NULL DEFAULT 0,
  sms_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(user_id, module_key)
);
CREATE TABLE IF NOT EXISTS poct_monthly_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_month INTEGER NOT NULL,
  review_year INTEGER NOT NULL,
  site_id INTEGER REFERENCES poct_sites(id),
  summary TEXT,
  qc_summary TEXT,
  eqa_summary TEXT,
  operator_authorization_summary TEXT,
  device_issue_summary TEXT,
  incidents_summary TEXT,
  actions_required TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  const notificationColumns = database.prepare("PRAGMA table_info(notifications)").all() as Array<{ name: string }>;
  const notificationNames = new Set(notificationColumns.map(c => c.name));
  if (!notificationNames.has('notification_number')) database.exec('ALTER TABLE notifications ADD COLUMN notification_number TEXT');
  if (!notificationNames.has('record_type')) database.exec('ALTER TABLE notifications ADD COLUMN record_type TEXT');
  if (!notificationNames.has('record_id')) database.exec('ALTER TABLE notifications ADD COLUMN record_id TEXT');
  if (!notificationNames.has('severity')) database.exec("ALTER TABLE notifications ADD COLUMN severity TEXT NOT NULL DEFAULT 'info'");
  if (!notificationNames.has('notification_type')) database.exec("ALTER TABLE notifications ADD COLUMN notification_type TEXT NOT NULL DEFAULT 'system_notice'");
  if (!notificationNames.has('due_date')) database.exec('ALTER TABLE notifications ADD COLUMN due_date TEXT');
  if (!notificationNames.has('assigned_to_staff_id')) database.exec('ALTER TABLE notifications ADD COLUMN assigned_to_staff_id INTEGER REFERENCES staff(id)');
  if (!notificationNames.has('assigned_to_user_id')) database.exec('ALTER TABLE notifications ADD COLUMN assigned_to_user_id INTEGER REFERENCES users(id)');
  if (!notificationNames.has('source_rule_id')) database.exec('ALTER TABLE notifications ADD COLUMN source_rule_id INTEGER REFERENCES notification_rules(id)');
  if (!notificationNames.has('acknowledged_by_staff_id')) database.exec('ALTER TABLE notifications ADD COLUMN acknowledged_by_staff_id INTEGER REFERENCES staff(id)');
  if (!notificationNames.has('acknowledged_at')) database.exec('ALTER TABLE notifications ADD COLUMN acknowledged_at TEXT');
  if (!notificationNames.has('resolved_by_staff_id')) database.exec('ALTER TABLE notifications ADD COLUMN resolved_by_staff_id INTEGER REFERENCES staff(id)');
  if (!notificationNames.has('resolved_at')) database.exec('ALTER TABLE notifications ADD COLUMN resolved_at TEXT');
  if (!notificationNames.has('created_by')) database.exec('ALTER TABLE notifications ADD COLUMN created_by INTEGER REFERENCES users(id)');
  if (!notificationNames.has('updated_at')) database.exec('ALTER TABLE notifications ADD COLUMN updated_at TEXT');

  database.exec(`
CREATE TABLE IF NOT EXISTS report_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_code TEXT,
  template_name TEXT NOT NULL,
  template_type TEXT NOT NULL,
  module_key TEXT,
  description TEXT,
  output_format TEXT NOT NULL DEFAULT 'html',
  template_config_json TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS report_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_number TEXT NOT NULL UNIQUE,
  report_template_id INTEGER REFERENCES report_templates(id),
  report_title TEXT NOT NULL,
  module_key TEXT NOT NULL,
  date_from TEXT,
  date_to TEXT,
  requested_by_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'draft',
  filter_json TEXT,
  summary TEXT,
  generated_file_id INTEGER REFERENCES files(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS report_exports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  export_number TEXT NOT NULL UNIQUE,
  report_request_id INTEGER NOT NULL REFERENCES report_requests(id),
  export_format TEXT NOT NULL,
  file_id INTEGER REFERENCES files(id),
  exported_by_staff_id INTEGER REFERENCES staff(id),
  exported_at TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS print_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  print_number TEXT NOT NULL UNIQUE,
  module_key TEXT,
  record_type TEXT,
  record_id TEXT,
  print_title TEXT NOT NULL,
  print_purpose TEXT NOT NULL,
  printed_by_staff_id INTEGER REFERENCES staff(id),
  printed_at TEXT,
  controlled_copy INTEGER NOT NULL DEFAULT 0,
  copy_number TEXT,
  watermark TEXT,
  status TEXT NOT NULL DEFAULT 'logged',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS evidence_packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pack_number TEXT NOT NULL UNIQUE,
  pack_title TEXT NOT NULL,
  pack_purpose TEXT NOT NULL,
  date_from TEXT,
  date_to TEXT,
  prepared_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  notes TEXT,
  generated_file_id INTEGER REFERENCES files(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS evidence_pack_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evidence_pack_id INTEGER NOT NULL REFERENCES evidence_packs(id),
  module_key TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  item_title TEXT NOT NULL,
  item_summary TEXT,
  file_id INTEGER REFERENCES files(id),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS record_retention_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_code TEXT,
  rule_name TEXT NOT NULL,
  module_key TEXT NOT NULL,
  record_type TEXT NOT NULL,
  retention_period_months INTEGER NOT NULL,
  archive_action TEXT NOT NULL DEFAULT 'flag_for_review',
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS record_retention_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_date TEXT NOT NULL,
  module_key TEXT,
  record_type TEXT,
  records_reviewed INTEGER NOT NULL DEFAULT 0,
  records_due_for_archive INTEGER NOT NULL DEFAULT 0,
  records_archived INTEGER NOT NULL DEFAULT 0,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'draft',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_trail_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_date TEXT NOT NULL,
  date_from TEXT NOT NULL,
  date_to TEXT NOT NULL,
  module_key TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  unusual_activity_noted INTEGER NOT NULL DEFAULT 0,
  findings_summary TEXT,
  action_required INTEGER NOT NULL DEFAULT 0,
  action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS backup_restore_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_number TEXT NOT NULL UNIQUE,
  check_date TEXT NOT NULL,
  check_type TEXT NOT NULL,
  backup_location TEXT,
  backup_file_name TEXT,
  backup_status TEXT,
  restore_test_status TEXT,
  checked_by_staff_id INTEGER REFERENCES staff(id),
  findings TEXT,
  action_required INTEGER NOT NULL DEFAULT 0,
  action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS data_integrity_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_number TEXT NOT NULL UNIQUE,
  check_date TEXT NOT NULL,
  check_type TEXT NOT NULL,
  module_key TEXT,
  records_checked INTEGER NOT NULL DEFAULT 0,
  issues_found INTEGER NOT NULL DEFAULT 0,
  findings_summary TEXT,
  action_required INTEGER NOT NULL DEFAULT 0,
  action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'draft',
  checked_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS lab_test_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_code TEXT UNIQUE,
  test_name TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  sample_type TEXT,
  container_type TEXT,
  minimum_volume TEXT,
  method_name TEXT,
  method_summary TEXT,
  equipment_id INTEGER REFERENCES equipment_items(id),
  tat_target_minutes INTEGER,
  reportable_range TEXT,
  reference_interval_summary TEXT,
  critical_result_applicable INTEGER NOT NULL DEFAULT 0,
  document_id INTEGER REFERENCES documents(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS specimen_acceptance_criteria (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  criteria_code TEXT,
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  sample_type TEXT NOT NULL,
  container_type TEXT,
  acceptance_criteria TEXT NOT NULL,
  rejection_criteria TEXT,
  transport_condition TEXT,
  stability_summary TEXT,
  document_id INTEGER REFERENCES documents(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS specimen_rejection_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rejection_number TEXT NOT NULL UNIQUE,
  rejection_date TEXT NOT NULL,
  request_reference TEXT,
  patient_reference TEXT,
  patient_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  test_name TEXT,
  sample_type TEXT,
  rejection_reason TEXT NOT NULL,
  rejected_by_staff_id INTEGER REFERENCES staff(id),
  communicated_to TEXT,
  communication_date TEXT,
  immediate_action TEXT,
  repeat_sample_requested INTEGER NOT NULL DEFAULT 0,
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS critical_result_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_code TEXT,
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  analyte_name TEXT NOT NULL,
  unit TEXT,
  low_critical_value REAL,
  high_critical_value REAL,
  notification_timeframe_minutes INTEGER,
  escalation_instruction TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS critical_result_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_number TEXT NOT NULL UNIQUE,
  event_date TEXT NOT NULL,
  event_time TEXT NOT NULL,
  request_reference TEXT,
  patient_reference TEXT,
  patient_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  analyte_name TEXT NOT NULL,
  result_value TEXT NOT NULL,
  unit TEXT,
  critical_rule_id INTEGER REFERENCES critical_result_rules(id),
  notified_to TEXT,
  notification_method TEXT,
  notified_by_staff_id INTEGER REFERENCES staff(id),
  notification_time TEXT,
  read_back_confirmed INTEGER NOT NULL DEFAULT 0,
  acknowledgement_status TEXT NOT NULL DEFAULT 'pending',
  escalation_required INTEGER NOT NULL DEFAULT 0,
  escalation_notes TEXT,
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'pending_notification',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS referral_laboratories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referral_lab_code TEXT,
  referral_lab_name TEXT NOT NULL,
  contact_person TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  service_scope TEXT,
  accreditation_or_approval_note TEXT,
  agreement_document_id INTEGER REFERENCES documents(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS referral_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referral_lab_id INTEGER NOT NULL REFERENCES referral_laboratories(id),
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  referral_test_name TEXT NOT NULL,
  sample_requirement TEXT,
  expected_tat_days INTEGER,
  transport_condition TEXT,
  cost_note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS referral_sendouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sendout_number TEXT NOT NULL UNIQUE,
  sendout_date TEXT NOT NULL,
  referral_lab_id INTEGER NOT NULL REFERENCES referral_laboratories(id),
  referral_test_id INTEGER REFERENCES referral_tests(id),
  request_reference TEXT,
  patient_reference TEXT,
  patient_type TEXT,
  sample_type TEXT,
  courier_or_transport TEXT,
  expected_return_date TEXT,
  result_received_date TEXT,
  result_summary TEXT,
  issue_noted TEXT,
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'sent',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS report_amendment_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amendment_number TEXT NOT NULL UNIQUE,
  amendment_date TEXT NOT NULL,
  request_reference TEXT,
  patient_reference TEXT,
  patient_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  reason_for_amendment TEXT NOT NULL,
  original_report_summary TEXT,
  amended_report_summary TEXT,
  authorized_by_staff_id INTEGER REFERENCES staff(id),
  communicated_to TEXT,
  communication_date TEXT,
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS process_review_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_period_start TEXT NOT NULL,
  review_period_end TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  rejection_summary TEXT,
  critical_result_summary TEXT,
  referral_testing_summary TEXT,
  report_amendment_summary TEXT,
  tat_summary TEXT,
  issues_identified TEXT,
  actions_required TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS information_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_code TEXT,
  asset_name TEXT NOT NULL,
  asset_type TEXT NOT NULL,
  owner_staff_id INTEGER REFERENCES staff(id),
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  description TEXT,
  data_category TEXT,
  confidentiality_level TEXT,
  storage_location TEXT,
  backup_method TEXT,
  retention_rule_id INTEGER REFERENCES record_retention_rules(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS information_systems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  system_code TEXT,
  system_name TEXT NOT NULL,
  system_type TEXT NOT NULL,
  vendor_or_owner TEXT,
  purpose TEXT,
  data_handled TEXT,
  hosting_location TEXT,
  access_method TEXT,
  backup_responsibility TEXT,
  support_contact TEXT,
  criticality TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS system_access_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  system_id INTEGER NOT NULL REFERENCES information_systems(id),
  review_date TEXT NOT NULL,
  review_period_start TEXT,
  review_period_end TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  users_reviewed INTEGER NOT NULL DEFAULT 0,
  access_issues_found INTEGER NOT NULL DEFAULT 0,
  inactive_accounts_found INTEGER NOT NULL DEFAULT 0,
  excessive_access_found INTEGER NOT NULL DEFAULT 0,
  actions_required TEXT,
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS system_access_review_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  access_review_id INTEGER NOT NULL REFERENCES system_access_reviews(id),
  staff_id INTEGER REFERENCES staff(id),
  user_id INTEGER REFERENCES users(id),
  system_role TEXT,
  access_status TEXT,
  review_decision TEXT,
  review_notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS information_security_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_number TEXT NOT NULL UNIQUE,
  incident_date TEXT NOT NULL,
  incident_type TEXT NOT NULL,
  system_id INTEGER REFERENCES information_systems(id),
  asset_id INTEGER REFERENCES information_assets(id),
  reported_by_staff_id INTEGER REFERENCES staff(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  immediate_action TEXT,
  severity TEXT NOT NULL DEFAULT 'medium',
  confidentiality_impact TEXT,
  data_loss_suspected INTEGER NOT NULL DEFAULT 0,
  investigation_summary TEXT,
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_capa_id INTEGER REFERENCES capa_records(id),
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'open',
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS data_correction_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_number TEXT NOT NULL UNIQUE,
  request_date TEXT NOT NULL,
  system_id INTEGER REFERENCES information_systems(id),
  module_key TEXT,
  record_type TEXT,
  record_reference TEXT,
  requested_by_staff_id INTEGER REFERENCES staff(id),
  correction_reason TEXT NOT NULL,
  original_value_summary TEXT,
  requested_correction_summary TEXT NOT NULL,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  correction_completed_at TEXT,
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'submitted',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS system_change_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  change_number TEXT NOT NULL UNIQUE,
  request_date TEXT NOT NULL,
  system_id INTEGER REFERENCES information_systems(id),
  change_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  reason TEXT NOT NULL,
  risk_level TEXT,
  requested_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  implementation_date TEXT,
  validation_required INTEGER NOT NULL DEFAULT 0,
  validation_summary TEXT,
  rollback_plan TEXT,
  linked_action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'submitted',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS software_release_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_number TEXT NOT NULL UNIQUE,
  system_id INTEGER NOT NULL REFERENCES information_systems(id),
  version_label TEXT NOT NULL,
  release_date TEXT NOT NULL,
  release_summary TEXT,
  changes_included TEXT,
  testing_summary TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  deployed_by_staff_id INTEGER REFERENCES staff(id),
  deployment_notes TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS system_validation_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  validation_number TEXT NOT NULL UNIQUE,
  system_id INTEGER NOT NULL REFERENCES information_systems(id),
  validation_date TEXT NOT NULL,
  validation_type TEXT NOT NULL,
  scope TEXT,
  test_summary TEXT,
  deviations_found TEXT,
  outcome TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  evidence_file_id INTEGER REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'planned',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS system_downtime_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  downtime_number TEXT NOT NULL UNIQUE,
  system_id INTEGER NOT NULL REFERENCES information_systems(id),
  downtime_start TEXT NOT NULL,
  downtime_end TEXT,
  duration_minutes INTEGER,
  downtime_type TEXT,
  affected_services TEXT NOT NULL,
  impact_summary TEXT,
  workaround_used TEXT,
  reported_by_staff_id INTEGER REFERENCES staff(id),
  resolved_by_staff_id INTEGER REFERENCES staff(id),
  linked_action_id INTEGER REFERENCES actions(id),
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS information_management_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  review_period_start TEXT NOT NULL,
  review_period_end TEXT NOT NULL,
  review_date TEXT NOT NULL,
  information_assets_summary TEXT,
  access_review_summary TEXT,
  security_incident_summary TEXT,
  change_request_summary TEXT,
  downtime_summary TEXT,
  validation_summary TEXT,
  data_integrity_summary TEXT,
  issues_identified TEXT,
  actions_required TEXT,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // Section/Unit Configuration: extend sections with a profile and add a per-unit
  // service catalogue. The unit's test menu, equipment and inventory reuse the
  // existing section-scoped tables (lab_test_catalog, equipment_items,
  // inventory_items) so configuration here stays interconnected with the
  // Process Management, Equipment and Supplier & Inventory modules.
  const sectionColumns = database.prepare("PRAGMA table_info(sections)").all() as Array<{ name: string }>;
  const sectionNames = new Set(sectionColumns.map(col => col.name));
  if (!sectionNames.has('code')) database.exec('ALTER TABLE sections ADD COLUMN code TEXT');
  if (!sectionNames.has('description')) database.exec('ALTER TABLE sections ADD COLUMN description TEXT');
  if (!sectionNames.has('service_summary')) database.exec('ALTER TABLE sections ADD COLUMN service_summary TEXT');
  if (!sectionNames.has('operating_hours')) database.exec('ALTER TABLE sections ADD COLUMN operating_hours TEXT');
  if (!sectionNames.has('head_staff_id')) database.exec('ALTER TABLE sections ADD COLUMN head_staff_id INTEGER REFERENCES staff(id)');

  // Test catalogue: panels/profiles and how a test is performed. A panel is a
  // catalogue row grouping component tests (parent_test_id points back to it);
  // automation records whether an analyser is used, and equipment_id (already
  // present) links the analyser where one is. Placed here, after lab_test_catalog
  // is created, so the ALTERs run against an existing table.
  const testCatCols = new Set((database.prepare("PRAGMA table_info(lab_test_catalog)").all() as Array<{ name: string }>).map(c => c.name));
  if (!testCatCols.has('is_panel')) database.exec('ALTER TABLE lab_test_catalog ADD COLUMN is_panel INTEGER NOT NULL DEFAULT 0');
  if (!testCatCols.has('parent_test_id')) database.exec('ALTER TABLE lab_test_catalog ADD COLUMN parent_test_id INTEGER REFERENCES lab_test_catalog(id)');
  if (!testCatCols.has('automation')) database.exec('ALTER TABLE lab_test_catalog ADD COLUMN automation TEXT');

  database.exec(`
CREATE TABLE IF NOT EXISTS section_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  name TEXT NOT NULL,
  category TEXT,
  is_offered INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // People & Access: structured staff name parts (used by the staff Excel
  // import/export) alongside the canonical full_name.
  const staffColumns = database.prepare("PRAGMA table_info(staff)").all() as Array<{ name: string }>;
  const staffColNames = new Set(staffColumns.map(col => col.name));
  if (!staffColNames.has('first_name')) database.exec('ALTER TABLE staff ADD COLUMN first_name TEXT');
  if (!staffColNames.has('surname')) database.exec('ALTER TABLE staff ADD COLUMN surname TEXT');
  if (!staffColNames.has('other_names')) database.exec('ALTER TABLE staff ADD COLUMN other_names TEXT');

  // Master Personnel Register fields (identity, HR):
  // professional registration, qualifications, appointment and contact details.
  const addStaffCol = (name: string, ddl: string) => { if (!staffColNames.has(name)) database.exec(`ALTER TABLE staff ADD COLUMN ${ddl}`); };
  addStaffCol('middle_name', 'middle_name TEXT');
  addStaffCol('initials', 'initials TEXT');
  addStaffCol('date_of_birth', 'date_of_birth TEXT');
  addStaffCol('gender', 'gender TEXT');
  addStaffCol('designation', 'designation TEXT');
  addStaffCol('job_title', 'job_title TEXT');
  addStaffCol('professional_regulator', 'professional_regulator TEXT');
  addStaffCol('professional_licence', 'professional_licence TEXT');
  addStaffCol('licence_expiry_date', 'licence_expiry_date TEXT');
  addStaffCol('qualifications', 'qualifications TEXT');
  addStaffCol('unit', 'unit TEXT');
  addStaffCol('personnel_category', 'personnel_category TEXT');
  addStaffCol('appointment_type', 'appointment_type TEXT');
  addStaffCol('appointment_date', 'appointment_date TEXT');
  addStaffCol('national_id_type', 'national_id_type TEXT');
  addStaffCol('national_id_number', 'national_id_number TEXT');
  addStaffCol('emergency_contact', 'emergency_contact TEXT');
  addStaffCol('staff_file_location', 'staff_file_location TEXT');
  // Cadre, professional rank and availability drive the automatic unit hierarchy
  // and acting/succession logic on the organogram (below each Unit Head).
  addStaffCol('cadre', 'cadre TEXT');                       // Scientist / Technician / Assistant
  addStaffCol('professional_rank', 'professional_rank TEXT');
  addStaffCol('availability_status', "availability_status TEXT NOT NULL DEFAULT 'available'");

  // Configurable professional rank order (lower sort_order = higher rank). The
  // automatic hierarchy within a cadre is ordered by this table.
  database.exec(`CREATE TABLE IF NOT EXISTS professional_ranks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  if ((database.prepare('SELECT COUNT(*) c FROM professional_ranks').get() as { c: number }).c === 0) {
    const seed = database.prepare('INSERT OR IGNORE INTO professional_ranks (name, sort_order) VALUES (?, ?)');
    // Highest grade first; keyword-matched against a staff member's designation
    // when no explicit professional rank is set.
    [
      ['Chief', 10], ['Deputy Chief', 20], ['Principal', 30], ['Senior', 40],
      ['Medical Laboratory Scientist', 50], ['Medical Laboratory Technician', 60],
      ['Senior Technician', 45], ['Technician', 60], ['Laboratory Assistant', 70], ['Intern', 80],
    ].forEach(([n, o]) => seed.run(n, o));
  }

  // Structured ethics confirmations on staff_declarations.
  const declColNames = new Set((database.prepare("PRAGMA table_info(staff_declarations)").all() as Array<{ name: string }>).map(c => c.name));
  const addDeclCol = (name: string, ddl: string) => { if (!declColNames.has(name)) database.exec(`ALTER TABLE staff_declarations ADD COLUMN ${ddl}`); };
  addDeclCol('impartiality_confirmed', 'impartiality_confirmed INTEGER');
  addDeclCol('confidentiality_confirmed', 'confidentiality_confirmed INTEGER');
  addDeclCol('conflict_of_interest', 'conflict_of_interest TEXT');
  addDeclCol('code_of_conduct_ack', 'code_of_conduct_ack INTEGER');
  addDeclCol('form_completed_date', 'form_completed_date TEXT');
  addDeclCol('reviewed_by_staff_id', 'reviewed_by_staff_id INTEGER REFERENCES staff(id)');
  addDeclCol('review_date', 'review_date TEXT');
  addDeclCol('next_review_date', 'next_review_date TEXT');

  // Orientation / induction tracking.
  database.exec(`
CREATE TABLE IF NOT EXISTS staff_orientations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  hire_date TEXT,
  orientation_start TEXT,
  orientation_complete INTEGER NOT NULL DEFAULT 0,
  welcome_orientation TEXT NOT NULL DEFAULT 'pending',
  safety_training TEXT NOT NULL DEFAULT 'pending',
  ethics_training TEXT NOT NULL DEFAULT 'pending',
  lis_training TEXT NOT NULL DEFAULT 'pending',
  equipment_training TEXT NOT NULL DEFAULT 'pending',
  sop_review TEXT NOT NULL DEFAULT 'pending',
  competency_baseline TEXT NOT NULL DEFAULT 'pending',
  department_induction TEXT NOT NULL DEFAULT 'pending',
  form_completed_date TEXT,
  facilitator_staff_id INTEGER REFERENCES staff(id),
  staff_sign_off TEXT,
  facilitator_sign_off TEXT,
  status TEXT NOT NULL DEFAULT 'in_progress',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_staff_orientations_staff ON staff_orientations(staff_id);

-- ---------------------------------------------------------------------------
-- Orientation & induction frameworks. The laboratory's own induction
-- checklists, built and used exactly like competency frameworks: a framework
-- carries grouped checklist items, records copy those items so revising a
-- framework never rewrites a record already in progress, and nothing is in
-- force until somebody with the authority activates it.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orientation_frameworks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT 'new_hire',   -- new_hire|existing_staff|intern_attachee|locum|student|all_staff
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  cadre TEXT,
  version_label TEXT NOT NULL DEFAULT '1.0',
  purpose TEXT,
  scope TEXT,
  validity_months INTEGER NOT NULL DEFAULT 0,      -- 0 = no periodic re-induction
  requires_facilitator_sign_off INTEGER NOT NULL DEFAULT 1,
  requires_staff_sign_off INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',            -- draft|active|archived
  is_default INTEGER NOT NULL DEFAULT 0,
  effective_date TEXT,
  next_review_date TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orientation_frameworks_status ON orientation_frameworks(status, applies_to);

CREATE TABLE IF NOT EXISTS orientation_framework_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_id INTEGER NOT NULL REFERENCES orientation_frameworks(id) ON DELETE CASCADE,
  group_title TEXT NOT NULL DEFAULT 'General',
  item_text TEXT NOT NULL,
  item_description TEXT,
  responsible_role TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_orientation_items_framework ON orientation_framework_items(framework_id, display_order);

-- One checklist line on a staff orientation record. Text is copied from the
-- framework item so the record stays readable after the framework is revised.
CREATE TABLE IF NOT EXISTS staff_orientation_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  orientation_id INTEGER NOT NULL REFERENCES staff_orientations(id) ON DELETE CASCADE,
  framework_item_id INTEGER REFERENCES orientation_framework_items(id),
  group_title TEXT,
  item_text TEXT NOT NULL,
  item_description TEXT,
  responsible_role TEXT,
  status TEXT NOT NULL DEFAULT 'pending',           -- pending|completed|not_applicable
  completed_at TEXT,
  completed_by_staff_id INTEGER REFERENCES staff(id),
  remarks TEXT,
  display_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_staff_orientation_items_record ON staff_orientation_items(orientation_id, display_order);
`);

  // My Laboratory: extend the single-row laboratory_profile with identity and
  // accreditation fields so each laboratory can fully configure its own details.
  const labColumns = database.prepare("PRAGMA table_info(laboratory_profile)").all() as Array<{ name: string }>;
  const labColNames = new Set(labColumns.map(col => col.name));
  for (const [col, type] of [
    ['address', 'TEXT'], ['city', 'TEXT'], ['country', 'TEXT'], ['phone', 'TEXT'], ['email', 'TEXT'],
    ['website', 'TEXT'], ['registration_number', 'TEXT'], ['accreditation_body', 'TEXT'],
    ['accreditation_number', 'TEXT'], ['accreditation_status', 'TEXT'], ['motto', 'TEXT'], ['logo_file_id', 'INTEGER'],
    // Legal identity narrative and quality-policy/manual summaries live on the
    // singleton profile; supporting documents and granular policies/objectives
    // live in the dedicated tables below.
    ['legal_status', 'TEXT'], ['legal_identity_notes', 'TEXT'],
    ['quality_policy', 'TEXT'], ['quality_manual_summary', 'TEXT'],
    ['mission', 'TEXT'], ['vision', 'TEXT'],
    // Set to 1 once the laboratory has been fully registered from My Laboratory,
    // which retires the first-run "register your laboratory" prompt.
    ['registration_complete', 'INTEGER NOT NULL DEFAULT 0'],
  ] as const) {
    if (!labColNames.has(col)) database.exec(`ALTER TABLE laboratory_profile ADD COLUMN ${col} ${type}`);
  }

  // My Laboratory: supporting documents (legal identity + quality manual),
  // quality policies, and quality objectives (standing + annual). Editable only
  // from Settings → My Laboratory; surfaced read-only elsewhere.
  database.exec(`
CREATE TABLE IF NOT EXISTS laboratory_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,            -- 'legal_identity' | 'quality_manual'
  doc_type TEXT,                     -- e.g. operating licence, incorporation, tax, quality manual
  title TEXT NOT NULL,
  file_id INTEGER REFERENCES files(id),
  reference_number TEXT,
  issuing_authority TEXT,
  issue_date TEXT,
  expiry_date TEXT,
  version TEXT,
  effective_date TEXT,
  notes TEXT,
  -- When a core document (quality manual / handbook / safety manual) is
  -- uploaded, it is auto-registered as a controlled document; this links back.
  linked_document_id INTEGER REFERENCES documents(id),
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS quality_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  policy_statement TEXT NOT NULL,
  reference_note TEXT,               -- lab-entered ISO 15189:2022 relationship
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS quality_objectives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  objective TEXT NOT NULL,
  target TEXT,
  measure TEXT,
  year INTEGER,                      -- NULL = standing objective; a year = annual objective
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'active',
  review_notes TEXT,
  reference_note TEXT,               -- lab-entered ISO 15189:2022 relationship
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_laboratory_documents_category ON laboratory_documents(category);
CREATE INDEX IF NOT EXISTS idx_quality_objectives_year ON quality_objectives(year);
`);
  // laboratory_documents may pre-date the linked_document_id column on upgraded installs.
  const labDocCols = new Set((database.prepare("PRAGMA table_info(laboratory_documents)").all() as Array<{ name: string }>).map(c => c.name));
  if (!labDocCols.has('linked_document_id')) database.exec('ALTER TABLE laboratory_documents ADD COLUMN linked_document_id INTEGER REFERENCES documents(id)');

  // ===================================================================
  // Environmental Monitoring — manual + automated real-time monitoring.
  // Assets are monitored locations/equipment; devices are the sensors/loggers
  // (each bound to a communication driver); readings flow from manual entry or
  // automated polling and are evaluated into alerts, excursions and auto-NCs.
  // Floor-plan coordinates and a config_json/driver_key give room to grow
  // (floor plan overlay, new protocols, new parameters) without refactoring.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS environmental_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  asset_type TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  location_id INTEGER REFERENCES locations(id),
  responsible_section_id INTEGER REFERENCES sections(id),
  responsible_staff_id INTEGER REFERENCES staff(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  temp_min REAL, temp_max REAL,
  humidity_min REAL, humidity_max REAL,
  monitoring_frequency TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  is_active INTEGER NOT NULL DEFAULT 1,
  installation_date TEXT,
  calibration_due_date TEXT,
  device_id INTEGER,
  floor_plan_x REAL, floor_plan_y REAL,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS environmental_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  manufacturer TEXT, model TEXT, serial_number TEXT,
  device_type TEXT,
  communication_method TEXT NOT NULL DEFAULT 'manual',
  driver_key TEXT NOT NULL DEFAULT 'manual',
  firmware_version TEXT,
  calibration_status TEXT,
  calibration_certificate_file_id INTEGER REFERENCES files(id),
  calibration_due_date TEXT,
  battery_status TEXT,
  battery_level REAL,
  signal_strength REAL,
  last_communication_at TEXT,
  location_id INTEGER REFERENCES locations(id),
  asset_id INTEGER REFERENCES environmental_assets(id),
  poll_interval_seconds INTEGER,
  config_json TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS environmental_excursions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES environmental_assets(id),
  device_id INTEGER REFERENCES environmental_devices(id),
  parameter TEXT NOT NULL DEFAULT 'temperature',
  acceptable_min REAL, acceptable_max REAL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  max_value REAL, min_value REAL,
  duration_minutes INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  investigation_status TEXT DEFAULT 'pending',
  acknowledged_by_staff_id INTEGER REFERENCES staff(id),
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS environmental_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES environmental_assets(id),
  device_id INTEGER REFERENCES environmental_devices(id),
  source TEXT NOT NULL DEFAULT 'manual',
  temperature REAL, humidity REAL,
  battery_level REAL, signal_strength REAL,
  recorded_at TEXT NOT NULL,
  recorded_by_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'normal',
  observation TEXT, corrective_action TEXT, manual_reason TEXT, signature TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS environmental_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER REFERENCES environmental_assets(id),
  device_id INTEGER REFERENCES environmental_devices(id),
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  message TEXT,
  value REAL,
  status TEXT NOT NULL DEFAULT 'active',
  triggered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_by_staff_id INTEGER REFERENCES staff(id),
  acknowledged_at TEXT,
  resolved_at TEXT,
  excursion_id INTEGER REFERENCES environmental_excursions(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS environmental_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  polling_enabled INTEGER NOT NULL DEFAULT 0,
  default_poll_interval_seconds INTEGER NOT NULL DEFAULT 300,
  excursion_nc_minutes INTEGER NOT NULL DEFAULT 30,
  battery_low_threshold REAL NOT NULL DEFAULT 20,
  no_comm_minutes INTEGER NOT NULL DEFAULT 15,
  prevent_expired_devices INTEGER NOT NULL DEFAULT 0,
  floor_plan_file_id INTEGER REFERENCES files(id),
  email_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
INSERT OR IGNORE INTO environmental_settings (id) VALUES (1);
CREATE INDEX IF NOT EXISTS idx_env_readings_asset_time ON environmental_readings(asset_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_env_alerts_status ON environmental_alerts(status);
CREATE INDEX IF NOT EXISTS idx_env_excursions_status ON environmental_excursions(status);

-- Escalation ladder: each rule fires a channel after delay_minutes if a matching
-- alert is still unacknowledged. delay 0 = notify immediately.
CREATE TABLE IF NOT EXISTS environmental_escalation_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'critical',
  delay_minutes INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT 'in_app',
  recipients TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
-- Outbound notification queue (one row per alert × rule); a worker delivers it.
CREATE TABLE IF NOT EXISTS environmental_notification_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id INTEGER REFERENCES environmental_alerts(id),
  rule_id INTEGER REFERENCES environmental_escalation_rules(id),
  channel TEXT NOT NULL,
  recipients TEXT,
  subject TEXT,
  body TEXT,
  severity TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  scheduled_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_env_notif_status ON environmental_notification_queue(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_env_notif_alert_rule ON environmental_notification_queue(alert_id, rule_id);
`);
  // environmental_settings may pre-date the webhook column on upgraded installs.
  const envSetCols = new Set((database.prepare("PRAGMA table_info(environmental_settings)").all() as Array<{ name: string }>).map(c => c.name));
  if (!envSetCols.has('webhook_url')) database.exec('ALTER TABLE environmental_settings ADD COLUMN webhook_url TEXT');
  // Seed a sensible default escalation ladder once, so in-app alerts work out of
  // the box: notify in-app immediately, and escalate criticals after 30 minutes.
  const ruleCount = (database.prepare('SELECT COUNT(*) c FROM environmental_escalation_rules').get() as { c: number }).c;
  if (ruleCount === 0) {
    database.prepare("INSERT INTO environmental_escalation_rules (name, severity, delay_minutes, channel) VALUES (?, 'any', 0, 'in_app')").run('In-app — all alerts');
    database.prepare("INSERT INTO environmental_escalation_rules (name, severity, delay_minutes, channel) VALUES (?, 'critical', 30, 'in_app')").run('Escalate unacknowledged criticals (30m)');
  }

  // ===================================================================
  // Duty Roster & Scheduling redesign
  // Department-wide monthly duty roster (Excel-like grid), unit reassignment
  // schedule (memo), and per-unit bench/workspace schedules. A configurable
  // shift-type catalogue drives the roster cells and legend; each laboratory
  // selects only the shifts it practises. Configurable benches drive the unit
  // bench schedules. These print to match the laboratory's paper forms.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS roster_shift_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,             -- M, A, C, N, O, AL, PL, SL, LWP …
  label TEXT NOT NULL,                   -- Morning Duty, Call Duty, Annual Leave …
  category TEXT NOT NULL DEFAULT 'shift',-- shift | off | leave
  bg_color TEXT NOT NULL DEFAULT '#ffffff',
  text_color TEXT NOT NULL DEFAULT '#111111',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_system INTEGER NOT NULL DEFAULT 0,  -- protects the standard set from deletion
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Rows of a duty roster: a staff member, or a free-text label/spacer row
-- (e.g. "MORNING SHIFT" or a blank separator on the printed sheet).
CREATE TABLE IF NOT EXISTS duty_roster_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roster_id INTEGER NOT NULL REFERENCES duty_rosters(id) ON DELETE CASCADE,
  staff_id INTEGER REFERENCES staff(id),
  label TEXT,                            -- used when staff_id is NULL
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_duty_roster_rows_roster ON duty_roster_rows(roster_id);

-- One cell per (row, day-of-month). shift_code references roster_shift_types.code.
CREATE TABLE IF NOT EXISTS duty_roster_cells (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roster_id INTEGER NOT NULL REFERENCES duty_rosters(id) ON DELETE CASCADE,
  row_id INTEGER NOT NULL REFERENCES duty_roster_rows(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,                  -- 1..31
  shift_code TEXT,
  note TEXT,
  UNIQUE(row_id, day)
);
CREATE INDEX IF NOT EXISTS idx_duty_roster_cells_roster ON duty_roster_cells(roster_id);

-- Unit / staff reassignment schedule — the monthly memo (attachment format).
CREATE TABLE IF NOT EXISTS reassignment_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_number TEXT NOT NULL UNIQUE,
  month TEXT,                            -- YYYY-MM
  effective_date TEXT,
  memo_to TEXT NOT NULL DEFAULT 'All Laboratory Staff',
  memo_from TEXT NOT NULL DEFAULT 'Quality Manager',
  memo_date TEXT,
  subject TEXT NOT NULL DEFAULT 'Re-assignment of Laboratory Staff',
  intro_text TEXT,
  nb_notes TEXT,                         -- one note per line, printed under NB:
  signatory_staff_id INTEGER REFERENCES staff(id),
  signatory_name TEXT,
  status TEXT NOT NULL DEFAULT 'draft',  -- draft | published | approved
  prepared_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS reassignment_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES reassignment_schedules(id) ON DELETE CASCADE,
  unit_label TEXT NOT NULL,
  is_span INTEGER NOT NULL DEFAULT 0,    -- 1 = single wide cell (e.g. QMS Desk, Manager)
  supervisor_staff_id INTEGER REFERENCES staff(id),
  supervisor_text TEXT,
  deputy_staff_id INTEGER REFERENCES staff(id),
  deputy_text TEXT,
  members_text TEXT,                     -- comma-separated member names
  span_text TEXT,                        -- names shown across the row for span rows
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_reassignment_rows_schedule ON reassignment_rows(schedule_id);

-- Benches / workspaces configured per unit (Settings → Section/Unit config).
CREATE TABLE IF NOT EXISTS section_benches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section_id INTEGER NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  name TEXT NOT NULL,                    -- e.g. Culture & Sensitivity, GeneXpert
  code TEXT,                             -- short code shown in the grid, e.g. C&S
  description TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_section_benches_section ON section_benches(section_id);

-- Per-unit monthly bench schedule (grid: staff × days → bench).
CREATE TABLE IF NOT EXISTS bench_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_number TEXT NOT NULL UNIQUE,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  month TEXT NOT NULL,                   -- YYYY-MM
  title TEXT,
  status TEXT NOT NULL DEFAULT 'draft',  -- draft | published | approved
  prepared_by_staff_id INTEGER REFERENCES staff(id),
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bench_schedules_section ON bench_schedules(section_id);
CREATE TABLE IF NOT EXISTS bench_schedule_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES bench_schedules(id) ON DELETE CASCADE,
  staff_id INTEGER REFERENCES staff(id),
  label TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bench_schedule_rows_schedule ON bench_schedule_rows(schedule_id);
CREATE TABLE IF NOT EXISTS bench_schedule_cells (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES bench_schedules(id) ON DELETE CASCADE,
  row_id INTEGER NOT NULL REFERENCES bench_schedule_rows(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  value TEXT,                            -- bench code / name or free text
  note TEXT,
  UNIQUE(row_id, day)
);
CREATE INDEX IF NOT EXISTS idx_bench_schedule_cells_schedule ON bench_schedule_cells(schedule_id);
`);

  // duty_rosters predates the monthly grid model — add the columns the redesign
  // needs on upgraded installs. The header fields let each roster carry its own
  // printed masthead (org / facility / subtitle) and the shift subset it uses.
  {
    const drCols = new Set((database.prepare('PRAGMA table_info(duty_rosters)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['month', 'TEXT'], ['title', 'TEXT'], ['shift_codes', 'TEXT'],
      ['header_org', 'TEXT'], ['header_facility', 'TEXT'], ['header_subtitle', 'TEXT'],
      ['published_at', 'TEXT'],
    ] as const) {
      if (!drCols.has(col)) database.exec(`ALTER TABLE duty_rosters ADD COLUMN ${col} ${type}`);
    }
  }

  // reassignment_rows gained an optional link to a real unit/section and a
  // structured member list, so publishing a reassignment can move those staff to
  // the unit on the master register (staff.section_id).
  {
    const rrCols = new Set((database.prepare('PRAGMA table_info(reassignment_rows)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [['section_id', 'INTEGER'], ['member_ids', 'TEXT']] as const) {
      if (!rrCols.has(col)) database.exec(`ALTER TABLE reassignment_rows ADD COLUMN ${col} ${type}`);
    }
  }

  // Seed the standard shift-type catalogue once. Colours mirror the paper roster
  // (Off/leave in red, Call in purple, Night dark). Laboratories may edit, add,
  // recolour, deactivate or reorder these from Settings → Roster & Scheduling.
  if ((database.prepare('SELECT COUNT(*) c FROM roster_shift_types').get() as { c: number }).c === 0) {
    const seedShift = database.prepare('INSERT INTO roster_shift_types (code, label, category, bg_color, text_color, display_order, is_active, is_system) VALUES (?, ?, ?, ?, ?, ?, 1, 1)');
    const rows: Array<[string, string, string, string, string, number]> = [
      ['M', 'Morning Duty', 'shift', '#ffffff', '#111111', 1],
      ['A', 'Afternoon Duty', 'shift', '#cfe8ff', '#0b3d66', 2],
      ['N', 'Night Duty', 'shift', '#1f2937', '#ffffff', 3],
      ['C', 'Call Duty', 'shift', '#7a2fd6', '#ffffff', 4],
      ['O', 'Off Duty', 'off', '#e11d1d', '#ffffff', 5],
      ['AL', 'Annual Leave', 'leave', '#e11d1d', '#ffffff', 6],
      ['PL', 'Part Leave', 'leave', '#e11d1d', '#ffffff', 7],
      ['SL', 'Study Leave', 'leave', '#d97706', '#ffffff', 8],
      ['LWP', 'Leave Without Pay', 'leave', '#6b7280', '#ffffff', 9],
    ];
    for (const r of rows) seedShift.run(...r);
  }

  // ===================================================================
  // Scanned records / evidence uploads
  // The lab is migrating from paper: historical monitoring charts, maintenance
  // logs, IQC sheets, verification/validation reports etc. can be scanned and
  // uploaded so those records are not lost. Going forward, scanned charts (e.g.
  // a fridge/room temperature chart, a maintenance log) serve as evidence that a
  // duty was performed. Each upload records the period it covers (daily/weekly/
  // monthly) and whether it contains an out-of-range reading; when it does, the
  // system raises a nonconformity so the CAPA workflow follows.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS scanned_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  module_key TEXT NOT NULL,            -- monitoring | equipment | iqc | verification_validation | eqa | measurement_uncertainty | other
  category TEXT,                       -- e.g. temperature_chart, maintenance_log, iqc_chart, verification_report, legacy_record
  title TEXT NOT NULL,
  coverage TEXT NOT NULL DEFAULT 'one_off', -- daily | weekly | monthly | one_off
  period_start TEXT,
  period_end TEXT,
  month TEXT,                          -- YYYY-MM when a monthly/weekly chart
  section_id INTEGER REFERENCES sections(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  monitoring_item_id INTEGER,
  file_id INTEGER REFERENCES files(id),
  is_legacy INTEGER NOT NULL DEFAULT 0,     -- 1 = historical paper record being preserved
  has_out_of_range INTEGER NOT NULL DEFAULT 0,
  out_of_range_notes TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  notes TEXT,
  uploaded_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scanned_records_module ON scanned_records(module_key);
CREATE INDEX IF NOT EXISTS idx_scanned_records_equipment ON scanned_records(equipment_id);
`);

  // ===================================================================
  // Method Verification & Validation — ISO 15189 / CLSI-aligned redesign
  // A study characterises a method's analytical performance against defined
  // acceptance criteria: verification confirms a validated (e.g. manufacturer's)
  // method performs as claimed in this laboratory; validation fully characterises
  // a laboratory-developed or modified method. Each study carries structured
  // performance-characteristic rows (precision, trueness/bias, linearity, AMR,
  // LoD/LoQ, carryover, interference, method comparison, reference-interval
  // verification, diagnostic sensitivity/specificity …), an overall verdict,
  // authorisation for clinical use, and the signed report.
  // -------------------------------------------------------------------
  {
    const mvCols = new Set((database.prepare('PRAGMA table_info(method_verifications)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['study_type', "TEXT NOT NULL DEFAULT 'verification'"], ['analyte', 'TEXT'], ['sample_matrix', 'TEXT'],
      ['measurement_units', 'TEXT'], ['measurand_type', "TEXT NOT NULL DEFAULT 'quantitative'"], ['reagent_lot', 'TEXT'],
      ['manufacturer', 'TEXT'], ['manufacturer_claims_ref', 'TEXT'], ['guideline_ref', 'TEXT'], ['scope_reason', 'TEXT'],
      ['performed_by_staff_id', 'INTEGER'], ['reviewed_by_staff_id', 'INTEGER'], ['reviewed_at', 'TEXT'], ['approved_at', 'TEXT'],
      ['verdict', "TEXT NOT NULL DEFAULT 'pending'"], ['authorized_for_use', 'INTEGER NOT NULL DEFAULT 0'],
      ['authorized_date', 'TEXT'], ['next_review_date', 'TEXT'], ['limitations', 'TEXT'], ['report_file_id', 'INTEGER'],
    ] as const) {
      if (!mvCols.has(col)) database.exec(`ALTER TABLE method_verifications ADD COLUMN ${col} ${type}`);
    }
  }
  database.exec(`
CREATE TABLE IF NOT EXISTS verification_parameters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verification_id INTEGER NOT NULL REFERENCES method_verifications(id) ON DELETE CASCADE,
  parameter TEXT NOT NULL,             -- characteristic code (precision_repeatability, trueness_bias …)
  parameter_label TEXT,                -- human label captured at creation
  acceptance_criteria TEXT,            -- the target that must be met
  claimed_value TEXT,                  -- manufacturer's / reference claim
  observed_value TEXT,                 -- result obtained
  statistic_label TEXT,                -- CV%, Bias%, r, Slope, Intercept, SD, LoD …
  statistic_value TEXT,
  unit TEXT,
  n_samples INTEGER,
  outcome TEXT NOT NULL DEFAULT 'pending', -- pass | fail | na | pending
  notes TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_verification_parameters_study ON verification_parameters(verification_id);
-- Raw data behind a performance characteristic (replicates for precision,
-- test/comparator pairs for method comparison, measured/assigned for linearity).
CREATE TABLE IF NOT EXISTS verification_datapoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parameter_id INTEGER NOT NULL REFERENCES verification_parameters(id) ON DELETE CASCADE,
  sample_label TEXT,
  value_a REAL,
  value_b REAL,
  display_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_verification_datapoints_param ON verification_datapoints(parameter_id);
`);

  // ===================================================================
  // Nonconformity form (SECHFO005) + Incident / Adverse Event management
  // The NC record is extended to the full Nonconformance Corrective Action Form:
  // Section A (type, description, immediate + remedial action), Section B (5x5
  // risk evaluation), Section C (root cause analysis), Section D (CAPA),
  // Section E (follow-up & effectiveness), Section F (approvals). Incidents /
  // adverse events / occurrences are managed in their own register with the same
  // 5x5 risk model (ISO 15189:2022 risk management; ISO 22367).
  // -------------------------------------------------------------------
  {
    const ncCols = new Set((database.prepare('PRAGMA table_info(nonconforming_events)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['time_of_event', 'TEXT'], ['detected_by_name', 'TEXT'], ['nc_type', 'TEXT'], ['nc_type_other', 'TEXT'],
      ['remedial_action', 'TEXT'], ['occurrence_score', 'INTEGER'], ['severity_score', 'INTEGER'], ['risk_score', 'INTEGER'], ['risk_level', 'TEXT'],
      ['investigation_team', 'TEXT'], ['root_cause', 'TEXT'], ['rca_method', 'TEXT'], ['rca_evidence_file_id', 'INTEGER'],
      ['corrective_action', 'TEXT'], ['preventive_action', 'TEXT'], ['capa_responsible_staff_id', 'INTEGER'], ['capa_timeline_date', 'TEXT'],
      ['effectiveness_reviewed_by_staff_id', 'INTEGER'], ['effectiveness_review_date', 'TEXT'], ['corrective_effective', 'INTEGER'], ['effectiveness_comments', 'TEXT'],
      ['approved_by_staff_id', 'INTEGER'], ['approved_at', 'TEXT'], ['approval_comments', 'TEXT'],
      // Staged ISO workflow: logged → risk_assessment → (conditional) rca → capa → closed.
      ['workflow_stage', 'TEXT'], ['rca_required', 'INTEGER'], ['risk_assessed_by_staff_id', 'INTEGER'], ['risk_assessed_at', 'TEXT'],
      ['risk_assessment_notes', 'TEXT'], ['rca_completed_at', 'TEXT'],
      // Patient-safety flag drives auto-escalation regardless of risk band.
      ['affects_patient_safety', 'INTEGER'], ['escalation_reason', 'TEXT'],
    ] as const) {
      if (!ncCols.has(col)) database.exec(`ALTER TABLE nonconforming_events ADD COLUMN ${col} ${type}`);
    }
    // Backfill workflow_stage for pre-existing rows so they land in the right worklist.
    if (!ncCols.has('workflow_stage')) {
      database.exec(`UPDATE nonconforming_events SET workflow_stage = CASE
        WHEN status = 'closed' THEN 'closed'
        WHEN root_cause IS NOT NULL AND TRIM(root_cause) <> '' THEN 'capa'
        WHEN risk_score IS NOT NULL THEN 'capa'
        ELSE 'risk_assessment' END WHERE workflow_stage IS NULL`);
    }
  }
  database.exec(`
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_number TEXT NOT NULL UNIQUE,
  incident_datetime TEXT,
  incident_type TEXT,                  -- patient_safety, staff_safety, near_miss, sentinel_event, biosafety_exposure, needlestick, specimen_related, equipment_related, data_security, fire_disaster, other
  incident_type_other TEXT,
  is_near_miss INTEGER NOT NULL DEFAULT 0,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  location_text TEXT,
  persons_involved TEXT,
  description TEXT,
  immediate_action TEXT,
  harm_level TEXT,                     -- none, minor, moderate, severe, death
  occurrence_score INTEGER,
  severity_score INTEGER,
  risk_score INTEGER,
  risk_level TEXT,
  reported_by_staff_id INTEGER REFERENCES staff(id),
  reported_by_name TEXT,
  reported_at TEXT,
  investigation_team TEXT,
  root_cause TEXT,
  rca_method TEXT,
  contributing_factors TEXT,
  corrective_action TEXT,
  preventive_action TEXT,
  notified_to TEXT,
  reportable_external INTEGER NOT NULL DEFAULT 0,
  external_authority TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  status TEXT NOT NULL DEFAULT 'reported',   -- reported, under_investigation, action_in_progress, closed
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS idx_incidents_type ON incidents(incident_type);
`);
  // Incidents follow the same staged workflow as nonconformities.
  {
    const incCols = new Set((database.prepare('PRAGMA table_info(incidents)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['workflow_stage', 'TEXT'], ['rca_required', 'INTEGER'], ['risk_assessed_by_staff_id', 'INTEGER'], ['risk_assessed_at', 'TEXT'], ['rca_completed_at', 'TEXT'],
      ['affects_patient_safety', 'INTEGER'], ['escalation_reason', 'TEXT'], ['risk_assessment_notes', 'TEXT'], ['rca_evidence_file_id', 'INTEGER'],
    ] as const) {
      if (!incCols.has(col)) database.exec(`ALTER TABLE incidents ADD COLUMN ${col} ${type}`);
    }
    if (!incCols.has('workflow_stage')) {
      database.exec(`UPDATE incidents SET workflow_stage = CASE
        WHEN status = 'closed' THEN 'closed'
        WHEN root_cause IS NOT NULL AND TRIM(root_cause) <> '' THEN 'capa'
        WHEN risk_score IS NOT NULL THEN 'capa'
        ELSE 'risk_assessment' END WHERE workflow_stage IS NULL`);
    }
  }
  // CAPA lifecycle: plan → implement → verify → effectiveness review → close.
  // The effectiveness review needs its own reviewer/date/verdict so it can be
  // recorded independently of the free-text notes.
  {
    const capaCols = new Set((database.prepare('PRAGMA table_info(capa_records)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['incident_id', 'INTEGER'], ['effectiveness_reviewed_by_staff_id', 'INTEGER'], ['effectiveness_review_date', 'TEXT'],
      ['effectiveness_verdict', 'TEXT'], ['target_completion_date', 'TEXT'], ['completed_at', 'TEXT'], ['closure_notes', 'TEXT'],
    ] as const) {
      if (!capaCols.has(col)) database.exec(`ALTER TABLE capa_records ADD COLUMN ${col} ${type}`);
    }
    // Normalise the legacy free-text effectiveness_status values onto the
    // pending / effective / not_effective vocabulary the workflow now uses.
    if (!capaCols.has('effectiveness_verdict')) {
      database.exec(`UPDATE capa_records SET effectiveness_status = 'pending'
        WHERE effectiveness_status IS NULL OR TRIM(effectiveness_status) = ''
           OR LOWER(effectiveness_status) NOT IN ('pending', 'effective', 'not_effective')`);
    }
  }
  // The Nonconformities / Incidents / CAPA submodules were briefly seeded as
  // their own module keys; they are now top-level tabs under `nc_capa`. Remove
  // the orphan rows so they no longer appear as separate module toggles. The
  // real permission key (`nc_capa`) and all role grants are untouched.
  {
    for (const key of ['nonconformities', 'incidents', 'capa']) {
      const perms = database.prepare('SELECT id FROM permissions WHERE module_key = ?').all(key) as Array<{ id: number }>;
      for (const p of perms) {
        database.prepare('DELETE FROM role_permissions WHERE permission_id = ?').run(p.id);
        database.prepare('DELETE FROM position_permissions WHERE permission_id = ?').run(p.id);
        database.prepare('DELETE FROM user_permission_overrides WHERE permission_id = ?').run(p.id);
      }
      database.prepare('DELETE FROM permissions WHERE module_key = ?').run(key);
      database.prepare('DELETE FROM system_modules WHERE key = ?').run(key);
    }
  }

  // ===================================================================
  // Phase 9: Documents & Records upgrade
  // Faithful to SECH Document Control Procedure (SECHPO026) and Control of
  // Records Procedure (SECHPO051).
  // -------------------------------------------------------------------
  // In-application document content: extracted text + an editable, controlled
  // body, so a controlled document can be read and edited inside SECH_LIMS
  // instead of only existing as an opaque attachment.
  const docCols2 = new Set((database.prepare("PRAGMA table_info(documents)").all() as Array<{ name: string }>).map(c => c.name));
  if (!docCols2.has('section_category')) database.exec('ALTER TABLE documents ADD COLUMN section_category TEXT');
  if (!docCols2.has('control_copy_number')) database.exec('ALTER TABLE documents ADD COLUMN control_copy_number TEXT');
  if (!docCols2.has('reviewed_by_staff_id')) database.exec('ALTER TABLE documents ADD COLUMN reviewed_by_staff_id INTEGER REFERENCES staff(id)');
  if (!docCols2.has('reviewed_at')) database.exec('ALTER TABLE documents ADD COLUMN reviewed_at TEXT');
  if (!docCols2.has('approved_by_staff_id')) database.exec('ALTER TABLE documents ADD COLUMN approved_by_staff_id INTEGER REFERENCES staff(id)');
  if (!docCols2.has('approved_at')) database.exec('ALTER TABLE documents ADD COLUMN approved_at TEXT');

  const verCols2 = new Set((database.prepare("PRAGMA table_info(document_versions)").all() as Array<{ name: string }>).map(c => c.name));
  if (!verCols2.has('content_text')) database.exec('ALTER TABLE document_versions ADD COLUMN content_text TEXT');
  if (!verCols2.has('content_html')) database.exec('ALTER TABLE document_versions ADD COLUMN content_html TEXT');
  if (!verCols2.has('content_sections')) database.exec('ALTER TABLE document_versions ADD COLUMN content_sections TEXT');
  if (!verCols2.has('extracted_at')) database.exec('ALTER TABLE document_versions ADD COLUMN extracted_at TEXT');
  if (!verCols2.has('extraction_method')) database.exec('ALTER TABLE document_versions ADD COLUMN extraction_method TEXT');
  if (!verCols2.has('page_count')) database.exec('ALTER TABLE document_versions ADD COLUMN page_count INTEGER');
  if (!verCols2.has('content_updated_by')) database.exec('ALTER TABLE document_versions ADD COLUMN content_updated_by INTEGER REFERENCES staff(id)');
  if (!verCols2.has('content_updated_at')) database.exec('ALTER TABLE document_versions ADD COLUMN content_updated_at TEXT');

  database.exec(`
-- Master Record Register (SECHPO051 §5.3): inventory of controlled records.
CREATE TABLE IF NOT EXISTS record_register (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_code TEXT,
  title TEXT NOT NULL,
  record_category TEXT,              -- pre_examination|examination|post_examination|quality|support|other
  record_format TEXT DEFAULT 'electronic', -- paper|electronic|both
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  responsible_staff_id INTEGER REFERENCES staff(id),
  storage_location TEXT,
  storage_medium TEXT,
  retention_schedule_id INTEGER,
  retention_period TEXT,
  confidentiality TEXT DEFAULT 'internal', -- public|internal|restricted|confidential
  linked_document_id INTEGER REFERENCES documents(id),
  date_created TEXT,
  disposal_due_date TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- active|archived|disposed
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Record Retention Schedule (SECHPO051 Appendix A): retention rules per record type.
CREATE TABLE IF NOT EXISTS record_retention_schedule (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sn INTEGER,
  record_type TEXT NOT NULL,
  retention_period TEXT NOT NULL,
  storage_medium TEXT,
  responsible_role TEXT,
  extended_retention INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Quality & Technical Records Review Log (SECHPO051 §5.7).
CREATE TABLE IF NOT EXISTS record_review_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT,
  review_date TEXT NOT NULL,
  record_category TEXT NOT NULL,
  section_id INTEGER REFERENCES sections(id),
  records_reviewed TEXT,
  findings TEXT,
  nonconformities_identified TEXT,
  action_required INTEGER NOT NULL DEFAULT 0,
  responsible_staff_id INTEGER REFERENCES staff(id),
  target_completion_date TEXT,
  follow_up_status TEXT DEFAULT 'open', -- open|in_progress|completed|escalated
  nc_id INTEGER REFERENCES nonconforming_events(id),
  reviewer_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Document & Record Destruction Form (SECHF0047) — disposal log (SECHPO051 §5.6).
CREATE TABLE IF NOT EXISTS record_destruction_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  destruction_number TEXT,
  item_type TEXT NOT NULL DEFAULT 'record', -- record|document
  record_register_id INTEGER REFERENCES record_register(id),
  document_id INTEGER REFERENCES documents(id),
  description TEXT NOT NULL,
  record_category TEXT,
  date_destroyed TEXT NOT NULL,
  method TEXT,                       -- shredding|incineration|secure_deletion|media_destruction
  retention_verified INTEGER NOT NULL DEFAULT 0,
  confidentiality_ensured INTEGER NOT NULL DEFAULT 1,
  authorized_by_staff_id INTEGER REFERENCES staff(id),
  witness_staff_id INTEGER REFERENCES staff(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Backup & Archive Log (SECHPO051 §5.4): electronic record backups + restore tests.
CREATE TABLE IF NOT EXISTS record_backup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_number TEXT,
  backup_date TEXT NOT NULL,
  backup_type TEXT,                  -- incremental|full|archive
  scope TEXT,
  storage_location TEXT,
  offsite INTEGER NOT NULL DEFAULT 0,
  performed_by_staff_id INTEGER REFERENCES staff(id),
  integrity_verified INTEGER NOT NULL DEFAULT 0,
  restore_test_status TEXT,          -- not_tested|passed|failed
  restore_test_date TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Workflow comments left by drafter/reviewer/approver during the document
-- lifecycle (documented review before issue).
CREATE TABLE IF NOT EXISTS document_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  document_version_id INTEGER REFERENCES document_versions(id),
  stage TEXT,
  comment TEXT NOT NULL,
  author_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_record_register_section ON record_register(section_id);
CREATE INDEX IF NOT EXISTS idx_record_review_log_date ON record_review_log(review_date);
CREATE INDEX IF NOT EXISTS idx_document_comments_doc ON document_comments(document_id);
`);

  // Document & Records Master List (SECHML00) fields: registers carry the full
  // master-list columns so on-screen registers and Excel exports mirror the
  // laboratory's controlled master list workbook.
  const docCols3 = new Set((database.prepare("PRAGMA table_info(documents)").all() as Array<{ name: string }>).map(c => c.name));
  if (!docCols3.has('format_medium')) database.exec('ALTER TABLE documents ADD COLUMN format_medium TEXT');
  if (!docCols3.has('controlled_locations')) database.exec('ALTER TABLE documents ADD COLUMN controlled_locations TEXT');
  if (!docCols3.has('retention_period')) database.exec('ALTER TABLE documents ADD COLUMN retention_period TEXT');
  if (!docCols3.has('remarks')) database.exec('ALTER TABLE documents ADD COLUMN remarks TEXT');
  if (!docCols3.has('withdrawn_at')) database.exec('ALTER TABLE documents ADD COLUMN withdrawn_at TEXT');
  if (!docCols3.has('destroy_due_date')) database.exec('ALTER TABLE documents ADD COLUMN destroy_due_date TEXT');
  if (!docCols3.has('archive_location')) database.exec('ALTER TABLE documents ADD COLUMN archive_location TEXT');

  // Records may be uploaded files or generated inside the system; both live in
  // the record register with their origin and (for uploads) the stored file.
  const recRegCols = new Set((database.prepare("PRAGMA table_info(record_register)").all() as Array<{ name: string }>).map(c => c.name));
  if (!recRegCols.has('disposal_method')) database.exec('ALTER TABLE record_register ADD COLUMN disposal_method TEXT');
  if (!recRegCols.has('file_id')) database.exec('ALTER TABLE record_register ADD COLUMN file_id INTEGER REFERENCES files(id)');
  if (!recRegCols.has('origin')) database.exec("ALTER TABLE record_register ADD COLUMN origin TEXT DEFAULT 'manual'");
  if (!recRegCols.has('source_module')) database.exec('ALTER TABLE record_register ADD COLUMN source_module TEXT');

  // Seed the Record Retention Schedule from SECHPO051 Appendix A (idempotent).
  const retentionSeeded = (database.prepare('SELECT COUNT(*) c FROM record_retention_schedule').get() as { c: number }).c;
  if (retentionSeeded === 0) {
    const rows: Array<[number, string, string, string, string, number]> = [
      [1, 'Examination request forms', '2 years', 'Paper / Electronic', 'Unit Supervisor', 0],
      [2, 'Routine examination results & reports', '5 years', 'LIS / Electronic / Paper', 'Laboratory Manager', 0],
      [3, 'Critical result records', '5 years', 'Electronic / Paper', 'Quality Manager', 0],
      [4, 'Histology & cytology reports', '10 years minimum', 'Archive / Secure Storage', 'Unit Supervisor', 1],
      [5, 'Genetic testing records', '10–20 years (high legal risk)', 'Secure Electronic Archive', 'Laboratory Manager', 1],
      [6, 'Pediatric examination records', 'Until patient is 21 years OR 10 years, whichever is longer', 'Electronic / Archive', 'Quality Manager', 1],
      [7, 'Blood transfusion & compatibility records', '10 years', 'Paper / Electronic', 'Blood Bank Unit Supervisor', 1],
      [8, 'Quality control (IQC) records', '2 years', 'Paper / Electronic', 'Unit Supervisor', 0],
      [9, 'External Quality Assessment (EQA/PT)', '5 years', 'Electronic', 'Quality Manager', 0],
      [10, 'Equipment records', 'Lifetime of equipment + 5 years', 'Paper / Electronic', 'Equipment Officer', 0],
      [11, 'Reagent & consumable records', '2 years after expiry', 'Paper / Electronic', 'Stores Officer', 0],
      [12, 'Personnel records', 'Duration of employment + 5 years', 'Confidential File', 'Laboratory Manager', 0],
      [13, 'Incident & nonconformity records', '5–10 years', 'Electronic / Paper', 'Quality Manager', 0],
      [14, 'Risk assessment records', '5 years', 'Paper / Electronic', 'Quality Manager', 0],
      [15, 'Audit & management review records', '5 years', 'Electronic', 'Laboratory Manager', 0],
      [16, 'Backup & archive logs', '2 years', 'Electronic', 'IT / Quality Officer', 0],
    ];
    const stmt = database.prepare('INSERT INTO record_retention_schedule (sn, record_type, retention_period, storage_medium, responsible_role, extended_retention) VALUES (?, ?, ?, ?, ?, ?)');
    const tx = database.transaction(() => { for (const r of rows) stmt.run(...r); });
    tx();
  }

  // ===================================================================
  // Dennis AI Quality Assistant — Phases 2-6 (offline indexing & search,
  // source-grounded answers, local/online provider prep, activity logging).
  // Extends the Phase AI-1 dennis_* tables created above.
  // -------------------------------------------------------------------
  const dennisDocCols = new Set((database.prepare("PRAGMA table_info(dennis_documents)").all() as Array<{ name: string }>).map(c => c.name));
  for (const [col, type] of [
    ['source_document_id', 'INTEGER'], ['source_version_id', 'INTEGER'], ['document_code', 'TEXT'], ['section_id', 'INTEGER'],
    ['access_level', 'TEXT'], ['approval_status', 'TEXT'], ['searchable_text', 'TEXT'], ['effective_date', 'TEXT'], ['next_review_date', 'TEXT'],
    ['indexed_by', 'INTEGER'], ['indexed_at', 'TEXT'], ['last_indexed_at', 'TEXT'], ['indexing_status', "TEXT DEFAULT 'not_indexed'"],
    ['indexing_error', 'TEXT'], ['chunk_count', 'INTEGER'], ['word_count', 'INTEGER'],
  ] as const) {
    if (!dennisDocCols.has(col)) database.exec(`ALTER TABLE dennis_documents ADD COLUMN ${col} ${type}`);
  }
  const dennisChunkCols = new Set((database.prepare("PRAGMA table_info(dennis_document_chunks)").all() as Array<{ name: string }>).map(c => c.name));
  for (const [col, type] of [['source_document_id', 'INTEGER'], ['embedding', 'TEXT'], ['word_count', 'INTEGER'], ['embed_model', 'TEXT']] as const) {
    if (!dennisChunkCols.has(col)) database.exec(`ALTER TABLE dennis_document_chunks ADD COLUMN ${col} ${type}`);
  }
  const dennisLogCols = new Set((database.prepare("PRAGMA table_info(dennis_activity_logs)").all() as Array<{ name: string }>).map(c => c.name));
  for (const [col, type] of [['current_page', 'TEXT'], ['provider', 'TEXT'], ['source_document_ids', 'TEXT'], ['record_id', 'TEXT'], ['error_message', 'TEXT'], ['detail', 'TEXT'], ['online_used', 'INTEGER'], ['redaction_applied', 'INTEGER'], ['document_name', 'TEXT'], ['task_type', 'TEXT']] as const) {
    if (!dennisLogCols.has(col)) database.exec(`ALTER TABLE dennis_activity_logs ADD COLUMN ${col} ${type}`);
  }
  // FTS5 index over chunk text for fast offline keyword/relevance search.
  database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS dennis_chunk_fts USING fts5(chunk_text, chunk_id UNINDEXED, dennis_document_id UNINDEXED)`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_dennis_documents_source ON dennis_documents(source_document_id);
CREATE INDEX IF NOT EXISTS idx_dennis_chunks_doc ON dennis_document_chunks(document_id);`);

  // ===================================================================
  // Facilities & Safety workspace — safety equipment, inspections/drills,
  // waste disposal, hazardous chemicals and staff immunisation/exposure
  // records, complementing the existing safety-incident register.
  // -------------------------------------------------------------------
  database.exec(`
-- Safety equipment register: biosafety cabinets, fume hoods, fire
-- extinguishers, alarms, eyewash stations, showers, spill/first-aid kits, PPE
-- stations. Tracks inspection and certification due dates.
CREATE TABLE IF NOT EXISTS safety_equipment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  equipment_type TEXT,               -- biosafety_cabinet|fume_hood|fire_extinguisher|fire_alarm|smoke_detector|eyewash_station|emergency_shower|spill_kit|first_aid_kit|ppe_station|other
  serial_number TEXT,
  location_id INTEGER REFERENCES locations(id),
  section_id INTEGER REFERENCES sections(id),
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'operational', -- operational|out_of_service|expired|removed
  inspection_frequency TEXT,
  last_inspection_date TEXT,
  next_inspection_due TEXT,
  certification_frequency TEXT,
  last_certification_date TEXT,
  next_certification_due TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Safety inspections, audits, fire drills, housekeeping and facility
-- assessments. Findings can escalate to NC/CAPA like safety incidents.
CREATE TABLE IF NOT EXISTS safety_inspections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inspection_number TEXT NOT NULL UNIQUE,
  inspection_type TEXT,              -- safety_audit|fire_drill|housekeeping|facility_assessment|walkthrough|biosafety
  inspection_date TEXT NOT NULL,
  section_id INTEGER REFERENCES sections(id),
  location_id INTEGER REFERENCES locations(id),
  conducted_by_staff_id INTEGER REFERENCES staff(id),
  scope TEXT,
  findings_summary TEXT,
  outcome TEXT,                      -- pass|action_required|fail
  corrective_action TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- open|under_review|action_required|closed
  next_due_date TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  capa_id INTEGER REFERENCES capa_records(id),
  closed_by_staff_id INTEGER REFERENCES staff(id),
  closed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Waste disposal log: biohazard, sharps, chemical, pathological and general
-- waste, with disposal method and manifest reference.
CREATE TABLE IF NOT EXISTS waste_disposal_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  disposal_date TEXT NOT NULL,
  waste_type TEXT,                   -- infectious|sharps|chemical|pathological|general|radioactive|pharmaceutical
  quantity TEXT,
  unit TEXT,
  disposal_method TEXT,              -- autoclave|incineration|pit|licensed_collector|sewer|other
  handled_by_staff_id INTEGER REFERENCES staff(id),
  carrier_or_destination TEXT,
  manifest_reference TEXT,
  section_id INTEGER REFERENCES sections(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Hazardous chemical inventory with safety-data-sheet reference, hazard
-- class, storage and segregation.
CREATE TABLE IF NOT EXISTS hazardous_chemicals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chemical_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  hazard_class TEXT,                 -- flammable|corrosive|toxic|oxidizer|carcinogen|irritant|radioactive|other
  cas_number TEXT,
  sds_reference TEXT,
  sds_on_file INTEGER DEFAULT 0,
  storage_location_id INTEGER REFERENCES locations(id),
  segregation_group TEXT,
  quantity TEXT,
  unit TEXT,
  expiry_date TEXT,
  spill_measures TEXT,
  status TEXT NOT NULL DEFAULT 'in_use', -- in_use|in_store|disposed
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Staff immunisation, post-exposure prophylaxis and vaccination-declination
-- records (occupational health).
CREATE TABLE IF NOT EXISTS staff_immunizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  staff_id INTEGER REFERENCES staff(id),
  record_type TEXT NOT NULL DEFAULT 'vaccination', -- vaccination|post_exposure|declination
  vaccine_or_agent TEXT,
  dose_or_stage TEXT,
  date_administered TEXT,
  next_due_date TEXT,
  provider TEXT,
  exposure_date TEXT,
  exposure_source TEXT,
  follow_up_summary TEXT,
  outcome TEXT,
  declination_signed INTEGER DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // ===================================================================
  // Process Management — pre-examination, continuity and result-validity
  // registers: collection instructions, sample receipt/condition log,
  // biological reference intervals, result-comparability studies and a
  // scenario-based contingency / continuity plan.
  // -------------------------------------------------------------------
  database.exec(`
-- Pre-examination collection & handling instructions, per test / sample type.
CREATE TABLE IF NOT EXISTS pre_examination_instructions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instruction_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  sample_type TEXT,
  container_additive TEXT,
  patient_preparation TEXT,
  collection_instructions TEXT,
  transport_condition TEXT,
  stability_summary TEXT,
  storage_condition TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- active|under_review|archived
  section_id INTEGER REFERENCES sections(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Primary-sample receipt & condition log (feeds the rejection register).
CREATE TABLE IF NOT EXISTS sample_receipt_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_number TEXT NOT NULL UNIQUE,
  receipt_date TEXT NOT NULL,
  receipt_time TEXT,
  request_reference TEXT,
  patient_reference TEXT,
  patient_type TEXT,
  sample_type TEXT,
  section_id INTEGER REFERENCES sections(id),
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  received_by_staff_id INTEGER REFERENCES staff(id),
  condition TEXT NOT NULL DEFAULT 'acceptable', -- acceptable|suboptimal|rejected
  condition_notes TEXT,
  temperature TEXT,
  request_complete INTEGER DEFAULT 1,
  urgent INTEGER DEFAULT 0,
  rejection_id INTEGER REFERENCES specimen_rejection_records(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Biological reference intervals & clinical decision limits register.
CREATE TABLE IF NOT EXISTS reference_interval_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  test_catalog_id INTEGER REFERENCES lab_test_catalog(id),
  analyte TEXT NOT NULL,
  sample_type TEXT,
  population TEXT,                    -- e.g. adult male, paediatric, pregnancy
  lower_limit TEXT,
  upper_limit TEXT,
  unit TEXT,
  clinical_decision_limit TEXT,
  source TEXT,                        -- manufacturer|literature|in-house study
  effective_date TEXT,
  review_date TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- active|under_review|superseded
  communicated_to_users INTEGER DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Result comparability studies across methods / analysers / POCT.
CREATE TABLE IF NOT EXISTS result_comparability_studies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  study_number TEXT NOT NULL UNIQUE,
  study_date TEXT NOT NULL,
  test_name TEXT,
  analyte TEXT,
  method_a TEXT,
  method_b TEXT,
  sample_count INTEGER,
  acceptance_criteria TEXT,
  outcome TEXT,                       -- comparable|significant_difference|inconclusive
  findings TEXT,
  action_taken TEXT,
  conducted_by_staff_id INTEGER REFERENCES staff(id),
  next_due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- open|reviewed|closed
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Scenario-based contingency / continuity & emergency-preparedness plans.
CREATE TABLE IF NOT EXISTS contingency_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_number TEXT NOT NULL UNIQUE,
  scenario_type TEXT,                -- personnel|equipment|power|reagent_stockout|fire_disaster|lis_downtime|other
  title TEXT NOT NULL,
  trigger_description TEXT,
  response_actions TEXT,
  backup_arrangement TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  last_tested_date TEXT,
  test_outcome TEXT,
  next_test_due TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- draft|active|under_review|retired
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // ===================================================================
  // Customer Focus — advisory services and laboratory handbook.
  // -------------------------------------------------------------------
  database.exec(`
-- Advisory-services log: advice given to clinicians/users on test choice,
-- interpretation, sample type, frequency and utilisation.
CREATE TABLE IF NOT EXISTS advisory_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  service_date TEXT NOT NULL,
  service_type TEXT,                 -- test_choice|interpretation|sample_type|frequency|clinical_advice|utilization|other
  requester TEXT,
  stakeholder_id INTEGER REFERENCES customer_stakeholders(id),
  provided_by_staff_id INTEGER REFERENCES staff(id),
  subject TEXT,
  advice_summary TEXT,
  communication_channel TEXT,
  follow_up_required INTEGER DEFAULT 0,
  follow_up_due_date TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Laboratory handbook / user-information entries (hours, test menu,
-- collection, transport, turnaround, contacts, policies).
CREATE TABLE IF NOT EXISTS laboratory_handbook_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_number TEXT NOT NULL UNIQUE,
  section TEXT,                       -- hours|test_menu|collection|transport|turnaround|contacts|policies|other
  title TEXT NOT NULL,
  content TEXT,
  version TEXT,
  effective_date TEXT,
  review_date TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- draft|active|under_review|archived
  display_order INTEGER DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // ===================================================================
  // Organisation & Leadership — code-of-conduct adherence and budget
  // projection registers.
  // -------------------------------------------------------------------
  database.exec(`
-- Code-of-conduct adherence: impartiality, confidentiality, conflict of
-- interest and code-of-conduct commitments, signed per staff member.
CREATE TABLE IF NOT EXISTS code_of_conduct_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  staff_id INTEGER REFERENCES staff(id),
  commitment_type TEXT,              -- impartiality|confidentiality|conflict_of_interest|code_adherence|all
  statement TEXT,
  signed_date TEXT,
  review_date TEXT,
  conflict_declared INTEGER DEFAULT 0,
  conflict_details TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- active|due_review|superseded
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Annual budget projections across personnel, equipment, maintenance,
-- reagents/consumables, quality assurance (IQC/EQA), infrastructure, training.
CREATE TABLE IF NOT EXISTS budget_projections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projection_number TEXT NOT NULL UNIQUE,
  fiscal_year TEXT,
  category TEXT,                      -- personnel|equipment|maintenance|reagents_consumables|quality_assurance|infrastructure|training|other
  description TEXT,
  projected_amount REAL,
  currency TEXT DEFAULT 'GHS',
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'draft', -- draft|submitted|approved|closed
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // ===================================================================
  // Phase D cross-cutting registers — staff performance appraisals,
  // storage-area condition inspections, and regulatory registrations /
  // licences. All are empty registers populated by the laboratory.
  // -------------------------------------------------------------------
  database.exec(`
-- Staff performance appraisals (distinct from competency assessments).
CREATE TABLE IF NOT EXISTS performance_appraisals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_number TEXT NOT NULL UNIQUE,
  staff_id INTEGER REFERENCES staff(id),
  appraisal_date TEXT NOT NULL,
  period TEXT,
  appraiser_staff_id INTEGER REFERENCES staff(id),
  rating TEXT,
  outcome TEXT,
  strengths TEXT,
  development_areas TEXT,
  objectives TEXT,
  next_appraisal_due TEXT,
  status TEXT NOT NULL DEFAULT 'completed', -- planned|completed
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Storage-area condition inspections (reagent/consumable/sample storage).
CREATE TABLE IF NOT EXISTS storage_inspections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inspection_number TEXT NOT NULL UNIQUE,
  inspection_date TEXT NOT NULL,
  location_id INTEGER REFERENCES locations(id),
  storage_area TEXT,
  inspected_by_staff_id INTEGER REFERENCES staff(id),
  cold_storage_adequate INTEGER DEFAULT 0,
  temperature_monitored INTEGER DEFAULT 0,
  humidity_monitored INTEGER DEFAULT 0,
  ventilation_adequate INTEGER DEFAULT 0,
  access_controlled INTEGER DEFAULT 0,
  organised_fefo INTEGER DEFAULT 0,
  outcome TEXT,                      -- pass|action_required|fail
  findings TEXT,
  corrective_action TEXT,
  next_due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- open|closed
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- Regulatory registrations & licences (facility / organisational). The
-- issuing body is free text so each laboratory names its own regulators.
CREATE TABLE IF NOT EXISTS regulatory_registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registration_number TEXT NOT NULL UNIQUE,
  credential_type TEXT,             -- facility_licence|accreditation|practice_registration|permit|certification|other
  title TEXT NOT NULL,
  issuing_body TEXT,
  reference TEXT,
  issue_date TEXT,
  expiry_date TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'active', -- active|expired|pending_renewal|withdrawn
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // Default Dennis settings: strict hybrid policy. Ollama (offline) is the default
  // runtime and is enabled; online AI is disabled by default and, even once
  // enabled, is restricted to SOP/document analysis only (never operational data).
  // INSERT OR IGNORE so operator changes are preserved across restarts.
  const dennisDefaults: Array<[string, string]> = [
    ['dennis.mode', 'Hybrid recommended'],
    ['dennis.local.enabled', 'true'],
    ['dennis.local.provider', 'ollama'],
    ['dennis.local.endpoint', 'http://localhost:11434'],
    ['dennis.local.chatModel', 'llama3.1'],
    ['dennis.local.embedModel', 'nomic-embed-text'],
    ['dennis.online.enabled', 'false'],
    ['dennis.online.provider', 'anthropic'],
    ['dennis.online.endpoint', ''],
    ['dennis.online.model', 'claude-sonnet-4-6'],
    ['dennis.online.apiKey', ''],
    ['dennis.online.confirmRequired', 'true'],
  ];
  const dset = database.prepare('INSERT OR IGNORE INTO dennis_settings (setting_key, setting_value) VALUES (?, ?)');
  for (const [k, v] of dennisDefaults) dset.run(k, v);

  // One-time policy enforcement (strict hybrid). Runs once per database so it
  // does not repeatedly override later operator choices: enable Ollama by
  // default, migrate the mode vocabulary to the three supported modes, and make
  // sure online AI starts disabled.
  const policyApplied = database.prepare("SELECT setting_value FROM dennis_settings WHERE setting_key = 'dennis.policy.v2'").get() as { setting_value: string } | undefined;
  if (!policyApplied) {
    const cur = (k: string) => (database.prepare('SELECT setting_value FROM dennis_settings WHERE setting_key = ?').get(k) as { setting_value: string } | undefined)?.setting_value;
    const put = database.prepare(`INSERT INTO dennis_settings (setting_key, setting_value) VALUES (?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`);
    const modeMap: Record<string, string> = { 'Offline only': 'Offline only', 'Online only': 'Online drafting only', 'Hybrid': 'Hybrid recommended', 'Hybrid recommended': 'Hybrid recommended', 'Online drafting only': 'Online drafting only' };
    const oldMode = cur('dennis.mode') || 'Hybrid recommended';
    put.run('dennis.mode', modeMap[oldMode] || 'Hybrid recommended');
    put.run('dennis.local.enabled', 'true');
    put.run('dennis.online.enabled', 'false');
    put.run('dennis.policy.v2', 'applied');
  }

  // Phase 4: link maintenance records to a schedule and capture the servicer.
  // Placed at the end of migrate() so equipment_maintenance_records (created in a
  // later schema block) already exists.
  const maintCols = new Set((database.prepare("PRAGMA table_info(equipment_maintenance_records)").all() as Array<{ name: string }>).map(c => c.name));
  if (!maintCols.has('schedule_id')) database.exec('ALTER TABLE equipment_maintenance_records ADD COLUMN schedule_id INTEGER REFERENCES equipment_schedules(id)');
  if (!maintCols.has('service_provider')) database.exec('ALTER TABLE equipment_maintenance_records ADD COLUMN service_provider TEXT');
  if (!maintCols.has('provider_type')) database.exec('ALTER TABLE equipment_maintenance_records ADD COLUMN provider_type TEXT');

  // -------------------------------------------------------------------
  // Attestation: bind each signature to the authenticated user account so
  // one staff can never sign on behalf of another (ISO 15189:2022 §8.3.3).
  // -------------------------------------------------------------------
  const attestCols = new Set((database.prepare("PRAGMA table_info(document_attestations)").all() as Array<{ name: string }>).map(c => c.name));
  if (!attestCols.has('signed_by_user_id')) database.exec('ALTER TABLE document_attestations ADD COLUMN signed_by_user_id INTEGER REFERENCES users(id)');

  // -------------------------------------------------------------------
  // Central archive of records (SECHPO051 §5.4/§5.5): a single register of
  // every archived record/report/backup no matter which module produced it.
  // Any module (documents, monthly reports, equipment, results, backup) can
  // insert here; retrieval is done from Documents & Records.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS central_archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  archive_type TEXT NOT NULL,          -- record | report | patient_results | backup | evidence | other
  source_module TEXT,                  -- documents | monthly_reports | equipment | records_reports | records | information_management | ...
  source_record_type TEXT,             -- table name in the source module
  source_record_id TEXT,               -- id in the source module (as text)
  period_start TEXT,                   -- start of the period the archive covers (patient results / reports)
  period_end TEXT,                     -- end of the period covered
  retention_period_months INTEGER,     -- retention in months (nullable)
  retention_until TEXT,                -- explicit retention expiry date
  file_id INTEGER REFERENCES files(id),-- local uploaded archive file (excel/csv/zip/pdf/…)
  cloud_url TEXT,                      -- link to an off-site / cloud copy
  cloud_provider TEXT,                 -- e.g. Google Drive, OneDrive, S3, network share
  storage_location TEXT,               -- free-text physical / logical storage location
  format TEXT,                         -- excel | csv | pdf | zip | xml | image | multi | other
  size_bytes INTEGER,
  archived_by_staff_id INTEGER REFERENCES staff(id),
  archived_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'archived', -- archived | retrieved | superseded | destroyed
  is_automatic INTEGER NOT NULL DEFAULT 0, -- 1 = archive_type was created automatically by the system
  linked_record_id INTEGER REFERENCES record_register(id),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_central_archives_module ON central_archives(source_module);
CREATE INDEX IF NOT EXISTS idx_central_archives_type ON central_archives(archive_type);
CREATE INDEX IF NOT EXISTS idx_central_archives_date ON central_archives(archived_at);

CREATE TABLE IF NOT EXISTS central_archive_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_key TEXT NOT NULL UNIQUE,   -- e.g. patient_results, monthly_reports
  title TEXT NOT NULL,
  archive_type TEXT NOT NULL,
  frequency TEXT NOT NULL,             -- weekly | monthly | quarterly | biannual | annual
  retention_period_months INTEGER,
  format TEXT,                         -- excel | csv | zip
  responsible_staff_id INTEGER REFERENCES staff(id),
  cloud_url_template TEXT,
  last_run_at TEXT,
  next_run_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // -------------------------------------------------------------------
  // Ethical Declaration Forms (Code of Conduct upload flow).
  // Quality/Lab Manager/Admin uploads master declaration forms; every
  // active staff is expected to read and sign each form; signatures are
  // strictly personal (bound to authenticated user, like attestations).
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS ethical_declaration_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  form_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  form_type TEXT NOT NULL,            -- code_of_conduct | impartiality | confidentiality | conflict_of_interest | adherence | other
  description TEXT,
  version TEXT,
  effective_date TEXT,
  review_frequency_months INTEGER,
  next_review_date TEXT,
  file_id INTEGER REFERENCES files(id),
  linked_document_id INTEGER REFERENCES documents(id),
  requires_annual_reaffirmation INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active', -- draft | active | obsolete
  uploaded_by_staff_id INTEGER REFERENCES staff(id),
  uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS ethical_declaration_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id INTEGER NOT NULL REFERENCES ethical_declaration_forms(id),
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  signed_by_user_id INTEGER REFERENCES users(id),
  signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  conflict_declared INTEGER NOT NULL DEFAULT 0,
  conflict_details TEXT,
  affirmation_text TEXT,
  notes TEXT,
  UNIQUE (form_id, staff_id)
);
CREATE INDEX IF NOT EXISTS idx_ethical_signatures_staff ON ethical_declaration_signatures(staff_id);
`);

  // -------------------------------------------------------------------
  // Organogram — laboratory continuity plan for the absence of key
  // personnel (ISO 15189:2022 §5.1.6 / §6.2). Each key position is
  // linked to a documented continuity arrangement. The organogram/
  // deputisation itself remains in the positions + assignments tables.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS continuity_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_number TEXT NOT NULL UNIQUE,
  position_id INTEGER REFERENCES positions(id),
  key_role TEXT NOT NULL,             -- Laboratory Manager | Quality Manager | Unit Supervisor | Blood Bank Unit Supervisor | ...
  deputy_position_id INTEGER REFERENCES positions(id),
  deputy_staff_id INTEGER REFERENCES staff(id),
  acting_arrangement TEXT,            -- Description of who acts and how
  authority_scope TEXT,               -- What decisions the acting person can make
  handover_procedure TEXT,            -- Handover / brief procedure summary
  activation_trigger TEXT,            -- Circumstances that trigger the continuity plan
  training_status TEXT,               -- ready | in_progress | not_ready
  last_tested_date TEXT,              -- Last time this plan was simulated / tested
  next_review_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // -------------------------------------------------------------------
  // Quality & Technical Records Review (Organisation & Leadership).
  // The lab configures a review frequency per record area; a review
  // pulls indicators from every module and connects findings to NC/CAPA.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS qt_review_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  area_key TEXT NOT NULL UNIQUE,          -- previous_actions | corrective_actions | personnel_reports | environmental | sample_rejection | equipment | iqc | eqa | quality_indicators | complaints | improvement | routine_review
  area_label TEXT NOT NULL,
  frequency TEXT NOT NULL,                -- daily | weekly | monthly | quarterly | biannual | annual
  responsible_staff_id INTEGER REFERENCES staff(id),
  next_review_date TEXT,
  last_review_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS qt_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_number TEXT NOT NULL UNIQUE,
  area_key TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  data_snapshot TEXT,                     -- JSON snapshot of aggregated data used for the review
  findings TEXT,
  recurrent_problems TEXT,
  actions_planned TEXT,
  status TEXT NOT NULL DEFAULT 'draft',   -- draft | in_progress | completed | followed_up
  linked_nc_id INTEGER REFERENCES nonconforming_events(id),
  linked_capa_id INTEGER REFERENCES capa_records(id),
  follow_up_due_date TEXT,
  follow_up_status TEXT NOT NULL DEFAULT 'not_required', -- not_required | pending | in_progress | completed
  next_review_due TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_qt_reviews_area ON qt_reviews(area_key);
CREATE INDEX IF NOT EXISTS idx_qt_reviews_period ON qt_reviews(period_start, period_end);
`);

  // Seed the QT-review areas the ISO clause enumerates (idempotent).
  const qtSeeded = (database.prepare('SELECT COUNT(*) c FROM qt_review_configs').get() as { c: number }).c;
  if (qtSeeded === 0) {
    const rows: Array<[string, string, string]> = [
      ['previous_actions', 'Follow-up of actions from previous reviews', 'monthly'],
      ['corrective_actions', 'Corrective actions & risk mitigation status', 'monthly'],
      ['personnel_reports', 'Reports from personnel', 'monthly'],
      ['environmental', 'Environmental monitoring logs', 'monthly'],
      ['sample_rejection', 'Sample rejection records', 'monthly'],
      ['equipment', 'Equipment calibration & maintenance records', 'monthly'],
      ['iqc', 'Internal quality control (IQC) records', 'monthly'],
      ['eqa', 'EQA / inter-laboratory comparisons', 'quarterly'],
      ['quality_indicators', 'Quality indicators', 'monthly'],
      ['complaints', 'Customer complaints & feedback', 'monthly'],
      ['improvement', 'Improvement project outcomes', 'quarterly'],
      ['routine_review', 'Routine review action planning & follow-up', 'monthly'],
    ];
    const stmt = database.prepare('INSERT INTO qt_review_configs (area_key, area_label, frequency, is_active) VALUES (?, ?, ?, 1)');
    for (const [k, l, f] of rows) stmt.run(k, l, f);
  }

  // -------------------------------------------------------------------
  // Budget projections — enriched breakdown that mirrors the ISO scope.
  // -------------------------------------------------------------------
  const budgetCols = new Set((database.prepare("PRAGMA table_info(budget_projections)").all() as Array<{ name: string }>).map(c => c.name));
  const addBudgetCol = (name: string, ddl: string) => { if (!budgetCols.has(name)) database.exec(`ALTER TABLE budget_projections ADD COLUMN ${ddl}`); };
  addBudgetCol('scope', 'scope TEXT');                                 // personnel | scope_of_test | infrastructure | equipment | service_maintenance | quality_assurance | iqc_eqa | materials | other
  addBudgetCol('quantity', 'quantity REAL');
  addBudgetCol('unit_cost', 'unit_cost REAL');
  addBudgetCol('justification', 'justification TEXT');
  addBudgetCol('review_status', "review_status TEXT DEFAULT 'pending'"); // pending | reviewed | approved | rejected
  addBudgetCol('reviewed_by_staff_id', 'reviewed_by_staff_id INTEGER REFERENCES staff(id)');
  addBudgetCol('reviewed_at', 'reviewed_at TEXT');

  // -------------------------------------------------------------------
  // Notifications — richer actionable metadata so clicking a notification
  // can open its source and auto-resolve when the action completes.
  // -------------------------------------------------------------------
  const nnCols = new Set((database.prepare("PRAGMA table_info(notifications)").all() as Array<{ name: string }>).map(c => c.name));
  if (!nnCols.has('action_url')) database.exec('ALTER TABLE notifications ADD COLUMN action_url TEXT');
  if (!nnCols.has('action_label')) database.exec('ALTER TABLE notifications ADD COLUMN action_label TEXT');
  if (!nnCols.has('auto_resolve_key')) database.exec('ALTER TABLE notifications ADD COLUMN auto_resolve_key TEXT');

  // -------------------------------------------------------------------
  // Sync-ready schema (offline-first hybrid architecture, Phase 3).
  //
  // DORMANT scaffolding — nothing here changes application behaviour today.
  // It equips core record tables with the fields a future multi-node / cloud
  // synchronization engine needs (a globally-unique id, updated_at, and a
  // soft-delete marker), plus a change-log table (sync_outbox) and a stable
  // per-host node id. No code reads or writes the outbox yet; sync stays off
  // until it is built. See docs/HYBRID_ARCHITECTURE_PLAN.md and
  // docs/SYNC_READY_SCHEMA.md.
  // -------------------------------------------------------------------

  // Change-log / outbox. Empty and unused until synchronization is switched on.
  database.exec(`
CREATE TABLE IF NOT EXISTS sync_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_table TEXT NOT NULL,
  entity_uuid TEXT,
  entity_id INTEGER,
  operation TEXT NOT NULL,                        -- insert | update | delete
  payload TEXT,                                   -- optional JSON snapshot
  origin_node TEXT,                               -- node id that produced the change
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  synced_at TEXT,
  sync_status TEXT NOT NULL DEFAULT 'pending'     -- pending | synced | failed
);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(sync_status);
`);

  // A single SQL expression that produces an RFC 4122 v4 UUID. Used to backfill
  // existing rows and (via a trigger) auto-assign new ones, so a non-constant
  // default is not required (SQLite disallows those in ALTER ADD COLUMN).
  const UUID_V4 =
    "lower(substr(hex(randomblob(4)),1,8)||'-'||substr(hex(randomblob(2)),1,4)||'-4'||" +
    "substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',1+(abs(random())%4),1)||" +
    "substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)))";

  // Stable identity for this host/node. Seeded once; attributes changes later.
  database.exec(`INSERT OR IGNORE INTO settings (key, value) VALUES ('syncNodeId', ${UUID_V4})`);

  // Capture switch: a single-row flag the sync engine flips off while it applies
  // pulled cloud changes, so those writes are not re-captured into the outbox and
  // echoed back. Default on. (SYNCABLE_TABLES is shared with the sync engine.)
  database.exec(`CREATE TABLE IF NOT EXISTS sync_control (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  database.exec(`INSERT OR IGNORE INTO sync_control (key, value) VALUES ('capture', '1')`);

  for (const table of SYNCABLE_TABLES) {
    const cols = new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));
    if (cols.size === 0) continue; // table absent in this build — skip safely
    if (!cols.has('uuid')) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN uuid TEXT`);
      // Backfill before the unique index so every existing row is populated.
      database.exec(`UPDATE ${table} SET uuid = ${UUID_V4} WHERE uuid IS NULL`);
    }
    if (!cols.has('updated_at')) database.exec(`ALTER TABLE ${table} ADD COLUMN updated_at TEXT`);
    if (!cols.has('deleted_at')) database.exec(`ALTER TABLE ${table} ADD COLUMN deleted_at TEXT`);
    database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_uuid ON ${table}(uuid)`);
    // Keep readiness continuous while sync is dormant: any future row inserted
    // by existing (unmodified) code still receives a uuid, transparently.
    database.exec(
      `CREATE TRIGGER IF NOT EXISTS trg_${table}_uuid AFTER INSERT ON ${table} ` +
      `WHEN NEW.uuid IS NULL BEGIN UPDATE ${table} SET uuid = ${UUID_V4} WHERE rowid = NEW.rowid; END`
    );
  }

  // Files also carry a globally-unique id (but no outbox capture): the bytes of a
  // document version's file travel to other hosts inside the version's synced
  // record, and the uuid lets the receiving host recognise a file it already has.
  {
    const fileCols = new Set((database.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>).map(c => c.name));
    if (!fileCols.has('uuid')) {
      database.exec('ALTER TABLE files ADD COLUMN uuid TEXT');
      database.exec(`UPDATE files SET uuid = ${UUID_V4} WHERE uuid IS NULL`);
    }
    database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_files_uuid ON files(uuid)');
    database.exec(
      'CREATE TRIGGER IF NOT EXISTS trg_files_uuid AFTER INSERT ON files ' +
      `WHEN NEW.uuid IS NULL BEGIN UPDATE files SET uuid = ${UUID_V4} WHERE rowid = NEW.rowid; END`
    );
  }

  // Change-data-capture into sync_outbox. Installed ONLY when synchronization is
  // enabled (SECH_LIMS_SYNC_ENABLED) so there is zero write overhead or table
  // growth while sync is off; toggling the flag off cleanly drops the triggers.
  // Writing an outbox row is purely local — it sends nothing anywhere. The
  // outbox is drained by the sync engine, which is a stub today. When enabled, a
  // fresh insert also produces an 'update' entry from the uuid-backfill trigger;
  // that is harmless because the engine reconciles by uuid.
  const nodeExpr = "(SELECT value FROM settings WHERE key = 'syncNodeId')";
  for (const table of SYNCABLE_TABLES) {
    const present = (database.prepare(`PRAGMA table_info(${table})`).all() as Array<unknown>).length > 0;
    if (!present) continue;
    const ai = `trg_${table}_outbox_ai`, au = `trg_${table}_outbox_au`, ad = `trg_${table}_outbox_ad`;
    if (config.sync.enabled) {
      // SQLite does not guarantee the fire order of multiple AFTER INSERT
      // triggers, and NEW.uuid always reflects the inserted (null) value — so a
      // separate insert-capture trigger cannot reliably see the uuid the backfill
      // assigns. Instead, capture on UPDATE: the uuid-backfill trigger's own
      // UPDATE (OLD.uuid NULL -> NEW.uuid set) is recorded as the 'insert' event
      // with a guaranteed uuid, and every genuine edit (OLD.uuid already set) as
      // an 'update'. This yields exactly one outbox row per logical change.
      // The WHEN guard lets the sync engine suppress capture while applying
      // pulled changes (sync_control.capture = '0'), preventing echo loops.
      const captureOn = `(SELECT value FROM sync_control WHERE key = 'capture') = '1'`;
      database.exec(`DROP TRIGGER IF EXISTS ${ai}`);
      database.exec(
        `CREATE TRIGGER IF NOT EXISTS ${au} AFTER UPDATE ON ${table} WHEN ${captureOn} BEGIN ` +
        `INSERT INTO sync_outbox (entity_table, entity_uuid, entity_id, operation, origin_node) ` +
        `VALUES ('${table}', NEW.uuid, NEW.id, CASE WHEN OLD.uuid IS NULL THEN 'insert' ELSE 'update' END, ${nodeExpr}); END`
      );
      database.exec(
        `CREATE TRIGGER IF NOT EXISTS ${ad} AFTER DELETE ON ${table} WHEN ${captureOn} BEGIN ` +
        `INSERT INTO sync_outbox (entity_table, entity_uuid, entity_id, operation, origin_node) ` +
        `VALUES ('${table}', OLD.uuid, OLD.id, 'delete', ${nodeExpr}); END`
      );
    } else {
      database.exec(`DROP TRIGGER IF EXISTS ${ai}`);
      database.exec(`DROP TRIGGER IF EXISTS ${au}`);
      database.exec(`DROP TRIGGER IF EXISTS ${ad}`);
    }
  }

  // Remote Staff Portal (R2): per-staff remote-access flag + optional scope
  // (a JSON allowlist of module keys; null = all the tier/permission allow).
  const staffRemoteCols = new Set((database.prepare('PRAGMA table_info(staff)').all() as Array<{ name: string }>).map(c => c.name));
  if (!staffRemoteCols.has('remote_enabled')) database.exec('ALTER TABLE staff ADD COLUMN remote_enabled INTEGER NOT NULL DEFAULT 0');
  if (!staffRemoteCols.has('remote_scope')) database.exec('ALTER TABLE staff ADD COLUMN remote_scope TEXT');

  // Leave requests (R4/R5): created when a remote leave.request submission is
  // approved. A minimal Host record; a fuller leave module can build on it later.
  database.exec(`
CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  leave_type TEXT,
  start_date TEXT,
  end_date TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS inventory_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  item_name TEXT,
  inventory_item_id INTEGER REFERENCES inventory_items(id),
  quantity REAL,
  unit TEXT,
  section_id INTEGER REFERENCES sections(id),
  justification TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_by_staff_id INTEGER REFERENCES staff(id),
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);

  // ────────────────────────────────────────────────────────────────────────
  // Phase 2 Companion App expansion — Staff Self-Service, Digital Forms Engine,
  // Electronic Signatures, QR Infrastructure and Push Notification framework.
  // All additive (CREATE TABLE IF NOT EXISTS), so existing databases upgrade in
  // place. Records are written through the existing Host services, so they land
  // in the same audit trail and sync as every other module.
  // ────────────────────────────────────────────────────────────────────────
  database.exec(`
-- Electronic signatures: a tamper-evident record captured at the moment a user
-- signs a regulated action (approvals, completions, acknowledgements). Bound to
-- the target record by (module_key, record_type, record_id) and to the actor.
CREATE TABLE IF NOT EXISTS e_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  module_key TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  meaning TEXT,
  user_id INTEGER REFERENCES users(id),
  staff_id INTEGER REFERENCES staff(id),
  signer_name TEXT,
  signature_image_file_id INTEGER REFERENCES files(id),
  device_info TEXT,
  ip_address TEXT,
  audit_log_id INTEGER,
  signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_esign_record ON e_signatures(module_key, record_type, record_id);

-- QR code registry: one stable token per physical/logical entity. The token is
-- resolvable now (backend complete); scanning becomes live the moment a secure
-- (HTTPS) camera context is available — no backend change required.
CREATE TABLE IF NOT EXISTS qr_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  label TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(entity_type, entity_id)
);

-- Web/native push subscriptions. Stored now so that when an HTTPS tunnel is in
-- place the notification framework can deliver to these endpoints unchanged.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  staff_id INTEGER REFERENCES staff(id),
  platform TEXT NOT NULL DEFAULT 'web',
  endpoint TEXT NOT NULL,
  p256dh TEXT,
  auth TEXT,
  device_info TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, endpoint)
);

-- Outbound push delivery queue: server-side event generation with retry. Rows
-- are created now; an HTTPS-connected delivery worker drains them later.
CREATE TABLE IF NOT EXISTS push_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id INTEGER REFERENCES notifications(id),
  user_id INTEGER REFERENCES users(id),
  title TEXT NOT NULL,
  body TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  payload TEXT,
  scheduled_for TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  last_error TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Organisational announcements broadcast to staff, optionally scoped to a
-- department/section/role. Read receipts tracked per staff member.
CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT,
  category TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  audience_role_key TEXT,
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  requires_acknowledgement INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'published',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS announcement_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  announcement_id INTEGER NOT NULL REFERENCES announcements(id),
  staff_id INTEGER REFERENCES staff(id),
  user_id INTEGER REFERENCES users(id),
  read_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_at TEXT,
  UNIQUE(announcement_id, user_id)
);

-- Clock in/out events (attendance). GPS optional and configurable; coordinates
-- are stored only when the device provides them.
CREATE TABLE IF NOT EXISTS clock_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  user_id INTEGER REFERENCES users(id),
  event_type TEXT NOT NULL,
  event_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  latitude REAL,
  longitude REAL,
  accuracy_m REAL,
  location_label TEXT,
  device_info TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_clock_staff ON clock_events(staff_id, event_at);

-- Dynamic Digital Forms Engine. Templates are authored as JSON schemas (sections
-- → fields) and rendered by the client; submissions store the answers as JSON so
-- new operational forms can be created without any application update.
CREATE TABLE IF NOT EXISTS form_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT,
  description TEXT,
  module_key TEXT,
  schema_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  requires_signature INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS form_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_number TEXT,
  template_id INTEGER NOT NULL REFERENCES form_templates(id),
  template_key TEXT NOT NULL,
  template_version INTEGER NOT NULL DEFAULT 1,
  answers_json TEXT NOT NULL,
  result TEXT,
  status TEXT NOT NULL DEFAULT 'submitted',
  submitted_by_staff_id INTEGER REFERENCES staff(id),
  submitted_by_user_id INTEGER REFERENCES users(id),
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  signature_id INTEGER REFERENCES e_signatures(id),
  reviewed_by_staff_id INTEGER REFERENCES staff(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_form_sub_template ON form_submissions(template_key, created_at);
`);

  // leave_requests predates this phase as a minimal record; extend it with the
  // columns a full self-service leave workflow needs.
  const leaveCols = new Set((database.prepare('PRAGMA table_info(leave_requests)').all() as Array<{ name: string }>).map(c => c.name));
  if (!leaveCols.has('days')) database.exec('ALTER TABLE leave_requests ADD COLUMN days REAL');
  if (!leaveCols.has('created_by')) database.exec('ALTER TABLE leave_requests ADD COLUMN created_by INTEGER REFERENCES users(id)');
  if (!leaveCols.has('decision_notes')) database.exec('ALTER TABLE leave_requests ADD COLUMN decision_notes TEXT');
  if (!leaveCols.has('updated_at')) database.exec('ALTER TABLE leave_requests ADD COLUMN updated_at TEXT');

  const invReqCols = new Set((database.prepare('PRAGMA table_info(inventory_requests)').all() as Array<{ name: string }>).map(c => c.name));
  if (!invReqCols.has('created_by')) database.exec('ALTER TABLE inventory_requests ADD COLUMN created_by INTEGER REFERENCES users(id)');
  if (!invReqCols.has('decision_notes')) database.exec('ALTER TABLE inventory_requests ADD COLUMN decision_notes TEXT');
  if (!invReqCols.has('needed_by')) database.exec('ALTER TABLE inventory_requests ADD COLUMN needed_by TEXT');
  if (!invReqCols.has('updated_at')) database.exec('ALTER TABLE inventory_requests ADD COLUMN updated_at TEXT');

  // Emergency contact + license fields staff can self-update from mobile.
  const staffSelfCols = new Set((database.prepare('PRAGMA table_info(staff)').all() as Array<{ name: string }>).map(c => c.name));
  if (!staffSelfCols.has('emergency_contact')) database.exec('ALTER TABLE staff ADD COLUMN emergency_contact TEXT');
  if (!staffSelfCols.has('emergency_contact_phone')) database.exec('ALTER TABLE staff ADD COLUMN emergency_contact_phone TEXT');
  if (!staffSelfCols.has('emergency_contact_relation')) database.exec('ALTER TABLE staff ADD COLUMN emergency_contact_relation TEXT');
  if (!staffSelfCols.has('professional_licence')) database.exec('ALTER TABLE staff ADD COLUMN professional_licence TEXT');
  if (!staffSelfCols.has('licence_expiry_date')) database.exec('ALTER TABLE staff ADD COLUMN licence_expiry_date TEXT');
  if (!staffSelfCols.has('professional_regulator')) database.exec('ALTER TABLE staff ADD COLUMN professional_regulator TEXT');
  // Signature on file: each staff member uploads their signature once; it is
  // then reused for every electronic signing in place of drawing one each time.
  if (!staffSelfCols.has('signature_file_id')) database.exec('ALTER TABLE staff ADD COLUMN signature_file_id INTEGER REFERENCES files(id)');
  // Passport photograph. A personnel file has carried one on paper for as long
  // as personnel files have existed — it is how a laboratory confirms the
  // person at the bench is the person on the record, and what an ID badge and
  // a printed register are made from. Stored like the signature: one file id
  // on the staff row, uploaded by its subject, replaced rather than versioned.
  if (!staffSelfCols.has('photo_file_id')) database.exec('ALTER TABLE staff ADD COLUMN photo_file_id INTEGER REFERENCES files(id)');

  // Why somebody left, and when.
  //
  // "Retired" is a specific thing in a laboratory — a career ending at pension
  // age — and it is not what happens to most people who leave. A transfer to
  // another facility, the end of an internship, a dismissal and a death are
  // different events with different consequences for the record, and an
  // assessor asking why a name disappeared from the roster is entitled to the
  // real answer. So leaving the active register is one act with a stated
  // reason, rather than a single flag called "retired".
  if (!staffSelfCols.has('exit_reason')) database.exec('ALTER TABLE staff ADD COLUMN exit_reason TEXT');
  if (!staffSelfCols.has('exit_date')) database.exec('ALTER TABLE staff ADD COLUMN exit_date TEXT');
  if (!staffSelfCols.has('exit_notes')) database.exec('ALTER TABLE staff ADD COLUMN exit_notes TEXT');
  if (!staffSelfCols.has('exit_recorded_at')) database.exec('ALTER TABLE staff ADD COLUMN exit_recorded_at TEXT');
  if (!staffSelfCols.has('exit_recorded_by')) database.exec('ALTER TABLE staff ADD COLUMN exit_recorded_by INTEGER REFERENCES users(id)');

  // Staff-declared training and CPD.
  //
  // The training register belongs to the laboratory: management schedules an
  // event, records who attended, keeps the evidence. But a great deal of a
  // scientist's continuing professional development happens outside that
  // register — a weekend course, a webinar, a conference, a qualification
  // taken in their own time — and until now there was nowhere for it to go.
  // The person it belongs to could not put it on their own file, so at
  // appraisal it did not exist.
  //
  // This is that place, and it is deliberately separate from `training_events`
  // rather than mixed into it: a record somebody entered about themselves is
  // not the same evidence as one the laboratory ran and witnessed. It carries
  // its own verification state so Personnel Management can confirm it against
  // the certificate, and until they do it reads as declared, not proven.
  database.exec(`CREATE TABLE IF NOT EXISTS staff_cpd_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id),
    title TEXT NOT NULL,
    provider TEXT,
    training_type TEXT NOT NULL DEFAULT 'external_course',
    start_date TEXT,
    end_date TEXT,
    hours REAL,
    location TEXT,
    description TEXT,
    file_id INTEGER REFERENCES files(id),
    verification_status TEXT NOT NULL DEFAULT 'declared',
    verified_by_staff_id INTEGER REFERENCES staff(id),
    verified_at TEXT,
    verifier_remarks TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT
  );`);
  database.exec('CREATE INDEX IF NOT EXISTS idx_staff_cpd_staff ON staff_cpd_records(staff_id)');

  // Who added a staff document, and whether the person it is about added it
  // themselves. Personnel Management verifies either way, but a file the
  // subject uploaded is a claim awaiting confirmation rather than a record the
  // laboratory placed there, and the register should be able to say which.
  const staffDocCols = new Set((database.prepare('PRAGMA table_info(staff_documents)').all() as Array<{ name: string }>).map(c => c.name));
  if (!staffDocCols.has('source')) database.exec("ALTER TABLE staff_documents ADD COLUMN source TEXT NOT NULL DEFAULT 'register'");

  // ===================================================================
  // Complaints — ISO 15189:2022 §7.4
  // -------------------------------------------------------------------
  // The clause asks for more than a description and a status. It asks the
  // laboratory to acknowledge receipt, to keep a record of what was done, to
  // have the decision taken by people NOT involved in the activity complained
  // about, and to formally tell the complainant when handling has finished.
  // None of that could be recorded before, so none of it could be shown to an
  // assessor. Each column below is one of those obligations.
  // ===================================================================
  const complaintCols = new Set((database.prepare('PRAGMA table_info(complaints)').all() as Array<{ name: string }>).map(c => c.name));
  // How serious, and whether a patient was affected — this is what decides
  // priority and whether a nonconformity has to be raised alongside.
  if (!complaintCols.has('severity')) database.exec("ALTER TABLE complaints ADD COLUMN severity TEXT NOT NULL DEFAULT 'moderate'");
  if (!complaintCols.has('patient_affected')) database.exec('ALTER TABLE complaints ADD COLUMN patient_affected INTEGER NOT NULL DEFAULT 0');
  // Where the record has got to, and what it owes by when.
  if (!complaintCols.has('stage')) database.exec("ALTER TABLE complaints ADD COLUMN stage TEXT NOT NULL DEFAULT 'received'");
  if (!complaintCols.has('acknowledgement_due_date')) database.exec('ALTER TABLE complaints ADD COLUMN acknowledgement_due_date TEXT');
  if (!complaintCols.has('resolution_due_date')) database.exec('ALTER TABLE complaints ADD COLUMN resolution_due_date TEXT');
  // Acknowledgement of receipt.
  if (!complaintCols.has('acknowledged_at')) database.exec('ALTER TABLE complaints ADD COLUMN acknowledged_at TEXT');
  if (!complaintCols.has('acknowledged_by_staff_id')) database.exec('ALTER TABLE complaints ADD COLUMN acknowledged_by_staff_id INTEGER REFERENCES staff(id)');
  if (!complaintCols.has('acknowledgement_method')) database.exec('ALTER TABLE complaints ADD COLUMN acknowledgement_method TEXT');
  if (!complaintCols.has('acknowledgement_note')) database.exec('ALTER TABLE complaints ADD COLUMN acknowledgement_note TEXT');
  // The independent review. The reviewer must not be the investigator, and the
  // system refuses to record it otherwise — that is the whole point of it.
  if (!complaintCols.has('reviewed_by_staff_id')) database.exec('ALTER TABLE complaints ADD COLUMN reviewed_by_staff_id INTEGER REFERENCES staff(id)');
  if (!complaintCols.has('reviewed_at')) database.exec('ALTER TABLE complaints ADD COLUMN reviewed_at TEXT');
  if (!complaintCols.has('review_notes')) database.exec('ALTER TABLE complaints ADD COLUMN review_notes TEXT');
  if (!complaintCols.has('outcome')) database.exec('ALTER TABLE complaints ADD COLUMN outcome TEXT');
  // Telling the complainant the outcome — the formal end of handling.
  if (!complaintCols.has('outcome_communicated_at')) database.exec('ALTER TABLE complaints ADD COLUMN outcome_communicated_at TEXT');
  if (!complaintCols.has('outcome_communicated_by_staff_id')) database.exec('ALTER TABLE complaints ADD COLUMN outcome_communicated_by_staff_id INTEGER REFERENCES staff(id)');
  if (!complaintCols.has('outcome_method')) database.exec('ALTER TABLE complaints ADD COLUMN outcome_method TEXT');
  if (!complaintCols.has('outcome_summary')) database.exec('ALTER TABLE complaints ADD COLUMN outcome_summary TEXT');
  if (!complaintCols.has('investigated_at')) database.exec('ALTER TABLE complaints ADD COLUMN investigated_at TEXT');
  if (!complaintCols.has('investigated_by_staff_id')) database.exec('ALTER TABLE complaints ADD COLUMN investigated_by_staff_id INTEGER REFERENCES staff(id)');
  if (!complaintCols.has('closed_by_user_id')) database.exec('ALTER TABLE complaints ADD COLUMN closed_by_user_id INTEGER REFERENCES users(id)');
  // Records already in the table pre-date the stage column; place them by what
  // they already carry so an existing register does not all read "received".
  database.exec(`UPDATE complaints SET stage = CASE
      WHEN closed_at IS NOT NULL OR status = 'closed' THEN 'closed'
      WHEN investigation_summary IS NOT NULL AND TRIM(investigation_summary) != '' THEN 'awaiting_review'
      WHEN assigned_to_staff_id IS NOT NULL THEN 'under_investigation'
      ELSE 'received' END
    WHERE stage IS NULL OR stage = ''`);

  // Every step anybody took on a complaint, in order. The clause wants the
  // record of "the actions taken"; a column that gets overwritten is not that.
  database.exec(`
CREATE TABLE IF NOT EXISTS complaint_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  complaint_id INTEGER NOT NULL REFERENCES complaints(id),
  event_type TEXT NOT NULL,
  from_stage TEXT,
  to_stage TEXT,
  note TEXT,
  actor_staff_id INTEGER REFERENCES staff(id),
  actor_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_complaint_events_complaint ON complaint_events(complaint_id, id);
`);

  // ===================================================================
  // Core laboratory documents
  // -------------------------------------------------------------------
  // The Quality Manual, the Laboratory Handbook and the Safety Manual are the
  // documents a laboratory is asked for first, and every one of them is an
  // ordinary controlled document that already lives in the register. What was
  // missing was the connection: the Core Documents screen matched on the
  // document TYPE string, so a manual filed as "Policy" or "Manual" simply did
  // not appear, and the only offered remedy was to upload it a second time.
  //
  // A slot is a named place a laboratory expects a document to be. It points at
  // one document in the register — chosen from what is already there — and the
  // set of slots is the laboratory's own, because the three standard ones are
  // not the only documents a laboratory calls core.
  // ===================================================================
  database.exec(`
CREATE TABLE IF NOT EXISTS core_document_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  description TEXT,
  document_type TEXT,
  document_id INTEGER REFERENCES documents(id),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 0,
  assigned_at TEXT,
  assigned_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);
  // The three every laboratory has. `is_system` only stops them being deleted;
  // they can be renamed and re-pointed like any other.
  const seedSlot = database.prepare(`INSERT OR IGNORE INTO core_document_slots (slot_key, label, description, document_type, display_order, is_system)
    VALUES (?, ?, ?, ?, ?, 1)`);
  seedSlot.run('quality_manual', 'Quality Manual', 'The scope, structure and policy of the quality management system.', 'Quality Manual', 1);
  seedSlot.run('laboratory_handbook', 'Laboratory Handbook', 'What the laboratory offers and how to use it — the users\' guide to the service.', 'Handbook', 2);
  seedSlot.run('safety_manual', 'Safety Manual', 'How the laboratory keeps its people and its visitors safe.', 'Safety Manual', 3);

  // ===================================================================
  // Where stock physically is
  // -------------------------------------------------------------------
  // "Location" was a flat list nobody could add to, so the field on a new
  // stock item was an empty dropdown. But a laboratory does not store reagents
  // "somewhere" — it stores them on a named shelf, in a named fridge, in a
  // named store or unit, and an assessor asks to be taken to them.
  //
  // So a storage location is a place inside a place: Main Store › Shelf B3,
  // Haematology › Fridge 1 › Door shelf. The tree is the laboratory's own, and
  // a cold-storage place carries the temperature range it is supposed to hold,
  // because that is what the storage-condition record is checked against.
  // ===================================================================
  database.exec(`
CREATE TABLE IF NOT EXISTS storage_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'shelf',
  parent_id INTEGER REFERENCES storage_locations(id),
  section_id INTEGER REFERENCES sections(id),
  code TEXT,
  description TEXT,
  temp_min REAL,
  temp_max REAL,
  is_active INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_storage_locations_parent ON storage_locations(parent_id, display_order);
`);

  // Stock points at a storage location as well as a unit, and may carry the
  // manufacturer's own barcode — see the barcode policy in routes/inventory.ts.
  const invCols = new Set((database.prepare('PRAGMA table_info(inventory_items)').all() as Array<{ name: string }>).map(c => c.name));
  if (!invCols.has('storage_location_id')) database.exec('ALTER TABLE inventory_items ADD COLUMN storage_location_id INTEGER REFERENCES storage_locations(id)');
  // The barcode printed on the product by whoever made it. Some reagents carry
  // one and some do not, so an item may use its own or the system's — never a
  // guess, and never both meaning different things.
  if (!invCols.has('product_barcode')) database.exec('ALTER TABLE inventory_items ADD COLUMN product_barcode TEXT');
  if (!invCols.has('barcode_source')) database.exec("ALTER TABLE inventory_items ADD COLUMN barcode_source TEXT NOT NULL DEFAULT 'system'");
  if (!invCols.has('catalogue_number')) database.exec('ALTER TABLE inventory_items ADD COLUMN catalogue_number TEXT');
  if (!invCols.has('manufacturer')) database.exec('ALTER TABLE inventory_items ADD COLUMN manufacturer TEXT');
  {
    const batchCols = new Set((database.prepare('PRAGMA table_info(inventory_batches)').all() as Array<{ name: string }>).map(c => c.name));
    if (!batchCols.has('storage_location_id')) database.exec('ALTER TABLE inventory_batches ADD COLUMN storage_location_id INTEGER REFERENCES storage_locations(id)');
    if (!batchCols.has('product_barcode')) database.exec('ALTER TABLE inventory_batches ADD COLUMN product_barcode TEXT');

    // A batch has always had a storage_location_id, but it pointed at the old
    // `locations` stub — a table nothing could add a row to, so every attempt
    // to say where a delivery was put away failed the foreign key. SQLite
    // cannot re-point a foreign key in place, so the table is rebuilt against
    // the storage register.
    //
    // The new table is the old table's own CREATE statement with one word
    // changed, so every column any other migration has added comes across
    // untouched; the indexes and triggers are replayed from their own stored
    // definitions afterwards. Any value that does not name a real place is
    // dropped rather than carried forward as a dangling reference.
    const wrongTarget = (database.prepare('PRAGMA foreign_key_list(inventory_batches)').all() as Array<{ from: string; table: string }>)
      .some(fk => fk.from === 'storage_location_id' && fk.table !== 'storage_locations');
    if (wrongTarget) {
      const objects = database.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'inventory_batches' AND sql IS NOT NULL")
        .all() as Array<{ type: string; name: string; sql: string }>;
      const tableSql = objects.find(o => o.type === 'table')!.sql;
      const rebuiltSql = tableSql
        .replace(/CREATE\s+TABLE\s+("inventory_batches"|inventory_batches)/i, 'CREATE TABLE inventory_batches__rebuilt')
        .replace(/(storage_location_id\b[^,)]*?REFERENCES\s+)("locations"|locations)\b/i, '$1storage_locations');
      const carried = (database.prepare('PRAGMA table_info(inventory_batches)').all() as Array<{ name: string }>)
        .map(c => c.name).join(', ');
      database.pragma('foreign_keys = OFF');
      try {
        database.exec(`
DROP TABLE IF EXISTS inventory_batches__rebuilt;
${rebuiltSql};
INSERT INTO inventory_batches__rebuilt (${carried}) SELECT ${carried} FROM inventory_batches;
UPDATE inventory_batches__rebuilt SET storage_location_id = NULL
  WHERE storage_location_id IS NOT NULL
    AND storage_location_id NOT IN (SELECT id FROM storage_locations);
DROP TABLE inventory_batches;
ALTER TABLE inventory_batches__rebuilt RENAME TO inventory_batches;
`);
        for (const o of objects) if (o.type !== 'table') database.exec(o.sql);
      } finally {
        database.pragma('foreign_keys = ON');
      }
    }
  }
  // ===================================================================
  // Running a store, not just listing what is in it.
  //
  // Three things a stock register cannot do without:
  //
  //   · a BIN CARD. Every movement records the balance it left behind, the
  //     way a tally card on the shelf does. Recomputing the balance from the
  //     movements afterwards is not the same thing — a correction, a stock
  //     count or a backdated entry would silently rewrite history.
  //   · an ISSUE VOUCHER. Somebody from a unit comes for a reagent; what
  //     leaves the store is one numbered document naming who took what for
  //     which unit, not a scattering of per-batch movements.
  //   · a STOCK COUNT. What the register says and what is on the shelf part
  //     company, and the difference has to be counted, explained and posted.
  // ===================================================================
  {
    const moveCols = new Set((database.prepare('PRAGMA table_info(inventory_movements)').all() as Array<{ name: string }>).map(c => c.name));
    if (!moveCols.has('balance_after')) database.exec('ALTER TABLE inventory_movements ADD COLUMN balance_after REAL');
    if (!moveCols.has('issue_id')) database.exec('ALTER TABLE inventory_movements ADD COLUMN issue_id INTEGER');
    if (!moveCols.has('unit_cost')) database.exec('ALTER TABLE inventory_movements ADD COLUMN unit_cost REAL');
    if (!moveCols.has('count_id')) database.exec('ALTER TABLE inventory_movements ADD COLUMN count_id INTEGER');
  }

  // Planning parameters. A minimum on its own cannot say when to order: that
  // needs how long the supplier takes, how uncertain demand is, and how often
  // ordering happens. See shared/constants/inventory.ts for the arithmetic.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(inventory_items)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('maximum_stock')) database.exec('ALTER TABLE inventory_items ADD COLUMN maximum_stock REAL');
    if (!cols.has('lead_time_days')) database.exec('ALTER TABLE inventory_items ADD COLUMN lead_time_days INTEGER NOT NULL DEFAULT 30');
    if (!cols.has('review_period_days')) database.exec('ALTER TABLE inventory_items ADD COLUMN review_period_days INTEGER NOT NULL DEFAULT 30');
    if (!cols.has('service_level')) database.exec('ALTER TABLE inventory_items ADD COLUMN service_level REAL NOT NULL DEFAULT 0.95');
    if (!cols.has('unit_cost')) database.exec('ALTER TABLE inventory_items ADD COLUMN unit_cost REAL');
    // A is the few items that carry most of the spend; V is what the
    // laboratory cannot run without. The two together decide how hard a
    // stockout hurts — the standard ABC/VEN pairing used in medical stores.
    if (!cols.has('abc_class')) database.exec('ALTER TABLE inventory_items ADD COLUMN abc_class TEXT');
    if (!cols.has('ven_class')) database.exec("ALTER TABLE inventory_items ADD COLUMN ven_class TEXT NOT NULL DEFAULT 'essential'");
    // Set when somebody has decided the levels by hand and does not want the
    // forecast writing over them.
    if (!cols.has('planning_locked')) database.exec('ALTER TABLE inventory_items ADD COLUMN planning_locked INTEGER NOT NULL DEFAULT 0');
  }

  database.exec(`
CREATE TABLE IF NOT EXISTS stock_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_number TEXT NOT NULL UNIQUE,
  issue_date TEXT NOT NULL,
  section_id INTEGER REFERENCES sections(id),
  issued_to_name TEXT,                       -- who actually came for it
  received_by_staff_id INTEGER REFERENCES staff(id),
  issued_by_user_id INTEGER REFERENCES users(id),
  purpose TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'issued',     -- issued|returned|cancelled
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stock_issue_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES stock_issues(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id),
  quantity REAL NOT NULL,
  unit TEXT,
  unit_cost REAL,
  -- Which lots the quantity actually came out of, oldest expiry first.
  allocation TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_issue_lines_issue ON stock_issue_lines(issue_id);
CREATE INDEX IF NOT EXISTS idx_stock_issues_date ON stock_issues(issue_date);

CREATE TABLE IF NOT EXISTS stock_counts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count_number TEXT NOT NULL UNIQUE,
  count_date TEXT NOT NULL,
  storage_location_id INTEGER REFERENCES storage_locations(id),
  counted_by_staff_id INTEGER REFERENCES staff(id),
  scope TEXT NOT NULL DEFAULT 'full',        -- full|location|category|cycle
  scope_value TEXT,
  status TEXT NOT NULL DEFAULT 'open',       -- open|posted|cancelled
  note TEXT,
  posted_at TEXT,
  posted_by_user_id INTEGER REFERENCES users(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stock_count_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count_id INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id),
  batch_id INTEGER REFERENCES inventory_batches(id),
  system_quantity REAL NOT NULL DEFAULT 0,
  counted_quantity REAL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_count_lines_count ON stock_count_lines(count_id);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_date ON inventory_movements(item_id, movement_date);
`);

  // ===================================================================
  // WHERE STOCK COMES FROM, AND WHERE IT GOES
  //
  // A hospital laboratory rarely buys everything itself. Most draw the
  // bulk of their reagents from the hospital's own main store, and some
  // also receive from a district, regional or national medical store,
  // while still buying a few items direct from a supplier. A receipt
  // that can only name a supplier cannot describe any of that, so the
  // source of a delivery is its own register — configured by the
  // laboratory, alongside a policy saying which kinds it actually uses.
  //
  // The same is true of the other end. Stock is issued to a bench, but
  // also to a hospital department, to another facility, and sometimes to
  // somebody who does not fit any of those and has to be written down.
  // ===================================================================
  database.exec(`
CREATE TABLE IF NOT EXISTS supply_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  -- main_store | external_store | district_store | regional_store |
  -- national_store | donation | other. A supplier is NOT a source here:
  -- suppliers have their own register and are chosen beside this.
  kind TEXT NOT NULL DEFAULT 'main_store',
  code TEXT,
  contact_person TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_supply_sources_active ON supply_sources(is_active, display_order);
`);

  // A delivery says where it came from as well as who supplied it.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(inventory_batches)').all() as Array<{ name: string }>).map(c => c.name));
    // 'supplier' when the laboratory bought it direct, otherwise the kind of
    // store it was drawn from. Kept beside the id so a receipt still reads
    // correctly after a source is renamed or retired.
    if (!cols.has('source_type')) database.exec("ALTER TABLE inventory_batches ADD COLUMN source_type TEXT NOT NULL DEFAULT 'supplier'");
    if (!cols.has('source_id')) database.exec('ALTER TABLE inventory_batches ADD COLUMN source_id INTEGER REFERENCES supply_sources(id)');
    if (!cols.has('source_name')) database.exec('ALTER TABLE inventory_batches ADD COLUMN source_name TEXT');
    // The store's own reference for the delivery — a waybill, a requisition
    // number, an invoice. It is what a query about this receipt is traced by.
    if (!cols.has('reference')) database.exec('ALTER TABLE inventory_batches ADD COLUMN reference TEXT');
    if (!cols.has('unit_cost')) database.exec('ALTER TABLE inventory_batches ADD COLUMN unit_cost REAL');
    // A receipt entered in error is reversed, not erased: the batch stays with
    // its movements and is marked so nothing can be issued from it again.
    if (!cols.has('reversed_at')) database.exec('ALTER TABLE inventory_batches ADD COLUMN reversed_at TEXT');
    if (!cols.has('reversed_by_user_id')) database.exec('ALTER TABLE inventory_batches ADD COLUMN reversed_by_user_id INTEGER REFERENCES users(id)');
    if (!cols.has('reversal_reason')) database.exec('ALTER TABLE inventory_batches ADD COLUMN reversal_reason TEXT');
  }

  // An issue names where it went, which is not always a laboratory unit.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(stock_issues)').all() as Array<{ name: string }>).map(c => c.name));
    // unit | department | facility | other
    if (!cols.has('destination_type')) database.exec("ALTER TABLE stock_issues ADD COLUMN destination_type TEXT NOT NULL DEFAULT 'unit'");
    if (!cols.has('destination_name')) database.exec('ALTER TABLE stock_issues ADD COLUMN destination_name TEXT');
    if (!cols.has('department_id')) database.exec('ALTER TABLE stock_issues ADD COLUMN department_id INTEGER REFERENCES departments(id)');
    // Cancelling a voucher returns every line to the lot it came from and
    // leaves the voucher on the register, marked, with the reason on it.
    if (!cols.has('cancelled_at')) database.exec('ALTER TABLE stock_issues ADD COLUMN cancelled_at TEXT');
    if (!cols.has('cancelled_by_user_id')) database.exec('ALTER TABLE stock_issues ADD COLUMN cancelled_by_user_id INTEGER REFERENCES users(id)');
    if (!cols.has('cancellation_reason')) database.exec('ALTER TABLE stock_issues ADD COLUMN cancellation_reason TEXT');
    // Backfill: every voucher written before destinations existed went to a
    // laboratory unit, because that was the only thing it could name.
    database.exec("UPDATE stock_issues SET destination_type = 'unit' WHERE destination_type IS NULL OR destination_type = ''");
  }

  // A movement posted in error is reversed by its mirror, and both rows say so.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(inventory_movements)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('reversal_of_id')) database.exec('ALTER TABLE inventory_movements ADD COLUMN reversal_of_id INTEGER REFERENCES inventory_movements(id)');
    if (!cols.has('reversed_by_id')) database.exec('ALTER TABLE inventory_movements ADD COLUMN reversed_by_id INTEGER REFERENCES inventory_movements(id)');
  }

  // A stock count is counted blind when the sheet is not to show what the
  // register believes, and can be abandoned without being posted.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(stock_counts)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('blind')) database.exec('ALTER TABLE stock_counts ADD COLUMN blind INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('include_empty')) database.exec('ALTER TABLE stock_counts ADD COLUMN include_empty INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('cancelled_at')) database.exec('ALTER TABLE stock_counts ADD COLUMN cancelled_at TEXT');
    if (!cols.has('cancellation_reason')) database.exec('ALTER TABLE stock_counts ADD COLUMN cancellation_reason TEXT');
  }

  // A counted line says who counted it and when, and a line added at the
  // shelf says it was not on the sheet the register drew up.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(stock_count_lines)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('counted_at')) database.exec('ALTER TABLE stock_count_lines ADD COLUMN counted_at TEXT');
    if (!cols.has('counted_by_user_id')) database.exec('ALTER TABLE stock_count_lines ADD COLUMN counted_by_user_id INTEGER REFERENCES users(id)');
    if (!cols.has('added_manually')) database.exec('ALTER TABLE stock_count_lines ADD COLUMN added_manually INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('note')) database.exec('ALTER TABLE stock_count_lines ADD COLUMN note TEXT');
  }

  // A laboratory that has never set one up gets a store to put things in, so
  // the field is never an empty dropdown again.
  const anyStorage = database.prepare('SELECT COUNT(*) c FROM storage_locations').get() as { c: number };
  if (anyStorage.c === 0) {
    const main = database.prepare("INSERT INTO storage_locations (name, kind, code, description, display_order) VALUES (?, 'store', ?, ?, 1)")
      .run('Main Store', 'STORE', 'The laboratory\'s central store.');
    const storeId = Number(main.lastInsertRowid);
    const shelf = database.prepare("INSERT INTO storage_locations (name, kind, parent_id, code, display_order) VALUES (?, 'shelf', ?, ?, ?)");
    shelf.run('Shelf A', storeId, 'A', 1);
    shelf.run('Shelf B', storeId, 'B', 2);
    database.prepare("INSERT INTO storage_locations (name, kind, parent_id, code, temp_min, temp_max, display_order) VALUES (?, 'refrigerator', ?, ?, 2, 8, 3)")
      .run('Store refrigerator', storeId, 'FR1');
  }

  // A document that already sits in a slot should say so on its own record, so
  // the register can mark it and the viewer can be reached from either side.
  const docCoreCols = new Set((database.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>).map(c => c.name));
  if (!docCoreCols.has('core_slot_key')) database.exec('ALTER TABLE documents ADD COLUMN core_slot_key TEXT');

  // Who a document is ABOUT, as opposed to who owns it.
  //
  // A job description is a controlled document like any other — it is written,
  // reviewed, approved, versioned and issued through document control — but it
  // is also the one kind of document whose whole purpose is to describe a
  // particular job. Until now there was nowhere to say which job, so a
  // laboratory could register "Job Description — Biomedical Scientist" and the
  // Biomedical Scientists still had no way to find it.
  //
  // `owner_position_id` already exists and means something different: the post
  // RESPONSIBLE for keeping the document current. These two say who it APPLIES
  // to. A job description normally names a position, and everybody holding that
  // position sees it; a laboratory that issues a personalised description names
  // the staff member instead. Both are optional and both are ignored for every
  // other document type.
  if (!docCoreCols.has('applies_to_position_id')) database.exec('ALTER TABLE documents ADD COLUMN applies_to_position_id INTEGER REFERENCES positions(id)');
  if (!docCoreCols.has('applies_to_staff_id')) database.exec('ALTER TABLE documents ADD COLUMN applies_to_staff_id INTEGER REFERENCES staff(id)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_documents_applies_position ON documents(applies_to_position_id)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_documents_applies_staff ON documents(applies_to_staff_id)');
  // Adopt whatever already matches a slot's document type, so a laboratory that
  // registered its manuals before this existed finds them already in place.
  database.exec(`UPDATE core_document_slots SET document_id = (
      SELECT d.id FROM documents d
      WHERE d.document_type = core_document_slots.document_type
        AND d.status NOT IN ('obsolete', 'archived')
      ORDER BY d.id DESC LIMIT 1)
    WHERE document_id IS NULL AND document_type IS NOT NULL`);
  database.exec(`UPDATE documents SET core_slot_key = (
      SELECT s.slot_key FROM core_document_slots s WHERE s.document_id = documents.id)
    WHERE core_slot_key IS NULL
      AND EXISTS (SELECT 1 FROM core_document_slots s WHERE s.document_id = documents.id)`);

  // ===================================================================
  // Unit activities, duty reminders and the sound catalogue
  // -------------------------------------------------------------------
  // The recurring work a unit does — environmental charting, equipment checks,
  // controls, reagent changes, weekly cleaning — defined once, then raised as a
  // dated occurrence against whoever the duty roster placed in that unit. An
  // occurrence is unique per (activity, period), so re-running the generator is
  // safe: a daily activity cannot be raised twice for the same day, and a
  // monthly one cannot be raised twice for the same month.
  //
  // Each definition also carries its own simplification state. Compliance
  // follows ease, so an activity staff find painful is recorded as a design
  // problem to fix rather than left as a discipline problem to chase.
  // ===================================================================
  database.exec(`
CREATE TABLE IF NOT EXISTS unit_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  instructions TEXT,                       -- the short "how to do it" shown on the to-do
  category TEXT NOT NULL DEFAULT 'other',
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),   -- the unit that owns the work
  bench_id INTEGER REFERENCES section_benches(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  environmental_asset_id INTEGER REFERENCES environmental_assets(id),
  monitoring_item_id INTEGER REFERENCES monitoring_items(id),
  target_module_key TEXT,                  -- where the work is actually recorded
  target_route TEXT,                       -- deep link opened by "Do it now"
  frequency TEXT NOT NULL DEFAULT 'daily', -- per_shift|daily|weekly|fortnightly|monthly|quarterly|biannual|annual|custom_days
  interval_days INTEGER,                   -- used when frequency = custom_days
  weekdays TEXT,                           -- JSON [0..6], for weekly/fortnightly
  day_of_month INTEGER,                    -- for monthly and longer
  months TEXT,                             -- JSON [1..12], for quarterly and longer
  shift_codes TEXT,                        -- JSON roster shift codes; empty = any on-duty shift
  due_time TEXT,                           -- HH:MM the work should be done by
  grace_minutes INTEGER NOT NULL DEFAULT 0,
  assign_mode TEXT NOT NULL DEFAULT 'on_duty',  -- on_duty|bench|unit_head|named_staff|whole_unit
  performer_tier TEXT NOT NULL DEFAULT 'general',  -- general|technical|supervisory: who is competent to perform it
  responsible_staff_id INTEGER REFERENCES staff(id),
  priority TEXT NOT NULL DEFAULT 'normal',
  evidence_required INTEGER NOT NULL DEFAULT 0,
  notify_leadership INTEGER NOT NULL DEFAULT 1,
  sound_key TEXT,
  redesign_status TEXT NOT NULL DEFAULT 'none',  -- none|flagged|in_progress|redesigned
  redesign_note TEXT,
  simplicity_rating INTEGER,               -- 1..5, the designer's own estimate
  redesign_flagged_by INTEGER REFERENCES users(id),
  redesign_flagged_at TEXT,
  estimated_minutes INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_unit_activities_section ON unit_activities(section_id, is_active);

CREATE TABLE IF NOT EXISTS activity_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id INTEGER NOT NULL REFERENCES unit_activities(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,                -- 2026-08-08 | 2026-W32 | 2026-08 | 2026-Q3 | 2026-H2 | 2026
  occurrence_date TEXT NOT NULL,           -- the day it lands on someone's list
  window_start TEXT NOT NULL,              -- first day it may be completed
  window_end TEXT NOT NULL,                -- last day before it counts as missed
  due_at TEXT,                             -- ISO datetime, when due_time is set
  section_id INTEGER REFERENCES sections(id),
  status TEXT NOT NULL DEFAULT 'pending',  -- pending|in_progress|done|missed|not_applicable
  completed_at TEXT,
  completed_by_staff_id INTEGER REFERENCES staff(id),
  completion_note TEXT,
  linked_record_type TEXT,
  linked_record_id TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  reminded_at TEXT,
  escalated_at TEXT,
  missed_flagged_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(activity_id, period_key)
);
CREATE INDEX IF NOT EXISTS idx_activity_occ_date ON activity_occurrences(occurrence_date, status);
CREATE INDEX IF NOT EXISTS idx_activity_occ_section ON activity_occurrences(section_id, occurrence_date);

-- Who the occurrence is on. Several people share one occurrence when a whole
-- shift is on duty; any of them completing it completes the work, which is how
-- the laboratory actually operates.
CREATE TABLE IF NOT EXISTS activity_assignees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurrence_id INTEGER NOT NULL REFERENCES activity_occurrences(id) ON DELETE CASCADE,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  user_id INTEGER REFERENCES users(id),
  assignment_source TEXT NOT NULL DEFAULT 'duty_roster',
  shift_code TEXT,
  bench_name TEXT,
  -- A watcher sees the item as oversight. Leadership watches; it never becomes
  -- their own to-do, which is the whole point of routing by duty.
  is_watcher INTEGER NOT NULL DEFAULT 0,
  notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(occurrence_id, staff_id)
);
CREATE INDEX IF NOT EXISTS idx_activity_assignees_staff ON activity_assignees(staff_id, is_watcher);

-- The staff's own verdict on how easy an activity is to execute. This is the
-- evidence the redesign programme runs on.
CREATE TABLE IF NOT EXISTS activity_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id INTEGER NOT NULL REFERENCES unit_activities(id) ON DELETE CASCADE,
  occurrence_id INTEGER REFERENCES activity_occurrences(id) ON DELETE SET NULL,
  staff_id INTEGER REFERENCES staff(id),
  ease_rating INTEGER,                     -- 1 (very hard) .. 5 (very easy)
  minutes_taken INTEGER,
  comment TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_activity_feedback_activity ON activity_feedback(activity_id);

-- How long before the month turns each schedule must exist, and what happens
-- when it does not. One row; the laboratory adjusts it under Settings.
CREATE TABLE IF NOT EXISTS scheduling_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  roster_due_days_before INTEGER NOT NULL DEFAULT 7,
  reassignment_due_days_before INTEGER NOT NULL DEFAULT 7,
  bench_due_days_before INTEGER NOT NULL DEFAULT 3,
  reminder_lead_days INTEGER NOT NULL DEFAULT 14,
  auto_carry_forward INTEGER NOT NULL DEFAULT 1,
  bench_inherit_gaps INTEGER NOT NULL DEFAULT 1,
  activity_generation_days INTEGER NOT NULL DEFAULT 14,
  missed_grace_hours INTEGER NOT NULL DEFAULT 6,
  notify_leadership_daily INTEGER NOT NULL DEFAULT 1,
  briefing_hour INTEGER NOT NULL DEFAULT 5,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);
INSERT OR IGNORE INTO scheduling_policy (id) VALUES (1);

-- Every automatic roll-forward, recorded. A month running on last month's
-- roster is a fact an assessor will ask about, so it is written down rather
-- than inferred.
CREATE TABLE IF NOT EXISTS schedule_carry_forwards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                      -- duty_roster | reassignment | bench_schedule
  month TEXT NOT NULL,                     -- YYYY-MM
  section_id INTEGER NOT NULL DEFAULT 0,   -- 0 for laboratory-wide schedules
  source_id INTEGER,
  created_id INTEGER,
  reason TEXT NOT NULL DEFAULT 'not_prepared',
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kind, month, section_id)
);

-- The sound catalogue. A built-in sound is a short synthesis spec rather than
-- an audio file so it survives the offline install and plays identically in the
-- desktop shell, the browser and the native app; a laboratory that prefers its
-- own recording uploads one and points the same preference at the file.
CREATE TABLE IF NOT EXISTS notification_sounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sound_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  description TEXT,
  tone_spec TEXT,                          -- JSON ToneSpec
  file_id INTEGER REFERENCES files(id),    -- an uploaded sound instead of a spec
  is_system INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

-- One laboratory-wide default row plus one row per user who has chosen their
-- own. The user's row wins where it is set; anything they leave alone follows
-- the laboratory.
CREATE TABLE IF NOT EXISTS notification_sound_prefs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT 'user',      -- laboratory | user
  user_id INTEGER REFERENCES users(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  volume REAL NOT NULL DEFAULT 0.7,
  desktop_enabled INTEGER NOT NULL DEFAULT 1,
  mobile_enabled INTEGER NOT NULL DEFAULT 1,
  repeat_count INTEGER NOT NULL DEFAULT 1,
  quiet_hours_start TEXT,
  quiet_hours_end TEXT,
  daily_briefing_enabled INTEGER NOT NULL DEFAULT 1,
  sound_todo TEXT NOT NULL DEFAULT 'chime_soft',
  sound_reminder TEXT NOT NULL DEFAULT 'bell_double',
  sound_overdue TEXT NOT NULL DEFAULT 'alert_urgent',
  sound_critical TEXT NOT NULL DEFAULT 'alert_urgent',
  sound_schedule TEXT NOT NULL DEFAULT 'schedule_due',
  sound_briefing TEXT NOT NULL DEFAULT 'morning_briefing',
  updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sound_prefs_scope ON notification_sound_prefs(scope, COALESCE(user_id, 0));

-- ===================================================================
-- System Audit
-- -------------------------------------------------------------------
-- A flag is one finding: something that should have happened and did not, or
-- two records that disagree. flag_key is what makes the scan idempotent — the
-- same finding on the same record updates its row rather than piling up copies,
-- so a flag has a real first-seen date and a real age.
-- ===================================================================
CREATE TABLE IF NOT EXISTS system_audit_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flag_key TEXT NOT NULL UNIQUE,
  check_key TEXT NOT NULL,
  category TEXT NOT NULL,                  -- omission|inconsistency|integrity|governance|access|schedule|activity
  severity TEXT NOT NULL DEFAULT 'medium',
  module_key TEXT,
  title TEXT NOT NULL,
  detail TEXT,
  record_type TEXT,
  record_id TEXT,
  section_id INTEGER REFERENCES sections(id),
  responsible_staff_id INTEGER REFERENCES staff(id),
  due_date TEXT,
  action_url TEXT,                         -- clicking the flag opens the problem
  status TEXT NOT NULL DEFAULT 'open',     -- open|acknowledged|resolved|dismissed
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  occurrences INTEGER NOT NULL DEFAULT 1,
  acknowledged_by INTEGER REFERENCES users(id),
  acknowledged_at TEXT,
  resolved_at TEXT,
  resolution_note TEXT,
  auto_cleared_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_flags_status ON system_audit_flags(status, severity);
CREATE INDEX IF NOT EXISTS idx_audit_flags_category ON system_audit_flags(category, status);

CREATE TABLE IF NOT EXISTS system_audit_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  duration_ms INTEGER,
  checks_run INTEGER NOT NULL DEFAULT 0,
  flags_found INTEGER NOT NULL DEFAULT 0,
  flags_new INTEGER NOT NULL DEFAULT 0,
  flags_cleared INTEGER NOT NULL DEFAULT 0,
  triggered_by INTEGER REFERENCES users(id),
  detail TEXT
);
`);

  // Which tier of staff is competent to PERFORM an activity.
  //
  // Being rostered onto a bench is not the same as being qualified to do
  // everything that happens on it: charting a fridge is work anyone on duty
  // does, accepting an IQC batch is a registered scientist's, and signing off a
  // quarterly review is the supervisor's. The tier maps to a permission
  // feature, so who holds each one is an Access Control decision per profile
  // rather than something wired into the code. Activities that pre-date the
  // column default to 'general', which is effectively what they already were.
  const activityCols = new Set((database.prepare('PRAGMA table_info(unit_activities)').all() as Array<{ name: string }>).map(c => c.name));
  if (!activityCols.has('performer_tier')) database.exec("ALTER TABLE unit_activities ADD COLUMN performer_tier TEXT NOT NULL DEFAULT 'general'");

  // duty_rosters, reassignment_schedules and bench_schedules pre-date automatic
  // roll-forward: mark the ones the system created itself so a carried-forward
  // month is never mistaken for one somebody actually prepared.
  for (const table of ['duty_rosters', 'reassignment_schedules', 'bench_schedules']) {
    const cols = new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('carried_forward_from_id')) database.exec(`ALTER TABLE ${table} ADD COLUMN carried_forward_from_id INTEGER`);
    if (!cols.has('is_carry_forward')) database.exec(`ALTER TABLE ${table} ADD COLUMN is_carry_forward INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has('carry_forward_note')) database.exec(`ALTER TABLE ${table} ADD COLUMN carry_forward_note TEXT`);
  }
  // A bench schedule belongs to a unit head; recording who it is expected from
  // lets the reminder name a person rather than "somebody".
  {
    const cols = new Set((database.prepare('PRAGMA table_info(bench_schedules)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('published_at')) database.exec('ALTER TABLE bench_schedules ADD COLUMN published_at TEXT');
  }

  // Unit rotation policy and acting unit heads.
  //
  // Laboratories differ in how they staff a unit: some keep people in one unit
  // permanently, others rotate them — monthly, quarterly, twice a year or
  // yearly — and may or may not rotate the unit heads on the same cadence. In
  // the common case the head stays put while everyone else moves, but the model
  // is the laboratory's to choose, so the cadence lives on the scheduling
  // policy where the rest of the rostering rules are set.
  //
  // Separately, when a head is away for a short spell (leave, a short duty
  // elsewhere) another member of staff acts up for a set period. That is an
  // acting appointment with its own start and end; it is judged "in force"
  // purely by today's date, so the role reverts on its own when the period ends
  // with nothing to run and nothing to remember to undo.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(scheduling_policy)').all() as Array<{ name: string }>).map(c => c.name));
    const add = (name: string, ddl: string) => { if (!cols.has(name)) database.exec(`ALTER TABLE scheduling_policy ADD COLUMN ${ddl}`); };
    add('rotation_enabled', 'rotation_enabled INTEGER NOT NULL DEFAULT 0');
    add('rotation_staff_frequency', "rotation_staff_frequency TEXT NOT NULL DEFAULT 'monthly'");
    add('rotation_rotate_unit_heads', 'rotation_rotate_unit_heads INTEGER NOT NULL DEFAULT 0');
    add('rotation_head_frequency', "rotation_head_frequency TEXT NOT NULL DEFAULT 'annual'");
    add('rotation_notes', 'rotation_notes TEXT');
  }
  database.exec(`
CREATE TABLE IF NOT EXISTS acting_unit_heads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  acting_staff_id INTEGER NOT NULL REFERENCES staff(id),
  substantive_head_staff_id INTEGER REFERENCES staff(id),  -- snapshot of who is being stood in for
  start_date TEXT NOT NULL,                                -- YYYY-MM-DD (inclusive)
  end_date TEXT NOT NULL,                                  -- YYYY-MM-DD (inclusive)
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active',                   -- active | ended | cancelled
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_acting_unit_heads_section ON acting_unit_heads(section_id);
CREATE INDEX IF NOT EXISTS idx_acting_unit_heads_dates ON acting_unit_heads(start_date, end_date);
`);

  // Supplier evaluation on the same footing as competency assessment: a
  // framework states, once, what a supplier is judged against — a set of
  // questions grouped by theme, each with the standard that defines an
  // acceptable answer — and an evaluation is raised against a copy of that
  // framework, scored question by question, concluded with a rating and
  // printed. Reusing the shape means a supplier is assessed against a written
  // standard rather than one evaluator's impression, and last month's rating
  // survives a later edit to the framework.
  database.exec(`
CREATE TABLE IF NOT EXISTS supplier_eval_frameworks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT,                                   -- item/service category it applies to
  version_label TEXT NOT NULL DEFAULT '1.0',
  purpose TEXT,
  scope TEXT,
  max_score INTEGER NOT NULL DEFAULT 4,
  pass_threshold_percent REAL NOT NULL DEFAULT 70,
  minimum_element_score REAL,
  critical_elements_must_pass INTEGER NOT NULL DEFAULT 1,
  validity_months INTEGER NOT NULL DEFAULT 12,
  requires_review INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',            -- draft | active | archived
  effective_date TEXT,
  next_review_date TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS supplier_eval_framework_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_id INTEGER NOT NULL REFERENCES supplier_eval_frameworks(id) ON DELETE CASCADE,
  group_title TEXT NOT NULL,
  group_description TEXT,
  weight REAL NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS supplier_eval_framework_elements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_id INTEGER NOT NULL REFERENCES supplier_eval_frameworks(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES supplier_eval_framework_groups(id) ON DELETE SET NULL,
  element_code TEXT,
  element_text TEXT NOT NULL,
  performance_criteria TEXT,
  weight REAL NOT NULL DEFAULT 1,
  is_critical INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_supplier_eval_groups_fw ON supplier_eval_framework_groups(framework_id);
CREATE INDEX IF NOT EXISTS idx_supplier_eval_elements_fw ON supplier_eval_framework_elements(framework_id);

CREATE TABLE IF NOT EXISTS supplier_eval_assessments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_number TEXT NOT NULL UNIQUE,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  framework_id INTEGER REFERENCES supplier_eval_frameworks(id),
  framework_title TEXT,
  framework_version TEXT,
  evaluation_date TEXT NOT NULL,
  period_label TEXT,
  purpose TEXT,
  evaluator_staff_id INTEGER REFERENCES staff(id),
  reviewer_staff_id INTEGER REFERENCES staff(id),
  max_score INTEGER NOT NULL DEFAULT 4,
  pass_threshold_percent REAL NOT NULL DEFAULT 70,
  total_score REAL,
  score_percent REAL,
  elements_total INTEGER NOT NULL DEFAULT 0,
  elements_assessed INTEGER NOT NULL DEFAULT 0,
  critical_failures INTEGER NOT NULL DEFAULT 0,
  rating TEXT,                                     -- approved | approved_conditional | not_approved
  status TEXT NOT NULL DEFAULT 'planned',          -- planned | in_progress | completed
  findings TEXT,
  action_required TEXT,
  next_evaluation_due TEXT,
  reviewer_comments TEXT,
  reviewed_at TEXT,
  completed_at TEXT,
  completed_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS supplier_eval_assessment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES supplier_eval_assessments(id) ON DELETE CASCADE,
  framework_element_id INTEGER,
  group_title TEXT,
  element_code TEXT,
  element_text TEXT NOT NULL,
  performance_criteria TEXT,
  score REAL,
  max_score INTEGER NOT NULL DEFAULT 4,
  weight REAL NOT NULL DEFAULT 1,
  is_critical INTEGER NOT NULL DEFAULT 0,
  not_applicable INTEGER NOT NULL DEFAULT 0,
  remarks TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_supplier_eval_assess_supplier ON supplier_eval_assessments(supplier_id);
CREATE INDEX IF NOT EXISTS idx_supplier_eval_items_assess ON supplier_eval_assessment_items(assessment_id);
`);

  // ===================================================================
  // Competence and performance — frameworks, structured assessments and
  // appraisals.
  //
  // A competency record used to be one row: an activity, a method, a date and
  // an outcome somebody typed. That records the conclusion but not the
  // evidence, so nothing in it answers "against what was this person judged,
  // and what did the assessor actually see?".
  //
  // A framework holds the answer to the first question — the elements of a
  // job, grouped by bench, each with the performance criteria that define
  // competent work and the evidence expected. An assessment takes a copy of
  // that framework at the moment it is raised, so a later edit to the
  // framework never rewrites history. Each element is then scored, evidenced
  // and remarked on individually, and the record carries a signature from the
  // assessor, a technical reviewer and the member of staff themselves.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS competency_frameworks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT 'all_staff',   -- new_hire|existing_staff|intern_attachee|locum|student|all_staff
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  cadre TEXT,
  version_label TEXT NOT NULL DEFAULT '1.0',
  purpose TEXT,
  scope TEXT,
  max_score INTEGER NOT NULL DEFAULT 4,           -- top of the rating scale
  pass_threshold_percent REAL NOT NULL DEFAULT 75,
  minimum_element_score REAL,                     -- no single element may fall below this
  critical_elements_must_pass INTEGER NOT NULL DEFAULT 1,
  validity_months INTEGER NOT NULL DEFAULT 12,
  requires_technical_review INTEGER NOT NULL DEFAULT 1,
  requires_staff_acknowledgement INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',           -- draft|active|archived
  is_default INTEGER NOT NULL DEFAULT 0,
  effective_date TEXT,
  next_review_date TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  approved_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_comp_frameworks_status ON competency_frameworks(status, applies_to);

CREATE TABLE IF NOT EXISTS competency_framework_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_id INTEGER NOT NULL REFERENCES competency_frameworks(id) ON DELETE CASCADE,
  group_title TEXT NOT NULL,
  group_description TEXT,
  weight REAL NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comp_groups_framework ON competency_framework_groups(framework_id, display_order);

CREATE TABLE IF NOT EXISTS competency_framework_elements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  framework_id INTEGER NOT NULL REFERENCES competency_frameworks(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES competency_framework_groups(id) ON DELETE CASCADE,
  element_code TEXT,
  element_text TEXT NOT NULL,
  performance_criteria TEXT,
  expected_evidence TEXT,
  default_method TEXT NOT NULL DEFAULT 'direct_observation',
  weight REAL NOT NULL DEFAULT 1,
  is_critical INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comp_elements_framework ON competency_framework_elements(framework_id, group_id, display_order);

-- One scored line of an assessment. Text is copied from the framework element
-- so the record stays readable after the framework is revised.
CREATE TABLE IF NOT EXISTS competency_assessment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES competency_assessments(id) ON DELETE CASCADE,
  framework_element_id INTEGER REFERENCES competency_framework_elements(id),
  group_title TEXT,
  element_code TEXT,
  element_text TEXT NOT NULL,
  performance_criteria TEXT,
  expected_evidence TEXT,
  method TEXT,
  score REAL,                                    -- NULL until assessed
  max_score REAL NOT NULL DEFAULT 4,
  weight REAL NOT NULL DEFAULT 1,
  is_critical INTEGER NOT NULL DEFAULT 0,
  not_applicable INTEGER NOT NULL DEFAULT 0,
  observed_date TEXT,
  evidence_note TEXT,
  remarks TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  assessed_by_staff_id INTEGER REFERENCES staff(id),
  assessed_at TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_comp_items_assessment ON competency_assessment_items(assessment_id, display_order);

-- Objective proof of examination performance: a proficiency-testing sample, a
-- previously examined sample re-run, a split or a blind sample.
CREATE TABLE IF NOT EXISTS competency_sample_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES competency_assessments(id) ON DELETE CASCADE,
  check_type TEXT NOT NULL DEFAULT 'proficiency_testing', -- proficiency_testing|previously_examined|split_sample|blind_sample
  sample_id TEXT,
  date_tested TEXT,
  test_performed TEXT,
  staff_result TEXT,
  reference_result TEXT,
  agreement TEXT,                                -- acceptable|unacceptable|not_evaluated
  remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comp_samples_assessment ON competency_sample_checks(assessment_id);

CREATE TABLE IF NOT EXISTS competency_assessment_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES competency_assessments(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id),
  title TEXT,
  description TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comp_attachments_assessment ON competency_assessment_attachments(assessment_id);

-- ---- Performance appraisal ----------------------------------------------
-- An appraisal template carries the weighting the laboratory has agreed
-- between what somebody delivered (objectives) and how they worked
-- (behaviours, quality and compliance), so two appraisers scoring the same
-- person are answering the same questions against the same scale.
CREATE TABLE IF NOT EXISTS appraisal_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT 'all_staff',
  cadre TEXT,
  version_label TEXT NOT NULL DEFAULT '1.0',
  description TEXT,
  max_score INTEGER NOT NULL DEFAULT 5,
  self_assessment_required INTEGER NOT NULL DEFAULT 1,
  second_level_review_required INTEGER NOT NULL DEFAULT 1,
  objectives_required INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',          -- draft|active|archived
  is_default INTEGER NOT NULL DEFAULT 0,
  effective_date TEXT,
  next_review_date TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS appraisal_template_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id INTEGER NOT NULL REFERENCES appraisal_templates(id) ON DELETE CASCADE,
  section TEXT NOT NULL DEFAULT 'competency',    -- delivery|competency|quality_compliance|leadership
  item_title TEXT NOT NULL,
  item_description TEXT,
  success_measure TEXT,
  weight REAL NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_appraisal_tpl_items ON appraisal_template_items(template_id, section, display_order);

-- A cycle is the laboratory's appraisal round: one period, one template, one
-- closing date, so the register shows who is outstanding rather than each
-- appraisal being an isolated event.
CREATE TABLE IF NOT EXISTS appraisal_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_name TEXT NOT NULL,
  cycle_type TEXT NOT NULL DEFAULT 'annual',     -- annual|mid_year|probation|quarterly
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  template_id INTEGER REFERENCES appraisal_templates(id),
  self_assessment_due TEXT,
  appraisal_due TEXT,
  status TEXT NOT NULL DEFAULT 'planned',        -- planned|open|in_review|closed
  department_id INTEGER REFERENCES departments(id),
  section_id INTEGER REFERENCES sections(id),
  notes TEXT,
  opened_at TEXT,
  closed_at TEXT,
  closed_by_staff_id INTEGER REFERENCES staff(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_appraisal_cycles_status ON appraisal_cycles(status, period_end);

CREATE TABLE IF NOT EXISTS appraisal_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appraisal_id INTEGER NOT NULL REFERENCES performance_appraisals(id) ON DELETE CASCADE,
  template_item_id INTEGER REFERENCES appraisal_template_items(id),
  section TEXT NOT NULL DEFAULT 'competency',
  item_title TEXT NOT NULL,
  item_description TEXT,
  success_measure TEXT,
  weight REAL NOT NULL DEFAULT 1,
  max_score REAL NOT NULL DEFAULT 5,
  self_score REAL,
  self_comment TEXT,
  appraiser_score REAL,
  appraiser_comment TEXT,
  evidence_note TEXT,
  evidence_file_id INTEGER REFERENCES files(id),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_appraisal_items_appraisal ON appraisal_items(appraisal_id, section, display_order);

-- Objectives agreed for the period ahead, each with the measure that will
-- decide whether it was met.
CREATE TABLE IF NOT EXISTS appraisal_objectives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appraisal_id INTEGER NOT NULL REFERENCES performance_appraisals(id) ON DELETE CASCADE,
  objective TEXT NOT NULL,
  success_measure TEXT,
  target_date TEXT,
  weight REAL NOT NULL DEFAULT 1,
  achievement_percent REAL,
  status TEXT NOT NULL DEFAULT 'agreed',         -- agreed|in_progress|achieved|partially_achieved|not_achieved|carried_forward
  comments TEXT,
  carried_from_id INTEGER REFERENCES appraisal_objectives(id),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_appraisal_objectives ON appraisal_objectives(appraisal_id, display_order);

CREATE TABLE IF NOT EXISTS appraisal_development_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appraisal_id INTEGER NOT NULL REFERENCES performance_appraisals(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  action_type TEXT NOT NULL DEFAULT 'training',  -- training|mentoring|rotation|competency_assessment|qualification|other
  development_need TEXT,
  target_date TEXT,
  responsible_staff_id INTEGER REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'planned',        -- planned|in_progress|completed|cancelled
  linked_action_id INTEGER REFERENCES actions(id),
  notes TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_appraisal_dev_actions ON appraisal_development_actions(appraisal_id, display_order);

CREATE TABLE IF NOT EXISTS appraisal_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appraisal_id INTEGER NOT NULL REFERENCES performance_appraisals(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id),
  title TEXT,
  description TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_appraisal_attachments ON appraisal_attachments(appraisal_id);
`);

  // The two register tables pre-date the framework, so they are widened in
  // place: an existing record keeps its number, its dates and its outcome, and
  // simply has no scored elements behind it.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(competency_assessments)').all() as Array<{ name: string }>).map(c => c.name));
    const add = (name: string, ddl: string) => { if (!cols.has(name)) database.exec(`ALTER TABLE competency_assessments ADD COLUMN ${ddl}`); };
    add('framework_id', 'framework_id INTEGER REFERENCES competency_frameworks(id)');
    add('framework_title', 'framework_title TEXT');
    add('framework_version', 'framework_version TEXT');
    add('assessment_type', "assessment_type TEXT NOT NULL DEFAULT 'initial'");
    add('assessment_reason', 'assessment_reason TEXT');
    add('period_label', 'period_label TEXT');
    add('position_id', 'position_id INTEGER REFERENCES positions(id)');
    add('max_score', 'max_score REAL');
    add('total_score', 'total_score REAL');
    add('score_percent', 'score_percent REAL');
    add('pass_threshold_percent', 'pass_threshold_percent REAL');
    add('elements_assessed', 'elements_assessed INTEGER NOT NULL DEFAULT 0');
    add('elements_total', 'elements_total INTEGER NOT NULL DEFAULT 0');
    add('critical_failures', 'critical_failures INTEGER NOT NULL DEFAULT 0');
    add('supervision_level', 'supervision_level TEXT');
    add('assessor_comments', 'assessor_comments TEXT');
    add('development_plan', 'development_plan TEXT');
    add('reviewer_staff_id', 'reviewer_staff_id INTEGER REFERENCES staff(id)');
    add('reviewer_comments', 'reviewer_comments TEXT');
    add('reviewed_at', 'reviewed_at TEXT');
    add('staff_comments', 'staff_comments TEXT');
    add('staff_acknowledged_at', 'staff_acknowledged_at TEXT');
    add('staff_acknowledged_by', 'staff_acknowledged_by INTEGER REFERENCES users(id)');
    add('completed_at', 'completed_at TEXT');
    add('completed_by_staff_id', 'completed_by_staff_id INTEGER REFERENCES staff(id)');
  }
  {
    const cols = new Set((database.prepare('PRAGMA table_info(performance_appraisals)').all() as Array<{ name: string }>).map(c => c.name));
    const add = (name: string, ddl: string) => { if (!cols.has(name)) database.exec(`ALTER TABLE performance_appraisals ADD COLUMN ${ddl}`); };
    add('cycle_id', 'cycle_id INTEGER REFERENCES appraisal_cycles(id)');
    add('template_id', 'template_id INTEGER REFERENCES appraisal_templates(id)');
    add('template_title', 'template_title TEXT');
    add('appraisal_type', "appraisal_type TEXT NOT NULL DEFAULT 'annual'");
    add('period_start', 'period_start TEXT');
    add('period_end', 'period_end TEXT');
    add('section_id', 'section_id INTEGER REFERENCES sections(id)');
    add('position_id', 'position_id INTEGER REFERENCES positions(id)');
    add('max_score', 'max_score REAL');
    add('delivery_score_percent', 'delivery_score_percent REAL');
    add('competency_score_percent', 'competency_score_percent REAL');
    add('overall_score', 'overall_score REAL');
    add('overall_percent', 'overall_percent REAL');
    add('rating_band', 'rating_band TEXT');
    add('recommendation', 'recommendation TEXT');
    add('self_assessment_submitted_at', 'self_assessment_submitted_at TEXT');
    add('self_overall_comments', 'self_overall_comments TEXT');
    add('appraiser_comments', 'appraiser_comments TEXT');
    add('appraiser_submitted_at', 'appraiser_submitted_at TEXT');
    add('reviewer_staff_id', 'reviewer_staff_id INTEGER REFERENCES staff(id)');
    add('reviewer_comments', 'reviewer_comments TEXT');
    add('reviewed_at', 'reviewed_at TEXT');
    add('employee_comments', 'employee_comments TEXT');
    add('employee_acknowledged_at', 'employee_acknowledged_at TEXT');
    add('employee_acknowledged_by', 'employee_acknowledged_by INTEGER REFERENCES users(id)');
    add('training_needs', 'training_needs TEXT');
    add('completed_at', 'completed_at TEXT');
  }

  // Framework-based orientation: link a record to the framework it was raised
  // against. Legacy records keep their fixed step columns and simply carry a
  // null framework_id.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(staff_orientations)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['framework_id', 'framework_id INTEGER REFERENCES orientation_frameworks(id)'],
      ['framework_code', 'framework_code TEXT'],
      ['framework_title', 'framework_title TEXT'],
    ] as const) {
      if (!cols.has(col)) database.exec(`ALTER TABLE staff_orientations ADD COLUMN ${type}`);
    }
  }

  // Code of Conduct declarations can now be set up from pre-populated text
  // instead of an uploaded file. The body content and the acknowledgement line
  // become part of the signed, printable record.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(ethical_declaration_forms)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, type] of [
      ['body_content', 'body_content TEXT'],
      ['acknowledgement_statement', 'acknowledgement_statement TEXT'],
      ['template_key', 'template_key TEXT'],
    ] as const) {
      if (!cols.has(col)) database.exec(`ALTER TABLE ethical_declaration_forms ADD COLUMN ${type}`);
    }
    // For a file-based declaration, each signatory downloads the form, signs it
    // and attaches the signed copy — that upload hangs off their signature.
    const sigCols = new Set((database.prepare('PRAGMA table_info(ethical_declaration_signatures)').all() as Array<{ name: string }>).map(c => c.name));
    if (!sigCols.has('signed_file_id')) database.exec('ALTER TABLE ethical_declaration_signatures ADD COLUMN signed_file_id INTEGER REFERENCES files(id)');
  }

  // -------------------------------------------------------------------
  // Routine work — the monthly log sheet.
  //
  // A laboratory's routine record is a sheet, not a stream: a month across the
  // top, the things being recorded down the side, one initial per cell, and the
  // supervisor's signature at the bottom on the last day. The temperature
  // chart, the bench decontamination log and the freezer maintenance schedule
  // are the same object with different rows, so they are one set of tables.
  //
  // Rows are snapshotted onto the sheet when it is opened. If somebody changes
  // a fridge's acceptable range in March, February's chart must still print
  // with the range that was actually in force in February — a record that
  // silently rewrites its own acceptance criteria is worse than no record.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS routine_log_sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_kind TEXT NOT NULL,                -- environmental | decontamination | equipment_maintenance
  subject_type TEXT NOT NULL,              -- environmental_assets | decontamination_definitions | equipment_items
  subject_id INTEGER NOT NULL,
  section_id INTEGER REFERENCES sections(id),
  month TEXT NOT NULL,                     -- YYYY-MM
  title TEXT NOT NULL,
  subtitle TEXT,                           -- "Decontaminant used:", serial number, the range under the heading
  status TEXT NOT NULL DEFAULT 'open',     -- open | submitted | verified | archived
  -- Closing the month
  submitted_by_staff_id INTEGER REFERENCES staff(id),
  submitted_at TEXT,
  verified_by_staff_id INTEGER REFERENCES staff(id),
  verified_at TEXT,
  verification_signature_id INTEGER REFERENCES e_signatures(id),
  verification_comments TEXT,
  nc_id INTEGER REFERENCES nonconforming_events(id),
  archive_id INTEGER REFERENCES central_archives(id),
  archived_at TEXT,
  -- The month's paper chart, where one is kept, and what could be read off it
  attachment_file_id INTEGER REFERENCES files(id),
  attachment_kind TEXT,                    -- chart | printout | certificate
  extraction_status TEXT NOT NULL DEFAULT 'none',
  extraction_note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  -- The unit is part of the key. A laboratory-wide decontamination is carried
  -- by every unit, and each keeps its own log with its own initials and its own
  -- supervisor's signature — one shared sheet would have Haematology signing
  -- for Microbiology's benches.
  UNIQUE (sheet_kind, subject_type, subject_id, section_id, month)
);
CREATE INDEX IF NOT EXISTS idx_routine_sheets_month ON routine_log_sheets(month, sheet_kind);
CREATE INDEX IF NOT EXISTS idx_routine_sheets_section ON routine_log_sheets(section_id, status);

-- One row of the sheet, snapshotted from its definition at the time the sheet
-- was opened, so a later edit upstream cannot rewrite a signed month.
CREATE TABLE IF NOT EXISTS routine_log_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id INTEGER NOT NULL REFERENCES routine_log_sheets(id) ON DELETE CASCADE,
  row_key TEXT NOT NULL,
  label TEXT NOT NULL,
  row_type TEXT NOT NULL DEFAULT 'tick',   -- numeric | tick | text
  unit TEXT,
  min_value REAL,
  max_value REAL,
  slots TEXT NOT NULL DEFAULT '["once"]',  -- JSON of am/pm/once or w1..w5
  cadence TEXT NOT NULL DEFAULT 'daily',   -- daily | weekly : which axis the row runs on
  source_ref TEXT,                         -- e.g. the parameter or task this row came from
  display_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (sheet_id, row_key)
);

-- One cell: a row, on a day (or a week), in a slot. An absent row is an absent
-- record, which is exactly what the sheet has to be able to say.
CREATE TABLE IF NOT EXISTS routine_log_cells (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id INTEGER NOT NULL REFERENCES routine_log_sheets(id) ON DELETE CASCADE,
  row_id INTEGER NOT NULL REFERENCES routine_log_rows(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,                    -- 1..31, or the week number for a weekly row
  slot TEXT NOT NULL DEFAULT 'once',
  value_num REAL,
  value_text TEXT,
  status TEXT NOT NULL DEFAULT 'normal',
  initials TEXT,
  note TEXT,
  source TEXT NOT NULL DEFAULT 'manual',   -- manual | device | import | extraction | instrument
  confidence REAL,                         -- how sure the reader was, when read off a scan
  needs_review INTEGER NOT NULL DEFAULT 0,
  recorded_by_staff_id INTEGER REFERENCES staff(id),
  recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reading_time TEXT,
  excursion_id INTEGER REFERENCES environmental_excursions(id),
  environmental_reading_id INTEGER REFERENCES environmental_readings(id),
  maintenance_record_id INTEGER REFERENCES equipment_maintenance_records(id),
  created_by INTEGER REFERENCES users(id),
  updated_at TEXT,
  UNIQUE (sheet_id, row_id, day, slot)
);
CREATE INDEX IF NOT EXISTS idx_routine_cells_sheet ON routine_log_cells(sheet_id, day);
CREATE INDEX IF NOT EXISTS idx_routine_cells_review ON routine_log_cells(sheet_id, needs_review);

-- -------------------------------------------------------------------
-- Decontamination.
--
-- The laboratory sets the general programme — benches, floors, fans, windows.
-- A unit head adds what their own room needs. A general definition belongs to
-- the whole laboratory (section_id NULL) and every unit carries it; a unit
-- definition belongs to one unit. Frequency can be overridden per unit without
-- forking the definition, which is the difference between a bench wiped twice
-- daily in Haematology and once daily in the store.
-- -------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS decontamination_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  definition_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'general',   -- general | unit
  section_id INTEGER REFERENCES sections(id),
  department_id INTEGER REFERENCES departments(id),
  bench_id INTEGER REFERENCES section_benches(id),
  surface_type TEXT,
  frequency TEXT NOT NULL DEFAULT 'daily', -- twice_daily | daily | weekly | fortnightly | monthly | quarterly
  decontaminant TEXT,
  method TEXT,
  instructions TEXT,
  contact_time_minutes INTEGER,
  performer_tier TEXT NOT NULL DEFAULT 'general',
  framework_key TEXT,                      -- the shipped framework it was created from
  activity_id INTEGER REFERENCES unit_activities(id),  -- the scheduled reminder it drives
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_decon_defs_section ON decontamination_definitions(section_id, is_active);

-- A unit's local reading of a laboratory-wide definition: it carries the same
-- work but at its own frequency, and may say why.
CREATE TABLE IF NOT EXISTS decontamination_unit_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  definition_id INTEGER NOT NULL REFERENCES decontamination_definitions(id) ON DELETE CASCADE,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  frequency TEXT,
  decontaminant TEXT,
  is_excluded INTEGER NOT NULL DEFAULT 0,
  exclusion_reason TEXT,
  activity_id INTEGER REFERENCES unit_activities(id),
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT,
  UNIQUE (definition_id, section_id)
);

-- -------------------------------------------------------------------
-- Equipment maintenance tasks.
--
-- equipment_schedules says when servicing falls due. This says what is actually
-- done: the individual acts that make up a maintenance visit, each with its own
-- cadence, so a microscope's chart can carry "clean the objectives" daily and
-- "check the stage movement" weekly on the same sheet.
-- -------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS equipment_maintenance_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment_items(id) ON DELETE CASCADE,
  schedule_id INTEGER REFERENCES equipment_schedules(id),
  maintenance_kind TEXT NOT NULL DEFAULT 'routine',  -- routine | scheduled
  task_text TEXT NOT NULL,
  guidance TEXT,
  frequency TEXT NOT NULL DEFAULT 'daily',  -- daily | twice_daily | weekly | monthly | quarterly | biannual | annual
  performer_tier TEXT NOT NULL DEFAULT 'general',
  provider_type TEXT,                       -- internal | external
  consumable TEXT,                          -- lens tissue, immersion oil, filter
  display_order INTEGER NOT NULL DEFAULT 0,
  framework_key TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_eq_maint_tasks_equipment ON equipment_maintenance_tasks(equipment_id, is_active);

-- -------------------------------------------------------------------
-- Control results arriving from an analyser over the network.
--
-- The analysers here already speak TCP/IP; a control run is the same message
-- with a control identifier in it. A feed recognises those messages and parks
-- them on the bench rather than writing a run behind somebody's back — a
-- control nobody looked at is not quality control.
-- -------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS iqc_instrument_feeds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  equipment_id INTEGER REFERENCES equipment_items(id),
  section_id INTEGER REFERENCES sections(id),
  transport TEXT NOT NULL DEFAULT 'tcp_server',  -- tcp_server | tcp_client | serial | file_drop | http_post
  protocol TEXT NOT NULL DEFAULT 'astm',         -- astm | hl7 | delimited | custom
  host TEXT,
  port INTEGER,
  watch_path TEXT,
  control_id_patterns TEXT,                      -- JSON: sample IDs that mean "this is a control"
  analyte_map TEXT,                              -- JSON: instrument mnemonic -> analyte name
  auto_accept INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  last_error TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS iqc_feed_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_id INTEGER REFERENCES iqc_instrument_feeds(id) ON DELETE CASCADE,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  raw_message TEXT,
  sample_id TEXT,
  lot_number TEXT,
  instrument_run_at TEXT,
  parsed_values TEXT,                            -- JSON: [{ analyte, value, unit, flag }]
  iqc_material_id INTEGER REFERENCES iqc_materials(id),
  iqc_run_id INTEGER REFERENCES iqc_runs(id),
  status TEXT NOT NULL DEFAULT 'received',       -- received | matched | unmatched | accepted | rejected
  status_note TEXT,
  handled_by_staff_id INTEGER REFERENCES staff(id),
  handled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_iqc_feed_messages_status ON iqc_feed_messages(status, received_at);

-- The analyser's own export layout, remembered so the same file drops into the
-- same columns next month. "Which row the parameters start on" is adjustable
-- because every analyser prints a different number of header lines.
CREATE TABLE IF NOT EXISTS iqc_import_layouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  layout_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  equipment_id INTEGER REFERENCES equipment_items(id),
  iqc_material_id INTEGER REFERENCES iqc_materials(id),
  file_kind TEXT NOT NULL DEFAULT 'csv',   -- csv | xlsx | docx_table | text
  orientation TEXT NOT NULL DEFAULT 'rows',-- rows = one analyte per row; columns = one analyte per column
  header_row INTEGER NOT NULL DEFAULT 1,
  first_data_row INTEGER NOT NULL DEFAULT 2,
  analyte_column TEXT,
  value_column TEXT,
  unit_column TEXT,
  lot_column TEXT,
  datetime_column TEXT,
  analyte_map TEXT,                        -- JSON: file label -> analyte name
  sample_headers TEXT,                     -- JSON: the headers last seen, to recognise the file again
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // How a control's results may be entered, and what the bench last used. A
  // control with many parameters is unrecordable one box at a time; a control
  // with one is unrecordable through a spreadsheet. The control says which.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_materials)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('entry_methods')) database.exec("ALTER TABLE iqc_materials ADD COLUMN entry_methods TEXT");
    if (!cols.has('preferred_entry_method')) database.exec('ALTER TABLE iqc_materials ADD COLUMN preferred_entry_method TEXT');
    if (!cols.has('import_layout_id')) database.exec('ALTER TABLE iqc_materials ADD COLUMN import_layout_id INTEGER REFERENCES iqc_import_layouts(id)');
    if (!cols.has('feed_id')) database.exec('ALTER TABLE iqc_materials ADD COLUMN feed_id INTEGER REFERENCES iqc_instrument_feeds(id)');
    // Which unit's bench actually runs this control day to day. section_id on
    // the material is where it is administered; this is where it appears in a
    // portal, and they are not always the same in a laboratory that shares an
    // analyser between two units.
    if (!cols.has('performing_section_id')) database.exec('ALTER TABLE iqc_materials ADD COLUMN performing_section_id INTEGER REFERENCES sections(id)');
  }

  // Where a run's numbers came from, kept on the run itself: an assessor asking
  // "how did this get here?" should not have to infer it.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_runs)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('entry_method')) database.exec("ALTER TABLE iqc_runs ADD COLUMN entry_method TEXT NOT NULL DEFAULT 'manual'");
    if (!cols.has('source_file_id')) database.exec('ALTER TABLE iqc_runs ADD COLUMN source_file_id INTEGER REFERENCES files(id)');
    if (!cols.has('feed_message_id')) database.exec('ALTER TABLE iqc_runs ADD COLUMN feed_message_id INTEGER REFERENCES iqc_feed_messages(id)');
  }

  // -------------------------------------------------------------------
  // Running a previously tested sample when control material has run out.
  //
  // The sample is one this laboratory already tested, on a day its controls
  // were in control. Re-running it asks a narrower question than a control
  // does — does the analyser still give the answer it gave before? — so the
  // record keeps the original result, the run that produced it, and the
  // control run that covered it, and judges the re-read against them.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS iqc_retained_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sample_code TEXT NOT NULL UNIQUE,
  iqc_material_id INTEGER NOT NULL REFERENCES iqc_materials(id),
  sample_reference TEXT NOT NULL,          -- the laboratory number the sample was reported under
  sample_type TEXT,
  section_id INTEGER REFERENCES sections(id),
  equipment_id INTEGER REFERENCES equipment_items(id),
  original_run_date TEXT NOT NULL,
  original_run_time TEXT,
  -- The control run that was in control when the original result was produced.
  original_iqc_run_id INTEGER REFERENCES iqc_runs(id),
  -- Where the original numbers came from: typed in, or read off the analyser.
  source TEXT NOT NULL DEFAULT 'entered',  -- entered | instrument
  feed_message_id INTEGER REFERENCES iqc_feed_messages(id),
  reason TEXT,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_iqc_retained_material ON iqc_retained_samples(iqc_material_id, is_active);

CREATE TABLE IF NOT EXISTS iqc_retained_sample_values (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  retained_sample_id INTEGER NOT NULL REFERENCES iqc_retained_samples(id) ON DELETE CASCADE,
  iqc_analyte_id INTEGER NOT NULL REFERENCES iqc_analytes(id),
  original_value REAL,
  original_qualitative_result TEXT,
  original_interpretation TEXT,
  UNIQUE (retained_sample_id, iqc_analyte_id)
);
`);

  // What a re-read may differ from the original by. The control carries the
  // default; an analyte may name its own, because a percentage that suits
  // haemoglobin does not suit a platelet count.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_materials)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('continuity_tolerance_kind')) database.exec('ALTER TABLE iqc_materials ADD COLUMN continuity_tolerance_kind TEXT');
    if (!cols.has('continuity_tolerance_value')) database.exec('ALTER TABLE iqc_materials ADD COLUMN continuity_tolerance_value REAL');
  }
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_analytes)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('continuity_tolerance_kind')) database.exec('ALTER TABLE iqc_analytes ADD COLUMN continuity_tolerance_kind TEXT');
    if (!cols.has('continuity_tolerance_value')) database.exec('ALTER TABLE iqc_analytes ADD COLUMN continuity_tolerance_value REAL');
  }
  // A run says what it was performed on. Everything recorded before this is a
  // run of control material, which is what the default reads.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_runs)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('run_kind')) database.exec("ALTER TABLE iqc_runs ADD COLUMN run_kind TEXT NOT NULL DEFAULT 'control'");
    if (!cols.has('retained_sample_id')) database.exec('ALTER TABLE iqc_runs ADD COLUMN retained_sample_id INTEGER REFERENCES iqc_retained_samples(id)');
  }
  // The original reading a re-read was judged against, kept beside it so the
  // comparison survives any later change to the retained sample's record.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_results)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('original_value')) database.exec('ALTER TABLE iqc_results ADD COLUMN original_value REAL');
    if (!cols.has('original_qualitative_result')) database.exec('ALTER TABLE iqc_results ADD COLUMN original_qualitative_result TEXT');
    if (!cols.has('deviation')) database.exec('ALTER TABLE iqc_results ADD COLUMN deviation REAL');
    if (!cols.has('deviation_percent')) database.exec('ALTER TABLE iqc_results ADD COLUMN deviation_percent REAL');
  }

  // Environmental monitoring: manual charting or automatic loggers, and whether
  // the month's paper chart may be attached. A laboratory that charts by hand
  // should never be shown a data-logger screen, so the mode is a setting and
  // the screens obey it rather than showing everything to everybody.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(environmental_settings)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['logging_mode', "logging_mode TEXT NOT NULL DEFAULT 'manual'"],
      ['chart_upload_enabled', 'chart_upload_enabled INTEGER NOT NULL DEFAULT 0'],
      ['max_attachment_mb', 'max_attachment_mb INTEGER NOT NULL DEFAULT 4'],
      ['monthly_verification_required', 'monthly_verification_required INTEGER NOT NULL DEFAULT 1'],
      ['reading_slots', "reading_slots TEXT NOT NULL DEFAULT '[\"am\",\"pm\"]'"],
      ['reading_time_am', "reading_time_am TEXT NOT NULL DEFAULT '08:00'"],
      ['reading_time_pm', "reading_time_pm TEXT NOT NULL DEFAULT '16:00'"],
      ['reading_grace_minutes', 'reading_grace_minutes INTEGER NOT NULL DEFAULT 60'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE environmental_settings ADD COLUMN ${ddl}`);
  }

  // Which parameters an environmental asset is charted for. The original schema
  // assumed temperature and humidity; a room with a pressure differential or a
  // CO2 incubator needs its own rows, and the chart has to be able to grow.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(environmental_assets)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('charted_parameters')) database.exec('ALTER TABLE environmental_assets ADD COLUMN charted_parameters TEXT');
    if (!cols.has('logging_mode')) database.exec('ALTER TABLE environmental_assets ADD COLUMN logging_mode TEXT');
    if (!cols.has('reading_slots')) database.exec('ALTER TABLE environmental_assets ADD COLUMN reading_slots TEXT');
  }

  // Extra parameters beyond temperature and humidity, stored beside the reading
  // rather than as columns, because the set is per-asset and open-ended.
  database.exec(`
CREATE TABLE IF NOT EXISTS environmental_reading_values (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reading_id INTEGER NOT NULL REFERENCES environmental_readings(id) ON DELETE CASCADE,
  parameter TEXT NOT NULL,
  value REAL,
  unit TEXT,
  status TEXT NOT NULL DEFAULT 'normal',
  UNIQUE (reading_id, parameter)
);
CREATE TABLE IF NOT EXISTS environmental_asset_parameters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES environmental_assets(id) ON DELETE CASCADE,
  parameter TEXT NOT NULL,
  label TEXT NOT NULL,
  unit TEXT,
  min_value REAL,
  max_value REAL,
  decimal_places INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (asset_id, parameter)
);
`);

  // An install created before the unit became part of a sheet's identity has a
  // three-part unique index, under which two units would fight over one
  // laboratory-wide decontamination log. Rebuild it in place; nothing is lost
  // because the old key is a strict subset of the new one.
  {
    const indexes = database.prepare("PRAGMA index_list(routine_log_sheets)").all() as Array<{ name: string; unique: number }>;
    for (const index of indexes) {
      if (!index.unique || index.name.startsWith('sqlite_autoindex')) continue;
      const columns = (database.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>).map(c => c.name);
      if (columns.includes('subject_id') && !columns.includes('section_id')) {
        database.exec(`DROP INDEX IF EXISTS ${index.name}`);
      }
    }
    // SQLite puts the table-level UNIQUE into an autoindex, which cannot be
    // dropped, so an upgraded install gets the wider key as a named index
    // alongside it. Both hold; the wider one is the one that matters.
    database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_routine_sheets_identity
      ON routine_log_sheets(sheet_kind, subject_type, subject_id, IFNULL(section_id, 0), month)`);
  }

  // -------------------------------------------------------------------
  // Analyser links.
  //
  // The laboratory runs the national LHIMS middleware on one haematology
  // analyser and that link carries patient results. It must keep working
  // exactly as it does today, so a link carries a ROLE, and a link marked as
  // LHIMS's is never opened — the bridge refuses to bind its port or dial its
  // address. Everything else here is additive: the second haematology analyser
  // and both chemistry analysers transmit to nothing at present, so taking
  // them costs the existing arrangement nothing at all.
  // -------------------------------------------------------------------
  database.exec(`
CREATE TABLE IF NOT EXISTS instrument_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  equipment_id INTEGER REFERENCES equipment_items(id),
  section_id INTEGER REFERENCES sections(id),
  profile_key TEXT,                         -- sysmex_xn, mindray_bc5800, selectra_pro…
  role TEXT NOT NULL DEFAULT 'sechlims_only',  -- sechlims_only | lhims_owned | shared_forward
  mode TEXT NOT NULL DEFAULT 'server',      -- server | client | file_drop
  protocol TEXT NOT NULL DEFAULT 'astm',    -- astm | hl7 | delimited
  listen_host TEXT,                         -- what to bind in server mode; NULL = every interface
  listen_port INTEGER,
  remote_host TEXT,                         -- the analyser, in client mode
  remote_port INTEGER,
  watch_path TEXT,
  analyte_map TEXT,                         -- JSON: instrument mnemonic -> analyte name
  control_patterns TEXT,                    -- JSON: sample ids that mean "this is a control"
  -- Passing a copy onward to the LHIMS middleware. Off by default, and only
  -- ever for an analyser LHIMS is NOT already receiving.
  forward_enabled INTEGER NOT NULL DEFAULT 0,
  forward_host TEXT,
  forward_port INTEGER,
  auto_start INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  -- Live state, kept here so the screen and a restart agree about what happened
  state TEXT NOT NULL DEFAULT 'stopped',
  state_detail TEXT,
  last_connected_at TEXT,
  last_message_at TEXT,
  last_error TEXT,
  messages_received INTEGER NOT NULL DEFAULT 0,
  controls_matched INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_instrument_links_active ON instrument_links(is_active, role);

-- Analyser models a laboratory keeps for itself.
--
-- The models this system ships with are compiled in, which is right for them:
-- they are read from the vendors' own interface documents and from this
-- laboratory's LHIMS client configuration, and they should not drift. But two
-- things cannot live in a release.
--
-- The first is the DEFAULT a link starts from when the analyser is not one of
-- the listed models. Shipping that empty is what left a Parameter Mappings
-- screen with nothing in it and no way to begin. It now starts as the union of
-- every analyser of that discipline — and because a laboratory measures what
-- it measures, that set is editable here, once, for every link that follows.
--
-- The second is an analyser nobody has written a model for. Adding one used to
-- mean a code change; a row here is enough, and it appears in the Model list
-- beside the built-in ones from the moment it is saved.
--
-- The key column is what a link stores in profile_key, so it must stay stable. A row
-- whose key matches a built-in model overrides it, which is how a discipline
-- default is edited without touching the release.
CREATE TABLE IF NOT EXISTS analyser_models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  vendor TEXT NOT NULL DEFAULT '',
  discipline TEXT NOT NULL DEFAULT 'other',   -- haematology | chemistry | molecular | immunology | other
  protocol TEXT NOT NULL DEFAULT 'astm',      -- astm | hl7 | bt1500 | delimited | auto
  -- 'default' edits a discipline's starting set; 'custom' is an analyser this
  -- laboratory added. Nothing else may be written here.
  kind TEXT NOT NULL DEFAULT 'custom',
  analytes TEXT NOT NULL DEFAULT '{}',        -- JSON: instrument mnemonic -> parameter
  units TEXT NOT NULL DEFAULT '{}',           -- JSON: parameter -> the scale to keep it in
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_analyser_models_kind ON analyser_models(kind, is_active);

-- Everything an analyser has said, verbatim.
--
-- Kept whether or not it could be understood: the raw text of a message nobody
-- could map is exactly what is needed to map it, and an analyser that sends
-- something unexpected at 3am leaves evidence rather than a gap.
CREATE TABLE IF NOT EXISTS instrument_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id INTEGER REFERENCES instrument_links(id) ON DELETE CASCADE,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  peer TEXT,                                -- which address sent it
  raw_message TEXT,
  sample_id TEXT,
  lot_number TEXT,
  instrument_name TEXT,
  instrument_run_at TEXT,
  result_count INTEGER NOT NULL DEFAULT 0,
  parsed_values TEXT,                       -- JSON: [{ analyte, code, value, unit, flag }]
  -- What the message turned out to be, and where it went.
  kind TEXT NOT NULL DEFAULT 'unknown',     -- control | patient | unknown
  iqc_feed_message_id INTEGER REFERENCES iqc_feed_messages(id),
  forward_status TEXT NOT NULL DEFAULT 'not_required',  -- not_required | pending | sent | failed
  forward_attempts INTEGER NOT NULL DEFAULT 0,
  forward_error TEXT,
  forwarded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_instrument_messages_link ON instrument_messages(link_id, received_at);
CREATE INDEX IF NOT EXISTS idx_instrument_messages_kind ON instrument_messages(kind, received_at);
CREATE INDEX IF NOT EXISTS idx_instrument_messages_forward ON instrument_messages(forward_status);
`);

  // What makes one transmission itself.
  //
  // A message read from a FILE can be read again — a log followed from its
  // beginning, a folder swept twice, a client that rewrote what it had written.
  // Over a socket that cannot happen, and two identical transmissions are two
  // genuine runs; from a file it happens routinely, and a control run recorded
  // twice puts a point on a Levey-Jennings chart that never happened. The
  // fingerprint is of what the analyser SAID — which sample, which machine,
  // which moment, which values — not of the bytes, so a client that changed how
  // it writes its log is still recognised as having said the same thing twice.
  {
    const cols = new Set((database.prepare("PRAGMA table_info(instrument_messages)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('message_hash')) database.exec('ALTER TABLE instrument_messages ADD COLUMN message_hash TEXT');
    database.exec('CREATE INDEX IF NOT EXISTS idx_instrument_messages_hash ON instrument_messages(link_id, message_hash)');

    /* ----------------------------------------------------------------------
       One laboratory, several hosts.
       ----------------------------------------------------------------------
       A unit with two analysers has two machines running this software, one
       per analyser, and a bench standing at either of them can only populate
       from the one in front of it. So one host is named the MOTHER and the
       others become her CHILDREN: each child keeps every transmission it
       receives, exactly as it does now, and also sends a copy to the mother.

       `mesh_status` is that copy's journey, held on the message itself the
       way `forward_status` holds the journey to the LIS. A child that cannot
       reach the mother keeps the message pending and tries again, so an
       outage delays results rather than losing them.

       `mesh_origin` is set on the MOTHER's copy: the name of the child it
       came from, so a bench can see which machine ran the sample.
       ------------------------------------------------------------------- */
    if (!cols.has('mesh_status')) {
      database.exec("ALTER TABLE instrument_messages ADD COLUMN mesh_status TEXT NOT NULL DEFAULT 'not_required'");
    }
    if (!cols.has('mesh_attempts')) {
      database.exec('ALTER TABLE instrument_messages ADD COLUMN mesh_attempts INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('mesh_error')) database.exec('ALTER TABLE instrument_messages ADD COLUMN mesh_error TEXT');
    if (!cols.has('mesh_origin')) database.exec('ALTER TABLE instrument_messages ADD COLUMN mesh_origin TEXT');
    database.exec('CREATE INDEX IF NOT EXISTS idx_instrument_messages_mesh ON instrument_messages(mesh_status)');
  }

  /* ------------------------------------------------------------------------
     The children a mother has heard from.
     ------------------------------------------------------------------------
     Kept so an administrator can see which machines are reporting and when
     each last did, which is the one question worth asking of an arrangement
     like this: is anything missing.
     --------------------------------------------------------------------- */
  database.exec(`
CREATE TABLE IF NOT EXISTS mesh_children (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The child's own identifier, which it generates once and keeps.
  host_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  product TEXT,
  last_seen_at TEXT,
  messages_received INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_mesh_children_seen ON mesh_children(last_seen_at);
`);

  // Carrying a result INTO LHIMS, and taking a copy OUT of its middleware.
  //
  // The LHIMS client posts each result to api/update_result.php with a
  // measure_id — the number LHIMS knows a parameter by, taken from the
  // laboratory's own client configuration. SECHLIMS makes the same call for the
  // analysers the middleware never carried, which is how they reach LHIMS
  // without the middleware changing.
  //
  // In the other direction, `tap_path` points at the client's own append log.
  // Following that file is the only way an analyser LHIMS owns reaches SECHLIMS,
  // and it touches the transmission not at all.
  {
    const cols = new Set((database.prepare("PRAGMA table_info(instrument_links)").all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['forward_target', "forward_target TEXT NOT NULL DEFAULT 'lhims_api'"],
      ['lhims_url', 'lhims_url TEXT'],
      ['lhims_username', 'lhims_username TEXT'],
      // Stored because the delivery is unattended and has to survive a restart.
      // It is never returned by any endpoint and never written to a log.
      ['lhims_password', 'lhims_password TEXT'],
      ['lhims_map_key', 'lhims_map_key TEXT'],
      ['measure_map', 'measure_map TEXT'],
      // JSON: parameter name -> the unit SECHLIMS holds that parameter in.
      //
      // An analyser's transmitted unit is not always its displayed one. A
      // Sysmex XN shows RET# as 267.3 x10^9/L and sends 0.2673 x10^6/uL: the
      // same concentration, two scales. Recording whatever arrived left the
      // bench reading a number that did not match the analyser in front of
      // them, and left a control reading in one scale being charted against a
      // target in another. This says which scale this laboratory keeps, per
      // parameter, and the bridge rescales to it on the way in.
      ['unit_map', 'unit_map TEXT'],
      // JSON: parameter name -> the unit the RECEIVER keeps it in. The scale
      // SECHLIMS holds a result in need not be the scale LHIMS files it under,
      // and a number delivered into a field that means something else by it is
      // a wrong result in somebody's record. Where this says what the receiver
      // expects, the delivery is rescaled; where the arithmetic is not certain
      // the result is withheld and named rather than sent on a guess.
      ['outbound_unit_map', 'outbound_unit_map TEXT'],
      ['tap_path', 'tap_path TEXT'],
      ['tap_offset', 'tap_offset INTEGER NOT NULL DEFAULT 0'],
      // An analyser wired to this computer by an RS-232 cable rather than the
      // network. Both ends must agree on every one of these or the bytes
      // arrive as plausible-looking rubbish, so each is recorded rather than
      // assumed. The defaults are the BT1500's, from its service manual.
      ['serial_path', 'serial_path TEXT'],
      ['serial_baud', 'serial_baud INTEGER NOT NULL DEFAULT 9600'],
      ['serial_data_bits', 'serial_data_bits INTEGER NOT NULL DEFAULT 8'],
      ['serial_stop_bits', 'serial_stop_bits INTEGER NOT NULL DEFAULT 1'],
      ['serial_parity', "serial_parity TEXT NOT NULL DEFAULT 'none'"],
      ['serial_flow', "serial_flow TEXT NOT NULL DEFAULT 'hardware'"],
      // Who starts the conversation. 'listen' waits to be sent results, which
      // is what a BT1500 does when somebody presses "send to RS232" in the
      // analyser's own software; 'ask' runs the polled dialogue the service
      // manual describes. Waiting is the safe default: it puts nothing on the
      // wire, so it cannot disturb whatever is already there.
      ['poll_mode', "poll_mode TEXT NOT NULL DEFAULT 'listen'"],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE instrument_links ADD COLUMN ${ddl}`);
  }


  /* ==========================================================================
     Fetching, as well as being sent to
     --------------------------------------------------------------------------
     The bridge was built entirely around being pushed to: an analyser dials in
     or writes a file, and something arrives. That is how most transmission
     works, and it leaves two real gaps.

     The first is that nothing could be asked for. When a link has been down
     for an afternoon, or somebody has just set one up and wants to know
     whether the folder it is pointed at actually holds anything, there was no
     way to say "look now". `fetch_*` below is that: an interval for looking on
     a schedule, and a record of when it last looked and what it found, so the
     screen can answer "is this working?" without waiting for the analyser to
     decide to speak.

     The second is worse and was silent. A watched folder only ever reported
     files created while the watcher was running. Every file already sitting in
     it when the link started was invisible — permanently — and so was
     everything written while the host was off. A sweep fixes that, and
     `instrument_files` is what makes a sweep safe: it remembers which files
     have been read, by name, size and modification time, so looking again
     picks up what was missed without ingesting yesterday's results a second
     time. Re-reading a control run is not a harmless duplicate; it puts a
     point on a Levey-Jennings chart that never happened.
     ======================================================================= */
  {
    const cols = new Set((database.prepare("PRAGMA table_info(instrument_links)").all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      // Looking on a schedule, for the modes where looking is possible at all.
      // A listening socket has nothing to fetch; a folder and a log file do.
      ['fetch_enabled', 'fetch_enabled INTEGER NOT NULL DEFAULT 0'],
      ['fetch_interval_seconds', 'fetch_interval_seconds INTEGER NOT NULL DEFAULT 300'],
      ['last_fetch_at', 'last_fetch_at TEXT'],
      ['last_fetch_note', 'last_fetch_note TEXT'],
      // Which files in the watched folder are results, and what to do with one
      // after it has been read. Moving a file aside is how most analyser
      // exports are meant to be consumed; deleting is offered because some
      // write into a folder they also clear themselves.
      ['file_pattern', 'file_pattern TEXT'],
      ['archive_path', 'archive_path TEXT'],
      ['delete_after_read', 'delete_after_read INTEGER NOT NULL DEFAULT 0'],
      // Whether to hang up once a transmission has been acknowledged. Off by
      // default: an analyser that holds one connection all day must not have it
      // taken away. See AFTER_TRANSMISSION_LABELS for the two kinds of machine.
      ['close_after_message', 'close_after_message INTEGER NOT NULL DEFAULT 0'],
      // Which physical device last answered for the analyser's address, and the
      // other one if the address turned out to be shared. Two machines on one
      // address is the quietest network fault there is and the hardest to see
      // from inside an application; recording it is how it gets seen.
      ['last_peer_mac', 'last_peer_mac TEXT'],
      ['peer_conflict', 'peer_conflict TEXT'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE instrument_links ADD COLUMN ${ddl}`);
  }

  database.exec(`
CREATE TABLE IF NOT EXISTS instrument_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id INTEGER NOT NULL REFERENCES instrument_links(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_size INTEGER,
  -- The file's own modification time, not ours. A file replaced with a newer
  -- version of itself is a new file; the same file seen again is not.
  modified_at TEXT,
  read_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  message_count INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'read',
  note TEXT,
  UNIQUE(link_id, file_name, file_size, modified_at)
);
CREATE INDEX IF NOT EXISTS idx_instrument_files_link ON instrument_files(link_id, read_at);
`);

  /* ==========================================================================
     Graphs: scattergrams and distribution curves
     --------------------------------------------------------------------------
     An analyser such as the Sysmex XN does not send a graph down the wire. It
     names the graph and the picture file it wrote on its own computer, and the
     picture stays in a folder there. A link whose graphs are switched on is
     given that folder, and each picture is read from it and kept here with the
     result, so a report printed later, or printed by another host, shows the
     graphs the analyser drew at the time. A picture an analyser sends inside
     the message itself is kept the same way.

     Off by default: an analyser not set to write pictures still names them,
     and looking for files that will never exist is wasted work.
     ======================================================================= */
  {
    const cols = new Set((database.prepare("PRAGMA table_info(instrument_links)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('graphs_enabled')) database.exec('ALTER TABLE instrument_links ADD COLUMN graphs_enabled INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('graph_folder')) database.exec('ALTER TABLE instrument_links ADD COLUMN graph_folder TEXT');
  }

  /* ==========================================================================
     What a code is on the report, where the laboratory has said so
     --------------------------------------------------------------------------
     The report decides by the code whether a reading is a result, an analyser
     message or a graph. A code this link lists is read as the laboratory set
     it instead. JSON: code -> measurement | message | graphic. A code left out
     is decided by the code, as before. Read only by the report and by the
     keeping of graph pictures; delivery and the Result Filler are unchanged.
     ======================================================================= */
  {
    const cols = new Set((database.prepare("PRAGMA table_info(instrument_links)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('reading_kinds')) database.exec('ALTER TABLE instrument_links ADD COLUMN reading_kinds TEXT');
  }

  database.exec(`
CREATE TABLE IF NOT EXISTS instrument_message_graphics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_message_id INTEGER NOT NULL REFERENCES instrument_messages(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,                  -- as the analyser named it: SCAT_WDF, DIST_RBC
  reference TEXT,                         -- the picture file the analyser named, if it named one
  mime_type TEXT,
  image BLOB,
  -- waiting: the file has not appeared yet; received: the picture is kept;
  -- not_found: it never appeared; refused: what was found is not a picture
  -- this system will print.
  state TEXT NOT NULL DEFAULT 'waiting',
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  received_at TEXT,
  -- A child's copy on its way to the mother, as for the message itself.
  mesh_status TEXT NOT NULL DEFAULT 'not_required',
  mesh_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(instrument_message_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_instrument_message_graphics_state ON instrument_message_graphics(state);
CREATE INDEX IF NOT EXISTS idx_instrument_message_graphics_mesh ON instrument_message_graphics(mesh_status);
`);

  // A feed message says which link produced it, so the IQC bench can see which
  // analyser a waiting control came off.
  {
    const cols = new Set((database.prepare("PRAGMA table_info(iqc_feed_messages)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('link_id')) database.exec('ALTER TABLE iqc_feed_messages ADD COLUMN link_id INTEGER REFERENCES instrument_links(id)');
    if (!cols.has('instrument_message_id')) database.exec('ALTER TABLE iqc_feed_messages ADD COLUMN instrument_message_id INTEGER REFERENCES instrument_messages(id)');
  }

  // ── The blood bank is a unit like any other, and a unit is run by a supervisor
  //
  // The laboratory says "unit supervisor"; the system said "Section Head" for
  // the profile, "… Unit Head" for the posts, and kept a separate, much
  // narrower "Blood Bank Unit Head" that could not prepare a bench schedule or
  // define a control. Two vocabularies for one job, and one unit quietly
  // treated as a lesser case.
  //
  // The rows are RENAMED, never replaced: a profile carries the permissions an
  // administrator granted it and the accounts that follow it, and a position
  // carries its occupants, its reporting line and its history. Renaming keeps
  // every one of those; inserting a new row and pointing people at it would
  // lose them. Where both names somehow exist, the old one is left alone
  // rather than collided with the UNIQUE index.
  {
    const renameRole = (from: string, to: string) => {
      const source = database.prepare('SELECT id FROM roles WHERE name = ?').get(from) as { id: number } | undefined;
      if (!source) return;
      const taken = database.prepare('SELECT id FROM roles WHERE name = ?').get(to) as { id: number } | undefined;
      if (taken) return;
      database.prepare('UPDATE roles SET name = ? WHERE id = ?').run(to, source.id);
    };
    renameRole('Section Head', 'Unit Supervisor');
    renameRole('Blood Bank Unit Head', 'Blood Bank Unit Supervisor');

    // "Haematology Unit Head" → "Haematology Unit Supervisor", and the same for
    // every other post named that way, including any unit the laboratory added
    // itself. A title already ending in "Supervisor" is left as it is.
    const posts = database.prepare("SELECT id, title FROM positions WHERE title LIKE '%Unit Head%' OR title LIKE '%Head of Unit%'")
      .all() as Array<{ id: number; title: string }>;
    for (const post of posts) {
      const renamed = post.title
        .replace(/\bUnit\s+Head\b/gi, 'Unit Supervisor')
        .replace(/\bHead\s+of\s+Unit\b/gi, 'Unit Supervisor');
      if (renamed === post.title) continue;
      const taken = database.prepare('SELECT id FROM positions WHERE title = ? AND id != ?').get(renamed, post.id);
      if (taken) continue;
      database.prepare('UPDATE positions SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(renamed, post.id);
    }
  }

  /*
   * Prospective or retrospective: is this lot in use, or is its history being
   * entered after the fact?
   *
   * A laboratory bringing years of existing quality control onto this system
   * registers lots that were procured, run and finished long ago. Held to their
   * expiry dates they are refused outright — a run that genuinely happened in
   * 2023 cannot be recorded, and the bench board fills with lots nobody is
   * being asked to use. Everything recorded before this is a lot in current
   * use, which is what the default reads.
   */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_materials)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('recording_basis')) {
      database.exec("ALTER TABLE iqc_materials ADD COLUMN recording_basis TEXT NOT NULL DEFAULT 'prospective'");
    }
  }

  /*
   * A lot of a control, and the series its lots form.
   *
   * The register held one row per lot and nothing tying the lots together, so
   * eight consecutive lots of the same control read as eight unrelated
   * controls: the schedule showed eight lines, the chart broke at every lot
   * change, and a month in which the laboratory ran the control every single
   * day reported seven controls as never run.
   *
   *   continues_material_id   the lot this one took over from
   *   series_id               the first lot of the chain — the series itself
   *   in_use_from / in_use_to the stretch this lot may be run in
   *
   * Every existing lot becomes a series of one, which is exactly what it is
   * until somebody says a later lot continues it. The period is left empty on
   * what is already recorded: a lot nobody has dated is treated as always in
   * use, so nothing already on the system changes meaning overnight.
   */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_materials)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('continues_material_id')) {
      database.exec('ALTER TABLE iqc_materials ADD COLUMN continues_material_id INTEGER REFERENCES iqc_materials(id)');
    }
    if (!cols.has('series_id')) {
      database.exec('ALTER TABLE iqc_materials ADD COLUMN series_id INTEGER REFERENCES iqc_materials(id)');
    }
    if (!cols.has('in_use_from')) database.exec('ALTER TABLE iqc_materials ADD COLUMN in_use_from TEXT');
    if (!cols.has('in_use_to')) database.exec('ALTER TABLE iqc_materials ADD COLUMN in_use_to TEXT');
    database.exec('UPDATE iqc_materials SET series_id = id WHERE series_id IS NULL');
    database.exec('CREATE INDEX IF NOT EXISTS idx_iqc_materials_series ON iqc_materials(series_id)');
  }

  /*
   * Which transmission a previously run sample was enrolled from.
   *
   * `feed_message_id` points at iqc_feed_messages, which holds CONTROL runs —
   * and a previously run sample is a patient's sample, whose transmission lives
   * in instrument_messages. Enrolling one from the analyser therefore wrote a
   * patient message's id into a column whose foreign key names the other table,
   * and the insert failed outright: "FOREIGN KEY constraint failed", with the
   * sample number and every reading already filled in correctly on the screen.
   *
   * So the provenance gets the column it was always about. The old one stays
   * for the control-run case and for what is already recorded.
   */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_retained_samples)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('instrument_message_id')) {
      database.exec('ALTER TABLE iqc_retained_samples ADD COLUMN instrument_message_id INTEGER REFERENCES instrument_messages(id)');
    }
  }

  /*
   * ONE APPOINTMENT REGISTER
   * --------------------------------------------------------------------
   * Who holds a post was recorded in two unrelated places and written from
   * five. `staff_position_assignments` said who held "Microbiology Unit
   * Supervisor"; `sections.head_staff_id` said who ran Microbiology; and the
   * organogram, the unit profile, the personnel register, staff registration
   * and the quick-assignment form each wrote one of them without consulting
   * the other. Appointing a new supervisor therefore left the old one holding
   * the post — visibly on the register, and invisibly in the permission
   * resolver, which reads the post's access profile off exactly these rows.
   *
   * Three things make that impossible from here on.
   *
   *   A post SAYS WHICH UNIT IT SUPERVISES, rather than being guessed at from
   *   its title, and a unit has at most one such post.
   *
   *   AN APPOINTED POST has at most ONE HOLDER. Appointing a successor ENDS
   *   the predecessor's appointment; it no longer demotes them to a second,
   *   invisible assignment that still carried the post's access. This holds of
   *   appointed offices only — the manager, the officers, the unit
   *   supervisors. A bench grade is a grade and not an office: ten technicians
   *   hold "Laboratory Technician" and nothing about that is a conflict.
   *
   *   `sections.head_staff_id` is DERIVED from the appointment and maintained
   *   with it, so the many readers of it — scheduling, duty rosters, alerts,
   *   quality control, the permission resolver — keep working and cannot
   *   disagree with the register.
   *
   * What is already on file is reconciled once, below: where a post has
   * several holders the most recent appointment stands and the rest are
   * ended, and every unit's head is set from its supervisor post. It is
   * written to the audit log, and the Appointments tab shows the outcome so a
   * laboratory can correct anything the reconciliation read differently.
   */
  {
    const positionCols = new Set((database.prepare('PRAGMA table_info(positions)').all() as Array<{ name: string }>).map(c => c.name));
    const hasPositions = positionCols.size > 0;
    if (hasPositions && !positionCols.has('supervises_section_id')) {
      database.exec('ALTER TABLE positions ADD COLUMN supervises_section_id INTEGER REFERENCES sections(id)');
    }

    /*
     * Read the posts' own titles ONCE, and only while no post has been marked.
     *
     * Tying this to the moment the column was added was too narrow: a database
     * that gained the column but never got as far as the backfill would have
     * carried on with no post attached to any unit — which is worse than not
     * having started, because nothing would then keep a unit's supervisor in
     * step with the appointment. Keyed on the state instead, it runs once and
     * never argues with a laboratory that has since said otherwise.
     */
    if (hasPositions) {
      const marked = database.prepare('SELECT COUNT(*) AS n FROM positions WHERE supervises_section_id IS NOT NULL').get() as { n: number };
      if (Number(marked?.n ?? 0) === 0) {
      /*
       * Which post supervises which unit, read once off the titles the
       * laboratory already uses. Only one post per unit is marked — the
       * longest title match, then the lowest id — because two posts claiming
       * one unit is the very ambiguity being removed.
       */
      try {
        const units = database.prepare('SELECT id, name FROM sections').all() as Array<{ id: number; name: string }>;
        const posts = database.prepare("SELECT id, title FROM positions WHERE COALESCE(is_active, 1) = 1 ORDER BY id").all() as Array<{ id: number; title: string }>;
        const synonyms: Record<string, string[]> = {
          biochemistry: ['clinical chemistry', 'chemical pathology', 'chemistry'],
          haematology: ['hematology'],
          microbiology: ['micro'],
          'blood bank': ['transfusion', 'immunohaematology', 'immunohematology'],
        };
        const takenUnit = new Set<number>();
        const chosen = new Map<number, { positionId: number; score: number }>();
        for (const post of posts) {
          const title = String(post.title ?? '').toLowerCase();
          if (!/supervisor|unit head|head of|in charge|incharge/.test(title)) continue;
          let best: { unitId: number; score: number } | null = null;
          for (const unit of units) {
            const names = [String(unit.name ?? '').toLowerCase(), ...(synonyms[String(unit.name ?? '').toLowerCase()] ?? [])];
            for (const name of names) {
              if (name && title.includes(name) && (!best || name.length > best.score)) best = { unitId: unit.id, score: name.length };
            }
          }
          if (!best) continue;
          const held = chosen.get(best.unitId);
          if (!held || best.score > held.score) chosen.set(best.unitId, { positionId: post.id, score: best.score });
        }
        const mark = database.prepare('UPDATE positions SET supervises_section_id = ? WHERE id = ?');
        for (const [unitId, pick] of chosen) {
          if (takenUnit.has(unitId)) continue;
          takenUnit.add(unitId);
          mark.run(unitId, pick.positionId);
        }
      } catch { /* a laboratory with no units marks its posts by hand */ }
      }
    }

    /*
     * One supervising post per unit, in the database.
     *
     * The companion rule — one holder per appointed post — cannot be an index,
     * because whether a post is an office or a grade is a column of
     * `positions` and an index cannot read across the join. It is held in
     * `appointments.ts`, which every write now goes through, and the register
     * reports any breach it finds rather than hiding it.
     */
    const enforce = () => {
      try {
        database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_one_supervisor_per_unit
          ON positions(supervises_section_id)
          WHERE supervises_section_id IS NOT NULL AND COALESCE(is_active, 1) = 1`);
      } catch { /* left to the Appointments tab to resolve */ }
    };

    if (hasPositions) {
      try {
        const changes: Array<Record<string, unknown>> = [];
        database.transaction(() => {
          /*
           * One holder per post: the most recent appointment stands.
           *
           * "Most recent" rather than "the one the unit record names", because
           * the complaint this fixes is a successor who was appointed and an
           * incumbent who would not go away. A laboratory that reads it
           * differently changes it in one click on the Appointments tab.
           */
          const contested = database.prepare(`SELECT spa.position_id AS id, COUNT(*) AS n
              FROM staff_position_assignments spa
              JOIN positions p ON p.id = spa.position_id
              WHERE spa.is_active = 1
                -- An appointed office only. A bench grade is held by everybody
                -- graded into it, and ending nine technicians' assignments
                -- because a tenth shares their grade would be vandalism.
                AND (COALESCE(p.is_core, 0) = 1 OR p.supervises_section_id IS NOT NULL)
              GROUP BY spa.position_id HAVING n > 1`)
            .all() as Array<{ id: number; n: number }>;
          for (const post of contested) {
            const rows = database.prepare(`SELECT id, staff_id, assignment_type FROM staff_position_assignments
                WHERE position_id = ? AND is_active = 1
                ORDER BY CASE assignment_type WHEN 'primary' THEN 0 ELSE 1 END, id DESC`)
              .all(post.id) as Array<{ id: number; staff_id: number; assignment_type: string }>;
            // A deputy is a different office and is left alone; one is kept.
            const deputies = rows.filter(r => r.assignment_type === 'deputy');
            const holders = rows.filter(r => r.assignment_type !== 'deputy');
            const keepHolder = holders[0] ?? null;
            const keepDeputy = deputies[0] ?? null;
            for (const row of rows) {
              if (row.id === keepHolder?.id || row.id === keepDeputy?.id) continue;
              database.prepare(`UPDATE staff_position_assignments
                  SET is_active = 0, ends_at = CURRENT_TIMESTAMP WHERE id = ?`).run(row.id);
              changes.push({ positionId: post.id, endedStaffId: row.staff_id, was: row.assignment_type });
            }
            if (keepHolder && keepHolder.assignment_type !== 'primary') {
              database.prepare("UPDATE staff_position_assignments SET assignment_type = 'primary' WHERE id = ?").run(keepHolder.id);
              changes.push({ positionId: post.id, promotedStaffId: keepHolder.staff_id });
            }
          }

          /*
           * Every unit's head, from its supervisor post.
           *
           * Where the post is vacant and the unit names a head, the head
           * becomes the appointment: the laboratory said who runs the unit and
           * nothing here throws that away.
           */
          const supervised = database.prepare(`SELECT p.id AS position_id, p.supervises_section_id AS section_id,
                (SELECT staff_id FROM staff_position_assignments spa
                   WHERE spa.position_id = p.id AND spa.is_active = 1 AND spa.assignment_type = 'primary'
                   ORDER BY spa.id DESC LIMIT 1) AS holder_staff_id
              FROM positions p
              WHERE p.supervises_section_id IS NOT NULL AND COALESCE(p.is_active, 1) = 1`)
            .all() as Array<{ position_id: number; section_id: number; holder_staff_id: number | null }>;
          for (const post of supervised) {
            const unit = database.prepare('SELECT head_staff_id FROM sections WHERE id = ?').get(post.section_id) as
              { head_staff_id: number | null } | undefined;
            if (!unit) continue;
            if (post.holder_staff_id) {
              if (Number(unit.head_staff_id ?? 0) !== Number(post.holder_staff_id)) {
                database.prepare('UPDATE sections SET head_staff_id = ? WHERE id = ?').run(post.holder_staff_id, post.section_id);
                changes.push({ sectionId: post.section_id, headSetTo: post.holder_staff_id, from: unit.head_staff_id });
              }
              /*
               * And the supervisor belongs to the unit they supervise.
               *
               * This is the other half of the rotation that went wrong: a
               * supervisor moved to another unit kept her old unit on her
               * staff record, and that record is what every unit-scoped screen
               * reads to decide whose work she sees.
               */
              const holder = database.prepare('SELECT section_id FROM staff WHERE id = ?').get(post.holder_staff_id) as
                { section_id: number | null } | undefined;
              if (holder && Number(holder.section_id ?? 0) !== Number(post.section_id)) {
                database.prepare('UPDATE staff SET section_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
                  .run(post.section_id, post.holder_staff_id);
                changes.push({ staffId: post.holder_staff_id, movedToSection: post.section_id, from: holder.section_id });
              }
            } else if (unit.head_staff_id) {
              const exists = database.prepare(`SELECT id FROM staff_position_assignments
                  WHERE position_id = ? AND staff_id = ? AND is_active = 1`).get(post.position_id, unit.head_staff_id);
              if (!exists) {
                database.prepare(`INSERT INTO staff_position_assignments (staff_id, position_id, assignment_type)
                    VALUES (?, ?, 'primary')`).run(unit.head_staff_id, post.position_id);
                changes.push({ positionId: post.position_id, appointedFromUnitHead: unit.head_staff_id });
              }
            }
          }
        })();

        if (changes.length) {
          try {
            database.prepare(`INSERT INTO audit_logs (actor_user_id, action, entity, entity_id, new_value)
                VALUES (NULL, 'reconcile', 'staff_position_assignments', 'appointments',
                        ?)`).run(JSON.stringify({ changes: changes.slice(0, 200), total: changes.length }));
          } catch { /* the reconciliation stands whether or not it could be logged */ }
        }
      } catch { /* a database that cannot be reconciled is left exactly as it was */ }
      enforce();
    }
  }

  /*
   * The internal quality control programme.
   *
   * A register of the runs that happened cannot show that the plan was
   * followed: it holds no record of the mornings nobody ran anything, which
   * are the mornings worth knowing about. Three tables carry the plan and the
   * exceptions to it, and none of them touches a run — a run is still recorded
   * in iqc_runs, by a person, exactly as before.
   *
   *   iqc_schedules        what each control is expected to do, and when.
   *                        Absent, the control's own registered frequency
   *                        decides, so the programme answers for every control
   *                        from the day it is switched on.
   *
   *   iqc_missed_runs      a scheduled run that did not happen, and why. A
   *                        laboratory that cannot record this will invent the
   *                        run instead, which is the one outcome worth
   *                        designing against.
   *
   *   iqc_test_exemptions  an examination deliberately left out of the
   *                        programme, with the ground, who decided and when it
   *                        is reviewed. Silence is not an exemption.
   */
  database.exec(`
CREATE TABLE IF NOT EXISTS iqc_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iqc_material_id INTEGER NOT NULL UNIQUE REFERENCES iqc_materials(id) ON DELETE CASCADE,
  frequency TEXT NOT NULL DEFAULT 'daily',     -- daily | per_shift | weekly | event
  weekdays TEXT,                               -- JSON [1..7], 1 = Monday; null or [] = every day
  shifts TEXT,                                 -- JSON ['Morning','Afternoon','Night'], for per_shift
  starts_on TEXT,                              -- nothing is expected before this day
  ends_on TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS iqc_missed_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iqc_material_id INTEGER NOT NULL REFERENCES iqc_materials(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  shift TEXT,
  reason TEXT NOT NULL,
  recorded_by_staff_id INTEGER REFERENCES staff(id),
  recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INTEGER REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_iqc_missed_once
  ON iqc_missed_runs(iqc_material_id, due_date, IFNULL(shift, ''));
CREATE INDEX IF NOT EXISTS idx_iqc_missed_date ON iqc_missed_runs(due_date);
CREATE TABLE IF NOT EXISTS iqc_test_exemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_id INTEGER NOT NULL REFERENCES lab_test_catalog(id) ON DELETE CASCADE,
  section_id INTEGER REFERENCES sections(id),
  ground TEXT NOT NULL DEFAULT 'other',
  reason TEXT NOT NULL,
  review_on TEXT,
  approved_by_staff_id INTEGER REFERENCES staff(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  withdrawn_at TEXT,
  withdrawn_by INTEGER REFERENCES users(id),
  withdrawal_reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- One live exemption per examination; a withdrawn one stays on the record.
CREATE UNIQUE INDEX IF NOT EXISTS idx_iqc_exemption_live
  ON iqc_test_exemptions(test_id) WHERE is_active = 1;
`);

  // ── A placement has an end, and the end has to arrive on its own ──────────
  //
  // A student, an intern, a national service person or a locum is in the
  // laboratory for a stated period and then gone. Recorded as ordinary staff
  // they stayed on the register, in the head count and on the rosters long
  // after they left, and their login kept working — because somebody had to
  // remember to retire them, and nobody does.
  //
  // So the placement carries its own end date. `appointment_date` is the day
  // it starts, as it is for everybody; these three columns are what closes it:
  // when it ends, when the laboratory was warned, and when the withdrawal
  // actually ran.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(staff)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('placement_end_date')) database.exec('ALTER TABLE staff ADD COLUMN placement_end_date TEXT');
    if (!cols.has('placement_notice_at')) database.exec('ALTER TABLE staff ADD COLUMN placement_notice_at TEXT');
    if (!cols.has('placement_closed_at')) database.exec('ALTER TABLE staff ADD COLUMN placement_closed_at TEXT');
    database.exec('CREATE INDEX IF NOT EXISTS idx_staff_placement_end ON staff(placement_end_date)');
  }

  seedDecontaminationFrameworks(database);

  seedNotificationSounds(database);
  seedFormTemplates(database);
  seedCompetencyFrameworks(database);
  seedOrientationFrameworks(database);
  seedSupplierEvaluationFrameworks(database);

  // A handoff to Microsoft Word can be read-only: opening a controlled SOP to
  // read it is reading, and needs no authoring right. The flag says whether
  // this particular handoff may write a new version back.
  {
    const officeCols = database.prepare("PRAGMA table_info(office_edit_sessions)").all() as Array<{ name: string }>;
    if (officeCols.length > 0 && !officeCols.some(c => c.name === 'read_only')) {
      database.exec('ALTER TABLE office_edit_sessions ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0');
    }
  }

  // ---------------------------------------------------------------------
  // Last: deliver the tasks that never reached anybody
  // ---------------------------------------------------------------------
  // Runs at the END of the migration, after every column this query reads has
  // actually been added.
  // Attestations and declarations were notified by looping over the LOGIN
  // ACCOUNTS attached to a staff record. Somebody with no account yet, or whose
  // account was linked afterwards, got no notification row — and never would,
  // because the loop only ran when the document was issued. Whole benches were
  // therefore holding pending attestations they were never told about, while
  // the same work piled up unread in the administrator's inbox.
  //
  // Notifications are addressed to the STAFF RECORD now (see notifyStaff in
  // routes/documents.ts). This writes the ones that were missed, once, so the
  // existing backlog lands where it belongs instead of staying invisible.
  {
    const hasAttestations = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'document_attestations'",
    ).get() as { name: string } | undefined;
    const alreadyDelivered = (database.prepare("SELECT value FROM settings WHERE key = 'attestationNotificationsBackfilled'").get() as { value: string } | undefined)?.value;
    if (hasAttestations && alreadyDelivered !== '2') {
      const outstanding = database.prepare(`
        SELECT a.id, a.staff_id AS staffId, a.due_date AS dueDate, a.document_id AS documentId,
               d.title, d.document_code AS documentCode
        FROM document_attestations a
        JOIN documents d ON d.id = a.document_id
        WHERE a.status IN ('pending', 'overdue')
          AND s_active(a.staff_id) = 1
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
            WHERE n.record_type = 'document_attestations' AND n.record_id = CAST(a.id AS TEXT)
              AND n.assigned_to_staff_id = a.staff_id
          )
      `.replace('s_active(a.staff_id) = 1', '(SELECT is_active FROM staff WHERE id = a.staff_id) = 1'))
        .all() as Array<{ id: number; staffId: number; dueDate: string | null; documentId: number; title: string; documentCode: string | null }>;

      const accountOf = database.prepare('SELECT id FROM users WHERE staff_id = ? AND is_active = 1 ORDER BY id LIMIT 1');
      const insert = database.prepare(`INSERT INTO notifications
        (user_id, module_key, title, message, status, severity, notification_type, record_type, record_id,
         assigned_to_staff_id, assigned_to_user_id, action_url, action_label, due_date, created_by)
        VALUES (?, 'documents', ?, ?, 'unread', 'medium', 'follow_up', 'document_attestations', ?, ?, ?, ?, 'Read & attest', ?, ?)`);
      const tx = database.transaction(() => {
        for (const a of outstanding) {
          const account = accountOf.get(a.staffId) as { id: number } | undefined;
          const message = `Please read and attest: ${a.documentCode ? a.documentCode + ' — ' : ''}${a.title}${a.dueDate ? ` (due ${a.dueDate})` : ''}`;
          insert.run(
            account?.id ?? null, 'Controlled document awaiting your attestation', message,
            String(a.id), a.staffId, account?.id ?? null,
            `/documents?open=${a.documentId}&attest=${a.id}`, a.dueDate, account?.id ?? null,
          );
        }
      });
      tx();
      database.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('attestationNotificationsBackfilled', '2', CURRENT_TIMESTAMP)").run();
      if (outstanding.length) {
        database.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, new_value) VALUES (NULL, ?, ?, ?)')
          .run('attestation_notifications_backfilled', 'notifications', JSON.stringify({ delivered: outstanding.length }));
        console.log(`[migrate] delivered ${outstanding.length} attestation notification(s) that never reached their staff`);
      }
    }
  }

  /* ==========================================================================
     What the dashboards read
     --------------------------------------------------------------------------
     Every screen in the system opens on a summary, and a summary is a dozen
     COUNT(*)s over the tables that grow fastest. `notifications` is the worst
     of them: one row per person per controlled document, per due activity, per
     alert — thousands within weeks of going live — and the notification
     summary alone runs ten counts over it, filtering on status, severity, due
     date, type and who it is addressed to. Without an index each of those is a
     full scan of the table, so the dashboard got slower every day the
     laboratory used it. The same is true of the task queue and the review
     calendar the dashboards read beside it.

     These are covering indexes for exactly the filters those summaries use.
     They cost a little on write — a notification is inserted once — and turn
     the reads, which happen on every page load for every member of staff, from
     scans into lookups.
     ========================================================================= */
  // A column named here may have arrived in a later migration than the table,
  // so each index is created only once its columns are actually present —
  // a missing one would abort the migration and take the database with it.
  {
    const columnsOf = (table: string) =>
      new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));
    const wanted: Array<[string, string, string[]]> = [
      ['idx_notifications_status', 'notifications', ['status', 'severity']],
      ['idx_notifications_due', 'notifications', ['due_date', 'status']],
      ['idx_notifications_type', 'notifications', ['notification_type', 'status']],
      ['idx_notifications_module', 'notifications', ['module_key', 'status']],
      // Covering, in that order: the dashboard's "alerts by module" tile filters
      // on status and groups by module, and this lets it answer from the index
      // without touching a row of the table.
      ['idx_notifications_status_module', 'notifications', ['status', 'module_key']],
      ['idx_notifications_assignee', 'notifications', ['assigned_to_staff_id', 'status']],
      ['idx_notifications_user', 'notifications', ['user_id', 'status']],
      ['idx_task_queue_status', 'user_task_queue', ['status', 'assigned_to_staff_id']],
      ['idx_task_queue_assignee', 'user_task_queue', ['assigned_to_staff_id', 'status', 'due_date']],
      ['idx_review_calendar_due', 'review_calendar_items', ['status', 'due_date']],
      ['idx_audit_logs_created', 'audit_logs', ['created_at']],
      ['idx_audit_logs_entity', 'audit_logs', ['entity', 'created_at']],
    ];
    const tables = new Map<string, Set<string>>();
    for (const [name, table, cols] of wanted) {
      if (!tables.has(table)) {
        const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        tables.set(table, exists ? columnsOf(table) : new Set<string>());
      }
      const present = tables.get(table)!;
      if (present.size === 0 || !cols.every(c => present.has(c))) continue;
      database.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${cols.join(', ')})`);
    }
  }

  // An install created before the verification record grew its present shape
  // has the table without these columns, and every screen that reads it dies on
  // "no such column". CREATE TABLE IF NOT EXISTS cannot repair an existing
  // table, so the columns are added here.
  {
    const has = (table: string) =>
      new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));
    const ensure = (table: string, columns: Array<[string, string]>) => {
      const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!exists) return;
      const present = has(table);
      for (const [col, ddl] of columns) {
        if (!present.has(col)) {
          try { database.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); } catch { /* another process won the race */ }
        }
      }
    };
    ensure('equipment_verifications', [
      ['verification_number', 'verification_number TEXT'],
      ['verification_type', 'verification_type TEXT'],
      ['verification_date', 'verification_date TEXT'],
      ['reason', 'reason TEXT'],
      ['acceptance_criteria', 'acceptance_criteria TEXT'],
      ['results_summary', 'results_summary TEXT'],
      ['conclusion', 'conclusion TEXT'],
      ['status', "status TEXT NOT NULL DEFAULT 'in_progress'"],
      ['verified_by_staff_id', 'verified_by_staff_id INTEGER REFERENCES staff(id)'],
      ['approved_by_staff_id', 'approved_by_staff_id INTEGER REFERENCES staff(id)'],
      ['evidence_file_id', 'evidence_file_id INTEGER REFERENCES files(id)'],
      ['created_by', 'created_by INTEGER REFERENCES users(id)'],
      ['updated_at', 'updated_at TEXT'],
    ]);
    ensure('equipment_calibration_records', [
      ['calibration_date', 'calibration_date TEXT'],
      ['next_due_date', 'next_due_date TEXT'],
      ['result', 'result TEXT'],
      ['provider', 'provider TEXT'],
      ['certificate_number', 'certificate_number TEXT'],
    ]);
  }

  /* ==========================================================================
     Changing a log sheet entry after the day it belongs to
     --------------------------------------------------------------------------
     A reading is an assertion about a moment. Correcting one you have just
     written is ordinary work — the wrong box, a transposed digit, a re-read
     after the door was found ajar — and needs no ceremony beyond the audit
     trail every write already leaves.

     Changing one that has stood for more than a day is a different act. The record has
     been relied on: the morning handover read it, the excursion register
     counted it, somebody may have released results against it. ISO 15189:2022
     §8.4 and §7.5 both say the same thing about a record altered after the
     fact — the original stays legible, who changed it and why is part of the
     record, and the change is authorised by somebody senior to whoever made
     the entry.

     So this table is the amendment trail: what the cell said, what it says
     now, who authorised the change and the reason they gave. Nothing is
     overwritten silently, and the sheet shows an amended cell as amended.
     ========================================================================= */
  database.exec(`
CREATE TABLE IF NOT EXISTS routine_log_cell_amendments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id INTEGER NOT NULL REFERENCES routine_log_sheets(id),
  row_id INTEGER NOT NULL REFERENCES routine_log_rows(id),
  day INTEGER NOT NULL,
  slot TEXT NOT NULL,
  -- 'amend' changed a value; 'delete' withdrew the entry altogether.
  action TEXT NOT NULL DEFAULT 'amend',
  old_value_num REAL,
  old_value_text TEXT,
  old_status TEXT,
  old_note TEXT,
  old_recorded_by_staff_id INTEGER REFERENCES staff(id),
  old_recorded_at TEXT,
  new_value_num REAL,
  new_value_text TEXT,
  new_status TEXT,
  reason TEXT NOT NULL,
  amended_by_staff_id INTEGER REFERENCES staff(id),
  amended_by_user_id INTEGER REFERENCES users(id),
  amended_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_log_amendments_cell
  ON routine_log_cell_amendments(sheet_id, row_id, day, slot);
`);

  // A cell carries the count of times it has been amended, so the grid can mark
  // it without joining the trail for every one of a thousand cells.
  //
  // `first_recorded_at` is when the entry was FIRST made, which is a different
  // question from `recorded_at` and the one that decides whether the person
  // who typed it may still correct it. `recorded_at` moves every time the cell
  // is written, so measuring the correction window from it would hand out a
  // fresh window with every edit; this one is set once and kept.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(routine_log_cells)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('amendment_count')) database.exec('ALTER TABLE routine_log_cells ADD COLUMN amendment_count INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('last_amended_at')) database.exec('ALTER TABLE routine_log_cells ADD COLUMN last_amended_at TEXT');
    if (!cols.has('last_amend_reason')) database.exec('ALTER TABLE routine_log_cells ADD COLUMN last_amend_reason TEXT');
    if (!cols.has('first_recorded_at')) {
      database.exec('ALTER TABLE routine_log_cells ADD COLUMN first_recorded_at TEXT');
      // Entries written before this column existed are given the only first
      // time known about them. They are all long past the window anyway.
      database.exec('UPDATE routine_log_cells SET first_recorded_at = recorded_at WHERE first_recorded_at IS NULL');
    }
  }

  /* ==========================================================================
     Target values a laboratory established for itself
     --------------------------------------------------------------------------
     A commercial control arrives with an assayed mean and, very often, no SD —
     and an in-house control arrives with neither. Without an SD there is no z
     score, so Westgard cannot run, the Levey-Jennings chart cannot be drawn,
     and the control is recorded but never actually controls anything.

     ISO 15189:2022 §7.3.7.2 and CLSI C24 both answer this the same way: the
     laboratory establishes its own mean and SD from its own runs of that lot on
     that instrument, because the number that matters is this laboratory's
     imprecision, not the manufacturer's. Twenty points over twenty days is the
     definitive set; twenty points over at least five days may serve as interim
     limits until the twenty days are in.

     These columns hold what was established, from how much data, over what
     period — so the chart can say where its limits came from, and an assessor
     asking "who decided ±0.4?" gets an answer with a date on it.
     ========================================================================= */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(iqc_analytes)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['established_mean', 'established_mean REAL'],
      ['established_sd', 'established_sd REAL'],
      ['established_n', 'established_n INTEGER'],
      ['established_days', 'established_days INTEGER'],
      ['established_from', 'established_from TEXT'],
      ['established_to', 'established_to TEXT'],
      ['established_at', 'established_at TEXT'],
      ['established_by', 'established_by INTEGER REFERENCES users(id)'],
      // 'interim' while the twenty days are still being collected, 'definitive'
      // once they are in. A laboratory that has entered the vendor's own SD
      // keeps it: what is established here never silently overwrites it.
      ['established_basis', 'established_basis TEXT'],
      ['established_excluded', 'established_excluded INTEGER'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE iqc_analytes ADD COLUMN ${ddl}`);
  }


  /* ==========================================================================
     Training that an outside person delivered, and training that adds up
     --------------------------------------------------------------------------
     A training event could only name a trainer who was on the staff register.
     So when the supplier's engineer came and trained four people on the new
     analyser, there was nowhere to put his name — the field was a dropdown of
     employees — and the laboratory's own record said the session had no
     trainer. Most of the training that matters most is exactly that: the
     application specialist, the reference laboratory, the visiting trainer,
     the online course.

     Two separate facts were being confused, so both are stored:
       delivery_mode — internal or external: who ARRANGED and ran the session.
       trainer_type  — a member of staff, or somebody from outside: who TAUGHT.
     They do not always agree. An in-house session can be taught by the
     supplier's engineer, and a member of staff can teach on an external
     course, so neither is inferred from the other.

     The rest of these columns answer the question a training register is
     actually asked and could never answer: did it work? A session now carries
     how its effect will be judged and by when, and until somebody records the
     finding it reads as outstanding rather than quietly counting as done.

     And source_module/source_record_id let a session created from somewhere
     else in the system — equipment training, a corrective action — point back
     at what caused it, so one training file per person can gather all of them
     without losing where each came from.
     ======================================================================= */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(training_events)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['delivery_mode', "delivery_mode TEXT NOT NULL DEFAULT 'internal'"],
      ['trainer_type', "trainer_type TEXT NOT NULL DEFAULT 'internal_staff'"],
      ['external_trainer_name', 'external_trainer_name TEXT'],
      ['external_trainer_organisation', 'external_trainer_organisation TEXT'],
      ['external_trainer_qualifications', 'external_trainer_qualifications TEXT'],
      // Who PROVIDED the training, which is not always who taught it: a course
      // run by a national programme and taught by a contracted tutor.
      ['provider', 'provider TEXT'],
      ['category', 'category TEXT'],
      ['training_format', 'training_format TEXT'],
      ['objectives', 'objectives TEXT'],
      ['duration_hours', 'duration_hours REAL'],
      ['end_date', 'end_date TEXT'],
      // What the session was about, where it is a thing the system already
      // holds. A briefing on a new SOP and training on an analyser are the two
      // cases that matter, and both were previously unrecordable.
      ['equipment_id', 'equipment_id INTEGER REFERENCES equipment_items(id)'],
      ['document_id', 'document_id INTEGER REFERENCES documents(id)'],
      // Did it work?
      ['effectiveness_method', "effectiveness_method TEXT NOT NULL DEFAULT 'not_required'"],
      ['effectiveness_due_date', 'effectiveness_due_date TEXT'],
      ['effectiveness_outcome', "effectiveness_outcome TEXT NOT NULL DEFAULT 'pending'"],
      ['effectiveness_notes', 'effectiveness_notes TEXT'],
      ['effectiveness_reviewed_by_staff_id', 'effectiveness_reviewed_by_staff_id INTEGER REFERENCES staff(id)'],
      ['effectiveness_reviewed_at', 'effectiveness_reviewed_at TEXT'],
      // Where this record was made, when it was not made here.
      ['source_module', 'source_module TEXT'],
      ['source_record_type', 'source_record_type TEXT'],
      ['source_record_id', 'source_record_id INTEGER'],

      /* ----------------------------------------------------------------------
         The lifecycle a real training session actually has
         ----------------------------------------------------------------------
         Scheduled in advance, or written down after the fact. The register knew
         neither, so a session planned for next month and a briefing given last
         Tuesday were stored identically and the screen had to guess from the
         date which one it was looking at. They are different pieces of work:
         the first owes notices to the people expected at it, the second owes
         nothing to anybody because it is already over.
         ------------------------------------------------------------------- */
      ['training_mode', "training_mode TEXT NOT NULL DEFAULT 'scheduled'"],

      /* Training that comes round again.
         Safety, the quality manual, the annual refresher: a laboratory's real
         training programme is mostly recurring, and every occurrence had to be
         created by somebody remembering to. The frequency is held on the
         session, the next one is raised when this one closes, and each
         occurrence points back at the first so the series can be read as a
         series — which is also what makes a recurring session's effectiveness
         review periodic rather than a single event. */
      ['frequency', "frequency TEXT NOT NULL DEFAULT 'none'"],
      ['frequency_interval_days', 'frequency_interval_days INTEGER'],
      ['series_parent_id', 'series_parent_id INTEGER REFERENCES training_events(id)'],
      ['series_index', 'series_index INTEGER'],
      ['series_ends_on', 'series_ends_on TEXT'],

      /* Put off, and called off. Two different things, and neither is a
         deletion: the register has to be able to say a session was planned and
         did not happen, and everybody who was told about it has to be told
         again. The date it was moved FROM is kept, because "postponed twice"
         is a fact a manager wants and a fresh date erases. */
      ['postponed_from_date', 'postponed_from_date TEXT'],
      ['postponement_reason', 'postponement_reason TEXT'],
      ['postponed_at', 'postponed_at TEXT'],
      ['cancellation_reason', 'cancellation_reason TEXT'],
      ['cancelled_at', 'cancelled_at TEXT'],
      ['cancelled_by_staff_id', 'cancelled_by_staff_id INTEGER REFERENCES staff(id)'],

      /* When the session actually ran, as opposed to when it was meant to.
         A session scheduled for 09:00 that began at 10:20 because the engineer
         was late is a session that began at 10:20, and the hours attributed to
         the people in the room follow the real clock. */
      ['opened_at', 'opened_at TEXT'],
      ['held_at', 'held_at TEXT'],

      /* Closure is what turns a session into evidence.
         Until it is closed the documentation is outstanding; from the moment it
         is, the session is on every attendee's file and nobody edits it in
         passing. Who closed it and when are the record of that decision. */
      ['closed_at', 'closed_at TEXT'],
      ['closed_by_staff_id', 'closed_by_staff_id INTEGER REFERENCES staff(id)'],
      ['closure_summary', 'closure_summary TEXT'],
      ['closure_signature_id', 'closure_signature_id INTEGER REFERENCES e_signatures(id)'],

      /* The reviewer's signature under the effectiveness finding. A review that
         carries a typed name and nothing else is the first thing an assessor
         challenges, so the finding and the signature are stored together. */
      ['review_signature_id', 'review_signature_id INTEGER REFERENCES e_signatures(id)'],

      /* When the people expected at it were told, and told again. Kept so a
         reminder is sent once rather than every time a timer fires, and so the
         register can show that notice was actually given. */
      ['notified_at', 'notified_at TEXT'],
      ['reminder_sent_at', 'reminder_sent_at TEXT'],
      ['closure_notified_at', 'closure_notified_at TEXT'],

      /* Training raised for one person because a session did not work for them.
         Somebody found unsatisfactory does not need the whole session repeated
         for everybody; they need it again on their own, and the system owes
         them that session rather than a note asking somebody to remember. */
      ['remedial_for_event_id', 'remedial_for_event_id INTEGER REFERENCES training_events(id)'],
      ['remedial_for_staff_id', 'remedial_for_staff_id INTEGER REFERENCES staff(id)'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE training_events ADD COLUMN ${ddl}`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_events_date ON training_events(training_date)');
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_events_source ON training_events(source_module, source_record_type, source_record_id)');
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_events_status ON training_events(status, training_date)');
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_events_series ON training_events(series_parent_id)');

    // A session the old register recorded as 'completed' had been held and its
    // paperwork was, as far as anybody could tell, done — there was no later
    // state to move it to. Calling those closed is what the laboratory already
    // believed about them, and leaving them at 'completed' would present years
    // of finished records as documentation outstanding on the day of upgrade.
    // The closure carries no signature and no closer, which is honest: nobody
    // signed them, because there was nothing to sign them with.
    database.exec(`UPDATE training_events SET status = 'closed',
        closed_at = COALESCE(closed_at, updated_at, created_at)
      WHERE status IN ('completed', 'held') AND closed_at IS NULL`);
    // Anything already in the past that was never closed was plainly not
    // scheduled by this system — it was somebody writing down what happened.
    database.exec(`UPDATE training_events SET training_mode = 'retrospective'
      WHERE training_mode = 'scheduled' AND status = 'closed'`);

    // An event created before delivery_mode existed was, by construction, one
    // the laboratory ran with one of its own staff teaching — that was the
    // only kind the form could produce. Saying so explicitly is more honest
    // than leaving the column at a default nobody chose.
    database.exec("UPDATE training_events SET delivery_mode = 'internal' WHERE delivery_mode IS NULL OR delivery_mode = ''");
    database.exec("UPDATE training_events SET trainer_type = 'internal_staff' WHERE trainer_type IS NULL OR trainer_type = ''");
  }

  /* --------------------------------------------------------------------------
     Attendance: present is not the same as trained.

     The register recorded that somebody was in the room. What the laboratory
     is asked for is what they came away with — so the outcome, the hours that
     count towards their file, and the certificate they were given all live on
     the attendance row, where they belong to the person rather than the event.
     ----------------------------------------------------------------------- */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(training_attendance)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['outcome', "outcome TEXT NOT NULL DEFAULT 'not_assessed'"],
      ['hours', 'hours REAL'],
      ['pre_test_score', 'pre_test_score REAL'],
      ['post_test_score', 'post_test_score REAL'],
      ['certificate_file_id', 'certificate_file_id INTEGER REFERENCES files(id)'],
      // The assessment that later proved this training worked, for the person
      // it worked for. Effectiveness is judged per person, not per session.
      ['competency_assessment_id', 'competency_assessment_id INTEGER REFERENCES competency_assessments(id)'],
      ['effectiveness_outcome', "effectiveness_outcome TEXT NOT NULL DEFAULT 'pending'"],
      ['effectiveness_notes', 'effectiveness_notes TEXT'],
      ['updated_at', 'updated_at TEXT'],

      /* ----------------------------------------------------------------------
         The attendance sheet, behaving like every other signing sheet here
         ----------------------------------------------------------------------
         Every sheet in this system that records who did something carries a
         name, the designation they held, a signature and a date. The training
         register carried a status word, so the one document an assessor always
         asks for was the one it could not produce.

         The designation is SNAPSHOT at the moment of signing rather than joined
         from the staff record. A sheet signed three years ago by somebody who
         was then a Medical Laboratory Technician must still say that after
         their promotion; reading it live would silently rewrite the history of
         who was qualified to do what, which is the opposite of what the sheet
         is for.

         Being marked present and signing are two different acts by two
         different people — a senior role or the facilitator marks, the person
         themselves signs — so both are kept, with who did the marking.
         ------------------------------------------------------------------- */
      ['designation', 'designation TEXT'],
      ['signature_file_id', 'signature_file_id INTEGER REFERENCES files(id)'],
      ['signature_id', 'signature_id INTEGER REFERENCES e_signatures(id)'],
      ['marked_by_staff_id', 'marked_by_staff_id INTEGER REFERENCES staff(id)'],
      ['marked_at', 'marked_at TEXT'],
      // The clock against the person, not the session: somebody who had to
      // leave after an hour has an hour on their file.
      ['time_in', 'time_in TEXT'],
      ['time_out', 'time_out TEXT'],
      // The individual session raised for somebody this one did not work for.
      ['remedial_event_id', 'remedial_event_id INTEGER REFERENCES training_events(id)'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE training_attendance ADD COLUMN ${ddl}`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_attendance_staff ON training_attendance(staff_id)');
    database.exec('CREATE INDEX IF NOT EXISTS idx_training_attendance_event ON training_attendance(training_event_id)');

    // Rows written before the sheet had a designation column were signed by
    // somebody whose grade at the time nobody recorded. Their grade TODAY is
    // the only thing available and is better than a blank line on a printed
    // sheet, so it is filled in once, for existing rows only, and never again.
    database.exec(`UPDATE training_attendance SET designation = (
        SELECT COALESCE(s.designation, s.job_title) FROM staff s WHERE s.id = training_attendance.staff_id)
      WHERE designation IS NULL AND signed_at IS NOT NULL`);
  }

  /* --------------------------------------------------------------------------
     Equipment training, by the person who actually gave it.

     Training on an analyser is very often given by somebody who does not work
     here — the installing engineer, the application specialist — and the
     equipment form had the same staff-only dropdown. It now takes either, and
     carries the id of the training event it raises in the personnel register,
     so the same session appears on the person's file without being entered
     twice or drifting apart from the equipment record.
     ----------------------------------------------------------------------- */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(equipment_competencies)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['delivery_mode', "delivery_mode TEXT NOT NULL DEFAULT 'internal'"],
      ['trainer_type', "trainer_type TEXT NOT NULL DEFAULT 'internal_staff'"],
      ['external_trainer_name', 'external_trainer_name TEXT'],
      ['external_trainer_organisation', 'external_trainer_organisation TEXT'],
      ['external_trainer_qualifications', 'external_trainer_qualifications TEXT'],
      ['provider', 'provider TEXT'],
      ['training_hours', 'training_hours REAL'],
      ['training_event_id', 'training_event_id INTEGER REFERENCES training_events(id)'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE equipment_competencies ADD COLUMN ${ddl}`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_equipment_competencies_staff ON equipment_competencies(staff_id)');
  }

  /* --------------------------------------------------------------------------
     Declared CPD, with the trainer named.

     Somebody who went on a course knows who taught it and who ran it. The
     portal had nowhere to say so, which meant the one training record with a
     real external trainer behind it was also the one that could not name them.
     ----------------------------------------------------------------------- */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(staff_cpd_records)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['delivery_mode', "delivery_mode TEXT NOT NULL DEFAULT 'external'"],
      ['trainer_name', 'trainer_name TEXT'],
      ['category', 'category TEXT'],
      ['certificate_reference', 'certificate_reference TEXT'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE staff_cpd_records ADD COLUMN ${ddl}`);
  }

  /* --------------------------------------------------------------------------
     Risk management — the staged lifecycle.

     The register used to be a flat list scored on an arbitrary 1-125 scale
     that agreed with nothing else in the system. It now runs the same way the
     nonconformity register does: a risk is identified, analysed on the 5x5
     matrix, treated, re-scored, accepted, then reviewed on a cycle set by its
     band. These columns carry that lifecycle, and the old likelihood/severity
     values are carried onto the 5x5 score so nothing already logged is lost.
     ----------------------------------------------------------------------- */
  {
    const cols = new Set((database.prepare('PRAGMA table_info(risks)').all() as Array<{ name: string }>).map(c => c.name));
    const add: Array<[string, string]> = [
      ['workflow_stage', "workflow_stage TEXT NOT NULL DEFAULT 'analysis'"],
      ['risk_category', 'risk_category TEXT'],
      ['risk_source', 'risk_source TEXT'],
      ['process_affected', 'process_affected TEXT'],
      ['identified_by_staff_id', 'identified_by_staff_id INTEGER REFERENCES staff(id)'],
      ['identified_date', 'identified_date TEXT'],
      ['affects_patient_safety', 'affects_patient_safety INTEGER NOT NULL DEFAULT 0'],
      ['analysis_notes', 'analysis_notes TEXT'],
      ['analysed_by_staff_id', 'analysed_by_staff_id INTEGER REFERENCES staff(id)'],
      ['analysed_at', 'analysed_at TEXT'],
      ['evaluation_decision', 'evaluation_decision TEXT'],
      ['treatment_option', 'treatment_option TEXT'],
      ['treatment_owner_staff_id', 'treatment_owner_staff_id INTEGER REFERENCES staff(id)'],
      ['treatment_due_date', 'treatment_due_date TEXT'],
      ['treatment_completed_at', 'treatment_completed_at TEXT'],
      ['treatment_notes', 'treatment_notes TEXT'],
      ['residual_assessed_at', 'residual_assessed_at TEXT'],
      ['residual_assessed_by_staff_id', 'residual_assessed_by_staff_id INTEGER REFERENCES staff(id)'],
      ['acceptance_decision', 'acceptance_decision TEXT'],
      ['acceptance_justification', 'acceptance_justification TEXT'],
      ['accepted_by_staff_id', 'accepted_by_staff_id INTEGER REFERENCES staff(id)'],
      ['accepted_at', 'accepted_at TEXT'],
      ['last_review_date', 'last_review_date TEXT'],
      ['closure_notes', 'closure_notes TEXT'],
      ['closed_by_staff_id', 'closed_by_staff_id INTEGER REFERENCES staff(id)'],
      ['closed_at', 'closed_at TEXT'],
      // "Other" is a real answer everywhere it is offered — an external
      // assessor who found the risk, a category the list does not carry — and
      // an answer of "other" that cannot say what it was is not a record.
      ['risk_category_other', 'risk_category_other TEXT'],
      ['risk_source_other', 'risk_source_other TEXT'],
      ['identified_by_other', 'identified_by_other TEXT'],
    ];
    for (const [col, ddl] of add) if (!cols.has(col)) database.exec(`ALTER TABLE risks ADD COLUMN ${ddl}`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_risks_stage ON risks(workflow_stage, status)');
    database.exec('CREATE INDEX IF NOT EXISTS idx_risks_review ON risks(review_due_date)');

    database.exec(`CREATE TABLE IF NOT EXISTS risk_controls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      risk_id INTEGER NOT NULL REFERENCES risks(id) ON DELETE CASCADE,
      control_description TEXT NOT NULL,
      control_type TEXT,
      responsible_staff_id INTEGER REFERENCES staff(id),
      target_date TEXT,
      status TEXT NOT NULL DEFAULT 'planned',
      completed_date TEXT,
      verification_notes TEXT,
      action_id INTEGER REFERENCES actions(id),
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    database.exec('CREATE INDEX IF NOT EXISTS idx_risk_controls_risk ON risk_controls(risk_id)');

    const reviewCols = new Set((database.prepare('PRAGMA table_info(risk_reviews)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [col, ddl] of [['outcome', 'outcome TEXT'], ['residual_score', 'residual_score INTEGER'], ['residual_level', 'residual_level TEXT']] as Array<[string, string]>) {
      if (!reviewCols.has(col)) database.exec(`ALTER TABLE risk_reviews ADD COLUMN ${ddl}`);
    }

    // Carry legacy records onto the 5x5 scale once. Likelihood and severity
    // were already captured 1-5; only the score and band were on the old
    // scale, so they are simply recomputed.
    const converted = database.prepare("SELECT value FROM settings WHERE key = 'risk.scaleConverted'").get() as { value?: string } | undefined;
    if (converted?.value !== '1') {
      const rows = database.prepare('SELECT id, likelihood, severity, risk_level, review_due_date, status, created_at FROM risks').all() as Array<any>;
      const band = (sc: number) => sc <= 4 ? 'low' : sc <= 9 ? 'moderate' : sc <= 16 ? 'high' : 'very_high';
      const upd = database.prepare('UPDATE risks SET risk_score = ?, risk_level = ?, identified_date = COALESCE(identified_date, ?), workflow_stage = ? WHERE id = ?');
      const tx = database.transaction(() => {
        for (const r of rows) {
          const l = Math.min(5, Math.max(1, Number(r.likelihood) || 1));
          const s = Math.min(5, Math.max(1, Number(r.severity) || 1));
          const score = l * s;
          // A risk that was already closed stays closed; the rest re-enter the
          // lifecycle at analysis, where their new score is confirmed.
          upd.run(score, band(score), String(r.created_at || '').slice(0, 10) || null, r.status === 'closed' ? 'closed' : 'analysis', r.id);
        }
      });
      tx();
      database.prepare("INSERT INTO settings (key, value) VALUES ('risk.scaleConverted', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    }
  }

  // ======================================================================
  // The central Communication Service
  // ----------------------------------------------------------------------
  // Every message, memo, notice, alert and system notification SECH_LIMS
  // sends or receives is a row in `communications`, grouped into a thread and
  // addressed through `communication_recipients`. Nothing in the system is
  // meant to send a communication any other way: a module that raises a memo
  // calls the service (server/services/communicationService.ts) and gets a
  // numbered record back, so the register in Information Management is the
  // whole truth about what the laboratory has said and been told.
  //
  // Four tables carry the evidence, and they answer different questions:
  //   recipients  — who it was addressed to, and what each of them did with it
  //   dispatches  — which channels it actually travelled by, and how
  //   events      — the chronological trail, including exports and shares
  //   attachments — what travelled with it
  //
  // `dispatches.delivery_confirmed` is nullable on purpose. SECH_LIMS speaks
  // only its own in-app channel; a memo carried out as a PDF over WhatsApp is
  // recorded as PREPARED, with the member of staff who did it named, and no
  // delivery or read confirmation is invented for it.
  database.exec(`
CREATE TABLE IF NOT EXISTS communication_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_number TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  communication_type TEXT NOT NULL DEFAULT 'direct_message',
  -- Where the conversation came from, when a module started it.
  source_module TEXT,
  source_record_type TEXT,
  source_record_id TEXT,
  confidentiality TEXT NOT NULL DEFAULT 'internal',
  status TEXT NOT NULL DEFAULT 'open',          -- open | closed | archived
  started_by_user_id INTEGER REFERENCES users(id),
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  last_message_preview TEXT,
  last_sender_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_comm_threads_recent ON communication_threads(last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_comm_threads_source ON communication_threads(source_module, source_record_type, source_record_id);

CREATE TABLE IF NOT EXISTS communications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_number TEXT NOT NULL UNIQUE,
  thread_id INTEGER NOT NULL REFERENCES communication_threads(id) ON DELETE CASCADE,
  -- The message this one answers. A thread is flat for reading; the parent is
  -- kept so a forwarded or quoted reply can still name what it replied to.
  parent_communication_id INTEGER REFERENCES communications(id),
  communication_type TEXT NOT NULL DEFAULT 'direct_message',
  direction TEXT NOT NULL DEFAULT 'internal',   -- outbound | inbound | internal
  channel TEXT NOT NULL DEFAULT 'in_app',
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  body_format TEXT NOT NULL DEFAULT 'text',     -- text | html
  priority TEXT NOT NULL DEFAULT 'normal',
  confidentiality TEXT NOT NULL DEFAULT 'internal',
  status TEXT NOT NULL DEFAULT 'draft',
  -- Who sent it. A SECH_LIMS user for anything raised inside the system; the
  -- external fields carry the sender of an inbound message from outside.
  sender_user_id INTEGER REFERENCES users(id),
  sender_staff_id INTEGER REFERENCES staff(id),
  sender_external_name TEXT,
  sender_external_address TEXT,
  -- The formal memo block, printed verbatim on the memo sheet.
  memo_to_text TEXT,
  memo_from_text TEXT,
  memo_date TEXT,
  memo_reference TEXT,
  signatory_staff_id INTEGER REFERENCES staff(id),
  signatory_name TEXT,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  approved_by_user_id INTEGER REFERENCES users(id),
  approved_at TEXT,
  approval_notes TEXT,
  requires_acknowledgement INTEGER NOT NULL DEFAULT 0,
  acknowledgement_due TEXT,
  -- The record this communication is about, so an alert about a document or a
  -- critical value can be opened from the log.
  source_module TEXT,
  source_record_type TEXT,
  source_record_id TEXT,
  sent_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_communications_thread ON communications(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_communications_status ON communications(status, communication_type);
CREATE INDEX IF NOT EXISTS idx_communications_sender ON communications(sender_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_communications_source ON communications(source_module, source_record_type, source_record_id);
CREATE INDEX IF NOT EXISTS idx_communications_sent ON communications(sent_at DESC);

CREATE TABLE IF NOT EXISTS communication_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_id INTEGER NOT NULL REFERENCES communications(id) ON DELETE CASCADE,
  -- How the sender named this recipient, kept alongside the person it resolved
  -- to. "All laboratory staff" has to still read as "all laboratory staff" in
  -- the log a year later, even once the membership has changed.
  audience_kind TEXT NOT NULL,
  audience_ref TEXT,
  audience_label TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  staff_id INTEGER REFERENCES staff(id),
  stakeholder_id INTEGER REFERENCES customer_stakeholders(id),
  external_address TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  delivered_at TEXT,
  read_at TEXT,
  replied_at TEXT,
  acknowledged_at TEXT,
  dismissed_at TEXT,
  -- The inbox alert raised for this person, so the two stay in step.
  notification_id INTEGER REFERENCES notifications(id),
  failure_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comm_recipients_comm ON communication_recipients(communication_id);
CREATE INDEX IF NOT EXISTS idx_comm_recipients_user ON communication_recipients(user_id, delivery_status);
CREATE INDEX IF NOT EXISTS idx_comm_recipients_staff ON communication_recipients(staff_id);

CREATE TABLE IF NOT EXISTS communication_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_id INTEGER NOT NULL REFERENCES communications(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id),
  caption TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comm_attachments_comm ON communication_attachments(communication_id);

CREATE TABLE IF NOT EXISTS communication_dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_id INTEGER NOT NULL REFERENCES communications(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  dispatch_method TEXT NOT NULL DEFAULT 'system',  -- system | prepared | manual
  share_format TEXT,                               -- pdf | docx | jpg | text | html
  recipient_label TEXT,
  external_reference TEXT,
  -- NULL means "no claim". Only a channel SECH_LIMS delivers itself may set it.
  delivery_confirmed INTEGER,
  file_id INTEGER REFERENCES files(id),
  dispatched_by_user_id INTEGER REFERENCES users(id),
  dispatched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notes TEXT,
  -- A restricted or confidential communication leaving SECH_LIMS must say who
  -- authorised it and why; the service refuses the share without this.
  sensitive_release_confirmed INTEGER NOT NULL DEFAULT 0,
  sensitive_release_justification TEXT
);
CREATE INDEX IF NOT EXISTS idx_comm_dispatches_comm ON communication_dispatches(communication_id);
CREATE INDEX IF NOT EXISTS idx_comm_dispatches_channel ON communication_dispatches(channel, dispatched_at DESC);

CREATE TABLE IF NOT EXISTS communication_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  communication_id INTEGER NOT NULL REFERENCES communications(id) ON DELETE CASCADE,
  recipient_id INTEGER REFERENCES communication_recipients(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_note TEXT,
  actor_user_id INTEGER REFERENCES users(id),
  actor_staff_id INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_comm_events_comm ON communication_events(communication_id, id);

-- A saved audience: "Hospital management", "Referral laboratories", "Night
-- shift". Either a fixed list of staff, a rule resolved against the
-- organisation every time it is used, or a list of external addresses.
CREATE TABLE IF NOT EXISTS communication_audiences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  audience_code TEXT NOT NULL UNIQUE,
  audience_name TEXT NOT NULL,
  description TEXT,
  source TEXT NOT NULL DEFAULT 'staff_list',   -- staff_list | organisation_rule | external_list
  rule_json TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS communication_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_code TEXT NOT NULL UNIQUE,
  template_name TEXT NOT NULL,
  communication_type TEXT NOT NULL DEFAULT 'memo',
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  default_audience_kind TEXT,
  default_audience_ref TEXT,
  default_channel TEXT NOT NULL DEFAULT 'in_app',
  requires_approval INTEGER NOT NULL DEFAULT 0,
  requires_acknowledgement INTEGER NOT NULL DEFAULT 0,
  confidentiality TEXT NOT NULL DEFAULT 'internal',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
`);

  // The audiences and templates a laboratory can use on day one. Seeded once
  // and by code, so a laboratory that renames, retargets or deactivates one
  // keeps its decision across upgrades.
  seedCommunicationDefaults(database);


  /* ==========================================================================
     Analyser transmission and middleware
     --------------------------------------------------------------------------
     The analyser bridge above receives from an analyser and records what it
     said. These tables are the second half of the journey: where a message
     goes, how it got there, and what the receiving system did with it.

     Everything here is ADDITIVE. The existing Sysmex XN-550 to LHIMS path is
     recorded in `mw_baselines` as a read-only observation and declared
     protected, which is what the engine tests before it binds a port, dials an
     address, probes a host or activates a destination. Nothing in this section
     writes to `instrument_links` or `instrument_messages`; the source message
     stays exactly as the bridge recorded it and is referenced, never rewritten.
     ======================================================================= */
  database.exec(`
-- An information system this laboratory transmits to. One row per destination,
-- each with its OWN connection profile, mapping, acknowledgement policy and
-- delivery state, so one destination failing can never mark another's delivery
-- successful. LHIMS is one platform among several here and is deliberately not
-- a default.
CREATE TABLE IF NOT EXISTS mw_destinations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dest_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'lis',        -- sechlims | lhims | lis | his | other
  transport TEXT NOT NULL DEFAULT 'hl7_mllp',  -- internal | hl7_mllp | astm_tcp | http_lhims | http_json | file_export
  payload_format TEXT NOT NULL DEFAULT 'hl7v2',
  host TEXT,
  port INTEGER,
  base_url TEXT,
  use_tls INTEGER NOT NULL DEFAULT 0,
  username TEXT,
  -- Encrypted at rest with a key held in the data directory, never returned by
  -- any endpoint and never written to a log or a diagnostic report.
  secret_cipher TEXT,
  auth_scheme TEXT NOT NULL DEFAULT 'none',    -- none | basic | bearer | query
  export_dir TEXT,
  file_template TEXT,
  sending_facility TEXT,
  receiving_facility TEXT,
  receiving_application TEXT,
  ack_policy TEXT NOT NULL DEFAULT 'protocol_ack',
  ack_timeout_ms INTEGER NOT NULL DEFAULT 20000,
  retry_max INTEGER NOT NULL DEFAULT 6,
  retry_base_ms INTEGER NOT NULL DEFAULT 15000,
  retry_factor REAL NOT NULL DEFAULT 2,
  transform TEXT,                              -- JSON: unit conversion, code system, header overrides
  state TEXT NOT NULL DEFAULT 'configured',    -- discovered | configured | testing | awaiting_approval | active | degraded | disconnected | failed
  state_detail TEXT,
  -- A protected destination is one the engine must not touch: the live
  -- patient-results path. It is held here so it is VISIBLE, not so it can be
  -- driven.
  is_protected INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  auto_deliver INTEGER NOT NULL DEFAULT 1,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  activated_by INTEGER REFERENCES users(id),
  activated_at TEXT,
  last_test_at TEXT,
  last_test_outcome TEXT,
  last_delivery_at TEXT,
  last_error TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mw_destinations_state ON mw_destinations(is_active, state);

-- Which messages go to which destination. Rules are ordered, every matching
-- rule produces its own delivery, and a blank criterion matches everything so
-- a rule only ever narrows.
CREATE TABLE IF NOT EXISTS mw_routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  destination_id INTEGER NOT NULL REFERENCES mw_destinations(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 100,
  source_link_id INTEGER REFERENCES instrument_links(id) ON DELETE CASCADE,
  source_profile_key TEXT,
  message_kind TEXT NOT NULL DEFAULT 'patient',  -- any | patient | control | unknown
  test_codes TEXT,                               -- JSON array; empty is every test
  section_id INTEGER REFERENCES sections(id),
  facility TEXT,
  department TEXT,
  transform TEXT,
  -- A rule that stops the list, for a laboratory that wants one destination
  -- to take a class of message exclusively.
  stop_on_match INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mw_routes_active ON mw_routes(is_active, priority);

-- What one destination calls each test. Per destination, because two systems
-- that both receive a haemoglobin do not agree on what to call it, and a
-- result filed under the wrong code is worse than one not filed at all.
CREATE TABLE IF NOT EXISTS mw_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  destination_id INTEGER NOT NULL REFERENCES mw_destinations(id) ON DELETE CASCADE,
  source_code TEXT NOT NULL,
  target_code TEXT,
  target_name TEXT,
  target_unit TEXT,
  -- A linear conversion, for a destination that stores a different unit.
  factor REAL,
  offset_value REAL,
  decimals INTEGER,
  value_map TEXT,                 -- JSON: coded value -> coded value
  is_required INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(destination_id, source_code)
);

-- One ingested message, normalised. The SOURCE message is not copied here: it
-- stays in instrument_messages, and this row points at it, so the original is
-- preserved exactly as received however many times it is routed or replayed.
CREATE TABLE IF NOT EXISTS mw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_uid TEXT NOT NULL UNIQUE,
  link_id INTEGER REFERENCES instrument_links(id) ON DELETE SET NULL,
  instrument_message_id INTEGER REFERENCES instrument_messages(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  source TEXT NOT NULL DEFAULT 'bridge',   -- bridge | simulator | replay
  protocol TEXT,
  kind TEXT NOT NULL DEFAULT 'unknown',
  sample_id TEXT,
  lot_number TEXT,
  instrument_name TEXT,
  instrument_run_at TEXT,
  section_id INTEGER REFERENCES sections(id),
  facility TEXT,
  department TEXT,
  result_count INTEGER NOT NULL DEFAULT 0,
  normalised TEXT,                          -- JSON: the canonical form every transport builds from
  validation TEXT,                          -- JSON: findings, errors and warnings alike
  status TEXT NOT NULL DEFAULT 'ingested',  -- ingested | invalid | no_route | routed | partial | complete | failed
  routes_matched INTEGER NOT NULL DEFAULT 0,
  -- What makes this transmission itself, for duplicate detection on ingestion.
  dedupe_key TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_mw_messages_received ON mw_messages(received_at);
CREATE INDEX IF NOT EXISTS idx_mw_messages_status ON mw_messages(status, received_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mw_messages_dedupe ON mw_messages(link_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- One delivery of one message to one destination. The unit of reliability:
-- its own identifier, its own attempts, its own acknowledgement, its own
-- outcome. The idempotency key is unique per destination, so a retry or an
-- authorised replay is the same delivery attempted again and never a second
-- result at the far end.
CREATE TABLE IF NOT EXISTS mw_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_uid TEXT NOT NULL UNIQUE,
  message_id INTEGER NOT NULL REFERENCES mw_messages(id) ON DELETE CASCADE,
  destination_id INTEGER NOT NULL REFERENCES mw_destinations(id) ON DELETE CASCADE,
  route_id INTEGER REFERENCES mw_routes(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 6,
  next_attempt_at TEXT,
  last_attempt_at TEXT,
  delivered_at TEXT,
  payload_format TEXT,
  payload TEXT,
  payload_hash TEXT,
  ack_expected INTEGER NOT NULL DEFAULT 0,
  ack_code TEXT,
  ack_text TEXT,
  ack_at TEXT,
  results_sent INTEGER NOT NULL DEFAULT 0,
  results_unmapped TEXT,
  error TEXT,
  dead_letter_reason TEXT,
  replay_count INTEGER NOT NULL DEFAULT 0,
  replayed_by INTEGER REFERENCES users(id),
  replayed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(destination_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_mw_deliveries_due ON mw_deliveries(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_mw_deliveries_message ON mw_deliveries(message_id);
CREATE INDEX IF NOT EXISTS idx_mw_deliveries_dest ON mw_deliveries(destination_id, state);

-- Every stage of every transmission, in order. This is the traceability the
-- module is for: ingestion, parsing, validation, mapping, queuing, routing,
-- delivery, acknowledgement and final outcome, each with what was observed.
CREATE TABLE IF NOT EXISTS mw_trace (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  message_id INTEGER REFERENCES mw_messages(id) ON DELETE CASCADE,
  delivery_id INTEGER REFERENCES mw_deliveries(id) ON DELETE CASCADE,
  destination_id INTEGER REFERENCES mw_destinations(id) ON DELETE SET NULL,
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'ok',   -- ok | warn | error | info
  detail TEXT,
  duration_ms INTEGER,
  actor_user_id INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_mw_trace_message ON mw_trace(message_id, id);
CREATE INDEX IF NOT EXISTS idx_mw_trace_delivery ON mw_trace(delivery_id, id);

-- Every configuration change, with the row before and after it, so a change
-- can be read, explained and undone. Rollback writes a new version rather
-- than erasing one: the history of a clinical interface is a record.
CREATE TABLE IF NOT EXISTS mw_config_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,              -- destination | route | mapping
  entity_id INTEGER,
  entity_code TEXT,
  entity_name TEXT,
  action TEXT NOT NULL,             -- create | update | delete | activate | deactivate | rollback | approve
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  dennis_action_id INTEGER,
  rolled_back_from INTEGER REFERENCES mw_config_versions(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_mw_versions_entity ON mw_config_versions(scope, entity_id, id);

-- An authorised, scope-limited scan and what it found. Kept because the next
-- person setting an analyser up should not have to scan again, and because a
-- scan of the laboratory's network is a privileged operation with an actor.
CREATE TABLE IF NOT EXISTS mw_discovery_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_code TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL,
  ports TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  hosts_scanned INTEGER NOT NULL DEFAULT 0,
  endpoints_found INTEGER NOT NULL DEFAULT 0,
  protected_skipped INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  note TEXT,
  created_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS mw_discovery_endpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES mw_discovery_scans(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  latency_ms INTEGER,
  banner TEXT,
  protocol_guess TEXT,
  profile_guess TEXT,
  confidence TEXT,
  conflict TEXT NOT NULL DEFAULT 'none',   -- none | protected | in_use
  proposal TEXT,                            -- JSON: a connection profile to review
  state TEXT NOT NULL DEFAULT 'discovered',
  note TEXT,
  found_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(scan_id, host, port)
);

-- The existing transmission, written down without being touched.
--
-- A baseline is an OBSERVATION: the configuration and health of a working link
-- at a moment in time, with a checksum, so drift is detectable and so the
-- engine knows which endpoints it must refuse. Capturing one changes nothing
-- about the link it describes.
CREATE TABLE IF NOT EXISTS mw_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  link_id INTEGER REFERENCES instrument_links(id) ON DELETE SET NULL,
  host TEXT,
  port INTEGER,
  protocol TEXT,
  destination_summary TEXT,
  baseline_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  captured_by INTEGER REFERENCES users(id),
  last_verified_at TEXT,
  last_verdict TEXT,
  last_drift TEXT,
  is_protected INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  UNIQUE(label)
);

-- Dennis, on the record. Every recommendation, every proposal, who approved or
-- rejected it, and which configuration version carried it out. An assistant
-- that cannot be audited has no business near clinical traffic.
CREATE TABLE IF NOT EXISTS mw_dennis_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_id INTEGER REFERENCES users(id),
  tool TEXT NOT NULL,
  intent TEXT,
  subject_kind TEXT,
  subject_id INTEGER,
  request_json TEXT,                -- sanitised: what was handed to the assistant
  findings TEXT,                    -- JSON: deterministic evidence gathered first
  answer TEXT,
  evidence_grade TEXT,              -- verified | inferred | hypothesis
  confidence TEXT,
  proposal TEXT,                    -- JSON: the change proposed, if any
  validation TEXT,                  -- JSON: the deterministic validation of that proposal
  state TEXT NOT NULL DEFAULT 'advisory',
  blocked_reason TEXT,
  reviewed_by INTEGER REFERENCES users(id),
  reviewed_at TEXT,
  review_note TEXT,
  applied_version_id INTEGER REFERENCES mw_config_versions(id),
  online_used INTEGER NOT NULL DEFAULT 0,
  redaction_applied INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_mw_dennis_state ON mw_dennis_actions(state, id);
`);

  /* ==========================================================================
     THE RESULT FILLER, AND THE REPORT A TRANSMISSION PRINTS AS
     --------------------------------------------------------------------------
     Also additive, and read-only towards everything that already works. The
     browser extension does not receive from an analyser, does not forward
     anything and writes to none of the tables above: it reads what the bridge
     and the middleware recorded, and records what it filled into a form. The
     Sysmex XN-550 to LHIMS path is not touched by anything in this section.
     ======================================================================= */
  database.exec(`
-- A browser that has been enrolled to ask SECHLIMS for pending results.
--
-- Two credentials answer two different questions. This row answers "may this
-- browser ask at all", issued by an administrator and withdrawable on its own;
-- the person's ordinary session answers "who is filling this form". The token
-- is stored as a hash, so the register can prove which device asked without
-- holding anything that would let somebody impersonate it.
CREATE TABLE IF NOT EXISTS rf_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  location TEXT,
  section_id INTEGER REFERENCES sections(id),
  pairing_code TEXT,
  pairing_expires_at TEXT,
  token_hash TEXT,
  state TEXT NOT NULL DEFAULT 'pending',     -- pending | enrolled | revoked
  user_agent TEXT,
  browser TEXT,
  enrolled_at TEXT,
  last_seen_at TEXT,
  last_seen_ip TEXT,
  fills INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by INTEGER REFERENCES users(id),
  revoked_at TEXT,
  revoke_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_rf_devices_state ON rf_devices(state);

-- One result-entry form the extension knows how to read and fill.
--
-- This is the whole of the extension's knowledge of a form, held as
-- configuration so another analyser, another form or another browser-based LIS
-- is supported by adding a row rather than by shipping a new extension.
-- The formulae for parameters no analyser measures: eGFR, a urea/creatinine
-- ratio, an anion gap. The built-in catalogue is in code; this table holds
-- only what a laboratory changed, so an untouched installation has none.
CREATE TABLE IF NOT EXISTS rf_formulas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  formula_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  aliases TEXT,                                 -- JSON: other names a form uses
  unit TEXT,
  inputs TEXT,                                  -- JSON: [{name, analyte, unit}]
  needs TEXT,                                   -- JSON: ['age','sex','weight']
  expression TEXT NOT NULL,
  valid_when TEXT,                              -- a guard that must hold
  invalid_note TEXT,                            -- why it was not reported
  formula_group TEXT,                           -- one member active at a time
  is_active INTEGER NOT NULL DEFAULT 1,
  -- A built-in cannot be deleted outright: the catalogue would put it back on
  -- the next start. Marked removed instead, and restorable.
  is_deleted INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS rf_adapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'sechlims',   -- sechlims | lhims | lis | his | other
  description TEXT,
  url_pattern TEXT NOT NULL,
  url_match_mode TEXT NOT NULL DEFAULT 'glob', -- contains | glob | regex | exact
  -- A selector that must be present for this to be the form. Without it a page
  -- that merely has the right address would be treated as a result form.
  form_selector TEXT,
  identifiers TEXT,                            -- JSON: [{kind, selectorKind, selector, primary}]
  normaliser TEXT NOT NULL DEFAULT 'alnum',
  overwrite_policy TEXT NOT NULL DEFAULT 'confirm',
  lookback_hours INTEGER NOT NULL DEFAULT 72,
  message_kind TEXT NOT NULL DEFAULT 'patient', -- patient | control | any
  -- Fill every parameter the transmission carries by matching the row label,
  -- rather than only the parameters listed in rf_fields.
  match_by_label INTEGER NOT NULL DEFAULT 1,
  row_container TEXT,                           -- the grid the row strategy searches
  row_label_cell INTEGER NOT NULL DEFAULT 1,
  row_value_cell INTEGER NOT NULL DEFAULT 0,    -- 0 = the last cell in the row
  section_id INTEGER REFERENCES sections(id),
  is_builtin INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rf_adapters_active ON rf_adapters(is_active, platform);

-- What one form calls each analyser parameter, and where that parameter's box
-- is. Per adapter, because two forms that both take a haemoglobin do not name
-- the field the same way, and a result typed into the wrong box is worse than
-- one not typed at all.
CREATE TABLE IF NOT EXISTS rf_fields (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter_id INTEGER NOT NULL REFERENCES rf_adapters(id) ON DELETE CASCADE,
  source_code TEXT NOT NULL,                   -- what the analyser emits: WBC, 1, HGB…
  analyte TEXT,                                -- what this laboratory calls it
  selector_kind TEXT NOT NULL DEFAULT 'row',   -- css | name | id | label | row
  selector TEXT NOT NULL,
  unit TEXT,
  decimals INTEGER,
  factor REAL,
  offset_value REAL,
  value_map TEXT,                              -- JSON: coded value -> coded value
  is_required INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  UNIQUE(adapter_id, source_code)
);

-- ---------------------------------------------------------------------------
-- What the filler has learned about reading a form.
--
-- The patient's name, sex, age and date of birth are not labelled on a LHIMS
-- result page. They are found by shape: a heading that reads like a name, the
-- word Female, "22 Year(s)", a dd-mm-yyyy date under it. Searching the whole
-- page by shape works, and it works on every page, every time, from nothing.
--
-- This is where the answer is kept instead. The first time a field is found,
-- WHERE it was found is written down against the form; on every later visit
-- that place is tried first and the search is the fallback. A place that
-- keeps working gains confidence, one that stops working loses it, and one
-- that a person corrects is replaced by what they corrected it to.
--
-- No patient detail is stored. The locator is where to look and the shape is
-- what the value looked like: '22 Year(s)' is kept as 'NN Year(s)'. This
-- table exists to find a value next time, not to remember this one.
CREATE TABLE IF NOT EXISTS rf_page_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter_id INTEGER NOT NULL REFERENCES rf_adapters(id) ON DELETE CASCADE,
  -- patientName | firstName | lastName | sex | age | birthDate | patientId |
  -- sampleBarcode | collectionDate | collectionTime | sampleName
  field TEXT NOT NULL,
  -- How it was found: label | header | table | taught
  strategy TEXT NOT NULL,
  -- Where to look: a caption, a column heading, or a CSS path.
  locator TEXT NOT NULL,
  -- What the value looked like, digits and letters blanked. Never a value.
  shape TEXT,
  -- Times this place held the field, and times it did not.
  hits INTEGER NOT NULL DEFAULT 0,
  misses INTEGER NOT NULL DEFAULT 0,
  -- Set when a person corrected what was read. A taught place outranks every
  -- other and is never retired automatically.
  taught_by INTEGER REFERENCES users(id),
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(adapter_id, field, locator)
);
CREATE INDEX IF NOT EXISTS idx_rf_page_memory_form ON rf_page_memory(adapter_id, field);

-- Every fill, from the plan that was issued to what the form actually took.
--
-- This is what makes "was this result typed or filled, and from which
-- transmission" a question with an answer, and it is what detects a sample
-- being filled a second time.
CREATE TABLE IF NOT EXISTS rf_fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fill_uid TEXT NOT NULL UNIQUE,
  device_id INTEGER REFERENCES rf_devices(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id),
  adapter_id INTEGER REFERENCES rf_adapters(id) ON DELETE SET NULL,
  instrument_message_id INTEGER REFERENCES instrument_messages(id) ON DELETE SET NULL,
  mw_message_id INTEGER REFERENCES mw_messages(id) ON DELETE SET NULL,
  identifier TEXT,
  identifier_kind TEXT,
  identifier_agreement TEXT,                   -- exact | normalised | partial
  verify_status TEXT,
  page_url TEXT,
  page_title TEXT,
  state TEXT NOT NULL DEFAULT 'issued',        -- issued | applied | partial | failed | abandoned
  fields_offered INTEGER NOT NULL DEFAULT 0,
  fields_filled INTEGER NOT NULL DEFAULT 0,
  fields_skipped INTEGER NOT NULL DEFAULT 0,
  fields_overwritten INTEGER NOT NULL DEFAULT 0,
  unmatched TEXT,                              -- JSON: parameters with nowhere to go
  detail TEXT,
  issued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reported_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rf_fills_message ON rf_fills(instrument_message_id, id);
CREATE INDEX IF NOT EXISTS idx_rf_fills_at ON rf_fills(issued_at);

-- How a transmitted result is laid out when it is printed, exported or shown.
-- One row per template; one of them is the default the viewer opens with.
CREATE TABLE IF NOT EXISTS rf_report_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  organisation TEXT,
  facility TEXT,
  address_line TEXT,
  contact_line TEXT,
  report_title TEXT,
  footer_text TEXT,
  logo_data_uri TEXT,
  accent_colour TEXT NOT NULL DEFAULT '#1B3A6B',
  text_colour TEXT NOT NULL DEFAULT '#111827',
  header_style TEXT NOT NULL DEFAULT 'centred',
  font TEXT NOT NULL DEFAULT 'serif',
  paper TEXT NOT NULL DEFAULT 'A4',
  density TEXT NOT NULL DEFAULT 'comfortable',
  margin_mm INTEGER NOT NULL DEFAULT 13,
  columns TEXT,                                -- JSON array of column keys, in order
  show_logo INTEGER NOT NULL DEFAULT 1,
  show_flag_legend INTEGER NOT NULL DEFAULT 1,
  show_instrument_messages INTEGER NOT NULL DEFAULT 1,
  -- Print the analyser's scattergrams and histograms. Off by default: an
  -- analyser that is not configured to transmit pictures still names the
  -- channels, and a report that drew a frame per channel would print a row of
  -- empty boxes on every transmission.
  show_scattergrams INTEGER NOT NULL DEFAULT 0,
  show_signature INTEGER NOT NULL DEFAULT 1,
  signature_line TEXT,
  show_delivery_state INTEGER NOT NULL DEFAULT 0,
  show_range_population INTEGER NOT NULL DEFAULT 0,
  watermark TEXT,
  disclaimer TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);
`);

  // Reading a form rather than being told where its boxes are.
  //
  // The first version could only fill what an administrator had written a
  // selector for, and only inside a box somebody could type in. On a real LIS
  // page that is the wrong half of the page: the sample barcode is printed in a
  // table cell and the parameter a box belongs to is written beside it. An
  // adapter that detects rather than being configured needs no selector at all,
  // so this is the default for a new form and the existing ones keep their
  // mappings.
  {
    const cols = new Set((database.prepare("PRAGMA table_info(rf_adapters)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('auto_detect')) database.exec('ALTER TABLE rf_adapters ADD COLUMN auto_detect INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('service_title')) database.exec('ALTER TABLE rf_adapters ADD COLUMN service_title TEXT');
  }
  {
    const cols = new Set((database.prepare("PRAGMA table_info(rf_report_templates)").all() as Array<{ name: string }>).map(c => c.name));
    if (cols.size && !cols.has('show_range_population')) {
      database.exec('ALTER TABLE rf_report_templates ADD COLUMN show_range_population INTEGER NOT NULL DEFAULT 0');
    }
  }

  database.exec(`
-- What this laboratory calls a parameter, beyond what the dictionary knows.
--
-- The built-in names cover what the analysers here emit and what LHIMS labels
-- its fields, which is most of it. The rest is local: a form that says
-- "HB CONC", an analyser that sends "SGPT". One row teaches the filler, and it
-- is taught once rather than waiting for a new extension.
CREATE TABLE IF NOT EXISTS rf_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical TEXT NOT NULL,
  alias TEXT NOT NULL,
  -- Blank means everywhere. Set, it limits the alias to one form, for a site
  -- whose own vocabulary disagrees with everyone else's.
  adapter_id INTEGER REFERENCES rf_adapters(id) ON DELETE CASCADE,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(alias, adapter_id)
);
CREATE INDEX IF NOT EXISTS idx_rf_aliases_canonical ON rf_aliases(canonical);

-- What one scan of a page found, kept only for the fills that were issued from
-- it. This is what makes "why did it put that number in that box" answerable
-- months later: the labels the page showed, and the score each match was made
-- on.
CREATE TABLE IF NOT EXISTS rf_scan_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fill_id INTEGER REFERENCES rf_fills(id) ON DELETE CASCADE,
  identifiers TEXT,              -- JSON: what was detected, and how
  fields TEXT,                   -- JSON: the labels the page offered
  assignments TEXT,              -- JSON: reading -> field, with the score
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_rf_scan_fill ON rf_scan_records(fill_id);

-- What a result is read against when it is printed.
--
-- A reference range is the laboratory's own clinical decision, not something a
-- system may invent, so none is assumed: a parameter with no range on file
-- prints a dash rather than a number somebody might trust. These rows are what
-- the laboratory decides, and they are kept here rather than added to the
-- verification module's own register so that module keeps working exactly as it
-- did — the report reads both, and prefers what was set for it.
--
-- A range may be narrowed by sex and by age, because on a full blood count most
-- of them are: a newborn's haematocrit and a grown man's are different numbers
-- and printing one against the other is worse than printing neither.
CREATE TABLE IF NOT EXISTS rf_reference_ranges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  analyte TEXT NOT NULL,
  -- The comparable form of the name, so a range set for HGB is found for a
  -- result the analyser called Haemoglobin.
  analyte_key TEXT NOT NULL,
  sex TEXT NOT NULL DEFAULT 'any',        -- any | male | female
  age_min_days INTEGER,                   -- null is "from birth"
  age_max_days INTEGER,                   -- null is "no upper limit"
  age_label TEXT,                         -- what the laboratory calls that band
  low TEXT,
  high TEXT,
  -- For a parameter whose expected result is a word rather than a number.
  text_value TEXT,
  unit TEXT,
  source TEXT,
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rf_ranges_key ON rf_reference_ranges(analyte_key, is_active);

-- Which parameters' shipped intervals this register has been given, and from
-- which set, so an interval the laboratory removed is not put back.
CREATE TABLE IF NOT EXISTS rf_reference_range_sets (
  analyte_key TEXT PRIMARY KEY,
  set_no INTEGER NOT NULL
);
`);
  // The analyser a range was set for. Null applies to every analyser.
  // A shipped range a later set replaced is kept, dated, for the reports signed on it.
  {
    const cols = new Set((database.prepare('PRAGMA table_info(rf_reference_ranges)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('profile_key')) database.exec('ALTER TABLE rf_reference_ranges ADD COLUMN profile_key TEXT');
    if (!cols.has('superseded_at')) database.exec('ALTER TABLE rf_reference_ranges ADD COLUMN superseded_at TEXT');
  }


  /*
   * A name the laboratory has WITHDRAWN rather than added.
   *
   * The built-in list of what each parameter may be called is a good default,
   * not a fact: a laboratory that uses one of those names for something else
   * has to be able to say so. A withdrawn row carries the name and the
   * parameter it used to mean, and the matching reads it as "this is not a
   * parameter name here".
   */
  {
    const cols = new Set((database.prepare("PRAGMA table_info(rf_aliases)").all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('withdrawn')) database.exec('ALTER TABLE rf_aliases ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0');
  }

  database.exec(`
-- The examinations a printed report is laid out by: which parameters make up
-- each one, in print order, and which calculated parameters are reported with
-- it. Each examination prints on a page of its own. Shipped with starting
-- definitions the laboratory reviews; a shipped one can be changed or switched
-- off but not removed.
CREATE TABLE IF NOT EXISTS rf_report_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  specimen TEXT,
  method TEXT,
  members TEXT NOT NULL DEFAULT '[]',      -- JSON array of parameter names, in print order
  calculated TEXT NOT NULL DEFAULT '[]',   -- JSON array of calculated parameter names
  sort_order INTEGER NOT NULL DEFAULT 100,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);

-- Patient details a person entered by hand for one transmission, because the
-- patient register, the page and the analyser did not supply them, or supplied
-- them wrongly. Kept with the result, so every later print and fill uses them,
-- and each report marks them as entered by hand. Only what was typed is kept:
-- details read from elsewhere are never copied here.
CREATE TABLE IF NOT EXISTS rf_report_patients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_message_id INTEGER NOT NULL UNIQUE REFERENCES instrument_messages(id),
  patient_id TEXT,
  patient_name TEXT,
  sex TEXT,                               -- M | F
  birth_date TEXT,                        -- yyyy-mm-dd
  age TEXT,                               -- as stated: '45 years', '11 months'
  entered_by INTEGER REFERENCES users(id),
  entered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);
`);

  /* ==========================================================================
     The report, as issued
     --------------------------------------------------------------------------
     A result that did not pass through the patient register arrives knowing
     little about the patient, so the details a report carries beyond the four
     it is not printed without (ward, requesting clinician, time of collection)
     may be entered by hand, and every one of them may be left empty.

     A report is authorised by the person who prints it, where that person may
     authorise reports. The authorisation is a signature, kept with the result,
     and every reprint shows the signature that was applied. A change to what
     the report says after it was authorised withdraws the authorisation, so a
     signature never stands under words its signer did not see.
     ======================================================================= */
  {
    const columnsOf = (table: string) => new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));

    const patients = columnsOf('rf_report_patients');
    if (patients.size) {
      if (!patients.has('ward')) database.exec('ALTER TABLE rf_report_patients ADD COLUMN ward TEXT');
      if (!patients.has('doctor')) database.exec('ALTER TABLE rf_report_patients ADD COLUMN doctor TEXT');
      // yyyy-mm-dd hh:mm, as entered.
      if (!patients.has('collected_at')) database.exec('ALTER TABLE rf_report_patients ADD COLUMN collected_at TEXT');
    }

    const tests = columnsOf('rf_report_tests');
    if (tests.size) {
      if (!tests.has('graphs')) {
        database.exec('ALTER TABLE rf_report_tests ADD COLUMN graphs INTEGER NOT NULL DEFAULT 0');
        // The full blood count is the examination an analyser draws graphs for.
        database.exec("UPDATE rf_report_tests SET graphs = 1 WHERE test_code = 'FBC' AND is_builtin = 1");
      }
      // Printed beneath the results on every report of the examination.
      if (!tests.has('interpretation')) database.exec('ALTER TABLE rf_report_tests ADD COLUMN interpretation TEXT');
      // JSON: parameter name -> the method printed beneath it.
      if (!tests.has('member_methods')) database.exec('ALTER TABLE rf_report_tests ADD COLUMN member_methods TEXT');
    }

    const templates = columnsOf('rf_report_templates');
    if (templates.size) {
      const switches: Array<[string, number]> = [
        ['show_barcode', 1], ['show_qr', 1], ['show_crest_watermark', 1], ['show_methods', 1],
        ['show_interpretation', 1], ['show_comment', 1], ['show_end_of_report', 1], ['show_provenance', 1],
      ];
      const first = !templates.has('show_barcode');
      for (const [column, fallback] of switches) {
        if (!templates.has(column)) database.exec(`ALTER TABLE rf_report_templates ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${fallback}`);
      }
      // The letterhead became the standard heading with these switches. A
      // template still on the old standard moves with it, once; the centred
      // heading remains a choice under Design.
      if (first) database.exec("UPDATE rf_report_templates SET header_style = 'letterhead' WHERE header_style = 'centred'");

      // What a laboratory may leave off its report, each on as the report has
      // always printed it.
      const lines: string[] = [
        'show_graphs', 'show_report_title', 'show_birth_date', 'show_ward', 'show_requested_by', 'show_collected',
        'show_analysed', 'show_specimen', 'show_test_method', 'show_analyser_name',
      ];
      for (const column of lines) {
        if (!templates.has(column)) database.exec(`ALTER TABLE rf_report_templates ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 1`);
      }
      // JSON: the typeface, size, colour and emphasis of each part, and the
      // order, alignment and picture sizes of the page. Blank is the design's own.
      if (!templates.has('text_styles')) database.exec('ALTER TABLE rf_report_templates ADD COLUMN text_styles TEXT');
      if (!templates.has('layout')) database.exec('ALTER TABLE rf_report_templates ADD COLUMN layout TEXT');
    }
  }

  database.exec(`
-- The comment a person writes on one report, one per examination: what the
-- results mean for this patient. Printed under the heading Comment.
CREATE TABLE IF NOT EXISTS rf_report_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_message_id INTEGER NOT NULL REFERENCES instrument_messages(id),
  test_code TEXT NOT NULL,
  comment TEXT NOT NULL,
  written_by INTEGER REFERENCES users(id),
  written_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(instrument_message_id, test_code)
);

-- Each authorisation of a report: who signed, as what, and when. A withdrawn
-- authorisation is kept, with why it was withdrawn; only the latest one that
-- stands is printed.
CREATE TABLE IF NOT EXISTS rf_report_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_message_id INTEGER NOT NULL REFERENCES instrument_messages(id),
  signature_id INTEGER REFERENCES e_signatures(id),
  user_id INTEGER REFERENCES users(id),
  staff_id INTEGER REFERENCES staff(id),
  signer_name TEXT NOT NULL,
  -- As the signer held it at the moment of signing.
  designation TEXT,
  signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- What the result page said about the patient and the specimen when the
  -- report was signed (JSON), so every later print says what was signed.
  page_details TEXT,
  withdrawn_at TEXT,
  withdrawn_by INTEGER REFERENCES users(id),
  withdrawn_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_rf_report_releases_message ON rf_report_releases(instrument_message_id, withdrawn_at);

-- The designation and signature of an account with no staff record, which is
-- every TransLis account. SECHLIMS keeps both on the person's staff record, but
-- a staff record made for a TransLis account would be reclassified by the
-- primary-role migration, and its account moved onto a role TransLis does not
-- have.
CREATE TABLE IF NOT EXISTS rf_report_signers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  designation TEXT,
  signature_file_id INTEGER REFERENCES files(id),
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

  migratePrimaryRoles(database);
  migrateUnitMembership(database);

  // SQLite plans a query from the statistics it collected the last time it was
  // asked to. A database that has been running for months without ANALYZE
  // plans against the shape it had on the day it was created, which is how an
  // indexed column still ends up scanned. Refreshing it at startup is cheap
  // and keeps the plans honest as the laboratory's data grows.
  try { database.exec('ANALYZE'); } catch { /* statistics are an optimisation, not a requirement */ }
}

/**
 * Separate what a person IS from what they HOLD.
 *
 * Before this, "role" meant an access profile, a bench grade and an organogram
 * post all at once. A scientist could be a "MEDICAL LAB SCIENTIST" by
 * designation, a "Biomedical Scientist" by account role and an "INTERNAL
 * AUDITOR" by position, and no two screens agreed. Bench grades had even been
 * created as organogram positions so that people could be put somewhere, which
 * is why the Positions list carried "MLS" and "LAB TECHNICIAN" beside the
 * Quality Manager.
 *
 * Afterwards:
 *   · `roles.kind` says whether a row classifies a person ('primary') or backs
 *     an appointment ('position'). Only primary roles are offered as somebody's
 *     role; the rest are reached by mapping a position to them.
 *   · `staff.primary_role_id` is the one mandatory classification, and
 *     `staff.designation` is kept as its text so the register and every export
 *     read the same.
 *   · The bench grades that had become positions are converted to primary roles
 *     on the people holding them and the position rows are then deleted.
 *
 * Every step is idempotent and guarded, because this runs on every start.
 */
function migratePrimaryRoles(database: Database.Database) {
  const roleCols = new Set((database.prepare('PRAGMA table_info(roles)').all() as Array<{ name: string }>).map(c => c.name));
  if (roleCols.size === 0) return;                       // fresh database: seed builds it

  // ── 1. The classification column on `roles` ──────────────────────────────
  // Everything that exists when the column is added is a position profile
  // unless it is one of the fixed primary roles, because that is exactly what
  // the old list was: a mixture of grades and posts.
  if (!roleCols.has('kind')) {
    database.exec("ALTER TABLE roles ADD COLUMN kind TEXT NOT NULL DEFAULT 'position'");
  }

  // ── 2. Rename the grades to their formal designations ────────────────────
  // The row is renamed rather than relabelled, so the API, the audit trail and
  // the Excel exports all say the same thing. Every list in the seed that
  // matched on the old spelling keeps an alias for it (see roleNameAliases), so
  // nobody loses access to anything on the day they upgrade.
  const renames: Array<[string, string]> = [
    ['Biomedical Scientist', 'Medical Laboratory Scientist'],
    ['Technician', 'Medical Laboratory Technician'],
  ];
  for (const [from, to] of renames) {
    const old = database.prepare('SELECT id FROM roles WHERE name = ? COLLATE NOCASE').get(from) as { id: number } | undefined;
    if (!old) continue;
    const clash = database.prepare('SELECT id FROM roles WHERE name = ? COLLATE NOCASE').get(to) as { id: number } | undefined;
    if (clash && clash.id !== old.id) {
      // Both names exist (a part-finished upgrade, or a laboratory that added
      // the new name by hand). Move everything onto the new row and drop the
      // old one rather than leaving two rows meaning one grade.
      database.prepare('UPDATE users SET role_id = ? WHERE role_id = ?').run(clash.id, old.id);
      database.prepare('UPDATE positions SET access_profile_role_id = ? WHERE access_profile_role_id = ?').run(clash.id, old.id);
      database.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(old.id);
      database.prepare('DELETE FROM roles WHERE id = ?').run(old.id);
    } else {
      database.prepare('UPDATE roles SET name = ? WHERE id = ?').run(to, old.id);
    }
  }

  // ── 3. The fixed primary roles exist, and are marked as such ─────────────
  for (const role of PRIMARY_ROLES) {
    database.prepare('INSERT OR IGNORE INTO roles (name, description, is_system) VALUES (?, ?, 0)')
      .run(role.name, role.description);
    database.prepare("UPDATE roles SET kind = 'primary' WHERE name = ? COLLATE NOCASE").run(role.name);
  }
  // Whoever actually carries the administrator flag is a primary role too, even
  // if the laboratory has renamed the post or moved the flag elsewhere.
  database.prepare("UPDATE roles SET kind = 'primary' WHERE is_administrator = 1").run();

  // ── 4. `staff.primary_role_id`, and the designation that mirrors it ──────
  const staffCols = new Set((database.prepare('PRAGMA table_info(staff)').all() as Array<{ name: string }>).map(c => c.name));
  if (staffCols.size === 0) return;
  if (!staffCols.has('primary_role_id')) {
    database.exec('ALTER TABLE staff ADD COLUMN primary_role_id INTEGER REFERENCES roles(id)');
  }

  const roleIdByName = new Map<string, number>(
    (database.prepare('SELECT id, name FROM roles').all() as Array<{ id: number; name: string }>)
      .map(r => [r.name.toLowerCase(), r.id]),
  );
  const idOfPrimary = (name: string): number | null => roleIdByName.get(name.toLowerCase()) ?? null;

  // ── 5. Convert the bench grades that had become positions ────────────────
  // Done before the backfill, so somebody whose only clue is the post they were
  // put in is still classified correctly, and so the position rows can go.
  const benchPositions = (database.prepare('SELECT id, title FROM positions').all() as Array<{ id: number; title: string }>)
    .filter(p => isBenchGradeTitle(p.title));
  let convertedHolders = 0;
  const removedPositions: string[] = [];
  for (const position of benchPositions) {
    const grade = matchPrimaryRole(position.title);
    const gradeId = grade ? idOfPrimary(grade.name) : null;
    const holders = database.prepare(
      'SELECT DISTINCT staff_id AS staffId FROM staff_position_assignments WHERE position_id = ?',
    ).all(position.id) as Array<{ staffId: number }>;
    if (gradeId) {
      for (const holder of holders) {
        const current = database.prepare('SELECT primary_role_id AS id FROM staff WHERE id = ?').get(holder.staffId) as { id: number | null } | undefined;
        if (current && current.id == null) {
          database.prepare('UPDATE staff SET primary_role_id = ? WHERE id = ?').run(gradeId, holder.staffId);
          convertedHolders++;
        }
      }
    }
    // The post itself goes, along with the assignments that pointed at it and
    // any reporting line that hung off it. Nothing else references a position.
    database.prepare('DELETE FROM staff_position_assignments WHERE position_id = ?').run(position.id);
    database.prepare('UPDATE positions SET reports_to_position_id = NULL WHERE reports_to_position_id = ?').run(position.id);
    try {
      database.prepare('DELETE FROM positions WHERE id = ?').run(position.id);
      removedPositions.push(position.title);
    } catch {
      // Something unforeseen still points at it: retire it instead of failing
      // the start-up, and leave it out of the lists.
      database.prepare('UPDATE positions SET is_active = 0 WHERE id = ?').run(position.id);
    }
  }

  // ── 6. Backfill everybody's primary role ─────────────────────────────────
  // Most authoritative evidence first. A record that matches nothing is left
  // unset on purpose: guessing a grade is worse than showing the register an
  // honest "not set" for somebody to answer.
  const unclassified = database.prepare(`
    SELECT s.id, s.designation, s.job_title AS jobTitle, s.cadre, s.personnel_category AS category,
           r.name AS accountRole
    FROM staff s
    LEFT JOIN users u ON u.staff_id = s.id
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE s.primary_role_id IS NULL
  `).all() as Array<{ id: number; designation: string | null; jobTitle: string | null; cadre: string | null; category: string | null; accountRole: string | null }>;

  const cadreToRole: Record<string, string> = {
    scientist: 'Medical Laboratory Scientist',
    technician: 'Medical Laboratory Technician',
    assistant: 'Medical Laboratory Assistant',
  };
  let backfilled = 0;
  for (const person of unclassified) {
    // An account role only counts when it is itself a grade: somebody whose
    // account says "Quality Manager" has told us their post, not their grade.
    const fromAccount = primaryRoleByName(person.accountRole)?.name ?? null;
    const fromCadre = cadreToRole[String(person.cadre ?? '').toLowerCase()] ?? null;
    const fromCategory = /^(intern|nss|student)$/i.test(String(person.category ?? '')) ? 'Intern' : null;
    const resolved =
      matchPrimaryRole(person.designation, person.jobTitle)?.name
      ?? fromAccount ?? fromCadre ?? fromCategory;
    const roleId = resolved ? idOfPrimary(resolved) : null;
    if (!roleId) continue;
    database.prepare('UPDATE staff SET primary_role_id = ? WHERE id = ?').run(roleId, person.id);
    backfilled++;
  }

  // The designation is the primary role's text. Kept in step here rather than
  // left to the screen that happens to save next, so the register, the Excel
  // export and the organogram cannot drift apart again.
  database.exec(`
    UPDATE staff SET designation = (SELECT r.name FROM roles r WHERE r.id = staff.primary_role_id)
    WHERE primary_role_id IS NOT NULL
      AND IFNULL(designation, '') <> IFNULL((SELECT r.name FROM roles r WHERE r.id = staff.primary_role_id), '')
  `);
  // Cadre follows the grade, because the organogram orders a unit by it.
  for (const role of PRIMARY_ROLES) {
    const roleId = idOfPrimary(role.name);
    if (!roleId) continue;
    database.prepare('UPDATE staff SET cadre = ? WHERE primary_role_id = ? AND IFNULL(cadre, \'\') <> ?')
      .run(role.cadre, roleId, role.cadre);
  }

  /*
   * ── 7. A login account works under its holder's grade ────────────────────
   *
   * The account role and the grade are ONE value, so an account linked to a
   * classified staff member follows it. The test used to require the account
   * to already hold a primary role, which left exactly the broken case
   * broken: an account parked on a position profile by an older build was
   * never corrected, and the register and the login then disagreed for good
   * — which is what the laboratory reported. Every account but the
   * administrator's follows the register now.
   *
   * The administrator is never demoted by anything. That is how a laboratory
   * locks itself out of its own access control.
   */
  database.exec(`
    UPDATE users SET role_id = (SELECT s.primary_role_id FROM staff s WHERE s.id = users.staff_id)
    WHERE staff_id IS NOT NULL
      AND (SELECT s.primary_role_id FROM staff s WHERE s.id = users.staff_id) IS NOT NULL
      AND role_id NOT IN (SELECT id FROM roles WHERE is_administrator = 1)
      AND role_id <> (SELECT s.primary_role_id FROM staff s WHERE s.id = users.staff_id)
  `);

  /*
   * ── 8. One name, one lane ────────────────────────────────────────────────
   *
   * The roles list had grown three kinds of row that should not be in it:
   *
   *   · "<Post> (from position)" — profiles carried over when the old
   *     Position tab was folded into access control. They were a safety net
   *     for that upgrade and are only clutter now.
   *   · Grades that had also been created as position profiles, so
   *     "Biomedical Scientist" appeared beside "Medical Laboratory
   *     Scientist" and nobody could say which was which.
   *   · "Quality Team Member", which existed as BOTH a post and a profile.
   *
   * Each is removed, and anything pointing at it is moved first: an account
   * on one goes to its holder's grade, a post mapped to one is unmapped. A
   * row that something still depends on is left alone and reported rather
   * than deleted out from under a laboratory.
   */
  const retiredRoles: string[] = [];
  const retiredPosts: string[] = [];
  try {
    // 8a. "Quality Team Member" is no longer a post.
    for (const post of database.prepare("SELECT id, title FROM positions WHERE title = 'Quality Team Member' COLLATE NOCASE")
      .all() as Array<{ id: number; title: string }>) {
      database.prepare("UPDATE staff_position_assignments SET is_active = 0, ends_at = CURRENT_TIMESTAMP WHERE position_id = ? AND is_active = 1").run(post.id);
      database.prepare('UPDATE positions SET reports_to_position_id = NULL WHERE reports_to_position_id = ?').run(post.id);
      database.prepare('DELETE FROM staff_position_assignments WHERE position_id = ?').run(post.id);
      try { database.prepare('DELETE FROM positions WHERE id = ?').run(post.id); retiredPosts.push(post.title); }
      catch { database.prepare('UPDATE positions SET is_active = 0 WHERE id = ?').run(post.id); }
    }

    // 8b. An account on a position profile goes back to its holder's grade.
    database.exec(`
      UPDATE users SET role_id = (SELECT s.primary_role_id FROM staff s WHERE s.id = users.staff_id)
      WHERE staff_id IS NOT NULL
        AND (SELECT s.primary_role_id FROM staff s WHERE s.id = users.staff_id) IS NOT NULL
        AND role_id IN (SELECT id FROM roles WHERE IFNULL(kind, 'position') <> 'primary' AND is_administrator = 0)
    `);

    // 8c. The rows themselves, where nothing is left pointing at them.
    const doomed = (database.prepare(`SELECT id, name FROM roles
        WHERE is_administrator = 0 AND IFNULL(kind, 'position') <> 'primary'`)
      .all() as Array<{ id: number; name: string }>)
      .filter(r => /\(from position\)\s*$/i.test(r.name)
        || /^quality\s*team\s*member$/i.test(r.name.trim())
        || isBenchGradeTitle(r.name));
    for (const role of doomed) {
      const held = (database.prepare('SELECT COUNT(*) AS n FROM users WHERE role_id = ?').get(role.id) as { n: number }).n;
      const graded = (database.prepare('SELECT COUNT(*) AS n FROM staff WHERE primary_role_id = ?').get(role.id) as { n: number }).n;
      if (held > 0 || graded > 0) continue;        // somebody still depends on it; leave it and say nothing false
      database.prepare('UPDATE positions SET access_profile_role_id = NULL WHERE access_profile_role_id = ?').run(role.id);
      try { database.prepare('UPDATE approval_route_steps SET role_id = NULL WHERE role_id = ?').run(role.id); }
      catch { /* a build without approval routes has nothing to clear */ }
      database.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(role.id);
      try { database.prepare('DELETE FROM roles WHERE id = ?').run(role.id); retiredRoles.push(role.name); }
      catch { /* something unforeseen still points at it: leave it in place */ }
    }
  } catch { /* the lanes matter more than the tidying; never fail the start-up */ }

  if (convertedHolders || backfilled || removedPositions.length || retiredRoles.length || retiredPosts.length) {
    try {
      database.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, new_value) VALUES (NULL, ?, ?, ?)')
        .run('primary_roles_migrated', 'roles', JSON.stringify({
          convertedHolders, backfilled, removedPositions, retiredRoles, retiredPosts,
        }));
    } catch { /* the migration matters, the note about it does not */ }
    console.log(`[migrate] primary roles: ${backfilled} staff classified, ${convertedHolders} from a bench post, `
      + `${removedPositions.length + retiredPosts.length} position(s) removed, ${retiredRoles.length} duplicate profile(s) retired`);
  }
}

/**
 * One person, one clinical unit — and the administrative units they also sit in.
 *
 * THE FAILURE THIS EXISTS TO END. A member of staff was moved from Haematology
 * to Microbiology on the personnel register and was still, everywhere that
 * mattered, in Haematology: the work routed to them was Haematology's, their
 * personnel file printed "HAEMATOLOGY", and a supervisor appointed to run
 * Microbiology could not touch Microbiology's records. Three separate stores
 * of "which unit" disagreed, and each screen read whichever one it knew about:
 *
 *   `staff.section_id`        the register's link to the unit;
 *   `staff.unit`              a FREE TEXT column, written once at import and
 *                             never again, which the personnel file, the staff
 *                             file printout and the Excel export all printed in
 *                             PREFERENCE to the real unit;
 *   the monthly reassignment memo, which `dutyService.unitAssignments()` reads
 *                             FIRST — so until the memo was re-cut, the person
 *                             was still rostered, scheduled and held to account
 *                             in the unit they had left.
 *
 * Afterwards there is one answer and three honest views of it:
 *
 *   `staff.section_id` is the ONE CLINICAL UNIT a person belongs to. It is
 *   mandatory for laboratory professionals and is what every existing query,
 *   roster and report already reads, so nothing had to be rewritten to trust it.
 *
 *   `staff_unit_memberships` holds the ADMINISTRATIVE units they also sit in —
 *   the Quality Office, the Stores — which is an addition to a clinical unit,
 *   never a replacement for one.
 *
 *   `staff.unit` is derived. It is overwritten from the real unit on every save
 *   and backfilled here, so a printout can no longer contradict the register.
 *
 *   The current month's memo and `section_id` are kept in step both ways by
 *   `unitMembership.ts`; past months stay as the historical record they are.
 *
 * `staff_unit_grants` is the deliberate exception: permission to work in a unit
 * somebody does NOT belong to, at a stated level, granted by an administrator
 * or the Laboratory Manager and visible in Access Control.
 */
const ADMIN_UNITS: Array<{ name: string; code: string; module: string; post: string; summary: string }> = [
  { name: 'Quality Office', code: 'QMS', module: 'documents', post: 'Quality Manager',
    summary: 'Document control, internal audit, nonconformities, CAPA and management review.' },
  { name: 'Stores', code: 'STR', module: 'supplier_inventory', post: 'Stores Officer',
    summary: 'Receiving, issuing, stock counts and the supplier register.' },
  { name: 'Customer Service', code: 'CSU', module: 'customer_focus', post: 'Customer Service Officer',
    summary: 'Sample reception, enquiries, feedback, complaints and the communication log.' },
  { name: 'Safety Office', code: 'SAF', module: 'facilities_safety', post: 'Safety Manager',
    summary: 'Safety incidents, risk assessments, waste and decontamination.' },
  { name: 'Point-of-Care Testing', code: 'POCT', module: 'poct', post: 'POCT Officer',
    summary: 'POCT sites, devices, operators, quality control and incidents.' },
];

/**
 * Tie each administrative unit to the post that heads it.
 *
 * Called from the migration AND from the seed, because on a brand-new
 * database the migration runs before any position exists — the seed creates
 * them — and on an existing one the seed's default positions are already
 * there. Idempotent either way, and it never overrides a unit a laboratory
 * has pointed at some other post.
 */
export function linkAdministrativeUnitHeads(database: Database.Database) {
  const tableExists = (name: string) =>
    (database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { n: number }).n > 0;
  if (!tableExists('positions') || !tableExists('sections')) return;
  const sectionCols = new Set((database.prepare('PRAGMA table_info(sections)').all() as Array<{ name: string }>).map(c => c.name));
  if (!sectionCols.has('head_position_id')) return;

  for (const unit of ADMIN_UNITS) {
    const section = database.prepare('SELECT id, head_position_id FROM sections WHERE name = ? COLLATE NOCASE').get(unit.name) as
      { id: number; head_position_id: number | null } | undefined;
    if (!section) continue;
    const post = database.prepare('SELECT id FROM positions WHERE title = ? COLLATE NOCASE').get(unit.post) as { id: number } | undefined;
    if (!post) continue;
    if (!section.head_position_id) {
      database.prepare('UPDATE sections SET head_position_id = ? WHERE id = ?').run(post.id, section.id);
    }
    /*
     * And the post supervises the unit.
     *
     * This is what makes the head follow the appointment without a second
     * mechanism: the appointment service already maintains a unit's head from
     * whoever holds the post that supervises it, so appointing a Quality
     * Manager makes them head of the Quality Office and standing them down
     * vacates it. For an ADMINISTRATIVE unit that adds a membership and
     * leaves their clinical unit alone — a Quality Manager does not stop
     * being a haematologist.
     */
    try {
      database.prepare('UPDATE positions SET supervises_section_id = ? WHERE id = ? AND supervises_section_id IS NULL')
        .run(section.id, post.id);
    } catch { /* another post already supervises it: the laboratory's choice stands */ }
  }

  // Whoever holds the post today is already running that office.
  try {
    database.exec(`
      UPDATE sections SET head_staff_id = (
        SELECT spa.staff_id FROM staff_position_assignments spa
        WHERE spa.position_id = sections.head_position_id AND spa.is_active = 1 AND spa.assignment_type = 'primary'
        ORDER BY spa.id LIMIT 1)
      WHERE unit_kind = 'administrative' AND head_position_id IS NOT NULL AND head_staff_id IS NULL
    `);
    database.exec(`
      INSERT OR IGNORE INTO staff_unit_memberships (staff_id, section_id, role, source)
      SELECT sec.head_staff_id, sec.id, 'head', 'position'
      FROM sections sec
      WHERE sec.unit_kind = 'administrative' AND sec.head_staff_id IS NOT NULL
    `);
  } catch { /* the tables arrive with the migration; nothing to join yet */ }
}

function migrateUnitMembership(database: Database.Database) {
  const sectionCols = new Set((database.prepare('PRAGMA table_info(sections)').all() as Array<{ name: string }>).map(c => c.name));
  if (sectionCols.size === 0) return;

  // ── 1. What kind of unit this is ─────────────────────────────────────────
  // Everything that already exists is a clinical unit: that is what a section
  // has always meant here. The laboratory re-classifies from Section/Unit
  // Configuration afterwards.
  if (!sectionCols.has('unit_kind')) {
    database.exec("ALTER TABLE sections ADD COLUMN unit_kind TEXT NOT NULL DEFAULT 'clinical'");
  }
  // A pseudo unit is an appointment with no floor space — a Quality Office
  // that is really one person and a filing cabinet inside Haematology. It
  // exists so the post has somewhere to live, and it is left out when the
  // laboratory counts its units.
  if (!sectionCols.has('is_pseudo')) {
    database.exec('ALTER TABLE sections ADD COLUMN is_pseudo INTEGER NOT NULL DEFAULT 0');
  }
  // Which module an administrative unit's services are drawn from, so the
  // Stores shows stock and the Quality Office shows documents rather than a
  // test menu neither of them has.
  if (!sectionCols.has('service_module')) {
    database.exec('ALTER TABLE sections ADD COLUMN service_module TEXT');
  }
  /*
   * Does this unit perform tests?
   *
   * Not every clinical unit does. Reception & Phlebotomy is on the clinical
   * side of the laboratory, takes the samples and runs none of them — it
   * keeps no test menu, owns no analyser, and can produce neither internal
   * quality control nor a calibration record. Holding it to those was asking
   * a unit for evidence it can never have, and every coverage figure in the
   * system counted it as a gap. Everything that exists today does perform
   * tests, which is what a section has always meant here; the laboratory says
   * otherwise on the unit's own page.
   */
  if (!sectionCols.has('performs_tests')) {
    database.exec('ALTER TABLE sections ADD COLUMN performs_tests INTEGER NOT NULL DEFAULT 1');
    try { database.exec("UPDATE sections SET performs_tests = 0 WHERE unit_kind = 'administrative'"); }
    catch { /* nothing classified yet */ }
  }
  /*
   * Does this unit appear on the monthly reassignment memo?
   *
   * The memo rosters the benches, and a laboratory sometimes rosters an
   * office beside them — the Stores, or a front desk that is staffed on a
   * rota. Most pseudo units are not rostered at all, so this is opt-in for
   * them and always on for a clinical unit.
   */
  if (!sectionCols.has('in_reassignment')) {
    database.exec('ALTER TABLE sections ADD COLUMN in_reassignment INTEGER NOT NULL DEFAULT 0');
    try { database.exec("UPDATE sections SET in_reassignment = 1 WHERE IFNULL(unit_kind, 'clinical') = 'clinical'"); }
    catch { /* nothing classified yet */ }
  }

  // ── 2. The administrative units, and the post that heads each ────────────
  // Created as pseudo units: they are appointments first and places second.
  // The head is not stored here — it follows the position holder, and is kept
  // current by the appointments service.
  const hasDeptCol = sectionCols.has('department_id');

  /*
   * One unit per name.
   *
   * The seed used to create "Quality Office", "Stores" and "Customer Service"
   * as ordinary sections under the Laboratory department, so a database that
   * has been through both can hold two rows for one office — the sections
   * table is unique on (department_id, name), and a NULL department is not
   * the Laboratory department. Two rows for one office is how a unit ends up
   * with half its staff and half its records. The older row is kept, because
   * that is the one the laboratory's existing records point at, and
   * everything on the newer one is moved across before it goes.
   */
  const mergeDuplicateSections = (name: string): number | null => {
    const rows = database.prepare('SELECT id FROM sections WHERE name = ? COLLATE NOCASE ORDER BY id').all(name) as Array<{ id: number }>;
    if (rows.length === 0) return null;
    const keep = rows[0].id;
    for (const extra of rows.slice(1)) {
      for (const [table, column] of [
        ['staff', 'section_id'], ['lab_test_catalog', 'section_id'], ['equipment_items', 'section_id'],
        ['inventory_items', 'section_id'], ['section_services', 'section_id'], ['staff_unit_memberships', 'section_id'],
        ['staff_unit_grants', 'section_id'], ['positions', 'supervises_section_id'], ['positions', 'default_section_id'],
      ] as Array<[string, string]>) {
        try { database.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(keep, extra.id); }
        catch { /* a table this build does not have is nothing to move */ }
      }
      try { database.prepare('DELETE FROM sections WHERE id = ?').run(extra.id); }
      catch { database.prepare('UPDATE sections SET is_active = 0 WHERE id = ?').run(extra.id); }
    }
    return keep;
  };

  for (const unit of ADMIN_UNITS) {
    mergeDuplicateSections(unit.name);
  }
  for (const unit of ADMIN_UNITS) {
    const existing = database.prepare('SELECT id FROM sections WHERE name = ? COLLATE NOCASE').get(unit.name) as { id: number } | undefined;
    if (!existing) {
      // The UNIQUE key is (department_id, name); a NULL department is fine and
      // is what an administrative unit that belongs to no department should have.
      database.prepare(
        `INSERT INTO sections (${hasDeptCol ? 'department_id, ' : ''}name, code, description, service_summary, unit_kind, is_pseudo, service_module, is_active)
         VALUES (${hasDeptCol ? 'NULL, ' : ''}?, ?, ?, ?, 'administrative', 1, ?, 1)`,
      ).run(unit.name, unit.code, unit.summary, unit.summary, unit.module);
    } else {
      // Already present (a laboratory that made one by hand, or a re-run):
      // classify it, but never overwrite a choice the laboratory has made.
      database.prepare(
        "UPDATE sections SET unit_kind = 'administrative', is_pseudo = 1, service_module = COALESCE(service_module, ?) WHERE id = ? AND unit_kind <> 'administrative'",
      ).run(unit.module, existing.id);
    }
  }

  /*
   * Now that every unit is classified, settle the two per-unit answers.
   *
   * They cannot be settled where the columns are added: on a brand-new
   * database that runs before a single unit exists, and the offices above are
   * created a few lines later. An office performs no test and is not rostered
   * on the reassignment memo unless the laboratory says so; a clinical unit
   * does and is. Only rows still holding the column default are touched, so a
   * laboratory that has answered either question keeps its answer.
   */
  try {
    database.exec("UPDATE sections SET performs_tests = 0 WHERE unit_kind = 'administrative' AND performs_tests = 1");
    database.exec("UPDATE sections SET in_reassignment = 1 WHERE IFNULL(unit_kind, 'clinical') = 'clinical' AND in_reassignment = 0");
  } catch { /* an older database without the columns simply has nothing to settle */ }

  // ── 3. Additional unit memberships ───────────────────────────────────────
  // The clinical unit stays on `staff.section_id`. This table is only ever the
  // ADDITIONAL units — which in practice means the administrative ones — so
  // there is no second place a person's clinical unit can be written.
  database.exec(`CREATE TABLE IF NOT EXISTS staff_unit_memberships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id),
    section_id INTEGER NOT NULL REFERENCES sections(id),
    role TEXT NOT NULL DEFAULT 'member',
    source TEXT NOT NULL DEFAULT 'manual',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(staff_id, section_id)
  );`);
  database.exec('CREATE INDEX IF NOT EXISTS idx_staff_unit_memberships_staff ON staff_unit_memberships(staff_id)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_staff_unit_memberships_section ON staff_unit_memberships(section_id)');

  // ── 4. Permission to work in a unit you do not belong to ─────────────────
  // A haematology scientist covering a biochemistry bench. Deliberate,
  // attributable, and capped at resolve time by what their own profile allows,
  // so a grant can widen WHERE they work and never WHAT they may do.
  database.exec(`CREATE TABLE IF NOT EXISTS staff_unit_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id),
    section_id INTEGER NOT NULL REFERENCES sections(id),
    level TEXT NOT NULL DEFAULT 'contribute',
    reason TEXT,
    starts_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    granted_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TEXT,
    revoked_by INTEGER REFERENCES users(id),
    UNIQUE(staff_id, section_id)
  );`);
  database.exec('CREATE INDEX IF NOT EXISTS idx_staff_unit_grants_staff ON staff_unit_grants(staff_id)');

  // ── 5. Head of an administrative unit follows the post ───────────────────
  if (!sectionCols.has('head_position_id')) {
    database.exec('ALTER TABLE sections ADD COLUMN head_position_id INTEGER REFERENCES positions(id)');
  }
  linkAdministrativeUnitHeads(database);

  /*
   * ── 5b. And every other unit gets one too ───────────────────────────────
   *
   * The five offices above were linked by name; nothing did the same for the
   * units a laboratory adds itself. A unit with no supervising post cannot be
   * given a supervisor at all — the Appointments register has nothing to
   * appoint anybody to — so a laboratory that added, say, Reception &
   * Phlebotomy found it listed under "No supervising post" with no way
   * forward from that screen. Each one is given a post here, once; a unit
   * that already has one is left exactly as it is.
   */
  try {
    /*
     * Not on a brand-new database, where this runs before a single post
     * exists — the seed creates them. Backfilling here would give the Quality
     * Office a freshly invented "Quality Officer" instead of the Quality
     * Manager it is meant to draw its head from, and the office would then be
     * supervised, so nothing would ever correct it. The seed calls this again
     * once the default posts are in.
     */
    const anyPost = database.prepare('SELECT COUNT(*) AS n FROM positions').get() as { n: number };
    if (Number(anyPost?.n ?? 0) > 0) backfillSupervisingPosts(database);
  } catch { /* a laboratory can still name each post by hand on the Appointments tab */ }

  // ── 6. The free-text unit column becomes derived ─────────────────────────
  // This is the column that kept printing the unit somebody had left. It is
  // backfilled from the real unit once, here, and overwritten on every save
  // from now on (see buildStaffColumns).
  const staffCols = new Set((database.prepare('PRAGMA table_info(staff)').all() as Array<{ name: string }>).map(c => c.name));
  if (staffCols.has('unit') && staffCols.has('section_id')) {
    database.exec(`
      UPDATE staff SET unit = (SELECT sec.name FROM sections sec WHERE sec.id = staff.section_id)
      WHERE section_id IS NOT NULL
        AND IFNULL(unit, '') <> IFNULL((SELECT sec.name FROM sections sec WHERE sec.id = staff.section_id), '')
    `);
    // Somebody with no unit at all should show nothing rather than a stale name.
    database.exec("UPDATE staff SET unit = NULL WHERE section_id IS NULL AND IFNULL(unit, '') <> ''");
  }

}

/**
 * Seed the built-in sound catalogue and the laboratory's default preferences.
 * Idempotent by sound_key, so a laboratory that has renamed or deactivated a
 * built-in sound keeps its change across upgrades.
 */
function seedNotificationSounds(database: Database.Database) {
  const insert = database.prepare(`INSERT OR IGNORE INTO notification_sounds (sound_key, label, description, tone_spec, is_system, is_active, display_order)
    VALUES (?, ?, ?, ?, 1, 1, ?)`);
  BUILTIN_SOUNDS.forEach((sound, index) => {
    insert.run(sound.key, sound.label, sound.description, JSON.stringify(sound.spec), index);
  });
  database.prepare(`INSERT OR IGNORE INTO notification_sound_prefs (scope, user_id, sound_todo, sound_reminder, sound_overdue, sound_critical, sound_schedule, sound_briefing)
    VALUES ('laboratory', NULL, ?, ?, ?, ?, ?, ?)`)
    .run(DEFAULT_SOUND_FOR_EVENT.todo, DEFAULT_SOUND_FOR_EVENT.reminder, DEFAULT_SOUND_FOR_EVENT.overdue,
      DEFAULT_SOUND_FOR_EVENT.critical, DEFAULT_SOUND_FOR_EVENT.schedule, DEFAULT_SOUND_FOR_EVENT.briefing);
}

/**
 * Seed a starter library of operational form templates so administrators have
 * working examples to clone. Idempotent: templates are only inserted when their
 * template_key does not already exist, so edits by administrators are preserved.
 */
function seedFormTemplates(database: Database.Database) {
  const exists = database.prepare('SELECT 1 FROM form_templates WHERE template_key = ?');
  const insert = database.prepare(`INSERT INTO form_templates (template_key, title, category, description, module_key, schema_json, requires_signature) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const field = (key: string, label: string, type: string, extra: Record<string, unknown> = {}) => ({ key, label, type, ...extra });
  const templates: Array<{ key: string; title: string; category: string; description: string; module: string; requiresSig: number; sections: unknown[] }> = [
    {
      key: 'temperature_monitoring', title: 'Temperature Monitoring Sheet', category: 'Environmental', module: 'monitoring', requiresSig: 0,
      description: 'Daily fridge/freezer/room temperature log with acceptable-range check.',
      sections: [{ title: 'Reading', fields: [
        field('unit', 'Unit / location', 'text', { required: true }),
        field('reading_c', 'Temperature (°C)', 'number', { required: true }),
        field('within_range', 'Within acceptable range?', 'passfail', { required: true }),
        field('action_taken', 'Action taken if out of range', 'textarea'),
        field('photo', 'Photo of display', 'photo'),
      ] }],
    },
    {
      key: 'daily_opening_checklist', title: 'Daily Opening Checklist', category: 'Operations', module: 'facilities_safety', requiresSig: 1,
      description: 'Start-of-day readiness checks.',
      sections: [{ title: 'Opening checks', fields: [
        field('power_ok', 'Power and UPS operational', 'checkbox'),
        field('fridges_ok', 'Refrigerators within range', 'checkbox'),
        field('reagents_ok', 'Adequate reagents in stock', 'checkbox'),
        field('waste_ok', 'Waste bins emptied and lined', 'checkbox'),
        field('safety_ok', 'PPE and spill kit available', 'checkbox'),
        field('remarks', 'Remarks', 'textarea'),
      ] }],
    },
    {
      key: 'closing_checklist', title: 'Daily Closing Checklist', category: 'Operations', module: 'facilities_safety', requiresSig: 1,
      description: 'End-of-day shutdown and securing checks.',
      sections: [{ title: 'Closing checks', fields: [
        field('samples_stored', 'Samples correctly stored', 'checkbox'),
        field('equipment_off', 'Non-critical equipment powered down', 'checkbox'),
        field('fridges_locked', 'Fridges/freezers secured', 'checkbox'),
        field('doors_locked', 'Doors and windows secured', 'checkbox'),
        field('remarks', 'Remarks', 'textarea'),
      ] }],
    },
    {
      key: 'cleaning_schedule', title: 'Cleaning Schedule', category: 'Housekeeping', module: 'facilities_safety', requiresSig: 1,
      description: 'Area cleaning record.',
      sections: [{ title: 'Cleaning', fields: [
        field('area', 'Area cleaned', 'text', { required: true }),
        field('method', 'Cleaning method / agent', 'text'),
        field('completed', 'Cleaning completed', 'passfail', { required: true }),
        field('photo', 'Photo evidence', 'photo'),
      ] }],
    },
    {
      key: 'waste_disposal_log', title: 'Waste Disposal Log', category: 'Housekeeping', module: 'facilities_safety', requiresSig: 1,
      description: 'Clinical and general waste disposal record.',
      sections: [{ title: 'Disposal', fields: [
        field('waste_type', 'Waste type', 'dropdown', { options: ['Infectious', 'Sharps', 'Chemical', 'General'], required: true }),
        field('quantity', 'Quantity (bags/containers)', 'number'),
        field('disposal_method', 'Disposal method', 'text'),
        field('carrier', 'Carrier / destination', 'text'),
      ] }],
    },
    {
      key: 'equipment_maintenance', title: 'Equipment Maintenance Record', category: 'Equipment', module: 'equipment', requiresSig: 1,
      description: 'Routine/preventive/corrective maintenance record.',
      sections: [{ title: 'Maintenance', fields: [
        field('equipment', 'Equipment (scan QR)', 'qr', { required: true }),
        field('type', 'Maintenance type', 'dropdown', { options: ['Routine', 'Preventive', 'Corrective'], required: true }),
        field('work_done', 'Work performed', 'textarea', { required: true }),
        field('outcome', 'Outcome', 'passfail'),
        field('photo', 'Photo', 'photo'),
      ] }],
    },
    {
      key: 'internal_audit_checklist', title: 'Internal Audit Checklist', category: 'Quality', module: 'assessments', requiresSig: 1,
      description: 'Generic internal audit checklist section.',
      sections: [{ title: 'Audit', fields: [
        field('area', 'Area / process audited', 'text', { required: true }),
        field('conformity', 'Conformity', 'rating', { max: 5 }),
        field('findings', 'Findings', 'textarea'),
        field('nonconformity', 'Nonconformity raised?', 'passfail'),
      ] }],
    },
    {
      key: 'fire_safety_inspection', title: 'Fire Safety Inspection', category: 'Safety', module: 'facilities_safety', requiresSig: 1,
      description: 'Fire extinguisher and exit inspection.',
      sections: [{ title: 'Inspection', fields: [
        field('extinguishers_ok', 'Extinguishers charged and in date', 'passfail', { required: true }),
        field('exits_clear', 'Exits and routes clear', 'passfail', { required: true }),
        field('alarms_ok', 'Alarms functional', 'passfail'),
        field('remarks', 'Remarks', 'textarea'),
      ] }],
    },
    {
      key: 'vehicle_inspection', title: 'Vehicle Inspection Form', category: 'Operations', module: 'facilities_safety', requiresSig: 1,
      description: 'Sample-transport vehicle inspection.',
      sections: [{ title: 'Vehicle', fields: [
        field('vehicle_reg', 'Vehicle registration', 'text', { required: true }),
        field('mileage', 'Mileage', 'number'),
        field('coolbox_ok', 'Cool box / cold chain intact', 'passfail', { required: true }),
        field('cleanliness', 'Cleanliness', 'rating', { max: 5 }),
        field('defects', 'Defects noted', 'textarea'),
      ] }],
    },
    {
      key: 'facility_inspection', title: 'Facility Inspection Form', category: 'Facilities', module: 'facilities_safety', requiresSig: 0,
      description: 'General facility condition inspection.',
      sections: [{ title: 'Facility', fields: [
        field('area', 'Area', 'text', { required: true }),
        field('lighting_ok', 'Lighting adequate', 'checkbox'),
        field('ventilation_ok', 'Ventilation adequate', 'checkbox'),
        field('hazards', 'Hazards observed', 'textarea'),
        field('photo', 'Photo', 'photo'),
      ] }],
    },
  ];
  for (const t of templates) {
    if (exists.get(t.key)) continue;
    insert.run(t.key, t.title, t.category, t.description, t.module, JSON.stringify({ sections: t.sections }), t.requiresSig);
  }
}

/**
 * The general decontamination programme, shipped ready to use.
 *
 * A laboratory should not have to invent "wipe the bench tops twice a day" to
 * start recording that they did. These are laboratory-wide definitions with no
 * section: every unit carries them, and a unit head adjusts the frequency for
 * their own room or adds what their room needs on top. They are seeded once —
 * a laboratory that deletes or edits one gets to keep that decision.
 */
function seedDecontaminationFrameworks(database: Database.Database) {
  const seeded = database.prepare("SELECT value FROM settings WHERE key = 'decontamination.frameworksSeeded'").get() as { value?: string } | undefined;
  if (seeded?.value === '1') return;

  const insert = database.prepare(`INSERT OR IGNORE INTO decontamination_definitions
    (definition_code, name, scope, section_id, surface_type, frequency, decontaminant, method, instructions, framework_key, performer_tier)
    VALUES (?, ?, 'general', NULL, ?, ?, ?, ?, ?, ?, 'general')`);

  for (const f of DECON_FRAMEWORKS) {
    insert.run(`DECON-GEN-${f.key.toUpperCase().replace(/_/g, '-')}`, f.name, f.surfaceType,
      f.frequency, f.decontaminant, f.method, f.instructions, f.key);
  }
  database.prepare("INSERT INTO settings (key, value) VALUES ('decontamination.frameworksSeeded', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
}

/**
 * The audiences and memo templates a laboratory starts with.
 *
 * Nobody should have to define "All laboratory staff" before they can send
 * their first notice, and the three templates below are the communications
 * every laboratory writes in its first month. They are organisation RULES, not
 * fixed lists, so an audience follows the register as people join and leave
 * rather than quietly going stale.
 *
 * Seeded once, keyed by code: a laboratory that renames an audience, retargets
 * a template or deactivates either keeps that decision across upgrades.
 */
function seedCommunicationDefaults(database: Database.Database) {
  const seeded = database.prepare("SELECT value FROM settings WHERE key = 'communication.defaultsSeeded'").get() as { value?: string } | undefined;
  if (seeded?.value === '1') return;

  const audience = database.prepare(`INSERT OR IGNORE INTO communication_audiences
    (audience_code, audience_name, description, source, rule_json, is_active)
    VALUES (?, ?, ?, ?, ?, 1)`);
  const audiences: Array<[string, string, string, string, unknown]> = [
    ['AUD-LAB-ALL', 'All laboratory staff', 'Every active member of laboratory staff with a SECH_LIMS account.',
      'organisation_rule', { kind: 'laboratory_staff' }],
    ['AUD-LAB-HEADS', 'Unit heads and supervisors', 'The person running each unit, and their deputy.',
      'organisation_rule', { kind: 'unit_leads' }],
    ['AUD-QMS', 'Quality management', 'The quality manager and the quality officers.',
      'organisation_rule', { kind: 'position_match', match: 'quality' }],
    // Hospital staff hold no SECH_LIMS accounts, so these audiences resolve
    // against the stakeholder register in Customer Focus rather than the user
    // table. A communication addressed to them is prepared and shared, and the
    // log says so instead of claiming an in-app delivery that cannot happen.
    ['AUD-HOSP-CLIN', 'Hospital clinical staff', 'Clinicians and wards the laboratory reports to, from the stakeholder register.',
      'organisation_rule', { kind: 'stakeholder_group', stakeholderType: 'clinician' }],
    ['AUD-HOSP-DEPT', 'Hospital departments', 'Hospital departments and units the laboratory serves.',
      'organisation_rule', { kind: 'stakeholder_group', stakeholderType: 'internal_unit' }],
    ['AUD-MGMT', 'Management and partner organisations', 'Hospital management and the partner organisations in the stakeholder register.',
      'organisation_rule', { kind: 'stakeholder_group', stakeholderType: 'organisation' }],
  ];
  for (const [code, name, desc, source, rule] of audiences) {
    audience.run(code, name, desc, source, rule ? JSON.stringify(rule) : null);
  }

  const template = database.prepare(`INSERT OR IGNORE INTO communication_templates
    (template_code, template_name, communication_type, subject, body, default_audience_kind, default_audience_ref,
     default_channel, requires_approval, requires_acknowledgement, confidentiality, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'in_app', ?, ?, ?, 1)`);
  template.run('TPL-GEN-MEMO', 'General memorandum', 'memo',
    'Memorandum',
    'Please be informed that …\n\nKindly acknowledge receipt of this memorandum.',
    'audience_group', 'AUD-LAB-ALL', 1, 1, 'internal');
  template.run('TPL-STAFF-NOTICE', 'Staff notice', 'notice',
    'Notice to all laboratory staff',
    'All members of staff are informed that …\n\nThis notice takes effect immediately.',
    'audience_group', 'AUD-LAB-ALL', 0, 0, 'internal');
  template.run('TPL-SOP-NOTICE', 'Document release notice', 'notice',
    'Release of a controlled document',
    'The following controlled document has been approved and released:\n\nDocument: \nVersion: \nEffective date: \n\nAll affected staff are to read the document and record their attestation in SECH_LIMS.',
    'audience_group', 'AUD-LAB-ALL', 0, 1, 'internal');
  template.run('TPL-SHIFT-HANDOVER', 'Shift handover communication', 'direct_message',
    'Shift handover',
    'Outstanding work at handover:\n\n1. \n2. \n\nEquipment or reagent issues:\n\nSamples requiring attention:',
    'audience_group', 'AUD-LAB-HEADS', 0, 0, 'internal');

  database.prepare("INSERT INTO settings (key, value) VALUES ('communication.defaultsSeeded', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
}
