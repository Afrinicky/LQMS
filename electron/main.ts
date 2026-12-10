import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Direct SQLite + uploads + evidence + backup + config to the per-user app data
// directory so the installer never writes into Program Files.
if (!process.env.SECH_LIMS_DATA_DIR) {
  process.env.SECH_LIMS_DATA_DIR = path.join(app.getPath('userData'), 'local-data');
}

// The packaged renderer (dist/) is served by the embedded API over HTTP so the
// window loads from http://127.0.0.1:<port>/ instead of file://. This avoids
// Electron blocking Vite's cross-origin ES module scripts on the opaque file://
// origin (the classic "renderer script did not start" blank screen) and makes
// the renderer same-origin with the API.
const rendererDir = path.join(__dirname, '../../dist');
process.env.SECH_LIMS_RENDERER_DIR = rendererDir;

// Enforce a single Electron main process. Double-clicking the .exe a second
// time would otherwise launch a second process that tries to bind the same
// port and crashes with EADDRINUSE. The second instance just quits and the
// existing window is focused.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

const bootLogPath = path.join(app.getPath('userData'), 'boot.log');
function bootLog(...parts: unknown[]) {
  const line = `[${new Date().toISOString()}] ${parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ')}\n`;
  try { fs.appendFileSync(bootLogPath, line); } catch { /* ignore */ }
  console.log('[boot]', ...parts);
}

const isPackaged = app.isPackaged;
const preloadPath = path.join(__dirname, 'preload.cjs');
const indexHtmlPath = path.join(rendererDir, 'index.html');

// Thin-client mode: when SECH_LIMS_HOST_URL is set, this build does NOT embed
// its own API. It connects to a remote Host over the LAN (or a secure remote URL
// later) and loads the UI from there. Read straight from the environment — a
// static `import` of the config module here would evaluate it before
// SECH_LIMS_DATA_DIR is set above, so we keep this a plain env read.
const clientHostUrl = (process.env.SECH_LIMS_HOST_URL || '').trim().replace(/\/+$/, '');
const clientApiBase = clientHostUrl ? `${clientHostUrl}/api` : '';

bootLog('main starting');
bootLog('singleInstanceLock', gotSingleInstanceLock);
bootLog('app.isPackaged', isPackaged);
bootLog('__dirname', __dirname);
bootLog('process.resourcesPath', process.resourcesPath);
bootLog('preload path', preloadPath, 'exists?', fs.existsSync(preloadPath));
bootLog('renderer dir', rendererDir, 'index.html exists?', fs.existsSync(indexHtmlPath));
bootLog('SECH_LIMS_DATA_DIR', process.env.SECH_LIMS_DATA_DIR);

let mainWindow: BrowserWindow | null = null;

/* ============================================================================
   Running on after the window is closed
   ----------------------------------------------------------------------------
   SECH_LIMS is not only a screen. It is the host the analysers transmit to,
   the bridge that reads their folders and ports, the middleware that routes
   what arrives, and the service the benches' extensions ask for results. All
   of that stops the moment the process does.

   So closing the window hides it, the tray keeps the host running, and the
   computer starting up starts it — the same arrangement TransLis has, for
   the same reason: an analyser does not wait for somebody to be looking at a
   screen.

   Quitting is still available, from the tray, and it says what it costs.
   ========================================================================= */
let tray: Tray | null = null;
let quitting = false;

/** Opening at login is a desktop idea. A Linux host is started by its service. */
function autoStartSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

export function autoStartEnabled(): boolean {
  if (!autoStartSupported()) return false;
  try { return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin; }
  catch { return false; }
}

export function setAutoStart(enabled: boolean): boolean {
  if (!autoStartSupported()) return false;
  try {
    // Opens to the tray rather than putting a window in front of somebody who
    // switched the computer on to do something else.
    app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] });
    return autoStartEnabled();
  } catch { return false; }
}

/** Turned on once, on the first run, so a later decision to turn it off sticks. */
function registerAutoStartOnce(): void {
  if (!autoStartSupported()) return;
  try {
    const decided = path.join(app.getPath('userData'), 'startup.json');
    if (fs.existsSync(decided)) return;
    setAutoStart(true);
    fs.writeFileSync(decided, JSON.stringify({ autoStartDecided: true }, null, 2));
  } catch { /* a convenience; never a reason not to start */ }
}

