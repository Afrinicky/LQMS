/**
 * Transmitted results, as laboratory reports.
 *
 *   GET  /transmission-reports            the register, filtered
 *   GET  /transmission-reports/:id        one report, as data for the viewer
 *   GET  /transmission-reports/:id/print  the same report, as a page to print
 *   POST /transmission-reports/:id/print  the same, with what the result page says (the filler)
 *   GET  /transmission-reports/print      several reports in one document
 *   GET  /transmission-reports/export.docx   Word
 *   GET  /transmission-reports/export.xlsx   Excel
 *   GET/PUT/POST /transmission-reports/templates   how the report looks
 *   POST /transmission-reports/templates/preview   a design not yet saved, drawn on one result
 *   GET/POST/PUT/DELETE /transmission-reports/tests   the examinations a report is laid out by
 *   GET/PUT /transmission-reports/:id/patient   patient details entered by hand
 *   GET  /transmission-reports/qr/:token   the report a printed QR code names
 *   GET  /transmission-reports/authoriser   whether the person signed in may authorise, and as whom
 *   GET/POST /transmission-reports/:id/release   a report's authorisation, and authorising it
 *   PUT  /transmission-reports/:id/comments   the authoriser's comment on one examination
 *   POST /transmission-reports/:id/prepare   everything the print window shows about one report
 *
 * PDF is the browser's own print-to-PDF, as everywhere else in SECHLIMS. Word
 * is built from the same HTML by the same builder the document library uses,
 * and Excel is one row per parameter so a batch can be worked on as data.
 *
 * Read-only towards the transmission path. Producing a report changes nothing
 * about the message it describes. Patient details entered by hand are kept in
 * a table of their own, beside the transmission, never in it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { getDb } from '../db/database.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import { audit } from '../services/auditService.js';
import { buildWorkbook, sendWorkbook } from '../utils/xlsxRegister.js';
import { buildDocxFromHtml } from '../utils/documentBuild.js';
import {
  REPORT_HEADERS, collectReport, signedSections, loadTemplate, registeredFacility, renderReportDocument, reportFilename, reportRows,
  templateFromRow,
} from '../services/labReport.js';
import {
  AGE_UNITS, DEFAULT_MARGIN_MM, DEFAULT_TEMPLATE, DENSITIES, MARGIN_LIMITS, FONT_CHOICES, HEADER_STYLES, HEADER_STYLE_LABELS,
  PAPER_SIZES, RANGE_SEXES, RANGE_SEX_LABELS, REPORT_COLUMNS, REPORT_COLUMN_LABELS,
  REQUIRED_COLUMNS, DENSITY_LABELS, describeAgeBand, normaliseLayout, normaliseTextStyles,
  type ReportColumn,
} from '../../shared/constants/labReport.js';
import { FORM_RANGE_SOURCE, LABORATORY_MARK, SHIPPED_MARK, rangeKey, seedFormRanges } from '../services/resultFiller/referenceRanges.js';
import {
  calculatedChoices, createTest, loadTests, parameterChoices, removeTest, testById, testPayload, updateTest,
} from '../services/reportTests.js';
import { allModels } from '../services/instrumentModels.js';
import { describeMissing, detailsPayload, saveKeptDetails } from '../services/reportPatients.js';
import { graphsByAnalyser, graphsForReport, graphsStanding } from '../services/instrumentBridge/graphics.js';
import { ensureQrForEntity } from '../services/qrService.js';
import {
  AUTHORISE_ACTION, authoriseReport, lastWithdrawal, mayAuthorise, noSignatureMessage, reportComments,
  saveComment, signerFor, withdrawRelease,
} from '../services/reportRelease.js';
import { SignatureRequiredError } from '../services/signatureService.js';
import type { DemographicInput, SpecimenDetails } from '../../shared/constants/patientContext.js';

const F = 'analyser_middleware.reports';

/** Express 5 takes no inline pattern on a parameter, so a numeric id is guarded. */
const numericOnly = (req: any, _res: any, next: any) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

/** At most this many reports in one document, so a stray filter cannot print a year. */
const MAX_BATCH = 60;

function ids(value: unknown): number[] {
  return String(value ?? '')
    .split(',')
    .map(part => Number(String(part).trim()))
    .filter(n => Number.isInteger(n) && n > 0)
    .slice(0, MAX_BATCH);
}

function text(value: unknown, limit = 400): string | null {
  const raw = String(value ?? '').trim();
  return raw ? raw.slice(0, limit) : null;
}

function oneOf<T extends readonly string[]>(value: unknown, allowed: T, fallback: T[number]): T[number] {
  const raw = String(value ?? '').trim();
  return (allowed as readonly string[]).includes(raw) ? raw as T[number] : fallback;
}

function day(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

/** Who is printing, as the report names them: their name where it is held. */
function printedBy(req: any): string | null {
  if (!req.user) return null;
  try {
    const row = getDb().prepare('SELECT full_name FROM users WHERE id = ?').get(req.user.id) as any;
    return String(row?.full_name ?? '').trim() || req.user.username || null;
  } catch { return req.user.username ?? null; }
}

/**
 * This host, as the device printing reached it.
 *
 * A browser on the host machine reaches it at 127.0.0.1, which no other
 * device can open. Where the host also answers the network, its network
 * address is used instead. A host that answers this machine only keeps the
 * loopback address, and its codes open on this machine only.
 */
function hostBase(req: any): string {
  const scheme = req.protocol === 'https' ? 'https' : 'http';
  const given = String(req.get?.('host') ?? '').trim();
  if (given && !/^(127\.|localhost(:|$)|\[::1\])/i.test(given)) return `${scheme}://${given}`;
  let bound: { address?: string; port?: number } | null = null;
  try {
    const address = req.socket?.server?.address?.();
    if (address && typeof address === 'object') bound = address;
  } catch { /* the listening address is not available on this connection */ }
  const port = bound?.port ?? (Number(given.split(':').pop()) || null);
  if (bound?.address === '0.0.0.0' || bound?.address === '::') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const entry of list ?? []) {
        if (String(entry.family) !== 'IPv4' && String(entry.family) !== '4') continue;
        if (entry.internal || /^169\.254\./.test(entry.address)) continue;
        return `${scheme}://${entry.address}${port ? `:${port}` : ''}`;
      }
    }
  }
  return `${scheme}://${given || `127.0.0.1${port ? `:${port}` : ''}`}`;
}

