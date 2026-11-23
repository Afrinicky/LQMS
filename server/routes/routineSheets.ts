/**
 * The monthly log sheet, over HTTP.
 *
 *   GET    /routine-sheets                       the unit's sheets for a month
 *   GET    /routine-sheets/:id                   one sheet with its grid
 *   POST   /routine-sheets/open                  open (or fetch) a subject's month
 *   POST   /routine-sheets/:id/cells             record one or many cells
 *   POST   /routine-sheets/:id/submit            close the month for verification
 *   POST   /routine-sheets/:id/reopen            put it back into use
 *   POST   /routine-sheets/:id/verify            supervisor signs it
 *   POST   /routine-sheets/:id/archive           file the signed month
 *   POST   /routine-sheets/:id/nc                raise an NC against the month
 *   GET    /routine-sheets/:id/export.xlsx       the grid and the entry listing
 *   GET    /routine-sheets/:id/template.xlsx     a blank month to fill offline
 *   POST   /routine-sheets/:id/import            load a filled template back
 *   GET    /routine-sheets/:id/print             the sheet as the laboratory knows it
 *   POST   /routine-sheets/:id/attachment        attach the month's paper chart
 *   POST   /routine-sheets/:id/extract           read the attached chart into cells
 *   GET    /routine-sheets/units                 the units this reader may work in
 *   DELETE /routine-sheets/:id                   remove one month's chart
 *   DELETE /routine-sheets/subjects/:kind/:id    remove the schedule itself
 *
 * Two different rights are at work and they are deliberately not the same one.
 * Filling a cell is routine work: anyone on duty in the unit does it, gated on
 * the routine_work tier the activity carries. Verifying the month is a
 * supervisor's act and gated on the owning module's approve right — because a
 * signature that anyone can apply is not a signature.
 */
import { Router } from 'express';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { getDb, uploadRoot } from '../db/database.js';
import { requireAuth } from '../middleware/auth.js';
import { requireResolvedPermission } from '../middleware/permissions.js';
import { audit } from '../services/auditService.js';
import { safeStoredFilename } from '../utils/safeFilename.js';
import { parseIntNullable, getCurrentStaffId } from './routeHelpers.js';
import { resolvePermission } from '../services/permissionResolver.js';
import { recordSignature } from '../services/signatureService.js';
import {
  openSheet, refreshSheetRows, sheetPayload, saveCells, submitSheet, reopenSheet,
  verifySheet, archiveSheet, raiseSheetNc, sheetsForSection, subjectsForSection,
  deleteSheet, deleteRoutineSchedule, monthHasEnded, signedEarly,
} from '../services/routineSheets.js';
import { unitScopePayload, resolveUnitScope, isCrossUnitRole } from '../services/unitScope.js';
import { mayActOnUnit } from '../services/unitLeadership.js';
import { sheetToHtml, sheetToWorkbook, sheetTemplateWorkbook, parseSheetWorkbook } from '../services/routineSheetRender.js';
import { extractSheetFromFile } from '../services/routineSheetExtraction.js';
import {
  SHEET_KINDS, SHEET_KIND_MODULE, MAX_ATTACHMENT_MB, DEFAULT_ATTACHMENT_MB,
  monthOf, type SheetKind,
} from '../../shared/constants/routineWork.js';
import { tierFeatureKey, TIER_ACTION } from '../../shared/constants/activities.js';

const numericOnly = (req: any, _res: any, next: any) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

