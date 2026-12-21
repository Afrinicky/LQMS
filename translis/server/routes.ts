/**
 * The routes TransLis adds on top of the ones it reuses.
 *
 * The analyser links, the middleware, the Result Filler and the transmitted
 * result reports are SECHLIMS's own routers, mounted unchanged. What is here
 * is only what this product has that SECHLIMS does not: a first-run setup, two
 * kinds of account rather than twenty profiles, the choice of where the
 * software is standing, and the retention policy. An account also holds the
 * designation and signature its reports are authorised with, which SECHLIMS
 * keeps on a staff record.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import type { RequestHandler } from 'express';
import { getDb, uploadRoot } from '../../server/db/database.js';
import { safeStoredFilename } from '../../server/utils/safeFilename.js';
import { resolvePermission } from '../../server/services/permissionResolver.js';
import { fileDataUri } from '../../server/services/signatureService.js';
import { AUTHORISE_ACTION } from '../../server/services/reportRelease.js';
import { getBridge } from '../../server/services/instrumentBridge/index.js';
import { requireAuth } from '../../server/middleware/auth.js';
import { requirePermission } from '../../server/middleware/permissions.js';
import { audit } from '../../server/services/auditService.js';
import { isAdministrator } from '../../server/middleware/administrator.js';
import { ADMIN_PROFILE, MODE_BLURB, MODE_LABEL, PRODUCT, PRODUCT_LONG, STAFF_PROFILE } from './brand.js';
import { createFirstAdministrator, seedTransLis, setupComplete } from './seed.js';
import { getSettings, purgeDue, purgeExpired, saveSettings } from './settings.js';
import { listenHost, listenPort, reachabilityNote, reachableAddresses } from './network.js';
import {
  cancelReading, clearLeftoverReadings, copyAccounts, localSechlims, readBackup, readLocal, receiveBackup, shownReading,
} from './sechlimsAccounts.js';
import { AccessRefusal, accessCatalogue, setPersonAccess, setProfileAccess } from './access.js';

/** Only an administrator configures this installation. */
const admin = requirePermission('settings', 'edit');

/** A password this product will accept. Stated rather than silently truncated. */
function checkPassword(password: unknown): string {
  const value = String(password ?? '');
  if (value.length < 8) throw new Error('A password must be at least 8 characters.');
  return value;
}

/** The feature whose approve right authorises a report. */
const REPORTS = 'analyser_middleware.reports';

/** A signature image, kept with the uploads as SECHLIMS keeps one. */
const signatureUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadRoot),
    filename: (_req, file, cb) => cb(null, safeStoredFilename(file.originalname)),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
});

/**
 * An account's designation and signature.
 *
 * SECHLIMS keeps both on a person's staff record. TransLis has no staff
 * register, so an account holds them itself, in rf_report_signers, and the
 * report signing that both products share reads them from there.
 */
function signerOf(userId: number): { designation: string | null; signatureFileId: number | null } {
  const row = getDb().prepare('SELECT designation, signature_file_id FROM rf_report_signers WHERE user_id = ?')
    .get(userId) as { designation?: string | null; signature_file_id?: number | null } | undefined;
  return { designation: row?.designation ?? null, signatureFileId: row?.signature_file_id ?? null };
}

