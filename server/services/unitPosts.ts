/**
 * Every unit has a post that supervises it — created with the unit, not after.
 *
 * THE FAILURE THIS EXISTS TO END. A laboratory added Reception & Phlebotomy as
 * a clinical unit. The unit appeared everywhere a unit appears, and the
 * Appointments register showed it with no supervising post and therefore
 * nobody to appoint: the post had to be typed by hand first, in a different
 * screen, and nothing on the unit screen said so. Creating it by hand then
 * failed for two further reasons, both fixed elsewhere in this change — the
 * form reported an error for a post it had just created, and a title with
 * "Phlebotomy" in it was classified as a bench grade, so even once created it
 * never appeared among the appointed posts.
 *
 * So the post comes with the unit:
 *
 *   A CLINICAL unit gets a supervising post of its own — "<Unit> Unit
 *   Supervisor" — because a bench is supervised by somebody appointed to
 *   supervise that bench and nothing else.
 *
 *   An ADMINISTRATIVE / SUPPORT unit draws its head from a post the
 *   laboratory already has. The Stores Officer heads the Stores, the Quality
 *   Manager heads the Quality Office, the Safety Manager heads the Safety
 *   Office. A new office gets a new post only when no existing one fits, or
 *   when the laboratory names one.
 *
 * Nothing here appoints anybody. It creates (or finds) the POST and records
 * which unit it supervises; who holds it stays with `appointments.ts`, which
 * remains the one way a post changes hands.
 */


type DB = any;

export interface EnsurePostOutcome {
  /** The post that now supervises the unit, where there is one. */
  positionId: number | null;
  title: string | null;
  /** Did this call create the post, or attach one that already existed? */
  created: boolean;
  attached: boolean;
  /** Why nothing was done, where nothing was. */
  note?: string;
}

/**
 * The posts that head the offices a laboratory already runs.
 *
 * Matched on the unit's name, loosely, so "Stores", "Main Stores" and "Stores
 * Unit" all find the Stores Officer. The post must already exist: this never
 * invents one from the table, it only recognises one.
 */
const OFFICE_HEAD_POSTS: Array<{ unit: RegExp; posts: string[] }> = [
  { unit: /\bquality\b/, posts: ['Quality Manager', 'Quality Officer'] },
  { unit: /\bstores?\b|store\s*room|\bsupply\b|\bsupplies\b|\bprocurement\b/, posts: ['Stores Officer', 'Storekeeper', 'Stores Manager'] },
  { unit: /\bsafety\b|\bbiosafety\b/, posts: ['Safety Manager', 'Safety Officer', 'Biosafety Officer'] },
  { unit: /customer\s*(service|care|focus)|front\s*desk|client\s*service/, posts: ['Customer Service Officer', 'Customer Care Officer'] },
  { unit: /point[-\s]*of[-\s]*care|\bpoct\b/, posts: ['POCT Officer', 'POCT Coordinator'] },
  { unit: /\bdata\b|\binformation\b|\brecords?\b|\bit\b|\barchives?\b/, posts: ['Data Officer', 'Records Officer', 'Information Officer'] },
  { unit: /\btraining\b|\beducation\b/, posts: ['Training Officer', 'Training Coordinator'] },
  { unit: /\bsecretariat\b|\badmin(istration)?\b|\boffice\s*of\s*the\s*manager\b/, posts: ['Secretary', 'Administrator', 'System Administrator'] },
  { unit: /\bbiomedical\s*engineer|\bmaintenance\b|\bworkshop\b/, posts: ['Biomedical Engineer', 'Maintenance Officer'] },
];

const clean = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ');

/**
 * The title a unit's own supervising post would carry.
 *
 * "Haematology" becomes "Haematology Unit Supervisor"; a unit already called
 * "Molecular Biology Unit" becomes "Molecular Biology Unit Supervisor" rather
 * than "Molecular Biology Unit Unit Supervisor". An office that no existing
 * post heads is given an officer rather than a supervisor, because that is
 * what a laboratory calls the person who runs one.
 */
export function supervisingPostTitle(unitName: unknown, unitKind: string | null | undefined): string {
  const base = clean(unitName).replace(/\s+(unit|section|department|office|desk)$/i, '').trim() || clean(unitName);
  return unitKind === 'administrative' ? `${base} Officer` : `${base} Unit Supervisor`;
}

