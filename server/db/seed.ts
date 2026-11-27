import bcrypt from 'bcryptjs';
import { DEFAULT_POSITIONS, MODULES, PERMISSION_ACTIONS, isCorePositionTitle } from '../../shared/constants/modules.js';
import { PRIMARY_ROLE_NAMES } from '../../shared/constants/roles.js';
import { FEATURES, LEVEL_ACTIONS, featuresOfModule, type AccessLevel } from '../../shared/constants/features.js';
import { getDb, linkAdministrativeUnitHeads } from './database.js';
import { backfillSupervisingPosts } from '../services/unitPosts.js';
import { config } from '../config/index.js';

export function seedDefaults() {
  const db = getDb();
  // An off-site copy configured before destinations existed keeps working.
  try {
    void import('../services/backupDestinations.js').then(m => m.migrateLegacyDrive()).catch(() => undefined);
  } catch { /* never let a migration stop the system booting */ }
  const tx = db.transaction(() => {
    const rolesToSeed = [
      { name: 'System Administrator', description: 'Full foundation administration role.' },
      { name: 'Laboratory Manager', description: 'Lab leadership role for oversight of quality and operations.' },
      { name: 'Deputy Laboratory Manager', description: 'Acts for the Laboratory Manager and shares the running of the laboratory.' },
      { name: 'Quality Manager', description: 'Lead quality assurance, corrective action, and review workflows.' },
      { name: 'Quality Team Member', description: 'Operational QMS user for investigations, CAPA, and action follow-up.' },
      { name: 'Unit Supervisor', description: 'Runs a unit of the laboratory: its people, its equipment, its technical quality.' },
      // ---- Primary roles: what a staff member IS -------------------------
      // One mandatory classification per person, merged with the designation
      // they carry on the personnel register. Everything else in this list is
      // a POSITION profile: the access a post carries, reached by mapping an
      // organogram position to it, never offered as somebody's grade.
      { name: 'Medical Laboratory Scientist', description: 'Registered scientific staff: performs, reviews and verifies technical work.' },
      { name: 'Medical Laboratory Technician', description: 'Technical staff: performs assigned bench work and the records that go with it.' },
      { name: 'Medical Laboratory Assistant', description: 'Laboratory support at the bench: specimen handling, preparation and housekeeping.' },
      { name: 'Intern', description: 'Bench staff under supervision for a stated period: intern, student, trainee or national service.' },
      { name: 'Administrative & Support Staff', description: 'Non-laboratory staff: administration, records, stores, front desk and support services.' },
      { name: 'Blood Bank Unit Supervisor', description: 'Runs the blood bank: a unit supervisor, with the blood registers on top.' },
      { name: 'Safety Manager', description: 'Oversees safety incidents and reviews blood bank adverse events.' },
      { name: 'Data Officer', description: 'Imports LHIMS raw data and prepares monthly reports.' },
      { name: 'POCT Officer', description: 'Oversees point-of-care testing sites, devices, operators, QC, EQA, and incidents.' },
      // Positions the organogram has always had but the access model never
      // named, so their holders fell back to whatever profile happened to be on
      // their account. Each is a real job with a real, narrow set of rights.
      { name: 'Stores Officer', description: 'Runs the store: receiving, issuing, counts and the stock ledger.' },
      { name: 'Customer Service Officer', description: 'Front desk: sample reception, feedback, complaints and the communication log.' },
      { name: 'Internal Auditor', description: 'Reads the whole management system and runs internal assessments. Changes nothing else.' },
      { name: 'Quality User', description: 'General QMS user role.', is_system: 1 }
    ];
    for (const role of rolesToSeed) {
      db.prepare('INSERT OR IGNORE INTO roles (name, description, is_system) VALUES (?, ?, ?)').run(role.name, role.description, role.is_system ?? 0);
    }
    // Which of these classify a person and which back an appointment. Stated
    // on the row rather than inferred from its name, so a laboratory that
    // renames one does not change what it is. The migration has already set
    // this on an existing database; this is for a fresh one.
    for (const name of PRIMARY_ROLE_NAMES) {
      db.prepare("UPDATE roles SET kind = 'primary' WHERE name = ? COLLATE NOCASE").run(name);
    }
    db.prepare("UPDATE roles SET kind = 'position' WHERE kind IS NULL OR kind = ''").run();
    // The administrator flag is what reserves the few capabilities that sit
    // outside the permission matrix (see requireAdministrator). A laboratory
    // that has never had one gets it on the seeded role; one that has moved it
    // deliberately keeps its own choice.
    const anyAdmin = db.prepare('SELECT COUNT(*) AS n FROM roles WHERE is_administrator = 1').get() as { n: number };
    if (anyAdmin.n === 0) db.prepare("UPDATE roles SET is_administrator = 1 WHERE name = 'System Administrator'").run();
    for (const module of MODULES) {
      db.prepare('INSERT OR IGNORE INTO system_modules (key, label, path, enabled, alerts_paused) VALUES (?, ?, ?, 1, 0)').run(module.key, module.label, module.path);
      for (const action of PERMISSION_ACTIONS) {
        db.prepare('INSERT OR IGNORE INTO permissions (module_key, action, label) VALUES (?, ?, ?)').run(module.key, action, `${module.label}: ${action}`);
      }
    }
    // Features are permission targets in their own right, stored in the same
    // table keyed `module.feature`. A module's access is derived from these by
    // the resolver, so both granularities live in one place.
    for (const feature of FEATURES) {
      for (const action of PERMISSION_ACTIONS) {
        db.prepare('INSERT OR IGNORE INTO permissions (module_key, action, label) VALUES (?, ?, ?)').run(feature.key, action, `${feature.label}: ${action}`);
      }
    }
    for (const title of DEFAULT_POSITIONS) {
      const core = isCorePositionTitle(title) ? 1 : 0;
      db.prepare('INSERT OR IGNORE INTO positions (title, description, is_active, is_core) VALUES (?, ?, 1, ?)').run(title, 'Default organogram position. Assign staff during setup or later.', core);
      // A default position the laboratory has never edited follows the default
      // classification; one it has edited keeps whatever it chose.
      if (core) db.prepare('UPDATE positions SET is_core = 1 WHERE title = ? AND is_core = 0 AND updated_at IS NULL').run(title);
    }
    db.prepare('INSERT OR IGNORE INTO departments (name) VALUES (?)').run('Laboratory');
    const labDept = db.prepare('SELECT id FROM departments WHERE name = ?').get('Laboratory') as { id: number };
    // Clinical units only. The Quality Office, the Stores and Customer
    // Service used to be seeded here as ordinary sections, which made them
    // look like benches: they had a test menu, they counted towards the
    // laboratory's units, and nothing said who ran them. They are
    // administrative units now and are created, classified and linked to
    // their heading post by migrateUnitMembership().
    for (const section of ['Blood Bank', 'Microbiology', 'Biochemistry', 'Haematology']) {
      db.prepare('INSERT OR IGNORE INTO sections (department_id, name) VALUES (?, ?)').run(labDept.id, section);
    }
    // A clinical unit performs tests and is rostered on the monthly
    // reassignment memo; the seed's INSERT above leaves both at the column
    // default, which is right for an office and wrong for a bench.
    try {
      db.prepare("UPDATE sections SET in_reassignment = 1 WHERE IFNULL(unit_kind, 'clinical') = 'clinical' AND in_reassignment = 0").run();
      db.prepare("UPDATE sections SET performs_tests = 0 WHERE unit_kind = 'administrative' AND performs_tests = 1").run();
    } catch { /* an older database without the columns has nothing to settle */ }
    // The administrative units are created by the migration, which runs before
    // any position exists on a brand-new database. Now that the default posts
    // are in, tie each office to the one that heads it.
    linkAdministrativeUnitHeads(db);
    // Every other unit gets a supervising post too, so a newly seeded
    // laboratory can appoint a supervisor to any of its units on day one.
    try { backfillSupervisingPosts(db); } catch { /* nameable by hand on the Appointments tab */ }
    db.prepare('INSERT OR IGNORE INTO locations (name, description) VALUES (?, ?)').run('Main Laboratory', 'Default local site location.');
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('setupComplete', 'false')").run();
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('hostMode', 'true')").run();
    // Deployment mode override (offline-first hybrid architecture, Phase 1).
    // Seeded from the SECH_LIMS_MODE env default; admin-settable at runtime.
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('systemMode', ?)").run(config.mode);
    db.prepare("INSERT OR IGNORE INTO dennis_settings (setting_key, setting_value) VALUES ('dennis.mode', 'Offline only')").run();
    db.prepare("INSERT OR IGNORE INTO dennis_settings (setting_key, setting_value) VALUES ('dennis.online.enabled', 'false')").run();

    // ========================================================================
    // Role defaults, expressed as an access LEVEL per feature.
    //
    // The old map hand-listed action arrays per module — 224 decisions a role,
    // unreviewable in practice, which is how a Technician came to hold create
    // rights on the equipment register and a POCT Officer edit rights on every
    // staff record. Levels are declarative and least-privilege by default:
    // anything not listed is `none`.
    //
    //   view       open and print, change nothing
    //   contribute add new records, alter nothing existing
    //   manage     add, change and export
    //   full       manage, plus approve and archive
    //
    // Keys are feature keys (`personnel.register`) for modules that have been
    // broken up, and module keys for those that have not.
    // ========================================================================

    // Bump whenever the table below changes in a way an existing laboratory
    // must receive — a right withdrawn, or a new area added to a role. See the
    // note beside the application loop for why this exists.
    // Both the routine-work tiers and the bulk-import reservation below have to
    // reach a laboratory that is already running, so the marker moves past both.
    // The communication hub moves it again: a laboratory already in service has
    // to receive the baseline communication right, or nobody but the
    // administrator can read a message addressed to them.
    // Bumped for the primary-role split: the grades were renamed and three new
    // primary roles (Assistant, Intern, Administrative & Support) need their
    // defaults applied to laboratories that are already running.
    const ROLE_DEFAULTS_VERSION = '2026.11-primary-roles.1';

    // ── Bulk export and import ─────────────────────────────────────────────
    // Downloading a whole register as a spreadsheet, or loading one back in,
    // moves the laboratory's data in a single action. It is nothing like the
    // day-to-day work of logging a maintenance job or receiving a delivery,
    // and the people who do that work have no reason to do this.
    //
    // So on the equipment and stores registers it is settled by exact action
    // rather than by level: the three people accountable for the laboratory's
    // records hold it, and nobody else does, whatever level they work at. That
    // cuts both ways — the Quality Manager only READS the maintenance register
    // and still gets the export, while a Biomedical Scientist who MANAGES it
    // does not, and never sees the buttons.
    const BULK_IO_ACTIONS = new Set(['export', 'import']);
    const BULK_IO_HOLDERS = new Set(['System Administrator', 'Laboratory Manager', 'Quality Manager']);
    const BULK_IO_MODULES = new Set(['equipment', 'supplier_inventory']);
    const reservesBulkIo = (permKey: string) =>
      BULK_IO_MODULES.has(permKey) || BULK_IO_MODULES.has(permKey.split('.')[0]);

    // ── Putting the store right after the fact ─────────────────────────────
    // Cancelling a voucher issued in error, reversing a movement, abandoning a
    // count: none of these is storekeeping, and all of them rewrite what the
    // register says happened. They are settled the same way as bulk export —
    // by exact action rather than by level — and held by the three posts
    // accountable for the laboratory's records. The Quality Manager reads the
    // store rather than running it, and still holds this, because a mistaken
    // issue is a record to correct, not stock to manage.
    const STOCK_CORRECTION_ACTION = 'void_archive';
    const STOCK_CORRECTION_KEY = 'supplier_inventory.stock';
    const STOCK_CORRECTION_HOLDERS = new Set(['System Administrator', 'Laboratory Manager', 'Quality Manager']);

    // Every member of staff, whatever their rank: their own record, their own
    // inbox, the launchpad, the ability to raise a safety incident or a
    // nonconformity, and read access to the documents they must follow.
    // Three things, and only these three:
    //   1. be told what they must do — their inbox, and the calendar it is due on;
    //   2. raise what they find — a nonconformity, a safety incident, a complaint;
    //   3. keep their own record — profile, certificates, declarations, training.
    // Everything beyond that belongs to a job, and is granted by the profile for
    // that job below.
    const EVERYONE: Partial<Record<AccessLevel, string[]>> = {
      view: [
        'home', 'dennis',
        // The documents they must follow, and attest to when one is issued.
        'documents.library',
        // The code of conduct and the organogram they sign against.
        'organisation.structure',
        // What is due across the laboratory, and when.
        'notifications.calendar',
        // The duty roster and bench schedule they are ON. Reading the roster is
        // how a person knows which shift they work; changing it belongs to
        // whoever builds it, which is why this is View and stops there.
        'personnel.rosters',
        // The decontamination programme their unit carries. Everybody performs
        // decontamination, so everybody has to be able to read what is on the
        // programme and how often — performing it is routine work at the
        // general tier, granted below; changing the programme is not.
        'facilities_safety.decontamination',
      ],
      // A person's own record, own inbox, own reminder sounds, and the portal
      // that gathers all three. `personal` features, so this level governs what
      // they see of OTHER people's — which is nothing — while their own is
      // always theirs.
      //
      // The Main Dashboard is deliberately NOT here any more. It is the
      // laboratory's management view, granted below to the roles accountable
      // for the laboratory; everybody's own working day lives in My Portal,
      // which is why the portal is granted here instead and to everyone.
      manage: ['staff_portal', 'personnel.self', 'notifications.inbox', 'notifications.sounds'],
      // Their own declarations, training and duties are NOT granted here on
      // purpose. Those registers list the whole laboratory, and `view` on one
      // is the right to read everybody's. A person reaches their own through
      // the self-service routes (`/personnel/my-declarations`, `/my-tasks`,
      // `/my-profile`) and My Portal, which check the caller against
      // their own staff record and nothing else.
      contribute: [
        'nc_capa', 'facilities_safety.incidents', 'actions', 'complaints',
        // The routine work of the bench — charting a fridge, decontaminating a
        // bench, a stock check — is what being on duty means. Everyone on duty
        // does it, so the general tier is part of the baseline; the technical
        // and supervisory tiers belong to the jobs that carry them, below.
        'routine_work.general',
        // The communication hub. Everybody is written to, so everybody must be
        // able to read what is addressed to them, reply to it and acknowledge
        // it — a message nobody but a manager can open is not a message. The
        // feature is `personal`, so this reaches their own correspondence and
        // nobody else's; reading the register is a separate right, below.
        'information_management.communication',
      ],
    };

    const ROLE_ACCESS: Record<string, Partial<Record<AccessLevel, string[]>>> = {
      // ---- Frontline bench staff ------------------------------------------
      // Records the work they do. Owns nothing, configures nothing, and cannot
      // open a colleague's personnel file.
      'Medical Laboratory Technician': {
        contribute: [
          'monitoring.readings', 'equipment.maintenance', 'supplier_inventory.stock',
          'process_management.receipt', 'process_management.rejections',
          'customer_focus.feedback', 'customer_focus.communication',
          'iqc', 'blood_bank_handover', 'poct', 'risks', 'complaints',
        ],
        view: [
          'process_management.directory', 'process_management.intervals',
          'equipment.register', 'supplier_inventory.storage', 'eqa',
          'notifications.calendar', 'monitoring.reports',
        ],
      },

      // ---- Registered scientific staff -------------------------------------
      // Everything a Technician does, plus the technical quality work they are
      // qualified to perform and the registers that go with it.
      'Medical Laboratory Scientist': {
        manage: ['iqc', 'monitoring.readings', 'equipment.maintenance', 'process_management.receipt'],
        contribute: [
          'eqa', 'verification_validation', 'measurement_uncertainty',
          'equipment.verification', 'equipment.adverse',
          'process_management.rejections', 'process_management.critical',
          'process_management.referrals', 'blood_bank_handover', 'poct',
          'supplier_inventory.stock', 'quality_indicators', 'continual_improvement',
          'customer_focus.feedback', 'customer_focus.communication',
          'risks', 'complaints', 'facilities_safety.equipment',
        ],
        view: [
          'process_management.directory', 'process_management.intervals',
          'equipment.register', 'equipment.files', 'supplier_inventory.storage',
          'assessments', 'meetings', 'records_reports.generate',
          'notifications.calendar', 'monitoring.reports', 'documents.records',
        ],
      },

      // ---- Laboratory support at the bench ---------------------------------
      // Specimen handling, preparation, housekeeping and the stock they draw
      // on. They record what they do; they do not run a control, release a
      // result or own a register.
      'Medical Laboratory Assistant': {
        contribute: [
          'supplier_inventory.stock', 'process_management.receipt',
          'monitoring.readings', 'customer_focus.feedback',
        ],
        view: [
          'process_management.directory', 'supplier_inventory.storage',
          'equipment.register', 'notifications.calendar',
        ],
      },

      // ---- Bench staff under supervision ------------------------------------
      // An intern is here to learn and is supervised in everything, so the
      // profile is deliberately read-mostly: they can see the work of the
      // bench and keep their own training and competency file, and they can
      // raise what they find — but running or accepting a control, releasing a
      // result and editing a register all belong to somebody who answers for
      // them. The laboratory widens this in Access Control the day an intern
      // is assessed as competent, which is the point at which it should move.
      'Intern': {
        view: [
          'process_management.directory', 'process_management.intervals',
          'equipment.register', 'supplier_inventory.storage',
          'monitoring.reports', 'notifications.calendar',
          'iqc', 'eqa', 'documents.records',
        ],
      },

      // ---- Administration and support ---------------------------------------
      // Not bench staff: the office, the records, the store and the front desk.
      // What any particular one of them runs — the store, the data returns,
      // the front desk — is the POSITION they hold, and the position's profile
      // carries it. This is only the floor they stand on.
      'Administrative & Support Staff': {
        contribute: [
          'customer_focus.feedback', 'customer_focus.communication', 'complaints',
        ],
        view: [
          'notifications.calendar', 'documents.records', 'meetings',
        ],
      },

      // ---- General QMS user -------------------------------------------------
      'Quality User': {
        contribute: [
          'risks', 'complaints', 'quality_indicators', 'continual_improvement',
          'customer_focus.feedback', 'customer_focus.communication',
          'monitoring.readings', 'equipment.maintenance', 'supplier_inventory.stock',
        ],
        view: ['assessments', 'meetings', 'notifications.calendar', 'documents.records'],
      },

      // ---- Unit leadership ---------------------------------------------------
      // Runs a unit: its people's rosters and training, its equipment, its
      // technical quality. Not the laboratory's finances or licences.
      //
      // Every unit of the laboratory is run this way — haematology,
      // biochemistry, microbiology, the blood bank. The blood bank's
      // supervisor is this profile with the blood registers added, and is
      // built from it below rather than written out again, so the two cannot
      // drift apart as one of them is changed.
      'Unit Supervisor': {
        full: ['iqc', 'eqa', 'verification_validation', 'measurement_uncertainty'],
        manage: [
          'personnel.rosters', 'personnel.activities', 'personnel.training', 'personnel.orientation',
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'equipment.training', 'equipment.files', 'equipment.adverse',
          'supplier_inventory.stock', 'supplier_inventory.storage',
          'process_management.receipt', 'process_management.rejections',
          'process_management.referrals', 'process_management.reviews',
          'monitoring.readings', 'monitoring.reports',
          'nc_capa', 'risks', 'complaints', 'actions', 'quality_indicators',
          'continual_improvement', 'blood_bank_handover', 'poct',
          'documents.authoring', 'documents.records',
          // A unit head writes notices for their own unit and prepares copies
          // for a ward or a supplier. Releasing a memo that carries the
          // laboratory's name stays with the manager and with quality, which
          // is why this is Manage and stops short of approve.
          'information_management.communication_memos',
          'customer_focus.feedback', 'customer_focus.communication', 'customer_focus.advisory',
          'facilities_safety.incidents', 'facilities_safety.equipment', 'facilities_safety.inspections',
          // A unit head adds what their own room needs to the laboratory-wide
          // decontamination programme, and verifies their unit's monthly logs.
          'facilities_safety.decontamination', 'facilities_safety.environment',
          'records_reports.generate', 'notifications.calendar',
        ],
        view: [
          // Read, not run: the monitoring asset register and monthly LHIMS
          // reporting belong to the quality office and the data officer.
          'monitoring.assets', 'monthly_reports',
          'personnel.register', 'personnel.authorizations',
          'process_management.directory', 'process_management.intervals',
          'process_management.critical', 'assessments', 'meetings',
          'documents.masterlist', 'documents.archive', 'supplier_inventory.suppliers',
          // A unit head sees what their unit failed to do, but the audit
          // programme itself belongs to the quality office.
          'system_audit.flags',
        ],
      },

      // ---- Quality office ---------------------------------------------------
      'Quality Team Member': {
        manage: [
          'nc_capa', 'complaints', 'risks', 'actions', 'assessments',
          'quality_indicators', 'continual_improvement', 'customer_focus.feedback',
          'customer_focus.surveys', 'customer_focus.communication', 'customer_focus.advisory',
          'customer_focus.reports', 'documents.authoring', 'documents.records',
          'documents.masterlist', 'documents.archive',
          'records_reports.generate', 'records_reports.evidence', 'records_reports.print',
          'notifications.calendar', 'meetings', 'monthly_reports',
          'process_management.reviews',
        ],
        view: [
          'personnel.register', 'personnel.training', 'personnel.orientation',
          'personnel.authorizations', 'personnel.reports',
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'supplier_inventory.stock', 'supplier_inventory.suppliers',
          'process_management.directory', 'process_management.intervals',
          'process_management.critical', 'process_management.referrals',
          'information_management.assets', 'information_management.reviews',
          'organisation.quality_config', 'organisation.records_review',
          'management_review', 'iqc', 'eqa', 'verification_validation',
          'measurement_uncertainty', 'poct', 'blood_bank_handover',
          'facilities_safety.equipment', 'facilities_safety.inspections',
          'records_reports.audit', 'monitoring.readings', 'monitoring.reports',
          'system_audit.trail', 'system_audit.flags',
        ],
      },

      // ---- Quality Manager --------------------------------------------------
      // Owns the management system end to end. Not staff pay, appraisals or
      // the budget — those stay with the Laboratory Manager.
      // Quality Manager — owns the management system and audits the rest.
      // Auditing something is not the same as running it: equipment, stock,
      // IT change control and facilities belong to the people who operate
      // them, so the Quality Manager reads those rather than managing them.
      'Quality Manager': {
        full: [
          'nc_capa', 'complaints', 'risks', 'actions', 'assessments',
          'quality_indicators', 'continual_improvement', 'management_review',
          'meetings', 'monthly_reports', 'iqc', 'eqa', 'verification_validation',
          'measurement_uncertainty', 'poct', 'blood_bank_handover',
          'documents.library', 'documents.authoring', 'documents.workflow',
          'documents.records', 'documents.masterlist', 'documents.archive',
          'customer_focus.feedback', 'customer_focus.surveys', 'customer_focus.communication',
          'customer_focus.advisory', 'customer_focus.stakeholders', 'customer_focus.imports',
          'customer_focus.reports',
          'records_reports.generate', 'records_reports.evidence', 'records_reports.print',
          'records_reports.audit', 'records_reports.retention',
          'organisation.quality_config', 'organisation.records_review',
          'notifications.calendar', 'notifications.rules',
          // Communication: quality releases the laboratory's memos and notices,
          // reads the whole register and keeps the audiences and templates.
          'information_management.communication_memos',
          'information_management.communication_log',
          'information_management.communication_audiences',
          // The audit of the system itself, and the programme of unit
          // activities the audit measures against — both are quality's.
          'system_audit.trail', 'system_audit.flags', 'system_audit.checks',
        ],
        manage: [
          // Quality's own instruments: competence, impartiality, the manual.
          'personnel.training', 'personnel.orientation', 'personnel.authorizations',
          'personnel.declarations', 'personnel.reports', 'personnel.activities',
          'organisation.structure',
          'process_management.directory', 'process_management.intervals',
          'process_management.critical', 'process_management.amendments',
          'process_management.reviews', 'process_management.rejections',
          'monitoring.reports',
        ],
        view: [
          // Audited, not operated. The Quality Manager must be able to read
          // every one of these; running them belongs to equipment, stores, IT,
          // safety and the sections.
          'personnel.register', 'personnel.rosters',
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'equipment.training', 'equipment.files', 'equipment.adverse', 'equipment.reports',
          'supplier_inventory.stock', 'supplier_inventory.suppliers',
          'supplier_inventory.storage', 'supplier_inventory.reports',
          'process_management.receipt', 'process_management.referrals',
          'information_management.assets', 'information_management.access',
          'information_management.security', 'information_management.data',
          'information_management.change', 'information_management.downtime',
          'information_management.reviews', 'information_management.reports',
          'monitoring.readings', 'monitoring.assets', 'monitoring.settings',
          'facilities_safety.incidents', 'facilities_safety.equipment',
          'facilities_safety.inspections', 'facilities_safety.waste',
          'facilities_safety.environment', 'organisation.licences',
        ],
      },

      // ---- Laboratory Manager ----------------------------------------------
      // Accountable for the whole laboratory, including its people and money.
      'Laboratory Manager': {
        full: [
          'personnel.register', 'personnel.orientation', 'personnel.declarations',
          'personnel.training', 'personnel.appraisals', 'personnel.authorizations',
          'personnel.rosters', 'personnel.activities', 'personnel.reports',
          'nc_capa', 'complaints', 'risks', 'actions', 'assessments',
          'quality_indicators', 'continual_improvement', 'management_review',
          'meetings', 'monthly_reports', 'iqc', 'eqa', 'verification_validation',
          'measurement_uncertainty', 'poct', 'blood_bank_handover',
          'documents.library', 'documents.authoring', 'documents.workflow',
          'documents.records', 'documents.masterlist', 'documents.archive',
          // Communication: the manager signs the laboratory's memos, so the
          // formal end, the register and its configuration are all theirs.
          'information_management.communication_memos',
          'information_management.communication_log',
          'information_management.communication_audiences',
          'organisation.structure', 'organisation.quality_config', 'organisation.budget',
          'organisation.records_review', 'organisation.licences',
          'customer_focus.feedback', 'customer_focus.surveys', 'customer_focus.communication',
          'customer_focus.advisory', 'customer_focus.stakeholders', 'customer_focus.imports',
          'customer_focus.reports',
          'records_reports.generate', 'records_reports.evidence', 'records_reports.print',
          'records_reports.audit', 'records_reports.retention',
          'notifications.calendar', 'notifications.rules',
          'system_audit.trail', 'system_audit.flags', 'system_audit.checks',
          // Correcting the store — reversing a receipt, cancelling a voucher,
          // undoing a movement, abandoning a count — is the manager's job, not
          // the storekeeper's, so the stock feature is held at Full here and
          // at Manage or below everywhere else.
          'supplier_inventory.stock',
        ],
        manage: [
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'equipment.training', 'equipment.files', 'equipment.adverse', 'equipment.reports',
          'supplier_inventory.suppliers',
          'supplier_inventory.storage', 'supplier_inventory.labels', 'supplier_inventory.reports',
          'process_management.receipt', 'process_management.directory',
          'process_management.rejections', 'process_management.intervals',
          'process_management.critical', 'process_management.referrals',
          'process_management.amendments', 'process_management.reviews',
          'information_management.assets', 'information_management.data',
          'information_management.downtime', 'information_management.reports',
          'monitoring.readings', 'monitoring.assets', 'monitoring.reports',
          'facilities_safety.incidents', 'facilities_safety.equipment',
          'facilities_safety.inspections', 'facilities_safety.waste',
          'facilities_safety.environment',
        ],
        view: [
          // Accountable for the laboratory, but these are operated by others:
          // IT runs change control and access review, the Safety Manager holds
          // occupational health, and monitoring thresholds are a technical
          // setting rather than a management decision.
          'information_management.access', 'information_management.security',
          'information_management.change', 'information_management.reviews',
          'facilities_safety.health', 'monitoring.settings',
        ],
      },

      // ---- Deputy Laboratory Manager ---------------------------------------
      // Acts for the manager, so the day-to-day running of the laboratory is
      // the same. The two things that stay with the manager himself are the
      // budget and the correction of the stock ledger, which he reads here.
      'Deputy Laboratory Manager': {
        full: [
          'personnel.register', 'personnel.orientation', 'personnel.declarations',
          'personnel.training', 'personnel.appraisals', 'personnel.authorizations',
          'personnel.rosters', 'personnel.activities', 'personnel.reports',
          'nc_capa', 'complaints', 'risks', 'actions', 'assessments',
          'quality_indicators', 'continual_improvement', 'management_review',
          'meetings', 'monthly_reports', 'iqc', 'eqa', 'verification_validation',
          'measurement_uncertainty', 'poct', 'blood_bank_handover',
          'documents.library', 'documents.authoring', 'documents.workflow',
          'documents.records', 'documents.masterlist', 'documents.archive',
          'organisation.structure', 'organisation.quality_config',
          'organisation.records_review', 'organisation.licences',
          'customer_focus.feedback', 'customer_focus.surveys', 'customer_focus.communication',
          'customer_focus.advisory', 'customer_focus.stakeholders', 'customer_focus.imports',
          'customer_focus.reports',
          'records_reports.generate', 'records_reports.evidence', 'records_reports.print',
          'records_reports.audit', 'records_reports.retention',
          'notifications.calendar', 'notifications.rules',
          // Acting for the manager includes signing and releasing his memos.
          'information_management.communication_memos',
          'information_management.communication_log',
          'information_management.communication_audiences',
          'system_audit.trail', 'system_audit.flags', 'system_audit.checks',
        ],
        manage: [
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'equipment.training', 'equipment.files', 'equipment.adverse', 'equipment.reports',
          'supplier_inventory.stock', 'supplier_inventory.suppliers',
          'supplier_inventory.storage', 'supplier_inventory.labels', 'supplier_inventory.reports',
          'process_management.receipt', 'process_management.directory',
          'process_management.rejections', 'process_management.intervals',
          'process_management.critical', 'process_management.referrals',
          'process_management.amendments', 'process_management.reviews',
          'information_management.assets', 'information_management.data',
          'information_management.downtime', 'information_management.reports',
          'monitoring.readings', 'monitoring.assets', 'monitoring.reports',
          'facilities_safety.incidents', 'facilities_safety.equipment',
          'facilities_safety.inspections', 'facilities_safety.waste',
          'facilities_safety.environment',
        ],
        view: [
          'organisation.budget',
          'information_management.access', 'information_management.security',
          'information_management.change', 'information_management.reviews',
          'facilities_safety.health', 'monitoring.settings',
        ],
      },

      // Owns safety and occupational health outright. The laboratory's
      // equipment register is not a safety record — safety equipment has its
      // own feature — so it is not granted here.
      'Safety Manager': {
        full: [
          'facilities_safety.incidents', 'facilities_safety.equipment',
          'facilities_safety.inspections', 'facilities_safety.waste',
          'facilities_safety.health', 'facilities_safety.environment',
          'facilities_safety.decontamination',
        ],
        manage: ['nc_capa', 'actions', 'risks', 'monitoring.readings', 'monitoring.reports'],
        view: ['blood_bank_handover', 'personnel.training', 'notifications.calendar', 'system_audit.flags'],
      },

      'Data Officer': {
        full: ['monthly_reports'],
        manage: [
          'information_management.assets', 'information_management.data',
          'information_management.downtime', 'information_management.reports',
          // The communication register is an information-management record like
          // the rest, and reporting on it is this post's work.
          'information_management.communication_log',
          'records_reports.generate', 'actions',
        ],
        view: [
          // Stock levels are not a data-reporting concern, so they are not here.
          'information_management.change', 'information_management.reviews',
          'process_management.receipt', 'documents.records',
          'notifications.calendar', 'quality_indicators',
        ],
      },

      // ---- Stores -----------------------------------------------------------
      // Runs the store and nothing else. Correcting the ledger after the fact —
      // reversing a receipt, cancelling a voucher, abandoning a count — stays
      // with the Laboratory Manager, so this profile stops at Manage.
      'Stores Officer': {
        manage: ['supplier_inventory.stock', 'supplier_inventory.storage', 'supplier_inventory.labels'],
        contribute: ['supplier_inventory.planning'],
        view: ['supplier_inventory.suppliers', 'supplier_inventory.reports', 'equipment.register'],
      },

      // ---- Front desk -------------------------------------------------------
      // Receives samples and receives people. Holds the customer-facing
      // registers and the sample-receipt bench, and nothing behind them.
      'Customer Service Officer': {
        manage: [
          'customer_focus.feedback', 'customer_focus.communication',
          'customer_focus.surveys', 'process_management.receipt',
        ],
        contribute: ['customer_focus.advisory', 'process_management.rejections'],
        view: [
          'customer_focus.stakeholders', 'customer_focus.reports',
          'process_management.directory', 'documents.records',
        ],
      },

      // ---- Internal audit ---------------------------------------------------
      // Reads the management system end to end and runs the assessment
      // programme. Auditing something is not operating it, so everything else
      // is View — the whole point of the role is that it changes nothing it
      // audits.
      'Internal Auditor': {
        full: ['assessments'],
        manage: ['actions'],
        view: [
          'nc_capa', 'complaints', 'risks', 'quality_indicators', 'continual_improvement',
          'management_review', 'meetings', 'monthly_reports',
          'iqc', 'eqa', 'verification_validation', 'measurement_uncertainty',
          'poct', 'blood_bank_handover',
          'documents.records', 'documents.masterlist', 'documents.archive', 'documents.workflow',
          'personnel.register', 'personnel.training', 'personnel.orientation', 'personnel.authorizations',
          'equipment.register', 'equipment.maintenance', 'equipment.verification',
          'supplier_inventory.stock', 'supplier_inventory.suppliers', 'supplier_inventory.storage',
          'process_management.receipt', 'process_management.directory', 'process_management.intervals',
          'process_management.critical', 'process_management.rejections', 'process_management.reviews',
          'information_management.assets', 'information_management.access', 'information_management.security',
          'information_management.change', 'information_management.reviews',
          // What the laboratory has communicated, and to whom, is part of what
          // an audit reads. View only: an auditor does not send the memos.
          'information_management.communication_log',
          'monitoring.readings', 'monitoring.reports',
          'facilities_safety.incidents', 'facilities_safety.equipment', 'facilities_safety.inspections',
          'facilities_safety.waste',
          'organisation.structure', 'organisation.quality_config', 'organisation.records_review',
          'organisation.licences',
          'records_reports.generate', 'records_reports.audit', 'records_reports.retention',
          'system_audit.trail', 'system_audit.flags', 'system_audit.checks',
        ],
      },

      // POCT oversight. Deliberately holds NO rights over the personnel
      // register: the previous default let a POCT Officer edit any member of
      // staff's record, which their role never required.
      // POCT oversight, and only that. Point-of-care devices, operator
      // authorisations, QC and EQA all live inside the POCT module, so the
      // laboratory-wide equivalents — the bench IQC and EQA registers, lab
      // equipment training, the personnel training register — are not this
      // role's concern and are not granted. It also holds no right over the
      // personnel register, which the previous default let it edit outright.
      'POCT Officer': {
        full: ['poct'],
        manage: ['nc_capa', 'actions'],
        contribute: ['equipment.maintenance', 'monitoring.readings'],
        view: [
          'equipment.register', 'supplier_inventory.stock', 'iqc', 'eqa',
          'documents.records', 'notifications.calendar',
        ],
      },
    };

    // ---- The blood bank is a unit like any other ---------------------------
    // It used to be a specialist post on a much narrower profile: full rights
    // over the handover register and little else. So the person running the
    // blood bank could not do for their unit what every other unit supervisor
    // does for theirs — no bench schedule, no controls, no training register,
    // no equipment.
    //
    // The profile is therefore the unit supervisor's own, copied whole, with
    // one addition: the blood registers — units on the shelf, the handover,
    // the donation campaigns, the transfusion adverse events, the discards —
    // held outright, because that is the part of the job nobody else does.
    //
    // Copied rather than written out again so the two cannot drift: whatever
    // is granted to a unit supervisor tomorrow reaches the blood bank too.
    {
      const unitSupervisor = ROLE_ACCESS['Unit Supervisor'];
      const copy: Partial<Record<AccessLevel, string[]>> = {};
      for (const [level, keys] of Object.entries(unitSupervisor) as [AccessLevel, string[]][]) {
        copy[level] = [...keys];
      }
      copy.full = [...(copy.full ?? []), 'blood_bank_handover'];
      ROLE_ACCESS['Blood Bank Unit Supervisor'] = copy;
    }

    // ---- Who may perform which tier of routine work ------------------------
    // The recurring work of a unit is not one job. Charting a fridge and
    // decontaminating a bench are done by whoever is on duty. Running and
    // accepting an IQC batch, or a technical service on an analyser, is
    // registered scientific work. Reviewing and signing off the unit's
    // programme is the supervisor's.
    //
    // Stated here in one table for the same reason the dashboard is: "who is
    // competent to do what" is a decision a laboratory should be able to read
    // in one place and change deliberately. Each entry is the DEFAULT — the
    // Access Control screen carries these three features like any other, so a
    // laboratory that trains its technicians on the analysers grants them the
    // technical tier there without touching this file.
    //
    // The general tier is in the baseline above and so is not repeated.
    const ROUTINE_TECHNICAL_ROLES = [
      'Medical Laboratory Scientist', 'Unit Supervisor', 'Blood Bank Unit Supervisor', 'POCT Officer',
      'Safety Manager', 'Quality Team Member', 'Quality Manager', 'Laboratory Manager',
      'Deputy Laboratory Manager',
    ];
    const ROUTINE_SUPERVISORY_ROLES = [
      'Unit Supervisor', 'Blood Bank Unit Supervisor', 'Safety Manager', 'Quality Manager', 'Laboratory Manager',
      'Deputy Laboratory Manager',
    ];
    // Reading what the whole unit was due to do, and what was actually done.
    // Auditing the programme is not performing it, so the Internal Auditor is
    // here and in neither list above.
    const ROUTINE_OVERSIGHT_ROLES = [
      'Unit Supervisor', 'Blood Bank Unit Supervisor', 'Safety Manager', 'Quality Team Member',
      'Quality Manager', 'Laboratory Manager', 'Deputy Laboratory Manager', 'Internal Auditor',
    ];
    const addRoutine = (roleNames: string[], key: string, level: AccessLevel) => {
      for (const roleName of roleNames) {
        const role = ROLE_ACCESS[roleName];
        if (!role) continue;
        role[level] = [...(role[level] ?? []), key];
      }
    };
    addRoutine(ROUTINE_TECHNICAL_ROLES, 'routine_work.technical', 'contribute');
    addRoutine(ROUTINE_SUPERVISORY_ROLES, 'routine_work.supervisory', 'contribute');
    addRoutine(ROUTINE_OVERSIGHT_ROLES, 'routine_work.oversight', 'view');

    // ---- Who sees the Main Dashboard ---------------------------------------
    // The Main Dashboard answers a management question — how is the laboratory
    // doing — from figures drawn across every module. It belongs to the people
    // accountable for that answer and to nobody else; everyone else's own day
    // is in My Portal, which the baseline above grants to the whole laboratory.
    //
    // The list is here, in one place, rather than a line buried in four role
    // blocks, so "who can see the laboratory's overview" stays a single visible
    // decision. The System Administrator holds everything and is not listed.
    const MAIN_DASHBOARD_ROLES = [
      'Laboratory Manager', 'Deputy Laboratory Manager', 'Quality Manager', 'Unit Supervisor', 'Blood Bank Unit Supervisor',
    ];
    for (const roleName of MAIN_DASHBOARD_ROLES) {
      const role = ROLE_ACCESS[roleName];
      if (role) role.view = [...(role.view ?? []), 'dashboard'];
    }

    // ---- Who runs the analyser interfaces ----------------------------------
    // Carrying a patient result from an analyser into a hospital system is an
    // engineering job with a clinical consequence, and the rights split along
    // that line rather than by seniority:
    //
    //   LOOKING is operational. A unit head or a scientist watching a sample
    //   run has to be able to answer "did it transmit?" without asking
    //   anybody, so the overview, the message explorer and the diagnostics are
    //   granted widely and change nothing.
    //
    //   CONFIGURING is not. Scanning the hospital's network, pointing an
    //   interface somewhere new, replaying a clinical result into a hospital
    //   system and rolling a configuration back belong to the posts
    //   accountable for the laboratory's data, and are withheld from everyone
    //   else whatever level they otherwise work at.
    //
    //   APPROVING AND ACTIVATING is a third thing again, and sits at Full:
    //   one person signs that the interface is correct, and activation is the
    //   moment it starts carrying results. The System Administrator holds
    //   everything and is not listed.
    const MIDDLEWARE_ACCESS: Array<[string, Partial<Record<AccessLevel, string[]>>]> = [
      ['Laboratory Manager', {
        full: ['analyser_middleware.configuration', 'analyser_middleware.dennis', 'analyser_middleware.audit',
          'analyser_middleware.result_filler'],
        manage: ['analyser_middleware.queues', 'analyser_middleware.reports'],
        contribute: ['analyser_middleware.discovery', 'analyser_middleware.diagnostics'],
        view: ['analyser_middleware.overview'],
      }],
      ['Deputy Laboratory Manager', {
        full: ['analyser_middleware.configuration', 'analyser_middleware.dennis'],
        manage: ['analyser_middleware.queues', 'analyser_middleware.result_filler', 'analyser_middleware.reports'],
        contribute: ['analyser_middleware.discovery', 'analyser_middleware.diagnostics'],
        view: ['analyser_middleware.overview', 'analyser_middleware.audit'],
      }],
      // The post that actually sets the interfaces up. Configures and runs
      // them, and stops short of approving its own work.
      ['Data Officer', {
        manage: ['analyser_middleware.configuration', 'analyser_middleware.queues', 'analyser_middleware.dennis',
          'analyser_middleware.result_filler', 'analyser_middleware.reports'],
        contribute: ['analyser_middleware.discovery', 'analyser_middleware.diagnostics'],
        view: ['analyser_middleware.overview', 'analyser_middleware.audit'],
      }],
      // Audits the interfaces, operates none of them.
      ['Quality Manager', {
        manage: ['analyser_middleware.reports'],
        view: ['analyser_middleware.overview', 'analyser_middleware.diagnostics', 'analyser_middleware.audit',
          'analyser_middleware.dennis', 'analyser_middleware.result_filler'],
      }],
      ['Internal Auditor', {
        view: ['analyser_middleware.overview', 'analyser_middleware.audit', 'analyser_middleware.result_filler',
          'analyser_middleware.reports'],
      }],
      // The bench, answering "did it transmit?" for itself.
      ['Unit Supervisor', {
        contribute: ['analyser_middleware.diagnostics'],
        view: ['analyser_middleware.overview', 'analyser_middleware.dennis', 'analyser_middleware.result_filler',
          'analyser_middleware.reports'],
      }],
      ['Blood Bank Unit Supervisor', {
        contribute: ['analyser_middleware.diagnostics'],
        view: ['analyser_middleware.overview', 'analyser_middleware.dennis', 'analyser_middleware.result_filler',
          'analyser_middleware.reports'],
      }],
      ['Medical Laboratory Scientist', {
        view: ['analyser_middleware.overview', 'analyser_middleware.diagnostics', 'analyser_middleware.result_filler',
          'analyser_middleware.reports'],
      }],
    ];
    for (const [roleName, levels] of MIDDLEWARE_ACCESS) {
      const role = ROLE_ACCESS[roleName];
      if (!role) continue;
      for (const [level, keys] of Object.entries(levels) as [AccessLevel, string[]][]) {
        role[level] = [...(role[level] ?? []), ...keys];
      }
    }

    // Fold the shared baseline into every role without overwriting a role's own,
    // higher, level for the same key.
    const LEVEL_RANK: Record<AccessLevel, number> = { none: 0, view: 1, contribute: 2, manage: 3, full: 4 };
    const effectiveLevels: Record<string, Record<string, AccessLevel>> = {};
    for (const [roleName, byLevel] of Object.entries(ROLE_ACCESS)) {
      const flat: Record<string, AccessLevel> = {};
      const apply = (source: Partial<Record<AccessLevel, string[]>>) => {
        for (const [level, keys] of Object.entries(source) as [AccessLevel, string[]][]) {
          for (const k of keys) {
            if (!flat[k] || LEVEL_RANK[level] > LEVEL_RANK[flat[k]]) flat[k] = level;
          }
        }
      };
      apply(EVERYONE);
      apply(byLevel);
      effectiveLevels[roleName] = flat;
    }

    const adminRole = db.prepare('SELECT id FROM roles WHERE name = ?').get('System Administrator') as { id: number };
    const allPermissions = db.prepare('SELECT id, module_key, action FROM permissions').all() as { id: number; module_key: string; action: string }[];

    // The administrator holds everything, module and feature alike.
    for (const permission of allPermissions) {
      db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id, allowed, source) VALUES (?, ?, 1, ?)').run(adminRole.id, permission.id, 'Role default');
    }

    // ── How defaults reach a laboratory that is already running ──────────────
    // Two rules pull in opposite directions and both matter:
    //
    //   • A permission an administrator revoked must stay revoked. Re-applying
    //     defaults on every restart silently undid their decision.
    //   • A default we later find to be WRONG — a Technician holding create on
    //     the equipment register, a POCT Officer able to edit any staff record
    //     — must actually reach the installations running it. Never overwriting
    //     means a security correction ships to new databases only.
    //
    // The version marker settles it: when ROLE_DEFAULTS_VERSION changes, the
    // corrected defaults are applied once, authoritatively — granting what the
    // level allows and explicitly denying what it does not. Every restart after
    // that leaves the laboratory's own decisions alone.
    const storedVersion = (db.prepare("SELECT value FROM settings WHERE key = 'roleDefaultsVersion'").get() as { value: string } | undefined)?.value ?? null;
    const reapply = storedVersion !== ROLE_DEFAULTS_VERSION;

    if (reapply) {
      // Modules that have been split into features carry no grants of their
      // own — their access is derived. Any leftover module-level row is at
      // best ignored and at worst a denial that cascades over every feature
      // inside, so they are cleared out as part of applying the defaults.
      const derivedModules = [...new Set(FEATURES.map(f => f.module))];
      for (const moduleKey of derivedModules) {
        const ids = db.prepare('SELECT id FROM permissions WHERE module_key = ?').all(moduleKey) as { id: number }[];
        for (const { id } of ids) {
          db.prepare('DELETE FROM role_permissions WHERE permission_id = ? AND role_id != ?').run(id, adminRole.id);
        }
      }
    }

    for (const [roleName, levels] of Object.entries(effectiveLevels)) {
      const role = db.prepare('SELECT id FROM roles WHERE name = ?').get(roleName) as { id: number } | undefined;
      if (!role) continue;
      for (const permission of allPermissions) {
        // A module that has been split into features has no grants of its own:
        // its access is derived from those features. Writing a row here would
        // be a denial that cascades over the features and switches the whole
        // module off for the role.
        if (featuresOfModule(permission.module_key).length > 0) continue;
        const level = levels[permission.module_key];
        let allowed = level && LEVEL_ACTIONS[level].includes(permission.action) ? 1 : 0;
        // The reserved areas above: the action is decided by who the profile
        // is, not by the level it happens to sit at.
        if (BULK_IO_ACTIONS.has(permission.action) && reservesBulkIo(permission.module_key)) {
          allowed = BULK_IO_HOLDERS.has(roleName) ? 1 : 0;
        }
        if (permission.module_key === STOCK_CORRECTION_KEY && permission.action === STOCK_CORRECTION_ACTION) {
          allowed = STOCK_CORRECTION_HOLDERS.has(roleName) ? 1 : 0;
        }
        if (reapply) {
          // Write the whole position, allowed AND denied, so a right this role
          // should not hold is actively withdrawn rather than left behind.
          db.prepare('INSERT OR REPLACE INTO role_permissions (role_id, permission_id, allowed, source) VALUES (?, ?, ?, ?)').run(role.id, permission.id, allowed, 'Role default');
        } else if (allowed) {
          db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id, allowed, source) VALUES (?, ?, 1, ?)').run(role.id, permission.id, 'Role default');
        }
      }
    }

    // ========================================================================
    // Positions → access profiles
    // ------------------------------------------------------------------------
    // A position is what the organogram calls the job; a profile is what the
    // software lets that job do. Leaving the two unconnected meant a person's
    // access came from whatever profile happened to be on their login account,
    // which is not a decision anybody made — and the Access Control screen
    // rightly complained that fifteen positions held staff with no mapping.
    //
    // These are the defaults. Only a position that has NO mapping yet is
    // touched, so a laboratory's own choice is never overwritten; matching is
    // on the normalised title, so "INTERNAL AUDITOR", "Internal Auditor" and
    // "internal  auditor" are the same job.
    // ========================================================================
    const POSITION_PROFILE_DEFAULTS: Array<{ match: RegExp; profile: string }> = [
      { match: /^system\s*admin/, profile: 'System Administrator' },
      { match: /^(laboratory|lab)\s*manager$/, profile: 'Laboratory Manager' },
      { match: /^(deputy|dep(t|uty)?\.?)\s*(laboratory|lab)\s*manager$/, profile: 'Deputy Laboratory Manager' },
      { match: /^quality\s*manager$/, profile: 'Quality Manager' },
      { match: /^quality\s*(team\s*member|officer)$/, profile: 'Quality Team Member' },
      { match: /^safety\s*manager$/, profile: 'Safety Manager' },
      { match: /^blood\s*bank/, profile: 'Blood Bank Unit Supervisor' },
      { match: /^data\s*officer$/, profile: 'Data Officer' },
      { match: /^poct/, profile: 'POCT Officer' },
      { match: /^stores?\s*(officer|keeper)$/, profile: 'Stores Officer' },
      { match: /^customer\s*service/, profile: 'Customer Service Officer' },
      { match: /^internal\s*auditor$/, profile: 'Internal Auditor' },
      // Any other "… Unit Supervisor" — or the older "… Unit Head" a register
      // may still carry — runs a unit.
      { match: /(unit\s*(supervisor|head|manager)|section\s*(supervisor|head)|head\s*of\s*unit)$/, profile: 'Unit Supervisor' },
      // Bench grades are NOT in this table any more. A grade is a primary
      // role on the person, not a post on the organogram, so the titles that
      // used to appear here ("Biomedical Scientist", "Technician", "INTERN")
      // no longer exist as positions — the migration converted them.
      { match: /^(secretary|administrative\s*assistant|records\s*clerk)$/, profile: 'Administrative & Support Staff' },
    ];

    {
      const profileIdByName = new Map(
        (db.prepare('SELECT id, name FROM roles').all() as Array<{ id: number; name: string }>)
          .map(r => [r.name.toLowerCase(), r.id]),
      );
      const normalise = (t: string) => t.trim().toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ');
      const unmapped = db.prepare(
        'SELECT id, title FROM positions WHERE access_profile_role_id IS NULL',
      ).all() as Array<{ id: number; title: string }>;
      let mapped = 0;
      for (const position of unmapped) {
        const title = normalise(position.title);
        const rule = POSITION_PROFILE_DEFAULTS.find(r => r.match.test(title));
        if (!rule) continue;
        const profileId = profileIdByName.get(rule.profile.toLowerCase());
        if (!profileId) continue;
        db.prepare('UPDATE positions SET access_profile_role_id = ? WHERE id = ?').run(profileId, position.id);
        mapped++;
      }
      if (mapped > 0) {
        db.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, new_value) VALUES (NULL, ?, ?, ?)')
          .run('position_profiles_seeded', 'positions', JSON.stringify({ mapped }));
        console.log(`[seed] mapped ${mapped} organogram position(s) to an access profile`);
      }
    }

    if (reapply) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('roleDefaultsVersion', ?, CURRENT_TIMESTAMP)").run(ROLE_DEFAULTS_VERSION);
      db.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, entity_id, new_value) VALUES (NULL, ?, ?, ?, ?)')
        .run('role_defaults_applied', 'role_permissions', ROLE_DEFAULTS_VERSION,
          JSON.stringify({ version: ROLE_DEFAULTS_VERSION, previous: storedVersion, roles: Object.keys(effectiveLevels).length }));
      console.log(`[seed] role defaults ${storedVersion ?? '(none)'} -> ${ROLE_DEFAULTS_VERSION} applied`);
    }

    type SeedSection = { title: string; description?: string; questions: Array<{ text: string; guidance?: string; evidence?: string }> };
    const defaultChecklists: Array<{ code: string; name: string; type: string; sections: SeedSection[] }> = [
      { code: 'CHK-GEN', name: 'General Laboratory Assessment Checklist', type: 'general', sections: [
        { title: 'Organisation and management', questions: [
          { text: 'Is there a current organogram with named leadership roles?', evidence: 'Organogram document, position descriptions' },
          { text: 'Are roles, responsibilities, and authorities documented for key positions?', evidence: 'Job descriptions, responsibility matrix' }
        ]},
        { title: 'Quality management system', questions: [
          { text: 'Is there a current quality manual or equivalent QMS reference?', evidence: 'Quality manual record' },
          { text: 'Are management reviews conducted at a defined frequency?', evidence: 'Management review minutes' }
        ]}
      ]},
      { code: 'CHK-SEC', name: 'Sectional Assessment Checklist', type: 'sectional', sections: [
        { title: 'Section staffing and supervision', questions: [
          { text: 'Is the section supervised by a competent staff member?', evidence: 'Supervisor authorisation, competency record' },
          { text: 'Are duty rosters maintained and approved?', evidence: 'Duty roster' }
        ]},
        { title: 'Section quality records', questions: [
          { text: 'Are corrective actions documented for section-level issues?', evidence: 'CAPA records' }
        ]}
      ]},
      { code: 'CHK-HAEM', name: 'Haematology Assessment Checklist', type: 'section_specific', sections: [
        { title: 'IQC for haematology analysers', questions: [
          { text: 'Is daily IQC run on each haematology analyser before patient testing?', evidence: 'IQC log, Levey-Jennings record' },
          { text: 'Are out-of-control IQC results investigated and documented?', evidence: 'IQC nonconformance log' }
        ]},
        { title: 'Sample integrity', questions: [
          { text: 'Are EDTA samples rejected when clotted or inadequate volume?', evidence: 'Sample rejection log' }
        ]}
      ]},
      { code: 'CHK-MICRO', name: 'Microbiology Assessment Checklist', type: 'section_specific', sections: [
        { title: 'Media and reagent control', questions: [
          { text: 'Are culture media QC checks performed before use?', evidence: 'Media QC log' },
          { text: 'Are stains, antisera, and reagents within validity?', evidence: 'Reagent register, expiry log' }
        ]},
        { title: 'Antimicrobial susceptibility testing', questions: [
          { text: 'Are AST QC strains run at the defined frequency?', evidence: 'AST QC log' }
        ]}
      ]},
      { code: 'CHK-BB', name: 'Blood Bank Quality Assessment Checklist', type: 'section_specific', sections: [
        { title: 'Blood unit screening and storage', questions: [
          { text: 'Are all blood units screened for HBsAg, HCV, syphilis, and HIV before issue?', evidence: 'Screening log per unit' },
          { text: 'Are blood storage refrigerator temperatures monitored continuously?', evidence: 'Temperature monitoring records' }
        ]},
        { title: 'Handover and traceability', questions: [
          { text: 'Is a Thursday-to-Thursday handover record maintained?', evidence: 'Handover register' }
        ]}
      ]},
      { code: 'CHK-SAFETY', name: 'Safety Assessment Checklist', type: 'safety', sections: [
        { title: 'PPE and biosafety', questions: [
          { text: 'Is appropriate PPE available and worn during sample handling?', evidence: 'PPE register, observation' },
          { text: 'Are biosafety cabinets serviced and certified within the validity period?', evidence: 'BSC certificate' }
        ]},
        { title: 'Incident reporting', questions: [
          { text: 'Are safety incidents reported and investigated promptly?', evidence: 'Incident register, CAPA' }
        ]}
      ]},
      { code: 'CHK-DOC', name: 'Document Control Assessment Checklist', type: 'document_control', sections: [
        { title: 'Document master list', questions: [
          { text: 'Is there a current document master list of controlled SOPs and policies?', evidence: 'Master list' },
          { text: 'Are document review due dates tracked and acted upon?', evidence: 'Document review register' }
        ]},
        { title: 'Attestations', questions: [
          { text: 'Do staff attest to reading current versions of relevant SOPs?', evidence: 'Attestation records' }
        ]}
      ]}
    ];

    const insertSection = db.prepare(`INSERT INTO assessment_checklist_sections (checklist_id, section_title, section_description, display_order, is_active, created_by) VALUES (?, ?, ?, ?, 1, NULL)`);
    const insertQuestion = db.prepare(`INSERT INTO assessment_checklist_questions (checklist_id, section_id, question_text, expected_evidence, guidance, response_type, display_order, is_required, is_active, created_by) VALUES (?, ?, ?, ?, ?, 'met_partial_not_met', ?, 0, 1, NULL)`);
    const sectionCountByChecklist = db.prepare('SELECT COUNT(*) AS c FROM assessment_checklist_sections WHERE checklist_id = ?');

    for (const c of defaultChecklists) {
      let row = db.prepare('SELECT id FROM assessment_checklists WHERE checklist_code = ? AND is_default = 1').get(c.code) as { id: number } | undefined;
      if (!row) {
        const r = db.prepare(`INSERT INTO assessment_checklists (checklist_code, checklist_name, checklist_type, description, status, is_default, is_editable, marking_enabled) VALUES (?, ?, ?, ?, 'draft', 1, 1, 0)`)
          .run(c.code, c.name, c.type, 'Default starter checklist. Sections and questions are editable; replace, archive, or delete unused checklists freely.');
        row = { id: Number(r.lastInsertRowid) };
      }
      const existing = sectionCountByChecklist.get(row.id) as { c: number };
      if (existing.c > 0) continue; // already seeded sections — never overwrite editor changes
      let order = 0;
      for (const s of c.sections) {
        const sr = insertSection.run(row.id, s.title, s.description ?? null, order++);
        const sectionId = Number(sr.lastInsertRowid);
        let qOrder = 0;
        for (const q of s.questions) {
          insertQuestion.run(row.id, sectionId, q.text, q.evidence ?? null, q.guidance ?? null, qOrder++);
        }
      }
    }

    // Equipment lifecycle checklist starter questions. Seeded once per type and
    // never overwritten — the laboratory edits, adds to, or retires them freely.
    const equipmentChecklists: Array<{ type: string; prompts: string[] }> = [
      { type: 'verification_validation', prompts: [
        'Has validation information been obtained from the manufacturer as part of the verification?',
        'Have performance characteristics been appropriately selected and evaluated as per intended use?',
        'Were the verification studies appropriate and adequate?',
        'Was the analysis of data appropriate for the selected performance characteristics?',
        'Have the verification results and reports been reviewed and approved by an authorised person?',
      ] },
      { type: 'calibration', prompts: [
        'Is routine calibration of laboratory measuring equipment scheduled, at minimum following the manufacturer’s recommendations?',
        'When routine calibration is performed offsite (externally), are there records of verification before use?',
        'Is information on metrological traceability (e.g. reference materials, certified thermometer, tachometer) available?',
        'Is there evidence of review of calibration records by the laboratory before acceptance back into use?',
        'Where traceability using an accredited calibration laboratory is not possible, are certified reference materials, examination/calibration by another procedure, or mutual-consent standards used for in-house calibrations?',
      ] },
    ];
    const equipItemCount = db.prepare('SELECT COUNT(*) AS c FROM equipment_checklist_items WHERE checklist_type = ?');
    const insertEquipItem = db.prepare('INSERT INTO equipment_checklist_items (checklist_type, prompt, sort_order, is_active, created_by) VALUES (?, ?, ?, 1, NULL)');
    for (const c of equipmentChecklists) {
      if ((equipItemCount.get(c.type) as { c: number }).c > 0) continue; // already seeded — keep editor changes
      c.prompts.forEach((p, i) => insertEquipItem.run(c.type, p, i));
    }

    const defaultTemplates: Array<{ code: string; name: string; type: string; module: string; format: string; description: string }> = [
      { code: 'RPTT-NCCAPA-OPEN', name: 'Open NC/CAPA register', type: 'register', module: 'nc_capa', format: 'csv', description: 'Open NC events list for the period.' },
      { code: 'RPTT-COMPLAINTS-PERIOD', name: 'Complaints in period', type: 'register', module: 'complaints', format: 'html', description: 'Complaints received within the period.' },
      { code: 'RPTT-EQUIP-CAL-DUE', name: 'Equipment calibration register', type: 'register', module: 'equipment', format: 'csv', description: 'Equipment items with calibration data, filterable by status.' },
      { code: 'RPTT-MONITORING-PERIOD', name: 'Monitoring records in period', type: 'list', module: 'monitoring', format: 'csv', description: 'Environmental monitoring records.' },
      { code: 'RPTT-IQC-PERIOD', name: 'IQC results in period', type: 'list', module: 'iqc', format: 'csv', description: 'IQC results filterable by status.' },
      { code: 'RPTT-EQA-PERIOD', name: 'EQA events in period', type: 'list', module: 'eqa', format: 'html', description: 'EQA events received or due in the period.' },
      { code: 'RPTT-BB-HANDOVERS', name: 'Blood bank handovers register', type: 'register', module: 'blood_bank_handover', format: 'csv', description: 'Blood bank handover records.' },
      { code: 'RPTT-ASSESSMENTS-LIST', name: 'Assessment programmes register', type: 'register', module: 'assessments', format: 'html', description: 'Assessment programmes filterable by status.' },
      { code: 'RPTT-QI-RESULTS', name: 'Quality indicator results', type: 'list', module: 'quality_indicators', format: 'csv', description: 'Quality indicator results across indicators.' },
      { code: 'RPTT-POCT-QC', name: 'POCT QC results', type: 'list', module: 'poct', format: 'csv', description: 'POCT QC results filterable by status.' },
      { code: 'RPTT-CUSTOMER-FEEDBACK', name: 'Customer feedback register', type: 'register', module: 'customer_focus', format: 'html', description: 'Customer feedback filterable by urgency/status.' },
      { code: 'RPTT-NOTIFICATIONS', name: 'Notifications register', type: 'list', module: 'notifications', format: 'csv', description: 'Notifications filterable by status/severity.' }
    ];
    for (const t of defaultTemplates) {
      const existing = db.prepare('SELECT id FROM report_templates WHERE template_code = ?').get(t.code);
      if (!existing) {
        db.prepare(`INSERT INTO report_templates (template_code, template_name, template_type, module_key, description, output_format, is_active, created_by) VALUES (?, ?, ?, ?, ?, ?, 1, NULL)`).run(t.code, t.name, t.type, t.module, t.description, t.format);
      }
    }
  });
  tx();
}

