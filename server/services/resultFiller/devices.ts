/**
 * Recognising a browser, and recording which one it was.
 *
 * ----------------------------------------------------------------------------
 * What changed, and why
 * ----------------------------------------------------------------------------
 * A browser used to be ENROLLED before it could do anything: an administrator
 * generated a pairing code in SECHLIMS, read it to whoever was at the bench,
 * and they typed it into the extension's options. Two people and a code, once
 * per computer, before a single result could be filled — and if the extension
 * was reinstalled, again.
 *
 * It bought less than it cost. The browser proved only that somebody had once
 * been given a code; WHO is filling a form was always the session token's
 * question, and the account's permissions were always what actually decided
 * what could be done. The pairing step guarded a door beside an open one.
 *
 * So the account is the control. Install the extension, sign in, fill. The
 * browser is still recorded — silently, the first time it is seen — so every
 * fill in the register still names the machine as well as the person, and a
 * browser can still be revoked.
 *
 * The token is stored as a hash: the register can prove which browser asked
 * without holding anything that would let somebody impersonate it.
 */
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../../db/database.js';
import { DEVICE_HEADER, PAIRING_CODE_LENGTH, PAIRING_CODE_TTL_MINUTES } from '../../../shared/constants/resultFiller.js';

export interface EnrolledDevice {
  id: number;
  device_code: string;
  label: string;
  state: string;
  section_id: number | null;
}

declare global {
  namespace Express {
    interface Request { fillerDevice?: EnrolledDevice }
  }
}

/** Unambiguous on paper: no O/0, no I/1/L, so a code read aloud is typed right. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newPairingCode(): string {
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function newDeviceToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(String(token ?? '')).digest('hex');
}

export function pairingExpiry(): string {
  return new Date(Date.now() + PAIRING_CODE_TTL_MINUTES * 60_000).toISOString().replace('T', ' ').slice(0, 19);
}

export function nextDeviceCode(db: any): string {
  const row = db.prepare('SELECT device_code AS code FROM rf_devices ORDER BY id DESC LIMIT 1').get() as any;
  const last = Number(String(row?.code ?? '').replace(/\D+/g, '')) || 0;
  return `RFD-${String(last + 1).padStart(4, '0')}`;
}

/** What a user agent string is worth saying in a register: the browser, no more. */
export function browserOf(userAgent: string | null | undefined): string {
  const ua = String(userAgent ?? '');
  if (/Edg\//.test(ua)) return 'Microsoft Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

/**
 * Exchange a pairing code for a device token.
 *
 * The code is consumed whether or not it is used again: a pairing code that
 * survives its use is a credential sitting in somebody's notes.
 */
export function enrol(db: any, pairingCode: string, userAgent: string | null): { token: string; device: EnrolledDevice } | { error: string } {
  const code = String(pairingCode ?? '').trim().toUpperCase();
  if (!code) return { error: 'Enter the pairing code from SECHLIMS.' };
  const row = db.prepare(`SELECT * FROM rf_devices WHERE UPPER(pairing_code) = ? AND state != 'revoked'`).get(code) as any;
  if (!row) return { error: 'That pairing code is not recognised. Ask an administrator for a new one.' };
  if (row.pairing_expires_at && String(row.pairing_expires_at) < new Date().toISOString().replace('T', ' ').slice(0, 19)) {
    return { error: 'That pairing code has expired. Ask an administrator for a new one.' };
  }

  const token = newDeviceToken();
  db.prepare(`UPDATE rf_devices
      SET token_hash = ?, state = 'enrolled', pairing_code = NULL, pairing_expires_at = NULL,
          user_agent = ?, browser = ?, enrolled_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?`)
    .run(hashToken(token), String(userAgent ?? '').slice(0, 400), browserOf(userAgent), row.id);

  return {
    token,
    device: { id: Number(row.id), device_code: row.device_code, label: row.label, state: 'enrolled', section_id: row.section_id ?? null },
  };
}

/**
 * The browser asking must be one that was enrolled.
 *
 * Refusals say which credential is missing rather than returning a bare 403,
 * because "the extension stopped working" is otherwise indistinguishable from
 * "this device was revoked this morning".
 */
/** The response header a newly recorded browser's token comes back on. */
export const DEVICE_ISSUED_HEADER = 'x-sechlims-device-issued';

/**
 * Which browser this is, recording it the first time it is seen.
 *
 * Runs AFTER the permission check, so there is always a signed-in person
 * behind a registration and an unauthenticated request can never create a
 * row. A browser that has been revoked stays revoked: it is told so rather
 * than quietly registered again under a new name, which would make revoking
 * one pointless.
 */
export function requireDevice(req: Request, res: Response, next: NextFunction) {
  const db = getDb();
  const token = String(req.headers[DEVICE_HEADER] ?? '').trim();

  if (token) {
    const row = db.prepare('SELECT id, device_code, label, state, section_id FROM rf_devices WHERE token_hash = ?')
      .get(hashToken(token)) as any;
    if (row && row.state !== 'enrolled') {
      return res.status(403).json({
        error: `This browser was ${row.state} by an administrator. Ask for it to be allowed again.`,
        code: 'device_revoked',
      });
    }
    if (row) {
      req.fillerDevice = row as EnrolledDevice;
      try {
        db.prepare('UPDATE rf_devices SET last_seen_at = CURRENT_TIMESTAMP, last_seen_ip = ? WHERE id = ?')
          .run(String(req.ip ?? '').slice(0, 60), row.id);
      } catch { /* the register's convenience, not the request's business */ }
      return next();
    }
    // A token nothing recognises: the browser was reinstalled, or the record
    // was cleared. Treated as a browser nobody has seen, and recorded below.
  }

  try {
    const issued = newDeviceToken();
    const label = browserOf(String(req.headers['user-agent'] ?? '')) || 'Browser';
    const inserted = db.prepare(`INSERT INTO rf_devices
        (device_code, label, state, token_hash, enrolled_at, last_seen_at, last_seen_ip)
        VALUES (?, ?, 'enrolled', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`)
      .run(nextDeviceCode(db), label, hashToken(issued), String(req.ip ?? '').slice(0, 60));
    const row = db.prepare('SELECT id, device_code, label, state, section_id FROM rf_devices WHERE id = ?')
      .get(Number(inserted.lastInsertRowid)) as any;
    req.fillerDevice = row as EnrolledDevice;
    // Handed back once. The extension keeps it so the register can recognise
    // this browser again rather than recording a new one on every request.
    res.setHeader(DEVICE_ISSUED_HEADER, issued);
    return next();
  } catch (error) {
    return res.status(500).json({ error: `This browser could not be recorded: ${(error as Error).message}` });
  }
}