function saveSigner(userId: number, change: { designation?: string | null; signatureFileId?: number }, by: number): void {
  const held = signerOf(userId);
  const designation = change.designation !== undefined ? change.designation : held.designation;
  const signatureFileId = change.signatureFileId ?? held.signatureFileId;
  getDb().prepare(`INSERT INTO rf_report_signers (user_id, designation, signature_file_id, updated_by, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET designation = excluded.designation,
        signature_file_id = excluded.signature_file_id, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(userId, designation, signatureFileId, by);
}

/** A designation as it will print: one line, of a sane length. */
function checkDesignation(value: unknown): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 80) : null;
}

/** Whether an account may authorise reports, decided for that account. */
function setMayAuthorise(userId: number, allowed: boolean): void {
  const db = getDb();
  const permission = db.prepare('SELECT id FROM permissions WHERE module_key = ? AND action = ?')
    .get(REPORTS, AUTHORISE_ACTION) as { id: number } | undefined;
  if (!permission) throw new Error('This installation has no right to authorise reports yet. Restart it, then try again.');
  db.prepare(`INSERT OR REPLACE INTO user_permission_overrides (user_id, permission_id, allowed, source, reason)
      VALUES (?, ?, ?, 'Manual override', ?)`)
    .run(userId, permission.id, allowed ? 1 : 0, allowed ? 'May authorise reports' : 'May not authorise reports');
}

/**
 * Keep the signature image a request carried, as a file of this installation.
 * Refused, and the upload removed, when it is not an image.
 */
function keepSignatureFile(req: any): number {
  const file = req.file as Express.Multer.File | undefined;
  if (!file) throw new Error('Choose an image of the signature.');
  if (!/^image\//.test(file.mimetype)) {
    try { fs.unlinkSync(file.path); } catch { /* already gone */ }
    throw new Error('The signature must be an image.');
  }
  const created = getDb().prepare(
    'INSERT INTO files (original_name, stored_name, mime_type, size_bytes, storage_area, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(file.originalname, path.basename(file.path), file.mimetype, file.size, 'uploads', req.user!.id);
  return Number(created.lastInsertRowid);
}

function checkUsername(username: unknown): string {
  const value = String(username ?? '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(value)) {
    throw new Error('A username is 3 to 40 characters: letters, digits, dot, dash or underscore.');
  }
  return value;
}

export function translisRoutes() {
  const router = Router();

  /* ----------------------------------------------------------------- setup */

  /**
   * Whether this installation has been set up, asked before anybody signs in.
   *
   * Unauthenticated on purpose: it is the question the login screen has to ask
   * to know whether to show itself or the setup wizard, and the answer is one
   * boolean about an empty database.
   */
  router.get('/setup/status', (_req, res) => {
    const db = getDb();
    res.json({
      product: PRODUCT,
      productLong: PRODUCT_LONG,
      setupComplete: setupComplete(db),
      modes: (['lan', 'direct'] as const).map(key => ({ key, label: MODE_LABEL[key], blurb: MODE_BLURB[key] })),
    });
  });

  router.post('/setup/initialize', (req, res) => {
    const db = getDb();
    if (setupComplete(db)) return res.status(409).json({ error: 'This installation already has an account.' });
    try {
      const username = checkUsername(req.body?.username);
      const password = checkPassword(req.body?.password);
      const fullName = String(req.body?.fullName ?? '').trim();
      if (!fullName) return res.status(400).json({ error: 'Give the administrator’s name.' });
      createFirstAdministrator(db, { username, password, fullName });
      saveSettings(db, {
        mode: req.body?.mode,
        lisName: req.body?.lisName,
        retentionDays: req.body?.retentionDays,
      });
      res.json({ ok: true, settings: getSettings(db) });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'Setup failed.' });
    }
  });

  /* -------------------------------------------------------------- settings */

  /**
   * What this installation is. Readable by anybody signed in, because the
   * workspace draws itself differently in each mode and a member of staff has
   * to be able to see which one they are working in.
   */
  /* ========================================================================
     The live transmissions, for the window the tray opens
     ------------------------------------------------------------------------
     Read-only, and answered only to this computer.

     The tray icon sits on the analyser's own PC and the person at that
     keyboard wants one thing from it: is the analyser transmitting. Making
     them sign in to see a log that is already scrolling past on the machine
     in front of them is a toll on the one question the tray exists to
     answer.

     So this pair needs no session — and in exchange it answers nothing that
     did not come from this machine. A request from anywhere else is refused
     whatever it carries, so the bargain cannot be taken off-site. Nothing
     here changes a link: no start, no stop, no fetch, no setting.
     ======================================================================= */

  /** Refuse anything that did not come from this computer. */
  const loopbackOnly: RequestHandler = (req, res, next) => {
    const from = String(req.socket.remoteAddress ?? '');
    // ::ffff:127.0.0.1 is how a dual-stack socket reports a v4 loopback.
    const local = from === '127.0.0.1' || from === '::1' || from === '::ffff:127.0.0.1';
    if (!local) {
      return res.status(403).json({
        error: 'The live transmissions are shown only on the computer this host runs on.',
      });
    }
    return next();
  };

  router.get('/live/links', loopbackOnly, (_req, res) => {
    const db = getDb();
    const rows = db.prepare(`SELECT id, name, state, state_detail, last_message_at, messages_received
        FROM instrument_links ORDER BY name`).all() as any[];
    res.json({
      product: PRODUCT,
      links: rows.map(row => ({
        id: Number(row.id),
        name: String(row.name ?? ''),
        state: String(row.state ?? ''),
        stateDetail: row.state_detail ?? null,
        lastMessageAt: row.last_message_at ?? null,
        messages: Number(row.messages_received ?? 0),
      })),
    });
  });

  router.get('/live/links/:id/events', loopbackOnly, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Which link?' });
    const after = Number(req.query.after ?? 0);
    const bridge = getBridge(getDb);
    const feed = bridge.events(id, Number.isFinite(after) ? after : 0);
    res.json({
      running: bridge.isRunning(id),
      cursor: feed?.cursor ?? 0,
      events: (feed?.events ?? []).map((event: any) => ({
        id: event.id, level: event.level, text: event.text, at: event.at ?? null,
      })),
    });
  });

  router.get('/settings', requireAuth, (_req, res) => {
    const db = getDb();
    const settings = getSettings(db);
    // What the host is bound to NOW, against what the stored mode asks for.
    // They differ between changing the mode and restarting, and a screen that
    // showed only the setting would be telling somebody the analysers can
    // reach this computer when they cannot yet.
    const boundTo = listenHost();
    res.json({
      ...settings,
      modes: (['lan', 'direct'] as const).map(key => ({ key, label: MODE_LABEL[key], blurb: MODE_BLURB[key] })),
      retention: purgeDue(db),
      network: {
        boundTo,
        port: listenPort(),
        reachableFromNetwork: boundTo !== '127.0.0.1',
        /*
         * Where a bench should actually point its browser. `boundTo` is
         * 0.0.0.0 in LAN mode, which is "every interface on this machine"
         * and is not an address anything can connect TO.
         */
        addresses: boundTo === '127.0.0.1' ? [] : reachableAddresses(),
        note: reachabilityNote(boundTo, listenPort()),
        /** True when the mode has been changed and the host has not restarted. */
        restartNeeded: (settings.mode === 'lan') !== (boundTo !== '127.0.0.1'),
      },
    });
  });

  router.put('/settings', admin, (req, res) => {
    const db = getDb();
    const before = getSettings(db);
    try {
      const after = saveSettings(db, req.body ?? {});
      audit(req, { action: 'edit', entity: 'translis_settings', oldValue: before, newValue: after });
      res.json(after);
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'Those settings were not accepted.' });
    }
  });

  /** Purge now, rather than waiting for tonight's pass. */
  router.post('/settings/purge', admin, (req, res) => {
    const db = getDb();
    const result = purgeExpired(db);
    audit(req, { action: 'delete', entity: 'translis_retention', newValue: result });
    res.json({ ...result, retention: purgeDue(db) });
  });

  /* -------------------------------------------------------------- accounts */

  /**
   * The people who use this installation.
   *
   * Two kinds and no more. A profile is not chosen from a list of twenty here:
   * an account either configures the interfaces or fills results with them,
   * and anything finer than that belongs in a quality management system rather
   * than in a middleware.
   */
  router.get('/accounts', admin, (_req, res) => {
    const rows = getDb().prepare(
      `SELECT u.id, u.username, u.full_name fullName, u.is_active isActive, u.created_at createdAt,
              r.name profile, r.is_administrator isAdministrator,
              a.designation, CASE WHEN a.signature_file_id IS NULL THEN 0 ELSE 1 END hasSignature
         FROM users u JOIN roles r ON r.id = u.role_id
         LEFT JOIN rf_report_signers a ON a.user_id = u.id
        ORDER BY r.is_administrator DESC, u.username`,
    ).all() as Array<{ id: number }>;
    res.json({
      accounts: rows.map(row => ({
        ...row,
        mayAuthorise: resolvePermission(row.id, REPORTS, AUTHORISE_ACTION).allowed,
      })),
      profiles: [ADMIN_PROFILE, STAFF_PROFILE],
    });
  });

  router.post('/accounts', admin, (req, res) => {
    const db = getDb();
    seedTransLis(db);
    try {
      const username = checkUsername(req.body?.username);
      const password = checkPassword(req.body?.password);
      const fullName = String(req.body?.fullName ?? '').trim();
      const profile = req.body?.profile === ADMIN_PROFILE ? ADMIN_PROFILE : STAFF_PROFILE;
      if (!fullName) return res.status(400).json({ error: 'Give the person’s name.' });
      if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
        return res.status(409).json({ error: 'That username is taken.' });
      }
      const role = db.prepare('SELECT id FROM roles WHERE name = ?').get(profile) as { id: number };
      const designation = checkDesignation(req.body?.designation);
      const mayAuthorise = typeof req.body?.mayAuthorise === 'boolean' ? req.body.mayAuthorise as boolean : null;
      const id = db.transaction(() => {
        const created = db.prepare(
          'INSERT INTO users (username, password_hash, full_name, role_id, is_active) VALUES (?, ?, ?, ?, 1)',
        ).run(username, bcrypt.hashSync(password, 10), fullName, role.id);
        const userId = Number(created.lastInsertRowid);
        if (designation) saveSigner(userId, { designation }, req.user!.id);
        if (mayAuthorise !== null) setMayAuthorise(userId, mayAuthorise);
        return userId;
      })();
      audit(req, {
        action: 'create', entity: 'translis_account', entityId: id,
        newValue: { username, fullName, profile, designation, mayAuthorise },
      });
      res.json({ id, username, fullName, profile });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'That account was not created.' });
    }
  });

  router.put('/accounts/:id', admin, (req, res) => {
    const db = getDb();
    const id = Number(req.params.id);
    const user = db.prepare('SELECT u.*, r.name profile FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?')
      .get(id) as { id: number; username: string; profile: string; is_active: number } | undefined;
    if (!user) return res.status(404).json({ error: 'No such account.' });

    try {
      if (req.body?.password !== undefined) {
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
          .run(bcrypt.hashSync(checkPassword(req.body.password), 10), id);
      }
      if (req.body?.fullName !== undefined) {
        db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(String(req.body.fullName).trim(), id);
      }
      if (req.body?.profile === ADMIN_PROFILE || req.body?.profile === STAFF_PROFILE) {
        // The last administrator cannot demote themselves into a product
        // nobody can configure. The refusal names the remedy.
        if (user.profile === ADMIN_PROFILE && req.body.profile === STAFF_PROFILE && lastAdministrator(id)) {
          return res.status(400).json({ error: 'This is the only administrator. Make somebody else an administrator first.' });
        }
        const role = db.prepare('SELECT id FROM roles WHERE name = ?').get(req.body.profile) as { id: number };
        db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(role.id, id);
      }
      if (req.body?.isActive !== undefined) {
        const active = req.body.isActive ? 1 : 0;
        if (!active && user.profile === ADMIN_PROFILE && lastAdministrator(id)) {
          return res.status(400).json({ error: 'This is the only administrator. Make somebody else an administrator first.' });
        }
        db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(active, id);
        if (!active) db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
      }
      const heldDesignation = signerOf(id).designation;
      const heldAuthorise = resolvePermission(id, REPORTS, AUTHORISE_ACTION).allowed;
      if (req.body?.designation !== undefined) saveSigner(id, { designation: checkDesignation(req.body.designation) }, req.user!.id);
      if (typeof req.body?.mayAuthorise === 'boolean') setMayAuthorise(id, req.body.mayAuthorise);
      audit(req, {
        action: 'edit', entity: 'translis_account', entityId: id,
        oldValue: {
          username: user.username, profile: user.profile, isActive: user.is_active,
          designation: heldDesignation, mayAuthorise: heldAuthorise,
        },
        newValue: {
          profile: req.body?.profile ?? user.profile, isActive: req.body?.isActive ?? user.is_active,
          designation: req.body?.designation !== undefined ? checkDesignation(req.body.designation) : heldDesignation,
          mayAuthorise: typeof req.body?.mayAuthorise === 'boolean' ? req.body.mayAuthorise : heldAuthorise,
        },
      });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'That change was not accepted.' });
    }
  });

  /** An account's signature, as an image an administrator can check. */
  router.get('/accounts/:id/signature', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!getDb().prepare('SELECT id FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: 'No such account.' });
    res.json({ image: fileDataUri(signerOf(id).signatureFileId) });
  });

  /** Keep a signature for an account, uploaded by an administrator for its holder. */
  router.post('/accounts/:id/signature', admin, signatureUpload.single('file'), (req, res) => {
    const id = Number(req.params.id);
    const account = getDb().prepare('SELECT id, full_name FROM users WHERE id = ?').get(id) as { id: number; full_name: string } | undefined;
    if (!account) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch { /* already gone */ } }
      return res.status(404).json({ error: 'No such account.' });
    }
    try {
      const fileId = keepSignatureFile(req);
      saveSigner(id, { signatureFileId: fileId }, req.user!.id);
      audit(req, { action: 'set_signature', entity: 'translis_account', entityId: id, newValue: { signatureFileId: fileId } });
      res.status(201).json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'That signature was not kept.' });
    }
  });

  /* ------------------------------------------------- accounts from SECHLIMS */

  /**
   * SECHLIMS's accounts, read and then copied. SECHLIMS is only ever read;
   * sechlimsAccounts.ts says how, and who is copied as what.
   */
  clearLeftoverReadings();

  router.get('/sechlims', admin, (_req, res) => {
    res.json({ local: localSechlims() });
  });

  /** Read SECHLIMS on this computer, or the SECHLIMS backup the request carries. */
  router.post('/sechlims/read', admin, receiveBackup, async (req, res) => {
    const upload = req.file;
    try {
      const reading = upload
        ? await readBackup(upload.path, upload.originalname, req.user!.id)
        : req.body?.source === 'local' ? await readLocal(req.user!.id) : null;
      if (!reading) return res.status(400).json({ error: 'Choose a SECHLIMS backup, or read SECHLIMS on this computer.' });
      res.json(shownReading(reading));
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'SECHLIMS could not be read.' });
    } finally {
      if (upload) fs.rmSync(upload.path, { force: true });
    }
  });

  router.post('/sechlims/copy', admin, (req, res) => {
    try {
      const result = copyAccounts(req, req.body?.reading);
      if (!result) return res.status(410).json({ error: 'That reading has expired. Read SECHLIMS again.' });
      res.json(result);
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'The accounts were not copied.' });
    }
  });

  router.delete('/sechlims/read/:token', admin, (req, res) => {
    cancelReading(req.params.token, req.user!.id);
    res.json({ ok: true });
  });

  /* ---------------------------------------------------------- access control */

  /** What each profile and each person may do; access.ts says how it is decided. */
  router.get('/access', admin, (_req, res) => {
    res.json(accessCatalogue());
  });

  router.put('/access/profiles/:name', admin, (req, res) => {
    try {
      setProfileAccess(req, String(req.params.name), req.body ?? {});
      res.json(accessCatalogue());
    } catch (e) {
      res.status(e instanceof AccessRefusal ? 400 : 500).json({ error: e instanceof Error ? e.message : 'That change was not made.' });
    }
  });

  router.put('/access/accounts/:id', admin, (req, res) => {
    try {
      setPersonAccess(req, Number(req.params.id), req.body ?? {});
      res.json(accessCatalogue());
    } catch (e) {
      res.status(e instanceof AccessRefusal ? 400 : 500).json({ error: e instanceof Error ? e.message : 'That change was not made.' });
    }
  });

  /* ------------------------------------------------------- my own signature */

  /**
   * The signature of the person signed in, which every report they authorise
   * carries. The shape matches SECHLIMS's own, so one dialog serves both.
   */
  router.get('/me/signature', requireAuth, (req, res) => {
    const held = signerOf(req.user!.id);
    res.json({ hasSignature: held.signatureFileId != null, fileId: held.signatureFileId, staffLinked: true });
  });

  router.get('/me/signature/image', requireAuth, (req, res) => {
    const image = fileDataUri(signerOf(req.user!.id).signatureFileId);
    const match = image?.match(/^data:([^;]+);base64,(.*)$/);
    if (!match) return res.status(404).json({ error: 'No signature on file' });
    res.setHeader('Content-Type', match[1]);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.end(Buffer.from(match[2], 'base64'));
  });

  router.post('/me/signature', requireAuth, signatureUpload.single('file'), (req, res) => {
    try {
      const fileId = keepSignatureFile(req);
      saveSigner(req.user!.id, { signatureFileId: fileId }, req.user!.id);
      audit(req, { action: 'set_signature', entity: 'translis_account', entityId: req.user!.id, newValue: { signatureFileId: fileId } });
      res.status(201).json({ ok: true, fileId });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'That signature was not kept.' });
    }
  });

  /** Is this the only account that can still configure the installation? */
  function lastAdministrator(excludingUserId: number): boolean {
    const others = getDb().prepare(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.is_active = 1 AND r.is_administrator = 1 AND u.id != ?`,
    ).all(excludingUserId) as Array<{ id: number }>;
    return others.every(row => !isAdministrator(row.id));
  }

  return router;
}