/** The post that supervises this unit today, where the laboratory has named one. */
export function supervisingPostOf(db: DB, sectionId: number): { id: number; title: string } | null {
  const row = db.prepare(`SELECT id, title FROM positions
      WHERE supervises_section_id = ? AND COALESCE(is_active, 1) = 1 ORDER BY id LIMIT 1`).get(sectionId) as any;
  return row ? { id: Number(row.id), title: String(row.title) } : null;
}

/** A post by title, case-insensitively, whether or not it is still active. */
function postByTitle(db: DB, title: string): { id: number; title: string; supervises: number | null; is_active: number } | null {
  const row = db.prepare(`SELECT id, title, supervises_section_id AS supervises, COALESCE(is_active, 1) AS is_active
      FROM positions WHERE title = ? COLLATE NOCASE LIMIT 1`).get(title) as any;
  return row ? { id: Number(row.id), title: String(row.title), supervises: row.supervises ?? null, is_active: Number(row.is_active) } : null;
}

/**
 * An existing post that already heads this office, by the laboratory's own
 * naming. Only a post that supervises NOTHING is offered: one that already
 * runs another unit is not quietly moved.
 */
export function suggestedHeadPost(db: DB, unitName: unknown): { id: number; title: string } | null {
  const name = clean(unitName).toLowerCase();
  if (!name) return null;
  for (const entry of OFFICE_HEAD_POSTS) {
    if (!entry.unit.test(name)) continue;
    for (const title of entry.posts) {
      const post = postByTitle(db, title);
      if (post && post.is_active === 1 && post.supervises === null) return { id: post.id, title: post.title };
    }
  }
  return null;
}

