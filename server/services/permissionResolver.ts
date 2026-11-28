/**
 * Central RBAC decision point — one model, two layers.
 *
 * Every permission question in SECH_LIMS — API middleware, the effective
 * permission map the client uses to hide features, and the module filters on
 * dashboards and alert feeds — is answered here, so the server and the UI can
 * never disagree about what a user may do.
 *
 * ── Why this was rewritten ────────────────────────────────────────────────
 * Access used to be assembled from four independent sources that could all
 * disagree with one another: a role default, a position grant, a technical
 * authorization level, and a personal override. Because the first three could
 * only ever ADD, a role set to "no access" was silently re-opened by a
 * position or an authorization, and nobody looking at any single screen could
 * say what a person could actually do. That is how staff ended up seeing
 * workspaces nobody meant to give them.
 *
 * There are now exactly two layers, and they are ordered:
 *
 *   1. ACCESS PROFILE — the single cohort decision. Every user resolves to
 *      exactly one profile, so two cohorts can never contradict each other.
 *      A profile is a row in `roles`; an organogram position may be mapped to
 *      a profile (`positions.access_profile_role_id`), and when the person's
 *      active primary position carries such a mapping it is the profile that
 *      applies. Otherwise the profile on their user account applies. One
 *      decision, always.
 *
 *   2. INDIVIDUAL — a person-specific override that SUPERSEDES the profile,
 *      to allow or to deny. This is the only thing that can overrule layer 1,
 *      and it always wins.
 *
 * Technical authorizations no longer grant permissions. They remain the
 * competency record ISO 15189 asks for — who is authorised to perform, review,
 * verify or approve technical work — but a competency record silently widening
 * somebody's software rights was one of the contradictions this model removes.
 * If a person needs the rights, they are granted on their profile or as an
 * individual override, where they can be seen.
 *
 * Four invariants hold on top of the layers:
 *
 *  a. `view` is the floor. No action on an area is possible without the right
 *     to view it. A user who cannot open a record cannot print it, export it,
 *     edit it or approve it either.
 *  b. A decision recorded against a MODULE cascades to every feature inside
 *     it, allow or deny. "No access to Documents" means no access to any part
 *     of Documents.
 *  c. A module's access is the union of its features, so a module-level route
 *     guard keeps working once the module has been split up.
 *  d. A disabled module, or an inactive user, grants nothing at all.
 */
import { getDb, accessEpoch } from '../db/database.js';
import { MODULES, PERMISSION_ACTIONS } from '../../shared/constants/modules.js';
import { FEATURES, featuresOfModule, isFeatureKey, getFeature, LEVEL_ACTIONS, levelForActions, type AccessLevel } from '../../shared/constants/features.js';

export type PermissionDecision = { allowed: boolean; source: string; reason: string };

/** Effective permissions for one user: module key → the actions they may take. */
export type PermissionMap = Record<string, string[]>;

/**
 * `view` is a prerequisite for every other action. Granting "print" without
 * "view" used to let a user print a record the system refused to show them.
 */
export const BASE_ACTION = 'view';

/** Where a decision came from, in the words the screens use. */
export const SOURCE_PROFILE = 'Access profile';
export const SOURCE_INDIVIDUAL = 'Individual override';
export const SOURCE_DERIVED = 'Derived';
export const SOURCE_NONE = 'Not granted';

type Grant = { allowed: boolean; source: string; reason: string };

/** Every key a permission may be granted on: modules and features alike. */
const ALL_PERM_KEYS: string[] = [...MODULES.map(m => m.key), ...FEATURES.map(f => f.key)];

/**
 * Everything a person's access is built from: their grade, and the posts.
 *
 * THE TWO LANES. A staff member IS exactly one PRIMARY ROLE — their grade —
 * and that is what the account carries. On top of it they may HOLD one or
 * more POSITIONS, and the access a post carries is a SECONDARY role.
 *
 * The two are added, not swapped. A post is the senior statement of what
 * somebody does, so it is what their access reads as; but it is narrow by
 * design — the Stores Officer profile says nothing about the bench — and
 * replacing the grade with it, which is what used to happen, took away work
 * the person still does. So the grade is the floor and each post held raises
 * it. Only a decision made about the person individually can take anything
 * away.
 *
 * THE ADMINISTRATOR IS THE EXCEPTION, in all three directions: its account
 * profile is never overwritten, it needs no grade or unit, and it outranks
 * any post its holder is appointed to — otherwise the only administrator in
 * a laboratory could be demoted by an organogram mapping and nobody could
 * reach access control to undo it.
 */
