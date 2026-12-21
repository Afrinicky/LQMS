/**
 * The SECHLIMS Result Filler, over HTTP.
 *
 *   Used by the extension, as a signed-in person:
 *     GET  /result-filler/context            the forms this browser knows
 *     POST /result-filler/verify             does SECHLIMS know this identifier?
 *     POST /result-filler/populate           the boxes to fill, having verified
 *     POST /result-filler/outcome            what the form actually took
 *     POST /result-filler/captured           a form adapter drafted from a page
 *
 *   There is nothing to enrol. A browser is recorded the first time a
 *   signed-in person uses it, so the register still names the machine behind
 *   every fill, and the account is what authorises the work.
 *
 *   Used by an administrator, inside the middleware module:
 *     GET/POST/PUT/DELETE /result-filler/adapters
 *     GET/PUT             /result-filler/adapters/:id/fields
 *     GET/PATCH           /result-filler/devices, /devices/:id/revoke
 *     GET/PUT/POST/DELETE /result-filler/formulas
 *     GET/PUT             /result-filler/identity-rules, /reporting-precision
 *     GET                 /result-filler/activity
 *     GET                 /result-filler/overview
 *     GET                 /result-filler/package      the extension, as a zip
 *
 * Two refusals are worth stating plainly, because they are the point of the
 * whole surface. An identifier that is missing, ambiguous or contradicted never
 * produces a plan — the endpoint returns the verdict and no values. And nothing
 * here writes to an analyser connection, a transmission or a delivery: the
 * extension reads what was recorded and reports what it filled.
 */
import { Router } from 'express';
import { getDb } from '../db/database.js';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import { audit } from '../services/auditService.js';
import { uuid } from '../utils/uuid.js';
import {
  DEFAULT_LOOKBACK_HOURS, FILLER_PLATFORMS, FILL_STATE_LABELS, IDENTIFIER_KINDS, IDENTIFIER_NORMALISERS,
  MAX_LOOKBACK_HOURS, OVERWRITE_POLICIES, SELECTOR_KINDS, SELECTOR_KIND_HINTS, SELECTOR_KIND_LABELS,
  URL_MATCH_MODES, URL_MATCH_MODE_LABELS, VERIFY_STATUS_LABELS,
  FILLER_PLATFORM_LABELS, IDENTIFIER_KIND_LABELS, IDENTIFIER_NORMALISER_LABELS, OVERWRITE_POLICY_LABELS,
  statusAllowsFill, urlMatches, type IdentifierNormaliser,
} from '../../shared/constants/resultFiller.js';
import { adapterFields, buildPlan, publicAdapter, seedAdapters, type AdapterRow } from '../services/resultFiller/adapters.js';
import { transmissionById, verifyIdentifier } from '../services/resultFiller/pending.js';
import {
  checkPattern, currentIdentityRules, saveIdentityRules,
  currentPrecisionOverrides, saveReportingPrecision,
  currentExtremeLimits, saveExtremeLimits,
  currentFillerDisplay, saveFillerDisplay, DEFAULT_FILLER_DISPLAY,
} from '../services/identityRules.js';
import { MAX_DECIMALS, decimalsFor } from '../../shared/constants/reportingPrecision.js';
import { type DemographicInput, type PatientContext, type SpecimenDetails } from '../../shared/constants/patientContext.js';
import { recall as recallPageMemory, remember as rememberPage, forget as forgetPage, type Observation } from '../services/resultFiller/pageMemory.js';
import { calculate, type CalculationOutcome } from '../../shared/constants/calculationEngine.js';
import { evaluateFormula } from '../../shared/constants/formulaEngine.js';
import { allFormulas, checkDraft, isBuiltIn, removeFormula, restoreFormula, saveFormula } from '../services/clinicalFormulaStore.js';
import {
  DEFAULT_IDENTITY_RULES, IDENTITY_RULE_HINTS, IDENTITY_RULE_LABELS,
} from '../../shared/constants/identity.js';
import {
  aliasIndex, describeScan, orderCandidates, planFromScan, tidyDetectedFields, tidyDetectedIdentifiers,
  type IdentifierCandidate,
} from '../services/resultFiller/matching.js';
import {
  ANALYTE_DICTIONARY, IDENTIFIER_LABEL_RULES, IDENTIFIER_SHAPES, MATCH_FILL_THRESHOLD,
  analyteKey, canonicalAnalyte,
} from '../../shared/constants/formIntelligence.js';
import { requireDevice } from '../services/resultFiller/devices.js';
import { packageExtension, packagedExtensionVersion } from '../services/resultFiller/packaging.js';
import { pullFromMother } from '../services/meshForwarder.js';
import { serverProductName } from '../services/productName.js';
import { detailsPayload, keptDetails, manualFrom, missingDetails, patientFrom, saveKeptDetails } from '../services/reportPatients.js';
import { resolvePermission } from '../services/permissionResolver.js';

const F = 'analyser_middleware.result_filler';

const numericOnly = (req: any, _res: any, next: any) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try { return (JSON.parse(value) ?? fallback) as T; } catch { return fallback; }
}