/** Was this launch the computer starting up, rather than somebody opening it? */
function startedHidden(): boolean {
  return process.argv.includes('--hidden');
}

function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  void bootSequence();
}

function trayIcon() {
  const candidates = [
    path.join(__dirname, 'tray.png'),
    path.resolve(__dirname, '../../build-resources/tray.png'),
    path.resolve(__dirname, '../../../build-resources/tray.png'),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const image = nativeImage.createFromPath(candidate);
      if (!image.isEmpty()) return image;
    } catch { /* try the next */ }
  }
  // A tray entry with no icon still carries its menu, and a missing icon must
  // not stop the application starting.
  return nativeImage.createEmpty();
}

function createTray(): void {
  if (tray) return;
  try {
    tray = new Tray(trayIcon());
  } catch { return; /* a desktop with no tray still runs the host */ }
  tray.setToolTip('SECH_LIMS — the host is running');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open SECH_LIMS', click: showMainWindow },
    { type: 'separator' },
    {
      label: 'Start when this computer starts',
      type: 'checkbox',
      checked: autoStartEnabled(),
      click: item => { item.checked = setAutoStart(item.checked); },
    },
    { type: 'separator' },
    {
      label: 'Quit — stops the host',
      click: () => {
        const answer = dialog.showMessageBoxSync({
          type: 'warning',
          buttons: ['Keep running', 'Quit'],
          defaultId: 0,
          cancelId: 0,
          title: 'Quit SECH_LIMS?',
          message: 'Quitting stops the host.',
          detail: 'The analysers transmit to this computer and the benches read results from it. '
            + 'Anything sent while it is closed will not be collected. Closing the window instead '
            + 'leaves it running in the background.',
        });
        if (answer === 1) { quitting = true; app.quit(); }
      },
    },
  ]));
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

/* ------------------------------------------------------------------ *
 * Themed boot screens (dark premium theme, matching the app shell).
 * ------------------------------------------------------------------ */
const FLASK_SVG =
  '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M9 3h6"/><path d="M10 3v6.5L5.2 17a2 2 0 0 0 1.7 3h10.2a2 2 0 0 0 1.7-3L14 9.5V3"/><path d="M7.5 14h9"/></svg>';

