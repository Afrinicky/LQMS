/**
 * Access control for TransLis: what each profile, and each person, may do
 * with the transmissions, the Result Filler and the reports.
 *
 * The model is SECHLIMS's own, unchanged: a level for each area on the
 * person's profile, and a decision about one person that supersedes it. The
 * levels write the same rows SECHLIMS's access control writes, and the shared
 * resolver reads them; nothing here decides access on its own.
 *
 * Two things differ, and both on purpose.
 *
 *   Authorising a report is a switch of its own. In SECHLIMS it comes with
 *   Full on the reports area, which is also what changes the report design;
 *   here the level on that area never touches it, so a person can sign
 *   reports without being able to redesign them, or redesign them without
 *   signing.
 *
 *   An administrator holds every right. Their areas are not set here, and
 *   Settings and Analyser Sync & Interfacing are not areas here at all: those
 *   are what make an account an administrator, and only an administrator
 *   reaches them. Whether an administrator authorises reports is still set.
 */
import type { Request } from 'express';
import { getDb } from '../../server/db/database.js';
import { resolvePermission } from '../../server/services/permissionResolver.js';
import { AUTHORISE_ACTION } from '../../server/services/reportRelease.js';
import { audit } from '../../server/services/auditService.js';
import { PERMISSION_ACTIONS } from '../../shared/constants/modules.js';
import { ACCESS_LEVELS, LEVEL_ACTIONS, featuresOfModule, type AccessLevel } from '../../shared/constants/features.js';
import { ADMIN_PROFILE, STAFF_PROFILE } from './brand.js';
import { seedTransLis } from './seed.js';

const MODULE = 'analyser_middleware';
const REPORTS = 'analyser_middleware.reports';

/** The areas a level is set on: every part of the middleware workspace. */
export function accessAreas() {
  return featuresOfModule(MODULE).map(feature => ({
    key: feature.key,
    label: feature.label,
    desc: feature.key === REPORTS
      ? 'Viewing, printing and exporting a transmitted result as a laboratory report, and designing how that report looks. Authorising reports is set on its own, below.'
      : feature.desc,
    sensitive: Boolean(feature.sensitive),
  }));
}

const AREA_KEYS = new Set(accessAreas().map(area => area.key));

/** The actions a level decides on an area. On the reports area, authorising is not one of them. */
function areaActions(key: string): string[] {
  return PERMISSION_ACTIONS.filter(action => !(key === REPORTS && action === AUTHORISE_ACTION));
}

/** The level a set of allowed actions amounts to, on one area. */
function levelOf(key: string, allowed: Set<string>): AccessLevel {
  const decided = areaActions(key);
  for (const level of [...ACCESS_LEVELS].reverse()) {
    if (level === 'none') continue;
    if (LEVEL_ACTIONS[level].filter(action => decided.includes(action)).every(action => allowed.has(action))) return level;
  }
  return decided.some(action => allowed.has(action)) ? 'view' : 'none';
}

function permissionIds(key: string): Map<string, number> {
  const rows = getDb().prepare('SELECT id, action FROM permissions WHERE module_key = ?').all(key) as Array<{ id: number; action: string }>;
  return new Map(rows.map(row => [row.action, row.id]));
}

function profileId(name: string): number | null {
  const row = getDb().prepare('SELECT id FROM roles WHERE name = ?').get(name) as { id: number } | undefined;
  return row ? row.id : null;
}

/** What a profile allows on an area: its decision on the area, else its decision on the whole module. */
function profileAllows(roleId: number, key: string): Set<string> {
  const rows = getDb().prepare(`SELECT p.module_key AS area, p.action, rp.allowed
      FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
      WHERE rp.role_id = ? AND p.module_key IN (?, ?)`).all(roleId, key, MODULE) as Array<{ area: string; action: string; allowed: number }>;
  const decided = new Map<string, boolean>();
  for (const row of rows.filter(r => r.area === MODULE)) decided.set(row.action, row.allowed === 1);
  for (const row of rows.filter(r => r.area === key)) decided.set(row.action, row.allowed === 1);
  return new Set([...decided].filter(([, allowed]) => allowed).map(([action]) => action));
}

