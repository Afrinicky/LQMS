// CommonJS preload. The root package.json sets "type": "module", so a preload
// compiled from TypeScript would be treated as ESM by Node and rejected by
// Electron. Hand-authored .cjs guarantees a CommonJS file in the asar.
//
// It exposes one thing: where the API is. The renderer shares SECHLIMS's own
// api service, which reads `window.sechLims.apiBaseUrl` — so TransLis fills in
// the same key rather than inventing a second one the shared code would have
// to learn about.
const { contextBridge, ipcRenderer } = require('electron');

const envUrl = process.env.TRANSLIS_API_URL || '';
const port = process.env.TRANSLIS_PORT || '4330';
// A bind address of 0.0.0.0 exposes the host to the network but is not itself
// connectable; the window must always reach it over loopback.
const apiBaseUrl = (envUrl || `http://127.0.0.1:${port}/api`)
  .replace('://0.0.0.0:', '://127.0.0.1:')
  .replace('://[::]:', '://127.0.0.1:');

contextBridge.exposeInMainWorld('sechLims', { apiBaseUrl });
/*
 * The window's own controls. The frame is drawn by the application, so the
 * three verbs a title bar needs are exposed and nothing else: no file access,
 * no shell, no arbitrary channel.
 */
const windowControls = {
  minimise: () => ipcRenderer.invoke('translis:window', 'minimise'),
  maximise: () => ipcRenderer.invoke('translis:window', 'maximise'),
  close: () => ipcRenderer.invoke('translis:window', 'close'),
  // What is left of the menu bar, opened from the title bar's one menu button.
  // The main process owns the entries; the renderer only says where to put it.
  menu: (at) => ipcRenderer.invoke('translis:menu', {
    x: Number(at && at.x) || 0,
    y: Number(at && at.y) || 0,
  }),
  onStateChange: (handler) => {
    const listener = (_event, state) => handler(state);
    ipcRenderer.on('translis:window-state', listener);
    return () => ipcRenderer.removeListener('translis:window-state', listener);
  },
};

/*
 * Printing, done by the shell.
 *
 * A report used to be printed by opening an empty window, writing the report
 * into it and calling the browser's print from inside. From the frameless
 * TransLis window that could end with nothing on the screen at all: the new
 * window opened wherever the system put it, possibly behind the application
 * or on another display, and a print that failed said so nowhere. The shell
 * now opens the report over the application, prints it, and answers with what
 * happened. The page hands over the finished document; nothing else crosses.
 */
const print = (request) => ipcRenderer.invoke('translis:print', {
  html: String((request && request.html) || ''),
  title: String((request && request.title) || ''),
  paper: String((request && request.paper) || ''),
});

contextBridge.exposeInMainWorld('transLis', {
  apiBaseUrl, product: 'TransLis', framed: true, window: windowControls, print,
});