/**
 * The address a report's QR code opens. It carries a token and nothing else:
 * a device must be signed in to this host to see the report it names.
 */
function reportLink(req: any, id: number): string | null {
  try {
    return `${hostBase(req)}/r/${ensureQrForEntity('lab_report', id, req.user?.id ?? null).token}`;
  } catch { return null; }
}

/**
 * What a result page said about the patient and the specimen, as the filler
 * read it. Trimmed to the fields that matter and to a sane length, because it
 * comes from a web page and a page can say anything.
 */
function pageDetails(body: any): { lis: DemographicInput; specimen: Partial<SpecimenDetails>; manual: DemographicInput | null; confirmedExtremes: string[] } {
  const take = (source: any, key: string, limit = 60) => {
    const value = String(source?.[key] ?? '').replace(/\s+/g, ' ').trim();
    return value ? value.slice(0, limit) : null;
  };
  const lis = body?.lis ?? {};
  const specimen = body?.specimen ?? {};
  const typed = body?.manual ?? null;
  return {
    lis: {
      patientId: take(lis, 'patientId'), patientName: take(lis, 'patientName', 120),
      firstName: take(lis, 'firstName'), middleNames: take(lis, 'middleNames'), lastName: take(lis, 'lastName'),
      sex: take(lis, 'sex'), birthDate: take(lis, 'birthDate'), age: take(lis, 'age'),
    },
    specimen: {
      sampleName: take(specimen, 'sampleName'),
      collectionDate: take(specimen, 'collectionDate'),
      collectionTime: take(specimen, 'collectionTime'),
      collectionLocation: take(specimen, 'collectionLocation'),
    },
    manual: typed ? {
      patientId: take(typed, 'patientId'), patientName: take(typed, 'patientName', 120),
      sex: take(typed, 'sex'), birthDate: take(typed, 'birthDate'), age: take(typed, 'age'),
    } : null,
    confirmedExtremes: Array.isArray(body?.confirmedExtremes)
      ? body.confirmedExtremes.map((token: unknown) => String(token).slice(0, 80)).slice(0, 20)
      : [],
  };
}

/** The patient as a report will print them, and what is still missing. */
function patientAnswer(report: NonNullable<ReturnType<typeof collectReport>>) {
  return {
    id: report.id,
    sampleId: report.sampleId,
    kind: report.kind,
    patient: report.patient,
    kept: report.kept,
    missing: report.patient.missing,
    missingText: describeMissing(report.patient.missing),
    // What the transmission itself said, so a person correcting a detail can
    // see what they are correcting.
    transmitted: {
      patientId: report.demographics.patientId, patientName: report.demographics.patientName,
      sex: report.demographics.sex, birthDate: report.demographics.birthDate, age: report.demographics.age,
      ward: report.demographics.ward ?? null, doctor: report.demographics.doctor ?? null,
    },
    pages: report.sections.map(section => ({ testCode: section.testCode, name: section.name, rows: section.rows.length })),
  };
}

/**
 * One report as the print window shows it: each examination with its comment,
 * its interpretation and how many of its graphs have arrived.
 */
function prepared(db: any, report: NonNullable<ReturnType<typeof collectReport>>) {
  const examinations: Array<{
    testCode: string; name: string; rows: number;
    interpretation: string | null; graphs: boolean; frames: number; pictures: number;
    comment: { text: string; writtenBy: string | null; writtenAt: string | null } | null;
  }> = [];
  for (const section of report.sections) {
    let entry = examinations.find(item => item.testCode === section.testCode);
    if (!entry) {
      const comment = report.comments[section.testCode] ?? null;
      entry = {
        testCode: section.testCode, name: section.name, rows: 0,
        interpretation: section.interpretation, graphs: section.graphs, frames: 0, pictures: 0,
        comment: comment ? { text: comment.text, writtenBy: comment.writtenBy, writtenAt: comment.writtenAt } : null,
      };
      examinations.push(entry);
    }
    entry.rows += section.rows.length;
    entry.frames += section.frames.length;
    entry.pictures += section.frames.filter(frame => frame.image).length;
  }
  return {
    ...patientAnswer(report),
    lotNumber: report.lotNumber,
    receivedAt: report.receivedAt,
    runAt: report.runAt,
    analyser: report.linkName ?? report.equipmentName ?? report.instrumentName ?? null,
    specimen: {
      collectedAt: report.specimen.collectedAt,
      ward: report.specimen.ward,
      doctor: report.specimen.doctor,
      sources: report.specimen.sources,
    },
    graphsKept: report.graphsKept,
    // Why graphs that should print are missing, and where that is put right.
    graphsNote: graphsStanding(db, report.id),
    examinations,
    release: report.release ? { ...report.release, signature: null } : null,
    withdrawal: lastWithdrawal(db, report.id),
    // What the report design prints, so a detail it leaves off is not asked for as if it would print.
    design: (() => {
      const template = loadTemplate(db, null);
      return {
        birthDate: template.showBirthDate, ward: template.showWard, doctor: template.showRequestedBy,
        collected: template.showCollected, graphs: template.showGraphs,
      };
    })(),
  };
}

