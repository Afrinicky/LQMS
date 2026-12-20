import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import setupRoutes from './routes/setup.js';
import authRoutes from './routes/auth.js';
import { commonRoutes } from './routes/common.js';
import { searchRoutes } from './routes/search.js';
import { configOptionsRoutes } from './routes/configOptions.js';
import { nonconformityRoutes } from './routes/nonconformities.js';
import { incidentRoutes } from './routes/incidents.js';
import { capaRoutes } from './routes/capa.js';
import { complaintsRoutes } from './routes/complaints.js';
import { riskRoutes } from './routes/risks.js';
import { equipmentRoutes } from './routes/equipment.js';
import { inventoryRoutes } from './routes/inventory.js';
import { supplierEvaluationRoutes } from './routes/supplierEvaluation.js';
import { monitoringRoutes } from './routes/monitoring.js';
import { safetyRoutes } from './routes/safety.js';
import { organisationRoutes } from './routes/organisation.js';
import { iqcRoutes } from './routes/iqc.js';
import { iqcRunRoutes } from './routes/iqcRuns.js';
import { iqcProgrammeRoutes } from './routes/iqcProgramme.js';
import { appointmentRoutes } from './routes/appointments.js';
import { iqcRetainedRoutes } from './routes/iqcRetained.js';
import { iqcAnalyserRoutes } from './routes/iqcAnalyser.js';
import { analyserFeedRoutes } from './routes/analyserFeed.js';
import { iqcImportExportRoutes } from './routes/iqcImportExport.js';
import { iqcAdminRoutes } from './routes/iqcAdmin.js';
import { backupSyncRoutes } from './routes/backupSync.js';
import { eqaRoutes } from './routes/eqa.js';
import { verificationValidationRoutes } from './routes/verificationValidation.js';
import { measurementUncertaintyRoutes } from './routes/measurementUncertainty.js';
import { bloodBankHandoverRoutes } from './routes/bloodBankHandover.js';
import { monthlyReportsRoutes } from './routes/monthlyReports.js';
import { documentControlRoutes } from './routes/documents.js';
import { officeEditRoutes } from './routes/officeEdit.js';
import { fileViewRoutes } from './routes/fileView.js';
import { centralArchivesRoutes } from './routes/archives.js';
import { organisationExtendedRoutes } from './routes/organisationExtended.js';
import { personnelRoutes } from './routes/personnel.js';
import { competencyRoutes } from './routes/competency.js';
import { orientationFrameworkRoutes } from './routes/orientationFrameworks.js';
import { appraisalRoutes } from './routes/appraisals.js';
import { staffFileRoutes } from './routes/staffFiles.js';
import { schedulingRoutes } from './routes/scheduling.js';
import { dutyActivityRoutes } from './routes/dutyActivities.js';
import { routineSheetRoutes } from './routes/routineSheets.js';
import { decontaminationRoutes } from './routes/decontamination.js';
import { iqcPortalRoutes } from './routes/iqcPortal.js';
import { SignatureRequiredError } from './services/signatureService.js';
import { instrumentLinkRoutes } from './routes/instrumentLinks.js';
import { middlewareRoutes } from './routes/middleware.js';
import { resultFillerRoutes } from './routes/resultFiller.js';
import { transmissionReportRoutes } from './routes/transmissionReports.js';
import { systemAuditRoutes } from './routes/systemAudit.js';
import { scannedRecordsRoutes } from './routes/scannedRecords.js';
import { assessmentsRoutes } from './routes/assessments.js';
import { meetingsRoutes } from './routes/meetings.js';
import { managementReviewRoutes } from './routes/managementReview.js';
import { qualityIndicatorsRoutes } from './routes/qualityIndicators.js';
import { improvementRoutes } from './routes/improvement.js';
import { customerFocusRoutes } from './routes/customerFocus.js';
import { poctRoutes } from './routes/poct.js';
import { notificationsRoutes, computeSummary } from './routes/notifications.js';
import { recordsReportsRoutes } from './routes/recordsReports.js';
import { processManagementRoutes } from './routes/processManagement.js';
import { informationManagementRoutes } from './routes/informationManagement.js';
import { communicationsRoutes } from './routes/communications.js';
import { environmentalRoutes } from './routes/environmental.js';
import { dennisRoutes } from './routes/dennis.js';
import { syncRoutes } from './routes/sync.js';
import { remoteAccessRoutes } from './routes/remoteAccess.js';
import { mobileRoutes } from './routes/mobile.js';
import { formsRoutes } from './routes/forms.js';
import { signatureRoutes } from './routes/signatures.js';
import { qrRoutes } from './routes/qr.js';
import { pushRoutes } from './routes/push.js';
import { optionalAuth } from './middleware/auth.js';
import http from 'node:http';
import https from 'node:https';
import { ensureDataDirs, getDb } from './db/database.js';
import { installModelRegistry } from './services/instrumentModels.js';
import { installExtremeLimits, installIdentityRules, installReportingPrecision } from './services/identityRules.js';
import { installFormulaStore } from './services/clinicalFormulaStore.js';
import { seedShippedIntervals } from './services/resultFiller/referenceRanges.js';
import { startBackgroundServices } from './services/backgroundJobs.js';
import { requireMiddlewareOn } from './services/middlewareSwitch.js';
import { seedDefaults } from './db/seed.js';
import { config } from './config/index.js';
import { resolveBindHost, resolvePort, recordBinding, hostIsLan, networkConfig, importLegacyChoices, bindHostOrFallback } from './services/hostBinding.js';
import { meshRoutes } from './routes/mesh.js';
import { startMeshForwarder } from './services/meshForwarder.js';
import { startGraphCollector } from './services/instrumentBridge/graphics.js';

