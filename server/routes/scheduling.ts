import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { getDb, uploadRoot, evidenceRoot } from '../db/database.js';
import { requirePermission } from '../middleware/permissions.js';
import { requireAuth } from '../middleware/auth.js';
import { audit } from '../services/auditService.js';
import { generateRecordNumber } from '../utils/recordNumber.js';
import { parseIntNullable, getStaffIdOrCurrent } from './routeHelpers.js';
import { resolvePermission } from '../services/permissionResolver.js';
import { unitsLedByRequest, individuallyDenied, mayActOnUnit } from '../services/unitLeadership.js';
import { recordModuleCommunication, recordDispatch, findModuleCommunication } from '../services/communicationService.js';
import { applyMemoToRegister, activeMemo, currentMonth } from '../services/unitMembership.js';

// ==========================================================================
// Duty Roster & Scheduling
//   * Duty roster       — department-wide monthly grid (staff × days → shift)
//   * Reassignment memo — monthly unit/staff re-assignment schedule
//   * Bench schedule    — per-unit monthly grid (staff × days → bench)
//   * Shift-type & bench catalogues that drive the grids and legends
// Every roster/schedule prints to match the laboratory's paper forms, with the
// laboratory logo embedded. All staff may view/print; editing is gated by the
// personnel module permissions (create/edit/approve).
// ==========================================================================

function escHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAY_LETTER = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function monthMeta(month: string) {
  // month = 'YYYY-MM'
  const [y, m] = String(month || '').split('-').map(Number);
  const year = Number.isFinite(y) ? y : new Date().getFullYear();
  const mi = Number.isFinite(m) && m >= 1 && m <= 12 ? m - 1 : new Date().getMonth();
  const days = new Date(year, mi + 1, 0).getDate();
  return {
    year, monthIndex: mi, days,
    label: `${MONTH_NAMES[mi]}, ${year}`,
    startDate: `${year}-${String(mi + 1).padStart(2, '0')}-01`,
    endDate: `${year}-${String(mi + 1).padStart(2, '0')}-${String(days).padStart(2, '0')}`,
    weekdayOf: (day: number) => WEEKDAY_LETTER[new Date(year, mi, day).getDay()],
    isWeekend: (day: number) => { const d = new Date(year, mi, day).getDay(); return d === 0 || d === 6; },
  };
}

// The effective head of a unit on a given date: the acting head if one is in
// force, otherwise the substantive head recorded on the section. Shared by the
// reassignment memo (so a unit's supervisor is always the real head) and the
// unit-supervisors board.
function computeEffectiveHead(db: any, sectionId: number, onDate: string) {
  const section = db.prepare('SELECT id, name, head_staff_id FROM sections WHERE id = ?').get(sectionId) as any;
  if (!section) return null;
  const substName = section.head_staff_id
    ? (db.prepare('SELECT full_name FROM staff WHERE id = ?').get(section.head_staff_id) as any)?.full_name ?? null : null;
  const acting = db.prepare(`SELECT a.*, s.full_name AS acting_name FROM acting_unit_heads a
    JOIN staff s ON s.id = a.acting_staff_id
    WHERE a.section_id = ? AND a.status = 'active' AND a.start_date <= ? AND a.end_date >= ?
    ORDER BY a.start_date DESC, a.id DESC LIMIT 1`).get(sectionId, onDate, onDate) as any;
  if (acting) return { staffId: acting.acting_staff_id, name: acting.acting_name, acting: true, actingUntil: acting.end_date, reason: acting.reason ?? null, substantiveHeadStaffId: section.head_staff_id ?? null, substantiveName: substName };
  return { staffId: section.head_staff_id ?? null, name: substName, acting: false, actingUntil: null, reason: null, substantiveHeadStaffId: section.head_staff_id ?? null, substantiveName: substName };
}

// Read the laboratory masthead + logo (as a data URI) for printed documents.
function labHeader(db: any): { org: string; facility: string; subtitle: string; logo: string | null; signatory: string } {
  const p = db.prepare('SELECT * FROM laboratory_profile WHERE id = 1').get() as any;
  let logo: string | null = null;
  if (p?.logo_file_id) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(p.logo_file_id) as any;
    if (file) {
      const root = file.storage_area === 'evidence' ? evidenceRoot : uploadRoot;
      const fp = path.join(root, file.stored_name);
      if (fs.existsSync(fp)) {
        try {
          const bytes = fs.readFileSync(fp);
          logo = `data:${file.mime_type || 'image/png'};base64,${bytes.toString('base64')}`;
        } catch { logo = null; }
      }
    }
  }
  const facilityBits = [p?.facility_name, [p?.city, p?.country].filter(Boolean).join(', ')].filter(Boolean);
  return {
    org: p?.short_name || p?.facility_name || 'Laboratory',
    facility: p?.facility_name || '',
    subtitle: facilityBits.join(' — '),
    logo,
    signatory: p?.facility_name || '',
  };
}