export interface UserProfiles {
  /** The grade on the account — the floor under everything. */
  primaryProfileId: number | null;
  /** Each post held, in the order they apply. Empty for an administrator. */
  positions: Array<{ profileId: number; title: string; via: 'position' | 'acting' }>;
  /** What the person's access reads AS: the senior post held, else the grade. */
  effectiveProfileId: number | null;
  effectiveVia: 'position' | 'account' | 'acting' | null;
  effectiveTitle?: string;
}

export function profilesForUser(userId: number): UserProfiles {
  const db = getDb();
  const none: UserProfiles = { primaryProfileId: null, positions: [], effectiveProfileId: null, effectiveVia: null };
  const user = db.prepare('SELECT id, role_id, staff_id, is_active FROM users WHERE id = ?').get(userId) as
    { id: number; role_id: number; staff_id: number | null; is_active: number } | undefined;
  if (!user || user.is_active !== 1) return none;

  const accountIsAdministrator = (db.prepare('SELECT is_administrator AS a FROM roles WHERE id = ?')
    .get(user.role_id) as { a: number } | undefined)?.a === 1;
  if (accountIsAdministrator) {
    return { primaryProfileId: user.role_id, positions: [], effectiveProfileId: user.role_id, effectiveVia: 'account' };
  }

  // Every post the person holds that carries a profile, not merely the first:
  // a supervisor who is also the safety officer does both jobs, and both sets
  // of rights are what the laboratory appointed them for.
  const positions: Array<{ profileId: number; title: string; via: 'position' | 'acting' }> = user.staff_id
    ? (db.prepare(`
        SELECT DISTINCT p.access_profile_role_id AS profileId, p.title AS title
        FROM staff_position_assignments spa
        JOIN positions p ON p.id = spa.position_id
        WHERE spa.staff_id = ? AND spa.is_active = 1 AND p.is_active = 1
          AND p.access_profile_role_id IS NOT NULL
        ORDER BY CASE spa.assignment_type WHEN 'primary' THEN 0 ELSE 1 END, spa.id
      `).all(user.staff_id) as Array<{ profileId: number; title: string }>)
      .map(row => ({ profileId: Number(row.profileId), title: String(row.title), via: 'position' as const }))
    : [];

  /*
   * Standing in for a unit head.
   *
   * The work of running a unit — its bench schedule, its programme, its
   * rosters — is what the appointment is for, so for its life the stand-in
   * carries what the post carries. It is added like any other post, and is
   * left out for somebody who already answers for the whole laboratory,
   * whose own profile is wider than the unit's.
   */
  const substantive = positions[0]?.profileId ?? user.role_id;
  const acting = user.staff_id ? actingHeadProfile(db, user.staff_id) : null;
  if (acting && !isSeniorProfile(substantive)) {
    positions.push({ profileId: acting.profileId, title: acting.unitName, via: 'acting' });
  }

  const senior = positions[positions.length - 1] ?? null;
  return {
    primaryProfileId: user.role_id,
    positions,
    effectiveProfileId: senior ? senior.profileId : user.role_id,
    effectiveVia: senior ? senior.via : 'account',
    effectiveTitle: senior?.title,
  };
}

/**
 * The profile a person's access reads AS — the post where they hold one.
 *
 * Kept for the callers that ask "which cohort is this person in?" rather than
 * "what may they do?": the administrator gate and the unit scope. What they
 * MAY do is `computeGrants`, which adds the grade underneath this.
 */
export function profileIdForUser(userId: number): { profileId: number | null; via: 'position' | 'account' | 'acting' | null; positionTitle?: string } {
  const profiles = profilesForUser(userId);
  return { profileId: profiles.effectiveProfileId, via: profiles.effectiveVia, positionTitle: profiles.effectiveTitle };
}

