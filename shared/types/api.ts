// The .js extension is required, and is not a mistake: tsconfig.electron.json
// compiles shared/ with moduleResolution NodeNext, which rejects an extensionless
// relative import. `shared/constants/configLists.ts` already imports this way.
// The root tsconfig uses bundler resolution and accepts either, which is why an
// extensionless import passed `tsc --noEmit` and `vite build` and only failed in
// the Electron pass — the one step that runs last.
import type { TrainingRecordEntry } from '../constants/training.js';

/** What a person's whole training file adds up to. See constants/training.ts. */
export type TrainingRecordSummary = {
  total: number; thisYear: number; hours: number; hoursThisYear: number;
  withoutHours: number; external: number; onEquipment: number;
  awaitingVerification: number; effectivenessOutstanding: number;
};
export type { TrainingRecordEntry };

export type SetupStatus = { setupComplete: boolean; adminExists: boolean; hostMode: boolean };
export type AppMode = 'local' | 'hybrid';
export type SystemConnectivity = {
  mode: AppMode;
  modeSource: 'override' | 'default';
  envDefaultMode: AppMode;
  api: { host: string; port: number; publicUrl: string | null };
  lanExposed: boolean;
  /** Whether other devices may reach this host, and whether that is settable here. */
  lan: {
    exposed: boolean;
    /** What the laboratory has chosen; null when it has never been asked. */
    choice: boolean | null;
    /** Set in the environment, so the screen must not offer a switch. */
    lockedToEnvironment: boolean;
    configuredPort: number;
    /** The host ended up on a different port from the configured one. */
    portMoved: boolean;
  };
  lanReady: boolean;
  lanUrls: string[];
  /** Every address this machine has, and whether the host answers on it. */
  hostAddresses?: Array<{ label: string; url: string; reachable: boolean }>;
  /** The port as a thing the laboratory owns, not only the machine it runs on. */
  /** The file this host reads its address and port from, before anything else starts. */
  settingsFile?: { path: string; source: 'file' | 'environment'; problem: string | null };
  portSetting?: {
    /** What it asked for when it started. */
    asked: number;
    /** What it will ask for next time, once a new choice is saved. */
    next: number;
    bound: number; chosen: number | null;
    lockedToEnvironment: boolean; envDefault: number;
  };
  /** Whether anybody other than this computer can open the laboratory. */
  reach: {
    reachable: boolean;
    route: 'tailscale' | 'lan' | 'none';
    advice: string | null;
    url: string | null;
    tailscale: {
      installed: boolean; running: boolean; serving: boolean;
      dnsName: string | null; ip: string | null; error: string | null;
    };
  };
  /** Every address this machine actually has, classified. */
  interfaces?: Array<{
    name: string; address: string; family: 'IPv4' | 'IPv6'; netmask: string;
    kind: 'lan' | 'remote' | 'hotspot' | 'loopback' | 'other'; note: string | null;
  }>;
  /** The addresses as the laboratory has chosen to present them. */
  addressBook?: Array<{
    address: string; label: string; adapter: string; kind: string; note: string | null;
    url: string; reachable: boolean; hidden: boolean; primary: boolean; manual: boolean;
  }>;
  /** Everything an administrator may set about how this host is reached. */
  advanced?: {
    host: string;
    extraPorts: number[];
    publishedAddress: string;
    tls: { enabled: boolean; certFile: string; keyFile: string };
    addresses: Array<{ address: string; label?: string; hidden?: boolean; primary?: boolean; manual?: boolean }>;
  };
  /** Set when the chosen address no longer exists and the host bound everything instead. */
  bindFellBackFrom?: string | null;
  firewall?: {
    supported: boolean;
    portAllowed: boolean | null;
    ruleName: string | null;
    profiles: Array<{ name: string; category: string; public: boolean }>;
    elevated: boolean | null;
    note: string | null;
  };
  /** Devices that have actually reached this host since it started. */
  visitors?: Array<{ address: string; at: string; agent: string | null }>;
  database: { driver: 'sqlite' | 'postgres' };
  sync: { enabled: boolean; status: 'planned' | 'active' | 'disabled' };
  generatedAt: string;
};

/** One layer of the connectivity diagnosis. */
export type ConnectivityFinding = {
  key: string; label: string;
  status: 'ok' | 'warn' | 'fail' | 'info';
  detail: string; fix: string | null;
};
export type SyncStatus = {
  enabled: boolean;
  state: 'disabled' | 'idle' | 'syncing' | 'error';
  nodeId: string | null;
  cloudConfigured: boolean;
  pendingOutbox: number;
  lastSyncAt: string | null;
  lastError: string | null;
  message: string;
};
export type SyncResult = {
  ok: boolean;
  skipped: boolean;
  pushed: number;
  pulled: number;
  message: string;
};
export type RemoteCloudUser = {
  id: number;
  staff_id: number;
  email: string;
  full_name: string | null;
  role: string | null;
  status: string;
  last_login_at: string | null;
};
// isAdministrator reserves the few capabilities the permission matrix does not
// grant — correcting or removing a control run that has already been acted on.
// The client hides those controls; the server refuses them either way.
export type ApiUser = { id: number; username: string; fullName: string; roleId: number; roleName?: string; isAdministrator?: boolean; staffId?: number | null; staffName?: string | null; isActive: boolean; mustChangePassword?: boolean };
/**
 * A user's effective permissions: module key → the actions they may take.
 * A module that is absent may not be viewed, so the client hides it entirely.
 */
export type PermissionMap = Record<string, string[]>;

/**
 * A unit somebody runs today — as its substantive head, or standing in for
 * one. It travels with the permission map because the work of running a unit
 * (its bench schedule, its controls) is allowed for that unit and no other.
 */
export type LedUnit = { id: number; name: string; acting: boolean };
export type SystemModule = { id: number; key: string; label: string; path: string; enabled: boolean; alertsPaused: boolean };
export type Position = { id: number; title: string; description?: string; reportsToPositionId?: number | null; isActive: boolean; isCore?: number; archivedAt?: string | null; accessProfileId?: number | null; accessProfileName?: string | null; supervisesSectionId?: number | null };

/**
 * A row in `roles`, in one of its two kinds.
 *
 * `primary` classifies a person — their grade, which is also their
 * designation. `position` backs an appointment and is reached by mapping an
 * organogram position to it; it is never offered as somebody's grade.
 */
export type RoleKind = 'primary' | 'position';
export type Role = { id: number; name: string; description?: string | null; kind: RoleKind; isSystem?: number; isAdministrator?: number };

/** Every unit one person belongs to, plus any they have been let into. */
export type StaffUnits = {
  clinical: { id: number; name: string } | null;
  additional: Array<{ id: number; name: string; kind: 'clinical' | 'administrative'; role: string; source: string; isPseudo: number }>;
  grants: Array<{ id: number; sectionId: number; sectionName: string; level: string; expiresAt: string | null; reason: string | null }>;
};

/** Permission for somebody to work in a unit that is not theirs. */
export type UnitGrant = {
  id: number; staffId: number; staffName: string;
  sectionId: number; sectionName: string; unitKind: 'clinical' | 'administrative';
  homeUnitName: string | null; level: string; reason: string | null;
  startsAt: string; expiresAt: string | null; isActive: number; createdAt: string; grantedBy: string | null;
};

/**
 * ACCESS CONTROL — one model, two layers.
 *
 * An access profile is the single cohort decision: every user resolves to
 * exactly one, so two cohorts can never contradict each other. An organogram
 * position may be mapped to a profile, and when it is, that mapping is what
 * applies to the people holding the position.
 */
export type AccessProfile = { id: number; name: string; description?: string | null; isAdministrator?: number; accountCount: number };

export type AccessProfilePosition = { id: number; title: string; isActive: number; accessProfileId: number | null; accessProfileName: string | null; holderCount: number };

export type AccessCatalogue = {
  profiles: AccessProfile[];
  positions: AccessProfilePosition[];
  /** profileId → area key → the actions that profile allows. */
  roles: Record<string, Record<string, string[]>>;
  /** userId → area key → the actions the individual override allows. */
  users: Record<string, Record<string, string[]>>;
  userOverrideKeys: { userId: number; permKey: string }[];
};

export type AreaExplanation = {
  permKey: string;
  profileLevel: string;
  overrideLevel: string | null;
  effectiveLevel: string;
  actions: string[];
  source: string;
};

export type EffectiveAccess = {
  user: { id: number; username: string; fullName: string; roleId: number; isActive: number };
  profile: { id: number; name: string } | null;
  via: 'position' | 'account' | 'acting' | null;
  positionTitle: string | null;
  areas: AreaExplanation[];
};
/**
 * A member of laboratory personnel.
 *
 * `isActive` is 0/1 rather than a boolean because SQLite has no boolean and the
 * API passes the column straight through. It was typed `boolean` here, which
 * compiled `isActive === false` happily while matching nothing at runtime — a
 * retired person then kept every action a serving one has. Test it for truth.
 */
export type Staff = { id: number; employeeNo?: string; fullName: string; email?: string; phone?: string; isActive: 0 | 1; sectionId?: number | null; sectionName?: string | null; unitKind?: 'clinical' | 'administrative' | null; primaryRoleId?: number | null; primaryRole?: string | null; primaryPosition?: string | null; userId?: number | null; username?: string | null; roleName?: string | null; userActive?: number | null;
  surname?: string; middleName?: string; firstName?: string; initials?: string;
  dateOfBirth?: string; gender?: string; designation?: string; jobTitle?: string;
  professionalRegulator?: string; professionalLicence?: string; licenceExpiryDate?: string;
  qualifications?: string; unit?: string; personnelCategory?: string; appointmentType?: string;
  /** A placement's end date, and the day the laboratory was warned it had run out. */
  placementEndDate?: string | null; placementNoticeAt?: string | null;
  appointmentDate?: string; nationalIdType?: string; nationalIdNumber?: string;
  emergencyContact?: string; staffFileLocation?: string;
  cadre?: string; professionalRank?: string; availabilityStatus?: string;
  // Present only for somebody who has left: why, when, and any note.
  exitReason?: string | null; exitDate?: string | null; exitNotes?: string | null; exitRecordedAt?: string | null };
export type ProfessionalRank = { id: number; name: string; sortOrder: number; isActive: number };
export type OrgTreeNode = {
  key: string; kind: 'position' | 'staff'; positionId?: number; staffId?: number;
  title: string; holderName?: string | null; staffName?: string; vacant?: boolean;
  deputyName?: string | null; actingName?: string | null; nextInCommand?: string | null;
  cadre?: string | null; rank?: string | null; availability?: string | null;
  unitHead?: boolean; roleType: string; isActive: number; children: OrgTreeNode[];
};
export type OrgTree = { roots: OrgTreeNode[] };
/** One person holding a post, as the chart names them. */
export type OrgHolder = { staffId: number; name: string; availability?: string | null; rank?: string | null };
export type OrgChartRole = {
  positionId: number; title: string; holders: OrgHolder[]; deputies: OrgHolder[];
  roleType: 'management' | 'quality' | 'technical' | 'support';
};
export type OrgChartUnit = OrgChartRole & {
  sectionId: number | null; sectionName: string | null;
  cadres: Array<{ label: string; staff: OrgHolder[] }>;
};
/** The laboratory's chart: manager, deputy, appointed officers, units. */
export type OrgChartModel = {
  facility: string;
  manager: OrgChartRole | null;
  deputy: OrgChartRole | null;
  officers: OrgChartRole[];
  units: OrgChartUnit[];
};
export type StaffOrientation = {
  id: number; staff_id: number; staff_name?: string; employee_no?: string | null; section_name?: string | null;
  hire_date?: string; orientation_start?: string;
  orientation_complete: number; welcome_orientation: string; safety_training: string; ethics_training: string;
  lis_training: string; equipment_training: string; sop_review: string; competency_baseline: string;
  department_induction: string; form_completed_date?: string; facilitator_staff_id?: number; facilitator_name?: string;
  staff_sign_off?: string; facilitator_sign_off?: string; status: string; notes?: string; created_at: string; updated_at?: string;
  // Framework-based records carry the framework they were raised against and a
  // snapshotted checklist; legacy records leave these null/absent.
  framework_id?: number | null; framework_code?: string | null; framework_title?: string | null;
  item_count?: number; item_done?: number; item_na?: number;
  items?: StaffOrientationItem[];
};
export type StaffOrientationItem = {
  id: number; orientation_id: number; framework_item_id?: number | null; group_title?: string | null;
  item_text: string; item_description?: string | null; responsible_role?: string | null;
  status: string; completed_at?: string | null; completed_by_staff_id?: number | null; completed_by_name?: string | null;
  remarks?: string | null; display_order: number;
};
export type OrientationFrameworkItem = {
  id: number; framework_id: number; group_title: string; item_text: string; item_description?: string | null;
  responsible_role?: string | null; display_order: number; is_active: number;
};
export type OrientationFramework = {
  id: number; framework_code: string; title: string; applies_to: string;
  department_id?: number | null; section_id?: number | null; department_name?: string | null; section_name?: string | null;
  cadre?: string | null; version_label: string; purpose?: string | null; scope?: string | null;
  validity_months: number; requires_facilitator_sign_off: number; requires_staff_sign_off: number;
  status: string; is_default: number; effective_date?: string | null; next_review_date?: string | null;
  approved_by_staff_id?: number | null; approved_by_name?: string | null; approved_at?: string | null;
  created_at: string; updated_at?: string | null;
  item_count?: number; group_count?: number; record_count?: number; records_raised?: number;
  items?: OrientationFrameworkItem[];
};
export type RegisterImportResult = { ok: boolean; created: number; updated: number; totalRows: number; errors: string[] };
export type TechnicalAuthorizationRow = { id: number; staff_id?: number | null; position_id?: number | null; module_key: string; section_id?: number | null; level: string; is_active: number; granted_at?: string; expires_at?: string | null; competency_assessment_id?: number | null; staff_name?: string | null; position_title?: string | null; section_name?: string | null };
export type PermissionAuditEntry = { id: number; action: string; entity: string; entity_id?: string | null; old_value?: string | null; new_value?: string | null; created_at: string; actor_username?: string | null; actor_name?: string | null };
export type PermissionMatrixData = { permissions: Permission[]; rolePermissions: Array<{ id: number; role_id: number; permission_id: number; allowed: number; source: string }>; positionPermissions: Array<{ id: number; position_id: number; permission_id: number; allowed: number; source: string }>; userOverrides: Array<{ id: number; user_id: number; permission_id: number; allowed: number; source: string; reason?: string }>; technicalAuthorizations: TechnicalAuthorizationRow[]; auditHistory: PermissionAuditEntry[] };
export type StaffProfile = { staff: { id: number; employee_no?: string; full_name: string; email?: string; phone?: string; section_id?: number | null; section_name?: string | null; is_active: number; created_at: string }; positions: Array<{ id: number; position_id: number; title: string; assignment_type: string; is_active: number; reports_to_position_id?: number | null; reports_to_title?: string | null }>; account: { id: number; username: string; is_active: number; role_id: number; role_name: string } | null; authorizations: Array<{ id: number; module_key: string; section_id?: number | null; section_name?: string | null; level: string; is_active: number; expires_at?: string | null; competency_assessment_id?: number | null }>; activity: { documents: number; declarations: number; competency: number; training: number; openActions: number };
  /** Every training record for this person, from whichever module made it. */
  training?: { entries: TrainingRecordEntry[]; summary: TrainingRecordSummary | null } };
export type DashboardSummary = { documents: number; actionsOpen: number; staff: number; modulesEnabled: number; equipmentItems?: number; inventoryItems?: number; monitoringRecords?: number; safetyIncidents?: number; latestBackup?: string | null };
export type QmsSummary = { openNCs: { count: number }; openCAPAs: { count: number }; pendingComplaints: { count: number }; highRisks: { count: number }; myAssignedActions: { count: number }; overdueActions: { count: number } };
export type Permission = { id: number; module_key: string; action: string; label: string };
export type Section = { id: number; name: string; department_id?: number; unitKind?: 'clinical' | 'administrative'; isPseudo?: number;
  /** Does bench work happen here? A reception or phlebotomy unit does not. */
  performsTests?: number;
  /** Is this unit rostered on the monthly reassignment memo? */
  inReassignment?: number };
export type Location = { id: number; name: string; description?: string; is_active?: number };
export type SectionConfigRow = { id: number; name: string; code?: string | null; description?: string | null; serviceSummary?: string | null; operatingHours?: string | null; departmentId?: number | null; departmentName?: string | null; headStaffId?: number | null; headStaffName?: string | null; isActive: number; servicesOffered: number; servicesNotOffered: number; testCount: number; equipmentCount: number; inventoryCount: number; staffCount: number;
  unitKind?: 'clinical' | 'administrative'; isPseudo?: number; serviceModule?: string | null; headPositionId?: number | null; headPositionTitle?: string | null; memberCount?: number;
  performsTests?: number; inReassignment?: number;
  /** The post that supervises this unit today, where one is named. */
  supervisingPostId?: number | null; supervisingPostTitle?: string | null };

/** What an administrative unit does, drawn from the module it belongs to. */
export type UnitModuleServices = {
  module: string | null; label: string | null; headPosition?: string;
  links: Array<{ label: string; path: string }>;
  metrics: Array<{ label: string; value: number }>;
};
export type SectionServiceRow = { id: number; name: string; category?: string | null; is_offered: number; notes?: string | null };
export type SectionTestRow = { id: number; test_code?: string | null; test_name: string; sample_type?: string | null; method_name?: string | null; tat_target_minutes?: number | null; status: string; is_panel?: number; parent_test_id?: number | null; automation?: string | null; equipment_id?: number | null; equipment_name?: string | null };
export type SectionEquipmentRow = { id: number; equipment_number: string; name: string; category?: string | null; equipment_class?: string | null; equipment_category?: string | null; equipment_archetype?: string | null; manufacturer?: string | null; model?: string | null; serial_number?: string | null; status: string };
export type SectionInventoryRow = { id: number; item_code: string; name: string; category?: string | null; quantity: number; unit?: string | null; reorder_level: number; expiry_date?: string | null; status: string };
export type SectionStaffRow = { id: number; full_name: string; employee_no?: string | null; is_active: number };
export type SectionConfigDetail = { section: { id: number; name: string; code?: string | null; description?: string | null; service_summary?: string | null; operating_hours?: string | null; department_id?: number | null; department_name?: string | null; head_staff_id?: number | null; head_staff_name?: string | null; is_active: number;
  unit_kind?: 'clinical' | 'administrative'; is_pseudo?: number; service_module?: string | null;
  performs_tests?: number; in_reassignment?: number; head_position_id?: number | null; head_position_title?: string | null;
  supervising_post_id?: number | null; supervising_post_title?: string | null }; services: SectionServiceRow[]; tests: SectionTestRow[]; equipment: SectionEquipmentRow[]; inventory: SectionInventoryRow[]; staff: SectionStaffRow[];
  /** People posted here in addition to their own unit. */
  members?: Array<{ id: number; full_name: string; employee_no?: string | null; role: string; source: string; home_unit_name?: string | null }> };