function text(value: unknown, limit = 400): string | null {
  const raw = String(value ?? '').trim();
  return raw ? raw.slice(0, limit) : null;
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function oneOf<T extends readonly string[]>(value: unknown, allowed: T, fallback: T[number]): T[number] {
  const raw = String(value ?? '').trim();
  return (allowed as readonly string[]).includes(raw) ? raw as T[number] : fallback;
}

/**
 * The identifiers a page offered, in the order they are worth trying.
 *
 * Two shapes arrive here. A configured adapter sends what its selectors read,
 * keyed by kind; a scanned page sends everything it found, because on a real
 * LIS page the sample barcode, the folder number and an insurance number are
 * all printed and only one of them is the one results are filed against. Both
 * become the same ordered list, and the answer says which one matched.
 */
/**
 * Identifiers this laboratory has actually received lately.
 *
 * Shown beside the pattern fields, and used to refuse a pattern that matches
 * none of them — which is what a typo looks like, and what would otherwise
 * silently stop every identifier being recognised.
 */
function recentIdentifiers(db: any): string[] {
  try {
    const rows = db.prepare(`SELECT DISTINCT sample_id FROM instrument_messages
        WHERE COALESCE(sample_id, '') != '' ORDER BY id DESC LIMIT 60`).all() as any[];
    return rows.map(row => String(row.sample_id)).filter(Boolean);
  } catch { return []; }
}

/**
 * What the result page says about the patient, as the extension read it.
 *
 * Trimmed to the fields that matter and to a sane length, because this comes
 * from a web page and a page can say anything. Nothing is interpreted here —
 * `mergePatient` decides what a value means and what to do when two sources
 * disagree.
 */
function demographicsFrom(body: any): DemographicInput {
  const raw = (body?.detectedDemographics ?? {}) as Record<string, unknown>;
  const take = (key: string) => {
    const value = String(raw?.[key] ?? '').trim();
    return value ? value.slice(0, 60) : null;
  };
  return {
    patientId: take('patientId'),
    patientName: take('patientName'),
    firstName: take('firstName'),
    middleNames: take('middleNames'),
    lastName: take('lastName'),
    sex: take('sex'),
    birthDate: take('birthDate'),
    age: take('age'),
  };
}

/**
 * The specimen, as the result page's own Sample Details table records it.
 *
 * Carried because the laboratory asked for it to be kept, and used for one
 * thing beyond the record: the collection date is when the sample was drawn,
 * which is the moment an age and a reference interval belong to.
 */
function specimenFrom(body: any): SpecimenDetails {
  const raw = (body?.detectedDemographics ?? {}) as Record<string, unknown>;
  const take = (key: string) => {
    const value = String(raw?.[key] ?? '').trim();
    return value ? value.slice(0, 60) : null;
  };
  return {
    sampleBarcode: take('sampleBarcode'),
    sampleName: take('sampleName'),
    sampleStatus: take('sampleStatus'),
    collectionDate: take('specimenDate'),
    collectionTime: take('collectionTime'),
    collectionLocation: take('collectionLocation'),
  };
}

/**
 * A page's date and time as an instant the age arithmetic can use.
 *
 * Pages write dd-mm-yyyy, and a bare 27-11-2026 parses as nothing at all, so
 * the age silently fell back to whatever was stated. Where the order cannot
 * be told apart, day first is taken, as everywhere else in this system.
 */
function instantFrom(date: string | null, time: string | null): string | null {
  if (!date) return null;
  const parts = date.trim().split(/[-/.]/).map(p => p.trim());
  if (parts.length !== 3) return null;
  const pad = (v: string) => v.padStart(2, '0');
  const iso = parts[0].length === 4
    ? `${parts[0]}-${pad(parts[1])}-${pad(parts[2])}`
    : Number(parts[1]) > 12
      ? `${parts[2]}-${pad(parts[0])}-${pad(parts[1])}`
      : `${parts[2]}-${pad(parts[1])}-${pad(parts[0])}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) return null;

  const clock = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(String(time ?? ''));
  if (!clock) return iso;
  let hour = Number(clock[1]) % 12;
  if (/pm/i.test(clock[3] ?? '')) hour += 12;
  return `${iso} ${String(hour).padStart(2, '0')}:${clock[2]}`;
}

/**
 * The patient, from the page and the transmission together.
 *
 * The specimen date is the analyser's own run time where it sent one, so the
 * age is the age at the sample rather than the age today.
 *
 * Details a person entered by hand for this transmission — in the panel, or
 * under Result Reports — are kept with it and come first, so a correction made
 * once holds for every later fill and print of the same result.
 */
function patientFor(body: any, transmission: { id?: number; demographics: any; instrumentRunAt?: string | null; receivedAt?: string | null } | null): PatientContext {
  const kept = transmission?.id ? keptDetails(getDb(), transmission.id) : null;
  return patientFrom({
    lis: demographicsFrom(body),
    analyser: transmission ? {
      patientId: transmission.demographics?.patientId ?? null,
      patientName: transmission.demographics?.patientName ?? null,
      sex: transmission.demographics?.sex ?? null,
      birthDate: transmission.demographics?.birthDate ?? null,
      age: transmission.demographics?.age ?? null,
    } : null,
    manual: manualFrom(kept, (body?.manualDemographics ?? null) as DemographicInput | null),
    /*
     * When the sample was DRAWN, in preference to when it was run.
     *
     * The page's Sample Details table states the collection date and time;
     * the analyser states when it got to the tube. They are usually the same
     * day and, when they are not, the age belongs to the day of the draw.
     */
    specimenDate: instantFrom(specimenFrom(body).collectionDate, specimenFrom(body).collectionTime)
      ?? transmission?.instrumentRunAt ?? transmission?.receivedAt ?? null,
  });
}

/**
 * The parameters this specimen carries that nobody measured.
 *
 * Run before the fill is planned, and the results are then added to the
 * transmission's own readings — so a calculated parameter is matched to its
 * box, converted to the box's unit and written at its reporting precision by
 * exactly the same code as a measured one. There is no second path for a
 * calculated result to be wrong in.
 */
function derive(transmission: any, patient: PatientContext, body: any): CalculationOutcome {
  const manual: Record<string, number> = {};
  for (const [name, raw] of Object.entries((body?.manualInputs ?? {}) as Record<string, unknown>)) {
    const value = Number(raw);
    if (Number.isFinite(value)) manual[String(name).slice(0, 40)] = value;
  }
  // Whatever the analyser measured is never calculated a second time.
  const measured = new Set<string>();
  for (const reading of transmission?.readings ?? []) {
    const key = analyteKey(reading.analyte ?? reading.code ?? '');
    if (key) measured.add(key);
  }
  /*
   * Readings a person has looked at and accepted despite being outside the
   * laboratory's limits. Each token carries the value, so an agreement is
   * about this specimen's figure and not about the parameter in general.
   */
  const confirmedExtremes = Array.isArray(body?.confirmedExtremes)
    ? body.confirmedExtremes.map((t: unknown) => String(t).slice(0, 80)).slice(0, 20)
    : [];
  try {
    return calculate({
      formulas: allFormulas(),
      readings: transmission?.readings ?? [],
      patient,
      manual,
      measured,
      confirmedExtremes,
    });
  } catch {
    return { results: [], pending: [] };
  }
}

/** A calculated result, in the shape the planner already understands. */
function asReadings(outcome: CalculationOutcome) {
  return outcome.results.map(result => ({
    code: result.analyte,
    analyte: result.analyte,
    value: result.unroundedValue,
    unit: result.unit,
    flag: null,
    referenceRange: null,
    altUnit: null,
    altFactor: null,
    calculated: true,
    formulaKey: result.formulaKey,
  }));
}

function candidatesFrom(body: any): IdentifierCandidate[] {
  const out: IdentifierCandidate[] = [];
  const detected = tidyDetectedIdentifiers(body?.detectedIdentifiers);
  for (const identifier of detected) {
    out.push({ kind: identifier.kind, label: identifier.label, value: identifier.value, source: identifier.source, confidence: identifier.confidence });
  }
  const keyed = (body?.identifiers ?? {}) as Record<string, unknown>;
  for (const [kind, value] of Object.entries(keyed)) {
    const text = String(value ?? '').trim();
    if (!text) continue;
    if (out.some(candidate => candidate.value === text)) continue;
    // `qc_lot` is what an adapter's configuration calls it; `control` is what a
    // scan of a page calls it. They are the same identifier, and a control run
    // is filed against it — so it is carried as itself rather than flattened
    // into a sample number.
    out.push({ kind: kind === 'qc_lot' ? 'control' : kind, label: IDENTIFIER_KIND_LABELS[kind as keyof typeof IDENTIFIER_KIND_LABELS] ?? kind, value: text, source: 'adapter', confidence: 80 });
  }
  return orderCandidates(out);
}

/**
 * Ask the mother for the samples this page is about.
 *
 * Does nothing at all on a host that is not a child, which is every host
 * until somebody arranges otherwise.
 */
async function askTheMother(adapter: AdapterRow, candidates: IdentifierCandidate[]): Promise<void> {
  try {
    await pullFromMother(getDb, candidates.map(candidate => candidate.value), {
      lookbackHours: Number(adapter.lookback_hours) || DEFAULT_LOOKBACK_HOURS,
      kind: adapter.message_kind,
      normaliser: String(adapter.normaliser),
      matchLotNumber: adapter.message_kind === 'control' || adapter.message_kind === 'any',
    });
  } catch { /* the page fills from what this host holds */ }
}

/**
 * Try each identifier the page carries until one is recognised.
 *
 * The verdict returned is the FIRST that verified; if none did, the verdict of
 * the most authoritative candidate is returned instead, so the bench is told
 * about the sample barcode that is not on the record rather than about an
 * insurance number nobody expected to find.
 */
/** The transmission the person chose in the panel, where it still matches; else the first. */
function chosenOf<T extends { id: number }>(transmissions: T[], body: any): T | null {
  const requested = Number(body?.messageId ?? 0);
  return (requested ? transmissions.find(t => t.id === requested) : undefined) ?? transmissions[0] ?? null;
}

function verifyCandidates(db: any, adapter: AdapterRow, candidates: IdentifierCandidate[]) {
  const tried: Array<{ kind: string; label: string; value: string; status: string }> = [];
  let fallback: { verdict: ReturnType<typeof verifyIdentifier>; candidate: IdentifierCandidate } | null = null;
  const patient = candidates.find(candidate => candidate.kind === 'patient')?.value ?? null;

  /*
   * When the control lot counts as an identifier.
   *
   * On a control form — an adapter that reads control transmissions — the lot
   * the laboratory registered is what a run is filed against. On a patient form
   * it is not: a "Lot No" printed there is the reagent's, and letting it match
   * would be filling a patient's result from a control run.
   */
  const controlForm = adapter.message_kind === 'control' || adapter.message_kind === 'any';

  /*
   * Everything the page showed, for the second opinion.
   *
   * Not for matching — the candidate being tried does that — but so a name or
   * a barcode sitting in some other box can confirm the sample is the one
   * this form is about. Which box each came out of is deliberately ignored.
   */
  const everything = candidates.map(c => c.value);

  for (const candidate of candidates.slice(0, 8)) {
    const verdict = verifyIdentifier(db, {
      identifier: candidate.value,
      normaliser: adapter.normaliser as IdentifierNormaliser,
      lookbackHours: Number(adapter.lookback_hours) || DEFAULT_LOOKBACK_HOURS,
      messageKind: adapter.message_kind,
      matchLotNumber: controlForm && (candidate.kind === 'control' || candidate.kind === 'sample'),
      // A patient identifier is corroboration, never the thing matched on, so
      // it is not held against itself.
      patientIdentifier: candidate.kind === 'patient' ? null : patient,
      otherValues: everything.filter(value => value !== candidate.value),
    });
    tried.push({ kind: candidate.kind, label: candidate.label, value: candidate.value, status: verdict.status });
    if (statusAllowsFill(verdict.status) || verdict.status === 'blocked') return { verdict, candidate, tried };
    if (!fallback && candidate.kind !== 'patient') fallback = { verdict, candidate };
  }

  if (fallback) return { verdict: fallback.verdict, candidate: fallback.candidate, tried };
  const first = candidates[0];
  if (!first) {
    return {
      verdict: verifyIdentifier(db, {
        identifier: '', normaliser: adapter.normaliser as IdentifierNormaliser,
        lookbackHours: Number(adapter.lookback_hours) || DEFAULT_LOOKBACK_HOURS,
        messageKind: adapter.message_kind, matchLotNumber: controlForm,
      }),
      candidate: null as IdentifierCandidate | null,
      tried,
    };
  }
  return {
    verdict: verifyIdentifier(db, {
      identifier: first.value, normaliser: adapter.normaliser as IdentifierNormaliser,
      lookbackHours: Number(adapter.lookback_hours) || DEFAULT_LOOKBACK_HOURS,
      messageKind: adapter.message_kind, matchLotNumber: controlForm,
    }),
    candidate: first,
    tried,
  };
}

export function resultFillerRoutes() {
  const router = Router();

  // The adapters that ship with the extension are put on the record once, so
  // the register is never empty on a laboratory's first visit.
  try { seedAdapters(getDb()); } catch { /* a cold database seeds on the next call */ }

  /*
   * There is no enrolment endpoint, and no endpoint a browser may reach
   * before it is known. A browser is recorded the first time a signed-in
   * person uses it; the account is what authorises anything.
   */

  /* Everything here needs a person. */
  router.use(requireAuth);

  /* ======================================================================
     The vocabulary the settings screens read from
     ====================================================================== */
  router.get('/reference', requirePermission(F, 'view'), (_req, res) => {
    res.json({
      platforms: FILLER_PLATFORMS.map(key => ({ key, label: FILLER_PLATFORM_LABELS[key] })),
      urlMatchModes: URL_MATCH_MODES.map(key => ({ key, label: URL_MATCH_MODE_LABELS[key] })),
      identifierKinds: IDENTIFIER_KINDS.map(key => ({ key, label: IDENTIFIER_KIND_LABELS[key] })),
      normalisers: IDENTIFIER_NORMALISERS.map(key => ({ key, label: IDENTIFIER_NORMALISER_LABELS[key] })),
      overwritePolicies: OVERWRITE_POLICIES.map(key => ({ key, label: OVERWRITE_POLICY_LABELS[key] })),
      selectorKinds: SELECTOR_KINDS.map(key => ({ key, label: SELECTOR_KIND_LABELS[key], hint: SELECTOR_KIND_HINTS[key] })),
      verifyStatuses: VERIFY_STATUS_LABELS,
      fillStates: FILL_STATE_LABELS,
      defaultLookbackHours: DEFAULT_LOOKBACK_HOURS,
    });
  });

  /* ======================================================================
     The extension's own surface
     ====================================================================== */

  /**
   * Which form is this, and what are the rules for it?
   *
   * The whole active register is returned rather than the server guessing from
   * a URL, because the extension must also check that the form's own marker is
   * on the page before claiming to recognise it. A URL alone is not a form.
   */
  router.get('/context', requirePermission(F, 'view'), requireDevice, (req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM rf_adapters WHERE is_active = 1 ORDER BY platform, name').all() as AdapterRow[];
    const url = String(req.query.url ?? '');
    res.json({
      user: { id: req.user!.id, username: req.user!.username },
      device: { code: req.fillerDevice?.device_code, label: req.fillerDevice?.label },
      adapters: rows.map(row => ({
        ...publicAdapter(row, adapterFields(db, row.id)),
        /*
         * Where this form has held each patient detail before.
         *
         * Sent with the form itself because the extension fetches this once
         * and keeps it: recalling what was learned costs no extra request,
         * and a remembered place is tried before the shape search rather
         * than instead of it.
         */
        memory: recallPageMemory(getDb, row.id),
      })),
      matched: url ? rows.filter(row => urlMatches(row.url_pattern, row.url_match_mode as any, url)).map(row => row.adapter_code) : [],
      mayConfigure: true,
      // How the panel should look, as an administrator set it. Sent with the
      // forms because it arrives on the same call and changes as rarely.
      display: currentFillerDisplay(getDb),
      /*
       * The version of the extension this host holds.
       *
       * A side-loaded extension does not update itself, so the browser has
       * no way of knowing it is behind unless it is told. Sent on a call the
       * extension already makes.
       */
      extensionVersion: packagedExtensionVersion(),
      /*
       * How to read a page, sent rather than built into the extension.
       *
       * The rules for recognising an identifier are the same rules the API
       * verifies against; shipping them as data means the page and the server
       * cannot come to disagree about what a sample barcode looks like, and a
       * laboratory with an unusual one is served by a release of SECHLIMS
       * rather than a reinstall on every bench.
       */
      detection: {
        identifierRules: IDENTIFIER_LABEL_RULES.map(rule => ({
          kind: rule.kind, weight: rule.weight, patterns: rule.patterns.map(pattern => pattern.source),
        })),
        shapes: IDENTIFIER_SHAPES.map(shape => ({
          kind: shape.kind, weight: shape.weight, pattern: shape.shape.source, description: shape.description,
        })),
      },
    });
  });

  /**
   * Does SECHLIMS know this identifier, and what did the analyser say about it?
   *
   * The verdict comes back whatever it is. A refusal is as useful an answer as
   * a match — more so, because it is the one the person needs to see before
   * they type anything in by hand.
   */
  router.post('/verify', requirePermission(F, 'view'), requireDevice, async (req, res) => {
    const db = getDb();
    const adapter = db.prepare('SELECT * FROM rf_adapters WHERE adapter_code = ? AND is_active = 1')
      .get(String(req.body?.adapterCode ?? '')) as AdapterRow | undefined;
    if (!adapter) return res.status(404).json({ error: 'No active form adapter matches this page.' });

    const candidates = candidatesFrom(req.body);
    /*
     * A unit with two analysers has two hosts. This one asks the mother for
     * anything it does not hold, and keeps what comes back — so everything
     * below runs against the local database exactly as it always has, and a
     * result from the other machine is matched, converted and written by the
     * same code as one from this machine's own analyser.
     *
     * A mother who does not answer costs a few seconds and nothing else.
     */
    await askTheMother(adapter, candidates);
    const { verdict, candidate, tried } = verifyCandidates(db, adapter, candidates);
    const fields = tidyDetectedFields(req.body?.detectedFields);
    const identifiers = tidyDetectedIdentifiers(req.body?.detectedIdentifiers);

    /*
     * What this scan learned about reading this form.
     *
     * Recorded here because the extension is already making this request:
     * learning costs the bench nothing — no click, no wait, no question —
     * which is the only way it was ever going to be acceptable on a panel
     * that exists for being fast.
     */
    try {
      rememberPage(getDb, adapter.id, (req.body?.demographicsTrace ?? []) as Observation[]);
    } catch { /* a page that cannot teach us anything still fills */ }

    // The transmission the person chose in the panel, where they chose one.
    const chosen = chosenOf(verdict.transmissions, req.body);
    const patient = patientFor(req.body, chosen);

    res.json({
      status: verdict.status,
      label: VERIFY_STATUS_LABELS[verdict.status],
      summary: verdict.summary,
      warnings: verdict.warnings,
      formIdentifier: verdict.formIdentifier,
      recordIdentifier: verdict.recordIdentifier,
      agreement: verdict.agreement,
      mayFill: statusAllowsFill(verdict.status),
      // Which of the page's identifiers the answer is about, so the bench can
      // see that the barcode was used and the folder number was only checked.
      matchedOn: candidate ? { kind: candidate.kind, label: candidate.label, value: candidate.value, source: candidate.source } : null,
      // What else agreed, and whether anything did. The panel shows the count;
      // the record keeps the detail.
      markers: verdict.markers,
      corroborated: verdict.corroborated,
      // The patient, from the page and the transmission together, so the
      // panel can show what is known and what a calculation would still need.
      patient,
      // What would be worked out from this transmission, and what any of it
      // is still waiting for, so the bench can supply it before filling.
      ...(() => {
        if (!chosen) return { calculated: [], pendingCalculations: [] };
        const outcome = derive(chosen, patient, req.body);
        return {
          calculated: outcome.results.map(r => ({ analyte: r.analyte, value: r.value, unit: r.unit, formulaKey: r.formulaKey })),
          pendingCalculations: outcome.pending,
        };
      })(),
      // Whether the panel's print button prints for this person. Printing is
      // the reports' permission, not the filler's.
      mayPrint: resolvePermission(req.user!.id, 'analyser_middleware.reports', 'print').allowed,
      // The details a report is not printed without that nobody holds yet,
      // asked for when Print is pressed. A control run has no patient.
      printNeeds: chosen && chosen.kind !== 'control' ? missingDetails(patient) : [],
      tried,
      scan: {
        identifiers,
        fields: fields.length,
        recognised: fields.filter(field => canonicalAnalyte(field.label)).length,
        summary: describeScan(identifiers, fields),
      },
      adapter: { code: adapter.adapter_code, name: adapter.name, overwritePolicy: adapter.overwrite_policy, autoDetect: Number(adapter.auto_detect ?? 1) === 1 },
      transmissions: verdict.transmissions.slice(0, 6).map(t => ({
        id: t.id,
        sampleId: t.sampleId,
        receivedAt: t.receivedAt,
        runAt: t.instrumentRunAt,
        analyser: t.linkName ?? t.equipmentName ?? t.instrumentName,
        kind: t.kind,
        results: t.readings.length,
        priorFills: t.priorFills,
        patient: t.demographics.patientName,
        patientId: t.demographics.patientId,
        readings: t.readings.map(r => ({ code: r.code, analyte: r.analyte, value: r.value, unit: r.unit, flag: r.flag })),
      })),
    });
  });

  /**
   * Keep a patient detail typed into the panel.
   *
   * Where nobody holds a patient's age or sex, the panel asks for it, and a
   * person may correct one that is wrong. What they type is kept with the
   * transmission exactly as a detail entered under Result Reports is, so the
   * next fill and every print use it, and the audit trail records who entered
   * it. Only the fields sent change; a field sent empty is no longer held by
   * hand. The identifier is verified again, and the detail is kept only
   * against a transmission that still matches the form.
   */
  router.post('/patient', requirePermission(F, 'view'), requireDevice, (req, res) => {
    const db = getDb();
    const adapter = db.prepare('SELECT * FROM rf_adapters WHERE adapter_code = ? AND is_active = 1')
      .get(String(req.body?.adapterCode ?? '')) as AdapterRow | undefined;
    if (!adapter) return res.status(404).json({ error: 'No active form adapter matches this page.' });

    const { verdict } = verifyCandidates(db, adapter, candidatesFrom(req.body));
    if (!statusAllowsFill(verdict.status)) return res.status(409).json({ error: verdict.summary, status: verdict.status });
    const requested = Number(req.body?.messageId ?? 0);
    const chosen = requested ? verdict.transmissions.find(t => t.id === requested) : undefined;
    if (!chosen) return res.status(409).json({ error: 'That transmission no longer matches the identifier on this form.' });
    if (chosen.kind === 'control') return res.status(409).json({ error: 'A control run has no patient.' });

    const kept = keptDetails(db, chosen.id);
    const sent = (req.body?.details ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = {};
    for (const field of ['patientId', 'patientName', 'sex', 'birthDate', 'age'] as const) {
      merged[field] = Object.prototype.hasOwnProperty.call(sent, field) ? sent[field] : kept?.[field] ?? null;
    }
    const checked = detailsPayload(merged);
    if ('error' in checked) return res.status(400).json({ error: checked.error });

    const { before, after } = saveKeptDetails(db, chosen.id, checked.details, req.user!.id);
    audit(req, {
      action: 'update', entity: 'rf_report_patients', entityId: chosen.id,
      oldValue: before ? { ...before, enteredBy: undefined, enteredAt: undefined } : null,
      newValue: after ? { ...after, enteredBy: undefined, enteredAt: undefined, from: 'result filler' } : null,
    });
    res.json({ ok: true, kept: after });
  });

  /**
   * The boxes to fill.
   *
   * Verification is done again here rather than trusting what the extension
   * reports: the browser is where a person works, not where a safety check
   * belongs. A plan is issued only for a transmission that still matches the
   * identifier on the form at the moment the button is pressed.
   */
  router.post('/populate', requirePermission(F, 'view'), requireDevice, async (req, res) => {
    const db = getDb();
    const adapter = db.prepare('SELECT * FROM rf_adapters WHERE adapter_code = ? AND is_active = 1')
      .get(String(req.body?.adapterCode ?? '')) as AdapterRow | undefined;
    if (!adapter) return res.status(404).json({ error: 'No active form adapter matches this page.' });

    // Verification is done again here rather than trusting what the extension
    // reports: the browser is where a person works, not where a safety check
    // belongs. A plan is issued only for a transmission that still matches an
    // identifier on the form at the moment the button is pressed.
    const candidates = candidatesFrom(req.body);
    // The same ask as on verify. Pressing the button is a second check, and a
    // check that could not see the other machine's results would refuse a
    // fill that verify had just allowed.
    await askTheMother(adapter, candidates);
    const { verdict, candidate } = verifyCandidates(db, adapter, candidates);
    if (!statusAllowsFill(verdict.status)) {
      return res.status(409).json({ error: verdict.summary, status: verdict.status });
    }
    if ((verdict.status === 'near_match' || verdict.status === 'already_entered') && !req.body?.confirmed) {
      return res.status(409).json({ error: verdict.summary, status: verdict.status, needsConfirmation: true });
    }

    const requested = Number(req.body?.messageId ?? 0);
    const chosen = requested ? verdict.transmissions.find(t => t.id === requested) : verdict.transmissions[0];
    if (!chosen) {
      return res.status(409).json({ error: 'That transmission no longer matches the identifier on this form.', status: 'ambiguous' });
    }
    const transmission = transmissionById(db, chosen.id);
    if (!transmission) return res.status(404).json({ error: 'That transmission is no longer on the record.' });

    const mappings = adapterFields(db, adapter.id);
    const detectedFields = tidyDetectedFields(req.body?.detectedFields);
    const detectedIdentifiers = tidyDetectedIdentifiers(req.body?.detectedIdentifiers);
    const autoDetect = Number(adapter.auto_detect ?? 1) === 1 && detectedFields.length > 0;

    /*
     * Two ways a plan is built, and the page decides which.
     *
     * A page the extension could READ hands back the parameters it is asking
     * for, each with the label printed beside it, and the readings are matched
     * to those labels. A page it could not read falls back to the selectors an
     * administrator configured. The first needs nothing configured; the second
     * still works where a form gives nothing to read.
     */
    let payload: Record<string, unknown>;
    let offered = 0;
    let unmatched: unknown[] = [];

    /*
     * The patient, then the parameters nobody measured, then the plan.
     *
     * The order matters: a calculated parameter joins the transmission's own
     * readings before anything is matched, so it reaches its box by the same
     * route a measured one does and is converted and rounded the same way.
     */
    const patient = patientFor(req.body, transmission);
    const derived = derive(transmission, patient, req.body);
    const withDerived = { ...transmission, readings: [...transmission.readings, ...asReadings(derived)] };

    if (autoDetect) {
      const plan = planFromScan(withDerived, detectedFields, {
        fields: mappings,
        aliases: aliasIndex(db, adapter.id),
        threshold: bounded(req.body?.threshold, MATCH_FILL_THRESHOLD, 55, 100),
      });
      if (!plan.assignments.length) {
        return res.status(409).json({
          error: plan.unitReview.length
            ? `${plan.unitReview.length} field(s) on this form expect a different unit from the one the analyser sent, so nothing has been filled. Correct the unit on the form, or the mapping, and check again.`
            : plan.unmatched.length
              ? `None of the ${plan.unmatched.length} parameter(s) in this transmission matches a field on this form. Add a mapping, or an alias, under Result Filler.`
              : 'This transmission carries no value this form can take.',
          status: 'no_results',
          unitReview: plan.unitReview,
          unmatched: plan.unmatched,
          unfilled: plan.unfilled,
          suggestions: plan.suggestions,
        });
      }
      offered = plan.assignments.length;
      unmatched = plan.unmatched;
      payload = {
        mode: 'detected',
        assignments: plan.assignments,
        // What was worked out rather than measured, with the equation and the
        // inputs behind each, and what is still waiting for something.
        calculated: derived.results,
        pendingCalculations: derived.pending,
        patient,
        // Held back because the form's unit contradicts the analyser's, with
        // the reason — so a box left alone is as visible as one that filled.
        unitReview: plan.unitReview,
        // Filled, but with no unit stated on one side to check against.
        unitUnverified: plan.unitUnverified,
        unmatched: plan.unmatched,
        unfilled: plan.unfilled,
        suggestions: plan.suggestions,
        overwritePolicy: adapter.overwrite_policy,
      };
    } else {
      const plan = buildPlan(adapter, mappings, withDerived);
      if (!plan.fields.length) {
        return res.status(409).json({ error: 'Nothing in this transmission maps to a field on this form. Check the field mappings for this adapter.', status: 'no_results' });
      }
      offered = plan.fields.length;
      unmatched = plan.unmatched;
      payload = { mode: 'configured', ...plan, calculated: derived.results, pendingCalculations: derived.pending, patient };
    }

    const fillUid = uuid();
    const inserted = db.prepare(`INSERT INTO rf_fills
        (fill_uid, device_id, user_id, adapter_id, instrument_message_id, mw_message_id, identifier, identifier_kind,
         identifier_agreement, verify_status, page_url, page_title, state, fields_offered, unmatched)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?)`)
      .run(fillUid, req.fillerDevice?.id ?? null, req.user!.id, adapter.id, transmission.id, transmission.mwMessageId,
        verdict.formIdentifier, candidate?.kind ?? 'sample', verdict.agreement, verdict.status,
        text(req.body?.url, 500), text(req.body?.title, 200), offered, JSON.stringify(unmatched));

    // What the page showed and what it was matched against, kept beside the
    // fill so "why did it put that number there" has an answer later.
    try {
      db.prepare(`INSERT INTO rf_scan_records (fill_id, identifiers, fields, assignments)
          VALUES (?, ?, ?, ?)`)
        .run(Number(inserted.lastInsertRowid), JSON.stringify(detectedIdentifiers),
          JSON.stringify(detectedFields.map(field => ({ index: field.index, label: field.label, unit: field.unit }))),
          JSON.stringify(payload.assignments ?? payload.fields ?? []));
    } catch { /* the fill is the record; the scan is the explanation */ }

    audit(req, {
      action: 'populate', entity: 'rf_fills', entityId: fillUid,
      newValue: { adapter: adapter.adapter_code, sample: verdict.formIdentifier, message: transmission.id, fields: offered, mode: payload.mode },
    });

    res.json({
      fillUid,
      adapter: { code: adapter.adapter_code, name: adapter.name },
      matchedOn: candidate ? { kind: candidate.kind, label: candidate.label, value: candidate.value } : null,
      transmission: {
        id: transmission.id, sampleId: transmission.sampleId, receivedAt: transmission.receivedAt,
        analyser: transmission.linkName ?? transmission.equipmentName,
        patient: transmission.demographics.patientName,
      },
      ...payload,
    });
  });

  /** What the form actually took. Closes the fill, and is how a repeat is seen. */
  router.post('/outcome', requirePermission(F, 'view'), requireDevice, (req, res) => {
    const db = getDb();
    const fill = db.prepare('SELECT * FROM rf_fills WHERE fill_uid = ?').get(String(req.body?.fillUid ?? '')) as any;
    if (!fill) return res.status(404).json({ error: 'That fill is not on the record.' });
    if (fill.state !== 'issued') return res.json({ ok: true, note: 'Already reported.' });

    const filled = bounded(req.body?.filled, 0, 0, 9_999);
    const skipped = bounded(req.body?.skipped, 0, 0, 9_999);
    const overwritten = bounded(req.body?.overwritten, 0, 0, 9_999);
    const failures = Array.isArray(req.body?.failures) ? req.body.failures.slice(0, 60).map((f: unknown) => String(f).slice(0, 200)) : [];
    const offered = Number(fill.fields_offered ?? 0);
    const state = req.body?.abandoned ? 'abandoned'
      : filled === 0 ? 'failed'
      : filled < offered ? 'partial' : 'applied';

    db.prepare(`UPDATE rf_fills SET state = ?, fields_filled = ?, fields_skipped = ?, fields_overwritten = ?,
        detail = ?, reported_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(state, filled, skipped, overwritten, failures.length ? JSON.stringify(failures) : null, fill.id);
    if (fill.device_id && (state === 'applied' || state === 'partial')) {
      db.prepare('UPDATE rf_devices SET fills = fills + 1 WHERE id = ?').run(fill.device_id);
    }

    audit(req, { action: 'populate_outcome', entity: 'rf_fills', entityId: fill.fill_uid, newValue: { state, filled, skipped, overwritten } });
    res.json({ ok: true, state, note: FILL_STATE_LABELS[state as keyof typeof FILL_STATE_LABELS] });
  });

  /**
   * A form adapter drafted from a page the administrator pointed at.
   *
   * Saved INACTIVE, always. What the extension captured is a starting point
   * somebody reviews, not a form the next person at the bench is filled from.
   */
  router.post('/captured', requirePermission(F, 'edit'), requireDevice, (req, res) => {
    const db = getDb();
    const name = text(req.body?.name, 120) ?? 'Captured form';
    const url = text(req.body?.url, 500) ?? '';
    if (!url) return res.status(400).json({ error: 'The capture carried no page address.' });

    const code = `CAP-${String(Date.now()).slice(-6)}`;
    const identifiers = Array.isArray(req.body?.identifiers)
      ? req.body.identifiers.slice(0, 6).map((i: any) => ({
        kind: oneOf(i?.kind, IDENTIFIER_KINDS, 'sample'),
        selectorKind: oneOf(i?.selectorKind, SELECTOR_KINDS, 'css'),
        selector: text(i?.selector, 300) ?? '',
        primary: Boolean(i?.primary),
      })).filter((i: any) => i.selector)
      : [];

    const inserted = db.prepare(`INSERT INTO rf_adapters
        (adapter_code, name, platform, description, url_pattern, url_match_mode, form_selector, identifiers,
         normaliser, overwrite_policy, lookback_hours, message_kind, match_by_label, row_container,
         is_builtin, is_active, notes, created_by)
        VALUES (?, ?, ?, ?, ?, 'contains', ?, ?, 'alnum', 'never', ?, 'patient', 1, ?, 0, 0, ?, ?)`)
      .run(code, name, oneOf(req.body?.platform, FILLER_PLATFORMS, 'other'),
        text(req.body?.description, 400), text(req.body?.urlPattern, 300) ?? url.split('?')[0],
        text(req.body?.formSelector, 300), JSON.stringify(identifiers), DEFAULT_LOOKBACK_HOURS,
        text(req.body?.rowContainer, 300), `Captured from ${url} on ${new Date().toISOString().slice(0, 10)}.`, req.user!.id);

    const adapterId = Number(inserted.lastInsertRowid);
    const fields = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 300) : [];
    const insertField = db.prepare(`INSERT OR IGNORE INTO rf_fields
        (adapter_id, source_code, analyte, selector_kind, selector, unit, is_required, sort_order, note)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`);
    fields.forEach((field: any, index: number) => {
      const sourceCode = text(field?.sourceCode ?? field?.analyte, 80);
      const selector = text(field?.selector, 300);
      if (!sourceCode || !selector) return;
      insertField.run(adapterId, sourceCode, text(field?.analyte, 120), oneOf(field?.selectorKind, SELECTOR_KINDS, 'css'),
        selector, text(field?.unit, 40), index, text(field?.note, 200));
    });

    audit(req, { action: 'create', entity: 'rf_adapters', entityId: adapterId, newValue: { code, name, captured: true, fields: fields.length } });
    res.status(201).json({
      id: adapterId, adapterCode: code,
      note: 'Saved as an inactive draft. Review its fields in Transmission & Middleware → Result Filler before enabling it.',
    });
  });

  /* ======================================================================
     Administration
     ====================================================================== */
  router.get('/overview', requirePermission(F, 'view'), (_req, res) => {
    const db = getDb();
    const count = (sql: string, ...args: any[]) => Number((db.prepare(sql).get(...args) as any)?.n ?? 0);
    res.json({
      adapters: count('SELECT COUNT(*) AS n FROM rf_adapters'),
      adaptersActive: count('SELECT COUNT(*) AS n FROM rf_adapters WHERE is_active = 1'),
      devices: count("SELECT COUNT(*) AS n FROM rf_devices WHERE state = 'enrolled'"),
      devicesPending: count("SELECT COUNT(*) AS n FROM rf_devices WHERE state = 'pending'"),
      fillsToday: count("SELECT COUNT(*) AS n FROM rf_fills WHERE date(issued_at) = date('now')"),
      fieldsToday: count("SELECT COALESCE(SUM(fields_filled), 0) AS n FROM rf_fills WHERE date(issued_at) = date('now')"),
      failures: count("SELECT COUNT(*) AS n FROM rf_fills WHERE state IN ('failed','partial') AND issued_at >= datetime('now', '-7 days')"),
      lastFillAt: (db.prepare('SELECT MAX(issued_at) AS at FROM rf_fills').get() as any)?.at ?? null,
    });
  });

  /* ==========================================================================
     How this laboratory writes its numbers
     --------------------------------------------------------------------------
     A patient number is three letters and four digits here and something else
     elsewhere, so the shapes are settings rather than assumptions. They decide
     only what a value is RECOGNISED as; nothing is ever discarded for failing
     to match, because the analyser was given what it was given.
     ======================================================================== */
  router.get('/identity-rules', requirePermission(F, 'view'), (_req, res) => {
    res.json({
      rules: currentIdentityRules(),
      defaults: DEFAULT_IDENTITY_RULES,
      labels: IDENTITY_RULE_LABELS,
      hints: IDENTITY_RULE_HINTS,
      // Identifiers actually received lately, so an administrator can see at a
      // glance whether a pattern they are about to save fits their own data.
      examples: recentIdentifiers(getDb()),
    });
  });

  router.put('/identity-rules', requirePermission(F, 'edit'), (req, res) => {
    const examples = recentIdentifiers(getDb());
    const patientId = String(req.body?.patientId ?? '');
    const barcode = String(req.body?.barcode ?? '');

    const patientCheck = checkPattern(patientId, examples.filter(v => /[A-Za-z]/.test(v) && /\d/.test(v)));
    if (!patientCheck.ok) return res.status(400).json({ error: `${IDENTITY_RULE_LABELS.patientId}: ${patientCheck.note}` });
    const barcodeCheck = checkPattern(barcode, examples.filter(v => /^\d+$/.test(v)));
    if (!barcodeCheck.ok) return res.status(400).json({ error: `${IDENTITY_RULE_LABELS.barcode}: ${barcodeCheck.note}` });

    res.json({ rules: saveIdentityRules(getDb, { patientId, barcode }) });
  });

  /* ==========================================================================
     Reporting precision
     --------------------------------------------------------------------------
     How many decimal places each parameter is written to. The built-in
     convention applies unless the laboratory overrides it.
     ======================================================================== */
  /* ==========================================================================
     Display
     --------------------------------------------------------------------------
     How the Result Filler's panel looks on a bench computer. Set here and
     nowhere else: the panel fills results and is not a settings screen.
     ======================================================================== */
  router.get('/display', requirePermission(F, 'view'), (_req, res) => {
    res.json({ display: currentFillerDisplay(getDb), defaults: DEFAULT_FILLER_DISPLAY });
  });

  router.put('/display', requirePermission(F, 'edit'), (req, res) => {
    try { res.json({ display: saveFillerDisplay(getDb, (req.body ?? {}) as any) }); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.get('/reporting-precision', requirePermission(F, 'view'), (_req, res) => {
    /*
     * The parameters this laboratory has actually received, each with the
     * precision that would be applied, so an administrator sees the effect
     * rather than a table of rules in the abstract.
     */
    type Row = { analyte: string; unit: string | null; decimals: number | null; kind: 'measured' | 'calculated' };
    const index = new Map<string, Row>();
    const put = (analyte: string, unit: string | null, kind: Row['kind']) => {
      const name = String(analyte ?? '').trim();
      if (!name) return;
      const key = `${name.toUpperCase()}|${(unit ?? '').toUpperCase()}`;
      if (!index.has(key)) index.set(key, { analyte: name, unit, decimals: decimalsFor(name, unit), kind });
    };

    /*
     * Everything a laboratory could want to set the precision of: what the
     * analysers have actually sent, and what this system works out itself.
     * A calculated parameter was missing from this list, so the one place its
     * decimals could be changed did not offer it.
     */
    try {
      const rows = getDb().prepare(`SELECT parsed_values FROM instrument_messages
          WHERE COALESCE(parsed_values, '') != '' ORDER BY id DESC LIMIT 200`).all() as any[];
      for (const row of rows) {
        for (const value of json<any[]>(row.parsed_values, [])) {
          put(String(value?.analyte ?? value?.code ?? ''), value?.unit ? String(value.unit) : null, 'measured');
        }
      }
    } catch { /* the calculated ones below still list */ }
    try {
      for (const formula of allFormulas()) put(formula.name, formula.unit, 'calculated');
    } catch { /* the measured ones above still list */ }

    const seen = [...index.values()]
      .sort((a, b) => (a.kind === b.kind ? a.analyte.localeCompare(b.analyte) : a.kind === 'calculated' ? -1 : 1))
      .slice(0, 200);
    res.json({ overrides: currentPrecisionOverrides(), maxDecimals: MAX_DECIMALS, parameters: seen });
  });

  router.put('/reporting-precision', requirePermission(F, 'edit'), (req, res) => {
    try {
      res.json({ overrides: saveReportingPrecision(getDb, (req.body?.overrides ?? {}) as Record<string, unknown>) });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  /* ==========================================================================
     Calculated parameters
     --------------------------------------------------------------------------
     The formulae for parameters no analyser measures. Each declares the unit
     its equation was written for, so whatever unit a machine reports in, the
     equation is fed the number it expects.
     ======================================================================== */
  router.get('/formulas', requirePermission(F, 'view'), (_req, res) => {
    res.json({
      formulas: allFormulas().map(formula => ({ ...formula, builtIn: isBuiltIn(formula.key) })),
    });
  });

  router.put('/formulas/:key', requirePermission(F, 'edit'), (req, res) => {
    try {
      res.json({ formula: saveFormula({ ...(req.body ?? {}), key: String(req.params.key) }) });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.post('/formulas', requirePermission(F, 'edit'), (req, res) => {
    try {
      res.status(201).json({ formula: saveFormula((req.body ?? {}) as any) });
    } catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.delete('/formulas/:key', requirePermission(F, 'void_archive'), (req, res) => {
    try { removeFormula(String(req.params.key)); res.json({ ok: true }); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });

  router.post('/formulas/:key/restore', requirePermission(F, 'edit'), (req, res) => {
    const formula = restoreFormula(String(req.params.key));
    if (!formula) return res.status(404).json({ error: 'That is not one of the formulae this system ships with.' });
    res.json({ formula });
  });

  /** Try a formula against figures somebody types in, before it is saved. */
  router.post('/formulas/try', requirePermission(F, 'view'), (req, res) => {
    const draft = (req.body?.formula ?? {}) as any;
    const verdict = checkDraft(draft);
    if (!verdict.ok) return res.status(400).json({ error: verdict.error });
    const values: Record<string, number> = {};
    for (const [name, raw] of Object.entries((req.body?.values ?? {}) as Record<string, unknown>)) {
      const value = Number(raw);
      if (Number.isFinite(value)) values[String(name)] = value;
    }
    const outcome = evaluateFormula(String(draft.expression ?? ''), values);
    res.json(outcome.ok
      ? { ok: true, value: outcome.value, used: outcome.used }
      : { ok: false, error: outcome.error, missing: outcome.missing ?? [] });
  });

  router.get('/adapters', requirePermission(F, 'view'), (_req, res) => {
    const db = getDb();
    const rows = db.prepare(`SELECT a.*, (SELECT COUNT(*) FROM rf_fields f WHERE f.adapter_id = a.id) AS field_count,
          (SELECT COUNT(*) FROM rf_fills f WHERE f.adapter_id = a.id) AS fill_count
        FROM rf_adapters a ORDER BY a.is_active DESC, a.platform, a.name`).all() as any[];
    res.json(rows.map(row => ({ ...publicAdapter(row), fieldCount: Number(row.field_count ?? 0), fillCount: Number(row.fill_count ?? 0) })));
  });

  function adapterPayload(body: any) {
    return {
      name: text(body?.name, 120),
      platform: oneOf(body?.platform, FILLER_PLATFORMS, 'other'),
      description: text(body?.description, 500),
      urlPattern: text(body?.urlPattern, 300),
      urlMatchMode: oneOf(body?.urlMatchMode, URL_MATCH_MODES, 'glob'),
      formSelector: text(body?.formSelector, 300),
      identifiers: JSON.stringify(Array.isArray(body?.identifiers) ? body.identifiers.slice(0, 6).map((i: any) => ({
        kind: oneOf(i?.kind, IDENTIFIER_KINDS, 'sample'),
        selectorKind: oneOf(i?.selectorKind, SELECTOR_KINDS, 'css'),
        selector: text(i?.selector, 300) ?? '',
        primary: Boolean(i?.primary),
      })).filter((i: any) => i.selector) : []),
      normaliser: oneOf(body?.normaliser, IDENTIFIER_NORMALISERS, 'alnum'),
      overwritePolicy: oneOf(body?.overwritePolicy, OVERWRITE_POLICIES, 'confirm'),
      lookbackHours: bounded(body?.lookbackHours, DEFAULT_LOOKBACK_HOURS, 1, MAX_LOOKBACK_HOURS),
      messageKind: oneOf(body?.messageKind, ['patient', 'control', 'any'] as const, 'patient'),
      matchByLabel: body?.matchByLabel === false ? 0 : 1,
      rowContainer: text(body?.rowContainer, 300),
      rowLabelCell: bounded(body?.rowLabelCell, 1, 1, 20),
      rowValueCell: bounded(body?.rowValueCell, 0, 0, 20),
      isActive: body?.isActive === false ? 0 : 1,
      notes: text(body?.notes, 1_000),
    };
  }

  router.post('/adapters', requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const payload = adapterPayload(req.body);
    if (!payload.name) return res.status(400).json({ error: 'Give the form a name.' });
    if (!payload.urlPattern) return res.status(400).json({ error: 'Say which pages this form is on.' });

    const code = text(req.body?.adapterCode, 40) ?? `RFA-${String(Date.now()).slice(-6)}`;
    try {
      const inserted = db.prepare(`INSERT INTO rf_adapters
          (adapter_code, name, platform, description, url_pattern, url_match_mode, form_selector, identifiers,
           normaliser, overwrite_policy, lookback_hours, message_kind, match_by_label, row_container,
           row_label_cell, row_value_cell, is_builtin, is_active, notes, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(code.toUpperCase(), payload.name, payload.platform, payload.description, payload.urlPattern,
          payload.urlMatchMode, payload.formSelector, payload.identifiers, payload.normaliser,
          payload.overwritePolicy, payload.lookbackHours, payload.messageKind, payload.matchByLabel,
          payload.rowContainer, payload.rowLabelCell, payload.rowValueCell, payload.isActive, payload.notes, req.user!.id);
      const id = Number(inserted.lastInsertRowid);
      audit(req, { action: 'create', entity: 'rf_adapters', entityId: id, newValue: payload });
      res.status(201).json({ id, adapterCode: code.toUpperCase() });
    } catch (error) {
      res.status(400).json({ error: `That form could not be added: ${(error as Error).message}` });
    }
  });

  router.put('/adapters/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const before = db.prepare('SELECT * FROM rf_adapters WHERE id = ?').get(req.params.id) as AdapterRow | undefined;
    if (!before) return res.status(404).json({ error: 'That form adapter is not on the register.' });
    const payload = adapterPayload({ ...publicAdapter(before), ...req.body });
    if (!payload.name) return res.status(400).json({ error: 'Give the form a name.' });

    db.prepare(`UPDATE rf_adapters SET name = ?, platform = ?, description = ?, url_pattern = ?, url_match_mode = ?,
        form_selector = ?, identifiers = ?, normaliser = ?, overwrite_policy = ?, lookback_hours = ?, message_kind = ?,
        match_by_label = ?, row_container = ?, row_label_cell = ?, row_value_cell = ?, is_active = ?, notes = ?,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(payload.name, payload.platform, payload.description, payload.urlPattern, payload.urlMatchMode,
        payload.formSelector, payload.identifiers, payload.normaliser, payload.overwritePolicy, payload.lookbackHours,
        payload.messageKind, payload.matchByLabel, payload.rowContainer, payload.rowLabelCell, payload.rowValueCell,
        payload.isActive, payload.notes, req.user!.id, req.params.id);

    audit(req, { action: 'update', entity: 'rf_adapters', entityId: req.params.id, oldValue: { name: before.name, active: before.is_active }, newValue: payload });
    res.json({ ok: true });
  });

  router.delete('/adapters/:id', numericOnly, requirePermission(F, 'void_archive'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_adapters WHERE id = ?').get(req.params.id) as AdapterRow | undefined;
    if (!row) return res.status(404).json({ error: 'That form adapter is not on the register.' });
    const fills = Number((db.prepare('SELECT COUNT(*) AS n FROM rf_fills WHERE adapter_id = ?').get(row.id) as any)?.n ?? 0);
    // A form that has filled results is part of the record of those results.
    if (fills > 0) {
      db.prepare('UPDATE rf_adapters SET is_active = 0, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.user!.id, row.id);
      audit(req, { action: 'deactivate', entity: 'rf_adapters', entityId: row.id, oldValue: { name: row.name } });
      return res.json({ ok: true, note: `${row.name} has filled ${fills} form(s), so it was deactivated rather than deleted.` });
    }
    db.prepare('DELETE FROM rf_adapters WHERE id = ?').run(row.id);
    audit(req, { action: 'delete', entity: 'rf_adapters', entityId: row.id, oldValue: { name: row.name } });
    res.json({ ok: true });
  });

  router.get('/adapters/:id/fields', numericOnly, requirePermission(F, 'view'), (req, res) => {
    res.json(adapterFields(getDb(), Number(req.params.id)));
  });

  /** The whole mapping, replaced in one call: a half-saved field map fills wrong. */
  router.put('/adapters/:id/fields', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const adapter = db.prepare('SELECT * FROM rf_adapters WHERE id = ?').get(req.params.id) as AdapterRow | undefined;
    if (!adapter) return res.status(404).json({ error: 'That form adapter is not on the register.' });
    const rows = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 400) : [];

    const kept: any[] = [];
    for (const row of rows) {
      const sourceCode = text(row?.source_code ?? row?.sourceCode, 80);
      const selector = text(row?.selector, 300);
      if (!sourceCode || !selector) continue;
      kept.push({
        sourceCode,
        analyte: text(row?.analyte, 120),
        selectorKind: oneOf(row?.selector_kind ?? row?.selectorKind, SELECTOR_KINDS, 'row'),
        selector,
        unit: text(row?.unit, 40),
        decimals: row?.decimals == null || row?.decimals === '' ? null : bounded(row.decimals, 0, 0, 6),
        factor: row?.factor == null || row?.factor === '' ? null : Number(row.factor),
        offsetValue: row?.offset_value == null || row?.offset_value === '' ? null : Number(row.offset_value),
        valueMap: row?.value_map ? String(row.value_map).slice(0, 2_000) : null,
        required: (row?.is_required ?? row?.required) ? 1 : 0,
        note: text(row?.note, 200),
      });
    }

    const apply = db.transaction(() => {
      db.prepare('DELETE FROM rf_fields WHERE adapter_id = ?').run(adapter.id);
      const insert = db.prepare(`INSERT INTO rf_fields
          (adapter_id, source_code, analyte, selector_kind, selector, unit, decimals, factor, offset_value,
           value_map, is_required, is_active, sort_order, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
      kept.forEach((field, index) => {
        insert.run(adapter.id, field.sourceCode, field.analyte, field.selectorKind, field.selector, field.unit,
          field.decimals, field.factor, field.offsetValue, field.valueMap, field.required, index, field.note);
      });
    });
    try { apply(); } catch (error) { return res.status(400).json({ error: `The mapping could not be saved: ${(error as Error).message}` }); }

    audit(req, { action: 'update', entity: 'rf_fields', entityId: adapter.id, newValue: { adapter: adapter.adapter_code, fields: kept.length } });
    res.json({ ok: true, fields: kept.length });
  });

  /* ------------------------------------------------- the laboratory's names */

  /**
   * What this laboratory calls a parameter, beyond what the dictionary knows.
   *
   * The built-in names cover what these analysers emit and what LHIMS labels
   * its fields. The rest is local — a form that says "HB CONC", an analyser
   * that sends "SGPT" — and is taught here once rather than waiting for a new
   * extension to be built and distributed.
   */
  /* ========================================================================
     Results too extreme to calculate from
     ------------------------------------------------------------------------
     A urea:creatinine ratio divided by a creatinine of 8 umol/L is
     arithmetically fine and clinically meaningless. The laboratory says
     where that line is.
     ======================================================================= */
  router.get('/extreme-limits', requirePermission(F, 'view'), (_req, res) => {
    res.json(currentExtremeLimits());
  });

  router.put('/extreme-limits', requirePermission(F, 'edit'), (req, res) => {
    try {
      saveExtremeLimits(getDb, req.body?.limits ?? null);
      res.json(currentExtremeLimits());
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  /* ========================================================================
     What the filler has learned about reading a form
     ======================================================================= */

  /** Everything remembered about one form, for the page that shows it. */
  router.get('/forms/:id/memory', numericOnly, requirePermission(F, 'view'), (req, res) => {
    res.json({ memory: recallPageMemory(getDb, Number(req.params.id)) });
  });

  /**
   * Correct what the filler reads for one detail on one form.
   *
   * A place supplied here is marked taught: it outranks every place found by
   * searching, and it is never retired by the arithmetic that retires one
   * that has stopped working. Somebody said so.
   */
  router.post('/forms/:id/memory', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const adapterId = Number(req.params.id);
    const field = String(req.body?.field ?? '').trim();
    const locator = String(req.body?.locator ?? '').trim();
    if (!field || !locator) return res.status(400).json({ error: 'A field and where to find it are both needed.' });
    const written = rememberPage(getDb, adapterId, [{
      field, locator, strategy: 'taught', value: req.body?.value ?? null, taughtBy: req.user!.id,
    }]);
    if (!written) return res.status(400).json({ error: `${field} is not a detail this form can be taught.` });
    res.json({ memory: recallPageMemory(getDb, adapterId) });
  });

  /** Forget a place, so the next scan finds the detail afresh. */
  router.delete('/forms/:id/memory', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const adapterId = Number(req.params.id);
    const field = String(req.query?.field ?? '').trim();
    if (!field) return res.status(400).json({ error: 'Which detail should be forgotten?' });
    forgetPage(getDb, adapterId, field, String(req.query?.locator ?? '') || null);
    res.json({ memory: recallPageMemory(getDb, adapterId) });
  });

  router.get('/aliases', requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const all = db.prepare(`SELECT a.*, COALESCE(a.withdrawn, 0) AS withdrawn,
          f.name AS adapter_name, u.username AS created_by_name
        FROM rf_aliases a LEFT JOIN rf_adapters f ON f.id = a.adapter_id LEFT JOIN users u ON u.id = a.created_by
        ORDER BY a.canonical, a.alias`).all() as any[];
    const rows = all.filter(row => Number(row.withdrawn) !== 1);
    res.json({
      rows,
      // The names this laboratory has taken OUT of the built-in list. Kept
      // apart from the ones it added, because they are opposite acts.
      withdrawn: all.filter(row => Number(row.withdrawn) === 1),
      // The dictionary itself, so the screen can show what is already known and
      // nobody adds an alias the filler already understood.
      dictionary: ANALYTE_DICTIONARY.map(entry => ({
        canonical: entry.canonical, discipline: entry.discipline, aliases: entry.aliases,
      })),
      matchThreshold: MATCH_FILL_THRESHOLD,
    });
  });

  router.post('/aliases', requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const canonical = text(req.body?.canonical, 80);
    const alias = text(req.body?.alias, 80);
    const withdraw = Boolean(req.body?.withdraw);

    /*
     * Withdrawing a name is the opposite act, and has the opposite rule.
     *
     * A name is added only if nothing understands it yet; a name is withdrawn
     * only if something DOES. Taking out a name nothing uses would read as a
     * change having been made when none was.
     */
    if (withdraw) {
      if (!alias) return res.status(400).json({ error: 'Name the word to withdraw.' });
      const means = canonicalAnalyte(alias) ?? aliasIndex(db, null).get(analyteKey(alias)) ?? null;
      if (!means) return res.status(409).json({ error: `Nothing understands “${alias}” at the moment, so there is nothing to withdraw.` });
      try {
        const inserted = db.prepare(`INSERT INTO rf_aliases (canonical, alias, adapter_id, note, created_by, withdrawn)
            VALUES (?, ?, NULL, ?, ?, 1)`)
          .run(canonical || means, alias, text(req.body?.note, 200), req.user!.id);
        audit(req, { action: 'withdraw', entity: 'rf_aliases', entityId: Number(inserted.lastInsertRowid), newValue: { alias, was: means } });
        return res.status(201).json({ id: Number(inserted.lastInsertRowid), withdrawn: true, was: means });
      } catch (error) {
        return res.status(400).json({ error: `That name could not be withdrawn: ${(error as Error).message}` });
      }
    }

    if (!canonical || !alias) return res.status(400).json({ error: 'Give both the parameter and the other name for it.' });

    /*
     * An administrator may add any name they want to a parameter.
     *
     * This screen used to refuse three different ways, and two of them were
     * the system being clever at the laboratory's expense. Adding eGFR to
     * EGFR was refused as "the parameter's own name"; adding a name the
     * dictionary already knew returned success and added no chip. Both read
     * as "it would not save", on a screen whose entire purpose is to let
     * somebody teach the system a name. A name that is already understood
     * costs nothing to store, and storing it is what makes the screen tell
     * the truth about what is understood.
     *
     * One refusal is kept, because it is not about tidiness: a name that
     * already means a DIFFERENT parameter would file a result under the
     * wrong one. That is still refused — and no longer a dead end, because
     * `reassign` moves it deliberately and records both halves.
     */
    const known = canonicalAnalyte(alias) ?? aliasIndex(db, null).get(analyteKey(alias)) ?? null;
    const meansSomethingElse = Boolean(known) && analyteKey(known!) !== analyteKey(canonical);

    if (meansSomethingElse && !req.body?.reassign) {
      return res.status(409).json({
        error: `“${alias}” already means ${known}. One name cannot mean two parameters.`,
        clashesWith: known,
        // The screen offers this as a second click rather than leaving the
        // administrator with a refusal and nowhere to go.
        mayReassign: true,
      });
    }

    /*
     * Reassigning: the name stops meaning what it meant, then means this.
     * Done in one transaction so it is never understood as neither.
     */
    if (meansSomethingElse) {
      db.prepare(`INSERT INTO rf_aliases (canonical, alias, adapter_id, note, created_by, withdrawn)
          VALUES (?, ?, NULL, ?, ?, 1)`)
        .run(known, alias, `Withdrawn from ${known} on reassignment to ${canonical}.`, req.user!.id);
      audit(req, { action: 'withdraw', entity: 'rf_aliases', entityId: 0, newValue: { alias, was: known, now: canonical } });
    }

    // The same pair twice is not a change. Said plainly rather than as an error.
    const existing = db.prepare(`SELECT id FROM rf_aliases
        WHERE adapter_id IS NULL AND COALESCE(withdrawn, 0) = 0
          AND UPPER(TRIM(alias)) = ? AND UPPER(TRIM(canonical)) = ?`)
      .get(alias.trim().toUpperCase(), canonical.trim().toUpperCase()) as { id: number } | undefined;
    if (existing) {
      return res.status(200).json({
        id: existing.id,
        alreadyPresent: true,
        note: `“${alias}” is already listed under ${canonical}.`,
      });
    }

    try {
      const inserted = db.prepare(`INSERT INTO rf_aliases (canonical, alias, adapter_id, note, created_by)
          VALUES (?, ?, ?, ?, ?)`)
        .run(canonical, alias, req.body?.adapterId ? Number(req.body.adapterId) : null, text(req.body?.note, 200), req.user!.id);
      audit(req, { action: 'create', entity: 'rf_aliases', entityId: Number(inserted.lastInsertRowid), newValue: { canonical, alias } });
      res.status(201).json({ id: Number(inserted.lastInsertRowid) });
    } catch (error) {
      res.status(400).json({ error: `That name could not be added: ${(error as Error).message}` });
    }
  });

  /**
   * Change the characters of a name this laboratory added.
   *
   * Editing a BUILT-IN name is a different act and is not done here: that one
   * is withdrawn and the new spelling added, so the register says plainly that
   * the laboratory stopped using one word and started using another.
   */
  router.put('/aliases/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_aliases WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That name is not on the register.' });

    const alias = text(req.body?.alias, 80);
    if (!alias) return res.status(400).json({ error: 'A name cannot be empty.' });
    if (analyteKey(alias) === analyteKey(row.canonical)) {
      return res.status(400).json({ error: 'That is the parameter\u2019s own name.' });
    }
    if (analyteKey(alias) !== analyteKey(row.alias)) {
      const known = canonicalAnalyte(alias) ?? aliasIndex(db, null).get(analyteKey(alias)) ?? null;
      if (known && known !== row.canonical) {
        return res.status(409).json({ error: `\u201c${alias}\u201d already means ${known}. Two parameters cannot share a name.` });
      }
    }
    try {
      db.prepare('UPDATE rf_aliases SET alias = ? WHERE id = ?').run(alias, row.id);
      audit(req, { action: 'edit', entity: 'rf_aliases', entityId: row.id, oldValue: { alias: row.alias }, newValue: { alias } });
      res.json({ id: row.id, canonical: row.canonical, alias });
    } catch (error) {
      res.status(400).json({ error: `That name could not be changed: ${(error as Error).message}` });
    }
  });

  router.delete('/aliases/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_aliases WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That name is not on the register.' });
    db.prepare('DELETE FROM rf_aliases WHERE id = ?').run(row.id);
    audit(req, { action: 'delete', entity: 'rf_aliases', entityId: row.id, oldValue: { canonical: row.canonical, alias: row.alias } });
    res.json({ ok: true });
  });

  /* ---------------------------------------------------------- the browsers */
  router.get('/devices', requirePermission(F, 'view'), (_req, res) => {
    const db = getDb();
    res.json(db.prepare(`SELECT d.id, d.device_code, d.label, d.location, d.state, d.browser, d.user_agent,
          d.enrolled_at, d.last_seen_at, d.fills, d.note, d.created_at, d.revoked_at, d.revoke_reason,
          d.pairing_code, d.pairing_expires_at, s.name AS section_name,
          u.username AS created_by_name
        FROM rf_devices d LEFT JOIN sections s ON s.id = d.section_id LEFT JOIN users u ON u.id = d.created_by
        ORDER BY CASE d.state WHEN 'pending' THEN 0 WHEN 'enrolled' THEN 1 ELSE 2 END, d.id DESC`).all());
  });

  /*
   * A browser is not created here. It records itself the first time somebody
   * signs in and uses it, so this register is a list of what HAS been used —
   * which is what an audit wants — rather than a list of what somebody
   * intended to use. Renaming and revoking remain.
   */
  router.patch('/devices/:id', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_devices WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That browser is not on the register.' });
    const label = text(req.body?.label, 120) ?? row.label;
    db.prepare('UPDATE rf_devices SET label = ?, location = ?, note = ? WHERE id = ?')
      .run(label, text(req.body?.location, 120) ?? row.location, text(req.body?.note, 400) ?? row.note, row.id);
    audit(req, { action: 'update', entity: 'rf_devices', entityId: row.id, newValue: { label } });
    res.json({ ok: true });
  });

  router.post('/devices/:id/revoke', numericOnly, requirePermission(F, 'edit'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_devices WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That browser is not on the register.' });
    // The hash is kept rather than cleared. It cannot be used — the state check
    // refuses it — and keeping it is what lets the refusal say "this browser was
    // revoked" instead of "this browser is unknown", which is the difference
    // between a bench that knows to ask for a new code and one that thinks the
    // extension is broken.
    db.prepare(`UPDATE rf_devices SET state = 'revoked', pairing_code = NULL,
        revoked_by = ?, revoked_at = CURRENT_TIMESTAMP, revoke_reason = ? WHERE id = ?`)
      .run(req.user!.id, text(req.body?.reason, 300), row.id);
    audit(req, { action: 'revoke', entity: 'rf_devices', entityId: row.id, oldValue: { label: row.label }, newValue: { reason: req.body?.reason ?? null } });
    res.json({ ok: true });
  });

  router.delete('/devices/:id', numericOnly, requirePermission(F, 'void_archive'), (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM rf_devices WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'That browser is not on the register.' });
    if (Number(row.fills ?? 0) > 0) {
      return res.status(409).json({ error: `${row.label} has filled ${row.fills} form(s) and is part of their record. Revoke it instead.` });
    }
    db.prepare('DELETE FROM rf_devices WHERE id = ?').run(row.id);
    audit(req, { action: 'delete', entity: 'rf_devices', entityId: row.id, oldValue: { label: row.label } });
    res.json({ ok: true });
  });

  /* ------------------------------------------------------------- the record */
  router.get('/activity', requirePermission(F, 'view'), (req, res) => {
    const db = getDb();
    const limit = bounded(req.query.limit, 100, 1, 500);
    const where: string[] = [];
    const args: any[] = [];
    if (req.query.state) { where.push('f.state = ?'); args.push(String(req.query.state)); }
    if (req.query.adapterId) { where.push('f.adapter_id = ?'); args.push(Number(req.query.adapterId)); }
    if (req.query.search) {
      where.push('(LOWER(IFNULL(f.identifier, \'\')) LIKE ? OR LOWER(IFNULL(f.page_title, \'\')) LIKE ?)');
      const like = `%${String(req.query.search).toLowerCase()}%`;
      args.push(like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT f.*, a.name AS adapter_name, a.platform, d.label AS device_label,
          u.username AS user_name, m.sample_id, m.received_at AS message_received_at
        FROM rf_fills f
        LEFT JOIN rf_adapters a ON a.id = f.adapter_id
        LEFT JOIN rf_devices d ON d.id = f.device_id
        LEFT JOIN users u ON u.id = f.user_id
        LEFT JOIN instrument_messages m ON m.id = f.instrument_message_id
        ${clause} ORDER BY f.id DESC LIMIT ?`).all(...args, limit) as any[];
    const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM rf_fills f ${clause}`).get(...args) as any)?.n ?? 0);
    res.json({ total, rows: rows.map(row => ({ ...row, unmatched: json<any[]>(row.unmatched, []), detail: json<any[]>(row.detail, []) })) });
  });

  /* ------------------------------------------------- the extension, as a zip */
  router.get('/package', requirePermission(F, 'view'), async (req, res) => {
    try {
      await packageExtension(res, {
        host: text(req.query.host, 200) ?? `${req.protocol}://${req.get('host') ?? '127.0.0.1:4317'}`,
        // The extension says the name of whichever system handed it out, so a
        // facility running the standalone middleware is not told to sign in to
        // a product it does not have.
        product: serverProductName(),
      });
      audit(req, { action: 'export', entity: 'rf_package', newValue: { host: req.query.host ?? null } });
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ error: `The extension could not be packaged: ${(error as Error).message}` });
    }
  });

  return router;
}