/**
 * The profile an acting unit supervisor stands in with: the one the unit's
 * substantive supervisor holds, so the stand-in gets exactly the post's access
 * and not a guess at it. Falls back to the laboratory's unit-supervisor
 * profile when the post is vacant or its holder has no account.
 */
function actingHeadProfile(db: any, staffId: number): { profileId: number; unitName: string } | null {
  const today = new Date().toISOString().slice(0, 10);
  const appt = db.prepare(`SELECT a.section_id, s.name AS unit_name, s.head_staff_id
      FROM acting_unit_heads a JOIN sections s ON s.id = a.section_id
      WHERE a.acting_staff_id = ? AND a.status = 'active' AND a.start_date <= ? AND a.end_date >= ?
      ORDER BY a.start_date DESC, a.id DESC LIMIT 1`).get(staffId, today, today) as
    { section_id: number; unit_name: string; head_staff_id: number | null } | undefined;
  if (!appt) return null;

  if (appt.head_staff_id) {
    const headUser = db.prepare('SELECT id FROM users WHERE staff_id = ? AND is_active = 1 ORDER BY id LIMIT 1')
      .get(appt.head_staff_id) as { id: number } | undefined;
    // The substantive head's own profile, resolved the same way anybody's is —
    // their position mapping included. Their acting appointments are not
    // followed, so this cannot loop.
    if (headUser) {
      const theirs = baseProfileIdForStaffUser(db, headUser.id);
      if (theirs !== null && !isSeniorProfile(theirs)) return { profileId: theirs, unitName: appt.unit_name };
    }
  }
  const fallback = db.prepare(`SELECT id FROM roles
      WHERE LOWER(name) IN ('unit supervisor', 'section supervisor', 'section head', 'unit head')
      ORDER BY id LIMIT 1`).get() as { id: number } | undefined;
  return fallback ? { profileId: fallback.id, unitName: appt.unit_name } : null;
}

/** A user's profile WITHOUT considering acting appointments. */
function baseProfileIdForStaffUser(db: any, userId: number): number | null {
  const user = db.prepare('SELECT role_id, staff_id, is_active FROM users WHERE id = ?').get(userId) as
    { role_id: number; staff_id: number | null; is_active: number } | undefined;
  if (!user || user.is_active !== 1) return null;
  if (user.staff_id) {
    const mapped = db.prepare(`
      SELECT p.access_profile_role_id AS profileId FROM staff_position_assignments spa
      JOIN positions p ON p.id = spa.position_id
      WHERE spa.staff_id = ? AND spa.is_active = 1 AND p.is_active = 1 AND p.access_profile_role_id IS NOT NULL
      ORDER BY CASE spa.assignment_type WHEN 'primary' THEN 0 ELSE 1 END, spa.id LIMIT 1
    `).get(user.staff_id) as { profileId: number } | undefined;
    if (mapped?.profileId) return mapped.profileId;
  }
  return user.role_id;
}

/**
 * The posts that answer for the whole laboratory rather than one unit.
 *
 * Standing in for a unit head must never cost somebody rights they already
 * hold, so a Quality Manager or Laboratory Manager covering a unit keeps their
 * own profile. Matched on the administrator flag and on the name, because a
 * laboratory renames these posts and neither should lose its reach.
 */
const SENIOR_PROFILE_NAME = /(quality\s*manager|lab(oratory)?\s*manager)/i;

export function isSeniorProfile(profileId: number | null): boolean {
  if (profileId === null) return false;
  const row = getDb().prepare('SELECT name, is_administrator AS admin FROM roles WHERE id = ?')
    .get(profileId) as { name: string; admin: number } | undefined;
  if (!row) return false;
  return row.admin === 1 || SENIOR_PROFILE_NAME.test(String(row.name ?? ''));
}

/* ==========================================================================
   The cache
   --------------------------------------------------------------------------
   Building the map below is a dozen queries and several thousand entries, and
   a single screen asks this module hundreds of questions — one per route
   guard, one per dashboard tile, one for the modules the sidebar may draw.
   Answering each of them from scratch is what made the dashboards slow.

   The answer for a person only changes when something the build reads is
   written, and the database layer counts those writes for us. So the map is
   kept until that count moves, and thrown away whole when it does — a stale
   permission is not a performance problem, it is a security one, and this
   cache cannot go stale by mistake because it does not decide for itself when
   it is out of date.
   ========================================================================= */