export type Department = { id: number; name: string; is_active?: number };
export type Device = { id: number; device_code: string; name: string; type: string; status: string; paired_user_id?: number | null; last_seen_at?: string | null; created_at: string };
export type NonconformingEvent = { id: number; nc_number: string; event_date: string; time_of_event?: string; detected_by_staff_id?: number; detected_by_name?: string; department_id?: number; section_id?: number; source_module?: string; source_record_id?: string; title: string; description?: string; category?: string; nc_type?: string; nc_type_other?: string; severity?: string; impact_level?: string; immediate_correction?: string; remedial_action?: string; patient_or_service_impact?: string; occurrence_score?: number; severity_score?: number; risk_score?: number; risk_level?: string; investigation_team?: string; root_cause?: string; rca_method?: string; corrective_action?: string; preventive_action?: string; capa_responsible_staff_id?: number; capa_timeline_date?: string; effectiveness_reviewed_by_staff_id?: number; effectiveness_review_date?: string; corrective_effective?: number; effectiveness_comments?: string; approved_by_staff_id?: number; approved_at?: string; approval_comments?: string; status: string; workflow_stage?: string; rca_required?: number; rca_evidence_file_id?: number; risk_assessed_by_staff_id?: number; risk_assessed_at?: string; risk_assessment_notes?: string; rca_completed_at?: string; reviewer_staff_id?: number; reviewed_at?: string; closure_notes?: string; closed_by_staff_id?: number; closed_at?: string; created_by:number; created_at:string; updated_at?:string };
export type CapaRecord = { id:number; capa_number:string; source_module?:string; source_record_id?:string; nc_id?:number; complaint_id?:number; risk_id?:number; title:string; problem_summary?:string; root_cause?:string; corrective_action?:string; preventive_action?:string; responsible_staff_id?:number; due_date?:string; priority:string; status:string; verification_notes?:string; verified_by_staff_id?:number; verified_at?:string; effectiveness_required:number; effectiveness_due_date?:string; effectiveness_review_notes?:string; effectiveness_status?:string; closed_by_staff_id?:number; closed_at?:string; created_by:number; created_at:string; updated_at?:string };
export type ComplaintRecord = { id:number; complaint_number:string; received_date:string; source?:string; complainant_type?:string; complainant_name?:string; contact?:string; department_id?:number; section_id?:number; category?:string; title:string; description?:string; assigned_to_staff_id?:number; acknowledgement_status:string; investigation_summary?:string; root_cause?:string; correction?:string; capa_required:number; status:string; closure_summary?:string; closed_by_staff_id?:number; closed_at?:string; created_by:number; created_at:string; updated_at?:string;
  // ISO 15189:2022 §7.4 — where the record has got to, what it owes by when,
  // and each obligation the clause names, recorded as an act with a date.
  stage?:string; severity?:string; patient_affected?:0|1;
  acknowledgement_due_date?:string|null; resolution_due_date?:string|null;
  acknowledged_at?:string|null; acknowledged_by_staff_id?:number|null; acknowledgement_method?:string|null; acknowledgement_note?:string|null;
  investigated_at?:string|null; investigated_by_staff_id?:number|null;
  reviewed_by_staff_id?:number|null; reviewed_at?:string|null; review_notes?:string|null; outcome?:string|null;
  outcome_communicated_at?:string|null; outcome_communicated_by_staff_id?:number|null; outcome_method?:string|null; outcome_summary?:string|null;
  closed_by_user_id?:number|null };
export type ComplaintEvent = { id:number; complaint_id:number; event_type:string; from_stage?:string|null; to_stage?:string|null; note?:string|null; actor_staff_id?:number|null; actor_user_id?:number|null; actor_name?:string|null; actor_username?:string|null; created_at:string };
export type RiskRecord = { id:number; risk_number:string; department_id?:number; section_id?:number; risk_area:string; risk_description?:string; cause?:string; consequence?:string; existing_controls?:string; likelihood?:number; severity?:number; detectability?:number; risk_score?:number; risk_level?:string; mitigation_plan?:string; responsible_staff_id?:number; review_due_date?:string; residual_likelihood?:number; residual_severity?:number; residual_detectability?:number; residual_score?:number; residual_level?:string; status:string; created_by:number; created_at:string; updated_at?:string };
export type ActionRecord = { id:number; title:string; module_key:string; source_module?:string; source_record_id?:string; description?:string; status:string; priority:string; assigned_to_staff_id?:number; due_date?:string; evidence_required:number; completion_notes?:string; created_by:number; created_at:string; updated_at?:string };
export type EquipmentItem = { id:number; equipment_number:string; name:string; category?:string; equipment_class?:string; equipment_category?:string; equipment_archetype?:string; manufacturer?:string; model?:string; serial_number?:string; location_id?:number; department_id?:number; section_id?:number; status:string; calibration_due_date?:string; last_service_date?:string; next_service_due?:string; assigned_to_staff_id?:number; equipment_type?:string; maintenance_frequency?:string; calibration_frequency?:string; next_maintenance_due?:string; next_calibration_due?:string; responsible_staff_id?:number; date_received?:string; date_commissioned?:string; calibration_required?:number; notes?:string; supplier_name?:string; supplier_location?:string; supplier_contact?:string; country_of_origin?:string; condition_received?:string; date_out_of_service?:string; criticality?:string; ifu_file_id?:number; decommissioned?:number; decommissioned_at?:string; decommissioned_by_staff_id?:number; decommission_reason?:string; decontamination_confirmed?:number; decontamination_method?:string; decontamination_confirmed_by_staff_id?:number; disposal_method?:string; disposal_date?:string; disposal_reference?:string; disposal_evidence_file_id?:number; created_by:number; created_at:string; updated_at?:string };

export type EquipmentSegment = { type:'text'; value:string } | { type:'year'; digits:2|4 } | { type:'sequence'; padding:number };
export type EquipmentPattern = { separator:string; segments:EquipmentSegment[] };

export type EquipmentChecklistItem = { id:number; checklist_type:string; prompt:string; guidance?:string; sort_order:number; is_active:number };
export type EquipmentChecklistResponse = { id:number; record_type:string; record_id:number; item_id?:number; prompt:string; response?:string; notes?:string; evidence_file_id?:number };
export type EquipmentVerificationRecord = { id:number; verification_number:string; equipment_id:number; verification_type:string; performed_by_staff_id?:number; performed_date:string; conclusion?:string; outcome?:string; reviewed_by_staff_id?:number; reviewed_at?:string; review_outcome?:string; status:string; evidence_file_id?:number; notes?:string; created_at:string; responses?:EquipmentChecklistResponse[] };
export type EquipmentCalibrationRecord = { id:number; calibration_number:string; equipment_id:number; calibration_date:string; calibration_mode?:string; provider?:string; certificate_number?:string; traceability_reference?:string; reference_standard_id?:number; result?:string; next_due_date?:string; verified_before_use?:number; performed_by_staff_id?:number; reviewed_by_staff_id?:number; reviewed_at?:string; review_outcome?:string; status:string; evidence_file_id?:number; notes?:string; created_at:string; responses?:EquipmentChecklistResponse[] };
export type ReferenceStandard = { id:number; reference_number:string; name:string; standard_type?:string; identifier?:string; certificate_number?:string; traceable_to?:string; valid_from?:string; valid_until?:string; custodian_staff_id?:number; status:string; notes?:string; created_at:string };
export type EquipmentSchedule = { id:number; equipment_id:number; schedule_type:string; frequency:string; interval_days?:number; provider_type?:string; provider_name?:string; responsible_staff_id?:number; section_id?:number; task_description?:string; last_done_date?:string; next_due_date?:string; is_active:number; notes?:string; equipment_name?:string; equipment_number?:string };
export type EquipmentAdverseEvent = { id:number; adverse_event_number:string; equipment_id:number; event_date:string; reported_by_staff_id?:number; event_type:string; severity?:string; patient_harm?:string; description:string; immediate_action?:string; investigation?:string; investigated_by_staff_id?:number; investigation_date?:string; corrective_action?:string; follow_up?:string; follow_up_date?:string; retrospective_impact_required?:number; results_affected?:number; affected_period_from?:string; affected_period_to?:string; retrospective_impact_summary?:string; reported_to_manufacturer?:number; reported_to_authority?:number; report_reference?:string; report_date?:string; nc_id?:number; capa_id?:number; status:string; created_at:string; equipment_name?:string; equipment_number?:string };
export type EquipmentCompetency = { id:number; equipment_id:number; staff_id:number; staff_name?:string; employee_no?:string|null; equipment_name?:string; equipment_number?:string; training_date?:string; trainer_staff_id?:number; trainer_name?:string|null; delivery_mode?:string; trainer_type?:string; external_trainer_name?:string|null; external_trainer_organisation?:string|null; external_trainer_qualifications?:string|null; provider?:string|null; training_hours?:number|null; training_event_id?:number|null; training_event_number?:string|null; assessment_method?:string; assessment_date?:string; assessor_staff_id?:number; assessor_name?:string|null; outcome?:string; authorized?:number; authorization_level?:string; competency_assessment_id?:number; technical_authorization_id?:number; notes?:string; status:string; created_at:string };
export type EquipmentDocumentLink = { id:number; document_code?:string; title:string; document_type?:string; status?:string; file_id?:number };
export type EquipmentMaintenanceRecord = { id:number; equipment_id:number; maintenance_date:string; maintenance_type:string; performed_by_staff_id?:number; findings?:string; action_taken?:string; next_due_date?:string; status:string; evidence_file_id?:number; reviewed_by_staff_id?:number; reviewed_at?:string; created_by:number; created_at:string };
export type EquipmentBreakdown = { id:number; equipment_id:number; breakdown_date:string; reported_by_staff_id?:number; description:string; service_impact?:string; immediate_action?:string; equipment_status?:string; repair_action?:string; service_provider?:string; return_to_service_date?:string; verified_by_staff_id?:number; nc_id?:number; capa_id?:number; status:string; created_by:number; created_at:string; updated_at?:string };
export type Supplier = { id:number; supplier_code:string; name:string; contact?:string; phone?:string; email?:string; address?:string; status:string; contact_person?:string; item_category?:string; evaluation_required?:number; last_evaluation_date?:string; next_evaluation_due?:string; created_at:string; updated_at?:string ; item_count?:number; batch_count?:number; evaluation_count?:number; last_rating?:string|null; evaluation_status?:'not_required'|'never_evaluated'|'overdue'|'current' };
export type SupplierEvaluation = { id:number; supplier_id:number; evaluation_date:string; evaluated_by_staff_id?:number; rating?:string; findings?:string; action_required?:string; next_evaluation_date?:string; created_by:number; created_at:string };
/** One line of the stock movement register, with every id resolved to a name. */
export type StockMovement = {
  id:number; item_id:number; batch_id?:number|null; movement_type:string; quantity:number;
  movement_date:string; issued_to_section_id?:number|null; received_by_staff_id?:number|null;
  reason?:string|null; created_by?:number|null;
  item_name?:string; item_code?:string; unit_of_measure?:string|null;
  batch_number?:string|null; lot_number?:string|null; batch_expiry?:string|null;
  issued_to_section_name?:string|null; received_by_name?:string|null; recorded_by_name?:string|null;
  issue_id?:number|null; issue_number?:string|null; issue_destination_name?:string|null;
  /** A movement is corrected by its mirror; both rows point at each other. */
  reversal_of_id?:number|null; reversed_by_id?:number|null;
};

/** A supplier evaluation as it appears in the evaluation register (ISO 15189 §6.6.4). */
export type SupplierEvaluationRow = {
  id:number; supplier_id:number; evaluation_date:string; rating?:string|null; findings?:string|null;
  action_required?:string|null; next_evaluation_date?:string|null;
  supplier_name?:string|null; supplier_code?:string|null; evaluated_by_name?:string|null;
};

/** What removing a stock item would take with it. */
export type ItemDeletionImpact = {
  item:{ id:number; itemCode:string; name:string; isActive:boolean };
  batches:number; movements:number; quantityOnHand:number;
  canDeleteOutright:boolean; recommendation:'withdraw'|'delete';
};

/** What removing a supplier would take with it. */
export type SupplierDeletionImpact = {
  supplier:{ id:number; supplierCode:string; name:string; status:string };
  items:number; batches:number; evaluations:number;
  canDeleteOutright:boolean; recommendation:'suspend'|'delete';
};

export type InventoryItem = { id:number; item_code:string; name:string; item_name?:string; category?:string; supplier_id?:number; supplier_name?:string; supplier_contact?:string; location_id?:number; quantity:number; unit?:string; unit_of_measure?:string; status:string; reorder_level:number; expiry_date?:string; storage_requirement?:string; department_id?:number; section_id?:number; minimum_stock?:number; is_active?:number; expiry_status?:string; low_stock?:boolean; storage_location_id?:number; storage_path?:string|null; section_name?:string|null; storage_name?:string|null; effective_expiry?:string|null; batch_expiry?:string|null; batch_count?:number; batch_quantity?:number; stock_on_hand?:number; created_by_name?:string|null; supplier_phone?:string|null; supplier_email?:string|null; product_barcode?:string|null; barcode_source?:string; barcode?:string; catalogue_number?:string|null; manufacturer?:string|null; created_by:number; created_at:string; updated_at?:string };
export type InventoryBatch = { id:number; item_id:number; item_name?:string; item_code?:string|null; batch_number?:string; lot_number?:string; supplier_id?:number; supplier_name?:string; quantity_received:number; quantity_available:number; date_received:string; expiry_date?:string; acceptance_status:string; acceptance_checked_by_staff_id?:number; acceptance_date?:string; storage_location_id?:number; storage_path?:string|null; product_barcode?:string|null; accepted_by_name?:string|null; status:string; expiry_status?:string; unit_of_measure?:string;
  /** Where the laboratory received it from — 'supplier' when bought direct, otherwise the kind of store. */
  source_type?:string|null; source_id?:number|null; source_name?:string|null; source_label?:string|null;
  /** The waybill, requisition or invoice this delivery is traced by. */
  reference?:string|null; unit_cost?:number|null;
  /** A receipt entered in error is reversed, never erased. */
  reversed_at?:string|null; reversed_by_user_id?:number|null; reversal_reason?:string|null;
  created_by:number; created_at:string; updated_at?:string };