/** A person's own decisions on an area, or null where they follow their profile. */
function ownDecisions(userId: number, key: string): Map<string, boolean> {
  const rows = getDb().prepare(`SELECT p.action, o.allowed FROM user_permission_overrides o
      JOIN permissions p ON p.id = o.permission_id WHERE o.user_id = ? AND p.module_key = ?`).all(userId, key) as
    Array<{ action: string; allowed: number }>;
  return new Map(rows.map(row => [row.action, row.allowed === 1]));
}

function effectiveAllows(userId: number, key: string): Set<string> {
  return new Set(PERMISSION_ACTIONS.filter(action => resolvePermission(userId, key, action).allowed));
}

/* ------------------------------------------------------------------ reading */

export function accessCatalogue() {
  const db = getDb();
  seedTransLis(db);
  const areas = accessAreas();
  const profiles = [ADMIN_PROFILE, STAFF_PROFILE].map(name => {
    const id = profileId(name)!;
    const accounts = (db.prepare('SELECT COUNT(*) AS n FROM users WHERE role_id = ? AND is_active = 1').get(id) as { n: number }).n;
    return {
      name,
      administrator: name === ADMIN_PROFILE,
      accounts,
      levels: Object.fromEntries(areas.map(area => [area.key, levelOf(area.key, profileAllows(id, area.key))])),
      authorises: profileAllows(id, REPORTS).has(AUTHORISE_ACTION),
    };
  });

  const people = db.prepare(`SELECT u.id, u.username, u.full_name AS fullName, u.is_active AS isActive,
        r.name AS profile, r.is_administrator AS administrator
      FROM users u JOIN roles r ON r.id = u.role_id
      ORDER BY r.is_administrator DESC, u.full_name COLLATE NOCASE`).all() as Array<{
        id: number; username: string; fullName: string; isActive: number; profile: string; administrator: number;
      }>;

  const accounts = people.map(person => {
    let decisions = 0;
    const levels = Object.fromEntries(areas.map(area => {
      const own = ownDecisions(person.id, area.key);
      const decided = areaActions(area.key).filter(action => own.has(action));
      if (decided.length) decisions += 1;
      const ownLevel = decided.length
        ? levelOf(area.key, new Set(decided.filter(action => own.get(action))))
        : null;
      return [area.key, { own: ownLevel, effective: levelOf(area.key, effectiveAllows(person.id, area.key)) }];
    }));
    const ownAuthorise = ownDecisions(person.id, REPORTS).get(AUTHORISE_ACTION);
    if (ownAuthorise !== undefined) decisions += 1;
    return {
      id: person.id,
      username: person.username,
      fullName: person.fullName,
      profile: person.profile,
      administrator: person.administrator === 1,
      isActive: person.isActive === 1,
      levels,
      authorise: {
        own: ownAuthorise === undefined ? null : ownAuthorise,
        effective: resolvePermission(person.id, REPORTS, AUTHORISE_ACTION).allowed,
      },
      decisions,
    };
  });

  return { areas, levels: ACCESS_LEVELS, profiles, accounts };
}

/* ------------------------------------------------------------------ writing */

export class AccessRefusal extends Error {}

function checkArea(area: unknown): string {
  const key = String(area ?? '');
  if (!AREA_KEYS.has(key)) throw new AccessRefusal('That is not an area of TransLis.');
  return key;
}

function checkLevel(level: unknown, allowInherit: boolean): AccessLevel | 'inherit' {
  if (allowInherit && level === 'inherit') return 'inherit';
  if (!ACCESS_LEVELS.includes(level as AccessLevel)) throw new AccessRefusal('That is not an access level.');
  return level as AccessLevel;
}

const ADMINISTRATOR_HOLDS_ALL = 'An administrator holds every right in TransLis. Only whether they authorise reports is set here.';