const grantCache = new Map<number, Map<string, Grant>>();
let cachedEpoch = -1;
let cachedDay = '';

/** Today, as the acting-head window is written. */
function today(): string { return new Date().toISOString().slice(0, 10); }

function cachedGrants(userId: number): Map<string, Grant> {
  const epoch = accessEpoch();
  // An acting appointment runs between two dates, so an answer built yesterday
  // can be wrong today with nothing having been written: the appointment began
  // this morning, or ended last night. The day is therefore part of what the
  // cache is keyed on, not just the write counter.
  const day = today();
  if (epoch !== cachedEpoch || day !== cachedDay) { grantCache.clear(); cachedEpoch = epoch; cachedDay = day; }
  const hit = grantCache.get(userId);
  if (hit) return hit;
  const built = computeGrants(userId);
  // The epoch may have moved while we were building — a write inside the same
  // tick — in which case what we just built is already suspect. Re-read it
  // rather than storing it.
  if (accessEpoch() !== epoch || today() !== day) return built;
  grantCache.set(userId, built);
  return built;
}

/**
 * Resolve every (key, action) pair for a user in a handful of queries.
 * Used directly for the client permission map, and by `resolvePermission` so
 * a single implementation decides both. Callers go through `cachedGrants`.
 */
function computeGrants(userId: number): Map<string, Grant> {
  const db = getDb();
  const grants = new Map<string, Grant>();
  const key = (permKey: string, action: string) => `${permKey}:${action}`;
  const set = (permKey: string, action: string, allowed: boolean, source: string, reason: string) => {
    grants.set(key(permKey, action), { allowed, source, reason });
  };

  const profiles = profilesForUser(userId);
  if (profiles.primaryProfileId === null) return grants;

  const enabledModules = new Set(
    (db.prepare('SELECT key FROM system_modules WHERE enabled = 1').all() as { key: string }[]).map(m => m.key)
  );

  const permissions = db.prepare('SELECT id, module_key, action FROM permissions').all() as
    { id: number; module_key: string; action: string }[];
  const permById = new Map(permissions.map(p => [p.id, p]));

  // A decision written against a module applies to every feature inside it.
  // Applied for both layers so "no access to Personnel" is not undone by a
  // feature grant left behind from an earlier configuration.
  const applyRow = (permKey: string, action: string, allowed: boolean, source: string, reason: string) => {
    set(permKey, action, allowed, source, reason);
    for (const feature of featuresOfModule(permKey)) {
      set(feature.key, action, allowed, source, reason);
    }
  };

  /*
   * ── Layer 1: the grade, then every post held on top ──────────────────────
   *
   * The PRIMARY ROLE is the floor: what the person may do by virtue of being
   * what they are. Each POSITION they hold then ADDS what the post carries.
   *
   * A post contributes only its ALLOWS. It used to replace the grade
   * outright, so appointing a scientist Stores Officer took away the bench —
   * the Stores profile says nothing about quality control, and "says
   * nothing" was being read as "no". A post is an addition to somebody's
   * work, never a subtraction from it, and only a decision made about the
   * person individually (Layer 2) can withdraw anything.
   */
  const readProfile = (roleId: number) => db.prepare('SELECT permission_id, allowed FROM role_permissions WHERE role_id = ?')
    .all(roleId) as { permission_id: number; allowed: number }[];
  // Modules first, features second, so a specific feature decision refines the
  // module-wide one rather than being overwritten by it.
  const inOrder = (rows: { permission_id: number; allowed: number }[]) => rows
    .map(r => ({ ...r, perm: permById.get(r.permission_id) }))
    .filter((r): r is typeof r & { perm: { id: number; module_key: string; action: string } } => !!r.perm)
    .sort((a, b) => Number(isFeatureKey(a.perm.module_key)) - Number(isFeatureKey(b.perm.module_key)));

  for (const row of inOrder(readProfile(profiles.primaryProfileId))) {
    applyRow(row.perm.module_key, row.perm.action, row.allowed === 1, SOURCE_PROFILE,
      row.allowed === 1 ? 'Allowed by the primary role.' : 'Not allowed by the primary role.');
  }
  for (const post of profiles.positions) {
    const where = post.via === 'acting'
      ? `${SOURCE_PROFILE} (acting for ${post.title})`
      : `${SOURCE_PROFILE} (via the ${post.title} position)`;
    for (const row of inOrder(readProfile(post.profileId))) {
      if (row.allowed !== 1) continue;        // a post adds; it never takes away
      applyRow(row.perm.module_key, row.perm.action, true, where,
        post.via === 'acting'
          ? `Allowed while acting for ${post.title}.`
          : `Allowed by the ${post.title} position.`);
    }
  }

  // ── Layer 2: the individual, superseding everything above ─────────────────
  const overrides = db.prepare('SELECT permission_id, allowed, reason FROM user_permission_overrides WHERE user_id = ?')
    .all(userId) as { permission_id: number; allowed: number; reason: string | null }[];
  const orderedOverrides = overrides
    .map(r => ({ ...r, perm: permById.get(r.permission_id) }))
    .filter((r): r is typeof r & { perm: { id: number; module_key: string; action: string } } => !!r.perm)
    .sort((a, b) => Number(isFeatureKey(a.perm.module_key)) - Number(isFeatureKey(b.perm.module_key)));
  for (const row of orderedOverrides) {
    applyRow(row.perm.module_key, row.perm.action, row.allowed === 1, SOURCE_INDIVIDUAL,
      row.allowed === 1
        ? `Granted to this person individually${row.reason ? ` — ${row.reason}` : ''}.`
        : `Withdrawn from this person individually${row.reason ? ` — ${row.reason}` : ''}.`);
  }

  // ── Invariant (a): `view` is the floor for every other action ─────────────
  // Applied before the module union so a module cannot inherit, say, `export`
  // from a feature the user may not even open.
  for (const permKey of ALL_PERM_KEYS) {
    const canView = grants.get(key(permKey, BASE_ACTION))?.allowed === true;
    if (canView) continue;
    for (const action of PERMISSION_ACTIONS) {
      if (action === BASE_ACTION) continue;
      if (grants.get(key(permKey, action))?.allowed) {
        set(permKey, action, false, SOURCE_DERIVED,
          `The ${action} right needs the right to view this area. Grant "view" first.`);
      }
    }
  }

  // ── Invariant (c): a module's access is the union of its features ─────────
  // Permissions are granted on features, but 1,000+ existing route guards name
  // modules. Deriving the module from its features keeps every one of them
  // working: `personnel:view` means "can view at least one part of Personnel",
  // which is exactly the question the module gate is asking. The finer
  // question is asked with a feature key.
  //
  // A PERSONAL feature is the exception, and it matters more than it sounds.
  // Everyone manages their OWN record — `personnel.self` is granted at Manage
  // to every member of staff, because they maintain their own profile and
  // certificates. Folding that into the union made `personnel:edit` true for
  // the entire laboratory, and every gate written against the module then
  // opened: Settings → Roster & Scheduling appeared in the sidebar, and the
  // duty roster handed out Save / Publish / Approve / Delete to a Biomedical
  // Scientist who held nothing but View on rosters.
  //
  // So a personal feature contributes only what it honestly means at module
  // level: the workspace is worth showing, and its own record can be printed.
  // Changing anything in the module still needs a grant on a real area of it.
  const MODULE_ACTIONS_FROM_PERSONAL = new Set(['view', 'print']);
  for (const moduleKey of new Set(FEATURES.map(f => f.module))) {
    const features = featuresOfModule(moduleKey);
    for (const action of PERMISSION_ACTIONS) {
      const contributors = features.filter(f => !f.personal || MODULE_ACTIONS_FROM_PERSONAL.has(action));
      const allowedBy = contributors.find(f => grants.get(key(f.key, action))?.allowed === true);
      if (allowedBy) {
        set(moduleKey, action, true, SOURCE_DERIVED, `Allowed by the "${allowedBy.label}" area.`);
      } else {
        set(moduleKey, action, false, SOURCE_DERIVED, 'No area inside this module allows this action.');
      }
    }
  }

  // ── Invariant (d): disabled modules grant nothing ─────────────────────────
  const moduleOf = (permKey: string) => getFeature(permKey)?.module ?? permKey;
  for (const permKey of ALL_PERM_KEYS) {
    if (enabledModules.has(moduleOf(permKey))) continue;
    for (const action of PERMISSION_ACTIONS) {
      set(permKey, action, false, 'Module disabled', 'The module is disabled or unavailable.');
    }
  }

  return grants;
}