export type InventoryMovement = { id:number; item_id:number; batch_id?:number; movement_type:string; quantity:number; movement_date:string; issued_to_section_id?:number; received_by_staff_id?:number; reason?:string; created_by:number; created_at:string };
export type MonitoringItem = { id:number; item_code:string; name:string; monitoring_type?:string; parameter:string; unit?:string; department_id?:number; section_id?:number; location_id?:number; lower_limit?:number; upper_limit?:number; warning_lower_limit?:number; warning_upper_limit?:number; critical_lower_limit?:number; critical_upper_limit?:number; frequency?:string; responsible_staff_id?:number; reviewer_staff_id?:number; nc_trigger_enabled?:number; is_active?:number; created_by:number; created_at:string; updated_at?:string };
export type MonitoringReading = { id:number; monitoring_item_id:number; item_name?:string; item_unit?:string; reading_date:string; reading_time?:string; value:number; entered_by_staff_id?:number; status:string; comment?:string; immediate_action?:string; reviewed_by_staff_id?:number; reviewed_at?:string; nc_id?:number; capa_id?:number; created_by:number; created_at:string };
export type MonitoringRecord = { id:number; monitoring_number:string; parameter:string; target_range?:string; actual_value?:string; unit?:string; sample_date:string; location_id?:number; department_id?:number; section_id?:number; status:string; notes?:string; created_by:number; created_at:string; updated_at?:string };
export type SafetyIncident = { id:number; incident_number:string; incident_date:string; location_id?:number; department_id?:number; section_id?:number; reported_by_staff_id?:number; description:string; category?:string; severity?:string; status:string; corrective_action?:string; reported_to?:string; incident_type?:string; title?:string; immediate_action?:string; persons_involved?:string; nc_id?:number; capa_id?:number; closed_by_staff_id?:number; closed_at?:string; created_by:number; created_at:string; updated_at?:string };
export type OperationsSummary = { equipmentTotal:number; equipmentMaintenanceDue:number; equipmentCalibrationDue:number; equipmentOutOfService:number; inventoryLowStock:number; inventoryExpiringSoon:number; inventoryExpired:number; monitoringWarnings:number; monitoringCritical:number; openSafetyIncidents:number; storageInspectionsThisMonth?:number; storageInspectionsDue?:number; openStorageActions?:number };
export type StorageInspection = { id:number; inspection_number:string; inspection_date:string; location_id?:number; storage_area?:string; inspected_by_staff_id?:number; cold_storage_adequate:number; temperature_monitored:number; humidity_monitored:number; ventilation_adequate:number; access_controlled:number; organised_fefo:number; outcome?:string; findings?:string; corrective_action?:string; next_due_date?:string; status:string; created_at:string; updated_at?:string };
export type SafetyEquipment = { id:number; equipment_number:string; name:string; equipment_type?:string; serial_number?:string; location_id?:number; section_id?:number; responsible_staff_id?:number; status:string; inspection_frequency?:string; last_inspection_date?:string; next_inspection_due?:string; certification_frequency?:string; last_certification_date?:string; next_certification_due?:string; notes?:string; created_at:string; updated_at?:string };
export type SafetyInspection = { id:number; inspection_number:string; inspection_type?:string; inspection_date:string; section_id?:number; location_id?:number; conducted_by_staff_id?:number; scope?:string; findings_summary?:string; outcome?:string; corrective_action?:string; status:string; next_due_date?:string; nc_id?:number; capa_id?:number; closed_by_staff_id?:number; closed_at?:string; created_at:string; updated_at?:string };
export type WasteDisposalRecord = { id:number; record_number:string; disposal_date:string; waste_type?:string; quantity?:string; unit?:string; disposal_method?:string; handled_by_staff_id?:number; carrier_or_destination?:string; manifest_reference?:string; section_id?:number; notes?:string; created_at:string; updated_at?:string };
export type HazardousChemical = { id:number; chemical_number:string; name:string; hazard_class?:string; cas_number?:string; sds_reference?:string; sds_on_file:number; storage_location_id?:number; segregation_group?:string; quantity?:string; unit?:string; expiry_date?:string; spill_measures?:string; status:string; notes?:string; created_at:string; updated_at?:string };
export type StaffImmunization = { id:number; record_number:string; staff_id?:number; record_type:string; vaccine_or_agent?:string; dose_or_stage?:string; date_administered?:string; next_due_date?:string; provider?:string; exposure_date?:string; exposure_source?:string; follow_up_summary?:string; outcome?:string; declination_signed:number; notes?:string; created_at:string; updated_at?:string };
export type FacilitiesSafetySummary = { openIncidents:number; safetyEquipmentTotal:number; equipmentDueInspection:number; equipmentCertificationDue:number; equipmentOutOfService:number; openInspections:number; inspectionsFailed:number; inspectionsDue:number; wasteRecordsThisMonth:number; chemicalsTotal:number; chemicalsExpired:number; chemicalsMissingSds:number; immunizationsDue:number; openPostExposure:number };
export type IqcMaterial = { id:number; material_code:string; material_name:string; department_id?:number; section_id?:number; test_name:string; analyte:string; lot_number:string; manufacturer?:string; expiry_date?:string; storage_condition?:string; target_mean?:number; target_sd?:number; acceptable_low?:number; acceptable_high?:number; equipment_id?:number; inventory_batch_id?:number; is_active:number; created_by:number; created_at:string; updated_at?:string };
export type IqcResult = { id:number; iqc_material_id:number; material_name?:string; test_name?:string; analyte?:string; lot_number?:string; run_date:string; run_time?:string; result_value:number; entered_by_staff_id?:number; equipment_id?:number; inventory_batch_id?:number; status:string; rule_violation?:string; z_score?:number | null; comment?:string; immediate_action?:string; reviewed_by_staff_id?:number; reviewed_at?:string; nc_id?:number; capa_id?:number; created_by:number; created_at:string };
export type LeveyJenningsPoint = { run_date:string; run_time?:string; result_value:number; target_mean?:number | null; target_sd?:number | null; z_score?:number | null; status:string; rule_violation?:string | null };
export type LeveyJenningsData = { materialId:number; materialName:string; lotNumber:string; targetMean?:number | null; targetSd?:number | null; points:LeveyJenningsPoint[] };
export type IqcSummary = { activeMaterials:number; resultsThisMonth:number; failedThisMonth:number; resultsPendingReview:number; lotChangesThisYear:number };
export type EqaSummary = { activePrograms:number; openEvents:number; eventsDueSoon:number; unsatisfactoryEvents:number; eventsRequiringCorrectiveAction:number };
export type VerificationSummary = { openMethodVerifications:number; completedVerifications:number; pendingApproval:number; equipmentVerificationsThisYear:number; equipmentVerificationsPendingApproval:number };
export type MeasurementUncertaintySummary = { activeRecords:number; recordsPendingReview:number; recordsPendingApproval:number; recordsDueForReview:number; recordsCompletedThisYear:number };
export type EquipmentVerificationDetail = EquipmentVerification & { links?: Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type IqcLotChange = { id:number; old_iqc_material_id?:number; new_iqc_material_id?:number; old_material_name?:string; new_material_name?:string; old_lot_number?:string; new_lot_number?:string; change_date:string; reason?:string; verification_summary?:string; approved_by_staff_id?:number; created_by:number; created_at:string };
export type EqaProgram = { id:number; program_code:string; program_name:string; provider:string; department_id?:number; section_id?:number; test_area:string; frequency?:string; contact?:string; is_active:number; created_by:number; created_at:string; updated_at?:string };
export type EqaEvent = { id:number; eqa_program_id:number; program_name?:string; provider?:string; test_area?:string; cycle_name:string; received_date?:string; submission_due_date?:string; submitted_date?:string; result_received_date?:string; performance_status?:string; score?:string; findings?:string; corrective_action_required:number; nc_id?:number; capa_id?:number; responsible_staff_id?:number; created_by:number; created_at:string; updated_at?:string };
export type EqaResultRow = { id:number; eqa_event_id:number; analyte_or_test:string; reported_result?:string; expected_result?:string; performance?:string; comment?:string; result_kind?:string; antimicrobial?:string; created_by:number; created_at:string };
export type MethodVerification = { id:number; verification_number:string; department_id?:number; section_id?:number; method_name:string; test_name:string; equipment_id?:number; equipment_name?:string; verification_type:string; reason?:string; start_date?:string; completion_date?:string; parameters_assessed?:string; acceptance_criteria?:string; summary?:string; conclusion?:string; status:string; approved_by_staff_id?:number; created_by:number; created_at:string; updated_at?:string };
export type VerificationExperiment = { id:number; verification_id:number; experiment_type:string; date_performed?:string; sample_count?:number; results_summary?:string; acceptance_met:number; evidence_file_id?:number; performed_by_staff_id?:number; reviewed_by_staff_id?:number; created_at:string };
export type EquipmentVerification = { id:number; equipment_id:number; equipment_name?:string; equipment_number?:string; verification_number:string; verification_type:string; verification_date:string; reason?:string; acceptance_criteria?:string; results_summary?:string; conclusion?:string; status:string; verified_by_staff_id?:number; approved_by_staff_id?:number; evidence_file_id?:number; created_by:number; created_at:string; updated_at?:string };
export type MeasurementUncertaintyRecord = { id:number; mu_number:string; department_id?:number; section_id?:number; test_name:string; analyte:string; method_name?:string; equipment_id?:number; equipment_name?:string; calculation_date:string; data_period_start?:string; data_period_end?:string; source_data?:string; mean_value?:number; sd_value?:number; cv_percent?:number; uncertainty_value?:number; expanded_uncertainty?:number; coverage_factor?:number; interpretation?:string; reviewed_by_staff_id?:number; approved_by_staff_id?:number; status:string; evidence_file_id?:number; created_by:number; created_at:string; updated_at?:string };
export type TechnicalQualitySummary = { activeIqcMaterials:number; iqcFailuresThisMonth:number; iqcResultsPendingReview:number; eqaEventsDue:number; eqaUnsatisfactoryEvents:number; openVerifications:number; equipmentVerificationsDue:number; muRecordsDueForReview:number };
export type BloodUnit = { id:number; unit_number:string; batch_number?:string; blood_group:string; component_type:string; donor_type?:string; collection_date:string; expiry_date:string; screening_hbsag?:string; screening_hcv?:string; screening_syphilis?:string; screening_hiv?:string; screening_status?:string; current_status:string; location_id?:number; refrigerator_monitoring_item_id?:number; notes?:string; expiry_status?:string; created_by:number; created_at:string; updated_at?:string };
export type BloodHandoverUnit = { id:number; handover_id:number; blood_unit_id?:number; unit_number?:string; batch_number?:string; blood_group?:string; component_type?:string; collection_date?:string; expiry_date?:string; screening_hbsag?:string; screening_hcv?:string; screening_syphilis?:string; screening_hiv?:string; screening_status?:string; unit_status_at_handover?:string; notes?:string; created_at:string };
export type BloodDonationSummary = { id:number; summary_date:string; handover_id?:number; donor_type?:string; number_screened:number; number_accepted:number; number_deferred:number; number_collected:number; remarks?:string; created_by:number; created_at:string };
export type BloodTransfusionSummary = { id:number; summary_date:string; handover_id?:number; blood_group?:string; component_type?:string; number_transfused:number; remarks?:string; created_by:number; created_at:string };
export type BloodBankHandover = { id:number; handover_number:string; handover_date:string; period_start:string; period_end:string; outgoing_staff_id?:number; incoming_staff_id?:number; blood_bank_unit_head_id?:number; outgoing_staff_name?:string; incoming_staff_name?:string; unit_head_name?:string; total_units_available:number; total_units_expiring_soon:number; total_units_expired:number; total_donations:number; family_donor_count:number; voluntary_donor_count:number; commercial_paid_donor_count:number; outside_campaign_donor_count:number; total_transfusions:number; total_discards:number; donor_reactions_count:number; transfusion_reactions_count:number; issues_noted?:string; outgoing_staff_signed_at?:string; incoming_staff_signed_at?:string; unit_head_reviewed_at?:string; status:string; created_by:number; created_at:string; updated_at?:string; units?:BloodHandoverUnit[]; donationSummaries?:BloodDonationSummary[]; transfusionSummaries?:BloodTransfusionSummary[]; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type BloodDonationCampaign = { id:number; campaign_number?:string; campaign_date:string; location:string; organizer?:string; total_screened:number; total_collected:number; family_donor_count:number; voluntary_donor_count:number; commercial_paid_donor_count:number; rejected_or_deferred_count:number; remarks?:string; responsible_staff_id?:number; responsible_staff_name?:string; created_by:number; created_at:string; updated_at?:string };
export type BloodAdverseEvent = { id:number; event_number:string; event_date:string; event_type:string; related_unit_id?:number; related_unit_number?:string; blood_group?:string; donor_type?:string; department_id?:number; section_id?:number; location_id?:number; reported_by_staff_id?:number; reported_by_name?:string; title:string; description:string; immediate_action?:string; severity?:string; outcome?:string; investigation_summary?:string; nc_id?:number; capa_id?:number; safety_incident_id?:number; status:string; closed_by_staff_id?:number; closed_at?:string; created_by:number; created_at:string; updated_at?:string; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type BloodDiscard = { id:number; discard_date:string; blood_unit_id?:number; unit_number?:string; blood_group?:string; component_type?:string; reason:string; authorized_by_staff_id?:number; discarded_by_staff_id?:number; nc_id?:number; capa_id?:number; remarks?:string; created_by:number; created_at:string };
export type BloodBankSummary = { unitsAvailable:number; unitsExpiringSoon:number; unitsExpired:number; pendingHandovers:number; openAdverseEvents:number; discardsThisMonth:number; donorReactionsThisMonth:number; transfusionReactionsThisMonth:number; ncCapaLinkedRecords:number };
export type BloodBankReports = { weeks:number; windowStart:string; weeklyHandovers:Array<{ week:string; handovers:number; donations:number; transfusions:number; discards:number }>; screeningWindowStart:string; screening:{ totalUnits:number; hbsagReactive:number; hcvReactive:number; syphilisReactive:number; hivReactive:number; anyIndeterminate:number }; discardReasons:Array<{ reason:string; count:number }>; adverseEventsByType:Array<{ event_type:string; count:number; closed:number }> };
export type BloodMonthlySummary = { month:string; unitsAvailableAtMonthEnd:number; unitsExpiringSoon:number; unitsExpired:number; donationsByDonorType:Array<{ donor_type?:string; screened:number; accepted:number; deferred:number; collected:number }>; transfusions:Array<{ blood_group?:string; component_type?:string; transfused:number }>; discards:number; donorAdverseEvents:number; transfusionReactions:number; ncCapaLinkedEvents:number };
export type LhimsImportBatch = { id:number; batch_number:string; report_month:number; report_year:number; import_type:string; source_file_id?:number; original_filename?:string; file_hash?:string; imported_by_staff_id?:number; imported_at?:string; status:string; total_rows:number; processed_rows:number; exception_count:number; notes?:string; created_by:number; created_at:string; updated_at?:string; sourceFile?:{ id:number; original_name:string; stored_name:string; size_bytes:number; mime_type?:string } | null; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type LhimsImportRow = { id:number; import_batch_id:number; row_number?:number; patient_type?:string; request_date?:string; sample_date?:string; result_date?:string; patient_id?:string; patient_age?:string; patient_sex?:string; department_name?:string; section_name?:string; test_name?:string; parameter_name?:string; result_value?:string; unit?:string; sample_type?:string; organism?:string; antibiotic?:string; susceptibility?:string; raw_json?:string; mapping_status:string; exception_reason?:string; created_at:string };
export type ReportMappingRule = { id:number; mapping_name:string; source_pattern:string; source_field:string; report_type:string; report_section:string; report_row:string; counting_rule:string; department_id?:number; section_id?:number; is_active:number; created_by:number; created_at:string; updated_at?:string };
export type MonthlyReportBatch = { id:number; report_number:string; report_month:number; report_year:number; report_type:string; status:string; generated_from_import_batch_ids?:string; generated_by_staff_id?:number; generated_at?:string; reviewed_by_staff_id?:number; reviewed_at?:string; approved_by_staff_id?:number; approved_at?:string; exception_count:number; notes?:string; final_file_id?:number; created_by:number; created_at:string; updated_at?:string; lines?:MonthlyReportLine[]; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type MonthlyReportLine = { id:number; monthly_report_batch_id:number; report_section:string; report_row:string; category?:string; value_text?:string; value_number?:number; source_count:number; notes?:string; created_at:string };
export type MonthlyReportException = { id:number; import_batch_id:number; import_row_id?:number; exception_type:string; exception_message?:string; suggested_mapping_rule_id?:number; status:string; resolution_notes?:string; resolved_by_staff_id?:number; resolved_at?:string; created_at:string; test_name?:string; parameter_name?:string; row_number?:number; batch_number?:string; import_type?:string };
export type TatRecord = { id:number; import_batch_id:number; request_id?:string; patient_type?:string; test_name?:string; department_id?:number; section_id?:number; department_name?:string; section_name?:string; request_time?:string; sample_received_time?:string; verification_time?:string; dispatch_time?:string; tat_minutes?:number; target_minutes?:number; status?:string; exception_reason?:string; created_at:string };
export type MonthlyReportsSummary = { importsThisMonth:number; unprocessedImports:number; unresolvedExceptions:number; draftReports:number; approvedReportsThisMonth:number; delayedTatRecords:number; averageTatMinutes:number | null };
export type TatSummary = { total:number; withinTarget:number; delayed:number; incompleteOrException:number; averageTatMinutes:number | null; bySection?:Array<{ section:string; total:number; withinTarget:number; delayed:number; incompleteOrException:number; averageTatMinutes:number | null }> };
export type MonthlyReportArchiveEntry = { link_id:number; link_notes?:string; report_id:number; report_number:string; report_type:string; report_month:number; report_year:number; report_status:string; file_id:number; original_name:string; stored_name:string; mime_type?:string; size_bytes:number; storage_area:string; file_created_at:string };
export type DocumentRecord = { id:number; document_code?:string; title:string; document_type?:string; section_category?:string; department_id?:number; section_id?:number; section_name?:string; owner_staff_id?:number; owner_position_id?:number; owner_name?:string; current_version_id?:number; current_version_number?:string; current_effective_date?:string; status:string; review_frequency_months?:number; next_review_date?:string; access_level?:string; is_controlled?:number; format_medium?:string; controlled_locations?:string; retention_period?:string; remarks?:string; obsolete_reason?:string; withdrawn_at?:string; destroy_due_date?:string; archive_location?:string; reviewed_by_staff_id?:number; reviewed_at?:string; reviewer_name?:string; approved_by_staff_id?:number; approved_at?:string; approver_name?:string; created_by?:number; created_at:string; updated_at?:string; resolved_version_id?:number; attestations_total?:number; attestations_signed?:number; versions?:DocumentVersion[]; reviews?:DocumentReview[]; attestations?:DocumentAttestation[]; printLogs?:DocumentPrintLog[]; distribution?:DocumentDistribution[]; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type DocumentVersion = { id:number; document_id:number; version_label?:string; version_number?:string; file_id?:number; revision_summary?:string; status:string; prepared_by_staff_id?:number; reviewed_by_staff_id?:number; approved_by_staff_id?:number; effective_date?:string; review_date?:string; obsolete_date?:string; obsolete_reason?:string; approved_at?:string; created_by?:number; created_at:string; content_html?:string; content_text?:string; content_sections?:string; extraction_method?:string; page_count?:number; extracted_at?:string };
export type VersionContent = { id:number; document_id:number; version_number?:string; version_label?:string; status:string; file_id?:number; file_name?:string; file_mime?:string; file_size?:number; content_text?:string; content_html?:string; content_sections:Array<{ key:string; heading:string; body:string }>; extraction_method?:string; page_count?:number; extracted_at?:string; content_updated_at?:string; content_updated_by_name?:string };
export type RecordRegisterEntry = { id:number; record_code?:string; title:string; record_category?:string; record_format?:string; department_id?:number; section_id?:number; section_name?:string; responsible_staff_id?:number; responsible_name?:string; storage_location?:string; storage_medium?:string; retention_schedule_id?:number; retention_period?:string; confidentiality?:string; linked_document_id?:number; linked_document_code?:string; linked_document_title?:string; date_created?:string; disposal_due_date?:string; disposal_method?:string; file_id?:number; file_name?:string; file_mime?:string; file_size?:number; origin?:string; source_module?:string; status:string; notes?:string; created_at:string };
export type MasterListRegister = { headers:string[]; rows:Array<Array<string | number>> };
export type MasterListResponse = { facility:string; documentRegister:MasterListRegister; recordsRegister:MasterListRegister; obsoleteRegister:MasterListRegister };
export type RetentionScheduleRule = { id:number; sn?:number; record_type:string; retention_period:string; storage_medium?:string; responsible_role?:string; extended_retention:number; notes?:string; is_active:number };
export type RecordReviewLogEntry = { id:number; review_number?:string; review_date:string; record_category:string; section_id?:number; section_name?:string; records_reviewed?:string; findings?:string; nonconformities_identified?:string; action_required:number; responsible_staff_id?:number; responsible_name?:string; target_completion_date?:string; follow_up_status?:string; reviewer_staff_id?:number; reviewer_name?:string; created_at:string };
export type RecordDestructionEntry = { id:number; destruction_number?:string; item_type:string; record_register_id?:number; document_id?:number; description:string; record_category?:string; date_destroyed:string; method?:string; retention_verified:number; confidentiality_ensured:number; authorized_by_staff_id?:number; authorized_by_name?:string; witness_staff_id?:number; witness_name?:string; notes?:string; created_at:string };
export type RecordBackupEntry = { id:number; backup_number?:string; backup_date:string; backup_type?:string; scope?:string; storage_location?:string; offsite:number; performed_by_staff_id?:number; performed_by_name?:string; integrity_verified:number; restore_test_status?:string; restore_test_date?:string; status:string; notes?:string; created_at:string };
export type RecordControlSummary = { activeRecords:number; archivedRecords:number; disposalDue:number; retentionRules:number; reviewsThisMonth:number; openReviewActions:number; destructionsThisYear:number; backupsThisMonth:number; failedRestoreTests:number };
export type DocumentComment = { id:number; document_id:number; document_version_id?:number; stage?:string; comment:string; author_staff_id?:number; author_name?:string; created_by?:number; created_at:string };
export type DocumentReview = { id:number; review_number?:string; document_id:number; document_version_id?:number; review_date:string; review_outcome:string; review_notes?:string; next_review_date?:string; reviewed_by_staff_id?:number; action_required:number; created_by?:number; created_at:string };
export type DocumentAttestation = { id:number; document_id?:number; document_version_id?:number; staff_id?:number; staff_name?:string; version_number?:string; assigned_by_staff_id?:number; assigned_at?:string; due_date?:string; signature_file_id?:number; status:string; attested_at?:string; notes?:string; document_code?:string; title?:string; document_type?:string };
export type DocumentPrintLog = { id:number; document_id:number; document_version_id?:number; printed_by_staff_id?:number; printed_by_name?:string; print_date:string; print_purpose?:string; controlled_copy:number; copy_number?:string; watermark?:string; created_by?:number; created_at:string };
export type DocumentDistribution = { id:number; document_id:number; document_version_id?:number; target_type:string; target_staff_id?:number; target_position_id?:number; target_section_id?:number; assigned_by_staff_id?:number; assigned_at:string; due_date?:string; status:string; created_at:string };
export type StaffDeclaration = { id:number; declaration_number:string; declaration_type:string; title:string; description?:string; document_id?:number; document_version_id?:number; staff_id?:number; staff_name?:string; signed_at?:string; signature_file_id?:number; status:string; impartiality_confirmed?:number; confidentiality_confirmed?:number; conflict_of_interest?:string; code_of_conduct_ack?:number; form_completed_date?:string; reviewed_by_staff_id?:number; review_date?:string; next_review_date?:string; created_at:string; updated_at?:string };
/**
 * A training session.
 *
 * `delivery_mode` says who ARRANGED it and `trainer_type` who TAUGHT it, and
 * they are independent: an in-house session can be taught by a supplier's
 * engineer. The `external_*` fields carry the trainer who is not on the staff
 * register — the case the register could not record at all before.
 */
export type TrainingEvent = { id:number; training_number:string; title:string; description?:string; training_type?:string; category?:string|null; training_format?:string|null; objectives?:string|null; training_mode?:string; frequency?:string; frequency_interval_days?:number|null; series_parent_id?:number|null; series_index?:number|null; series_ends_on?:string|null; postponed_from_date?:string|null; postponement_reason?:string|null; cancellation_reason?:string|null; closed_at?:string|null; closed_by_staff_id?:number|null; closure_summary?:string|null; notified_at?:string|null; reminder_sent_at?:string|null; remedial_for_event_id?:number|null; remedial_for_staff_id?:number|null; signed_count?:number; delivery_mode?:string; trainer_type?:string; external_trainer_name?:string|null; external_trainer_organisation?:string|null; external_trainer_qualifications?:string|null; provider?:string|null; department_id?:number; section_id?:number; section_name?:string|null; equipment_id?:number|null; equipment_name?:string|null; equipment_number?:string|null; document_id?:number|null; trainer_staff_id?:number; trainer_name?:string|null; training_date:string; end_date?:string|null; start_time?:string; end_time?:string; duration_hours?:number|null; location?:string; evidence_file_id?:number; status:string; effectiveness_method?:string; effectiveness_due_date?:string|null; effectiveness_outcome?:string; effectiveness_notes?:string|null; effectiveness_reviewed_by_staff_id?:number|null; effectiveness_reviewer_name?:string|null; effectiveness_reviewed_at?:string|null; source_module?:string|null; source_record_type?:string|null; source_record_id?:number|null; invited_count?:number; attended_count?:number; created_at:string; updated_at?:string; attendance?:TrainingAttendance[] };
export type TrainingAttendance = { id:number; training_event_id:number; staff_id:number; staff_name?:string; employee_no?:string|null; section_name?:string|null; attendance_status:string; outcome?:string; hours?:number|null; pre_test_score?:number|null; post_test_score?:number|null; certificate_file_id?:number|null; competency_assessment_id?:number|null; effectiveness_outcome?:string|null; effectiveness_notes?:string|null; signed_at?:string; remarks?:string; designation?:string|null; sheet_designation?:string|null; signature_file_id?:number|null; signature_id?:number|null; marked_by_staff_id?:number|null; marked_by_name?:string|null; marked_at?:string|null; time_in?:string|null; time_out?:string|null; remedial_event_id?:number|null; remedial_number?:string|null; has_signature_on_file?:number; created_at:string; updated_at?:string|null };
export type RecordLink = { id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string };

/* ── Competence ─────────────────────────────────────────────────────────── */
export type CompetencyFramework = { id:number; framework_code:string; title:string; applies_to:string; department_id?:number; department_name?:string; section_id?:number; section_name?:string; cadre?:string; version_label:string; purpose?:string; scope?:string; max_score:number; pass_threshold_percent:number; minimum_element_score?:number|null; critical_elements_must_pass:number; validity_months:number; requires_technical_review:number; requires_staff_acknowledgement:number; status:string; is_default:number; effective_date?:string; next_review_date?:string; approved_by_staff_id?:number; approved_by_name?:string; approved_at?:string; created_at:string; updated_at?:string; element_count?:number; group_count?:number; assessment_count?:number; assessments_raised?:number; groups?:CompetencyFrameworkGroup[]; elements?:CompetencyFrameworkElement[] };
export type CompetencyFrameworkGroup = { id:number; framework_id:number; group_title:string; group_description?:string; weight:number; display_order:number; is_active:number };
export type CompetencyFrameworkElement = { id:number; framework_id:number; group_id?:number|null; element_code?:string; element_text:string; performance_criteria?:string; expected_evidence?:string; default_method:string; weight:number; is_critical:number; display_order:number; is_active:number };
export type CompetencyAssessmentItem = { id:number; assessment_id:number; framework_element_id?:number; group_title?:string; element_code?:string; element_text:string; performance_criteria?:string; expected_evidence?:string; method?:string; score?:number|null; max_score:number; weight:number; is_critical:number; not_applicable:number; observed_date?:string; evidence_note?:string; remarks?:string; evidence_file_id?:number; evidence_file_name?:string; assessed_by_staff_id?:number; assessed_by_name?:string; assessed_at?:string; display_order:number };
export type CompetencySampleCheck = { id:number; assessment_id:number; check_type:string; sample_id?:string; date_tested?:string; test_performed?:string; staff_result?:string; reference_result?:string; agreement?:string; remarks?:string; created_at:string };
export type RecordAttachment = { id:number; file_id:number; title?:string; description?:string; original_name:string; mime_type?:string; size_bytes?:number; uploaded_by?:number; uploaded_by_name?:string; created_at:string };
export type CompetencyScoreSummary = { elementsTotal:number; elementsApplicable:number; elementsAssessed:number; earned:number; possible:number; percent:number|null; criticalFailures:number; elementsBelowFloor:number; passThreshold:number; criticalMustPass:boolean; minimumElementScore:number|null; recommendedOutcome?:string|null };
export type CompetencyAssessment = { id:number; competency_number:string; staff_id:number; staff_name?:string; employee_no?:string; designation?:string; personnel_category?:string; department_id?:number; department_name?:string; section_id?:number; section_name?:string; position_id?:number; position_title?:string; activity:string; assessment_method:string; assessor_staff_id?:number; assessor_name?:string; assessment_date:string; outcome?:string; findings?:string; retraining_required:number; next_assessment_due?:string; evidence_file_id?:number; authorization_recommendation?:string; status:string; framework_id?:number; framework_code?:string; framework_title?:string; framework_version?:string; assessment_type:string; assessment_reason?:string; period_label?:string; max_score?:number; total_score?:number; score_percent?:number|null; pass_threshold_percent?:number; elements_assessed:number; elements_total:number; critical_failures:number; supervision_level?:string; assessor_comments?:string; development_plan?:string; reviewer_staff_id?:number; reviewer_name?:string; reviewer_comments?:string; reviewed_at?:string; staff_comments?:string; staff_acknowledged_at?:string; completed_at?:string; created_at:string; updated_at?:string; items?:CompetencyAssessmentItem[]; sample_checks?:CompetencySampleCheck[]; attachments?:RecordAttachment[]; authorizations?:Array<{ id:number; module_key:string; level:string; section_name?:string; expires_at?:string; is_active:number; notes?:string }>; links?:RecordLink[]; score_summary?:CompetencyScoreSummary };
export type CompetencyOverview = { activeFrameworks:number; draftFrameworks:number; openAssessments:number; awaitingReview:number; awaitingAcknowledgement:number; overdue:number; dueSoon:number; notYetCompetent:number; staffAssessedThisYear:number; staffNeverAssessed:number; outcomeBreakdown:Array<{ outcome:string; count:number }>; byFramework:Array<{ title:string; count:number }> };
export type CompetencyMatrixCell = { frameworkId:number; state:'not_assessed'|'competent'|'supervised'|'expired'|'not_competent'; assessmentId?:number; competencyNumber?:string; assessmentDate?:string; nextDue?:string; scorePercent?:number|null };
export type CompetencyMatrix = { frameworks:Array<{ id:number; framework_code:string; title:string; applies_to:string; section_id?:number; validity_months:number }>; rows:Array<{ staff:{ id:number; full_name:string; employee_no?:string; designation?:string; personnel_category?:string; section_name?:string; section_id?:number }; coverage:CompetencyMatrixCell[] }>; generatedAt:string };
export type StaffDocument = { id:number; staff_id:number; staff_name?:string; document_type:string; title:string; file_id?:number; file_name?:string; issue_date?:string; expiry_date?:string; verification_status:string; verified_by_staff_id?:number; verified_at?:string; remarks?:string; created_at:string; updated_at?:string };
export type DutyRoster = { id:number; roster_number:string; department_id?:number; section_id?:number; roster_start_date:string; roster_end_date:string; status:string; prepared_by_staff_id?:number; approved_by_staff_id?:number; approved_at?:string; notes?:string; created_at:string; updated_at?:string; assignments?:DutyRosterAssignment[] };
export type DutyRosterAssignment = { id:number; roster_id:number; staff_id:number; staff_name?:string; duty_date:string; shift_name?:string; start_time?:string; end_time?:string; duty_role?:string; notes?:string; created_at:string };
export type DocumentControlSummary = { currentDocuments:number; drafts:number; dueReviews:number; overdueReviews:number; pendingAttestations:number; obsoleteDocuments:number };
export type PersonnelSummary = { staffDocumentsPendingVerification:number; certificatesExpiringSoon:number; pendingDeclarations:number; plannedTrainingEvents:number; competencyAssessmentsDue:number; authorizationsDueReview:number; rostersThisMonth:number; totalStaff?:number; licencesExpiringSoon?:number; orientationsInProgress?:number; ethicsReviewsDue?:number; appraisalsThisYear?:number; appraisalsDue?:number; appraisalsInProgress?:number };
/* ── Performance appraisal ──────────────────────────────────────────────── */
export type AppraisalTemplate = { id:number; template_code:string; title:string; applies_to:string; cadre?:string; version_label:string; description?:string; max_score:number; self_assessment_required:number; second_level_review_required:number; objectives_required:number; status:string; is_default:number; effective_date?:string; next_review_date?:string; created_at:string; updated_at?:string; item_count?:number; appraisal_count?:number; appraisals_raised?:number; items?:AppraisalTemplateItem[] };
export type AppraisalTemplateItem = { id:number; template_id:number; section:string; item_title:string; item_description?:string; success_measure?:string; weight:number; display_order:number; is_active:number };
export type AppraisalCycle = { id:number; cycle_name:string; cycle_type:string; period_start:string; period_end:string; template_id?:number; template_title?:string; self_assessment_due?:string; appraisal_due?:string; status:string; department_id?:number; department_name?:string; section_id?:number; section_name?:string; notes?:string; opened_at?:string; closed_at?:string; created_at:string; updated_at?:string; appraisals_raised?:number; appraisals_completed?:number };
export type AppraisalItem = { id:number; appraisal_id:number; template_item_id?:number; section:string; item_title:string; item_description?:string; success_measure?:string; weight:number; max_score:number; self_score?:number|null; self_comment?:string; appraiser_score?:number|null; appraiser_comment?:string; evidence_note?:string; evidence_file_id?:number; evidence_file_name?:string; display_order:number };
export type AppraisalObjective = { id:number; appraisal_id:number; objective:string; success_measure?:string; target_date?:string; weight:number; achievement_percent?:number|null; status:string; comments?:string; carried_from_id?:number; display_order:number };
export type AppraisalDevelopmentAction = { id:number; appraisal_id:number; action:string; action_type:string; development_need?:string; target_date?:string; responsible_staff_id?:number; responsible_name?:string; status:string; linked_action_id?:number; notes?:string; display_order:number };
export type AppraisalScoreSummary = { itemsTotal:number; itemsScored:number; earned:number; possible:number; overallPercent:number|null; selfPercent:number|null; overallScore:number|null; band:string|null; sections:Array<{ section:string; label:string; itemsTotal:number; itemsScored:number; percent:number|null }>; deliveryPercent:number|null; competencyPercent:number|null };
export type PerformanceAppraisal = { id:number; record_number:string; staff_id?:number; staff_name?:string; employee_no?:string; designation?:string; appraisal_date:string; period?:string; appraiser_staff_id?:number; appraiser_name?:string; rating?:string; outcome?:string; strengths?:string; development_areas?:string; objectives?:AppraisalObjective[]; next_appraisal_due?:string; status:string; notes?:string; cycle_id?:number; cycle_name?:string; template_id?:number; template_title?:string; appraisal_type:string; period_start?:string; period_end?:string; section_id?:number; section_name?:string; position_id?:number; position_title?:string; max_score?:number; delivery_score_percent?:number|null; competency_score_percent?:number|null; overall_score?:number|null; overall_percent?:number|null; rating_band?:string; recommendation?:string; self_assessment_submitted_at?:string; self_overall_comments?:string; appraiser_comments?:string; appraiser_submitted_at?:string; reviewer_staff_id?:number; reviewer_name?:string; reviewer_comments?:string; reviewed_at?:string; employee_comments?:string; employee_acknowledged_at?:string; training_needs?:string; completed_at?:string; created_at:string; updated_at?:string; items?:AppraisalItem[]; development_actions?:AppraisalDevelopmentAction[]; attachments?:RecordAttachment[]; score_summary?:AppraisalScoreSummary };
export type AppraisalOverview = { openCycles:number; activeTemplates:number; withStaff:number; withAppraiser:number; awaitingModeration:number; awaitingAcknowledgement:number; completedThisYear:number; overdue:number; dueSoon:number; staffNeverAppraised:number; bandBreakdown:Array<{ band:string; count:number }>; developmentActionsOpen:number };
export type MyTasks = { pendingAttestations:DocumentAttestation[]; pendingDeclarations:StaffDeclaration[]; upcomingTraining:Array<TrainingEvent & { attendance_status?:string }>; upcomingCompetency:CompetencyAssessment[]; assignedActions:ActionRecord[]; upcomingDuties:Array<DutyRosterAssignment & { roster_number?:string }> };
export type MyProfile = { user:{ id:number; fullName:string }; staff:(Staff & { section_name?:string }) | null; positions:Array<{ title:string; assignment_type:string; is_active:number }>; authorizations:Array<{ id:number; module_key:string; level:string; section_id?:number; expires_at?:string; is_active:number; competency_assessment_id?:number; notes?:string }> };
export type DistributionInboxEntry = { id:number; document_id:number; document_version_id?:number; target_staff_id:number; status:string; due_date?:string; document_code?:string; title:string; document_type?:string; version_number?:string; attestation_id?:number; attestation_status?:string; attested_at?:string; attestation_due?:string };
export type RosterCoverage = { rosterId:number; periodStart:string; periodEnd:string; totalDates:number; coveredDates:number; gapDates:string[]; conflicts:Array<{ duty_date:string; staff_id:number; assignments:DutyRosterAssignment[] }>; assignmentsByDate:Array<{ date:string; count:number }> };
export type StaffSuggestion = { id:number; full_name:string; email?:string; employee_no?:string; section_name?:string; already_taken:number };
export type StaffSuggestionsResponse = { alreadyLinked:boolean; suggestions:StaffSuggestion[] };
export type AssessmentProgram = { id:number; program_number:string; title:string; assessment_type:string; department_id?:number; section_id?:number; planned_start_date:string; planned_end_date?:string; lead_assessor_staff_id?:number; scope?:string; objectives?:string; status:string; created_by:number; created_at:string; updated_at?:string; findings?:AssessmentFinding[] };
export type AssessmentFinding = { id:number; finding_number:string; assessment_program_id:number; finding_date:string; department_id?:number; section_id?:number; finding_type:string; title:string; description:string; evidence_summary?:string; severity?:string; responsible_staff_id?:number; nc_id?:number; capa_id?:number; status:string; created_by:number; created_at:string; updated_at?:string; program_number?:string; program_title?:string };
export type Meeting = { id:number; meeting_number:string; meeting_type:string; title:string; meeting_date:string; start_time?:string; end_time?:string; location?:string; chair_staff_id?:number; secretary_staff_id?:number; agenda?:string; minutes?:string; status:string; created_at:string; updated_at?:string; attendance?:MeetingAttendance[]; actions?:ActionRecord[] };
export type MeetingAttendance = { id:number; meeting_id:number; staff_id:number; staff_name?:string; attendance_status:string; signed_at?:string; remarks?:string; created_at:string };
export type ManagementReview = { id:number; review_number:string; review_period_start:string; review_period_end:string; review_date:string; chair_staff_id?:number; secretary_staff_id?:number; summary?:string; conclusions?:string; decisions?:string; status:string; approved_by_staff_id?:number; approved_at?:string; created_at:string; updated_at?:string; inputs?:ManagementReviewInput[]; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type ManagementReviewInput = { id:number; management_review_id:number; input_area:string; source_module?:string; source_record_id?:string; summary?:string; issues?:string; actions_required?:string; created_at:string };
export type QualityIndicator = { id:number; indicator_code:string; indicator_name:string; department_id?:number; section_id?:number; description?:string; numerator_definition?:string; denominator_definition?:string; target_value?:number; warning_threshold?:number; critical_threshold?:number; frequency:string; responsible_staff_id?:number; reviewer_staff_id?:number; is_active:number; created_at:string; updated_at?:string; results?:QualityIndicatorResult[] };
export type QualityIndicatorResult = { id:number; indicator_id:number; period_start:string; period_end:string; numerator_value?:number; denominator_value?:number; calculated_value?:number; interpretation?:string; status:string; reviewed_by_staff_id?:number; reviewed_at?:string; nc_id?:number; capa_id?:number; created_at:string; updated_at?:string };
export type ImprovementProject = { id:number; project_number:string; title:string; source_module?:string; source_record_id?:string; improvement_area:string; aim_statement:string; baseline_measure?:string; target_measure?:string; start_date?:string; expected_completion_date?:string; responsible_staff_id?:number; status:string; outcome_summary?:string; closed_by_staff_id?:number; closed_at?:string; created_at:string; updated_at?:string; updates?:ImprovementUpdate[]; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type ImprovementUpdate = { id:number; project_id:number; update_date:string; update_text?:string; progress_status?:string; evidence_file_id?:number; created_by:number; created_at:string };
export type GovernanceSummary = { plannedAssessments:number; openFindings:number; openMeetings:number; pendingManagementReviews:number; activeQualityIndicators:number; criticalQualityIndicatorResults:number; activeImprovementProjects:number; overdueImprovementActions:number };
export type AssessmentChecklist = { id:number; checklist_code?:string; checklist_name:string; checklist_type:string; description?:string; source_name?:string; version_label?:string; effective_date?:string; status:string; is_default:number; is_editable:number; marking_enabled:number; total_possible_marks?:number; internal_threshold_label?:string; internal_pass_mark?:number; created_at:string; updated_at?:string; sections?:AssessmentChecklistSection[]; questions?:AssessmentChecklistQuestion[] };
export type AssessmentChecklistSection = { id:number; checklist_id:number; section_code?:string; section_title:string; section_description?:string; display_order:number; is_active:number; section_possible_marks?:number; section_weight?:number; created_at:string; updated_at?:string };
export type AssessmentChecklistQuestion = { id:number; checklist_id:number; section_id?:number; question_code?:string; question_text:string; guidance?:string; expected_evidence?:string; response_type:string; display_order:number; is_required:number; is_active:number; max_marks?:number; weight?:number; scoring_guidance?:string; created_at:string; updated_at?:string };
export type AssessmentSelectedChecklist = { id:number; assessment_program_id:number; checklist_id:number; selection_mode:string; selected_by_staff_id?:number; selected_at:string; notes?:string; marking_enabled_at_selection:number; total_possible_marks_at_selection?:number; checklist_name?:string; checklist_type?:string };
export type AssessmentSelectedQuestion = { id:number; assessment_program_id:number; checklist_id:number; section_id?:number; question_id:number; included:number; planned_for_review:number; question_text_at_selection?:string; section_title_at_selection?:string; max_marks_at_selection?:number; weight_at_selection?:number; scoring_guidance_at_selection?:string; created_at:string; checklist_name?:string; checklist_type?:string; marking_enabled?:number; response_id?:number; existing_response?:string; existing_evidence_summary?:string; existing_marks_awarded?:number; existing_score_comment?:string; existing_finding_required?:number; existing_finding_id?:number };
export type AssessmentQuestionResponse = { id:number; assessment_program_id:number; checklist_id:number; section_id?:number; question_id:number; response:string; evidence_summary?:string; finding_required:number; finding_id?:number; marks_awarded?:number; max_marks_at_assessment?:number; score_comment?:string; assessed_by_staff_id?:number; assessed_at?:string; notes?:string; created_at:string; updated_at?:string };
export type AssessmentSectionScoreSummary = { section_id?:number; section_title?:string; questions_planned:number; questions_assessed:number; possible_marks:number; marks_awarded:number; internal_score_percentage:number | null; section_weight?:number | null; weighted_contribution?:number | null };
export type AssessmentInternalScoreSummary = { assessment_program_id:number; marking_enabled:boolean; total_questions_planned:number; total_questions_assessed:number; total_possible_marks:number; total_marks_awarded:number; internal_score_percentage:number | null; weighted_internal_score_percentage?:number | null; reporting_score_percentage?:number | null; sections:AssessmentSectionScoreSummary[]; response_summary:Record<string, number>; findings_count:number; pass_status_per_checklist?:Array<{ checklist_id:number; checklist_name:string; internal_threshold_label:string; internal_pass_mark:number; score_against_checklist:number | null; status:'pass'|'attention'|'pending' }>; label:string };
export type AssessmentQuestionResponseHistory = { id:number; response_id:number; assessment_program_id:number; question_id:number; response?:string; evidence_summary?:string; finding_required?:number; marks_awarded?:number; max_marks_at_assessment?:number; score_comment?:string; notes?:string; snapshot_by_staff_id?:number; snapshot_by_user_id?:number; snapshot_at:string };
export type CustomerStakeholder = { id:number; stakeholder_number:string; stakeholder_name:string; stakeholder_type:string; organisation?:string; contact_person?:string; email?:string; phone?:string; address?:string; department_id?:number; section_id?:number; notes?:string; is_active:number; created_by:number; created_at:string; updated_at?:string };
export type ServiceAgreement = { id:number; agreement_number:string; stakeholder_id:number; stakeholder_name?:string; agreement_title:string; service_scope:string; start_date?:string; end_date?:string; review_due_date?:string; responsible_staff_id?:number; agreed_turnaround?:string; reporting_format?:string; status:string; approved_by_staff_id?:number; approved_at?:string; attached_file_id?:number; notes?:string; created_by:number; created_at:string; updated_at?:string };
export type CustomerFeedback = { id:number; feedback_number:string; feedback_date:string; feedback_type:string; source_channel?:string; stakeholder_id?:number; stakeholder_name?:string; contact_name?:string; contact_detail?:string; department_id?:number; section_id?:number; title:string; description:string; urgency?:string; sentiment?:string; status:string; assigned_to_staff_id?:number; assigned_to_name?:string; acknowledgement_sent_at?:string; follow_up_due_date?:string; resolution_summary?:string; complaint_id?:number; nc_id?:number; capa_id?:number; closed_by_staff_id?:number; closed_at?:string; created_by:number; created_at:string; updated_at?:string; links?:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string }> };
export type SatisfactionSurvey = { id:number; survey_number:string; survey_title:string; survey_type:string; description?:string; audience?:string; period_start?:string; period_end?:string; status:string; approved_by_staff_id?:number; approved_at?:string; closed_at?:string; created_by:number; created_at:string; updated_at?:string; questions?:SatisfactionSurveyQuestion[]; responseCount?:number };
export type SatisfactionSurveyQuestion = { id:number; survey_id:number; question_code?:string; question_text:string; question_type:string; scale_min?:number; scale_max?:number; options_text?:string; is_required:number; display_order:number; is_active:number; created_at:string; updated_at?:string };
export type SatisfactionSurveyResponse = { id:number; survey_id:number; response_date:string; source_channel?:string; stakeholder_id?:number; stakeholder_name?:string; survey_title?:string; respondent_name?:string; respondent_role?:string; notes?:string; overall_comment?:string; feedback_id?:number; created_at:string; answers?:SatisfactionSurveyAnswerItem[] };
export type SatisfactionSurveyAnswerItem = { id:number; response_id:number; question_id:number; question_text?:string; question_type?:string; answer_text?:string; answer_number?:number; created_at:string };
export type CustomerCommunicationLog = { id:number; communication_number:string; communication_date:string; communication_type:string; direction:string; channel?:string; subject:string; message_summary:string; stakeholder_id?:number; stakeholder_name?:string; feedback_id?:number; contact_name?:string; contact_detail?:string; staff_id?:number; staff_name?:string; attached_file_id?:number; follow_up_due_date?:string; status:string; closed_by_staff_id?:number; closed_at?:string; created_at:string; updated_at?:string };
export type CustomerFocusImportBatch = { id:number; batch_number:string; import_type:string; source_file_id?:number; original_filename?:string; imported_by_staff_id?:number; imported_at?:string; status:string; total_rows:number; processed_rows:number; exception_count:number; notes?:string; created_at:string; updated_at?:string; rows?:CustomerFocusImportRow[] };
export type CustomerFocusImportRow = { id:number; import_batch_id:number; row_number?:number; raw_json?:string; mapped_target?:string; mapped_target_id?:number; status:string; exception_reason?:string; created_at:string };
export type CustomerFocusSummary = { activeStakeholders:number; activeServiceAgreements:number; feedbackThisMonth:number; openFeedback:number; highUrgencyFeedback:number; activeSurveys:number; surveyResponsesThisMonth:number; followUpsDue:number; advisoryThisMonth?:number; advisoryFollowUpsDue?:number; handbookEntries?:number; handbookDueReview?:number };
export type AdvisoryService = { id:number; record_number:string; service_date:string; service_type?:string; requester?:string; stakeholder_id?:number; provided_by_staff_id?:number; subject?:string; advice_summary?:string; communication_channel?:string; follow_up_required:number; follow_up_due_date?:string; notes?:string; created_at:string; updated_at?:string };
export type LaboratoryHandbookEntry = { id:number; entry_number:string; section?:string; title:string; content?:string; version?:string; effective_date?:string; review_date?:string; status:string; display_order:number; created_at:string; updated_at?:string };
export type CodeOfConductRecord = { id:number; record_number:string; staff_id?:number; commitment_type?:string; statement?:string; signed_date?:string; review_date?:string; conflict_declared:number; conflict_details?:string; status:string; notes?:string; created_at:string; updated_at?:string };
export type BudgetProjection = { id:number; projection_number:string; fiscal_year?:string; category?:string; description?:string; projected_amount?:number; currency?:string; responsible_staff_id?:number; status:string; notes?:string; created_at:string; updated_at?:string };
export type OrganisationSummary = { codeOfConductRecords:number; codeOfConductDueReview:number; declaredConflicts:number; budgetLinesCurrentYear:number; budgetTotalCurrentYear:number; budgetPendingApproval:number; activeRegistrations?:number; registrationsExpiringSoon?:number; registrationsExpired?:number };
export type CentralArchive = { id:number; archive_number:string; title:string; description?:string|null; archive_type:string; source_module?:string|null; source_record_type?:string|null; source_record_id?:string|null; period_start?:string|null; period_end?:string|null; retention_period_months?:number|null; retention_until?:string|null; file_id?:number|null; file_name?:string|null; file_mime?:string|null; file_size?:number|null; cloud_url?:string|null; cloud_provider?:string|null; storage_location?:string|null; format?:string|null; size_bytes?:number|null; archived_by_staff_id?:number|null; archived_by_name?:string|null; archived_at:string; status:string; is_automatic:number; linked_record_id?:number|null; notes?:string|null; created_at:string; updated_at?:string|null };
export type CentralArchiveSummary = { totalArchives:number; archivedThisMonth:number; withCloudCopy:number; dueForDestruction:number; byType:Array<{ archive_type:string; c:number }>; byModule:Array<{ source_module:string|null; c:number }> };
export type CentralArchiveSchedule = { id:number; schedule_key:string; title:string; archive_type:string; frequency:string; retention_period_months?:number|null; format?:string|null; responsible_staff_id?:number|null; responsible_name?:string|null; cloud_url_template?:string|null; last_run_at?:string|null; next_run_at?:string|null; is_active:number; notes?:string|null };
export type EthicalDeclarationForm = { id:number; form_number:string; title:string; form_type:string; description?:string|null; version?:string|null; effective_date?:string|null; review_frequency_months?:number|null; next_review_date?:string|null; file_id?:number|null; file_name?:string|null; file_mime?:string|null; linked_document_id?:number|null; requires_annual_reaffirmation:number; status:string; body_content?:string|null; acknowledgement_statement?:string|null; template_key?:string|null; uploaded_by_staff_id?:number|null; uploaded_by_name?:string|null; uploaded_at:string; signature_count:number; total_staff:number; my_signature?:{ id:number; signed_at:string; conflict_declared:number; conflict_details?:string|null; signed_file_id?:number|null }|null };
export type DeclarationTemplate = { key:string; formType:string; title:string; purpose:string; reviewFrequencyMonths:number; requiresAnnualReaffirmation:boolean; bodyContent:string; acknowledgementStatement:string };
export type EthicalDeclarationSignature = { id:number; form_id:number; staff_id:number; staff_name?:string|null; employee_no?:string|null; section_name?:string|null; signed_at:string; conflict_declared:number; conflict_details?:string|null; affirmation_text?:string|null; notes?:string|null; signed_file_id?:number|null; signed_file_name?:string|null; signature_file_id?:number|null };
export type MyDeclaration = { id:number; form_number?:string|null; title:string; form_type:string; version?:string|null; effective_date?:string|null; body_content?:string|null; acknowledgement_statement?:string|null; file_id?:number|null; file_name?:string|null; issued_by?:string|null; signature_id?:number; signed_at?:string; conflict_declared?:number; conflict_details?:string|null; affirmation_text?:string|null; signed_file_id?:number|null };
export type MyDeclarations = { signed: MyDeclaration[]; pending: MyDeclaration[] };
/**
 * Training a member of staff recorded about themselves — the weekend course,
 * the webinar, the qualification taken in their own time. Separate from the
 * laboratory's training register on purpose: a record its subject entered is a
 * declaration until Personnel Management verifies it against the certificate.
 */
export type StaffCpdRecord = {
  id:number; staff_id:number; title:string; provider?:string|null; training_type:string;
  start_date?:string|null; end_date?:string|null; hours?:number|null; location?:string|null;
  description?:string|null; file_id?:number|null; file_name?:string|null;
  verification_status:'declared'|'verified'|'rejected'|string;
  verified_by_staff_id?:number|null; verified_by_name?:string|null; verified_at?:string|null;
  verifier_remarks?:string|null; delivery_mode?:string; trainer_name?:string|null;
  category?:string|null; certificate_reference?:string|null;
  created_at:string; updated_at?:string|null;
};
export type ContinuityPlan = { id:number; plan_number:string; position_id?:number|null; position_title?:string|null; key_role:string; deputy_position_id?:number|null; deputy_position_title?:string|null; deputy_staff_id?:number|null; deputy_name?:string|null; acting_arrangement?:string|null; authority_scope?:string|null; handover_procedure?:string|null; activation_trigger?:string|null; training_status?:string|null; last_tested_date?:string|null; next_review_date?:string|null; status:string; notes?:string|null; created_at:string; updated_at?:string|null };
export type QtReviewConfig = { id:number; area_key:string; area_label:string; frequency:string; responsible_staff_id?:number|null; responsible_name?:string|null; next_review_date?:string|null; last_review_date?:string|null; is_active:number; notes?:string|null };
export type QtReview = { id:number; review_number:string; area_key:string; period_start:string; period_end:string; reviewed_by_staff_id?:number|null; reviewer_name?:string|null; reviewed_at?:string|null; data_snapshot?:string|null; findings?:string|null; recurrent_problems?:string|null; actions_planned?:string|null; status:string; linked_nc_id?:number|null; linked_capa_id?:number|null; follow_up_due_date?:string|null; follow_up_status:string; next_review_due?:string|null; created_at:string; updated_at?:string|null };
export type RegulatoryRegistration = { id:number; registration_number:string; credential_type?:string; title:string; issuing_body?:string; reference?:string; issue_date?:string; expiry_date?:string; responsible_staff_id?:number; status:string; notes?:string; created_at:string; updated_at?:string };
export type SurveyQuestionAnalytics = { question_id:number; question_text:string; question_type:string; answered:number; mean?:number | null; min?:number | null; max?:number | null; distribution?:Record<string, number>; samples?:string[] };
export type SurveyAnalytics = { survey_id:number; survey_title:string; total_responses:number; period_start?:string; period_end?:string; status:string; questions:SurveyQuestionAnalytics[] };
export type ServiceAgreementPerformance = { agreement_id:number; agreement_number:string; stakeholder_name?:string; period_start?:string; period_end?:string; agreed_turnaround?:string; feedback_total:number; feedback_open:number; feedback_high_urgency:number; feedback_escalated_to_complaint:number; communications_total:number; feedback_by_type:Array<{ feedback_type:string; c:number }>; note:string };
export type PoctSite = { id:number; site_code?:string; site_name:string; department_id?:number; section_id?:number; location_id?:number; service_area?:string; responsible_staff_id?:number; contact_person?:string; status:string; notes?:string; created_at:string; updated_at?:string };
export type PoctDevice = { id:number; device_code?:string; site_id:number; site_name?:string; equipment_id?:number; equipment_number?:string; device_name:string; device_type:string; manufacturer?:string; model?:string; serial_number?:string; test_menu_summary?:string; installation_date?:string; last_service_date?:string; next_service_due?:string; status:string; notes?:string; created_at:string; updated_at?:string };
export type PoctTest = { id:number; test_code?:string; test_name:string; sample_type?:string; result_unit?:string; method_summary?:string; device_type?:string; clinical_area?:string; is_active:number; created_at:string; updated_at?:string };
export type PoctOperatorAuthorization = { id:number; authorization_number?:string; staff_id:number; staff_name?:string; site_id?:number; site_name?:string; device_id?:number; device_name?:string; test_id?:number; test_name?:string; competency_assessment_id?:number; authorization_level:string; authorized_by_staff_id?:number; authorized_date?:string; expiry_date?:string; restrictions?:string; status:string; created_at:string; updated_at?:string; _expired?:boolean };
export type PoctReagentLot = { id:number; lot_number:string; reagent_name:string; device_id?:number; device_name?:string; test_id?:number; test_name?:string; manufacturer?:string; received_date?:string; opened_date?:string; expiry_date:string; storage_condition?:string; inventory_batch_id?:number; status:string; notes?:string; created_at:string; updated_at?:string; _expired?:boolean };
export type PoctQcMaterial = { id:number; material_code?:string; material_name:string; device_id?:number; device_name?:string; test_id?:number; test_name?:string; lot_number?:string; manufacturer?:string; expiry_date?:string; target_value?:number; acceptable_low?:number; acceptable_high?:number; iqc_material_id?:number; status:string; created_at:string; updated_at?:string };
export type PoctQcResult = { id:number; qc_number:string; site_id?:number; device_id:number; device_name?:string; test_id:number; test_name?:string; qc_material_id?:number; material_name?:string; reagent_lot_id?:number; qc_date:string; qc_time?:string; result_value?:number; expected_result?:string; interpretation?:string; performed_by_staff_id?:number; performed_by_name?:string; reviewed_by_staff_id?:number; reviewed_at?:string; immediate_action?:string; nc_id?:number; capa_id?:number; status:string; created_at:string; updated_at?:string };
export type PoctEqaEvent = { id:number; event_number:string; site_id?:number; device_id?:number; device_name?:string; test_id:number; test_name?:string; eqa_program_id?:number; program_name?:string; cycle_name:string; received_date?:string; due_date?:string; submitted_date?:string; result_received_date?:string; performance_status?:string; findings?:string; corrective_action_required:number; responsible_staff_id?:number; nc_id?:number; capa_id?:number; status:string; created_at:string; updated_at?:string };
export type PoctMaintenanceLog = { id:number; maintenance_number:string; site_id?:number; device_id:number; device_name?:string; maintenance_date:string; maintenance_type:string; description?:string; performed_by_staff_id?:number; performed_by_name?:string; outcome?:string; next_due_date?:string; evidence_file_id?:number; status:string; created_at:string; updated_at?:string };
export type PoctIncident = { id:number; incident_number:string; incident_date:string; site_id?:number; site_name?:string; device_id?:number; device_name?:string; test_id?:number; test_name?:string; reported_by_staff_id?:number; reported_by_name?:string; title:string; description:string; immediate_action?:string; severity:string; outcome?:string; nc_id?:number; capa_id?:number; action_id?:number; status:string; closed_by_staff_id?:number; closed_at?:string; created_at:string; updated_at?:string };
export type PoctMonthlyReview = { id:number; review_number:string; review_month:number; review_year:number; site_id?:number; site_name?:string; summary?:string; qc_summary?:string; eqa_summary?:string; operator_authorization_summary?:string; device_issue_summary?:string; incidents_summary?:string; actions_required?:string; reviewed_by_staff_id?:number; reviewed_at?:string; approved_by_staff_id?:number; approved_at?:string; status:string; created_at:string; updated_at?:string };
export type PoctSummary = { activeSites:number; activeDevices:number; authorizedOperators:number; expiredAuthorizations:number; qcFailuresThisMonth:number; unsatisfactoryEqaEvents:number; openIncidents:number; maintenanceDue:number };
export type NotificationRule = { id:number; rule_code?:string; rule_name:string; module_key:string; trigger_type:string; due_field?:string; reminder_days_before?:number; escalation_days_after?:number; target_role_key?:string; target_position_id?:number; target_staff_id?:number; is_active:number; created_at:string; updated_at?:string };
export type NotificationEvent = { id:number; notification_id:number; event_type:string; event_note?:string; actor_staff_id?:number; actor_user_id?:number; created_at:string };
export type NotificationRecord = { id:number; notification_number?:string; title:string; message?:string; module_key:string; record_type?:string; record_id?:string; severity:string; notification_type:string; due_date?:string; assigned_to_staff_id?:number; assigned_to_user_id?:number; source_rule_id?:number; status:string; acknowledged_by_staff_id?:number; acknowledged_at?:string; resolved_by_staff_id?:number; resolved_at?:string; created_at:string; updated_at?:string; events?:NotificationEvent[]; action_url?:string|null; action_label?:string|null; auto_resolve_key?:string|null };
export type ReviewCalendarItem = { id:number; calendar_number?:string; module_key:string; record_type?:string; record_id?:string; title:string; description?:string; due_date:string; item_type:string; responsible_staff_id?:number; responsible_position_id?:number; status:string; completed_at?:string; created_at:string; updated_at?:string };
export type UserTaskQueueItem = { id:number; task_number?:string; title:string; description?:string; module_key?:string; record_type?:string; record_id?:string; assigned_to_staff_id?:number; assigned_to_user_id?:number; priority:string; due_date?:string; status:string; completed_at?:string; created_at:string; updated_at?:string };
export type NotificationPreference = { id:number; user_id?:number; staff_id?:number; module_key?:string; in_app_enabled:number; digest_enabled:number; email_enabled:number; sms_enabled:number; created_at:string; updated_at?:string };
export type NotificationsSummary = { unreadNotifications:number; urgentNotifications:number; dueToday:number; dueSoon:number; overdue:number; openTasks:number; myOpenTasks:number; pendingApprovals:number; reviewItemsDue:number; followUpsDue:number; byModule:Record<string, number> };
export type LiveAlert = { key:string; module:string; moduleLabel:string; title:string; message:string; detail:string; value:string|null; dueDate:string|null; severity:string; tone:'ok'|'warn'|'crit'|'info'; notificationType:string; itemType:string; recordType:string; recordId:string; sectionId:number|null; sectionName:string|null; responsibleStaffId:number|null; actionUrl:string };
export type LiveAlertGroup = { module:string; moduleLabel:string; total:number; crit:number; warn:number; alerts:LiveAlert[] };
export type LiveAlertsGrouped = { total:number; groups:LiveAlertGroup[] };
export type ReportTemplate = { id:number; template_code?:string; template_name:string; template_type:string; module_key?:string; description?:string; output_format:string; template_config_json?:string; is_active:number; created_at:string; updated_at?:string };
export type ReportRequest = { id:number; request_number:string; report_template_id?:number; report_title:string; module_key:string; date_from?:string; date_to?:string; requested_by_staff_id?:number; status:string; filter_json?:string; summary?:string; generated_file_id?:number; reviewed_by_staff_id?:number; reviewed_at?:string; approved_by_staff_id?:number; approved_at?:string; created_at:string; updated_at?:string; exports?:ReportExport[] };
export type ReportExport = { id:number; export_number:string; report_request_id:number; export_format:string; file_id?:number; exported_by_staff_id?:number; exported_at?:string; status:string; notes?:string; created_at:string };
export type PrintJob = { id:number; print_number:string; module_key?:string; record_type?:string; record_id?:string; print_title:string; print_purpose:string; printed_by_staff_id?:number; printed_at?:string; controlled_copy:number; copy_number?:string; watermark?:string; status:string; created_at:string };
export type EvidencePack = { id:number; pack_number:string; pack_title:string; pack_purpose:string; date_from?:string; date_to?:string; prepared_by_staff_id?:number; reviewed_by_staff_id?:number; reviewed_at?:string; approved_by_staff_id?:number; approved_at?:string; status:string; notes?:string; generated_file_id?:number; created_at:string; updated_at?:string; items?:EvidencePackItem[] };
export type EvidencePackItem = { id:number; evidence_pack_id:number; module_key:string; record_type:string; record_id:string; item_title:string; item_summary?:string; file_id?:number; display_order:number; created_at:string };
export type RecordRetentionRule = { id:number; rule_code?:string; rule_name:string; module_key:string; record_type:string; retention_period_months:number; archive_action:string; is_active:number; notes?:string; created_at:string; updated_at?:string };
export type RecordRetentionReview = { id:number; review_number:string; review_date:string; module_key?:string; record_type?:string; records_reviewed:number; records_due_for_archive:number; records_archived:number; reviewed_by_staff_id?:number; status:string; notes?:string; created_at:string; updated_at?:string };
export type AuditTrailReview = { id:number; review_number:string; review_date:string; date_from:string; date_to:string; module_key?:string; reviewed_by_staff_id?:number; unusual_activity_noted:number; findings_summary?:string; action_required:number; action_id?:number; action_title?:string; action_status?:string; action_due_date?:string; status:string; created_at:string; updated_at?:string };
export type BackupRestoreCheck = { id:number; check_number:string; check_date:string; check_type:string; backup_location?:string; backup_file_name?:string; backup_status?:string; restore_test_status?:string; checked_by_staff_id?:number; findings?:string; action_required:number; action_id?:number; status:string; created_at:string; updated_at?:string };
export type DataIntegrityCheck = { id:number; check_number:string; check_date:string; check_type:string; module_key?:string; records_checked:number; issues_found:number; findings_summary?:string; action_required:number; action_id?:number; status:string; checked_by_staff_id?:number; created_at:string; updated_at?:string };
export type AuditLogRow = { id:number; actor_user_id?:number; action:string; entity:string; entity_id?:string; old_value?:string; new_value?:string; ip_address?:string; device_id?:string; created_at:string };
export type AuditTrailSummary = { total:number; byAction:Array<{ action:string; c:number }>; byEntity:Array<{ entity:string; c:number }>; byActor:Array<{ actor_user_id:number | null; c:number }> };
export type RecordsReportsSummary = { activeReportTemplates:number; reportsGeneratedThisMonth:number; openEvidencePacks:number; pendingApprovals:number; printJobsThisMonth:number; retentionReviewsDue:number; backupChecksThisMonth:number; openIntegrityIssues:number };
export type LabTestCatalog = { id:number; test_code?:string; test_name:string; department_id?:number; section_id?:number; sample_type?:string; container_type?:string; minimum_volume?:string; method_name?:string; method_summary?:string; equipment_id?:number; tat_target_minutes?:number; reportable_range?:string; reference_interval_summary?:string; critical_result_applicable:number; document_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SpecimenAcceptanceCriteria = { id:number; criteria_code?:string; test_catalog_id?:number; sample_type:string; container_type?:string; acceptance_criteria:string; rejection_criteria?:string; transport_condition?:string; stability_summary?:string; document_id?:number; is_active:number; created_by?:number; created_at:string; updated_at?:string };
export type SpecimenRejectionRecord = { id:number; rejection_number:string; rejection_date:string; request_reference?:string; patient_reference?:string; patient_type?:string; department_id?:number; section_id?:number; test_catalog_id?:number; test_name?:string; sample_type?:string; rejection_reason:string; rejected_by_staff_id?:number; communicated_to?:string; communication_date?:string; immediate_action?:string; repeat_sample_requested:number; linked_nc_id?:number; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type CriticalResultRule = { id:number; rule_code?:string; test_catalog_id?:number; analyte_name:string; unit?:string; low_critical_value?:number; high_critical_value?:number; notification_timeframe_minutes?:number; escalation_instruction?:string; is_active:number; created_by?:number; created_at:string; updated_at?:string };
export type CriticalResultNotification = { id:number; notification_number:string; event_date:string; event_time:string; request_reference?:string; patient_reference?:string; patient_type?:string; department_id?:number; section_id?:number; test_catalog_id?:number; analyte_name:string; result_value:string; unit?:string; critical_rule_id?:number; notified_to?:string; notification_method?:string; notified_by_staff_id?:number; notification_time?:string; read_back_confirmed:number; acknowledgement_status:string; escalation_required:number; escalation_notes?:string; linked_nc_id?:number; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type ReferralLaboratory = { id:number; referral_lab_code?:string; referral_lab_name:string; contact_person?:string; phone?:string; email?:string; address?:string; service_scope?:string; accreditation_or_approval_note?:string; agreement_document_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type ReferralTest = { id:number; referral_lab_id:number; test_catalog_id?:number; referral_test_name:string; sample_requirement?:string; expected_tat_days?:number; transport_condition?:string; cost_note?:string; is_active:number; created_by?:number; created_at:string; updated_at?:string };
export type ReferralSendout = { id:number; sendout_number:string; sendout_date:string; referral_lab_id:number; referral_test_id?:number; request_reference?:string; patient_reference?:string; patient_type?:string; sample_type?:string; courier_or_transport?:string; expected_return_date?:string; result_received_date?:string; result_summary?:string; issue_noted?:string; linked_nc_id?:number; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string; _delayed?:boolean };
export type ReportAmendmentLog = { id:number; amendment_number:string; amendment_date:string; request_reference?:string; patient_reference?:string; patient_type?:string; department_id?:number; section_id?:number; test_catalog_id?:number; reason_for_amendment:string; original_report_summary?:string; amended_report_summary?:string; authorized_by_staff_id?:number; communicated_to?:string; communication_date?:string; linked_nc_id?:number; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type ProcessReviewRecord = { id:number; review_number:string; review_period_start:string; review_period_end:string; department_id?:number; section_id?:number; rejection_summary?:string; critical_result_summary?:string; referral_testing_summary?:string; report_amendment_summary?:string; tat_summary?:string; issues_identified?:string; actions_required?:string; reviewed_by_staff_id?:number; approved_by_staff_id?:number; approved_at?:string; status:string; created_by?:number; created_at:string; updated_at?:string };
export type ProcessManagementSummary = { activeTests:number; activeAcceptanceCriteria:number; specimenRejectionsThisMonth:number; openSpecimenRejections:number; criticalResultsThisMonth:number; delayedCriticalNotifications:number; referralSendoutsPending:number; delayedReferralSendouts:number; reportAmendmentsThisMonth:number; pendingProcessReviews:number; preExaminationInstructions:number; sampleReceiptsThisMonth:number; suboptimalReceipts:number; referenceIntervalsDueReview:number; comparabilityStudiesDue:number; openComparabilityIssues:number; activeContingencyPlans:number; contingencyTestsDue:number };
export type PreExaminationInstruction = { id:number; instruction_number:string; title:string; test_catalog_id?:number; sample_type?:string; container_additive?:string; patient_preparation?:string; collection_instructions?:string; transport_condition?:string; stability_summary?:string; storage_condition?:string; status:string; section_id?:number; created_at:string; updated_at?:string };
export type SampleReceiptRecord = { id:number; receipt_number:string; receipt_date:string; receipt_time?:string; request_reference?:string; patient_reference?:string; patient_type?:string; sample_type?:string; section_id?:number; test_catalog_id?:number; received_by_staff_id?:number; condition:string; condition_notes?:string; temperature?:string; request_complete:number; urgent:number; rejection_id?:number; created_at:string; updated_at?:string };
export type ReferenceIntervalRecord = { id:number; record_number:string; test_catalog_id?:number; analyte:string; sample_type?:string; population?:string; lower_limit?:string; upper_limit?:string; unit?:string; clinical_decision_limit?:string; source?:string; effective_date?:string; review_date?:string; status:string; communicated_to_users:number; notes?:string; created_at:string; updated_at?:string };
export type ResultComparabilityStudy = { id:number; study_number:string; study_date:string; test_name?:string; analyte?:string; method_a?:string; method_b?:string; sample_count?:number; acceptance_criteria?:string; outcome?:string; findings?:string; action_taken?:string; conducted_by_staff_id?:number; next_due_date?:string; status:string; created_at:string; updated_at?:string };
export type ContingencyPlan = { id:number; plan_number:string; scenario_type?:string; title:string; trigger_description?:string; response_actions?:string; backup_arrangement?:string; responsible_staff_id?:number; last_tested_date?:string; test_outcome?:string; next_test_due?:string; status:string; notes?:string; created_at:string; updated_at?:string };
export type InformationAsset = { id:number; asset_code?:string; asset_name:string; asset_type:string; owner_staff_id?:number; department_id?:number; section_id?:number; description?:string; data_category?:string; confidentiality_level?:string; storage_location?:string; backup_method?:string; retention_rule_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type InformationSystem = { id:number; system_code?:string; system_name:string; system_type:string; vendor_or_owner?:string; purpose?:string; data_handled?:string; hosting_location?:string; access_method?:string; backup_responsibility?:string; support_contact?:string; criticality?:string; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SystemAccessReviewItem = { id:number; access_review_id:number; staff_id?:number; user_id?:number; system_role?:string; access_status?:string; review_decision?:string; review_notes?:string; created_by?:number; created_at:string };
export type SystemAccessReview = { id:number; review_number:string; system_id:number; review_date:string; review_period_start?:string; review_period_end?:string; reviewed_by_staff_id?:number; users_reviewed:number; access_issues_found:number; inactive_accounts_found:number; excessive_access_found:number; actions_required?:string; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string; items?:SystemAccessReviewItem[] };
export type InformationSecurityIncident = { id:number; incident_number:string; incident_date:string; incident_type:string; system_id?:number; asset_id?:number; reported_by_staff_id?:number; title:string; description:string; immediate_action?:string; severity:string; confidentiality_impact?:string; data_loss_suspected:number; investigation_summary?:string; linked_nc_id?:number; linked_capa_id?:number; linked_action_id?:number; status:string; closed_by_staff_id?:number; closed_at?:string; created_by?:number; created_at:string; updated_at?:string };
export type DataCorrectionRequest = { id:number; request_number:string; request_date:string; system_id?:number; module_key?:string; record_type?:string; record_reference?:string; requested_by_staff_id?:number; correction_reason:string; original_value_summary?:string; requested_correction_summary:string; reviewed_by_staff_id?:number; approved_by_staff_id?:number; approved_at?:string; correction_completed_at?:string; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SystemChangeRequest = { id:number; change_number:string; request_date:string; system_id?:number; change_type:string; title:string; description:string; reason:string; risk_level?:string; requested_by_staff_id?:number; reviewed_by_staff_id?:number; approved_by_staff_id?:number; approved_at?:string; implementation_date?:string; validation_required:number; validation_summary?:string; rollback_plan?:string; linked_action_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SoftwareReleaseRecord = { id:number; release_number:string; system_id:number; version_label:string; release_date:string; release_summary?:string; changes_included?:string; testing_summary?:string; approved_by_staff_id?:number; deployed_by_staff_id?:number; deployment_notes?:string; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SystemValidationRecord = { id:number; validation_number:string; system_id:number; validation_date:string; validation_type:string; scope?:string; test_summary?:string; deviations_found?:string; outcome?:string; approved_by_staff_id?:number; evidence_file_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type SystemDowntimeRecord = { id:number; downtime_number:string; system_id:number; downtime_start:string; downtime_end?:string; duration_minutes?:number; downtime_type?:string; affected_services:string; impact_summary?:string; workaround_used?:string; reported_by_staff_id?:number; resolved_by_staff_id?:number; linked_action_id?:number; linked_nc_id?:number; status:string; created_by?:number; created_at:string; updated_at?:string };
export type InformationManagementReview = { id:number; review_number:string; review_period_start:string; review_period_end:string; review_date:string; information_assets_summary?:string; access_review_summary?:string; security_incident_summary?:string; change_request_summary?:string; downtime_summary?:string; validation_summary?:string; data_integrity_summary?:string; issues_identified?:string; actions_required?:string; reviewed_by_staff_id?:number; approved_by_staff_id?:number; approved_at?:string; status:string; created_by?:number; created_at:string; updated_at?:string };
export type InformationManagementSummary = { activeInformationAssets:number; activeSystems:number; openAccessReviews:number; openSecurityIncidents:number; pendingDataCorrections:number; openChangeRequests:number; validationsPendingApproval:number; downtimeRecordsThisMonth:number; pendingInformationReviews:number };

/* ------------------------------------------------ central Communication Service */

/**
 * A communication thread — one conversation, however many messages it holds.
 *
 * A memo and the three replies it drew are one record to the person who has to
 * account for them, so the thread is what the inbox lists and what the log
 * groups by. `last_message_*` is denormalised onto the thread because an inbox
 * that has to open every conversation to sort them is an inbox nobody sorts.
 */
export type CommunicationThread = {
  id:number; thread_number:string; subject:string; communication_type:string;
  source_module?:string|null; source_record_type?:string|null; source_record_id?:string|null;
  confidentiality:string; status:string;
  started_by_user_id?:number|null; started_by_name?:string|null;
  message_count:number; last_message_at?:string|null; last_message_preview?:string|null;
  last_sender_name?:string|null;
  created_at:string; updated_at?:string|null;
  /** Present on the inbox/thread endpoints: this reader's own state. */
  unread_count?:number; my_recipient_id?:number|null;
  messages?:Communication[];
  participants?:string[];
};

export type Communication = {
  id:number; communication_number:string; thread_id:number; parent_communication_id?:number|null;
  communication_type:string; direction:string; channel:string;
  subject:string; body:string; body_format:string;
  priority:string; confidentiality:string; status:string;
  sender_user_id?:number|null; sender_staff_id?:number|null; sender_name?:string|null;
  sender_external_name?:string|null; sender_external_address?:string|null;
  memo_to_text?:string|null; memo_from_text?:string|null; memo_date?:string|null;
  memo_reference?:string|null; signatory_staff_id?:number|null; signatory_name?:string|null;
  requires_approval:number; approved_by_user_id?:number|null; approved_by_name?:string|null;
  approved_at?:string|null; approval_notes?:string|null;
  requires_acknowledgement:number; acknowledgement_due?:string|null;
  source_module?:string|null; source_record_type?:string|null; source_record_id?:string|null;
  sent_at?:string|null; created_by?:number|null; created_at:string; updated_at?:string|null;
  thread_number?:string|null;
  recipients?:CommunicationRecipient[];
  attachments?:CommunicationAttachment[];
  dispatches?:CommunicationDispatch[];
  events?:CommunicationEvent[];
  /** Counts the register and the thread view show without loading the children. */
  recipient_count?:number; read_count?:number; acknowledged_count?:number;
  attachment_count?:number; reply_count?:number;
  /** This reader's own row, when the endpoint is reading an inbox. */
  my_delivery_status?:string|null; my_read_at?:string|null; my_recipient_id?:number|null;
};

export type CommunicationRecipient = {
  id:number; communication_id:number;
  audience_kind:string; audience_ref?:string|null; audience_label:string;
  user_id?:number|null; staff_id?:number|null; stakeholder_id?:number|null;
  external_address?:string|null;
  delivery_status:string; delivered_at?:string|null; read_at?:string|null;
  replied_at?:string|null; acknowledged_at?:string|null; dismissed_at?:string|null;
  notification_id?:number|null; failure_reason?:string|null;
  created_at:string;
  staff_name?:string|null; user_name?:string|null;
};

export type CommunicationAttachment = {
  id:number; communication_id:number; file_id:number; caption?:string|null;
  original_name?:string|null; mime_type?:string|null; size_bytes?:number|null;
  created_at:string;
};

/**
 * One act of sending, per channel.
 *
 * A memo dispatched in-app AND exported to PDF for WhatsApp is two dispatches,
 * because they carry different evidence: the first can prove delivery, the
 * second can only prove that a document was produced and who produced it.
 * `delivery_confirmed` is therefore nullable on purpose — null means "not
 * claimed", which is the honest answer for every channel SECH_LIMS does not
 * speak itself.
 */
export type CommunicationDispatch = {
  id:number; communication_id:number; channel:string; dispatch_method:string;
  share_format?:string|null; recipient_label?:string|null; external_reference?:string|null;
  delivery_confirmed?:number|null; file_id?:number|null;
  dispatched_by_user_id?:number|null; dispatched_by_name?:string|null;
  dispatched_at:string; notes?:string|null;
  sensitive_release_confirmed:number; sensitive_release_justification?:string|null;
};

export type CommunicationEvent = {
  id:number; communication_id:number; recipient_id?:number|null;
  event_type:string; event_note?:string|null;
  actor_user_id?:number|null; actor_name?:string|null; actor_staff_id?:number|null;
  created_at:string;
};

/** A saved audience an administrator configured, e.g. "Hospital management". */
export type CommunicationAudience = {
  id:number; audience_code:string; audience_name:string; description?:string|null;
  source:string; rule_json?:string|null; member_count?:number;
  is_active:number; created_by?:number|null; created_at:string; updated_at?:string|null;
};

/** One addressable option the compose screen offers, resolved server-side. */
export type CommunicationAudienceOption = {
  kind:string; ref:string|null; label:string; detail?:string|null; recipientCount:number;
};

export type CommunicationTemplate = {
  id:number; template_code:string; template_name:string; communication_type:string;
  subject:string; body:string; default_audience_kind?:string|null; default_audience_ref?:string|null;
  default_channel?:string|null; requires_approval:number; requires_acknowledgement:number;
  confidentiality:string; is_active:number;
  created_by?:number|null; created_at:string; updated_at?:string|null;
};

export type CommunicationSummary = {
  myUnread:number; myThreads:number; myAwaitingAcknowledgement:number;
  awaitingApproval:number; draftsMine:number;
  sentThisMonth:number; inboundThisMonth:number; externalSharesThisMonth:number;
  byType:Array<{ communication_type:string; c:number }>;
  byChannel:Array<{ channel:string; c:number }>;
  byDirection:Array<{ direction:string; c:number }>;
};

/** A row of the Communication Log register. */
export type CommunicationLogRow = Communication & {
  recipients_summary?:string|null; dispatch_summary?:string|null;
  thread_number?:string|null; last_event_at?:string|null;
};

export type SystemHealthSummary = { activeModules:number; totalUsers:number; usersLinkedToStaff:number; usersNotLinkedToStaff:number; openActions:number; overdueActions:number; unreadNotifications:number; overdueCalendarItems:number; recentAuditEvents:number; backupChecksThisMonth:number; openDataIntegrityIssues:number };
export type MyWorkSummary = { myOpenTasks:number; myUnreadNotifications:number; myDueToday:number; myOverdueItems:number; myOpenActions:number; myPendingApprovals:number };
export type SetupHealthSummary = { hasAdminUser:boolean; adminLinkedToStaff:boolean; moduleCount:number; activeModuleCount:number; permissionRowsCount:number; staffCount:number; positionsCount:number; backupConfigured:boolean; warnings:string[] };
export type LinkedRecordView = { outgoing:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string|null; created_at:string }>; incoming:Array<{ id:number; source_module_key:string; source_record_type:string; source_record_id:string; target_module_key:string; target_record_type:string; target_record_id:string; notes?:string|null; created_at:string }> };
export type LaboratoryProfileFull = { id:number; facility_name:string; short_name?:string; motto?:string; registration_number?:string; address?:string; city?:string; country?:string; phone?:string; email?:string; website?:string; accreditation_body?:string; accreditation_number?:string; accreditation_status?:string; legal_status?:string; legal_identity_notes?:string; quality_policy?:string; quality_manual_summary?:string; mission?:string; vision?:string; registration_complete?:number; created_at?:string; updated_at?:string };
export type LaboratoryDocument = { id:number; category:string; doc_type?:string; title:string; file_id?:number|null; reference_number?:string; issuing_authority?:string; issue_date?:string; expiry_date?:string; version?:string; effective_date?:string; notes?:string; linked_document_id?:number|null; uploaded_by?:number; file_name?:string; file_mime?:string; file_size?:number; created_at:string; updated_at?:string };
export type QualityPolicy = { id:number; title:string; policy_statement:string; reference_note?:string; display_order:number; is_active:number; created_by?:number; created_at:string; updated_at?:string };
export type QualityObjective = { id:number; objective:string; target?:string; measure?:string; year?:number|null; responsible_staff_id?:number|null; responsible_name?:string; status:string; review_notes?:string; reference_note?:string; display_order:number; is_active:number; created_by?:number; created_at:string; updated_at?:string };
export type LaboratoryConfig = { profile:LaboratoryProfileFull|null; policies:QualityPolicy[]; objectives:QualityObjective[]; documents:LaboratoryDocument[] };
export type EnvAsset = { id:number; asset_code:string; name:string; asset_type?:string; department_id?:number; section_id?:number; location_id?:number; responsible_section_id?:number; responsible_staff_id?:number; equipment_id?:number; temp_min?:number|null; temp_max?:number|null; humidity_min?:number|null; humidity_max?:number|null; monitoring_frequency?:string; status:string; is_active:number; installation_date?:string; calibration_due_date?:string; device_id?:number|null; floor_plan_x?:number|null; floor_plan_y?:number|null; notes?:string; department_name?:string; section_name?:string; location_name?:string; device_name?:string; device_driver?:string; device_comm?:string; created_at:string; updated_at?:string };
export type EnvDevice = { id:number; device_code:string; name:string; manufacturer?:string; model?:string; serial_number?:string; device_type?:string; communication_method:string; driver_key:string; firmware_version?:string; calibration_status?:string; calibration_certificate_file_id?:number|null; calibration_due_date?:string; battery_status?:string; battery_level?:number|null; signal_strength?:number|null; last_communication_at?:string; location_id?:number|null; asset_id?:number|null; poll_interval_seconds?:number|null; config_json?:string; is_active:number; notes?:string; asset_name?:string; location_name?:string; created_at:string; updated_at?:string };
export type EnvReading = { id:number; asset_id:number; device_id?:number|null; source:string; temperature?:number|null; humidity?:number|null; battery_level?:number|null; signal_strength?:number|null; recorded_at:string; recorded_by_staff_id?:number|null; status:string; observation?:string; corrective_action?:string; manual_reason?:string; signature?:string; created_at:string };
export type EnvAlert = { id:number; asset_id?:number; device_id?:number|null; alert_type:string; severity:string; message?:string; value?:number|null; status:string; triggered_at:string; acknowledged_by_staff_id?:number|null; acknowledged_at?:string; resolved_at?:string; excursion_id?:number|null; asset_name?:string; asset_code?:string; device_name?:string; created_at:string };
export type EnvExcursion = { id:number; asset_id:number; device_id?:number|null; parameter:string; acceptable_min?:number|null; acceptable_max?:number|null; started_at:string; ended_at?:string; max_value?:number|null; min_value?:number|null; duration_minutes?:number|null; status:string; investigation_status?:string; acknowledged_by_staff_id?:number|null; nc_id?:number|null; capa_id?:number|null; asset_name?:string; asset_code?:string; nc_number?:string; capa_number?:string; created_at:string; updated_at?:string };
export type EnvDashboardCard = { id:number; asset_code:string; name:string; asset_type?:string; location_name?:string; section_name?:string; temp_min?:number|null; temp_max?:number|null; humidity_min?:number|null; humidity_max?:number|null; temperature?:number|null; humidity?:number|null; status:string; trend:string; last_updated?:string|null; source?:string|null; device_name?:string; device_battery?:number|null; device_signal?:number|null; device_last_comm?:string|null };
export type EnvDashboard = { summary:{ totalAssets:number; normal:number; warning:number; critical:number; offline:number; activeAlerts:number; criticalAlerts:number; openExcursions:number; pollingEnabled:boolean }; cards:EnvDashboardCard[] };
export type EnvSettings = { id:number; polling_enabled:number; default_poll_interval_seconds:number; excursion_nc_minutes:number; battery_low_threshold:number; no_comm_minutes:number; prevent_expired_devices:number; floor_plan_file_id?:number|null; email_enabled:number; updated_at?:string };
export type EnvEscalationRule = { id:number; name:string; severity:string; delay_minutes:number; channel:string; recipients?:string; is_active:number; created_at:string; updated_at?:string };
export type EnvNotificationQueueItem = { id:number; alert_id?:number|null; rule_id?:number|null; rule_name?:string; channel:string; recipients?:string; subject?:string; body?:string; severity?:string; status:string; attempts:number; error?:string; scheduled_at?:string; sent_at?:string; created_at:string };
/** What one asset is charted for, and the range it must stay inside. */
export type EnvAssetParameter = {
  id:number; asset_id:number; parameter:string; label:string; unit?:string|null;
  min_value?:number|null; max_value?:number|null; decimal_places?:number|null;
  display_order:number; is_active:number;
};
export type EnvChannel = { key:string; label:string; ready:boolean };
export type EnvInsight = { asset_id:number|null; asset_name:string; category:string; severity:string; message:string; recommendation?:string; maintenance:boolean };
export type EnvReportType = { key:string; label:string };

/* ============================================================================
   Unit activities, duty reminders and the sound catalogue
   ========================================================================= */
export type UnitActivity = { id:number; activity_code:string; name:string; description?:string|null; instructions?:string|null; category:string; department_id?:number|null; section_id?:number|null; bench_id?:number|null; equipment_id?:number|null; environmental_asset_id?:number|null; monitoring_item_id?:number|null; target_module_key?:string|null; target_route?:string|null; frequency:string; interval_days?:number|null; weekdays?:string|null; day_of_month?:number|null; months?:string|null; shift_codes?:string|null; due_time?:string|null; grace_minutes:number; assign_mode:string; responsible_staff_id?:number|null; performer_tier?:string; priority:string; evidence_required:number; notify_leadership:number; sound_key?:string|null; redesign_status:string; redesign_note?:string|null; simplicity_rating?:number|null; redesign_flagged_by?:number|null; redesign_flagged_at?:string|null; estimated_minutes?:number|null; is_active:number; created_by?:number|null; created_at:string; updated_at?:string|null; section_name?:string|null; bench_name?:string|null; equipment_name?:string|null; responsible_name?:string|null; avg_ease?:number|null; completion_rate?:number|null; missed_count?:number|null };
export type ActivityOccurrence = { id:number; activity_id:number; period_key:string; occurrence_date:string; window_start:string; window_end:string; due_at?:string|null; section_id?:number|null; status:string; completed_at?:string|null; completed_by_staff_id?:number|null; completion_note?:string|null; linked_record_type?:string|null; linked_record_id?:string|null; evidence_file_id?:number|null; reminded_at?:string|null; escalated_at?:string|null; missed_flagged_at?:string|null; created_at:string; updated_at?:string|null; activity_name?:string; activity_code?:string; category?:string; frequency?:string; interval_days?:number|null; priority?:string; instructions?:string|null; target_route?:string|null; target_module_key?:string|null; section_name?:string|null; estimated_minutes?:number|null; evidence_required?:number; performer_tier?:string; sound_key?:string|null; redesign_status?:string; assignment_source?:string; is_watcher?:number; shift_code?:string|null; bench_name?:string|null; done_count?:number|null; completed_by_name?:string|null; assignee_names?:string|null };
/**
 * One activity in a unit's routine programme, as the portal reads it: the
 * definition, the tier of staff competent to perform it, and whether THIS
 * reader is one of them.
 */
export type RoutineActivity = {
  id:number; activity_code:string; name:string; description?:string|null; instructions?:string|null;
  category:string; frequency:string; interval_days?:number|null; due_time?:string|null;
  section_id?:number|null; section_name?:string|null; bench_name?:string|null;
  equipment_name?:string|null; target_route?:string|null; target_module_key?:string|null;
  performer_tier:string; assign_mode:string; priority:string; estimated_minutes?:number|null;
  evidence_required?:number; is_active:number;
  /** Whether the signed-in reader holds the tier this activity asks for. */
  mayPerform:boolean;
  /** Their most recent occurrence of it, when there is one. */
  last_done_at?:string|null; last_done_by?:string|null;
  /** Open occurrence for this reader right now, if any. */
  open_occurrence_id?:number|null; open_occurrence_status?:string|null; open_occurrence_due?:string|null;
};

export type RoutineWorkResponse = {
  date:string;
  duty:DutyContext;
  /** The tiers this reader may perform, and whether they may see the unit view. */
  tiers:{ general:boolean; technical:boolean; supervisory:boolean; oversight:boolean };
  /** Occurrences assigned to this reader, open or closed today. */
  mine:ActivityOccurrence[];
  /** The unit's programme — every active activity for their unit. */
  programme:RoutineActivity[];
  counts:{ due:number; done:number; missed:number; blocked:number; programme:number };
  /** The unit whose programme is being shown, which is not always the reader's own. */
  sectionId?:number|null; sectionName?:string|null;
  units?:RoutineUnit[]; canChooseUnit?:boolean;
};

/**
 * A job description as the portal and Personnel Management read it: the
 * controlled document itself, plus the post or person it describes.
 */
export type JobDescriptionDoc = {
  id:number; document_code?:string|null; title:string; document_type:string; status:string;
  next_review_date?:string|null;
  applies_to_position_id?:number|null; applies_to_staff_id?:number|null;
  position_title?:string|null; staff_name?:string|null;
  current_version_id?:number|null; version_number?:string|null; version_label?:string|null;
  effective_date?:string|null; file_id?:number|null; file_name?:string|null;
  owner_name?:string|null; created_at?:string; updated_at?:string|null;
};

/* ── Staff files ─────────────────────────────────────────────────────────
   One folder per member of staff: the papers held on file and the records the
   system produced about them, each with the means to open it. */
export type StaffFileOpen =
  | { kind:'file'; fileId:number; fileName?:string|null; mimeType?:string|null }
  | { kind:'document'; documentId:number; versionId:number }
  | { kind:'sheet'; path:string };

export type StaffFileItem = {
  key:string; id:number; category:string; record_type:string; reference?:string|null;
  title:string; date?:string|null; expiry?:string|null; status?:string|null;
  source:'uploaded'|'system'; file_name?:string|null; detail?:string|null; version?:string|null;
  can_open:boolean; open:StaffFileOpen;
};

export type StaffFileRegisterRow = {
  id:number; employee_no?:string|null; full_name:string; designation?:string|null; job_title?:string|null;
  unit?:string|null; section_name?:string|null; personnel_category?:string|null; appointment_type?:string|null;
  appointment_date?:string|null; professional_licence?:string|null; licence_expiry_date?:string|null;
  availability_status?:string|null; is_active:number; staff_file_location?:string|null;
  document_count:number; pending_verification:number; expired_documents:number; record_count:number;
};

export type StaffFile = {
  staff:Record<string, any>;
  positions:Array<{ title:string; assignment_type:string; is_active:number }>;
  items:StaffFileItem[];
  counts:Record<string, number>;
  categories:string[];
  visibility:Record<string, boolean>;
  mayPrintFile:boolean;
  hasSignature:boolean;
};

/** The register view: what exists, and which active posts have nothing. */
export type JobDescriptionRegister = {
  documents: JobDescriptionDoc[];
  gaps: Array<{ id:number; title:string; staff_count:number }>;
};

export type ActivityAssignee = { id:number; occurrence_id:number; staff_id:number; user_id?:number|null; assignment_source:string; shift_code?:string|null; bench_name?:string|null; is_watcher:number; notified_at?:string|null; staff_name?:string|null };
export type ActivityFeedback = { id:number; activity_id:number; occurrence_id?:number|null; staff_id?:number|null; ease_rating?:number|null; minutes_taken?:number|null; comment?:string|null; created_at:string; staff_name?:string|null; activity_name?:string|null };
export type DutyContext = { date:string; month:string; shiftCode:string|null; shiftLabel:string|null; onDuty:boolean; sectionId:number|null; sectionName:string|null; benchName:string|null; assignmentSource:string|null; rosterStatus:string|null; rosterCarriedForward:boolean; benchCarriedForward:boolean };
export type DutyTodoResponse = { date:string; greetingName:string|null; duty:DutyContext; mine:ActivityOccurrence[]; watching:ActivityOccurrence[]; scheduleTasks:ScheduleObligation[]; counts:{ due:number; done:number; overdue:number; missed:number; watching:number }; sounds:{ event:string; soundKey:string }[]; briefingSeen:boolean };
export type ScheduleObligation = { kind:string; kindLabel:string; month:string; monthLabel:string; sectionId:number|null; sectionName:string|null; dueDate:string; daysRemaining:number; status:string; prepared:boolean; carriedForward:boolean; scheduleId:number|null; ownerRoleHint:string; actionUrl:string; isMine:boolean; message:string };
export type SchedulingPolicy = { id:number; roster_due_days_before:number; reassignment_due_days_before:number; bench_due_days_before:number; reminder_lead_days:number; auto_carry_forward:number; bench_inherit_gaps:number; activity_generation_days:number; missed_grace_hours:number; notify_leadership_daily:number; briefing_hour:number; rotation_enabled:number; rotation_staff_frequency:string; rotation_rotate_unit_heads:number; rotation_head_frequency:string; rotation_notes?:string|null; updated_by?:number|null; updated_at?:string|null };
export type ActingUnitHead = { id:number; section_id:number; section_name?:string; acting_staff_id:number; acting_name?:string; substantive_head_staff_id?:number|null; substantive_head_name?:string|null; start_date:string; end_date:string; reason?:string|null; status:string; in_force?:boolean; created_at:string; updated_at?:string|null };
export type UnitSupervisor = { section_id:number; section_name:string; department_name?:string|null; substantive_head_staff_id?:number|null; substantive_head_name?:string|null; acting:boolean; acting_id?:number|null; effective_staff_id?:number|null; effective_name?:string|null; acting_from?:string|null; acting_until?:string|null; reason?:string|null };
export type UnitSupervisors = { onDate:string; units:UnitSupervisor[] };
export type SupplierEvalFrameworkGroup = { id:number; framework_id:number; group_title:string; group_description?:string|null; weight:number; display_order:number; is_active:number };
export type SupplierEvalFrameworkElement = { id:number; framework_id:number; group_id?:number|null; element_code?:string|null; element_text:string; performance_criteria?:string|null; weight:number; is_critical:number; display_order:number; is_active:number };
export type SupplierEvalFramework = { id:number; framework_code:string; title:string; category?:string|null; version_label:string; purpose?:string|null; scope?:string|null; max_score:number; pass_threshold_percent:number; minimum_element_score?:number|null; critical_elements_must_pass:number; validity_months:number; requires_review:number; status:string; effective_date?:string|null; next_review_date?:string|null; approved_by_staff_id?:number|null; approved_by_name?:string|null; approved_at?:string|null; created_at:string; updated_at?:string|null; element_count?:number; group_count?:number; evaluation_count?:number; evaluations_raised?:number; groups?:SupplierEvalFrameworkGroup[]; elements?:SupplierEvalFrameworkElement[] };
export type SupplierEvalItem = { id:number; assessment_id:number; framework_element_id?:number|null; group_title?:string|null; element_code?:string|null; element_text:string; performance_criteria?:string|null; score?:number|null; max_score:number; weight:number; is_critical:number; not_applicable:number; remarks?:string|null; display_order:number };
export type SupplierEvalScoreSummary = { elementsTotal:number; elementsApplicable:number; elementsAssessed:number; earned:number; possible:number; percent:number|null; criticalFailures:number; elementsBelowFloor:number; passThreshold:number; criticalMustPass:boolean; minimumElementScore:number|null; recommendedRating?:string|null };
export type SupplierEvalAssessment = { id:number; evaluation_number:string; supplier_id:number; supplier_name?:string; supplier_code?:string; framework_id?:number|null; framework_code?:string; framework_title?:string|null; framework_version?:string|null; evaluation_date:string; period_label?:string|null; purpose?:string|null; evaluator_staff_id?:number|null; evaluator_name?:string|null; reviewer_staff_id?:number|null; reviewer_name?:string|null; max_score:number; pass_threshold_percent:number; total_score?:number|null; score_percent?:number|null; elements_total:number; elements_assessed:number; critical_failures:number; rating?:string|null; status:string; findings?:string|null; action_required?:string|null; next_evaluation_due?:string|null; reviewer_comments?:string|null; reviewed_at?:string|null; completed_at?:string|null; created_at:string; updated_at?:string|null; items?:SupplierEvalItem[]; score_summary?:SupplierEvalScoreSummary };
export type ScheduleCarryForward = { id:number; kind:string; month:string; section_id:number; source_id?:number|null; created_id?:number|null; reason:string; detail?:string|null; created_at:string; section_name?:string|null };
export type NotificationSound = { id:number; sound_key:string; label:string; description?:string|null; tone_spec?:string|null; file_id?:number|null; is_system:number; is_active:number; display_order:number; created_at:string; updated_at?:string|null };
export type SoundPreferences = { scope:'laboratory'|'user'; user_id?:number|null; enabled:number; volume:number; desktop_enabled:number; mobile_enabled:number; repeat_count:number; quiet_hours_start?:string|null; quiet_hours_end?:string|null; daily_briefing_enabled:number; sound_todo:string; sound_reminder:string; sound_overdue:string; sound_critical:string; sound_schedule:string; sound_briefing:string; updated_at?:string|null };
export type SoundSettingsResponse = { effective:SoundPreferences; laboratory:SoundPreferences; user:SoundPreferences|null; sounds:NotificationSound[] };

/* ============================================================================
   System Audit
   ========================================================================= */
export type SystemAuditFlag = { id:number; flag_key:string; category:string; check_key:string; severity:string; module_key?:string|null; title:string; detail?:string|null; record_type?:string|null; record_id?:string|null; section_id?:number|null; responsible_staff_id?:number|null; due_date?:string|null; action_url?:string|null; status:string; first_seen_at:string; last_seen_at:string; occurrences:number; acknowledged_by?:number|null; acknowledged_at?:string|null; resolved_at?:string|null; resolution_note?:string|null; auto_cleared_at?:string|null; section_name?:string|null; responsible_name?:string|null; acknowledged_by_name?:string|null };
export type SystemAuditScan = { id:number; started_at:string; finished_at?:string|null; duration_ms?:number|null; checks_run:number; flags_found:number; flags_new:number; flags_cleared:number; triggered_by?:number|null; detail?:string|null; triggered_by_name?:string|null };
export type SystemAuditCheck = { key:string; label:string; category:string; description:string; severity:string; moduleKey?:string; openFlags:number; lastSeenAt:string|null };
export type SystemAuditSummary = { generatedAt:string; flags:{ open:number; acknowledged:number; critical:number; high:number; medium:number; low:number; newToday:number; resolvedToday:number }; byCategory:Array<{ category:string; label:string; count:number; critical:number }>; byModule:Array<{ module_key:string; count:number }>; trail:{ eventsToday:number; eventsThisWeek:number; actors:number; entities:number; lastEventAt:string|null }; activities:{ dueToday:number; doneToday:number; missedThisWeek:number; flaggedForRedesign:number }; schedules:{ pending:number; overdue:number; carriedForwardThisMonth:number }; lastScan:SystemAuditScan|null };
export type SystemAuditTrailEntry = AuditLogRow & { actor_name?:string|null; actor_username?:string|null; module_key?:string|null; action_url?:string|null; summary?:string|null };
export type SystemAuditTrailResponse = { entries:SystemAuditTrailEntry[]; total:number; offset:number; limit:number; actions:string[]; entities:string[]; actors:Array<{ id:number; name:string }> };

/* ============================================================================
   Routine work — the monthly log sheet
   ----------------------------------------------------------------------------
   Shared by the portal, the Facilities & Safety screens and the Equipment
   module, because all three draw the same grid and a second definition of it
   would drift within a release.
   ========================================================================= */

export type LogSheetRow = {
  id:number; sheet_id:number; row_key:string; label:string;
  row_type:'numeric'|'tick'|'text';
  unit?:string|null; min_value?:number|null; max_value?:number|null;
  slots:string[]; cadence:'daily'|'weekly';
  source_ref?:string|null; display_order:number;
};

export type LogSheetCell = {
  id:number; sheet_id:number; row_id:number; day:number; slot:string;
  value_num?:number|null; value_text?:string|null; status:string;
  initials?:string|null; note?:string|null; source:string;
  confidence?:number|null; needs_review:number;
  recorded_by_staff_id?:number|null; recorded_by_name?:string|null;
  recorded_at:string; reading_time?:string|null;
  /** When the entry was first made — what the correction window is measured from. */
  first_recorded_at?:string|null;
  excursion_id?:number|null; environmental_reading_id?:number|null;
  /** How many times this entry has been changed after it had settled. */
  amendment_count?:number|null;
  last_amended_at?:string|null;
  last_amend_reason?:string|null;
};

/**
 * A trend across the month that no single reading shows.
 *
 * Every reading in range and the fridge failing anyway is the case these
 * exist for: a drift has a direction, and by the time one reading breaches,
 * the contents have been out of range for days.
 */
export type SheetTrend = {
  rowId:number; rowLabel:string; unit:string|null; slot:string|null;
  kind:'rising'|'falling'|'shift'|'approaching_limit'|'widening';
  severity:'watch'|'act';
  summary:string; meaning:string;
  from:{ day:number; value:number };
  to:{ day:number; value:number };
  points:number;
};

export type LogSheet = {
  id:number; sheet_kind:'environmental'|'decontamination'|'equipment_maintenance';
  subject_type:string; subject_id:number; section_id?:number|null;
  month:string; monthLabel:string; days:number;
  title:string; subtitle?:string|null;
  status:'open'|'submitted'|'verified'|'archived'; locked:boolean;
  sectionName?:string|null;
  submitted_by_staff_id?:number|null; submittedByName?:string|null; submitted_at?:string|null;
  verified_by_staff_id?:number|null; verifiedByName?:string|null; verified_at?:string|null;
  verification_comments?:string|null;
  /**
   * The laboratory's own reading window, in minutes past midnight. The grid
   * greys exactly the cells the server would refuse, rather than guessing.
   */
  amDueAt?:number; pmDueAt?:number; pmOpensAt?:number;
  nc?:{ id:number; nc_number:string; status:string }|null;
  signature?:{ id:number; signer_name?:string|null; signed_at:string; meaning?:string|null; staff_id?:number|null; signature_image_file_id?:number|null; image?:string|null }|null;
  attachment?:{ id:number; original_name:string; mime_type?:string|null; size_bytes:number }|null;
  attachment_file_id?:number|null; attachment_kind?:string|null;
  extraction_status:string; extraction_note?:string|null;
  archive_id?:number|null; archived_at?:string|null;
};

/** What is recorded and what is not — computed for the person signing it off. */
export type LogSheetCompleteness = {
  expected:number; recorded:number; percent:number;
  missing:Array<{ rowId:number; label:string; day:number; slot:string }>;
  missingCount:number; breaches:number; unexplainedBreaches:number;
  needsReview:number; monthEnded:boolean;
};

export type LogSheetPayload = {
  sheet:LogSheet; rows:LogSheetRow[]; cells:LogSheetCell[];
  completeness:LogSheetCompleteness;
  trends?:SheetTrend[];
  permissions?:{ canRecord:boolean; canVerify:boolean; canAmend?:boolean; canReopen?:boolean; canImport?:boolean; canRaiseNc:boolean; tier:string };
};

/** What came back from writing cells, including what was refused and why. */
export type SaveCellsOutcome = {
  saved:number; cleared:number; amended:number;
  breaches:Array<{ day:number; slot:string; label:string; value:string; status:string }>;
  excursions:number[];
  refused:Array<{ day:number; slot:string; label:string; reason:string }>;
};

/** One change made to an entry after the day it belonged to. */
export type LogCellAmendment = {
  id:number; sheet_id:number; row_id:number; day:number; slot:string;
  action:'amend'|'delete';
  row_label?:string|null; unit?:string|null;
  old_value_num?:number|null; old_value_text?:string|null; old_status?:string|null; old_note?:string|null;
  new_value_num?:number|null; new_value_text?:string|null; new_status?:string|null;
  reason:string;
  amended_by_name?:string|null; originally_by_name?:string|null;
  old_recorded_at?:string|null; amended_at:string;
};

export type LogSheetSummary = {
  subject:Record<string, unknown> & { id:number; subject_name?:string };
  sheet:LogSheet|null;
  completeness:LogSheetCompleteness|null;
};

export type LogSheetIndex = {
  kind:string; month:string; sectionId:number|null;
  sheets:LogSheetSummary[];
  canVerify?:boolean; canRecord?:boolean;
  /**
   * Removing a schedule, or a month already charted against it. Reserved to the
   * posts that answer for the whole laboratory, and kept off the bench's screen.
   */
  canDelete?:boolean;
  /** The units this reader may work in, and whether they may switch at all. */
  units?:RoutineUnit[]; canChooseUnit?:boolean;
  settings?:Record<string, unknown>|null;
};

/** A unit a reader may open a routine register for. */
export type RoutineUnit = { id:number; name:string };

/** One cell being written. `done:false` asserts it was NOT done — not a blank. */
export type LogCellInput = {
  rowId?:number; rowKey?:string; day:number; slot:string;
  value?:number|string|null; text?:string|null;
  done?:boolean|null; na?:boolean|null;
  note?:string|null; initials?:string|null; readingTime?:string|null;
  source?:string|null;
  /** Withdraw the entry rather than change it. */
  clear?:boolean;
  /** Why a closed day's entry is being changed. Required once the day has ended. */
  amendReason?:string|null;
};

/* ---------------------------------------------------------- decontamination */

export type DecontaminationDefinition = {
  id:number; definition_code:string; name:string;
  scope:'general'|'unit'; section_id?:number|null; section_name?:string|null;
  bench_id?:number|null; surface_type?:string|null;
  frequency:string; decontaminant?:string|null; method?:string|null;
  instructions?:string|null; contact_time_minutes?:number|null;
  performer_tier:string; framework_key?:string|null;
  activity_id?:number|null; is_active:number;
  /** Present when the list was asked for on behalf of one unit. */
  effective_frequency?:string; effective_decontaminant?:string|null;
  is_excluded?:number; exclusion_reason?:string|null; unit_setting_id?:number|null;
};

/* -------------------------------------------------------------- IQC portal */

export type IqcBoardControl = {
  id:number; materialName:string; materialCode:string;
  testName:string; levelLabel?:string|null; lotNumber:string;
  controlType:string; ruleProfile:string; frequency?:string|null;
  equipmentId?:number|null; equipmentName?:string|null; equipmentNumber?:string|null;
  expiryDate?:string|null; expired:boolean;
  /** 'prospective' (a lot in use) or 'retrospective' (history being entered). */
  recordingBasis?:string|null;
  analyteCount:number;
  entryMethods:string[]; preferredEntryMethod?:string|null;
  feedId?:number|null; importLayoutId?:number|null;
  runsToday:Array<{ id:number; run_number:string; status:string; run_time?:string|null; reviewed_at?:string|null; patient_results_released?:number|null; entry_method?:string|null; operator_name?:string|null }>;
  doneToday:boolean; statusToday?:string|null; pendingReview:boolean;
  lastRunDate?:string|null;
};

export type IqcBoard = {
  date:string; sectionId:number|null;
  groups:Array<{ key:string; equipmentId?:number|null; name:string; equipmentNumber?:string|null; controls:IqcBoardControl[] }>;
  counts:{ controls:number; due:number; done:number; failed:number; pendingReview:number; expired:number; pendingFeed:number };
  misfiled:Array<{ id:number; materialName:string; equipmentName?:string|null; why:string }>;
  canPerform:boolean; canReview:boolean; canDefine?:boolean;
  sectionName?:string|null;
  message?:string;
};

/** One parameter of a control, as offered for charting in the portal. */
export type IqcChartAnalyte = {
  id:number; analyte:string; unit:string|null; decimal_places:number|null;
  target_mean:number|null; target_sd:number|null; expected_result?:string|null;
  is_qualitative:number|null;
};

/**
 * Which of a unit's examinations are controlled, and which are not.
 *
 * The unit's own test menu is the denominator: ISO 15189:2022 §7.3.7.1 asks for
 * a QC procedure for each examination, so a test with no control against it is
 * a gap the unit head can see and close.
 */
export type IqcCoverageControl = {
  id:number; materialName:string; testName:string; levelLabel:string|null;
  lotNumber:string; controlType:string; equipmentName:string|null;
  expiryDate:string|null; expired:boolean;
  /** 'prospective' (a lot in use) or 'retrospective' (history being entered). */
  recordingBasis?:string|null;
  analytes:number;
  /** Parameters with no SD: recorded, but not yet judged by Westgard. */
  analytesWithoutLimits:number;
};

export type IqcCoverageTest = {
  id:number; testCode:string|null; testName:string; methodName:string|null;
  equipmentId:number|null; equipmentName:string|null; equipmentNumber:string|null;
  controls:IqcCoverageControl[];
  covered:boolean;
  needingLimits:number;
};

export type IqcCoverage = {
  sectionId:number|null; sectionName:string|null;
  tests:IqcCoverageTest[];
  unlisted:IqcCoverageControl[];
  equipment:Array<{ id:number; name:string; equipmentNumber:string|null }>;
  counts:{ tests:number; covered:number; uncovered:number; controls:number; needingLimits:number; unlisted:number };
  canDefine:boolean;
  message:string|null;
};

/** What a paste, an upload or an instrument message was understood to mean. */
export type IqcMapping = {
  orientation?:'rows'|'columns';
  readings:Array<{ analyteId:number; analyte:string; unit:string|null; value:number|null; qualitativeResult?:string|null; raw:string }>;
  unmatchedLabels:string[];
  missingAnalytes:Array<{ analyteId:number; analyte:string }>;
  matched:number;
  /**
   * The transmission these readings came off, when they came off one.
   *
   * Absent for a pasted sheet, an uploaded file or a photographed printout —
   * which is how the run form knows whether there is a stated run time to take.
   */
  message?:{
    id:number; sample_id?:string|null; lot_number?:string|null;
    received_at?:string|null; instrument_run_at?:string|null;
    [key:string]:unknown;
  };
  preview?:unknown[][];
  totalRows?:number;
  skipRows?:number;
};

export type IqcFeedMessage = {
  id:number; feed_id?:number|null; feed_name?:string|null; protocol?:string|null;
  equipment_name?:string|null; received_at:string;
  sample_id?:string|null; lot_number?:string|null; instrument_run_at?:string|null;
  parsed_values?:Array<{ analyte:string; value:number|string; unit?:string; flag?:string }>|null;
  iqc_material_id?:number|null; material_name?:string|null; test_name?:string|null; level_label?:string|null;
  iqc_run_id?:number|null; status:string; status_note?:string|null;
};

/* ------------------------------------------------------ equipment maintenance */

/**
 * A unit's own instruments, and what ISO 15189 says each kind is owed.
 *
 * The duties differ by archetype and pretending otherwise is how a fridge ends
 * up in an IQC picker: an analyser owes calibration, verification, uncertainty,
 * IQC and EQA; a fridge owes acceptance, monitoring, maintenance and
 * certification. Both owe something, and the screen says which.
 */
export type EquipmentDutyState = {
  duty:string; label:string; clause:string; hint:string;
  /** False for a duty this system holds no record type for — listed, not judged. */
  tracked:boolean;
  /** Whether a programme exists at all. Distinct from whether it is up to date. */
  setUp:boolean|null;
  detail:string|null;
  dueDate:string|null;
  dueState:'overdue'|'due_soon'|'scheduled'|'unscheduled'|null;
};

export type UnitEquipmentItem = {
  id:number; name:string; equipmentNumber:string|null;
  manufacturer:string|null; model:string|null; serialNumber:string|null;
  status:string; archetype:string; category:string|null;
  locationName:string|null; custodianName:string|null;
  duties:EquipmentDutyState[];
  gaps:string[]; overdue:string[]; dueSoon:string[];
  maintenanceTasks:number;
};

export type UnitEquipmentOverview = {
  sectionId:number|null; sectionName:string|null; isUnitHead:boolean;
  equipment:UnitEquipmentItem[];
  counts:{
    items:number; withGaps:number; overdue:number; dueSoon:number;
    needMaintenanceTasks:number; needCalibration:number; needVerification:number; outOfService:number;
  };
  message:string|null;
};


export type MaintenanceTask = {
  id:number; equipment_id:number; equipment_name?:string; equipment_number?:string;
  schedule_id?:number|null; maintenance_kind:'routine'|'scheduled';
  task_text:string; guidance?:string|null; frequency:string;
  performer_tier:string; provider_type?:string|null; consumable?:string|null;
  display_order:number; framework_key?:string|null; is_active:number;
  provider_name?:string|null; next_due_date?:string|null;
};
