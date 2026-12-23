/**
 * Who released a report, and what was written on it.
 *
 * A report is authorised by printing it from the print window. A person
 * allowed to authorise reports who prints one there signs it at that moment,
 * with the signature they hold on file, and every later print of the same
 * report carries that signature. A report printed before anybody has
 * authorised it says that it is not authorised. If what was signed changes
 * afterwards (the patient's details, or a comment), the authorisation is
 * withdrawn and the report has to be authorised again.
 *
 * A comment is written on one examination of one report, by the person who
 * authorises it, and prints beneath that examination's results.
 */
import type { Request } from 'express';
import { recordSignature, signatureImageDataUri, SignatureRequiredError } from './signatureService.js';
import { resolvePermission } from './permissionResolver.js';
import { serverProductName } from './productName.js';
import { DEFAULT_PRODUCT } from '../../shared/constants/product.js';
import type { DemographicInput, SpecimenDetails } from '../../shared/constants/patientContext.js';

type DB = any;

const FEATURE = 'analyser_middleware.reports';

/**
 * Authorising a report is the approve right on transmitted result reports.
 * In SECHLIMS it comes with Full access to them; in TransLis it is switched on
 * for an account under Settings, Accounts.
 */
export const AUTHORISE_ACTION = 'approve';

export interface ReportRelease {
  id: number;
  userId: number | null;
  signerName: string;
  designation: string | null;
  signedAt: string;
  /** The signature as it was applied, as a data URI. */
  signature: string | null;
}

/**
 * What the result page said when a report was signed. A report printed from
 * the Result Filler takes the patient's name, age and the collection details
 * from the LHIMS page, which is not stored; kept with the authorisation, they
 * are printed on every later copy, so a reprint says what was signed.
 */
export interface SignedPage {
  lis: DemographicInput | null;
  specimen: Partial<SpecimenDetails> | null;
  requestedBy: string | null;
  confirmedExtremes: string[];
  /**
   * The examinations as they were signed: every value, unit, reference range,
   * flag and message. A range or an examination changed afterwards changes the
   * reports that follow and never this one. Absent on an authorisation made
   * before it was kept.
   */
  sections?: unknown[] | null;
}

export interface ReportComment {
  testCode: string;
  text: string;
  writtenBy: string | null;
  writtenAt: string | null;
}

/** The authorisation this report currently carries, if it carries one. */
export function currentRelease(db: DB, messageId: number): ReportRelease | null {
  try {
    const row = db.prepare(`SELECT r.id, r.user_id, r.staff_id, r.signer_name, r.designation, r.signed_at,
          s.signature_image_file_id, s.staff_id AS signing_staff_id
        FROM rf_report_releases r
        LEFT JOIN e_signatures s ON s.id = r.signature_id
        WHERE r.instrument_message_id = ? AND r.withdrawn_at IS NULL
        ORDER BY r.id DESC LIMIT 1`).get(messageId) as any;
    if (!row) return null;
    let signature: string | null = null;
    try {
      signature = signatureImageDataUri({
        signature_image_file_id: row.signature_image_file_id ?? null,
        staff_id: row.signing_staff_id ?? row.staff_id ?? null,
      });
    } catch { signature = null; }
    return {
      id: Number(row.id),
      userId: row.user_id == null ? null : Number(row.user_id),
      signerName: String(row.signer_name ?? '').trim(),
      designation: String(row.designation ?? '').trim() || null,
      signedAt: String(row.signed_at ?? ''),
      signature,
    };
  } catch { return null; }
}

/** The comments written on this report, by examination. */
export function reportComments(db: DB, messageId: number): Record<string, ReportComment> {
  const out: Record<string, ReportComment> = {};
  try {
    const rows = db.prepare(`SELECT c.test_code, c.comment, c.written_at,
          COALESCE(NULLIF(u.full_name, ''), u.username) AS written_by
        FROM rf_report_comments c
        LEFT JOIN users u ON u.id = c.written_by
        WHERE c.instrument_message_id = ?`).all(messageId) as any[];
    for (const row of rows) {
      const text = String(row.comment ?? '').trim();
      if (!text) continue;
      out[String(row.test_code)] = {
        testCode: String(row.test_code),
        text,
        writtenBy: row.written_by ?? null,
        writtenAt: row.written_at ?? null,
      };
    }
  } catch { /* a report without comments still prints */ }
  return out;
}