function shellHtml(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
    html,body{height:100%;margin:0}
    body{font-family:Inter,"Segoe UI",system-ui,Arial,sans-serif;color:#F5F8FF;
      background:radial-gradient(1000px 640px at 50% -12%,rgba(47,107,255,0.18),transparent 60%),linear-gradient(160deg,#0A1322 0%,#060A14 100%);
      display:flex;align-items:center;justify-content:center;padding:24px}
    .wrap{display:flex;flex-direction:column;align-items:center;text-align:center;gap:16px;max-width:520px}
    .mark{width:56px;height:56px;border-radius:16px;display:grid;place-items:center;
      background:linear-gradient(140deg,#2F6BFF,#1B49C0);box-shadow:0 10px 30px rgba(47,107,255,0.45)}
    .title{font-size:26px;font-weight:700;letter-spacing:0.02em}
    .sub{font-size:13px;color:#A8B3C7;margin-top:-8px}
    h2{margin:6px 0 0;font-size:18px;font-weight:600}
    p{margin:0;color:#A8B3C7;font-size:13.5px;line-height:1.5}
    .spinner{width:34px;height:34px;border-radius:50%;border:3px solid rgba(78,141,255,0.18);
      border-top-color:#4E8DFF;animation:spin .8s linear infinite}
    @keyframes spin{to{transform:rotate(360deg)}}
    .err-ico{width:54px;height:54px;border-radius:16px;display:grid;place-items:center;
      background:rgba(255,107,125,0.14);border:1px solid rgba(255,107,125,0.28)}
    pre{width:100%;text-align:left;background:#0D1424;border:1px solid rgba(255,255,255,0.08);
      border-radius:10px;padding:12px 14px;color:#A8B3C7;font-size:12px;white-space:pre-wrap;
      font-family:ui-monospace,Consolas,Menlo,monospace}
    button{font-family:inherit;font-size:14px;font-weight:600;color:#fff;border:0;cursor:pointer;
      padding:11px 22px;border-radius:10px;background:linear-gradient(180deg,#4E8DFF,#2F6BFF);
      box-shadow:0 6px 16px rgba(47,107,255,0.32);margin-top:4px}
    .hint{font-size:12px;color:#5A6680;margin-top:6px}
  </style></head><body><div class="wrap">${body}</div></body></html>`;
}

const BRAND_BLOCK =
  `<div class="mark">${FLASK_SVG}</div><div><div class="title">SECH_LIMS</div><div class="sub">by Nickland</div></div>`;

function splashDataUrl(status = 'Starting your laboratory workspace…'): string {
  const body = `${BRAND_BLOCK}<div class="spinner"></div><p>${status}</p>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(shellHtml(body))}`;
}

function errorDataUrl(message: string): string {
  const safe = String(message).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
  const body =
    `<div class="err-ico"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#FF6B7D" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg></div>` +
    `<div><div class="title">SECH_LIMS</div><div class="sub">by Nickland</div></div>` +
    `<h2>The workspace could not start</h2>` +
    `<p>The embedded local service did not start. You can retry, and if it keeps failing, restart your computer or reinstall the application.</p>` +
    `<pre>${safe}</pre>` +
    `<button onclick="(window.sechLims&&window.sechLims.relaunch)?window.sechLims.relaunch():location.reload()">Retry</button>` +
    `<div class="hint">Diagnostics are written to the boot log in your app-data folder.</div>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(shellHtml(body))}`;
}

/* ------------------------------------------------------------------ *
 * API startup with retry/backoff.
 * ------------------------------------------------------------------ */
type ApiResult = { ok: boolean; state?: { host: string; port: number; baseUrl: string }; error?: string };

async function bootApiWithRetry(): Promise<ApiResult> {
  const { startLocalApi } = await import('./apiServer.js');
  const delays = [0, 600, 1200, 2400, 3600];
  let lastErr: unknown;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) await new Promise(r => setTimeout(r, delays[attempt]));
    try {
      const state = await startLocalApi();
      bootLog('local API ready', state, 'attempt', attempt + 1);
      return { ok: true, state };
    } catch (err) {
      lastErr = err;
      bootLog('local API start attempt failed', attempt + 1, String(err));
    }
  }
  return { ok: false, error: String(lastErr) };
}

/* ------------------------------------------------------------------ *
 * Window lifecycle.
 * ------------------------------------------------------------------ */
async function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();
    bootLog('createWindow: existing window focused');
    return mainWindow;
  }

  const win = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#080D1A',
    title: 'SECH_LIMS by Nickland',
    show: false,
    /*
     * Started by the computer rather than by a person: stay out of the
     * taskbar as well as off the screen.
     *
     * A window that is never shown is not in the taskbar on Windows, but the
     * flag is set explicitly rather than relied upon — this runs on the
     * analyser's PC all day, and a button for a window nobody opened is a
     * button somebody closes, which is how a laboratory loses its host.
     * Cleared the moment the window is genuinely shown.
     */
    skipTaskbar: startedHidden(),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // In thin-client mode, hand the renderer the remote Host API base via argv
      // (see preload.cjs) so it targets the Host rather than a local API.
      ...(clientApiBase ? { additionalArguments: [`--sech-api-base=${clientApiBase}`] } : {}),
    }
  });
  mainWindow = win;

  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  /*
   * Closing leaves the host running, exactly as minimising would. The only
   * way out is the tray's own Quit, which says what it stops.
   */
  win.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
  });
  /*
   * Opened at login, it goes straight to the tray: somebody switching the
   * computer on to do something else should not be handed a window. Started
   * by a person, it shows itself.
   */
  win.once('ready-to-show', () => {
    if (startedHidden()) return;
    win.setSkipTaskbar(false);
    win.show();
  });

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    bootLog('did-fail-load', { code, desc, url });
  });
  win.webContents.on('preload-error', (_e, file, err) => {
    bootLog('preload-error', { file, error: String(err) });
  });
  win.webContents.on('console-message', (...args: unknown[]) => {
    const [first, ...rest] = args.slice(1); // drop the Event
    if (typeof first === 'object' && first !== null && 'message' in (first as any)) {
      bootLog('renderer console', first as any);
    } else {
      bootLog('renderer console', { level: first, message: rest[0], line: rest[1], sourceId: rest[2] });
    }
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    bootLog('render-process-gone', details);
  });

  // Show the themed splash immediately so there is never a blank window.
  await win.loadURL(splashDataUrl());
  bootLog('splash shown');
  return win;
}