function printShell(title: string, headHtml: string, bodyHtml: string, autoprint: boolean): string {
  const autoprintScript = autoprint ? '<script>window.addEventListener("load", () => { setTimeout(() => window.print(), 300); });</script>' : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>${escHtml(title)}</title>
<style>
@page{size:A4 landscape;margin:8mm}
*{box-sizing:border-box}
html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:Arial,Helvetica,sans-serif;color:#111;padding:10px 14px;margin:0}
.no-print{background:#f4f6fb;padding:8px 12px;border:1px solid #ccd;border-radius:6px;margin-bottom:12px;font-size:12px}
.mast{display:flex;align-items:center;gap:16px;margin-bottom:6px}
.mast img{height:82px;width:auto;object-fit:contain}
.mast-txt{flex:1;text-align:center}
.mast-txt .org{font-weight:bold;font-size:16px;line-height:1.35;letter-spacing:.3px}
.doc-title{text-align:center;font-weight:bold;font-size:16px;letter-spacing:2px;text-decoration:underline;margin:6px 0 12px}
/* Grid fills the sheet: tall rows + readable type, all as selectable text. */
table.grid{border-collapse:collapse;width:100%;table-layout:fixed}
table.grid th,table.grid td{border:1px solid #444;text-align:center;font-size:12px;padding:2px 1px;overflow:hidden;white-space:nowrap;height:30px}
/* The name column is sized from the longest name on the roster (see colW
   below) and never clips: a roster that prints "BENEDICT ODEI-BAW" instead of
   the person's name is not a record of who was on duty. Overflow is visible
   and the text may fall to a second line on the few names that are longer
   than the measured column, which keeps every character on the page. */
table.grid td.name,table.grid th.name{text-align:left;font-weight:bold;font-family:'Courier New',monospace;font-size:11px;padding:2px 5px;white-space:normal;overflow:visible;overflow-wrap:break-word;line-height:1.15}
table.grid .hdr{background:#c85a2a;color:#fff;font-weight:bold}
table.grid .hdr-wknd{background:#a8471f;color:#fff;font-weight:bold}
table.grid .monthcell{background:#fff;color:#c85a2a;font-weight:bold;font-style:italic;font-size:12px;text-align:left;padding-left:6px}
table.grid .wknd{background:#f3d9cc}
.legend{margin-top:14px;font-size:12.5px;font-family:'Courier New',monospace;font-weight:bold}
.legend span{margin-right:30px;white-space:nowrap;display:inline-block;margin-bottom:4px}
.memo h1{font-size:26px;margin:0 0 8px;font-family:'Times New Roman',serif}
.memo .metaline{font-size:13px;margin:2px 0;font-family:'Times New Roman',serif}
.memo table{border-collapse:collapse;width:100%;margin:14px 0;font-family:'Times New Roman',serif}
.memo th,.memo td{border:1px solid #333;padding:6px 8px;text-align:left;font-size:12.5px;vertical-align:top}
.memo th{font-weight:bold}
.memo .nb{font-family:'Times New Roman',serif;font-size:12.5px}
.memo .nb b{display:block;margin:8px 0 4px}
.sign{margin-top:26px;font-family:'Times New Roman',serif;font-size:13px}
.footer{font-size:9px;color:#666;margin-top:18px;border-top:1px solid #ccc;padding-top:5px}
@media print{.no-print{display:none}body{padding:0}}
</style>${autoprintScript}</head><body>
<div class="no-print">The print dialog opens automatically — choose any printer or <b>Save as PDF</b>. <button onclick="window.print()">Print</button> <a href="?autoprint=0">disable autoprint</a></div>
${headHtml}
${bodyHtml}
<div class="footer">SECH_LIMS by Nickland · Generated ${new Date().toISOString().slice(0, 19).replace('T', ' ')} · Prepared for posting in the laboratory.</div>
</body></html>`;
}

/**
 * How wide the NAMES column has to be for every name to print in full.
 *
 * The column was a flat 120px with `overflow:hidden`, so a roster posted on
 * the laboratory wall read "BENEDICT ODEI-BAW", "BRIGHT ATTAH-MENS" and
 * "STEPHEN APPIAH-KA" — the people on duty, identifiable only by guesswork.
 * It is measured from the longest name instead, in the monospaced face the
 * column actually prints in, and bounded so the day columns stay legible on
 * one A4 landscape sheet: never narrower than the old column, never wide
 * enough to squeeze a month of days off the page.
 */
const NAME_COL_MIN = 120;
const NAME_COL_MAX = 250;
function nameColumnWidth(names: Array<string | null | undefined>): number {
  // 'Courier New' at 11px advances 0.6em per character; 12px of horizontal
  // padding and the two borders are added on top.
  const longest = names.reduce((n, name) => Math.max(n, String(name ?? '').length), 0);
  return Math.min(NAME_COL_MAX, Math.max(NAME_COL_MIN, Math.ceil(longest * 6.7) + 14));
}

function mastheadHtml(h: ReturnType<typeof labHeader>, orgLines: string, docTitle: string): string {
  return `<div class="mast">${h.logo ? `<img src="${h.logo}" alt="logo"/>` : '<div style="width:78px"></div>'}
<div class="mast-txt"><div class="org">${orgLines}</div></div><div style="width:78px"></div></div>
<div class="doc-title">${escHtml(docTitle)}</div>`;
}

export function schedulingRoutes() {
  const router = Router();
  router.use(requireAuth);

  // ========================= Shift-type catalogue =========================
  router.get('/shift-types', requirePermission('personnel.rosters', 'view'), (_req, res) => {
    res.json(getDb().prepare('SELECT * FROM roster_shift_types ORDER BY display_order, id').all());
  });
  router.post('/shift-types', requirePermission('settings', 'create'), (req, res) => {
    const db = getDb();
    const code = String(req.body.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ error: 'A shift code is required.' });
    if (!req.body.label) return res.status(400).json({ error: 'A label is required.' });
    if (db.prepare('SELECT id FROM roster_shift_types WHERE code = ?').get(code)) return res.status(409).json({ error: `Shift code "${code}" already exists.` });
    const order = (db.prepare('SELECT COALESCE(MAX(display_order),0)+1 n FROM roster_shift_types').get() as { n: number }).n;
    const r = db.prepare('INSERT INTO roster_shift_types (code, label, category, bg_color, text_color, display_order, is_active, is_system) VALUES (?, ?, ?, ?, ?, ?, 1, 0)')
      .run(code, String(req.body.label), req.body.category || 'shift', req.body.bgColor || '#ffffff', req.body.textColor || '#111111', parseIntNullable(req.body.displayOrder) ?? order);
    audit(req, { action: 'create', entity: 'roster_shift_types', entityId: Number(r.lastInsertRowid), newValue: { code, ...req.body } });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });
  router.put('/shift-types/:id', requirePermission('settings', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM roster_shift_types WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Shift type not found' });
    db.prepare('UPDATE roster_shift_types SET label = ?, category = ?, bg_color = ?, text_color = ?, display_order = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(req.body.label ?? ex.label, req.body.category ?? ex.category, req.body.bgColor ?? ex.bg_color, req.body.textColor ?? ex.text_color,
        parseIntNullable(req.body.displayOrder) ?? ex.display_order, req.body.isActive === undefined ? ex.is_active : (req.body.isActive ? 1 : 0), req.params.id);
    audit(req, { action: 'edit', entity: 'roster_shift_types', entityId: req.params.id, oldValue: ex, newValue: req.body });
    res.json({ ok: true });
  });
  router.delete('/shift-types/:id', requirePermission('settings', 'void_archive'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM roster_shift_types WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Shift type not found' });
    if (ex.is_system) { db.prepare('UPDATE roster_shift_types SET is_active = 0 WHERE id = ?').run(req.params.id); return res.json({ ok: true, deactivated: true }); }
    db.prepare('DELETE FROM roster_shift_types WHERE id = ?').run(req.params.id);
    audit(req, { action: 'delete', entity: 'roster_shift_types', entityId: req.params.id, oldValue: ex });
    res.json({ ok: true });
  });

  // ========================= Bench catalogue (per unit) =========================
  router.get('/sections/:id/benches', requirePermission('personnel.rosters', 'view'), (req, res) => {
    res.json(getDb().prepare('SELECT * FROM section_benches WHERE section_id = ? ORDER BY display_order, id').all(req.params.id));
  });
  router.post('/sections/:id/benches', requirePermission('settings', 'create'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM sections WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Unit not found' });
    if (!req.body.name || !String(req.body.name).trim()) return res.status(400).json({ error: 'A bench name is required.' });
    const order = (db.prepare('SELECT COALESCE(MAX(display_order),0)+1 n FROM section_benches WHERE section_id = ?').get(req.params.id) as { n: number }).n;
    const r = db.prepare('INSERT INTO section_benches (section_id, name, code, description, display_order, is_active) VALUES (?, ?, ?, ?, ?, 1)')
      .run(req.params.id, String(req.body.name).trim(), req.body.code || null, req.body.description || null, parseIntNullable(req.body.displayOrder) ?? order);
    audit(req, { action: 'create', entity: 'section_benches', entityId: Number(r.lastInsertRowid), newValue: { sectionId: req.params.id, ...req.body } });
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });
  router.put('/benches/:benchId', requirePermission('settings', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM section_benches WHERE id = ?').get(req.params.benchId) as any;
    if (!ex) return res.status(404).json({ error: 'Bench not found' });
    db.prepare('UPDATE section_benches SET name = ?, code = ?, description = ?, display_order = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(req.body.name ?? ex.name, req.body.code ?? ex.code, req.body.description ?? ex.description, parseIntNullable(req.body.displayOrder) ?? ex.display_order,
        req.body.isActive === undefined ? ex.is_active : (req.body.isActive ? 1 : 0), req.params.benchId);
    audit(req, { action: 'edit', entity: 'section_benches', entityId: req.params.benchId, oldValue: ex, newValue: req.body });
    res.json({ ok: true });
  });
  router.delete('/benches/:benchId', requirePermission('settings', 'void_archive'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM section_benches WHERE id = ?').get(req.params.benchId);
    if (!ex) return res.status(404).json({ error: 'Bench not found' });
    db.prepare('DELETE FROM section_benches WHERE id = ?').run(req.params.benchId);
    audit(req, { action: 'delete', entity: 'section_benches', entityId: req.params.benchId, oldValue: ex });
    res.json({ ok: true });
  });

  // ========================= Duty rosters (department-wide monthly grid) =========================
  router.get('/duty-rosters', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    let q = 'SELECT r.*, d.name AS department_name FROM duty_rosters r LEFT JOIN departments d ON d.id = r.department_id';
    const params: unknown[] = [];
    if (req.query.month) { q += ' WHERE r.month = ?'; params.push(req.query.month); }
    q += ' ORDER BY COALESCE(r.month, r.roster_start_date) DESC, r.id DESC';
    res.json(db.prepare(q).all(...params));
  });

  router.post('/duty-rosters', requirePermission('personnel.rosters', 'create'), (req, res) => {
    const db = getDb();
    const month = String(req.body.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'A month (YYYY-MM) is required.' });
    const mm = monthMeta(month);
    const h = labHeader(db);
    const createdAt = new Date().toISOString();
    const rosterNumber = generateRecordNumber(db, 'duty_rosters', 'ROSTER', createdAt);
    // Default enabled shift subset: all active shift-type codes, unless supplied.
    const activeCodes = (db.prepare("SELECT code FROM roster_shift_types WHERE is_active = 1 ORDER BY display_order").all() as Array<{ code: string }>).map(c => c.code);
    const shiftCodes = Array.isArray(req.body.shiftCodes) && req.body.shiftCodes.length ? req.body.shiftCodes : activeCodes;
    const orgLines = `${(h.org || '').toUpperCase()}`;
    const result = db.prepare(`INSERT INTO duty_rosters (roster_number, department_id, section_id, month, title, shift_codes, header_org, header_facility, header_subtitle, roster_start_date, roster_end_date, status, prepared_by_staff_id, notes, created_by, created_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`)
      .run(rosterNumber, parseIntNullable(req.body.departmentId), month, req.body.title || 'DUTY ROSTER', JSON.stringify(shiftCodes),
        req.body.headerOrg || orgLines, req.body.headerFacility || h.facility, req.body.headerSubtitle || h.subtitle,
        mm.startDate, mm.endDate, getStaffIdOrCurrent(req, req.body.preparedByStaffId), req.body.notes ?? null, req.user!.id, createdAt);
    const rosterId = Number(result.lastInsertRowid);
    const copyFromId = parseIntNullable(req.body.copyFromId);
    const src = copyFromId ? db.prepare('SELECT * FROM duty_rosters WHERE id = ?').get(copyFromId) as any : null;
    const insRow = db.prepare('INSERT INTO duty_roster_rows (roster_id, staff_id, label, display_order) VALUES (?, ?, ?, ?)');
    if (src) {
      // Use a previous roster as a template: copy its rows (staff + label rows)
      // and, unless told otherwise, the painted shifts too, remapping to the new
      // days. This saves rebuilding the whole month from scratch.
      const srcRows = db.prepare('SELECT * FROM duty_roster_rows WHERE roster_id = ? ORDER BY display_order, id').all(copyFromId) as any[];
      const includeCells = req.body.copyCells !== false;
      const insCell = db.prepare('INSERT OR IGNORE INTO duty_roster_cells (roster_id, row_id, day, shift_code, note) VALUES (?, ?, ?, ?, ?)');
      for (const sr of srcRows) {
        const newRowId = Number(insRow.run(rosterId, sr.staff_id, sr.label, sr.display_order).lastInsertRowid);
        if (includeCells) {
          const srcCells = db.prepare('SELECT * FROM duty_roster_cells WHERE row_id = ? AND day <= ?').all(sr.id, mm.days) as any[];
          for (const c of srcCells) insCell.run(rosterId, newRowId, c.day, c.shift_code, c.note);
        }
      }
      // Carry the template's title and shift subset when not explicitly provided.
      if (!req.body.title && src.title) db.prepare('UPDATE duty_rosters SET title = ? WHERE id = ?').run(src.title, rosterId);
      if (!(Array.isArray(req.body.shiftCodes) && req.body.shiftCodes.length) && src.shift_codes) db.prepare('UPDATE duty_rosters SET shift_codes = ? WHERE id = ?').run(src.shift_codes, rosterId);
    } else {
      /*
       * Fresh roster: the staff it covers.
       *
       * Every active member of staff, in register order, unless the person
       * creating it named the ones it is for. A laboratory that rosters one
       * unit at a time had to create the whole establishment and delete the
       * rows it did not want, which is thirty deletions to build a roster of
       * five. `staffIds` is taken in the order it is given, so the order
       * chosen on the form is the order on the sheet.
       */
      const chosen = Array.isArray(req.body.staffIds)
        ? req.body.staffIds.map((value: unknown) => parseIntNullable(value)).filter((value: number | null) => value !== null)
        : null;
      const staff = chosen && chosen.length
        ? (chosen as number[])
          .map(id => db.prepare('SELECT id FROM staff WHERE id = ?').get(id) as { id: number } | undefined)
          .filter((row): row is { id: number } => Boolean(row))
        : db.prepare("SELECT id FROM staff WHERE is_active = 1 ORDER BY full_name").all() as Array<{ id: number }>;
      staff.forEach((s, i) => insRow.run(rosterId, s.id, null, i + 1));
    }
    audit(req, { action: 'create', entity: 'duty_rosters', entityId: rosterId, newValue: { rosterNumber, month, copyFromId } });
    res.status(201).json({ id: rosterId, rosterNumber });
  });

  function loadRoster(db: any, id: unknown) {
    const roster = db.prepare('SELECT r.*, d.name AS department_name FROM duty_rosters r LEFT JOIN departments d ON d.id = r.department_id WHERE r.id = ?').get(id);
    if (!roster) return null;
    const rows = db.prepare('SELECT rr.*, s.full_name AS staff_name FROM duty_roster_rows rr LEFT JOIN staff s ON s.id = rr.staff_id WHERE rr.roster_id = ? ORDER BY rr.display_order, rr.id').all(id);
    const cells = db.prepare('SELECT * FROM duty_roster_cells WHERE roster_id = ?').all(id);
    return { ...roster, rows, cells };
  }

  router.get('/duty-rosters/:id', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    const roster = loadRoster(db, req.params.id);
    if (!roster) return res.status(404).json({ error: 'Roster not found' });
    const shiftTypes = db.prepare('SELECT * FROM roster_shift_types ORDER BY display_order, id').all();
    res.json({ ...roster, shiftTypes });
  });

  router.put('/duty-rosters/:id', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM duty_rosters WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Roster not found' });
    const b = req.body;
    let month = ex.month, start = ex.roster_start_date, end = ex.roster_end_date;
    if (b.month && /^\d{4}-\d{2}$/.test(b.month)) { month = b.month; const mm = monthMeta(month); start = mm.startDate; end = mm.endDate; }
    db.prepare(`UPDATE duty_rosters SET title = ?, month = ?, shift_codes = ?, header_org = ?, header_facility = ?, header_subtitle = ?, roster_start_date = ?, roster_end_date = ?, notes = ?, department_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(b.title ?? ex.title, month, b.shiftCodes !== undefined ? JSON.stringify(b.shiftCodes) : ex.shift_codes,
        b.headerOrg ?? ex.header_org, b.headerFacility ?? ex.header_facility, b.headerSubtitle ?? ex.header_subtitle,
        start, end, b.notes ?? ex.notes, b.departmentId !== undefined ? parseIntNullable(b.departmentId) : ex.department_id, req.params.id);
    audit(req, { action: 'edit', entity: 'duty_rosters', entityId: req.params.id, oldValue: ex, newValue: b });
    res.json({ ok: true });
  });

  router.delete('/duty-rosters/:id', requirePermission('personnel.rosters', 'void_archive'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM duty_rosters WHERE id = ?').get(req.params.id);
    if (!ex) return res.status(404).json({ error: 'Roster not found' });
    db.prepare('DELETE FROM duty_roster_cells WHERE roster_id = ?').run(req.params.id);
    db.prepare('DELETE FROM duty_roster_rows WHERE roster_id = ?').run(req.params.id);
    db.prepare('DELETE FROM duty_rosters WHERE id = ?').run(req.params.id);
    audit(req, { action: 'delete', entity: 'duty_rosters', entityId: req.params.id, oldValue: ex });
    res.json({ ok: true });
  });

  // Roster rows (add a staff row or a free-text label/spacer row)
  router.post('/duty-rosters/:id/rows', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM duty_rosters WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Roster not found' });
    const order = parseIntNullable(req.body.displayOrder) ?? (db.prepare('SELECT COALESCE(MAX(display_order),0)+1 n FROM duty_roster_rows WHERE roster_id = ?').get(req.params.id) as { n: number }).n;
    const r = db.prepare('INSERT INTO duty_roster_rows (roster_id, staff_id, label, display_order) VALUES (?, ?, ?, ?)')
      .run(req.params.id, parseIntNullable(req.body.staffId), req.body.label || null, order);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });
  /**
   * The order of the rows, settled in one call.
   *
   * Sending the whole order at once rather than a display number per row:
   * two rows swapping places is one intention, and writing it as two
   * independent edits leaves the roster briefly holding two rows with the
   * same number — which is exactly when somebody's browser reloads.
   */
  router.post('/duty-rosters/:id/rows/order', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM duty_rosters WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Roster not found' });
    const order = Array.isArray(req.body.rowIds)
      ? req.body.rowIds.map((value: unknown) => parseIntNullable(value)).filter((value: number | null) => value !== null) as number[]
      : [];
    if (order.length === 0) return res.status(400).json({ error: 'Give the rows in the order they should appear.' });
    const own = new Set((db.prepare('SELECT id FROM duty_roster_rows WHERE roster_id = ?').all(req.params.id) as Array<{ id: number }>).map(r => r.id));
    const set = db.prepare('UPDATE duty_roster_rows SET display_order = ? WHERE id = ? AND roster_id = ?');
    let position = 0;
    db.transaction(() => {
      // Only this roster's rows, and anything left out keeps its place at the
      // end rather than jumping to the top on a partial list.
      for (const rowId of order) { if (own.has(rowId)) set.run(++position, rowId, req.params.id); }
      for (const rowId of own) { if (!order.includes(rowId)) set.run(++position, rowId, req.params.id); }
    })();
    audit(req, { action: 'edit', entity: 'duty_rosters', entityId: req.params.id, newValue: { rowOrder: order } });
    res.json({ ok: true, count: position });
  });

  router.put('/duty-roster-rows/:rowId', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM duty_roster_rows WHERE id = ?').get(req.params.rowId) as any;
    if (!ex) return res.status(404).json({ error: 'Row not found' });
    db.prepare('UPDATE duty_roster_rows SET staff_id = ?, label = ?, display_order = ? WHERE id = ?')
      .run(req.body.staffId !== undefined ? parseIntNullable(req.body.staffId) : ex.staff_id, req.body.label !== undefined ? req.body.label : ex.label,
        parseIntNullable(req.body.displayOrder) ?? ex.display_order, req.params.rowId);
    res.json({ ok: true });
  });
  router.delete('/duty-roster-rows/:rowId', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM duty_roster_cells WHERE row_id = ?').run(req.params.rowId);
    db.prepare('DELETE FROM duty_roster_rows WHERE id = ?').run(req.params.rowId);
    res.json({ ok: true });
  });

  // Bulk upsert cells. body.cells = [{ rowId, day, shiftCode, note }]
  router.post('/duty-rosters/:id/cells', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM duty_rosters WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Roster not found' });
    const cells: Array<{ rowId: number; day: number; shiftCode?: string | null; note?: string | null }> = Array.isArray(req.body.cells) ? req.body.cells : [];
    const up = db.prepare(`INSERT INTO duty_roster_cells (roster_id, row_id, day, shift_code, note) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(row_id, day) DO UPDATE SET shift_code = excluded.shift_code, note = excluded.note`);
    const del = db.prepare('DELETE FROM duty_roster_cells WHERE row_id = ? AND day = ?');
    const tx = db.transaction(() => {
      for (const c of cells) {
        const code = (c.shiftCode ?? '').toString().trim();
        if (!code && !c.note) del.run(c.rowId, c.day);
        else up.run(req.params.id, c.rowId, c.day, code || null, c.note ?? null);
      }
    });
    tx();
    res.json({ ok: true, count: cells.length });
  });

  router.post('/duty-rosters/:id/approve', requirePermission('personnel.rosters', 'approve'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM duty_rosters WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Roster not found' });
    db.prepare("UPDATE duty_rosters SET status = 'approved', approved_by_staff_id = ?, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(getStaffIdOrCurrent(req, req.body.approvedByStaffId), req.params.id);
    audit(req, { action: 'approve', entity: 'duty_rosters', entityId: req.params.id, oldValue: { status: ex.status } });
    res.json({ ok: true });
  });
  router.post('/duty-rosters/:id/publish', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM duty_rosters WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Roster not found' });
    db.prepare("UPDATE duty_rosters SET status = 'published', published_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    audit(req, { action: 'publish', entity: 'duty_rosters', entityId: req.params.id, oldValue: { status: ex.status } });
    res.json({ ok: true });
  });

  router.get('/duty-rosters/:id/print', requirePermission('personnel.rosters', 'print'), (req, res) => {
    const db = getDb();
    const roster = loadRoster(db, req.params.id) as any;
    if (!roster) return res.status(404).send('Roster not found');
    const mm = monthMeta(roster.month || roster.roster_start_date?.slice(0, 7));
    const h = labHeader(db);
    const shiftTypes = db.prepare('SELECT * FROM roster_shift_types').all() as any[];
    const byCode = new Map(shiftTypes.map(s => [s.code, s]));
    let enabled: string[] = [];
    try { enabled = JSON.parse(roster.shift_codes || '[]'); } catch { enabled = []; }
    // cells lookup
    const cellMap = new Map<string, any>();
    for (const c of roster.cells) cellMap.set(`${c.row_id}:${c.day}`, c);

    const dayNums = Array.from({ length: mm.days }, (_, i) => i + 1);
    // header rows
    const monthLabel = escHtml(mm.label);
    let head1 = `<tr><td class="monthcell" rowspan="1">${monthLabel}</td>`;
    for (const d of dayNums) head1 += `<td class="${mm.isWeekend(d) ? 'hdr-wknd' : 'hdr'}">${mm.weekdayOf(d)}</td>`;
    head1 += '</tr>';
    let head2 = `<th class="name">NAMES</th>`;
    for (const d of dayNums) head2 += `<td class="${mm.isWeekend(d) ? 'hdr-wknd' : 'hdr'}">${d}</td>`;
    head2 = `<tr>${head2}</tr>`;

    let bodyRows = '';
    for (const row of roster.rows) {
      // A row's own label is what the sheet prints, where one is given: a
      // laboratory writes "B. ODEI-BAWUAH (Blood Bank)" on the roster without
      // renaming the person on the staff register.
      const name = row.label || (row.staff_id ? row.staff_name : '');
      let tds = '';
      let d = 1;
      while (d <= mm.days) {
        const cell = cellMap.get(`${row.id}:${d}`);
        const code = cell?.shift_code || '';
        const st = code ? byCode.get(code) : null;
        // Merge consecutive identical leave codes into a single labelled bar.
        if (st && st.category === 'leave') {
          let span = 1;
          while (d + span <= mm.days && (cellMap.get(`${row.id}:${d + span}`)?.shift_code || '') === code) span++;
          if (span >= 2) {
            tds += `<td colspan="${span}" style="background:${st.bg_color};color:${st.text_color};font-weight:bold;letter-spacing:1px">${escHtml((st.label || '').toUpperCase())}</td>`;
            d += span; continue;
          }
        }
        if (st) tds += `<td class="${mm.isWeekend(d) ? 'wknd' : ''}" style="background:${st.bg_color};color:${st.text_color};font-weight:bold">${escHtml(code)}</td>`;
        else tds += `<td class="${mm.isWeekend(d) ? 'wknd' : ''}"></td>`;
        d++;
      }
      bodyRows += `<tr><td class="name">${escHtml(name)}</td>${tds}</tr>`;
    }

    const nameW = nameColumnWidth(roster.rows.map((r: any) => r.label || (r.staff_id ? r.staff_name : '')));
    const colW = `<colgroup><col style="width:${nameW}px"/>${dayNums.map(() => '<col/>').join('')}</colgroup>`;
    const table = `<table class="grid">${colW}<thead>${head1}${head2}</thead><tbody>${bodyRows}</tbody></table>`;

    // legend from enabled codes actually in the catalogue
    const legendCodes = (enabled.length ? enabled : shiftTypes.map(s => s.code)).map(c => byCode.get(c)).filter(Boolean);
    const legend = `<div class="legend">${legendCodes.map((s: any) => `<span><b>${escHtml(s.code)}</b>: ${escHtml((s.label || '').toUpperCase())}</span>`).join('')}</div>`;

    const orgLines = escHtml(roster.header_org || h.org).replace(/\n/g, '<br/>') + (roster.header_facility ? `<br/>${escHtml(roster.header_facility)}` : '') + (roster.header_subtitle && roster.header_subtitle !== roster.header_facility ? `<br/>${escHtml(roster.header_subtitle)}` : '');
    const headHtml = mastheadHtml(h, orgLines, roster.title || 'DUTY ROSTER');
    audit(req, { action: 'print', entity: 'duty_rosters', entityId: req.params.id });
    res.send(printShell(`${roster.roster_number} — Duty Roster`, headHtml, table + legend, req.query.autoprint !== '0'));
  });

  // ========================= Reassignment schedules (memo) =========================
  router.get('/reassignments', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    let q = 'SELECT * FROM reassignment_schedules';
    const params: unknown[] = [];
    if (req.query.month) { q += ' WHERE month = ?'; params.push(req.query.month); }
    q += ' ORDER BY COALESCE(month, effective_date) DESC, id DESC';
    res.json(db.prepare(q).all(...params));
  });

  router.post('/reassignments', requirePermission('personnel.rosters', 'create'), (req, res) => {
    const db = getDb();
    const month = String(req.body.month || '').trim();
    const createdAt = new Date().toISOString();
    const num = generateRecordNumber(db, 'reassignment_schedules', 'REASSIGN', createdAt);
    const mm = month && /^\d{4}-\d{2}$/.test(month) ? monthMeta(month) : null;
    const effective = req.body.effectiveDate || (mm ? mm.startDate : null);
    const intro = req.body.introText || (effective ? `Please take notice of the re-assignment of staff with effect from ${effective} as follows:` : '');
    const defaultNb = [
      'All challenges/excuses should be discussed with the unit supervisor for onward discussion with the laboratory manager.',
      'No two staff in a single unit should leave the laboratory unless permitted to do so by the unit supervisor.',
      'The unit supervisors are responsible for the quality of results and equipment, and the performance of LQMS activities in that unit.',
      'Detail handing over should be done where applicable. Transition staff will be assigned specific duties daily.',
    ].join('\n');
    const r = db.prepare(`INSERT INTO reassignment_schedules (schedule_number, month, effective_date, memo_to, memo_from, memo_date, subject, intro_text, nb_notes, signatory_staff_id, signatory_name, status, prepared_by_staff_id, notes, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`)
      .run(num, month || null, effective, req.body.memoTo || 'All Laboratory Staff', req.body.memoFrom || 'Quality Manager', req.body.memoDate || createdAt.slice(0, 10),
        req.body.subject || 'Re-assignment of Laboratory Staff', intro, req.body.nbNotes ?? defaultNb, parseIntNullable(req.body.signatoryStaffId), req.body.signatoryName || null,
        getStaffIdOrCurrent(req, req.body.preparedByStaffId), req.body.notes ?? null, req.user!.id, createdAt);
    const newId = Number(r.lastInsertRowid);
    // Use a previous schedule as a template: copy all its unit rows so only a
    // few edits are needed for the new month.
    const copyFromId = parseIntNullable(req.body.copyFromId);
    if (copyFromId) {
      const srcRows = db.prepare('SELECT * FROM reassignment_rows WHERE schedule_id = ? ORDER BY display_order, id').all(copyFromId) as any[];
      const insRow = db.prepare(`INSERT INTO reassignment_rows (schedule_id, unit_label, is_span, section_id, supervisor_staff_id, supervisor_text, deputy_staff_id, deputy_text, members_text, member_ids, span_text, display_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const sr of srcRows) insRow.run(newId, sr.unit_label, sr.is_span, sr.section_id, sr.supervisor_staff_id, sr.supervisor_text, sr.deputy_staff_id, sr.deputy_text, sr.members_text, sr.member_ids, sr.span_text, sr.display_order);
      const srcHdr = db.prepare('SELECT nb_notes, subject, memo_from, memo_to, signatory_staff_id, signatory_name FROM reassignment_schedules WHERE id = ?').get(copyFromId) as any;
      if (srcHdr) db.prepare('UPDATE reassignment_schedules SET nb_notes = COALESCE(?, nb_notes), subject = ?, memo_from = ?, memo_to = ?, signatory_staff_id = ?, signatory_name = ? WHERE id = ?')
        .run(srcHdr.nb_notes, srcHdr.subject, srcHdr.memo_from, srcHdr.memo_to, srcHdr.signatory_staff_id, srcHdr.signatory_name, newId);
    }
    audit(req, { action: 'create', entity: 'reassignment_schedules', entityId: newId, newValue: { num, month, copyFromId } });
    res.status(201).json({ id: newId, scheduleNumber: num });
  });

  function loadReassignment(db: any, id: unknown) {
    const s = db.prepare('SELECT * FROM reassignment_schedules WHERE id = ?').get(id) as any;
    if (!s) return null;
    const rows = db.prepare(`SELECT rr.*, sup.full_name AS supervisor_name, dep.full_name AS deputy_name
      FROM reassignment_rows rr LEFT JOIN staff sup ON sup.id = rr.supervisor_staff_id LEFT JOIN staff dep ON dep.id = rr.deputy_staff_id
      WHERE rr.schedule_id = ? ORDER BY rr.display_order, rr.id`).all(id) as any[];
    // A linked unit's supervisor is always its real head — the acting head when
    // one is in force, otherwise the substantive head — never a free choice, so
    // it is resolved here as of the memo's effective date and locked.
    const onDate = /^\d{4}-\d{2}-\d{2}$/.test(String(s.effective_date)) ? s.effective_date : new Date().toISOString().slice(0, 10);
    for (const row of rows) {
      if (row.section_id && !row.is_span) {
        const eh = computeEffectiveHead(db, row.section_id, onDate);
        if (eh) { row.supervisor_staff_id = eh.staffId; row.supervisor_name = eh.name; row.supervisor_text = null; row.supervisor_is_acting = eh.acting ? 1 : 0; }
        row.supervisor_locked = 1;
      } else { row.supervisor_is_acting = 0; row.supervisor_locked = 0; }
    }
    return { ...s, rows };
  }
  router.get('/reassignments/:id', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const r = loadReassignment(getDb(), req.params.id);
    if (!r) return res.status(404).json({ error: 'Schedule not found' });
    res.json(r);
  });
  router.put('/reassignments/:id', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM reassignment_schedules WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Schedule not found' });
    const b = req.body;
    db.prepare(`UPDATE reassignment_schedules SET month = ?, effective_date = ?, memo_to = ?, memo_from = ?, memo_date = ?, subject = ?, intro_text = ?, nb_notes = ?, signatory_staff_id = ?, signatory_name = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(b.month ?? ex.month, b.effectiveDate ?? ex.effective_date, b.memoTo ?? ex.memo_to, b.memoFrom ?? ex.memo_from, b.memoDate ?? ex.memo_date,
        b.subject ?? ex.subject, b.introText ?? ex.intro_text, b.nbNotes ?? ex.nb_notes,
        b.signatoryStaffId !== undefined ? parseIntNullable(b.signatoryStaffId) : ex.signatory_staff_id, b.signatoryName ?? ex.signatory_name, b.notes ?? ex.notes, req.params.id);
    audit(req, { action: 'edit', entity: 'reassignment_schedules', entityId: req.params.id, oldValue: ex, newValue: b });
    res.json({ ok: true });
  });
  router.delete('/reassignments/:id', requirePermission('personnel.rosters', 'void_archive'), (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM reassignment_rows WHERE schedule_id = ?').run(req.params.id);
    db.prepare('DELETE FROM reassignment_schedules WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });
  router.post('/reassignments/:id/approve', requirePermission('personnel.rosters', 'approve'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM reassignment_schedules WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Schedule not found' });
    db.prepare("UPDATE reassignment_schedules SET status = 'approved', approved_by_staff_id = ?, approved_at = CURRENT_TIMESTAMP WHERE id = ?").run(getStaffIdOrCurrent(req, req.body.approvedByStaffId), req.params.id);
    res.json({ ok: true });
  });
  // Publishing a reassignment applies it to the master register: every staff
  // member named on a row that is linked to a real unit/section (supervisor,
  // deputy and members) is moved to that section, so the rest of the system
  // reflects the new unit assignment.
  // The memo acting as the source of truth. It goes through the one writer in
  // unitMembership, so moving somebody here also corrects the derived unit
  // text on their record and leaves an audit entry saying where they came
  // from — which is what was missing when a published memo moved people and
  // their personnel files went on printing the unit they had left.
  function applyReassignmentToRegister(db: any, scheduleId: unknown, actorUserId?: number | null) {
    return applyMemoToRegister(db, scheduleId, actorUserId ?? null);
  }

  /**
   * Edit the memo that is in force and the register follows at once.
   *
   * Only the CURRENT month's memo. A memo for a month that has passed is the
   * record of what happened and must not rewrite where people are today; a
   * memo for a month still to come is a plan, and takes effect when it is
   * published or when its month arrives.
   */
  function applyMemoIfInForce(db: any, scheduleId: unknown, actorUserId: number | null) {
    const inForce = activeMemo(db, currentMonth());
    if (!inForce || Number(inForce.id) !== Number(scheduleId)) return;
    applyMemoToRegister(db, scheduleId, actorUserId);
  }
  /**
   * The reassignment memo's dispatch, in both senses.
   *
   * Publishing moves the staff register AND tells the laboratory, and the
   * second half used to be a printed sheet pinned to a board with nothing on
   * file to say it had gone out. It now goes through the central Communication
   * Service: one numbered memo addressed to all laboratory staff, in their
   * inboxes and in the Communication Log, with the printed copy recorded
   * against it as a dispatch when somebody prints it.
   *
   * `once: true` because a schedule can be published again after an edit, and
   * that is the same memo dispatched twice rather than two memos.
   */
  router.post('/reassignments/:id/publish', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const schedule = db.prepare('SELECT * FROM reassignment_schedules WHERE id = ?').get(req.params.id) as any;
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
    db.prepare("UPDATE reassignment_schedules SET status = 'published', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    const moved = applyReassignmentToRegister(db, req.params.id, req.user?.id ?? null);

    const rows = db.prepare('SELECT * FROM reassignment_rows WHERE schedule_id = ? ORDER BY display_order, id').all(req.params.id) as any[];
    const unitLines = rows.map(r => r.is_span
      ? `${r.unit_label}: ${r.span_text || r.members_text || ''}`
      : `${r.unit_label} — Supervisor: ${r.supervisor_text || r.supervisor_name || '—'}; Deputy: ${r.deputy_text || r.deputy_name || '—'}; Members: ${r.members_text || '—'}`);
    const communication = recordModuleCommunication(req, {
      type: 'memo',
      direction: 'internal',
      channel: 'in_app',
      subject: schedule.subject || 'Re-assignment of Laboratory Staff',
      body: [
        schedule.intro_text || '',
        '',
        ...unitLines,
        '',
        schedule.nb_notes ? `NB:\n${schedule.nb_notes}` : '',
      ].filter(line => line !== null).join('\n').trim(),
      priority: 'normal',
      confidentiality: 'internal',
      requiresAcknowledgement: true,
      audiences: [{ kind: 'audience_group', ref: 'AUD-LAB-ALL', label: schedule.memo_to || 'All Laboratory Staff' }],
      memoToText: schedule.memo_to,
      memoFromText: schedule.memo_from,
      memoDate: schedule.memo_date,
      memoReference: schedule.schedule_number,
      signatoryStaffId: schedule.signatory_staff_id,
      signatoryName: schedule.signatory_name,
      sourceModule: 'personnel',
      sourceRecordType: 'reassignment_schedules',
      sourceRecordId: req.params.id,
      once: true,
    });

    audit(req, { action: 'publish', entity: 'reassignment_schedules', entityId: req.params.id, newValue: { staffReassigned: moved, communicationNumber: communication?.communicationNumber ?? null } });
    res.json({ ok: true, staffReassigned: moved, communicationNumber: communication?.communicationNumber ?? null });
  });
  // Apply the unit reassignment to the master register on demand, without
  // (re)publishing — useful after editing a linked row.
  router.post('/reassignments/:id/apply-to-register', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM reassignment_schedules WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Schedule not found' });
    const moved = applyReassignmentToRegister(db, req.params.id, req.user?.id ?? null);
    audit(req, { action: 'edit', entity: 'reassignment_schedules', entityId: req.params.id, newValue: { staffReassigned: moved } });
    res.json({ ok: true, staffReassigned: moved });
  });

  router.post('/reassignments/:id/rows', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM reassignment_schedules WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Schedule not found' });
    if (!req.body.unitLabel) return res.status(400).json({ error: 'A unit label is required.' });
    const order = parseIntNullable(req.body.displayOrder) ?? (db.prepare('SELECT COALESCE(MAX(display_order),0)+1 n FROM reassignment_rows WHERE schedule_id = ?').get(req.params.id) as { n: number }).n;
    const memberIds = Array.isArray(req.body.memberIds) ? req.body.memberIds.map((x: unknown) => parseIntNullable(x)).filter((x: number | null) => x !== null) : null;
    // A linked unit takes its supervisor from the unit head (or acting head),
    // never from the form; only an unlinked row carries a chosen supervisor.
    const sectionId = parseIntNullable(req.body.sectionId);
    const today = new Date().toISOString().slice(0, 10);
    const supervisorStaffId = sectionId && !req.body.isSpan ? (computeEffectiveHead(db, sectionId, today)?.staffId ?? null) : parseIntNullable(req.body.supervisorStaffId);
    const supervisorText = sectionId && !req.body.isSpan ? null : (req.body.supervisorText || null);
    const r = db.prepare(`INSERT INTO reassignment_rows (schedule_id, unit_label, is_span, section_id, supervisor_staff_id, supervisor_text, deputy_staff_id, deputy_text, members_text, member_ids, span_text, display_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(req.params.id, req.body.unitLabel, req.body.isSpan ? 1 : 0, sectionId, supervisorStaffId, supervisorText,
        parseIntNullable(req.body.deputyStaffId), req.body.deputyText || null, req.body.membersText || null, memberIds ? JSON.stringify(memberIds) : null, req.body.spanText || null, order);
    applyMemoIfInForce(db, req.params.id, req.user?.id ?? null);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });
  router.put('/reassignment-rows/:rowId', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM reassignment_rows WHERE id = ?').get(req.params.rowId) as any;
    if (!ex) return res.status(404).json({ error: 'Row not found' });
    const b = req.body;
    const memberIds = b.memberIds !== undefined ? (Array.isArray(b.memberIds) ? JSON.stringify(b.memberIds.map((x: unknown) => parseIntNullable(x)).filter((x: number | null) => x !== null)) : null) : ex.member_ids;
    const isSpan = b.isSpan === undefined ? ex.is_span : (b.isSpan ? 1 : 0);
    const sectionId = b.sectionId !== undefined ? parseIntNullable(b.sectionId) : ex.section_id;
    // A linked, non-span row's supervisor is always the unit head/acting head.
    const today = new Date().toISOString().slice(0, 10);
    const supervisorStaffId = sectionId && !isSpan
      ? (computeEffectiveHead(db, sectionId, today)?.staffId ?? null)
      : (b.supervisorStaffId !== undefined ? parseIntNullable(b.supervisorStaffId) : ex.supervisor_staff_id);
    const supervisorText = sectionId && !isSpan ? null : (b.supervisorText !== undefined ? b.supervisorText : ex.supervisor_text);
    db.prepare(`UPDATE reassignment_rows SET unit_label = ?, is_span = ?, section_id = ?, supervisor_staff_id = ?, supervisor_text = ?, deputy_staff_id = ?, deputy_text = ?, members_text = ?, member_ids = ?, span_text = ?, display_order = ? WHERE id = ?`)
      .run(b.unitLabel ?? ex.unit_label, isSpan, sectionId, supervisorStaffId, supervisorText,
        b.deputyStaffId !== undefined ? parseIntNullable(b.deputyStaffId) : ex.deputy_staff_id, b.deputyText !== undefined ? b.deputyText : ex.deputy_text,
        b.membersText !== undefined ? b.membersText : ex.members_text, memberIds, b.spanText !== undefined ? b.spanText : ex.span_text,
        parseIntNullable(b.displayOrder) ?? ex.display_order, req.params.rowId);
    applyMemoIfInForce(db, ex.schedule_id, req.user?.id ?? null);
    res.json({ ok: true });
  });
  router.delete('/reassignment-rows/:rowId', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    getDb().prepare('DELETE FROM reassignment_rows WHERE id = ?').run(req.params.rowId);
    res.json({ ok: true });
  });

  router.get('/reassignments/:id/print', requirePermission('personnel.rosters', 'print'), (req, res) => {
    const db = getDb();
    const s = loadReassignment(db, req.params.id) as any;
    if (!s) return res.status(404).send('Schedule not found');
    const h = labHeader(db);
    const supervisor = (r: any) => {
      const name = escHtml(r.supervisor_text || r.supervisor_name || '');
      return r.supervisor_is_acting ? `${name}<br/><small>(Acting Unit Supervisor)</small>` : name;
    };
    const deputy = (r: any) => escHtml(r.deputy_text || r.deputy_name || '');
    let rowsHtml = '';
    for (const r of s.rows) {
      if (r.is_span) {
        rowsHtml += `<tr><td><b>${escHtml(r.unit_label)}</b></td><td colspan="3">${escHtml(r.span_text || r.members_text || '')}</td></tr>`;
      } else {
        rowsHtml += `<tr><td><b>${escHtml(r.unit_label)}</b></td><td>${supervisor(r)}</td><td>${deputy(r)}</td><td>${escHtml(r.members_text || '')}</td></tr>`;
      }
    }
    const nb = String(s.nb_notes || '').split('\n').filter(Boolean).map((n: string) => `<b>${escHtml(n)}</b>`).join('');
    const signName = s.signatory_name || '';
    const body = `<div class="memo">
      <h1>MEMO</h1>
      <div class="metaline"><b>TO:</b> ${escHtml(s.memo_to)}</div>
      <div class="metaline"><b>FROM:</b> ${escHtml(s.memo_from)}</div>
      <div class="metaline"><b>DATE:</b> ${escHtml(s.memo_date || '')}</div>
      <div class="metaline"><b>SUBJECT:</b> ${escHtml(s.subject)}</div>
      <div class="metaline">${escHtml(s.intro_text || '')}</div>
      <table><thead><tr><th>UNIT</th><th>SUPERVISOR</th><th>DEPUTY SUPERVISOR</th><th>MEMBER(S)</th></tr></thead><tbody>${rowsHtml}</tbody></table>
      <div class="nb"><u><b>NB:</b></u>${nb}</div>
      ${signName ? `<div class="sign">……………………………………<br/>${escHtml(signName)}</div>` : ''}
    </div>`;
    // Reassignment memo keeps a portrait layout; override the landscape default.
    const head = `<style>@page{size:A4 landscape;margin:12mm}</style>`;
    // A printed copy of a published memo is one of its dispatches, so it is
    // recorded against the communication rather than only in the audit trail.
    // A memo not yet published has no communication, and nothing is invented.
    const linked = findModuleCommunication(db, {
      type: 'memo', sourceModule: 'personnel',
      sourceRecordType: 'reassignment_schedules', sourceRecordId: req.params.id,
    });
    if (linked) {
      recordDispatch(req, {
        communicationId: linked.id, channel: 'print', dispatchMethod: 'prepared', shareFormat: 'pdf',
        recipientLabel: s.memo_to,
        notes: `Printable copy of ${s.schedule_number} opened for printing or saving as PDF. No delivery confirmation is claimed.`,
      });
    }
    audit(req, { action: 'print', entity: 'reassignment_schedules', entityId: req.params.id });
    res.send(printShell(`${s.schedule_number} — Reassignment`, head, body, req.query.autoprint !== '0'));
  });

  // ========================= Bench schedules (per unit monthly grid) =========================
  /**
   * Who may prepare a bench schedule.
   *
   * A bench schedule is one unit's month: who stands at which bench on which
   * day. The person who decides that is the person running the unit — its
   * head, or whoever is standing in for them — and for a long while they could
   * not, because the only way to reach the grid was the laboratory-wide
   * rosters right, which their profile does not carry. So the schedule was
   * drawn by the administrator or not at all.
   *
   * The right is therefore read twice. Whoever holds `personnel.rosters` at
   * the action asked for may work on ANY unit's schedule, as before. Whoever
   * runs a unit may work on THAT unit's schedule and no other: heading
   * Haematology is not a reason to rearrange Microbiology's benches.
   *
   * What the fallback never does is outrank Access Control. A right withdrawn
   * from a person on the Individuals screen stays withdrawn, and the schedule
   * is still unreachable to anybody who may not view rosters at all.
   */
  function scheduleUnitId(db: any, scheduleId: unknown): number | null {
    const row = db.prepare('SELECT section_id FROM bench_schedules WHERE id = ?').get(scheduleId) as
      { section_id: number | null } | undefined;
    return row?.section_id ?? null;
  }

  function benchWrite(action: string, unitOf: (req: any, db: any) => number | null) {
    return (req: any, res: any, next: any) => {
      if (!req.user) return res.status(401).json({ error: 'Authentication required' });
      if (mayActOnUnit(req, 'personnel.rosters', action, unitOf(req, getDb()))) return next();
      return res.status(403).json({
        error: 'Bench schedules are prepared by the unit that runs them. You may work on your own unit\'s schedule, or hold the rosters right for the rest.',
      });
    };
  }

  /**
   * What this account may do with bench schedules, in one answer.
   *
   * The screen has to know two different things — may I work on every unit, or
   * only on the ones I run — and guessing either from the permission map alone
   * is how a button ends up offered for a unit the API refuses. So the server
   * says it outright, and the grid draws exactly what it is allowed.
   */
  router.get('/bench-schedules/access', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    const may = (action: string) => resolvePermission(req.user!.id, 'personnel.rosters', action).allowed;
    // A person whose rosters rights were withdrawn individually runs no unit
    // as far as this board is concerned: Access Control decided, and running a
    // unit is not a way back in.
    const led = individuallyDenied(req.user!.id, 'personnel.rosters', 'edit') ? [] : unitsLedByRequest(req);
    const everyUnit = db.prepare('SELECT id, name FROM sections WHERE is_active = 1 ORDER BY name')
      .all() as Array<{ id: number; name: string }>;
    res.json({
      canCreateAll: may('create'),
      canEditAll: may('edit'),
      canApproveAll: may('approve'),
      canDeleteAll: may('void_archive'),
      unitsLed: led,
      units: may('create') ? everyUnit : led.map(u => ({ id: u.id, name: u.name })),
    });
  });

  router.get('/bench-schedules', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    let q = 'SELECT bs.*, s.name AS section_name FROM bench_schedules bs JOIN sections s ON s.id = bs.section_id';
    const params: unknown[] = [];
    const cond: string[] = [];
    if (req.query.sectionId) { cond.push('bs.section_id = ?'); params.push(req.query.sectionId); }
    if (req.query.month) { cond.push('bs.month = ?'); params.push(req.query.month); }
    if (cond.length) q += ' WHERE ' + cond.join(' AND ');
    q += ' ORDER BY bs.month DESC, bs.id DESC';
    res.json(db.prepare(q).all(...params));
  });
  router.post('/bench-schedules', benchWrite('create', req => parseIntNullable(req.body?.sectionId)), (req, res) => {
    const db = getDb();
    const sectionId = parseIntNullable(req.body.sectionId);
    const month = String(req.body.month || '').trim();
    if (!sectionId) return res.status(400).json({ error: 'A unit/section is required.' });
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'A month (YYYY-MM) is required.' });
    const section = db.prepare('SELECT id, name FROM sections WHERE id = ?').get(sectionId) as any;
    if (!section) return res.status(404).json({ error: 'Unit not found' });
    const createdAt = new Date().toISOString();
    const num = generateRecordNumber(db, 'bench_schedules', 'BENCH', createdAt);
    const r = db.prepare(`INSERT INTO bench_schedules (schedule_number, section_id, month, title, status, prepared_by_staff_id, notes, created_by, created_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`)
      .run(num, sectionId, month, req.body.title || `${section.name} Bench Schedule`, getStaffIdOrCurrent(req, req.body.preparedByStaffId), req.body.notes ?? null, req.user!.id, createdAt);
    const scheduleId = Number(r.lastInsertRowid);
    const insRow = db.prepare('INSERT INTO bench_schedule_rows (schedule_id, staff_id, label, display_order) VALUES (?, ?, ?, ?)');
    const copyFromId = parseIntNullable(req.body.copyFromId);
    const src = copyFromId ? db.prepare('SELECT * FROM bench_schedules WHERE id = ?').get(copyFromId) as any : null;
    if (src) {
      // Template from a previous bench schedule (rows + bench assignments).
      const daysInNew = monthMeta(month).days;
      const includeCells = req.body.copyCells !== false;
      const srcRows = db.prepare('SELECT * FROM bench_schedule_rows WHERE schedule_id = ? ORDER BY display_order, id').all(copyFromId) as any[];
      const insCell = db.prepare('INSERT OR IGNORE INTO bench_schedule_cells (schedule_id, row_id, day, value, note) VALUES (?, ?, ?, ?, ?)');
      for (const sr of srcRows) {
        const newRowId = Number(insRow.run(scheduleId, sr.staff_id, sr.label, sr.display_order).lastInsertRowid);
        if (includeCells) for (const c of db.prepare('SELECT * FROM bench_schedule_cells WHERE row_id = ? AND day <= ?').all(sr.id, daysInNew) as any[]) insCell.run(scheduleId, newRowId, c.day, c.value, c.note);
      }
    } else {
      const staff = db.prepare("SELECT id FROM staff WHERE section_id = ? AND is_active = 1 ORDER BY full_name").all(sectionId) as Array<{ id: number }>;
      staff.forEach((st, i) => insRow.run(scheduleId, st.id, null, i + 1));
    }
    audit(req, { action: 'create', entity: 'bench_schedules', entityId: scheduleId, newValue: { num, sectionId, month, copyFromId } });
    res.status(201).json({ id: scheduleId, scheduleNumber: num });
  });
  function loadBench(db: any, id: unknown) {
    const bs = db.prepare('SELECT bs.*, s.name AS section_name FROM bench_schedules bs JOIN sections s ON s.id = bs.section_id WHERE bs.id = ?').get(id);
    if (!bs) return null;
    const rows = db.prepare('SELECT r.*, s.full_name AS staff_name FROM bench_schedule_rows r LEFT JOIN staff s ON s.id = r.staff_id WHERE r.schedule_id = ? ORDER BY r.display_order, r.id').all(id);
    const cells = db.prepare('SELECT * FROM bench_schedule_cells WHERE schedule_id = ?').all(id);
    const benches = db.prepare('SELECT * FROM section_benches WHERE section_id = ? ORDER BY display_order, id').all((bs as any).section_id);
    return { ...bs, rows, cells, benches };
  }
  router.get('/bench-schedules/:id', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const bs = loadBench(getDb(), req.params.id);
    if (!bs) return res.status(404).json({ error: 'Schedule not found' });
    res.json(bs);
  });
  router.put('/bench-schedules/:id', benchWrite('edit', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    const db = getDb();
    const ex = db.prepare('SELECT * FROM bench_schedules WHERE id = ?').get(req.params.id) as any;
    if (!ex) return res.status(404).json({ error: 'Schedule not found' });
    const b = req.body;
    db.prepare('UPDATE bench_schedules SET title = ?, month = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(b.title ?? ex.title, b.month && /^\d{4}-\d{2}$/.test(b.month) ? b.month : ex.month, b.notes ?? ex.notes, req.params.id);
    res.json({ ok: true });
  });
  router.delete('/bench-schedules/:id', benchWrite('void_archive', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM bench_schedule_cells WHERE schedule_id = ?').run(req.params.id);
    db.prepare('DELETE FROM bench_schedule_rows WHERE schedule_id = ?').run(req.params.id);
    db.prepare('DELETE FROM bench_schedules WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });
  router.post('/bench-schedules/:id/rows', benchWrite('edit', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM bench_schedules WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Schedule not found' });
    const order = parseIntNullable(req.body.displayOrder) ?? (db.prepare('SELECT COALESCE(MAX(display_order),0)+1 n FROM bench_schedule_rows WHERE schedule_id = ?').get(req.params.id) as { n: number }).n;
    const r = db.prepare('INSERT INTO bench_schedule_rows (schedule_id, staff_id, label, display_order) VALUES (?, ?, ?, ?)')
      .run(req.params.id, parseIntNullable(req.body.staffId), req.body.label || null, order);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });
  router.delete('/bench-schedule-rows/:rowId', benchWrite('edit', (req, db) => {
    const row = db.prepare('SELECT schedule_id FROM bench_schedule_rows WHERE id = ?').get(req.params.rowId) as
      { schedule_id: number } | undefined;
    return row ? scheduleUnitId(db, row.schedule_id) : null;
  }), (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM bench_schedule_cells WHERE row_id = ?').run(req.params.rowId);
    db.prepare('DELETE FROM bench_schedule_rows WHERE id = ?').run(req.params.rowId);
    res.json({ ok: true });
  });
  router.post('/bench-schedules/:id/cells', benchWrite('edit', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    const db = getDb();
    if (!db.prepare('SELECT id FROM bench_schedules WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Schedule not found' });
    const cells: Array<{ rowId: number; day: number; value?: string | null; note?: string | null }> = Array.isArray(req.body.cells) ? req.body.cells : [];
    const up = db.prepare(`INSERT INTO bench_schedule_cells (schedule_id, row_id, day, value, note) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(row_id, day) DO UPDATE SET value = excluded.value, note = excluded.note`);
    const del = db.prepare('DELETE FROM bench_schedule_cells WHERE row_id = ? AND day = ?');
    const tx = db.transaction(() => {
      for (const c of cells) {
        const v = (c.value ?? '').toString().trim();
        if (!v && !c.note) del.run(c.rowId, c.day);
        else up.run(req.params.id, c.rowId, c.day, v || null, c.note ?? null);
      }
    });
    tx();
    res.json({ ok: true });
  });
  router.post('/bench-schedules/:id/approve', benchWrite('approve', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    getDb().prepare("UPDATE bench_schedules SET status = 'approved', approved_by_staff_id = ?, approved_at = CURRENT_TIMESTAMP WHERE id = ?").run(getStaffIdOrCurrent(req, req.body.approvedByStaffId), req.params.id);
    res.json({ ok: true });
  });
  router.post('/bench-schedules/:id/publish', benchWrite('edit', (req, db) => scheduleUnitId(db, req.params.id)), (req, res) => {
    getDb().prepare("UPDATE bench_schedules SET status = 'published', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    res.json({ ok: true });
  });

  router.get('/bench-schedules/:id/print', requirePermission('personnel.rosters', 'print'), (req, res) => {
    const db = getDb();
    const bs = loadBench(db, req.params.id) as any;
    if (!bs) return res.status(404).send('Schedule not found');
    const mm = monthMeta(bs.month);
    const h = labHeader(db);
    const cellMap = new Map<string, any>();
    for (const c of bs.cells) cellMap.set(`${c.row_id}:${c.day}`, c);
    const dayNums = Array.from({ length: mm.days }, (_, i) => i + 1);
    let head1 = `<td class="monthcell">${escHtml(mm.label)}</td>`;
    for (const d of dayNums) head1 += `<td class="${mm.isWeekend(d) ? 'hdr-wknd' : 'hdr'}">${mm.weekdayOf(d)}</td>`;
    let head2 = `<th class="name">STAFF</th>`;
    for (const d of dayNums) head2 += `<td class="${mm.isWeekend(d) ? 'hdr-wknd' : 'hdr'}">${d}</td>`;
    let bodyRows = '';
    for (const row of bs.rows) {
      const name = row.staff_id ? row.staff_name : (row.label || '');
      let tds = '';
      for (const d of dayNums) {
        const v = cellMap.get(`${row.id}:${d}`)?.value || '';
        tds += `<td class="${mm.isWeekend(d) ? 'wknd' : ''}" style="font-weight:bold">${escHtml(v)}</td>`;
      }
      bodyRows += `<tr><td class="name">${escHtml(name)}</td>${tds}</tr>`;
    }
    const nameW = nameColumnWidth(bs.rows.map((r: any) => r.label || (r.staff_id ? r.staff_name : '')));
    const colW = `<colgroup><col style="width:${nameW}px"/>${dayNums.map(() => '<col/>').join('')}</colgroup>`;
    const table = `<table class="grid">${colW}<thead><tr>${head1}</tr><tr>${head2}</tr></thead><tbody>${bodyRows}</tbody></table>`;
    const legend = bs.benches.length ? `<div class="legend">${bs.benches.map((b: any) => `<span><b>${escHtml(b.code || b.name)}</b>: ${escHtml(b.name)}</span>`).join('')}</div>` : '';
    const orgLines = escHtml(h.org) + (h.facility ? `<br/>${escHtml(h.facility)}` : '');
    const headHtml = mastheadHtml(h, orgLines, `${(bs.section_name || '').toUpperCase()} — BENCH SCHEDULE — ${mm.label}`);
    audit(req, { action: 'print', entity: 'bench_schedules', entityId: req.params.id });
    res.send(printShell(`${bs.schedule_number} — Bench Schedule`, headHtml, table + legend, req.query.autoprint !== '0'));
  });

  // ==================== Acting unit heads & effective supervisors ====================
  // A unit's substantive head sits on the section record. When they are away
  // for a short spell, another member of staff acts up for a fixed period; the
  // appointment reverts on its own once the end date passes, because the
  // in-force test is nothing more than today falling inside the period.

  const isoDate = (v: unknown): string | null => { const s = String(v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
  const trimOrNull = (v: unknown): string | null => (String(v ?? '').trim() || null);
  const todayIso = () => new Date().toISOString().slice(0, 10);

  // Past appointments are flipped to 'ended' so the register reads true, but the
  // effective-head test never relies on this having run.
  function sweepActingHeads(db: any) {
    db.prepare("UPDATE acting_unit_heads SET status = 'ended', updated_at = CURRENT_TIMESTAMP WHERE status = 'active' AND end_date < date('now')").run();
  }

  function effectiveHead(db: any, section: any, onDate: string) {
    const substName = section.head_staff_id
      ? (db.prepare('SELECT full_name FROM staff WHERE id = ?').get(section.head_staff_id) as any)?.full_name ?? null : null;
    const acting = db.prepare(`SELECT a.*, s.full_name AS acting_name FROM acting_unit_heads a
      JOIN staff s ON s.id = a.acting_staff_id
      WHERE a.section_id = ? AND a.status = 'active' AND a.start_date <= ? AND a.end_date >= ?
      ORDER BY a.start_date DESC, a.id DESC LIMIT 1`).get(section.id, onDate, onDate) as any;
    return {
      section_id: section.id, section_name: section.name, department_name: section.department_name ?? null,
      substantive_head_staff_id: section.head_staff_id ?? null, substantive_head_name: substName,
      acting: !!acting,
      acting_id: acting?.id ?? null,
      effective_staff_id: acting ? acting.acting_staff_id : (section.head_staff_id ?? null),
      effective_name: acting ? acting.acting_name : substName,
      acting_from: acting?.start_date ?? null, acting_until: acting?.end_date ?? null, reason: acting?.reason ?? null,
    };
  }

  router.get('/unit-supervisors', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    sweepActingHeads(db);
    const onDate = isoDate(req.query.onDate) ?? todayIso();
    const sections = db.prepare(`SELECT s.id, s.name, s.head_staff_id, d.name AS department_name
      FROM sections s LEFT JOIN departments d ON d.id = s.department_id WHERE s.is_active = 1 ORDER BY d.name, s.name`).all() as any[];
    res.json({ onDate, units: sections.map(sec => effectiveHead(db, sec, onDate)) });
  });

  router.get('/acting-unit-heads', requirePermission('personnel.rosters', 'view'), (req, res) => {
    const db = getDb();
    sweepActingHeads(db);
    const cond: string[] = []; const params: unknown[] = [];
    if (req.query.sectionId) { cond.push('a.section_id = ?'); params.push(Number(req.query.sectionId)); }
    if (req.query.status) { cond.push('a.status = ?'); params.push(String(req.query.status)); }
    const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
    const today = todayIso();
    const rows = db.prepare(`SELECT a.*, sec.name AS section_name, s.full_name AS acting_name, h.full_name AS substantive_head_name
      FROM acting_unit_heads a
      JOIN sections sec ON sec.id = a.section_id
      JOIN staff s ON s.id = a.acting_staff_id
      LEFT JOIN staff h ON h.id = a.substantive_head_staff_id
      ${where} ORDER BY (a.status = 'active') DESC, a.start_date DESC, a.id DESC`).all(...params) as any[];
    res.json(rows.map(r => ({ ...r, in_force: r.status === 'active' && r.start_date <= today && r.end_date >= today })));
  });

  router.post('/acting-unit-heads', requirePermission('personnel.rosters', 'create'), (req, res) => {
    const db = getDb();
    const sectionId = parseIntNullable(req.body.sectionId);
    const actingStaffId = parseIntNullable(req.body.actingStaffId);
    const startDate = isoDate(req.body.startDate);
    const endDate = isoDate(req.body.endDate);
    if (!sectionId) return res.status(400).json({ error: 'Choose the unit.' });
    if (!actingStaffId) return res.status(400).json({ error: 'Choose the member of staff who will act as unit supervisor.' });
    if (!startDate || !endDate) return res.status(400).json({ error: 'Give the start and end dates of the acting period.' });
    if (endDate < startDate) return res.status(400).json({ error: 'The end date cannot be before the start date.' });
    const section = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId) as any;
    if (!section) return res.status(404).json({ error: 'Unit not found' });
    if (section.head_staff_id && section.head_staff_id === actingStaffId) {
      return res.status(400).json({ error: 'That member of staff is already the substantive unit supervisor.' });
    }
    const clash = db.prepare(`SELECT 1 FROM acting_unit_heads WHERE section_id = ? AND status = 'active' AND NOT (end_date < ? OR start_date > ?)`).get(sectionId, startDate, endDate);
    if (clash) return res.status(400).json({ error: 'Another acting appointment already covers part of that period for this unit.' });
    const result = db.prepare(`INSERT INTO acting_unit_heads (section_id, acting_staff_id, substantive_head_staff_id, start_date, end_date, reason, status, created_by)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`)
      .run(sectionId, actingStaffId, section.head_staff_id ?? null, startDate, endDate, trimOrNull(req.body.reason), req.user!.id);
    const id = Number(result.lastInsertRowid);
    audit(req, { action: 'create', entity: 'acting_unit_heads', entityId: id, newValue: { sectionId, actingStaffId, startDate, endDate } });
    res.status(201).json({ id });
  });

  router.put('/acting-unit-heads/:id', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const old = db.prepare('SELECT * FROM acting_unit_heads WHERE id = ?').get(req.params.id) as any;
    if (!old) return res.status(404).json({ error: 'Acting appointment not found' });
    const startDate = isoDate(req.body.startDate) ?? old.start_date;
    const endDate = isoDate(req.body.endDate) ?? old.end_date;
    if (endDate < startDate) return res.status(400).json({ error: 'The end date cannot be before the start date.' });
    const actingStaffId = parseIntNullable(req.body.actingStaffId) ?? old.acting_staff_id;
    const clash = db.prepare(`SELECT 1 FROM acting_unit_heads WHERE section_id = ? AND id <> ? AND status = 'active' AND NOT (end_date < ? OR start_date > ?)`).get(old.section_id, old.id, startDate, endDate);
    if (clash) return res.status(400).json({ error: 'Another acting appointment already covers part of that period for this unit.' });
    db.prepare("UPDATE acting_unit_heads SET acting_staff_id = ?, start_date = ?, end_date = ?, reason = ?, status = CASE WHEN end_date < date('now') THEN status ELSE 'active' END, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(actingStaffId, startDate, endDate, trimOrNull(req.body.reason) ?? old.reason, req.params.id);
    audit(req, { action: 'edit', entity: 'acting_unit_heads', entityId: req.params.id, oldValue: old, newValue: req.body });
    res.json({ ok: true });
  });

  // End an acting period now — the substantive head resumes from today.
  router.post('/acting-unit-heads/:id/end', requirePermission('personnel.rosters', 'edit'), (req, res) => {
    const db = getDb();
    const old = db.prepare('SELECT * FROM acting_unit_heads WHERE id = ?').get(req.params.id) as any;
    if (!old) return res.status(404).json({ error: 'Acting appointment not found' });
    db.prepare("UPDATE acting_unit_heads SET status = 'ended', end_date = date('now'), updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    audit(req, { action: 'edit', entity: 'acting_unit_heads', entityId: req.params.id, oldValue: { status: old.status }, newValue: { status: 'ended', reason: 'ended early' } });
    res.json({ ok: true });
  });

  router.delete('/acting-unit-heads/:id', requirePermission('personnel.rosters', 'void_archive'), (req, res) => {
    const db = getDb();
    const old = db.prepare('SELECT * FROM acting_unit_heads WHERE id = ?').get(req.params.id) as any;
    if (!old) return res.status(404).json({ error: 'Acting appointment not found' });
    db.prepare('DELETE FROM acting_unit_heads WHERE id = ?').run(req.params.id);
    audit(req, { action: 'delete', entity: 'acting_unit_heads', entityId: req.params.id, oldValue: old });
    res.json({ ok: true });
  });

  router.get('/unit-supervisors/print', requirePermission('personnel.rosters', 'print'), (req, res) => {
    const db = getDb();
    sweepActingHeads(db);
    const onDate = isoDate(req.query.onDate) ?? todayIso();
    const h = labHeader(db);
    const sections = db.prepare(`SELECT s.id, s.name, s.head_staff_id, d.name AS department_name
      FROM sections s LEFT JOIN departments d ON d.id = s.department_id WHERE s.is_active = 1 ORDER BY d.name, s.name`).all() as any[];
    const rows = sections.map(sec => {
      const e = effectiveHead(db, sec, onDate);
      const acting = e.acting
        ? `${escHtml(e.effective_name || '—')}<br/><small>Acting until ${escHtml(e.acting_until)}${e.reason ? ` · ${escHtml(e.reason)}` : ''}</small>`
        : '<span style="color:#94a3b8">—</span>';
      return `<tr><td><b>${escHtml(sec.name)}</b>${sec.department_name ? `<br/><small>${escHtml(sec.department_name)}</small>` : ''}</td>
        <td>${escHtml(e.substantive_head_name || '—')}</td>
        <td>${acting}</td>
        <td><b>${escHtml(e.effective_name || '—')}</b></td></tr>`;
    }).join('');
    const orgLines = escHtml(h.org) + (h.facility ? `<br/>${escHtml(h.facility)}` : '');
    const headHtml = mastheadHtml(h, orgLines, `UNIT SUPERVISORS — AS AT ${onDate}`);
    const body = `<table><thead><tr><th>Unit</th><th>Substantive head</th><th>Acting supervisor</th><th>Effective supervisor today</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No units.</td></tr>'}</tbody></table>`;
    audit(req, { action: 'print', entity: 'acting_unit_heads', newValue: { report: 'unit_supervisors', onDate } });
    res.send(printShell(`Unit supervisors — ${onDate}`, '', body, req.query.autoprint !== '0'));
  });

  return router;
}