/**
 * Decide a single question for a user. `permKey` is either a module key
 * (`personnel`) or a feature key (`personnel.appraisals`).
 */
export function resolvePermission(userId: number, permKey: string, action: string): PermissionDecision {
  const db = getDb();
  const moduleKey = getFeature(permKey)?.module ?? permKey;
  const module = db.prepare('SELECT enabled FROM system_modules WHERE key = ?').get(moduleKey) as { enabled: number } | undefined;
  if (!module || module.enabled !== 1) return { allowed: false, source: 'Module disabled', reason: 'The module is disabled or unavailable.' };

  const user = db.prepare('SELECT is_active FROM users WHERE id = ?').get(userId) as { is_active: number } | undefined;
  if (!user || user.is_active !== 1) return { allowed: false, source: SOURCE_NONE, reason: 'Inactive or unknown user.' };

  if (!isFeatureKey(permKey)) {
    const permission = db.prepare('SELECT id FROM permissions WHERE module_key = ? AND action = ?').get(permKey, action) as { id: number } | undefined;
    if (!permission && featuresOfModule(permKey).length === 0) {
      return { allowed: false, source: SOURCE_NONE, reason: 'Permission is not defined.' };
    }
  }

  const grant = cachedGrants(userId).get(`${permKey}:${action}`);
  if (grant?.allowed) return { allowed: true, source: grant.source, reason: grant.reason };
  if (grant) return { allowed: false, source: grant.source, reason: grant.reason };
  return { allowed: false, source: SOURCE_NONE, reason: 'No permission source allows this action.' };
}