/** Attach an existing post to a unit, where nothing else already supervises it. */
function attach(db: DB, positionId: number, sectionId: number): boolean {
  const taken = db.prepare(`SELECT id FROM positions
      WHERE supervises_section_id = ? AND id != ? AND COALESCE(is_active, 1) = 1`).get(sectionId, positionId);
  if (taken) return false;
  db.prepare(`UPDATE positions SET supervises_section_id = ?, is_core = 1, is_active = 1,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(sectionId, positionId);
  // Whoever already holds the post is running the unit from today.
  const holder = db.prepare(`SELECT staff_id FROM staff_position_assignments
      WHERE position_id = ? AND is_active = 1 AND assignment_type = 'primary'
      ORDER BY id DESC LIMIT 1`).get(positionId) as { staff_id: number } | undefined;
  if (holder?.staff_id) db.prepare('UPDATE sections SET head_staff_id = ? WHERE id = ?').run(holder.staff_id, sectionId);
  return true;
}

/**
 * Give this unit a supervising post, if it has not got one.
 *
 * Idempotent: a unit that is already supervised is left exactly as it is, so
 * this is safe to call from the create route, from a repair pass and from the
 * screen's own "create the post" button alike.
 *
 * `preferredPositionId` is the laboratory saying which post heads the unit,
 * and it wins over everything below it.
 */
export function ensureSupervisingPost(db: DB, sectionId: unknown, options: {
  preferredPositionId?: unknown;
  /** Create a post of the unit's own where no existing one fits. Default true. */
  createIfMissing?: boolean;
} = {}): EnsurePostOutcome {
  const id = Number(sectionId);
  if (!Number.isFinite(id) || id <= 0) return { positionId: null, title: null, created: false, attached: false, note: 'No unit.' };
  const unit = db.prepare('SELECT id, name, unit_kind AS kind FROM sections WHERE id = ?').get(id) as
    { id: number; name: string; kind: string | null } | undefined;
  if (!unit) return { positionId: null, title: null, created: false, attached: false, note: 'No such unit.' };

  const already = supervisingPostOf(db, id);
  if (already) return { positionId: already.id, title: already.title, created: false, attached: false, note: 'Already supervised.' };

  // 1. The post the laboratory named.
  const preferred = Number(options.preferredPositionId);
  if (Number.isFinite(preferred) && preferred > 0) {
    const row = db.prepare('SELECT id, title FROM positions WHERE id = ?').get(preferred) as any;
    if (row && attach(db, Number(row.id), id)) {
      db.prepare('UPDATE sections SET head_position_id = ? WHERE id = ?').run(Number(row.id), id);
      return { positionId: Number(row.id), title: String(row.title), created: false, attached: true };
    }
  }

  // 2. An office draws its head from a post the laboratory already has.
  if ((unit.kind ?? 'clinical') === 'administrative') {
    const suggested = suggestedHeadPost(db, unit.name);
    if (suggested && attach(db, suggested.id, id)) {
      db.prepare('UPDATE sections SET head_position_id = ? WHERE id = ?').run(suggested.id, id);
      return { positionId: suggested.id, title: suggested.title, created: false, attached: true };
    }
  }

  if (options.createIfMissing === false) {
    return { positionId: null, title: null, created: false, attached: false, note: 'No post fits, and none was created.' };
  }

  // 3. A post of the unit's own. An existing post of the same name that
  //    supervises nothing is reused rather than duplicated — the titles are
  //    unique in the database, and a laboratory that typed it by hand first
  //    should not be met with "that title already exists".
  const wanted = supervisingPostTitle(unit.name, unit.kind);
  const existing = postByTitle(db, wanted);
  if (existing) {
    if (existing.supervises !== null && existing.supervises !== id) {
      return { positionId: null, title: null, created: false, attached: false, note: `"${existing.title}" already supervises another unit.` };
    }
    if (attach(db, existing.id, id)) {
      db.prepare('UPDATE sections SET head_position_id = ? WHERE id = ?').run(existing.id, id);
      return { positionId: existing.id, title: existing.title, created: false, attached: true };
    }
    return { positionId: null, title: null, created: false, attached: false, note: 'That unit is already supervised.' };
  }

  // A supervising post is an office by definition, whatever the title reads
  // like, so it is marked one rather than guessed at.
  const core = 1;
  const inserted = db.prepare(`INSERT INTO positions (title, description, is_active, is_core, supervises_section_id)
      VALUES (?, ?, 1, ?, ?)`)
    .run(wanted, `Supervises the ${clean(unit.name)} unit. Created with the unit.`, core, id);
  const newId = Number(inserted.lastInsertRowid);
  db.prepare('UPDATE sections SET head_position_id = ? WHERE id = ?').run(newId, id);
  return { positionId: newId, title: wanted, created: true, attached: true };
}

/** Recorded once the repair below has run, so it never runs a second time. */
const BACKFILL_FLAG = 'supervisingPostsBackfilled';

/**
 * Every active unit that has no supervising post, given one — ONCE.
 *
 * A laboratory upgrading into this release finds Reception & Phlebotomy, and
 * anything else it added over the years, already appointable rather than
 * having to notice and repair each one.
 *
 * It must run once and never again. `seedDefaults` is called on every
 * `/setup/status`, which the app asks for on every page load, so a repair
 * that ran each time would quietly undo the laboratory's own decisions: an
 * administrator who detached a unit's supervising post on purpose would find
 * it re-attached on the next screen they opened. From here on, a unit gets
 * its post when it is created, and the register's own button creates one for
 * a unit that is left without.
 */
export function backfillSupervisingPosts(db: DB, options: { force?: boolean } = {}): Array<{ sectionId: number; title: string; created: boolean }> {
  const done: Array<{ sectionId: number; title: string; created: boolean }> = [];
  if (!options.force) {
    try {
      const flag = db.prepare('SELECT value FROM settings WHERE key = ?').get(BACKFILL_FLAG) as { value?: string } | undefined;
      if (flag?.value) return done;
    } catch { /* no settings table yet: nothing has been repaired, so carry on */ }
  }
  let units: Array<{ id: number }> = [];
  try {
    units = db.prepare(`SELECT s.id FROM sections s
        WHERE s.is_active = 1
          AND NOT EXISTS (SELECT 1 FROM positions p
            WHERE p.supervises_section_id = s.id AND COALESCE(p.is_active, 1) = 1)
        ORDER BY s.id`).all() as Array<{ id: number }>;
  } catch { return done; }
  for (const unit of units) {
    try {
      const outcome = ensureSupervisingPost(db, unit.id);
      if (outcome.positionId && outcome.title) done.push({ sectionId: unit.id, title: outcome.title, created: outcome.created });
    } catch { /* one unit the laboratory must name by hand is not worth failing the upgrade for */ }
  }
  try {
    db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)`).run(BACKFILL_FLAG, new Date().toISOString());
  } catch { /* an older settings table without updated_at: the repair still ran */ }
  return done;
}