/**
 * Resolve the directory that holds the built renderer (dist/index.html).
 * The packaged Electron main process passes SECH_LIMS_RENDERER_DIR; otherwise
 * we probe paths relative to this compiled file and the working directory.
 */
function resolveRendererDir(): string | null {
  const fromEnv = process.env.SECH_LIMS_RENDERER_DIR;
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'index.html'))) return fromEnv;

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    fromEnv,
    path.resolve(here, '../../dist'), // packaged: dist-electron/server -> dist
    path.resolve(here, '../dist'),    // dev tsx: server -> ../dist (if built)
    path.resolve(process.cwd(), 'dist'),
  ].filter(Boolean) as string[];

  return candidates.find(dir => fs.existsSync(path.join(dir, 'index.html'))) ?? null;
}

export function createApiServer() {
  ensureDataDirs();
  seedDefaults();
  /*
   * Analyser models a laboratory keeps for itself — its own models and the
   * edited discipline defaults — are read from the database rather than
   * compiled in. Installing the registry here, before a single request is
   * served, means every part of the system that asks what an analyser calls a
   * parameter gets the same answer, including the bridge.
   */
  installModelRegistry(getDb);
  /*
   * The shapes this laboratory writes its patient numbers and barcodes in.
   * Loaded before anything is served, so the bridge, the report and the
   * result filler all read a value the same way.
   */
  installIdentityRules(getDb);
  /*
   * How many decimal places each parameter is reported to. Loaded here so the
   * filler, the report and the bridge all write a reading the same way.
   */
  installReportingPrecision(getDb);
  /*
   * The results too extreme to build a calculation on. Loaded here so the
   * filler and the engine hold the same figure back.
   */
  installExtremeLimits(getDb);
  /*
   * A child sends its transmissions on to the mother. On a host that is not
   * a child this sweeps nothing and costs nothing.
   */
  startMeshForwarder(getDb);
  /*
   * The pictures of graphs an analyser named and had not yet written when its
   * result arrived. Looks only where a link's graphs are switched on.
   */
  startGraphCollector(getDb);
  /*
   * The formulae for parameters no analyser measures. The built-in catalogue
   * serves until a laboratory edits, disables or adds to it.
   */
  installFormulaStore(getDb);
  /*
   * The reference intervals this system ships with, loaded once so a report
   * has ranges the first time it is printed. It writes only where the
   * laboratory holds nothing for that exact population, and never runs twice.
   */
  try {
    const seeded = seedShippedIntervals(getDb(), null);
    if (seeded.added) console.log(`[boot] ${seeded.added} reference interval(s) loaded; review them before releasing a report on them`);
  } catch (error) {
    console.warn('[boot] reference intervals were not loaded', (error as Error).message);
  }
  const app = express();
  // Microsoft Office's WebDAV handoff mounts FIRST, ahead of CORS and the JSON
  // body parser. Word speaks its own dialect here — OPTIONS to discover the
  // server, PROPFIND/LOCK with XML bodies, PUT of raw document bytes — and the
  // CORS middleware answers every OPTIONS itself, which left Word seeing a
  // server with no `DAV:` header and quietly opening the document read-only.
  // Nothing in a browser calls these paths, so they need no CORS headers.
  app.use('/office', officeEditRoutes());
  // Inline file reads for an <iframe>, which cannot send a bearer token. Outside
  // the authenticated API for that reason; authority is the ticket in the path.
  app.use('/file-view', fileViewRoutes());
  app.use(cors({ origin: true, credentials: true }));
  // Controlled-document content can embed images (data URIs) and rich HTML, so
  // allow large JSON bodies for the document content save endpoints.
  app.use(express.json({ limit: '50mb' }));
  app.use(optionalAuth);
  app.get('/api/health', (_req, res) => res.json({ ok: true, product: 'SECH_LIMS by Nickland', lanReady: true }));
  app.use('/api/search', searchRoutes());
  app.use('/api/setup', setupRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/nonconformities', nonconformityRoutes());
  app.use('/api/incidents', incidentRoutes());
  app.use('/api/capa', capaRoutes());
  app.use('/api/complaints', complaintsRoutes());
  app.use('/api/risks', riskRoutes());
  app.use('/api/equipment', equipmentRoutes());
  app.use('/api/supplier-inventory', inventoryRoutes());
  app.use('/api/supplier-inventory', supplierEvaluationRoutes());
  app.use('/api/monitoring', monitoringRoutes());
  app.use('/api/facilities-safety', safetyRoutes());
  app.use('/api/organisation', organisationRoutes());
  // Runs, analytes and charts mount first so their specific paths win over
  // the older material/result routes that share the same prefix.
  app.use('/api/appointments', appointmentRoutes());
  app.use('/api/iqc', iqcProgrammeRoutes());
  app.use('/api/iqc', iqcPortalRoutes());
  app.use('/api/iqc', iqcAdminRoutes());
  app.use('/api/iqc', iqcImportExportRoutes());
  app.use('/api/iqc', iqcAnalyserRoutes());
  app.use('/api/iqc', iqcRetainedRoutes());
  app.use('/api/iqc', iqcRunRoutes());
  app.use('/api/iqc', iqcRoutes());
  // Taking readings off an analyser, mounted per module with that module's own
  // view right — so an account that may read EQA does not thereby gain the
  // verification register.
  app.use('/api/eqa', analyserFeedRoutes('eqa'));
  app.use('/api/verification-validation', analyserFeedRoutes('verification_validation'));
  app.use('/api/eqa', eqaRoutes());
  app.use('/api/verification-validation', verificationValidationRoutes());
  app.use('/api/measurement-uncertainty', measurementUncertaintyRoutes());
  app.use('/api/blood-bank-handover', bloodBankHandoverRoutes());
  app.use('/api/monthly-reports', monthlyReportsRoutes());
  app.use('/api/documents', documentControlRoutes());
  // Central Archive — a single register of every archived record no matter
  // which module produced it. Mounted under /api/archives (searchable) and
  // also as /api/documents/archives so it appears inside Documents & Records.
  app.use('/api/archives', centralArchivesRoutes());
  app.use('/api/documents/archives', centralArchivesRoutes());
  // Organisation & Leadership extended tabs — ethical declarations, organogram
  // continuity plans, budget projections (enriched), quality & technical
  // records review workspace.
  app.use('/api/organisation', organisationExtendedRoutes());
  app.use('/api/dennis', dennisRoutes());
  // Competence and appraisal mount ahead of the rest of Personnel so their
  // specific paths win over the register's generic ones.
  app.use('/api/personnel', competencyRoutes());
  app.use('/api/personnel', appraisalRoutes());
  app.use('/api/personnel', orientationFrameworkRoutes());
  app.use('/api/personnel', staffFileRoutes());
  app.use('/api/personnel', personnelRoutes());
  app.use('/api/scheduling', schedulingRoutes());
  // Duty-driven unit activities, the reminders they raise and the sound catalogue.
  app.use('/api/duty', dutyActivityRoutes());
  app.use('/api/routine-sheets', routineSheetRoutes());
  app.use('/api/decontamination', decontaminationRoutes());
  // Analyser links, the middleware engine, the Result Filler and the
  // transmitted-result reports. All four sit behind the transmission master
  // switch: a laboratory running SECHLIMS for quality management alone does not
  // speak to an analyser at all, and these are the four surfaces that would.
  // Nothing inside them is changed by the switch — when it is on, the guard
  // waves every request straight through to the code that was already here.
  app.use('/api/instrument-links', requireMiddlewareOn, instrumentLinkRoutes());
  app.use('/api/middleware', requireMiddlewareOn, middlewareRoutes());
  app.use('/api/result-filler', requireMiddlewareOn, resultFillerRoutes());
  /*
   * One laboratory, several hosts. Mounted on both products because a
   * mother may be either, and a child may be either.
   */
  app.use('/api/mesh', meshRoutes());
  app.use('/api/transmission-reports', requireMiddlewareOn, transmissionReportRoutes());
  // The system's audit of itself: the live trail, and everything not done.
  app.use('/api/system-audit', systemAuditRoutes());
  app.use('/api/scanned-records', scannedRecordsRoutes());
  app.use('/api/assessments', assessmentsRoutes());
  app.use('/api/meetings', meetingsRoutes());
  app.use('/api/management-review', managementReviewRoutes());
  app.use('/api/quality-indicators', qualityIndicatorsRoutes());
  app.use('/api/improvement', improvementRoutes());
  app.use('/api/customer-focus', customerFocusRoutes());
  app.use('/api/poct', poctRoutes());
  app.use('/api/notifications', notificationsRoutes());
  app.use('/api/records-reports', recordsReportsRoutes());
  app.use('/api/process-management', analyserFeedRoutes('process_management.critical'));
  app.use('/api/process-management', processManagementRoutes());
  app.use('/api/information-management', informationManagementRoutes());
  // The central Communication Service. Every message, memo, notice and
  // system-raised communication passes through here, whichever module asked
  // for it, so the Communication register is the whole record of what the
  // laboratory has said and been told.
  app.use('/api/communications', communicationsRoutes());
  app.use('/api/environmental', environmentalRoutes());
  app.use('/api/sync', syncRoutes());
  app.use('/api/remote-access', remoteAccessRoutes());
  // Phase 2 Companion App expansion: mobile aggregation, digital forms engine,
  // electronic signatures, QR infrastructure and push-notification framework.
  app.use('/api/mobile', mobileRoutes());
  app.use('/api/forms', formsRoutes());
  app.use('/api/signatures', signatureRoutes());
  app.use('/api/qr', qrRoutes());
  app.use('/api/push', pushRoutes());
  // Scheduling and off-site copies mount before commonRoutes so their more
  // specific /backup/* paths win over the archive endpoints that share the prefix.
  app.use('/api', backupSyncRoutes());
  app.use('/api', configOptionsRoutes());
  app.use('/api', commonRoutes());

  // Serve the built single-page renderer so the packaged Electron window can
  // load the UI over http://127.0.0.1:<port>/ (same origin as the API) instead
  // of file://. In dev, Vite serves the renderer separately and this is a no-op.
  const rendererDir = resolveRendererDir();
  if (rendererDir) {
    app.use(express.static(rendererDir, { index: false }));
    // Mobile Staff Companion PWA: served at /m (and any /m/* client route) from
    // its own entry (mobile.html) built alongside the desktop renderer. Same
    // origin as the API, so it works over the LAN and over Tailscale unchanged.
    const mobileFile = path.join(rendererDir, 'mobile.html');
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path !== '/m' && req.path !== '/m/' && !req.path.startsWith('/m/')) return next();
      if (req.path.includes('.')) return next(); // let missing assets 404 normally
      if (!fs.existsSync(mobileFile)) return next();
      res.sendFile(mobileFile, err => { if (err) next(err); });
    });
    // SPA fallback: any non-API GET that did not match a static asset returns
    // index.html so client-side routes (/home, /dashboard, …) resolve. Uses a
    // plain middleware to stay compatible with Express 5 path matching.
    const indexFile = path.join(rendererDir, 'index.html');
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api')) return next();
      if (req.path.includes('.')) return next(); // let missing assets 404 normally
      res.sendFile(indexFile, err => { if (err) next(err); });
    });
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    // Refusing to sign for want of a signature on file is the caller's to fix,
    // not a server fault — answer with the remedy rather than a 500.
    if (err instanceof SignatureRequiredError) return res.status(400).json({ error: message, code: err.code });
    res.status(500).json({ error: message });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // One small file in the laboratory's own data folder, read before anything
  // else starts. Nothing about listening depends on the database: a database
  // that is busy for a second must never be able to take the network down.
  const { port, path: settingsFile, problem, extraPorts, tls } = networkConfig();
  if (problem) console.warn(`[boot] ${problem}`);

  /*
   * The address to bind, checked against the interfaces this machine has now.
   *
   * An administrator may bind one named adapter, and an address is a fact
   * about the machine on the day it was chosen. A cable moves or a lease
   * changes and it is gone — and listen() on an address a machine no longer
   * has throws, so the laboratory would lose the whole host rather than one
   * adapter. It falls back to every interface and says so.
   */
  const { host, fellBackFrom } = bindHostOrFallback();
  if (fellBackFrom) {
    console.warn(`[boot] this host is no longer at ${fellBackFrom}, so it is listening on every interface instead. `
      + 'Set the address again under Settings, System.');
  }

  const app = createApiServer();

  /*
   * https, where the laboratory has supplied a certificate.
   *
   * Read here and not earlier so that a certificate which has been moved,
   * renamed or has expired off the disk cannot stop the host starting: it
   * falls back to http with the reason on the console, which keeps the
   * laboratory working while somebody fixes the file.
   */
  let listener: { listen: (...args: never[]) => unknown } = app as never;
  let scheme = 'http';
  if (tls.enabled) {
    try {
      const credentials = { key: fs.readFileSync(tls.keyFile), cert: fs.readFileSync(tls.certFile) };
      listener = https.createServer(credentials, app) as never;
      scheme = 'https';
    } catch (error) {
      console.warn(`[boot] https was asked for but the certificate could not be read, so this host is on http. ${String(error)}`);
    }
  }

  (listener as unknown as { listen: (p: number, h: string, cb: () => void) => void }).listen(port, host, () => {
    recordBinding(host, port, port);
    console.log(`[boot] connectivity read from ${settingsFile}`);

    /*
     * Any further ports this laboratory asked for. Each is its own listener on
     * the same application, and one that cannot be taken is reported and
     * skipped — a second port is a convenience and must never be able to stop
     * the host coming up on its first.
     */
    for (const extra of extraPorts) {
      try {
        const another = tls.enabled && scheme === 'https'
          ? https.createServer({ key: fs.readFileSync(tls.keyFile), cert: fs.readFileSync(tls.certFile) }, app)
          : http.createServer(app);
        another.on('error', (error: Error) => console.warn(`[boot] port ${extra} was not taken: ${error.message}`));
        another.listen(extra, host, () => console.log(`[boot] also answering on ${scheme}://${host}:${extra}/`));
      } catch (error) {
        console.warn(`[boot] port ${extra} was not taken: ${String(error)}`);
      }
    }
    // A choice made while this lived in the settings table, brought across now
    // that the server is already up and nothing depends on the result.
    try { importLegacyChoices(getDb()); } catch { /* nothing to bring across */ }
    console.log(`SECH_LIMS host API listening on http://${host}:${port}`
      + (hostIsLan(host) ? ' (reachable from the network)' : ' (this computer only)'));
    // The same jobs the packaged desktop application starts — see
    // services/backgroundJobs.ts for why they are not written out here.
    startBackgroundServices(getDb);
  });
}