async function loadRenderer(state: { host: string; port: number }) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  try {
    if (devUrl) {
      bootLog('loading dev URL', devUrl);
      await mainWindow.loadURL(devUrl);
    } else {
      // 0.0.0.0 / :: are bind addresses, not connectable ones — the local window
      // must load over loopback (the API also answers there). Guards against a
      // "ERR_ADDRESS_INVALID loading http://0.0.0.0:<port>/" blank/error screen.
      const connectHost = state.host === '0.0.0.0' || state.host === '::' ? '127.0.0.1' : state.host;
      const url = `http://${connectHost}:${state.port}/`;
      bootLog('loading renderer over http', url);
      await mainWindow.loadURL(url);
    }
    bootLog('renderer load completed');
  } catch (err) {
    bootLog('renderer load failed', String(err));
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(errorDataUrl(`Could not load the application UI.\n${String(err)}`));
    }
  }
}

ipcMain.on('sech-lims:relaunch', () => {
  bootLog('relaunch requested from renderer');
  app.relaunch();
  app.exit(0);
});

/* ------------------------------------------------------------------ *
 * "Open in Microsoft Office" round-trip.
 *
 * Copies the stored controlled-document file into a scratch folder under the
 * app's data directory (preserving the real filename/extension, since the OS
 * uses that to choose the default application — Word for .docx, Excel for
 * .xlsx, etc.), opens it with shell.openPath (the OS's normal "open with
 * default app" action), then watches the *directory* (not the file handle —
 * Word/Office typically saves via temp-file-then-rename, which orphans a
 * direct file watch) for changes to that filename. Each stabilised change is
 * read and sent to the renderer, which uploads it as a new document version
 * through the same /files + /documents/:id/versions endpoints a manual file
 * picker would use — no extra server-side surface is needed for this.
 * ------------------------------------------------------------------ */
type OfficeWatchEntry = {
  watcher: fs.FSWatcher; scratchPath: string; scratchName: string; lastMtimeMs: number; timer: NodeJS.Timeout | null;
  pollTimer: NodeJS.Timeout | null; docId?: number; versionId?: number; safeOriginalName: string;
};
const officeWatchers = new Map<string, OfficeWatchEntry>();
const MAX_OFFICE_SYNC_BYTES = 60 * 1024 * 1024;

// Reads the scratch file back and, if it actually changed since the last sync,
// pushes it to the renderer as a new version to upload. Shared by the fs.watch
// event handler, a low-frequency poll (fs.watch is known to be unreliable on
// some Windows configurations — network drives, some antivirus/OneDrive sync
// filter drivers can suppress or delay rename events, or report a null
// `filename`), and the manual "Check now" button as a guaranteed fallback.
function syncScratchIfChanged(watchId: string, entry: OfficeWatchEntry, force = false) {
  try {
    if (!fs.existsSync(entry.scratchPath)) return; // mid-rename transient state
    const st = fs.statSync(entry.scratchPath);
    if (st.size === 0) return;
    if (!force && st.mtimeMs <= entry.lastMtimeMs) return;
    if (st.size > MAX_OFFICE_SYNC_BYTES) { bootLog('office-edit file exceeded sync size limit', entry.scratchPath); return; }
    entry.lastMtimeMs = st.mtimeMs;
    const bytes = fs.readFileSync(entry.scratchPath);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sech-lims:office-file-changed', {
        watchId, docId: entry.docId, versionId: entry.versionId,
        originalName: entry.safeOriginalName, mimeGuess: mimeForExtension(entry.safeOriginalName), bytes,
      });
    }
  } catch (err) { bootLog('office watch read failed', String(err)); }
}

function mimeForExtension(name: string): string {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const table: Record<string, string> = {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pdf: 'application/pdf', txt: 'text/plain', rtf: 'application/rtf', odt: 'application/vnd.oasis.opendocument.text',
  };
  return table[ext] || 'application/octet-stream';
}