/* ============================================================================
   Authorising
   ========================================================================= */

/** Whether this account may authorise reports. */
export function mayAuthorise(userId: number): boolean {
  try { return resolvePermission(userId, FEATURE, AUTHORISE_ACTION).allowed; } catch { return false; }
}

/**
 * The person an authorisation would name, as their account holds them now.
 *
 * A SECHLIMS account's designation and signature are on its staff record. A
 * TransLis account has no staff record, and holds both in rf_report_signers.
 */
export interface Signer {
  name: string;
  designation: string | null;
  staffId: number | null;
  /** The signature on file, for an account with no staff record. */
  accountSignatureFileId: number | null;
  hasSignature: boolean;
}

export function signerFor(db: DB, userId: number): Signer {
  const row = db.prepare(`SELECT u.full_name, u.username, u.staff_id, s.full_name AS staff_name,
        COALESCE(NULLIF(TRIM(s.designation), ''), NULLIF(TRIM(s.job_title), ''), NULLIF(TRIM(a.designation), '')) AS designation,
        s.signature_file_id AS staff_signature, a.signature_file_id AS account_signature
      FROM users u
      LEFT JOIN staff s ON s.id = u.staff_id
      LEFT JOIN rf_report_signers a ON a.user_id = u.id
      WHERE u.id = ?`).get(userId) as any;
  const staffId = row?.staff_id == null ? null : Number(row.staff_id);
  const accountSignature = staffId == null && row?.account_signature != null ? Number(row.account_signature) : null;
  return {
    name: String(row?.full_name ?? '').trim() || String(row?.staff_name ?? '').trim() || String(row?.username ?? ''),
    designation: row?.designation ?? null,
    staffId,
    accountSignatureFileId: accountSignature,
    hasSignature: staffId != null ? Boolean(row?.staff_signature) : accountSignature != null,
  };
}

/** What to tell an authoriser who has no signature on file, in this product's terms. */
export function noSignatureMessage(): string {
  return serverProductName() === DEFAULT_PRODUCT
    ? 'You have no signature on file, so you cannot authorise this report. Add one under My Portal \u2192 My Record '
      + '\u2192 Replace signature (or ask Personnel Management to upload it for you), then authorise it again.'
    : 'You have no signature on file, so you cannot authorise this report. Add one with My signature at the top of '
      + 'the window (or ask an administrator to add it under Settings \u2192 Accounts), then authorise it again.';
}

/**
 * Authorise a report: sign it with the signature on file and keep who signed,
 * as what, and when. Refused with SignatureRequiredError when the signer has
 * no signature on file, and with an Error when the report already stands
 * authorised.
 */