/**
 * Whether a user reaches a record in a *personal* feature.
 *
 * Personal features hold a person's own data — their profile, declarations,
 * training, appraisals, occupational health. Everyone reaches their own record
 * unconditionally; reaching someone else's takes the granted level. This is
 * what makes "edit your own details, never open anyone else's" expressible.
 *
 * `ownerStaffId` is the staff record the row belongs to; pass null for a
 * listing, which then answers "may this user see other people's rows here".
 */
export function canReachPersonalRecord(
  userId: number,
  featureKey: string,
  action: string,
  ownerStaffId: number | null,
  callerStaffId: number | null,
): boolean {
  const feature = getFeature(featureKey);
  if (feature?.personal && ownerStaffId != null && callerStaffId != null && Number(ownerStaffId) === Number(callerStaffId)) {
    // Your own record. Viewing and printing it is always yours; changing it
    // still needs a grant, so a laboratory can keep appraisals read-only to
    // the person they are about.
    if (action === BASE_ACTION || action === 'print') return true;
  }
  return resolvePermission(userId, featureKey, action).allowed;
}

/**
 * The full effective permission map for a user, in the shape the client needs
 * to decide what to render: `{ documents: ['view','print'], … }`. Areas the
 * user cannot view are omitted entirely, so "not in the map" means "must not
 * see it" on both sides of the wire.
 */
export function getEffectivePermissions(userId: number): PermissionMap {
  const grants = cachedGrants(userId);
  const map: PermissionMap = {};
  for (const permKey of ALL_PERM_KEYS) {
    const actions = PERMISSION_ACTIONS.filter(a => grants.get(`${permKey}:${a}`)?.allowed === true);
    if (actions.includes(BASE_ACTION)) map[permKey] = [...actions];
  }
  return map;
}

/** Module keys a user may view — the basis for every "hide it" decision. */
export function getViewableModules(userId: number): Set<string> {
  return new Set(Object.keys(getEffectivePermissions(userId)));
}