/** Set the level a profile holds on an area, or whether it authorises reports. */
export function setProfileAccess(req: Request, name: string, body: { area?: unknown; level?: unknown; authorises?: unknown }): void {
  const db = getDb();
  seedTransLis(db);
  if (name !== ADMIN_PROFILE && name !== STAFF_PROFILE) throw new AccessRefusal('No such profile.');
  const roleId = profileId(name)!;
  const write = db.prepare(`INSERT INTO role_permissions (role_id, permission_id, allowed, source) VALUES (?, ?, ?, 'Access profile')
      ON CONFLICT(role_id, permission_id) DO UPDATE SET allowed = excluded.allowed, source = excluded.source`);

  if (typeof body.authorises === 'boolean') {
    const id = permissionIds(REPORTS).get(AUTHORISE_ACTION);
    if (!id) throw new AccessRefusal('This installation has no right to authorise reports yet. Restart it, then try again.');
    const before = profileAllows(roleId, REPORTS).has(AUTHORISE_ACTION);
    write.run(roleId, id, body.authorises ? 1 : 0);
    audit(req, { action: 'set_authorise', entity: 'role_permissions', entityId: roleId,
      oldValue: { profile: name, authorises: before }, newValue: { profile: name, authorises: body.authorises } });
    return;
  }

  if (name === ADMIN_PROFILE) throw new AccessRefusal(ADMINISTRATOR_HOLDS_ALL);
  const key = checkArea(body.area);
  const level = checkLevel(body.level, false) as AccessLevel;
  const before = levelOf(key, profileAllows(roleId, key));
  const ids = permissionIds(key);
  db.transaction(() => {
    for (const action of areaActions(key)) {
      const id = ids.get(action);
      if (id) write.run(roleId, id, LEVEL_ACTIONS[level].includes(action) ? 1 : 0);
    }
  })();
  audit(req, { action: 'set_level', entity: 'role_permissions', entityId: roleId,
    oldValue: { profile: name, area: key, level: before }, newValue: { profile: name, area: key, level } });
}

/** Decide an area, or authorising, for one person, or return them to their profile. */
export function setPersonAccess(req: Request, userId: number, body: { area?: unknown; level?: unknown; authorise?: unknown }): void {
  const db = getDb();
  seedTransLis(db);
  const person = db.prepare(`SELECT u.id, r.is_administrator AS administrator FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`)
    .get(userId) as { id: number; administrator: number } | undefined;
  if (!person) throw new AccessRefusal('No such account.');
  const write = db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, allowed, source, reason) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, permission_id) DO UPDATE SET allowed = excluded.allowed, source = excluded.source, reason = excluded.reason`);
  const clear = db.prepare('DELETE FROM user_permission_overrides WHERE user_id = ? AND permission_id = ?');

  if (body.authorise !== undefined) {
    const id = permissionIds(REPORTS).get(AUTHORISE_ACTION);
    if (!id) throw new AccessRefusal('This installation has no right to authorise reports yet. Restart it, then try again.');
    const before = ownDecisions(userId, REPORTS).get(AUTHORISE_ACTION) ?? null;
    if (body.authorise === null) clear.run(userId, id);
    else if (typeof body.authorise === 'boolean') {
      // The same record the Authorisation card on Accounts writes, so the two screens agree.
      write.run(userId, id, body.authorise ? 1 : 0, 'Manual override', body.authorise ? 'May authorise reports' : 'May not authorise reports');
    } else throw new AccessRefusal('Say whether this person authorises reports, or follows their profile.');
    audit(req, { action: 'set_authorise', entity: 'user_permission_overrides', entityId: userId,
      oldValue: { authorise: before }, newValue: { authorise: body.authorise } });
    return;
  }

  if (person.administrator === 1) throw new AccessRefusal(ADMINISTRATOR_HOLDS_ALL);
  const key = checkArea(body.area);
  const level = checkLevel(body.level, true);
  const ids = permissionIds(key);
  const own = ownDecisions(userId, key);
  const decided = areaActions(key).filter(action => own.has(action));
  const before = decided.length ? levelOf(key, new Set(decided.filter(action => own.get(action)))) : 'inherit';
  db.transaction(() => {
    for (const action of areaActions(key)) {
      const id = ids.get(action);
      if (!id) continue;
      if (level === 'inherit') clear.run(userId, id);
      else write.run(userId, id, LEVEL_ACTIONS[level].includes(action) ? 1 : 0, 'Individual override', null);
    }
  })();
  audit(req, { action: level === 'inherit' ? 'clear_override' : 'set_level', entity: 'user_permission_overrides', entityId: userId,
    oldValue: { area: key, level: before }, newValue: { area: key, level } });
}