export function authoriseReport(req: Request, db: DB, messageId: number, page: SignedPage | null = null): ReportRelease {
  const signer = signerFor(db, req.user!.id);
  if (!signer.hasSignature) throw new SignatureRequiredError(noSignatureMessage());
  const sign = db.transaction(() => {
    if (currentRelease(db, messageId)) throw new Error('This report is already authorised.');
    const signature = recordSignature(req, {
      moduleKey: FEATURE,
      recordType: 'transmission_report',
      recordId: messageId,
      purpose: 'report_authorisation',
      meaning: 'I have reviewed these results and authorise the report for release.',
      staffId: signer.staffId,
      signatureImageFileId: signer.accountSignatureFileId,
    });
    db.prepare(`INSERT INTO rf_report_releases
        (instrument_message_id, signature_id, user_id, staff_id, signer_name, designation, page_details)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(messageId, signature.id, req.user!.id, signer.staffId, signer.name, signer.designation,
        page ? JSON.stringify(page) : null);
  });
  sign();
  return currentRelease(db, messageId)!;
}

/** What the result page said when the report's standing authorisation was signed. */
export function signedPage(db: DB, messageId: number): SignedPage | null {
  try {
    const row = db.prepare(`SELECT page_details FROM rf_report_releases
        WHERE instrument_message_id = ? AND withdrawn_at IS NULL
        ORDER BY id DESC LIMIT 1`).get(messageId) as { page_details?: string | null } | undefined;
    if (!row) return null;
    const held = row.page_details ? JSON.parse(row.page_details) : null;
    return {
      lis: held?.lis && typeof held.lis === 'object' ? held.lis : null,
      specimen: held?.specimen && typeof held.specimen === 'object' ? held.specimen : null,
      requestedBy: typeof held?.requestedBy === 'string' ? held.requestedBy : null,
      confirmedExtremes: Array.isArray(held?.confirmedExtremes) ? held.confirmedExtremes.map(String) : [],
      sections: Array.isArray(held?.sections) && held.sections.length ? held.sections : null,
    };
  } catch { return null; }
}

/**
 * Withdraw the authorisation a report carries, because what was signed has
 * changed. The withdrawn row is kept, with why. Returns what was withdrawn.
 */
export function withdrawRelease(db: DB, messageId: number, userId: number, reason: string): ReportRelease | null {
  const current = currentRelease(db, messageId);
  if (!current) return null;
  db.prepare(`UPDATE rf_report_releases
      SET withdrawn_at = CURRENT_TIMESTAMP, withdrawn_by = ?, withdrawn_reason = ?
      WHERE instrument_message_id = ? AND withdrawn_at IS NULL`).run(userId, reason, messageId);
  return current;
}

/** The latest authorisation withdrawn from a report, where none has replaced it. */
export interface ReleaseWithdrawal {
  signerName: string;
  signedAt: string;
  withdrawnAt: string;
  withdrawnBy: string | null;
  reason: string | null;
}

export function lastWithdrawal(db: DB, messageId: number): ReleaseWithdrawal | null {
  if (currentRelease(db, messageId)) return null;
  try {
    const row = db.prepare(`SELECT r.signer_name, r.signed_at, r.withdrawn_at, r.withdrawn_reason,
          COALESCE(NULLIF(u.full_name, ''), u.username) AS withdrawn_by
        FROM rf_report_releases r LEFT JOIN users u ON u.id = r.withdrawn_by
        WHERE r.instrument_message_id = ? AND r.withdrawn_at IS NOT NULL
        ORDER BY r.id DESC LIMIT 1`).get(messageId) as any;
    if (!row) return null;
    return {
      signerName: String(row.signer_name ?? ''),
      signedAt: String(row.signed_at ?? ''),
      withdrawnAt: String(row.withdrawn_at ?? ''),
      withdrawnBy: row.withdrawn_by ?? null,
      reason: row.withdrawn_reason ?? null,
    };
  } catch { return null; }
}

/**
 * Keep, change or remove the comment on one examination of a report. An empty
 * comment removes it. Returns the text before and after.
 */
export function saveComment(
  db: DB, messageId: number, testCode: string, text: string, userId: number,
): { before: string | null; after: string | null } {
  const held = db.prepare('SELECT comment FROM rf_report_comments WHERE instrument_message_id = ? AND test_code = ?')
    .get(messageId, testCode) as { comment?: string } | undefined;
  const before = held?.comment ?? null;
  const after = text.trim() || null;
  if (!after) {
    db.prepare('DELETE FROM rf_report_comments WHERE instrument_message_id = ? AND test_code = ?').run(messageId, testCode);
  } else if (held) {
    db.prepare(`UPDATE rf_report_comments SET comment = ?, written_by = ?, written_at = CURRENT_TIMESTAMP
        WHERE instrument_message_id = ? AND test_code = ?`).run(after, userId, messageId, testCode);
  } else {
    db.prepare('INSERT INTO rf_report_comments (instrument_message_id, test_code, comment, written_by) VALUES (?, ?, ?, ?)')
      .run(messageId, testCode, after, userId);
  }
  return { before, after };
}