/** Convenience predicate used by route handlers that filter mixed-module data. */
export function canViewModule(userId: number, moduleKey: string): boolean {
  return resolvePermission(userId, moduleKey, BASE_ACTION).allowed;
}

/* ==========================================================================
   Explaining a decision
   --------------------------------------------------------------------------
   The Individuals screen has to answer "why can this person do that?" in
   words an administrator can act on. Nothing else may compute access, so the
   explanation is derived from the same grant map the guards use.
   ========================================================================= */

export type AreaExplanation = {
  permKey: string;
  /** What the profile alone would give. */
  profileLevel: AccessLevel;
  /** What the individual override gives, when there is one. */
  overrideLevel: AccessLevel | null;
  /** What actually applies. */
  effectiveLevel: AccessLevel;
  actions: string[];
  source: string;
};

/** The level a set of stored rows amounts to for one area. */
function levelFromRows(rows: Map<string, boolean>, permKey: string): AccessLevel {
  const actions = PERMISSION_ACTIONS.filter(a => rows.get(`${permKey}:${a}`) === true);
  return levelForActions(actions);
}

/**
 * Per-area explanation of one user's access: profile level, personal override
 * level (or none), and the effective outcome.
 */
export function explainUserAccess(userId: number): { profileId: number | null; via: 'position' | 'account' | 'acting' | null; positionTitle?: string; areas: AreaExplanation[] } {
  const db = getDb();
  const profiles = profilesForUser(userId);
  const { profileId, via, positionTitle } = { profileId: profiles.effectiveProfileId, via: profiles.effectiveVia, positionTitle: profiles.effectiveTitle };
  const permissions = db.prepare('SELECT id, module_key, action FROM permissions').all() as
    { id: number; module_key: string; action: string }[];
  const permById = new Map(permissions.map(p => [p.id, p]));

  /*
   * What the roles amount to, read the same way the resolver grants them:
   * the grade, then each post's allows on top. Reading only the post — which
   * this did — showed a supervisor as having no access to the bench while
   * the system was letting them work on it, so the screen that exists to
   * explain access was the one place it could not be trusted.
   */
  const profileRows = new Map<string, boolean>();
  if (profiles.primaryProfileId !== null) {
    for (const r of db.prepare('SELECT permission_id, allowed FROM role_permissions WHERE role_id = ?').all(profiles.primaryProfileId) as { permission_id: number; allowed: number }[]) {
      const p = permById.get(r.permission_id);
      if (p) profileRows.set(`${p.module_key}:${p.action}`, r.allowed === 1);
    }
  }
  for (const post of profiles.positions) {
    for (const r of db.prepare('SELECT permission_id, allowed FROM role_permissions WHERE role_id = ?').all(post.profileId) as { permission_id: number; allowed: number }[]) {
      const p = permById.get(r.permission_id);
      if (p && r.allowed === 1) profileRows.set(`${p.module_key}:${p.action}`, true);
    }
  }
  const overrideRows = new Map<string, boolean>();
  const overriddenKeys = new Set<string>();
  for (const r of db.prepare('SELECT permission_id, allowed FROM user_permission_overrides WHERE user_id = ?').all(userId) as { permission_id: number; allowed: number }[]) {
    const p = permById.get(r.permission_id);
    if (!p) continue;
    overrideRows.set(`${p.module_key}:${p.action}`, r.allowed === 1);
    overriddenKeys.add(p.module_key);
  }

  const effective = getEffectivePermissions(userId);
  const areas: AreaExplanation[] = ALL_PERM_KEYS.map(permKey => {
    const actions = effective[permKey] ?? [];
    return {
      permKey,
      profileLevel: levelFromRows(profileRows, permKey),
      overrideLevel: overriddenKeys.has(permKey) ? levelFromRows(overrideRows, permKey) : null,
      effectiveLevel: levelForActions(actions),
      actions,
      source: overriddenKeys.has(permKey) ? SOURCE_INDIVIDUAL : SOURCE_PROFILE,
    };
  });
  return { profileId, via, positionTitle, areas };
}

/** The action set a level implies — exported so writers and readers agree. */
export function actionsForLevel(level: AccessLevel): string[] {
  return LEVEL_ACTIONS[level] ?? [];
}