ipcMain.handle('sech-lims:open-in-office', async (_event, payload: { storageArea?: string; storedName?: string; originalName?: string; docId?: number; versionId?: number }) => {
  try {
    const dataDir = process.env.SECH_LIMS_DATA_DIR;
    if (!dataDir) return { ok: false, error: 'Data directory is not configured.' };
    const storedName = String(payload?.storedName || '');
    // Stored names are always generated server-side as `${timestamp}-${hex}${ext}`
    // (see server/utils/safeFilename.ts) — reject anything that doesn't match so
    // this can never be used to read an arbitrary path.
    if (!/^[0-9]+-[0-9a-f]+(\.[a-z0-9]{1,8})?$/i.test(storedName)) return { ok: false, error: 'Invalid file reference.' };
    const root = payload?.storageArea === 'evidence' ? path.join(dataDir, 'evidence') : path.join(dataDir, 'uploads');
    const sourcePath = path.join(root, storedName);
    if (path.dirname(sourcePath) !== path.resolve(root)) return { ok: false, error: 'Invalid file path.' };
    if (!fs.existsSync(sourcePath)) return { ok: false, error: 'File not found on disk.' };
    const sourceStat = fs.statSync(sourcePath);
    if (sourceStat.size > MAX_OFFICE_SYNC_BYTES) return { ok: false, error: 'File is too large to sync automatically (60 MB limit). Use Download / Upload instead.' };

    const scratchDir = path.join(dataDir, 'office-edits');
    const safeOriginalName = String(payload?.originalName || storedName).replace(/[\\/:*?"<>|]/g, '_') || storedName;
    const watchId = `${payload?.docId ?? 0}-${payload?.versionId ?? 0}-${Date.now()}`;
    // Keep the file's own name intact (Word shows it verbatim in its title bar).
    // Uniqueness comes from a per-open subfolder, NOT a filename prefix — the old
    // `${watchId}-${name}` scheme made Word display "12345-Quality Manual.docx".
    const scratchSubdir = path.join(scratchDir, watchId);
    fs.mkdirSync(scratchSubdir, { recursive: true });
    const scratchName = safeOriginalName;
    const scratchPath = path.join(scratchSubdir, scratchName);
    fs.copyFileSync(sourcePath, scratchPath);

    const openErr = await shell.openPath(scratchPath);
    if (openErr) return { ok: false, error: `Could not open the file in its default application: ${openErr}` };

    const entry: OfficeWatchEntry = {
      watcher: null as unknown as fs.FSWatcher, scratchPath, scratchName, lastMtimeMs: fs.statSync(scratchPath).mtimeMs,
      timer: null, pollTimer: null, docId: payload?.docId, versionId: payload?.versionId, safeOriginalName,
    };
    entry.watcher = fs.watch(scratchDir, (_eventType, filename) => {
      // Node explicitly documents that `filename` is not guaranteed on every
      // platform/filesystem (e.g. some network shares, or certain Windows
      // antivirus/sync-filter drivers) — treat a missing filename as "might be
      // ours" rather than silently dropping the save, which previously made
      // Office saves appear to do nothing.
      if (filename && filename !== scratchName) return;
      if (entry.timer) clearTimeout(entry.timer);
      // Debounce: editors fire several change events per save (truncate, write,
      // rename); wait for the burst to settle before reading the file back.
      entry.timer = setTimeout(() => syncScratchIfChanged(watchId, entry), 1500);
    });
    // Belt-and-braces poll: fs.watch reliably fires in this sandbox and in most
    // desktop environments, but is a known weak point on Windows with network
    // drives, some antivirus products, and OneDrive/cloud-sync filter drivers,
    // where rename events can be delayed, coalesced, or dropped entirely. A
    // cheap mtime poll every 3s guarantees a save is eventually picked up even
    // if the native watch never fires.
    entry.pollTimer = setInterval(() => syncScratchIfChanged(watchId, entry), 3000);
    officeWatchers.set(watchId, entry);
    bootLog('office-edit watch started', { watchId, scratchPath });
    return { ok: true, watchId };
  } catch (err) {
    bootLog('open-in-office failed', String(err));
    return { ok: false, error: String(err) };
  }
});

// Manual fallback for when the automatic watch/poll hasn't picked up a save
// yet (or the user just wants to force a re-check right after saving in
// Office) — reads the scratch file back unconditionally and re-syncs it.
ipcMain.handle('sech-lims:office-check-now', (_event, watchId: string) => {
  const entry = officeWatchers.get(watchId);
  if (!entry) return { ok: false, error: 'Not watching this file anymore.' };
  syncScratchIfChanged(watchId, entry, true);
  return { ok: true };
});

ipcMain.on('sech-lims:stop-office-watch', (_event, watchId: string) => {
  const entry = officeWatchers.get(watchId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  if (entry.pollTimer) clearInterval(entry.pollTimer);
  try { entry.watcher.close(); } catch { /* already closed */ }
  officeWatchers.delete(watchId);
  bootLog('office-edit watch stopped', { watchId });
});

app.on('before-quit', () => {
  quitting = true;
  for (const entry of officeWatchers.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.pollTimer) clearInterval(entry.pollTimer);
    try { entry.watcher.close(); } catch { /* ignore */ }
  }
  officeWatchers.clear();
});

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    bootLog('second-instance: focused existing window');
  }
});

