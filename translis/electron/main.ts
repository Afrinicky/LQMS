/**
 * The TransLis desktop shell.
 *
 * One window over an embedded host, and very little else. The SECHLIMS shell
 * carries an Office round-trip, a document watcher, a thin-client mode, a
 * backup menu and a boot log; none of that belongs in a middleware that a
 * facility installs on one computer and leaves running.
 *
 * What it does keep is the part that matters on an unattended machine: the
 * window closing does not stop the host. An analyser transmits when it
 * transmits, and somebody shutting the window at the end of a shift must not
 * be the reason a night's results went nowhere. The application lives in the
 * tray and the host keeps listening until the computer is shut down.
 */
import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';

// Before anything that reads where the database lives.
if (!process.env.SECH_LIMS_DATA_DIR) {
  process.env.SECH_LIMS_DATA_DIR = path.join(app.getPath('userData'), 'data');
}
process.env.SECH_LIMS_PRODUCT_NAME = 'TransLis';

const here = path.dirname(fileURLToPath(import.meta.url));

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: Server | undefined;
let baseUrl = '';
/** Set when the user really means to leave, as against closing the window. */
let quitting = false;

/** Where the built renderer is, in the packaged app and when run from source. */
function rendererDir(): string | null {
  const candidates = [
    process.env.TRANSLIS_RENDERER_DIR,
    path.resolve(here, '../../dist-translis'),
    path.resolve(here, '../../../dist-translis'),
    path.resolve(process.cwd(), 'dist-translis'),
  ].filter(Boolean) as string[];
  return candidates.find(dir => fs.existsSync(path.join(dir, 'index.html'))) ?? null;
}

/**
 * Start the embedded host, trying a few ports.
 *
 * A busy port here is usually a second copy of TransLis already running, and
 * the honest thing is to move rather than to fail: the analysers are
 * configured against a port, so the one that got there first keeps it.
 */
