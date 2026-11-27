export type ModuleDefinition = {
  key: string;
  label: string;
  path: string;
  protected?: boolean;
  placeholder?: boolean;
};

export const MODULES: ModuleDefinition[] = [
  { key: 'home', label: 'Home', path: '/home', protected: true },
  { key: 'dashboard', label: 'Main Dashboard', path: '/dashboard', protected: true },
  // My Portal — the member of staff's own workspace. It sits directly below
  // the Main Dashboard because for most of the laboratory it IS the dashboard:
  // the Main Dashboard is management's view of the whole laboratory, and this
  // is one person's view of their own working file and everything they owe.
  { key: 'staff_portal', label: 'My Portal', path: '/my-portal', protected: true },
  // Routine Work — the recurring bench work (environmental charting,
  // decontamination, equipment care, IQC) that staff perform from inside their
  // portal. It is a module so that it can be switched off for a laboratory and
  // so its tiers are permissions like everything else, but it is deliberately
  // absent from NAV_SECTIONS: it has no workspace of its own, and its path
  // points at the portal face where the work is actually done.
  { key: 'routine_work', label: 'Routine Work', path: '/my-portal', protected: true },
  { key: 'documents', label: 'Documents & Records', path: '/documents', protected: true },
  { key: 'dennis', label: 'Dennis', path: '/dennis', protected: true },
  { key: 'organisation', label: 'Organisation & Leadership', path: '/organisation', protected: true },
  { key: 'personnel', label: 'Personnel Management', path: '/personnel', protected: true },
  { key: 'actions', label: 'Action Tracker', path: '/actions', protected: true },
  // Nonconforming Event Management — one workspace whose Nonconformities,
  // Incidents/Adverse Events and CAPA submodules are top-level tabs. It lands
  // on the Nonconformities tab.
  { key: 'nc_capa', label: 'Nonconforming Events & CAPA', path: '/nonconformities' },
  { key: 'complaints', label: 'Complaints Register', path: '/complaints' },
  { key: 'risks', label: 'Risk Register', path: '/risks' },
  { key: 'customer_focus', label: 'Customer Focus', path: '/customer-focus' },
  { key: 'equipment', label: 'Equipment Management', path: '/equipment' },
  { key: 'assessments', label: 'Internal Assessments', path: '/assessments' },
  { key: 'supplier_inventory', label: 'Supplier & Inventory Management', path: '/supplier-inventory' },
  { key: 'process_management', label: 'Process Management', path: '/process-management' },
  { key: 'information_management', label: 'Information Management', path: '/information-management' },
  // Analyser Transmission & Middleware — the engine that carries results from
  // the analysers to SECHLIMS and to whichever information systems a facility
  // runs. It sits under Information Management because it is the laboratory's
  // interface layer, and it is a module of its own because activating an
  // interface that carries patient results is not the same decision as reading
  // the asset register.
  { key: 'analyser_middleware', label: 'Analyser Transmission & Middleware', path: '/analyser-middleware' },
  { key: 'continual_improvement', label: 'Continual Improvement', path: '/continual-improvement' },
  { key: 'meetings', label: 'Meetings & Minutes', path: '/meetings' },
  { key: 'management_review', label: 'Management Review', path: '/management-review' },
  { key: 'quality_indicators', label: 'Quality Indicators', path: '/quality-indicators' },
  { key: 'facilities_safety', label: 'Facilities & Safety', path: '/facilities-safety' },
  { key: 'monitoring', label: 'Environmental Monitoring', path: '/monitoring' },
  { key: 'iqc', label: 'IQC Management', path: '/iqc' },
  { key: 'eqa', label: 'EQA Management', path: '/eqa' },
  { key: 'verification_validation', label: 'Method & Equipment Verification', path: '/verification-validation' },
  { key: 'measurement_uncertainty', label: 'Measurement Uncertainty', path: '/measurement-uncertainty' },
  { key: 'poct', label: 'POCT Oversight', path: '/poct' },
  { key: 'blood_bank_handover', label: 'Blood Bank Handover', path: '/blood-bank-handover' },
  { key: 'monthly_reports', label: 'Monthly Reports & LHIMS Archive', path: '/monthly-reports' },
  { key: 'records_reports', label: 'Records, Reports & Evidence', path: '/records-reports' },
  { key: 'notifications', label: 'Notifications & Review Calendar', path: '/notifications' },
  // System Audit — the laboratory's own watchtower over the software. Every
  // action recorded, everything that was due and not done flagged, and every
  // flag a link to the record it is about.
  { key: 'system_audit', label: 'System Audit', path: '/system-audit' },
  { key: 'settings', label: 'Settings', path: '/settings', protected: true }
];