/** The analysers a range may be set for: every model known here that is a particular one. */
function analyserChoices(): Array<{ key: string; label: string }> {
  return allModels()
    .filter(model => !model.key.startsWith('generic_'))
    .map(model => ({ key: model.key, label: model.label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function transmissionReportRoutes() {
  const router = Router();
  router.use(requireAuth);

  /* ======================================================================
     The register
     ====================================================================== */
  router.get('/', requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 300);
    const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);

    const where: string[] = ['m.result_count > 0'];
    const args: any[] = [];
    const kind = String(req.query.kind ?? '').trim();
    if (kind === 'patient' || kind === 'control' || kind === 'unknown') { where.push('m.kind = ?'); args.push(kind); }
    if (req.query.linkId) { where.push('m.link_id = ?'); args.push(Number(req.query.linkId)); }
    const from = day(req.query.from);
    const to = day(req.query.to);
    if (from) { where.push('date(m.received_at) >= ?'); args.push(from); }
    if (to) { where.push('date(m.received_at) <= ?'); args.push(to); }
    if (req.query.search) {
      const like = `%${String(req.query.search).toLowerCase()}%`;
      where.push(`(LOWER(IFNULL(m.sample_id, '')) LIKE ? OR LOWER(IFNULL(m.lot_number, '')) LIKE ?
        OR LOWER(IFNULL(m.instrument_name, '')) LIKE ? OR LOWER(IFNULL(l.name, '')) LIKE ?)`);
      args.push(like, like, like, like);
    }
    const clause = `WHERE ${where.join(' AND ')}`;

    const rows = db.prepare(`SELECT m.id, m.sample_id, m.lot_number, m.kind, m.received_at, m.instrument_run_at,
          m.instrument_name, m.result_count, l.name AS link_name, e.name AS equipment_name, s.name AS section_name,
          x.status AS mw_status,
          (SELECT COUNT(*) FROM mw_deliveries d WHERE d.message_id = x.id AND d.state = 'delivered') AS delivered,
          (SELECT COUNT(*) FROM rf_report_releases r
            WHERE r.instrument_message_id = m.id AND r.withdrawn_at IS NULL) AS authorised
        FROM instrument_messages m
        LEFT JOIN instrument_links l ON l.id = m.link_id
        LEFT JOIN equipment_items e ON e.id = l.equipment_id
        LEFT JOIN sections s ON s.id = l.section_id
        LEFT JOIN mw_messages x ON x.instrument_message_id = m.id
        ${clause} ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as any[];

    const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM instrument_messages m
        LEFT JOIN instrument_links l ON l.id = m.link_id ${clause}`).get(...args) as any)?.n ?? 0);

    const sources = db.prepare(`SELECT DISTINCT l.id, l.name FROM instrument_messages m
        JOIN instrument_links l ON l.id = m.link_id ORDER BY l.name`).all() as any[];

    res.json({ total, rows, sources });
  });

  /* Which analysers' graphs reach the report, and what stands in the way of the rest. */
  router.get('/graphs', requirePermission(F, 'view'), (_req, res) => {
    res.json({ analysers: graphsByAnalyser(getDb()) });
  });

  /* The vocabulary and the template, for the designer. */
  router.get('/reference', requirePermission(F, 'view'), (_req, res) => {
    res.json({
      papers: PAPER_SIZES.map(key => ({ key, label: key })),
      headerStyles: HEADER_STYLES.map(key => ({ key, label: HEADER_STYLE_LABELS[key] })),
      densities: DENSITIES.map(key => ({ key, label: DENSITY_LABELS[key] })),
      fonts: FONT_CHOICES.map(f => ({ key: f.key, label: f.label })),
      columns: REPORT_COLUMNS.map(key => ({ key, label: REPORT_COLUMN_LABELS[key], required: REQUIRED_COLUMNS.includes(key) })),
      sexes: RANGE_SEXES.map(key => ({ key, label: RANGE_SEX_LABELS[key] })),
      ageUnits: AGE_UNITS.map(unit => ({ key: unit.key, label: unit.label })),
      parameters: parameterChoices(),
      analysers: analyserChoices(),
      formRangeSource: FORM_RANGE_SOURCE,
    });
  });

  /* ======================================================================
     The appearance
     ====================================================================== */
  router.get('/templates', requirePermission(F, 'view'), (_req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM rf_report_templates ORDER BY is_default DESC, id').all() as any[];
    if (!rows.length) return res.json([{ ...loadTemplate(db, null), templateCode: 'DEFAULT', isDefault: true, id: null }]);
    res.json(rows.map(row => loadTemplate(db, row.template_code)));
  });

  function templatePayload(body: any) {
    const columns = Array.isArray(body?.columns)
      ? (body.columns as string[]).filter(c => (REPORT_COLUMNS as readonly string[]).includes(c)) as ReportColumn[]
      : DEFAULT_TEMPLATE.columns;
    for (const required of REQUIRED_COLUMNS) if (!columns.includes(required)) columns.unshift(required);

    const logo = typeof body?.logoDataUri === 'string' ? body.logoDataUri.trim() : null;
    return {
      name: text(body?.name, 120) ?? 'Laboratory report',
      organisation: text(body?.organisation, 160),
      facility: text(body?.facility, 160),
      addressLine: text(body?.addressLine, 200),
      contactLine: text(body?.contactLine, 200),
      reportTitle: text(body?.reportTitle, 80),
      footerText: text(body?.footerText, 400),
      // A crest is an image or it is nothing: anything else in this column
      // would be rendered into a page as a source URL.
      logoDataUri: logo && /^data:image\/(png|jpeg|jpg|gif|svg\+xml);base64,/i.test(logo) && logo.length < 900_000 ? logo : null,
      accentColour: /^#[0-9a-fA-F]{6}$/.test(String(body?.accentColour ?? '')) ? String(body.accentColour) : DEFAULT_TEMPLATE.accentColour,
      textColour: /^#[0-9a-fA-F]{6}$/.test(String(body?.textColour ?? '')) ? String(body.textColour) : DEFAULT_TEMPLATE.textColour,
      headerStyle: oneOf(body?.headerStyle, HEADER_STYLES, 'letterhead'),
      font: oneOf(body?.font, FONT_CHOICES.map(f => f.key) as unknown as readonly string[], 'sans'),
      paper: oneOf(body?.paper, PAPER_SIZES, 'A4'),
      density: oneOf(body?.density, DENSITIES, 'comfortable'),
      marginMm: Math.min(MARGIN_LIMITS.max, Math.max(MARGIN_LIMITS.min, Number(body?.marginMm) || DEFAULT_MARGIN_MM)),
      columns: JSON.stringify(columns),
      showLogo: body?.showLogo === false ? 0 : 1,
      showFlagLegend: body?.showFlagLegend === false ? 0 : 1,
      showInstrumentMessages: body?.showInstrumentMessages === false ? 0 : 1,
      showSignature: body?.showSignature === false ? 0 : 1,
      signatureLine: text(body?.signatureLine, 80) ?? 'Authorised by',
      showDeliveryState: body?.showDeliveryState ? 1 : 0,
      showRangePopulation: body?.showRangePopulation ? 1 : 0,
      // On unless switched off: each is part of the standard report.
      showBarcode: body?.showBarcode === false ? 0 : 1,
      showQr: body?.showQr === false ? 0 : 1,
      showCrestWatermark: body?.showCrestWatermark === false ? 0 : 1,
      showMethods: body?.showMethods === false ? 0 : 1,
      showInterpretation: body?.showInterpretation === false ? 0 : 1,
      showComment: body?.showComment === false ? 0 : 1,
      showEndOfReport: body?.showEndOfReport === false ? 0 : 1,
      showProvenance: body?.showProvenance === false ? 0 : 1,
      // On unless switched off: what the report has always carried.
      showGraphs: body?.showGraphs === false ? 0 : 1,
      showReportTitle: body?.showReportTitle === false ? 0 : 1,
      showBirthDate: body?.showBirthDate === false ? 0 : 1,
      showWard: body?.showWard === false ? 0 : 1,
      showRequestedBy: body?.showRequestedBy === false ? 0 : 1,
      showCollected: body?.showCollected === false ? 0 : 1,
      showAnalysed: body?.showAnalysed === false ? 0 : 1,
      showSpecimen: body?.showSpecimen === false ? 0 : 1,
      showTestMethod: body?.showTestMethod === false ? 0 : 1,
      showAnalyserName: body?.showAnalyserName === false ? 0 : 1,
      watermark: text(body?.watermark, 40),
      disclaimer: text(body?.disclaimer, 500),
      // Read through the same rules as a stored design, so nothing reaches the
      // page's stylesheet that is not a known typeface, a size or a colour.
      textStyles: JSON.stringify(normaliseTextStyles(body?.textStyles)),
      layout: JSON.stringify(normaliseLayout(body?.layout)),
    };
  }

  /** The columns each part of the payload is stored in. */
  const TEMPLATE_COLUMNS: Array<[column: string, key: keyof ReturnType<typeof templatePayload>]> = [
    ['name', 'name'], ['organisation', 'organisation'], ['facility', 'facility'], ['address_line', 'addressLine'],
    ['contact_line', 'contactLine'], ['report_title', 'reportTitle'], ['footer_text', 'footerText'],
    ['logo_data_uri', 'logoDataUri'], ['accent_colour', 'accentColour'], ['text_colour', 'textColour'],
    ['header_style', 'headerStyle'], ['font', 'font'], ['paper', 'paper'], ['density', 'density'],
    ['margin_mm', 'marginMm'], ['columns', 'columns'], ['show_logo', 'showLogo'], ['show_flag_legend', 'showFlagLegend'],
    ['show_instrument_messages', 'showInstrumentMessages'], ['show_signature', 'showSignature'],
    ['signature_line', 'signatureLine'], ['show_delivery_state', 'showDeliveryState'],
    ['show_range_population', 'showRangePopulation'], ['show_barcode', 'showBarcode'], ['show_qr', 'showQr'],
    ['show_crest_watermark', 'showCrestWatermark'], ['show_methods', 'showMethods'],
    ['show_interpretation', 'showInterpretation'], ['show_comment', 'showComment'],
    ['show_end_of_report', 'showEndOfReport'], ['show_provenance', 'showProvenance'], ['show_graphs', 'showGraphs'],
    ['show_report_title', 'showReportTitle'], ['show_birth_date', 'showBirthDate'], ['show_ward', 'showWard'],
    ['show_requested_by', 'showRequestedBy'], ['show_collected', 'showCollected'], ['show_analysed', 'showAnalysed'],
    ['show_specimen', 'showSpecimen'], ['show_test_method', 'showTestMethod'], ['show_analyser_name', 'showAnalyserName'],
    ['watermark', 'watermark'], ['disclaimer', 'disclaimer'], ['text_styles', 'textStyles'], ['layout', 'layout'],
  ];

  /** Save the appearance. The default template is created on first save. */
  router.put('/templates/:code', requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const code = String(req.params.code ?? 'DEFAULT').toUpperCase().slice(0, 40);
    const payload = templatePayload(req.body);
    const existing = db.prepare('SELECT id FROM rf_report_templates WHERE template_code = ?').get(code) as any;

    if (existing) {
      db.prepare(`UPDATE rf_report_templates SET name = ?, organisation = ?, facility = ?, address_line = ?,
          contact_line = ?, report_title = ?, footer_text = ?, logo_data_uri = ?, accent_colour = ?, text_colour = ?,
          header_style = ?, font = ?, paper = ?, density = ?, margin_mm = ?, columns = ?, show_logo = ?,
          show_flag_legend = ?, show_instrument_messages = ?, show_signature = ?, signature_line = ?,
          show_delivery_state = ?, show_range_population = ?, watermark = ?, disclaimer = ?,
          updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(payload.name, payload.organisation, payload.facility, payload.addressLine, payload.contactLine,
          payload.reportTitle, payload.footerText, payload.logoDataUri, payload.accentColour, payload.textColour,
          payload.headerStyle, payload.font, payload.paper, payload.density, payload.marginMm, payload.columns,
          payload.showLogo, payload.showFlagLegend, payload.showInstrumentMessages,
          payload.showSignature,
          payload.signatureLine, payload.showDeliveryState, payload.showRangePopulation, payload.watermark,
          payload.disclaimer, req.user!.id, existing.id);
    } else {
      db.prepare(`INSERT INTO rf_report_templates
          (template_code, name, organisation, facility, address_line, contact_line, report_title, footer_text,
           logo_data_uri, accent_colour, text_colour, header_style, font, paper, density, margin_mm, columns,
           show_logo, show_flag_legend, show_instrument_messages, show_signature, signature_line,
           show_delivery_state, show_range_population, watermark, disclaimer, is_default, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(code, payload.name, payload.organisation, payload.facility, payload.addressLine, payload.contactLine,
          payload.reportTitle, payload.footerText, payload.logoDataUri, payload.accentColour, payload.textColour,
          payload.headerStyle, payload.font, payload.paper, payload.density, payload.marginMm, payload.columns,
          payload.showLogo, payload.showFlagLegend, payload.showInstrumentMessages,
          payload.showSignature,
          payload.signatureLine, payload.showDeliveryState, payload.showRangePopulation, payload.watermark,
          payload.disclaimer, code === 'DEFAULT' ? 1 : 0, req.user!.id);
    }
    // The switches added with the letterhead, written apart from the statements above.
    db.prepare(`UPDATE rf_report_templates SET show_barcode = ?, show_qr = ?, show_crest_watermark = ?,
        show_methods = ?, show_interpretation = ?, show_comment = ?, show_end_of_report = ?, show_provenance = ?
        WHERE template_code = ?`)
      .run(payload.showBarcode, payload.showQr, payload.showCrestWatermark, payload.showMethods,
        payload.showInterpretation, payload.showComment, payload.showEndOfReport, payload.showProvenance, code);
    // What may be left off, the text styles and the layout, likewise.
    db.prepare(`UPDATE rf_report_templates SET show_graphs = ?, show_report_title = ?, show_birth_date = ?,
        show_ward = ?, show_requested_by = ?, show_collected = ?, show_analysed = ?, show_specimen = ?,
        show_test_method = ?, show_analyser_name = ?, text_styles = ?, layout = ?
        WHERE template_code = ?`)
      .run(payload.showGraphs, payload.showReportTitle, payload.showBirthDate, payload.showWard,
        payload.showRequestedBy, payload.showCollected, payload.showAnalysed, payload.showSpecimen,
        payload.showTestMethod, payload.showAnalyserName, payload.textStyles, payload.layout, code);

    audit(req, { action: 'update', entity: 'rf_report_templates', entityId: code, newValue: { name: payload.name, paper: payload.paper } });
    res.json(loadTemplate(db, code));
  });

  /**
   * A design not yet saved, drawn on a transmitted result, so the Design tab
   * shows each change as it is made. Nothing is stored, and as the design is
   * being judged rather than a report issued, it is not recorded as a print.
   */
  router.post('/templates/preview', requirePermission(F, 'print'), async (req, res) => {
    const db = getDb();
    const id = Number(req.body?.id);
    if (Number.isInteger(id) && id > 0) await graphsForReport(getDb, id);
    const report = Number.isInteger(id) && id > 0 ? collectReport(db, id) : null;
    if (!report) return res.status(404).send('That transmission is not on the record.');
    const saved = loadTemplate(db, text(req.body?.template?.templateCode, 40));
    const payload = templatePayload(req.body?.template);
    const row: Record<string, unknown> = { id: saved.id ?? null, template_code: saved.templateCode, is_default: saved.isDefault ? 1 : 0 };
    for (const [column, key] of TEMPLATE_COLUMNS) row[column] = payload[key];
    // A facility left blank prints the laboratory's registered name, as it does once saved.
    const template = templateFromRow(row, registeredFacility(db));
    if (template.showQr) report.link = reportLink(req, report.id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderReportDocument([report], template, { toolbar: false, printedBy: printedBy(req) }));
  });

  /* ======================================================================
     The examinations
     ----------------------------------------------------------------------
     Which parameters make up each examination, in print order, and which
     calculated parameters are reported with it. Each prints on a page of
     its own; a parameter no examination claims prints under the heading of
     its discipline. Everyone who reads reports may see the register; only
     those who may change the report's design may change it.
     ====================================================================== */
  router.get('/tests', requirePermission(F, 'view'), (_req, res) => {
    res.json({
      tests: loadTests(getDb(), { includeInactive: true }),
      parameters: parameterChoices(),
      calculated: calculatedChoices(),
    });
  });

  router.post('/tests', requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const checked = testPayload(req.body, null);
    if ('error' in checked) return res.status(400).json({ error: checked.error });
    try {
      const test = createTest(db, checked.payload, req.user!.id);
      audit(req, { action: 'create', entity: 'rf_report_tests', entityId: test.id, newValue: checked.payload });
      res.status(201).json(test);
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });

  router.put('/tests/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const before = testById(db, Number(req.params.id));
    if (!before) return res.status(404).json({ error: 'That examination is not on the register.' });
    const checked = testPayload(req.body, before);
    if ('error' in checked) return res.status(400).json({ error: checked.error });
    try {
      const test = updateTest(db, before.id!, checked.payload, req.user!.id);
      audit(req, { action: 'update', entity: 'rf_report_tests', entityId: before.id, oldValue: before, newValue: checked.payload });
      res.json(test);
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
    }
  });

  router.delete('/tests/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const before = testById(db, Number(req.params.id));
    if (!before) return res.status(404).json({ error: 'That examination is not on the register.' });
    if (before.isBuiltIn) {
      return res.status(409).json({ error: 'An examination shipped with the system can be switched off but not removed.' });
    }
    removeTest(db, before.id!);
    audit(req, { action: 'delete', entity: 'rf_report_tests', entityId: before.id, oldValue: before });
    res.json({ ok: true });
  });

  /* ======================================================================
     Reference ranges
     ----------------------------------------------------------------------
     What a printed result is read against. Published intervals are on file
     from the start, each marked as shipped and carrying its source, and the
     laboratory changes, removes or adds to them. A parameter with no range on
     file prints a dash rather than a number nobody decided on.
     ====================================================================== */
  router.get('/ranges', requirePermission(F, 'view'), (_req, res) => {
    const db = getDb();
    const rows = db.prepare(`SELECT r.*, u.username AS created_by_name
        FROM rf_reference_ranges r LEFT JOIN users u ON u.id = r.created_by
        WHERE r.superseded_at IS NULL
        ORDER BY r.analyte, IFNULL(r.profile_key, ''), r.sex, r.age_min_days`).all() as any[];

    // What the verification module already holds, so a laboratory can see that
    // a parameter is covered from there rather than thinking it has none.
    let inherited: any[] = [];
    try {
      inherited = db.prepare(`SELECT analyte, population, lower_limit, upper_limit, unit
          FROM reference_interval_records WHERE status = 'active' ORDER BY analyte`).all() as any[];
    } catch { inherited = []; }

    res.json({
      rows: rows.map(row => ({
        ...row,
        ageBand: describeAgeBand(row.age_min_days ?? null, row.age_max_days ?? null),
      })),
      inherited,
      formRangeSource: FORM_RANGE_SOURCE,
    });
  });

  function rangePayload(body: any) {
    const number = (value: unknown) => {
      if (value == null || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 && n < 60_000 ? Math.round(n) : null;
    };
    return {
      analyte: text(body?.analyte, 80),
      sex: oneOf(body?.sex, RANGE_SEXES, 'any'),
      ageMinDays: number(body?.ageMinDays),
      ageMaxDays: number(body?.ageMaxDays),
      ageLabel: text(body?.ageLabel, 60),
      low: text(body?.low, 24),
      high: text(body?.high, 24),
      textValue: text(body?.textValue, 160),
      unit: text(body?.unit, 24),
      note: text(body?.note, 300),
      analyser: text(body?.analyser, 60),
    };
  }

  router.post('/ranges', requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const payload = rangePayload(req.body);
    if (!payload.analyte) return res.status(400).json({ error: 'Say which parameter the range is for.' });
    if (payload.low == null && payload.high == null && !payload.textValue) {
      return res.status(400).json({ error: 'Give a low, a high, or the expected result in words.' });
    }
    if (payload.ageMinDays != null && payload.ageMaxDays != null && payload.ageMinDays >= payload.ageMaxDays) {
      return res.status(400).json({ error: 'The age band ends before it begins.' });
    }
    const inserted = db.prepare(`INSERT INTO rf_reference_ranges
        (analyte, analyte_key, sex, age_min_days, age_max_days, age_label, low, high, text_value, unit, source, note, profile_key, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(payload.analyte, rangeKey(payload.analyte), payload.sex, payload.ageMinDays, payload.ageMaxDays,
        payload.ageLabel, payload.low, payload.high, payload.textValue, payload.unit,
        text(req.body?.source, 80) ?? LABORATORY_MARK, payload.note, payload.analyser, req.user!.id);
    audit(req, { action: 'create', entity: 'rf_reference_ranges', entityId: Number(inserted.lastInsertRowid), newValue: payload });
    res.status(201).json({ id: Number(inserted.lastInsertRowid) });
  });

  router.put('/ranges/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const before = db.prepare('SELECT * FROM rf_reference_ranges WHERE id = ?').get(req.params.id) as any;
    if (!before) return res.status(404).json({ error: 'That range is not on the register.' });
    const payload = rangePayload({ ...before, analyte: before.analyte, analyser: before.profile_key, ...req.body });
    if (!payload.analyte) return res.status(400).json({ error: 'Say which parameter the range is for.' });
    db.prepare(`UPDATE rf_reference_ranges SET analyte = ?, analyte_key = ?, sex = ?, age_min_days = ?,
        age_max_days = ?, age_label = ?, low = ?, high = ?, text_value = ?, unit = ?, note = ?,
        profile_key = ?, source = ?, is_active = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(payload.analyte, rangeKey(payload.analyte), payload.sex, payload.ageMinDays, payload.ageMaxDays,
        payload.ageLabel, payload.low, payload.high, payload.textValue, payload.unit, payload.note,
        payload.analyser, before.source === SHIPPED_MARK ? LABORATORY_MARK : before.source,
        req.body?.isActive === false ? 0 : 1, req.user!.id, before.id);
    audit(req, { action: 'update', entity: 'rf_reference_ranges', entityId: before.id, oldValue: { analyte: before.analyte, low: before.low, high: before.high }, newValue: payload });
    res.json({ ok: true });
  });

  router.delete('/ranges/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_reference_ranges WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That range is not on the register.' });
    db.prepare('DELETE FROM rf_reference_ranges WHERE id = ?').run(row.id);
    audit(req, { action: 'delete', entity: 'rf_reference_ranges', entityId: row.id, oldValue: { analyte: row.analyte, low: row.low, high: row.high } });
    res.json({ ok: true });
  });

  /**
   * The ranges this laboratory's own result-entry forms already display.
   *
   * A starting point, not a decision: every row is marked with where it came
   * from, a parameter already decided on is left alone, and the screen says
   * plainly that they must be reviewed before anybody relies on them.
   */
  router.post('/ranges/load-form-ranges', requirePermission(F, 'edit'), (req, res) => {
    const outcome = seedFormRanges(getDb(), req.user!.id);
    audit(req, { action: 'import', entity: 'rf_reference_ranges', newValue: outcome });
    res.json({
      ...outcome,
      note: `${outcome.added} range(s) loaded from the laboratory\u2019s own forms`
        + `${outcome.kept ? `, ${outcome.kept} parameter(s) left as the laboratory had already set them` : ''}. `
        + 'Review them before any report is released on them.',
    });
  });

  /**
   * The report a printed QR code names, for the page the code opens.
   */
  router.get('/qr/:token', requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const token = String(req.params.token ?? '').trim().slice(0, 64);
    const row = db.prepare(
      "SELECT entity_id FROM qr_codes WHERE token = ? AND entity_type = 'lab_report' AND is_active = 1",
    ).get(token) as { entity_id: string } | undefined;
    const id = Number(row?.entity_id);
    if (!row || !Number.isInteger(id)) return res.status(404).json({ error: 'That code does not name a report on this host.' });
    if (!db.prepare('SELECT id FROM instrument_messages WHERE id = ?').get(id)) {
      return res.status(404).json({ error: 'The report that code names is no longer on the record.' });
    }
    res.json({ id });
  });

  /**
   * Whether the person signed in may authorise reports, and how an
   * authorisation would name them.
   */
  router.get('/authoriser', requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const may = mayAuthorise(req.user!.id);
    const signer = signerFor(db, req.user!.id);
    res.json({
      mayAuthorise: may,
      name: signer.name,
      designation: signer.designation,
      hasSignature: signer.hasSignature,
      remedy: may && !signer.hasSignature ? noSignatureMessage() : null,
    });
  });

  /* ======================================================================
     One report
     ====================================================================== */
  router.get('/:id', numericOnly, requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const report = collectReport(db, Number(req.params.id));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    // The signature itself is printed, never handed out as data.
    const release = report.release ? { ...report.release, signature: null } : null;
    res.json({ report: { ...report, release }, template: loadTemplate(db, text(req.query.template, 40)) });
  });

  /**
   * Who the report is about, as it will print, and which of the details it is
   * not printed without are still missing — asked before printing, so the
   * person can supply them rather than find dashes on the page.
   */
  router.get('/:id/patient', numericOnly, requirePermission(F, 'view'), (req, res) => {
    const report = collectReport(getDb(), Number(req.params.id));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    res.json(patientAnswer(report));
  });

  /**
   * Keep patient details entered by hand for this transmission.
   *
   * The whole set is replaced: a field sent empty is no longer held by hand.
   * Every later print and fill of this transmission uses what is kept, the
   * report marks it as entered by hand, and the audit trail records who
   * entered what and what it replaced.
   */
  router.put('/:id/patient', numericOnly, requirePermission(F, 'print'), (req, res) => {
    const db = getDb();
    const id = Number(req.params.id);
    const exists = db.prepare('SELECT id, kind FROM instrument_messages WHERE id = ?').get(id) as any;
    if (!exists) return res.status(404).json({ error: 'That transmission is not on the record.' });
    if (exists.kind === 'control') return res.status(409).json({ error: 'A control run has no patient.' });
    const checked = detailsPayload(req.body);
    if ('error' in checked) return res.status(400).json({ error: checked.error });
    const { before, after } = saveKeptDetails(db, id, checked.details, req.user!.id, checked.optional);
    audit(req, {
      action: 'update', entity: 'rf_report_patients', entityId: id,
      oldValue: before ? { ...before, enteredBy: undefined, enteredAt: undefined } : null,
      newValue: after ? { ...after, enteredBy: undefined, enteredAt: undefined } : null,
    });
    const report = collectReport(db, id);
    res.json(patientAnswer(report!));
  });

  /** The authorisation a report carries, or the one last withdrawn from it. */
  router.get('/:id/release', numericOnly, requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const report = collectReport(db, Number(req.params.id));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    const release = report.release ? { ...report.release, signature: undefined } : null;
    res.json({ release, withdrawal: lastWithdrawal(db, report.id) });
  });

  /**
   * Authorise a report: the authoriser signs it with the signature they hold on
   * file. The details a result page supplied are sent as they are for printing,
   * so a report is checked for what it will print with.
   */
  router.post('/:id/release', numericOnly, requirePermission(F, AUTHORISE_ACTION), (req, res) => {
    const db = getDb();
    const report = collectReport(db, Number(req.params.id), pageDetails(req.body));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    if (report.kind === 'control') return res.status(409).json({ error: 'A control run is not authorised as a patient report.' });
    if (report.patient.missing.length) {
      return res.status(409).json({ error: `Enter the missing details before authorising: ${describeMissing(report.patient.missing)}.` });
    }
    if (report.release) return res.status(409).json({ error: 'This report is already authorised.' });
    try {
      const page = pageDetails(req.body);
      const release = authoriseReport(req, db, report.id, {
        lis: page.lis, specimen: page.specimen, requestedBy: null, confirmedExtremes: page.confirmedExtremes,
        sections: signedSections(report),
      });
      res.status(201).json({ release: { ...release, signature: undefined } });
    } catch (error) {
      if (error instanceof SignatureRequiredError) return res.status(400).json({ error: error.message, code: error.code });
      res.status(409).json({ error: (error as Error).message });
    }
  });

  /**
   * The authoriser's comment on one examination of a report. An empty comment
   * removes it. Changing a comment on an authorised report withdraws the
   * authorisation, because the report is no longer the one that was signed.
   */
  router.put('/:id/comments', numericOnly, requirePermission(F, AUTHORISE_ACTION), (req, res) => {
    const db = getDb();
    const report = collectReport(db, Number(req.params.id));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    if (report.kind === 'control') return res.status(409).json({ error: 'A control run carries no comment.' });
    const testCode = String(req.body?.testCode ?? '').trim();
    if (!report.sections.some(section => section.testCode === testCode)) {
      return res.status(400).json({ error: 'That examination is not on this report.' });
    }
    const comment = String(req.body?.comment ?? '')
      .replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1000);
    const { before, after } = saveComment(db, report.id, testCode, comment, req.user!.id);
    if (before !== after) {
      withdrawRelease(db, report.id, req.user!.id, 'A comment was changed after the report was authorised.');
      audit(req, {
        action: 'update', entity: 'rf_report_comments', entityId: report.id,
        oldValue: before == null ? null : { testCode, comment: before },
        newValue: after == null ? null : { testCode, comment: after },
      });
    }
    res.json({ comments: reportComments(db, report.id) });
  });

  /**
   * Everything the print window shows about one report, with what the result
   * page said where the window was opened from the Result Filler: the patient
   * and the request as they will print and where each detail came from, each
   * examination with its interpretation, comment and graphs, and the
   * authorisation the report carries or last carried.
   */
  router.post('/:id/prepare', numericOnly, requirePermission(F, 'view'), async (req, res) => {
    const db = getDb();
    await graphsForReport(getDb, Number(req.params.id));
    const report = collectReport(db, Number(req.params.id), pageDetails(req.body));
    if (!report) return res.status(404).json({ error: 'That transmission is not on the record.' });
    res.json(prepared(db, report));
  });

  /** The report as a page: the viewer embeds it, and the browser prints it. */
  router.get('/:id/print', numericOnly, requirePermission(F, 'print'), async (req, res) => {
    const db = getDb();
    await graphsForReport(getDb, Number(req.params.id));
    const report = collectReport(db, Number(req.params.id));
    if (!report) return res.status(404).send('That transmission is not on the record.');
    const template = loadTemplate(db, text(req.query.template, 40));
    if (template.showQr) report.link = reportLink(req, report.id);
    const html = renderReportDocument([report], template, {
      autoprint: req.query.autoprint === '1',
      toolbar: req.query.toolbar !== '0',
      printedBy: printedBy(req),
    });
    audit(req, { action: 'print', entity: 'instrument_messages', entityId: report.id, newValue: { sample: report.sampleId } });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  /**
   * The same report, printed from the Result Filler.
   *
   * The filler sends what the result page says about the patient and the
   * specimen, because the page is the patient register: its name, age and
   * collection date belong on the report. Nothing it sends is stored.
   */
  router.post('/:id/print', numericOnly, requirePermission(F, 'print'), async (req, res) => {
    const db = getDb();
    await graphsForReport(getDb, Number(req.params.id));
    const details = pageDetails(req.body);
    const report = collectReport(db, Number(req.params.id), details);
    if (!report) return res.status(404).send('That transmission is not on the record.');
    const template = loadTemplate(db, text(req.body?.template, 40));
    if (template.showQr) report.link = reportLink(req, report.id);
    const html = renderReportDocument([report], template, { toolbar: false, printedBy: printedBy(req) });
    // The print window's preview is the report on screen, not a copy issued,
    // so it is not recorded as a print. What it then prints is.
    if (req.body?.preview !== true) {
      audit(req, {
        action: 'print', entity: 'instrument_messages', entityId: report.id,
        newValue: {
          sample: report.sampleId, pages: report.sections.length,
          from: req.body?.from === 'print window' ? 'print window' : 'result filler',
        },
      });
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Report-Pages', String(report.sections.length));
    res.setHeader('X-Report-Paper', template.paper);
    res.send(html);
  });

  /** Several, in one document — a morning's run printed in one pass. */
  router.get('/print', requirePermission(F, 'print'), async (req, res) => {
    const db = getDb();
    const wanted = ids(req.query.ids);
    if (!wanted.length) return res.status(400).send('Choose at least one transmission to print.');
    await Promise.all(wanted.map(id => graphsForReport(getDb, id)));
    const reports = wanted.map(id => collectReport(db, id)).filter(Boolean) as NonNullable<ReturnType<typeof collectReport>>[];
    if (!reports.length) return res.status(404).send('None of those transmissions is on the record.');
    const template = loadTemplate(db, text(req.query.template, 40));
    if (template.showQr) for (const report of reports) report.link = reportLink(req, report.id);
    audit(req, { action: 'print', entity: 'instrument_messages', newValue: { count: reports.length } });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderReportDocument(reports, template, {
      autoprint: req.query.autoprint === '1', toolbar: req.query.toolbar !== '0', printedBy: printedBy(req),
    }));
  });

  /** The same report as a Word file, built from the same HTML. */
  router.get('/export.docx', requirePermission(F, 'export'), async (req, res) => {
    const db = getDb();
    const wanted = ids(req.query.ids);
    if (!wanted.length) return res.status(400).json({ error: 'Choose at least one transmission to export.' });
    await Promise.all(wanted.map(id => graphsForReport(getDb, id)));
    const reports = wanted.map(id => collectReport(db, id)).filter(Boolean) as NonNullable<ReturnType<typeof collectReport>>[];
    if (!reports.length) return res.status(404).json({ error: 'None of those transmissions is on the record.' });

    const template = loadTemplate(db, text(req.query.template, 40));
    const html = renderReportDocument(reports, template, { toolbar: false, script: false, printedBy: printedBy(req) });
    const filename = reportFilename(reports, 'docx');
    const temporary = path.join(os.tmpdir(), `sechlims-report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.docx`);
    try {
      await buildDocxFromHtml(temporary, html, filename.replace(/\.docx$/, ''));
      const buffer = fs.readFileSync(temporary);
      audit(req, { action: 'export', entity: 'instrument_messages', newValue: { format: 'docx', count: reports.length } });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.end(buffer);
    } catch (error) {
      res.status(500).json({ error: `The Word file could not be built: ${(error as Error).message}` });
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* a temporary file that is already gone */ }
    }
  });

  /** One row per parameter, so a batch can be worked on as data. */
  router.get('/export.xlsx', requirePermission(F, 'export'), (req, res) => {
    const db = getDb();
    const wanted = ids(req.query.ids);
    if (!wanted.length) return res.status(400).json({ error: 'Choose at least one transmission to export.' });
    const reports = wanted.map(id => collectReport(db, id)).filter(Boolean) as NonNullable<ReturnType<typeof collectReport>>[];
    if (!reports.length) return res.status(404).json({ error: 'None of those transmissions is on the record.' });
    audit(req, { action: 'export', entity: 'instrument_messages', newValue: { format: 'xlsx', count: reports.length } });
    sendWorkbook(res, buildWorkbook(REPORT_HEADERS, reportRows(reports), 'LAB RESULTS'), reportFilename(reports, 'xlsx'));
  });

  return router;
}