export function setupInitialSystem(input: { facilityName: string; shortName?: string; username: string; password: string; fullName: string }) {
  seedDefaults();
  const db = getDb();
  const exists = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
  if (exists.count > 0) throw new Error('Initial setup has already been completed.');
  const adminRole = db.prepare('SELECT id FROM roles WHERE name = ?').get('System Administrator') as { id: number };
  const hash = bcrypt.hashSync(input.password, 12);
  const tx = db.transaction(() => {
    db.prepare('INSERT INTO users (username, password_hash, full_name, role_id) VALUES (?, ?, ?, ?)').run(input.username, hash, input.fullName, adminRole.id);
    db.prepare('INSERT OR REPLACE INTO laboratory_profile (id, facility_name, short_name, host_mode, host_api_port) VALUES (1, ?, ?, 1, ?)').run(input.facilityName, input.shortName ?? 'SECH Laboratory', Number(process.env.API_PORT ?? 4317));
    db.prepare("UPDATE settings SET value = 'true', updated_at = CURRENT_TIMESTAMP WHERE key = 'setupComplete'").run();
    db.prepare('INSERT INTO audit_logs (actor_user_id, action, entity, entity_id, new_value) VALUES (NULL, ?, ?, ?, ?)').run('initial_setup', 'setup', '1', JSON.stringify({ facilityName: input.facilityName, username: input.username }));
  });
  tx();
}