process.on('uncaughtException', (err) => {
  bootLog('uncaughtException', String(err), (err as Error)?.stack ?? '');
  try {
    dialog.showErrorBox(
      'SECH_LIMS by Nickland — fatal error',
      `An unexpected error occurred.\n\n${String(err)}\n\nCheck the log at:\n${bootLogPath}`
    );
  } catch { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  bootLog('unhandledRejection', String(reason));
});

async function loadRemote(url: string) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    bootLog('thin-client: loading remote Host UI', url);
    await mainWindow.loadURL(url);
    bootLog('thin-client: remote Host UI load completed');
  } catch (err) {
    bootLog('thin-client: remote Host UI load failed', String(err));
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(errorDataUrl(
        `Could not reach the SECH_LIMS Host at ${url}\n${String(err)}\n\n` +
        `Check that the Host PC is on and reachable on the network, that the Host ` +
        `API is exposed to the LAN (SECH_LIMS_API_HOST=0.0.0.0) with its port ` +
        `allowed through the firewall, and that SECH_LIMS_HOST_URL is correct.`
      ));
    }
  }
}

async function bootSequence() {
  // 1. Open the window with a themed splash so the user immediately sees a
  //    branded loading screen (never a blank or white window).
  await createWindow();

  // Thin-client mode: skip the embedded API entirely and load the remote Host UI.
  if (clientHostUrl) {
    bootLog('thin-client mode enabled → Host', clientHostUrl);
    process.env.SECH_LIMS_API_URL = clientApiBase; // best-effort for same-process readers
    await loadRemote(`${clientHostUrl}/`);
    return;
  }

  // 2. Start the embedded API (which also serves the renderer), with retry.
  const result = await bootApiWithRetry();

  // 3. Either load the real UI from the API origin, or show a themed error.
  if (result.ok && result.state) {
    await loadRenderer(result.state);
  } else {
    const message = result.error ?? 'The local service did not start.';
    bootLog('startup aborted (API failed)', message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(errorDataUrl(message));
    }
  }
}

app.whenReady().then(async () => {
  try {
    // The tray first, so the host is reachable from it even if the window
    // itself fails to come up.
    createTray();
    registerAutoStartOnce();
    await bootSequence();
  } catch (err) {
    bootLog('unexpected startup error', String(err));
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { await mainWindow.loadURL(errorDataUrl(String(err))); } catch { /* ignore */ }
    } else {
      try { dialog.showErrorBox('SECH_LIMS startup error', String(err)); } catch { /* ignore */ }
    }
  }
});

/*
 * The window closing is not the host closing.
 *
 * It used to be: the last window going left the process to quit, and with it
 * went every analyser connection, the middleware and the service the benches'
 * extensions read from. The tray keeps it alive instead, and quitting is a
 * decision somebody makes from there.
 */
app.on('window-all-closed', () => {
  if (quitting && process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    bootLog('activate: re-creating window');
    void bootSequence();
  }
});