// `import` is deliberately separate from `create`. Adding one maintenance job
// is the daily work of the bench; loading a spreadsheet of them writes over the
// register in one action, and belongs with `export` — with whoever is trusted
// to move the laboratory's data in bulk — not with everybody who may make an
// entry.
export const PERMISSION_ACTIONS = ['view', 'create', 'edit', 'void_archive', 'export', 'import', 'print', 'approve'] as const;
export const PERMISSION_SOURCES = ['Role default', 'Position default', 'Section scope', 'Technical authorization', 'Manual override', 'Denied override'] as const;
export const TECHNICAL_AUTHORIZATION_LEVELS = ['View only', 'Perform', 'Review', 'Verify', 'Approve', 'Supervise', 'Train others'] as const;

/**
 * An appointed post — the manager, his deputy, the officers, the supervisors —
 * as opposed to a bench grade people are graded into. Appointed posts are the
 * ones the organogram draws at the top, the leadership list names, and the
 * deputisation register covers. A laboratory can change any position's kind in
 * Settings; this is only what a title suggests when one is first created.
 */
export const OFFICE_TITLE_WORDS =
  /\b(manager|supervisor|officer|head|director|auditor|co-?ordinator|coordinator|administrator|in[\s-]?charge|incharge|superintendent)\b/;

/**
 * Grades that happen to contain an office word.
 *
 * A house officer is a grade, not an office, and the word inside the title
 * says otherwise. Everything else is decided by the office word, because the
 * office word is the post and whatever stands beside it is the DISCIPLINE —
 * which is the whole reason this used to get "Reception and Phlebotomy Unit
 * Supervisor" wrong. The grade test ran first and matched "phlebotom" in the
 * unit's name, so the laboratory's newest supervising post was filed as a
 * bench grade, never appeared among the appointed posts, and could not be
 * named as a unit's supervisor. "Internal Auditor" failed the same way, on
 * "intern".
 */
const GRADE_DESPITE_OFFICE_WORD = /\b(house\s*officer|houseman|medical\s*student|national\s*service)\b/;

const GRADE_TITLE_WORDS =
  /\b(scientist|technician|technologist|assistant|intern|student|trainee|phlebotomist|attendant|orderly|aide|porter|cleaner)\b/;

export function isCorePositionTitle(title: string): boolean {
  const t = String(title ?? '').toLowerCase();
  // An office word wins over a grade word, because the grade word is nearly
  // always the unit or discipline the post is over rather than the post.
  if (GRADE_DESPITE_OFFICE_WORD.test(t)) return false;
  if (OFFICE_TITLE_WORDS.test(t)) return true;
  return false;
}

/** Does this title read as a bench grade rather than a post? */
export function isGradeTitle(title: string): boolean {
  const t = String(title ?? '').toLowerCase();
  if (GRADE_DESPITE_OFFICE_WORD.test(t)) return true;
  if (OFFICE_TITLE_WORDS.test(t)) return false;
  return GRADE_TITLE_WORDS.test(t);
}

/**
 * The posts a laboratory starts with.
 *
 * Bench grades are deliberately absent. "Biomedical Scientist" and
 * "Technician" used to be seeded here, which is how a grade ended up on the
 * organogram beside the Quality Manager and how one person could be a
 * scientist by designation and a technician by position. A grade is a PRIMARY
 * ROLE on the person (see shared/constants/roles.ts); a position is a post
 * somebody is appointed to.
 */
export const DEFAULT_POSITIONS = [
  'Laboratory Manager', 'Deputy Laboratory Manager', 'Quality Manager', 'Quality Team Member', 'Secretary', 'Safety Manager',
  'Blood Bank Unit Supervisor', 'Microbiology Unit Supervisor', 'Biochemistry Unit Supervisor', 'Haematology Unit Supervisor',
  'Stores Officer', 'Customer Service Officer', 'POCT Officer',
  'System Administrator', 'Data Officer'
];