function isMonth(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function isKind(value: unknown): value is SheetKind {
  return typeof value === 'string' && (SHEET_KINDS as readonly string[]).includes(value);
}

/**
 * Which module a sheet answers to, resolved from the sheet itself.
 *
 * A log sheet has no fixed module: a temperature chart belongs to environmental
 * monitoring, a decontamination log to the decontamination programme, a
 * maintenance chart to Equipment. So taking a month out to Excel, loading one
 * back in or printing one is guarded on the right in THAT module — which means
 * the module key has to be looked up per request rather than named in the
 * route. `requireResolvedPermission` is exactly that shape.
 */
function moduleOfSheet(req: any): string | null {
  const sheet = getDb().prepare('SELECT sheet_kind FROM routine_log_sheets WHERE id = ?').get(req.params.id) as any;
  if (!sheet) return null;
  return SHEET_KIND_MODULE[sheet.sheet_kind as SheetKind] ?? 'facilities_safety';
}

export function routineSheetRoutes() {
  const router = Router();
  router.use(requireAuth);

  const attachmentUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, uploadRoot),
      filename: (_req, file, cb) => cb(null, safeStoredFilename(file.originalname)),
    }),
    limits: { fileSize: MAX_ATTACHMENT_MB * 1024 * 1024 },
  });
  const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

  /* ======================================================================
     Who may do what to a sheet
     ==================================================================== */

  /**
   * Filling in a cell is performing routine work. The tier comes from the
   * activity that schedules this sheet's subject where there is one, and
   * otherwise from the kind: charting and decontamination are general work,
   * equipment maintenance is technical unless the laboratory has said otherwise.
   */
  function mayRecord(req: any, sheet: any): boolean {
    const tier = tierForSheet(getDb(), sheet);
    return resolvePermission(req.user!.id, tierFeatureKey(tier), TIER_ACTION).allowed;
  }

  function tierForSheet(db: any, sheet: any): string {
    if (sheet.sheet_kind === 'decontamination') {
      const definition = db.prepare('SELECT performer_tier FROM decontamination_definitions WHERE id = ?').get(sheet.subject_id) as any;
      return definition?.performer_tier || 'general';
    }
    if (sheet.sheet_kind === 'equipment_maintenance') {
      // The chart carries several tasks; the least demanding tier that appears
      // on it decides, because a technician who may do the daily clean should
      // be able to record the daily clean even though the monthly service on
      // the same chart is a scientist's.
      const tiers = (db.prepare('SELECT DISTINCT performer_tier FROM equipment_maintenance_tasks WHERE equipment_id = ? AND is_active = 1').all(sheet.subject_id) as any[])
        .map(t => String(t.performer_tier || 'general'));
      if (tiers.includes('general')) return 'general';
      if (tiers.includes('technical')) return 'technical';
      return tiers[0] || 'general';
    }
    return 'general';
  }

  /** Verifying is the supervisor's, and it is the owning module's approve right. */
  function mayVerify(req: any, sheet: any): boolean {
    const moduleKey = SHEET_KIND_MODULE[sheet.sheet_kind as SheetKind] ?? 'facilities_safety';
    if (resolvePermission(req.user!.id, moduleKey, 'approve').allowed) return true;
    // A unit supervisor holding the supervisory routine-work tier verifies their
    // own unit's sheets without needing rights over the whole module.
    return resolvePermission(req.user!.id, tierFeatureKey('supervisory'), TIER_ACTION).allowed;
  }

  /**
   * Loading a filled blank month back in.
   *
   * Rewriting a month wholesale is a stronger right than filling in a cell,
   * and it stays that way: this asks for `import`, never for the everyday
   * right to record. What was wrong is that the right was only ever asked
   * laboratory-wide, as `facilities_safety.environment` (or `equipment`) at
   * Full — which no bench or unit profile carries. So the people who actually
   * run the chart were handed a blank month to fill offline and then had no
   * way on any screen to put it back, and nothing an administrator could set
   * on Routine Work made the slightest difference, because Routine Work is
   * not the register this answers to. A unit supervisor could sign the month
   * off and amend its settled entries — strictly the larger act — and still
   * could not load it.
   *
   * Three routes answer, each asking about THIS sheet:
   *
   *   · the granted `import` right over the owning register, as before, which
   *     speaks for the whole laboratory;
   *   · running the unit the sheet belongs to, or holding a unit grant that
   *     carries `import` there — the same leadership fallback the IQC sheet,
   *     the bench rosters and the unit programme already use. It is bounded
   *     to that unit, needs the right to view the register at all, and can
   *     never outrank a right withdrawn in Access Control;
   *   · whoever may already verify this sheet, which is how the supervisory
   *     routine-work tier reaches it — the same fallback `mayVerify` itself
   *     carries, because signing a month off and putting its settled entries
   *     right is more than writing them.
   *
   * The load itself is untouched: it still goes through `saveCells`, and
   * amending a closed day still needs `mayVerify`.
   */
  function mayReachImport(req: any, sheet: any): boolean {
    const moduleKey = SHEET_KIND_MODULE[sheet.sheet_kind as SheetKind] ?? 'facilities_safety';
    if (mayActOnUnit(req, moduleKey, 'import', sheet.section_id ?? null)) return true;
    return mayVerify(req, sheet);
  }

  function mayView(req: any, sheet: any): boolean {
    const moduleKey = SHEET_KIND_MODULE[sheet.sheet_kind as SheetKind] ?? 'facilities_safety';
    if (resolvePermission(req.user!.id, moduleKey, 'view').allowed) return true;
    // Everybody reads their own unit's programme; that is the whole point of
    // the portal, and a record nobody may look at does not get kept.
    return resolvePermission(req.user!.id, tierFeatureKey('general'), 'view').allowed
      || resolvePermission(req.user!.id, 'notifications.inbox', 'view').allowed;
  }

  function loadSheet(req: any, res: any): any | null {
    const sheet = getDb().prepare('SELECT * FROM routine_log_sheets WHERE id = ?').get(req.params.id) as any;
    if (!sheet) { res.status(404).json({ error: 'Log sheet not found' }); return null; }
    return sheet;
  }

  /* ======================================================================
     Listing and opening
     ==================================================================== */

  /**
   * Every subject of a kind that a unit charts, with its sheet for the month.
   *
   * The sheets are created on demand: a unit that has never opened a chart
   * still sees its whole programme with empty months, rather than an empty
   * screen that suggests there is nothing to do.
   */
  router.get('/', (req, res) => {
    const db = getDb();
    const kind = isKind(req.query.kind) ? req.query.kind : null;
    if (!kind) return res.status(400).json({ error: `kind must be one of: ${SHEET_KINDS.join(', ')}` });
    const month = isMonth(req.query.month) ? String(req.query.month) : monthOf(new Date().toISOString().slice(0, 10));
    // The unit is the reader's own, unless they hold one of the posts that
    // answers for the whole laboratory and has asked for another.
    const scope = unitScopePayload(req, req.query.sectionId);

    const moduleKey = SHEET_KIND_MODULE[kind];
    if (!resolvePermission(req.user!.id, moduleKey, 'view').allowed
      && !resolvePermission(req.user!.id, tierFeatureKey('general'), 'view').allowed) {
      return res.status(403).json({ error: 'You do not have access to this register.' });
    }

    const rows = sheetsForSection(db, kind, scope.sectionId, month, { userId: req.user!.id });
    res.json({
      kind, month, sectionId: scope.sectionId,
      units: scope.units, canChooseUnit: scope.canChooseUnit,
      sheets: rows,
      canVerify: mayVerify(req, { sheet_kind: kind }),
      canRecord: resolvePermission(req.user!.id, tierFeatureKey('general'), TIER_ACTION).allowed,
      canDelete: isCrossUnitRole(req.user!.id),
    });
  });

  /**
   * The units this reader may work in, for the picker the registers draw.
   *
   * One entry — their own — for everybody but the senior posts, so the picker
   * does not appear at all rather than appearing with nothing to choose.
   */
  router.get('/units', (req, res) => {
    const scope = unitScopePayload(req);
    res.json({
      sectionId: scope.sectionId, homeSectionId: scope.homeSectionId,
      canChooseUnit: scope.canChooseUnit, canDelete: isCrossUnitRole(req.user!.id),
      units: scope.units,
    });
  });

  /** What a unit could be charting, whether or not a sheet exists yet. */
  router.get('/subjects', (req, res) => {
    const kind = isKind(req.query.kind) ? req.query.kind : null;
    if (!kind) return res.status(400).json({ error: 'kind is required' });
    res.json(subjectsForSection(getDb(), kind, resolveUnitScope(req, req.query.sectionId).sectionId));
  });

  /* ======================================================================
     Removing a schedule, and the months charted against it
     ----------------------------------------------------------------------
     Deliberately not on the bench's screen. A chart is removed when it should
     never have existed — a duplicate fridge, a chart opened against the wrong
     instrument — and that judgement belongs to the people accountable for the
     whole laboratory, not to whoever is standing at the bench today. So the
     right is the same cross-unit seniority used above, a written reason is
     required, and both go into the audit trail.
     ==================================================================== */

  /** Remove one month's chart, whether or not it has been charted or signed. */
  router.delete('/:id', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!isCrossUnitRole(req.user!.id)) {
      return res.status(403).json({ error: 'Deleting a chart is reserved to the administrator, the Quality Manager and the Laboratory Manager.' });
    }
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 10) return res.status(400).json({ error: 'Say why this chart is being deleted — it goes into the audit trail.' });

    const payload = sheetPayload(db, sheet.id);
    deleteSheet(db, sheet.id);
    audit(req, {
      action: 'delete', entity: 'routine_log_sheets', entityId: sheet.id,
      oldValue: { title: sheet.title, month: sheet.month, status: sheet.status, recorded: payload.completeness?.recorded ?? 0 },
      newValue: { reason },
    });
    res.json({ ok: true, deleted: sheet.id });
  });

  /** Remove the schedule itself, with every month it ever charted. */
  router.delete('/subjects/:kind/:subjectId', (req, res) => {
    const db = getDb();
    const kind = isKind(req.params.kind) ? req.params.kind : null;
    const subjectId = parseIntNullable(req.params.subjectId);
    if (!kind || !subjectId) return res.status(400).json({ error: 'kind and subjectId are required' });
    if (!isCrossUnitRole(req.user!.id)) {
      return res.status(403).json({ error: 'Deleting a routine schedule is reserved to the administrator, the Quality Manager and the Laboratory Manager.' });
    }
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 10) return res.status(400).json({ error: 'Say why this schedule is being removed — it goes into the audit trail.' });

    const scope = resolveUnitScope(req, req.body?.sectionId);
    const result = deleteRoutineSchedule(db, {
      kind, subjectId, sectionId: scope.sectionId, reason,
    });
    if (!result) return res.status(404).json({ error: 'That schedule no longer exists.' });

    audit(req, {
      action: 'delete', entity: 'routine_log_sheets', entityId: subjectId,
      oldValue: { kind, subjectId, sectionId: scope.sectionId, subjectName: result.subjectName },
      newValue: { reason, sheetsDeleted: result.sheetsDeleted, outcome: result.outcome },
    });
    res.json({ ok: true, ...result });
  });

  router.post('/open', (req, res) => {
    const db = getDb();
    const kind = isKind(req.body?.kind) ? req.body.kind : null;
    const subjectId = parseIntNullable(req.body?.subjectId);
    const month = isMonth(req.body?.month) ? String(req.body.month) : monthOf(new Date().toISOString().slice(0, 10));
    if (!kind || !subjectId) return res.status(400).json({ error: 'kind and subjectId are required' });

    const sheet = openSheet(db, { kind, subjectId, month, sectionId: parseIntNullable(req.body?.sectionId), userId: req.user!.id });
    if (!sheet) return res.status(404).json({ error: 'That subject does not exist, or has nothing to record on it yet.' });
    refreshSheetRows(db, sheet);
    audit(req, { action: 'create', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { kind, subjectId, month } });
    res.json(sheetPayload(db, sheet.id));
  });

  router.get('/:id', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayView(req, sheet)) return res.status(403).json({ error: 'You do not have access to this register.' });
    refreshSheetRows(db, sheet);
    const payload = sheetPayload(db, sheet.id);
    res.json({
      ...payload,
      permissions: {
        canRecord: mayRecord(req, sheet) && !payload.sheet.locked,
        // Signing closes the month, so it is only offered once the month is
        // over. Offering it sooner is what froze charts: the sheet locked and
        // the days still to come could never be recorded.
        canVerify: mayVerify(req, sheet) && monthHasEnded(sheet.month),
        // Putting a settled entry right is a separate right from signing the
        // month off, and is not held back until the month has ended.
        canAmend: mayVerify(req, sheet),
        // A month signed before it ended can be put back into use by the same
        // person who could sign it, which is how a frozen chart is recovered.
        canReopen: mayVerify(req, sheet) && (sheet.status === 'submitted' || signedEarly(sheet)),
        canRaiseNc: resolvePermission(req.user!.id, 'nc_capa', 'create').allowed,
        // Whether "Load a month" is offered at all. It is answered here, not
        // worked out again on the screen from the permission map: the map
        // carries granted rights only and knows nothing of who runs this unit,
        // which is why the button stayed hidden from the very people entitled
        // to it even once the server would have allowed the upload.
        canImport: mayReachImport(req, sheet) && !payload.sheet.locked,
        tier: tierForSheet(db, sheet),
      },
    });
  });

  /* ======================================================================
     Recording
     ==================================================================== */

  /**
   * One cell or a hundred, through the same call.
   *
   * A bench recording this morning's fridge temperature sends one; a unit
   * pasting a month off a spreadsheet sends the lot. Both are the same act —
   * asserting what happened — so both go through the same validation, the same
   * excursion handling and the same audit entry.
   */
  router.post('/:id/cells', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) {
      return res.status(403).json({
        error: `Recording on this sheet needs the "${tierForSheet(db, sheet)}" routine-work tier. Ask your unit supervisor, or an administrator, to grant it to your profile.`,
      });
    }
    const cells = Array.isArray(req.body?.cells) ? req.body.cells
      : req.body?.cell ? [req.body.cell] : null;
    if (!cells || !cells.length) return res.status(400).json({ error: 'Nothing to record.' });

    const staffId = getCurrentStaffId(req);
    const initials = typeof req.body?.initials === 'string' ? req.body.initials.trim().slice(0, 8) : defaultInitials(db, staffId);

    try {
      // Changing an entry that has stood for more than a day is a
      // supervisor's act. The same right that signs the month off is the one
      // that authorises a correction to it, which keeps a single idea of who is
      // senior to the bench.
      const result = saveCells(db, sheet.id, cells, {
        staffId, userId: req.user!.id, initials,
        mayAmendClosedDays: mayVerify(req, sheet),
      });
      audit(req, {
        action: 'edit', entity: 'routine_log_sheets', entityId: sheet.id,
        newValue: {
          recorded: result.saved, cleared: result.cleared, amended: result.amended,
          breaches: result.breaches.length, refused: result.refused.length,
        },
      });
      // A cell the calendar would not accept is reported, never dropped
      // quietly: somebody who believes they charted a reading they did not is
      // worse off than somebody told they cannot yet.
      res.json({ ...result, ...sheetPayload(db, sheet.id) });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  /**
   * What was changed on this sheet after the day it belonged to, and why.
   *
   * The amendment trail is part of the month's record, not a debugging aid: a
   * supervisor signing off is signing for the corrections as well as the
   * readings, and an assessor asking "was anything altered?" gets the answer
   * with names and reasons on it.
   */
  router.get('/:id/amendments', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayView(req, sheet)) return res.status(403).json({ error: 'You do not have access to this register.' });
    res.json(db.prepare(`SELECT a.*, r.label AS row_label, r.unit,
          s.full_name AS amended_by_name, o.full_name AS originally_by_name
        FROM routine_log_cell_amendments a
        LEFT JOIN routine_log_rows r ON r.id = a.row_id
        LEFT JOIN staff s ON s.id = a.amended_by_staff_id
        LEFT JOIN staff o ON o.id = a.old_recorded_by_staff_id
        WHERE a.sheet_id = ? ORDER BY a.amended_at DESC, a.id DESC`).all(sheet.id));
  });

  /** A person's initials, from their name, so the bench does not retype them. */
  function defaultInitials(db: any, staffId: number | null): string | null {
    if (staffId === null) return null;
    const staff = db.prepare('SELECT full_name FROM staff WHERE id = ?').get(staffId) as any;
    if (!staff?.full_name) return null;
    return String(staff.full_name).split(/\s+/).filter(Boolean).map((p: string) => p[0]).join('').toUpperCase().slice(0, 4);
  }

  /* ======================================================================
     Closing the month
     ==================================================================== */

  router.post('/:id/submit', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) return res.status(403).json({ error: 'Only staff who record on this sheet can submit it.' });
    try {
      submitSheet(db, sheet.id, getCurrentStaffId(req));
      audit(req, { action: 'edit', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { status: 'submitted' } });
      res.json(sheetPayload(db, sheet.id));
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.post('/:id/reopen', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayVerify(req, sheet)) return res.status(403).json({ error: 'Only a supervisor can put a sheet back into use.' });
    try {
      reopenSheet(db, sheet.id);
      audit(req, { action: 'edit', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { status: 'open' } });
      res.json(sheetPayload(db, sheet.id));
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  /**
   * The supervisor's verification.
   *
   * This is the act the paper form ends with, and it is the one that has to be
   * real: a named person, a time, a device, a statement of what they are
   * attesting to, and a signature record in the audit trail. Signing a month
   * with gaps is allowed — a laboratory sometimes must — but the gaps are
   * counted back to the signer first, and the count goes into the signature's
   * meaning so nobody can later claim the sheet looked complete.
   */
  router.post('/:id/verify', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayVerify(req, sheet)) {
      return res.status(403).json({ error: 'Verifying a monthly log sheet is the unit supervisor\'s. Your profile does not hold that right.' });
    }
    const payload = sheetPayload(db, sheet.id);
    if (payload.sheet.locked) return res.status(400).json({ error: 'This sheet has already been verified.' });
    // Asked before the gaps are counted, because the answer is not "there are
    // gaps" — it is that the month is still running and the days left in it
    // would be shut out of their own chart.
    if (!monthHasEnded(sheet.month)) {
      return res.status(400).json({
        error: `${payload.sheet.monthLabel} has not ended yet. Signing it now would close the chart for the days still to be recorded.`,
      });
    }

    const stats = payload.completeness;
    if (stats.missingCount > 0 && req.body?.acknowledgeGaps !== true) {
      return res.status(409).json({
        error: 'gaps',
        message: `${stats.missingCount} of ${stats.expected} entries were never recorded. You can still verify the month, but the gaps will be written into your signature and normally warrant a nonconformity.`,
        completeness: stats,
      });
    }

    const comments = typeof req.body?.comments === 'string' ? req.body.comments.trim() : '';
    const meaning = `Verified ${payload.sheet.title} for ${payload.sheet.monthLabel}: `
      + `${stats.recorded} of ${stats.expected} entries recorded (${stats.percent}%), `
      + `${stats.missingCount} not recorded, ${stats.breaches} out of range or not done.`;

    try {
      const signature = recordSignature(req, {
        moduleKey: SHEET_KIND_MODULE[sheet.sheet_kind as SheetKind] ?? 'facilities_safety',
        recordType: 'routine_log_sheets', recordId: sheet.id,
        purpose: 'monthly_log_verification', meaning,
        signatureImageFileId: parseIntNullable(req.body?.signatureImageFileId),
      });
      verifySheet(db, sheet.id, { staffId: getCurrentStaffId(req), signatureId: signature.id, comments: comments || null });

      let ncId: number | null = null;
      if (req.body?.raiseNc === true) {
        ncId = raiseSheetNc(db, sheet.id, {
          title: req.body?.ncTitle, description: req.body?.ncDescription,
          severity: req.body?.ncSeverity, staffId: getCurrentStaffId(req), userId: req.user!.id,
        });
      }
      audit(req, { action: 'approve', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { signatureId: signature.id, ncId, comments } });
      res.json({ ...sheetPayload(db, sheet.id), signature, ncId });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.post('/:id/nc', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!resolvePermission(req.user!.id, 'nc_capa', 'create').allowed) {
      return res.status(403).json({ error: 'Raising a nonconformity needs the NC & CAPA create right.' });
    }
    try {
      const ncId = raiseSheetNc(db, sheet.id, {
        title: req.body?.title, description: req.body?.description, severity: req.body?.severity,
        staffId: getCurrentStaffId(req), userId: req.user!.id,
      });
      audit(req, { action: 'create', entity: 'nonconforming_events', entityId: ncId, newValue: { fromSheet: sheet.id } });
      res.status(201).json({ ncId, ...sheetPayload(db, sheet.id) });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.post('/:id/archive', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayVerify(req, sheet)) return res.status(403).json({ error: 'Archiving a verified sheet is the supervisor\'s.' });
    try {
      const archiveId = archiveSheet(db, sheet.id, {
        staffId: getCurrentStaffId(req), userId: req.user!.id,
        retentionMonths: parseIntNullable(req.body?.retentionMonths), notes: req.body?.notes ?? null,
      });
      audit(req, { action: 'archive', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { archiveId } });
      res.json({ archiveId, ...sheetPayload(db, sheet.id) });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  /* ======================================================================
     Paper in, paper out
     ==================================================================== */

  router.get('/:id/print', numericOnly, requireResolvedPermission(moduleOfSheet, 'print'), (req, res) => {
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    const html = sheetToHtml(getDb(), Number(req.params.id), req.query.autoprint !== '0');
    if (!html) return res.status(404).json({ error: 'Log sheet not found' });
    audit(req, { action: 'print', entity: 'routine_log_sheets', entityId: sheet.id });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  /**
   * The Excel copy.
   *
   * Exporting and importing a whole month is deliberately a stronger right than
   * filling a cell: it is how a month gets rewritten wholesale, so it belongs
   * with the people who answer for the record rather than with everyone on the
   * bench. The laboratory asked for exactly that.
   */
  router.get('/:id/export.xlsx', numericOnly, requireResolvedPermission(moduleOfSheet, 'export'), (req, res) => {
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    const workbook = sheetToWorkbook(getDb(), Number(req.params.id));
    if (!workbook) return res.status(404).json({ error: 'Log sheet not found' });
    audit(req, { action: 'export', entity: 'routine_log_sheets', entityId: sheet.id });
    sendWorkbook(res, workbook, `${slug(sheet.title)}_${sheet.month}.xlsx`);
  });

  router.get('/:id/template.xlsx', numericOnly, (req, res) => {
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) return res.status(403).json({ error: 'You do not record on this sheet.' });
    const workbook = sheetTemplateWorkbook(getDb(), Number(req.params.id));
    if (!workbook) return res.status(404).json({ error: 'Log sheet not found' });
    sendWorkbook(res, workbook, `${slug(sheet.title)}_${sheet.month}_blank.xlsx`);
  });

  router.post('/:id/import', numericOnly, workbookUpload.single('file'), (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayReachImport(req, sheet)) {
      return res.status(403).json({ error: 'Loading a whole month back in belongs to the people who answer for this chart \u2014 the unit\u2019s supervisor, or someone granted this register in Access Control.' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file was uploaded.' });
    try {
      const parsed = parseSheetWorkbook(db, sheet.id, req.file.buffer);
      if (!parsed.cells.length) {
        return res.status(400).json({ error: 'Nothing in that file matched this sheet. Download the blank month and fill that, or check the entry names in the first column.', unmatched: parsed.unmatched });
      }
      // A filled template is asserting what the paper chart already said, so
      // the calendar rules that govern typing into a live cell do not apply —
      // it carries its own provenance as an imported file, and refusing its
      // past days would make the import useless.
      const result = saveCells(db, sheet.id, parsed.cells, {
        staffId: getCurrentStaffId(req), userId: req.user!.id, initials: null,
        backfill: true, mayAmendClosedDays: mayVerify(req, sheet),
      });
      audit(req, { action: 'import', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { recorded: result.saved } });
      res.json({ ...result, unmatched: parsed.unmatched, ...sheetPayload(db, sheet.id) });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  /**
   * Attach the month's paper chart.
   *
   * Capped, and told plainly why: a laboratory that attaches a 10 MB photograph
   * per fridge per month has a 4 GB database in three years, on hardware that
   * cannot carry it. The cap is a setting; the default is deliberately small.
   */
  router.post('/:id/attachment', numericOnly, attachmentUpload.single('file'), (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) return res.status(403).json({ error: 'You do not record on this sheet.' });
    if (!req.file) return res.status(400).json({ error: 'No file was uploaded.' });

    const settings = db.prepare('SELECT max_attachment_mb, chart_upload_enabled FROM environmental_settings WHERE id = 1').get() as any;
    const capMb = Number(settings?.max_attachment_mb ?? DEFAULT_ATTACHMENT_MB);
    if (req.file.size > capMb * 1024 * 1024) {
      return res.status(413).json({ error: `That file is ${(req.file.size / 1048576).toFixed(1)} MB. The laboratory's cap for an attached chart is ${capMb} MB — photograph the chart in black and white, or scan it at a lower resolution.` });
    }

    const file = db.prepare('INSERT INTO files (original_name, stored_name, mime_type, size_bytes, storage_area, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.file.originalname, req.file.filename, req.file.mimetype, req.file.size, 'uploads', req.user!.id);
    db.prepare(`UPDATE routine_log_sheets SET attachment_file_id = ?, attachment_kind = ?,
        extraction_status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(Number(file.lastInsertRowid), req.body?.kind || 'chart', sheet.id);
    audit(req, { action: 'create', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { attachment: req.file.originalname } });
    res.json(sheetPayload(db, sheet.id));
  });

  /**
   * Read the attached chart into the sheet's cells.
   *
   * A digital file — the analyser's CSV, an Excel chart, a Word table — is read
   * exactly. A photograph of a handwritten chart is read as far as the
   * configured reader can, every cell it produces is marked for review, and
   * anything it could not read stays empty for the person to fill. It never
   * silently accepts a number it is not sure of: a confidently wrong
   * temperature is worse than a blank one, because a blank one gets noticed.
   */
  router.post('/:id/extract', numericOnly, async (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) return res.status(403).json({ error: 'You do not record on this sheet.' });
    if (!sheet.attachment_file_id) return res.status(400).json({ error: 'Nothing is attached to this sheet yet.' });

    try {
      const outcome = await extractSheetFromFile(db, sheet.id);
      if (outcome.cells.length) {
        // Read off the month's own paper chart: the same backfill case as an
        // import, and every cell it produces is already marked for review.
        saveCells(db, sheet.id, outcome.cells, {
          staffId: getCurrentStaffId(req), userId: req.user!.id, initials: null,
          skipIngest: true, backfill: true, mayAmendClosedDays: true,
        });
      }
      db.prepare('UPDATE routine_log_sheets SET extraction_status = ?, extraction_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(outcome.status, outcome.note, sheet.id);
      audit(req, { action: 'import', entity: 'routine_log_sheets', entityId: sheet.id, newValue: { extracted: outcome.cells.length, status: outcome.status } });
      res.json({ extraction: outcome, ...sheetPayload(db, sheet.id) });
    } catch (error) {
      db.prepare("UPDATE routine_log_sheets SET extraction_status = 'failed', extraction_note = ? WHERE id = ?")
        .run((error as Error).message, sheet.id);
      res.status(400).json({ error: (error as Error).message });
    }
  });

  /** Confirm the cells a reader was unsure of, one by one or in a batch. */
  router.post('/:id/confirm-review', numericOnly, (req, res) => {
    const db = getDb();
    const sheet = loadSheet(req, res);
    if (!sheet) return;
    if (!mayRecord(req, sheet)) return res.status(403).json({ error: 'You do not record on this sheet.' });
    const ids = Array.isArray(req.body?.cellIds) ? req.body.cellIds.map(Number).filter(Number.isFinite) : [];
    if (ids.length) {
      const q = ids.map(() => '?').join(',');
      db.prepare(`UPDATE routine_log_cells SET needs_review = 0, recorded_by_staff_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE sheet_id = ? AND id IN (${q})`).run(getCurrentStaffId(req), sheet.id, ...ids);
    } else if (req.body?.all === true) {
      db.prepare('UPDATE routine_log_cells SET needs_review = 0, recorded_by_staff_id = ?, updated_at = CURRENT_TIMESTAMP WHERE sheet_id = ?')
        .run(getCurrentStaffId(req), sheet.id);
    }
    const remaining = (db.prepare('SELECT COUNT(*) AS n FROM routine_log_cells WHERE sheet_id = ? AND needs_review = 1').get(sheet.id) as any).n;
    db.prepare('UPDATE routine_log_sheets SET extraction_status = ? WHERE id = ?').run(remaining ? 'partial' : 'complete', sheet.id);
    res.json(sheetPayload(db, sheet.id));
  });

  return router;
}

function slug(value: string): string {
  return String(value).replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'log_sheet';
}

function sendWorkbook(res: any, workbook: XLSX.WorkBook, filename: string) {
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
}