async function startHost(): Promise<string> {
  const dir = rendererDir();
  if (dir) process.env.TRANSLIS_RENDERER_DIR = dir;

  const { createTransLisServer } = await import('../server/index.js');
  const { listenHost, listenPort } = await import('../server/network.js');
  const { startTransLisServices } = await import('../server/services.js');
  const { getDb } = await import('../../server/db/database.js');

  const host = listenHost();
  const wanted = listenPort();
  const app_ = createTransLisServer();

  for (let port = wanted; port < wanted + 5; port += 1) {
    try {
      server = await new Promise<Server>((resolve, reject) => {
        const s = app_.listen(port, host) as unknown as Server;
        s.once('listening', () => resolve(s));
        s.once('error', reject);
      });
      startTransLisServices(getDb);
      // The window must reach the host over loopback whatever it is bound to:
      // 0.0.0.0 exposes it to the network but is not itself connectable.
      const reachable = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      console.log(`[translis] host listening on http://${host}:${port}`);
      return `http://${reachable}:${port}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    }
  }
  throw new Error(`No free port between ${wanted} and ${wanted + 4}.`);
}

/*
 * No menu bar.
 *
 * File, Edit, View, Window and Help are Electron's defaults, and none of them
 * do anything TransLis needs: there is no file to open and no document to
 * edit. Removing the menu is what makes the window frameless rather than
 * frameless-with-a-menu-bar-on-top, and the few entries worth keeping — zoom,
 * reload, developer tools — stay on their keyboard shortcuts.
 */
Menu.setApplicationMenu(null);

/*
 * The window's own controls, driven from the title bar the application draws.
 * Nothing else is exposed: these three verbs and the state of the one that
 * toggles. Registered once — createWindow runs again after the window has been
 * closed, and ipcMain.handle refuses a second handler for the same channel.
 *
 * They act on the window that asked: the application's, or the print
 * window's, each of which draws its own title bar.
 */
ipcMain.handle('translis:window', (event, action: string) => {
  const target = BrowserWindow.fromWebContents(event.sender) ?? window;
  if (!target || target.isDestroyed()) return { maximized: false };
  if (action === 'minimise') target.minimize();
  else if (action === 'maximise') { target.isMaximized() ? target.unmaximize() : target.maximize(); }
  else if (action === 'close') target.close();
  return { maximized: target.isMaximized() };
});

/*
 * What is left of the menu bar, behind one button on the title bar. The
 * entries are those of Electron's defaults that TransLis has any use for:
 * the view controls and the two support entries. File, Edit and Window are
 * not among them.
 */
ipcMain.handle('translis:menu', (_event, at: { x?: number; y?: number } | undefined) => {
  if (!window) return null;
  const host = window;
  const menu = Menu.buildFromTemplate([
    { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => host.webContents.reload() },
    { type: 'separator' },
    { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', role: 'zoomIn' },
    { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', role: 'zoomOut' },
    { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', role: 'resetZoom' },
    { type: 'separator' },
    { label: 'Full Screen', accelerator: process.platform === 'darwin' ? 'Ctrl+Cmd+F' : 'F11', role: 'togglefullscreen' },
    { label: 'Developer Tools', accelerator: process.platform === 'darwin' ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: () => host.webContents.toggleDevTools() },
    { type: 'separator' },
    { label: 'Quit TransLis', accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q', click: () => { quitting = true; app.quit(); } },
  ]);
  menu.popup({
    window: host,
    x: typeof at?.x === 'number' ? Math.round(at.x) : undefined,
    y: typeof at?.y === 'number' ? Math.round(at.y) : undefined,
  });
  return null;
});

/*
 * Printing a report.
 *
 * The page hands over the finished document and the shell prints it. Opening
 * an empty window from the page and printing from inside it, as a browser
 * does, could leave the person with nothing to see: from this frameless
 * window the new one opened wherever the system put it, and a print that
 * failed said so nowhere. Here the report opens over TransLis itself, the
 * system's print dialog opens over the report, and the answer says whether it
 * printed, was cancelled, or why it failed.
 *
 * The document is written to a temporary file rather than passed as a data
 * address, because a report carrying a crest and scattergrams can be larger
 * than an address may be. It is removed once the dialog closes.
 */
const PRINT_PAPERS = new Set(['A4', 'A5', 'Letter']);

ipcMain.handle('translis:print', async (event, request: { html?: string; title?: string; paper?: string } | undefined) => {
  const html = String(request?.html ?? '');
  if (!html.trim()) return { ok: false, reason: 'There was nothing to print.' };
  const paper = PRINT_PAPERS.has(String(request?.paper)) ? String(request?.paper) : 'A4';
  const owner = BrowserWindow.fromWebContents(event.sender) ?? window ?? undefined;

  const file = path.join(app.getPath('temp'), `translis-report-${process.pid}-${Date.now()}.html`);
  try { fs.writeFileSync(file, html, 'utf8'); }
  catch (e) { return { ok: false, reason: `The report could not be prepared for printing: ${(e as Error).message}` }; }

  const area = owner?.getBounds();
  const width = 860;
  const height = area ? Math.max(480, Math.min(1080, area.height - 60)) : 960;
  const sheet = new BrowserWindow({
    parent: owner,
    show: false,
    width,
    height,
    x: area ? Math.round(area.x + Math.max(0, (area.width - width) / 2)) : undefined,
    y: area ? Math.round(area.y + Math.max(0, (area.height - height) / 2)) : undefined,
    title: String(request?.title || 'TransLis report').slice(0, 120),
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // The report is a document. It opens nothing and goes nowhere.
  sheet.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  sheet.webContents.on('will-navigate', navigation => navigation.preventDefault());

  try {
    await sheet.loadFile(file);
    sheet.show();
    sheet.focus();
    const outcome = await new Promise<{ success: boolean; reason: string }>(resolve => {
      sheet.webContents.print(
        { silent: false, printBackground: true, pageSize: paper as 'A4' | 'A5' | 'Letter', margins: { marginType: 'none' } },
        (success, failureReason) => resolve({ success, reason: String(failureReason ?? '') }),
      );
    });
    if (outcome.success) return { ok: true };
    if (/cancel/i.test(outcome.reason)) return { ok: false, cancelled: true };
    /*
     * No printer installed at all. The system dialog is never opened then, and
     * the button reads Print / PDF, so the report is offered as a PDF instead
     * of the person being told only that nothing could be printed.
     */
    if (/no printers|enumerate printers/i.test(outcome.reason)) {
      const name = String(request?.title || 'Laboratory report').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 100) || 'Laboratory report';
      const choice = await dialog.showSaveDialog(sheet, {
        title: 'No printer is installed. Save the report as a PDF',
        defaultPath: path.join(app.getPath('documents'), `${name}.pdf`),
        filters: [{ name: 'PDF document', extensions: ['pdf'] }],
      });
      if (choice.canceled || !choice.filePath) return { ok: false, cancelled: true };
      const pdf = await sheet.webContents.printToPDF({
        printBackground: true, preferCSSPageSize: true, pageSize: paper as 'A4' | 'A5' | 'Letter',
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      fs.writeFileSync(choice.filePath, pdf);
      return { ok: true, savedTo: choice.filePath };
    }
    return { ok: false, reason: outcome.reason || 'The printer did not accept the report.' };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  } finally {
    if (!sheet.isDestroyed()) sheet.destroy();
    fs.unlink(file, () => { /* a temporary file that is already gone */ });
    owner?.focus();
  }
});

function createWindow() {
  window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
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
    title: 'TransLis',
    /*
     * Frameless, with the window's own controls drawn by the application so
     * they match it. `titleBarStyle: 'hidden'` keeps the system's traffic
     * lights on macOS, where removing them is not done; Windows and Linux get
     * nothing and the application supplies its own.
     */
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 14 } : undefined,
    backgroundColor: '#0F1724',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const tellRenderer = () => window?.webContents.send('translis:window-state', { maximized: window?.isMaximized() });
  window.on('maximize', tellRenderer);
  window.on('unmaximize', tellRenderer);

  /*
   * Opened at login, TransLis stays in the tray. Started by a person, it
   * shows itself. Either way the host behind it is already receiving.
   */
  window.once('ready-to-show', () => {
    if (startedHidden() || !window) return;
    window.setSkipTaskbar(false);
    window.show();
  });
  void window.loadURL(baseUrl);

  // Closing the window leaves the host running. An analyser does not wait for
  // somebody to be looking at a screen.
  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  window.on('closed', () => { window = null; });

  /*
   * A link to somewhere else opens in the real browser. The application's own
   * windows do not.
   *
   * "Anything that is not our base URL is external" was wrong, and it broke
   * printing. A printable report is opened as an EMPTY window that the page
   * then writes the report into — `window.open('', '_blank')`, which the
   * browser reports as `about:blank` — and a downloaded file is opened from a
   * `blob:` URL. Neither starts with the base URL, so both were handed to
   * Windows as if they were web addresses. Windows has nothing registered for
   * `about:blank` or `blob:`, so it answered that there is no application
   * associated with the link, and the report never appeared. It depended on
   * the machine, which is why it worked for some people and not others.
   *
   * These three schemes are the application's own content and are opened as
   * application windows. Only a real http(s) address somewhere else is handed
   * to the browser.
   */
  window.webContents.setWindowOpenHandler(({ url }) => {
    // The print page opens as the print window, with its own title bar.
    const printing = printAddress(url);
    if (printing) { openPrintWindow(printing); return { action: 'deny' }; }
    const own = url === 'about:blank' || url.startsWith('blob:') || url.startsWith('data:');
    if (own || url.startsWith(baseUrl)) return { action: 'allow' };
    void shell.openExternal(url);
    return { action: 'deny' };
  });
}

function show() {
  if (!window) { createWindow(); return; }
  if (window.isMinimized()) window.restore();
  // Opened at login it was kept out of the taskbar; asked for by a person it
  // belongs there like any other window.
  window.setSkipTaskbar(false);
  window.show();
  window.focus();
}

/* ============================================================================
   Starting with the computer
   ----------------------------------------------------------------------------
   TransLis receives from the analysers, so it has to be running when they
   transmit — and nobody is going to remember to start it every morning. It
   registers itself to open at login FOR THE SIGNED-IN USER, which needs no
   administrator rights: on a hospital machine where the bench account cannot
   install anything, a per-machine entry would simply fail to be written.
   Started that way it opens straight to the tray, so switching the computer on
   does not put a window in front of whoever is using it.

   Registered once, the first time TransLis runs, and not again — so somebody
   who turns it off in Settings does not find it turned back on tomorrow.

   None of this touches SECHLIMS, which is started and stopped by hand on
   purpose.
   ========================================================================= */
const AUTOSTART_DECIDED = 'translis.autostart.decided';

function autoStartSupported(): boolean {
  // Linux has no single answer and macOS is not a deployment target here.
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
    app.setLoginItemSettings({
      openAtLogin: enabled,
      // Opens to the tray rather than putting a window in front of somebody
      // who was switching the computer on to do something else.
      args: ['--hidden'],
    });
    return autoStartEnabled();
  } catch { return false; }
}

/** Register on the first run only, so a later choice to turn it off sticks. */
function registerAutoStartOnce(): void {
  if (!autoStartSupported()) return;
  try {
    const settingsFile = path.join(app.getPath('userData'), 'startup.json');
    if (fs.existsSync(settingsFile)) return;
    setAutoStart(true);
    fs.writeFileSync(settingsFile, JSON.stringify({ [AUTOSTART_DECIDED]: true }, null, 2));
  } catch { /* a convenience; never a reason not to start */ }
}

/** Was this launch the computer starting up, rather than somebody opening it? */
function startedHidden(): boolean {
  return process.argv.includes('--hidden');
}

/**
 * The icon the tray entry shows.
 *
 * It is read from disk at runtime, and it used to be read out of
 * build-resources — which is a BUILD resource. electron-builder takes the
 * application icon from there and packages none of it, and the path was
 * resolved from the compiled main.js as though the two sat together, which
 * they never did. So the file was absent in dev and absent again in an
 * installed TransLis, the empty fallback was taken every time, and the entry
 * sat in the Windows tray with its tooltip and no icon.
 *
 * It is now copied beside main.js at build time, as the preload is, and read
 * from there. The source in build-resources is still the one icon: the build
 * copies it rather than a second file being kept in step by hand.
 */
function trayIcon() {
  const candidates = [
    // Packaged, and in the compiled output during development.
    path.join(here, 'tray.png'),
    // Running from a source tree that has not been through the build step.
    path.resolve(here, '../../../build-resources/translis/tray.png'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const image = nativeImage.createFromPath(candidate);
    // A file that is not a readable image loads as an empty one.
    if (!image.isEmpty()) return image;
  }
  // A tray entry with no icon still carries its menu, and a missing icon must
  // not stop the application starting.
  return nativeImage.createEmpty();
}

/**
 * The live transmission window, opened from the tray.
 *
 * A window of its own rather than the application: the person at the
 * analyser's keyboard wants to know whether it is transmitting, and making
 * them open TransLis and sign in to watch a log that is already scrolling
 * past inside the machine in front of them is a toll on the one question the
 * tray exists to answer.
 *
 * It reads two endpoints that answer only to this computer and change
 * nothing. One window at a time: asking again raises the one already open.
 */
let liveWindow: BrowserWindow | null = null;

function openLiveTransmission(): void {
  if (liveWindow && !liveWindow.isDestroyed()) {
    if (liveWindow.isMinimized()) liveWindow.restore();
    liveWindow.show();
    liveWindow.focus();
    return;
  }

  liveWindow = new BrowserWindow({
    width: 760,
    height: 520,
    minWidth: 480,
    minHeight: 320,
    title: 'TransLis — live transmission',
    backgroundColor: '#0F1724',
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  liveWindow.on('closed', () => { liveWindow = null; });
  // It opens one window, the print window, and nothing else.
  liveWindow.webContents.setWindowOpenHandler(({ url }) => {
    const printing = printAddress(url);
    if (printing) openPrintWindow(printing);
    return { action: 'deny' };
  });
  void liveWindow.loadFile(path.join(here, 'live.html'), { query: { base: baseUrl } });
}

/**
 * The print window.
 *
 * A window of its own over the host's print page, as the live transmission
 * window is a window of its own: the details a report needs are completed
 * there, the report is authorised and commented on, and it is printed. It is
 * opened from the live transmission window and from the application, and it
 * is signed in as the application is; where nobody is, it asks.
 *
 * One at a time. Asked again for something else, the window already open
 * loads the new request, and asks first where changes in it are not saved.
 */
let printWindow: BrowserWindow | null = null;

/** The host's own print page, or nothing: no other address opens here. */
function printAddress(url: string): string | null {
  try {
    const target = new URL(url);
    if (target.origin !== new URL(baseUrl).origin) return null;
    if (target.pathname !== '/print-window' && !/^\/r\/[\w-]+$/.test(target.pathname)) return null;
    return target.href;
  } catch {
    return null;
  }
}

function openPrintWindow(url: string): void {
  if (printWindow && !printWindow.isDestroyed()) {
    const open = printWindow;
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    const now = new URL(open.webContents.getURL() || baseUrl);
    const asked = new URL(url);
    if (now.pathname + now.search !== asked.pathname + asked.search) {
      // Refused when the person chooses to stay with changes not yet saved.
      open.loadURL(url).catch(() => { /* stayed */ });
    }
    return;
  }

  const area = window && !window.isDestroyed() ? window.getBounds() : null;
  const width = 1280;
  const height = 860;
  printWindow = new BrowserWindow({
    width,
    height,
    x: area ? Math.round(area.x + Math.max(0, (area.width - width) / 2)) : undefined,
    y: area ? Math.round(area.y + Math.max(0, (area.height - height) / 2)) : undefined,
    minWidth: 760,
    minHeight: 560,
    show: false,
    title: 'Laboratory reports',
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 14 } : undefined,
    backgroundColor: '#0F1724',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const opened = printWindow;

  const tellRenderer = () => {
    if (!opened.isDestroyed()) opened.webContents.send('translis:window-state', { maximized: opened.isMaximized() });
  };
  opened.on('maximize', tellRenderer);
  opened.on('unmaximize', tellRenderer);
  opened.once('ready-to-show', () => { opened.show(); opened.focus(); });
  opened.on('closed', () => { if (printWindow === opened) printWindow = null; });

  /*
   * Changes not yet saved. The page says so before it is closed or reloaded,
   * and the shell asks, because a window that stays open without a word
   * looks like a window that does not close.
   */
  opened.webContents.on('will-prevent-unload', event => {
    const answer = dialog.showMessageBoxSync(opened, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      title: 'Leave the print window?',
      message: 'Changes not yet saved in this window will be discarded.',
    });
    if (answer === 0) event.preventDefault();
  });

  // A link elsewhere opens in the browser. The window opens no window of its own.
  opened.webContents.setWindowOpenHandler(({ url: asked }) => {
    const printing = printAddress(asked);
    if (printing) openPrintWindow(printing);
    else if (/^https?:/i.test(asked) && !asked.startsWith(baseUrl)) void shell.openExternal(asked);
    return { action: 'deny' };
  });

  void opened.loadURL(url);
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('TransLis — receiving from the analysers');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open live transmission', click: openLiveTransmission },
    { label: 'Open TransLis', click: show },
    { type: 'separator' },
    { label: `Host: ${baseUrl}`, enabled: false },
    {
      label: 'Start when this computer starts',
      type: 'checkbox',
      checked: autoStartEnabled(),
      click: menuItem => { menuItem.checked = setAutoStart(menuItem.checked); },
    },
    { type: 'separator' },
    {
      label: 'Quit — stops receiving',
      click: () => {
        const answer = dialog.showMessageBoxSync({
          type: 'warning',
          buttons: ['Keep running', 'Quit'],
          defaultId: 0,
          cancelId: 0,
          title: 'Quit TransLis?',
          message: 'Quitting stops TransLis receiving from the analysers.',
          detail: 'Anything an analyser transmits while it is closed will not be collected. '
            + 'Closing the window instead leaves it running in the background.',
        });
        if (answer === 1) { quitting = true; app.quit(); }
      },
    },
  ]));
  /*
   * A press of the icon opens the live transmission, not the application.
   *
   * That is what the icon is for: the analyser's PC runs this in the
   * background all day and the only question anybody asks of it from the
   * tray is whether results are coming in. The application is a right-click
   * away, with everything else.
   */
  tray.on('click', openLiveTransmission);
  tray.on('double-click', openLiveTransmission);
}

// One instance. A second launch raises the window the first one owns rather
// than starting a host that would find every port taken.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', show);

  app.whenReady().then(async () => {
    try {
      baseUrl = await startHost();
      process.env.TRANSLIS_API_URL = `${baseUrl}/api`;
      createWindow();
      createTray();
      registerAutoStartOnce();
    } catch (e) {
      dialog.showErrorBox('TransLis could not start',
        `${e instanceof Error ? e.message : String(e)}\n\nData folder: ${process.env.SECH_LIMS_DATA_DIR}`);
      app.quit();
    }
  });

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); else show(); });
  // No window-all-closed quit: the host outlives the window on purpose.
  app.on('before-quit', () => { quitting = true; server?.close(); });
}
