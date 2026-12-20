/**
 * The bubble is on the page, whatever the host is doing.
 *
 * ----------------------------------------------------------------------------
 * The fault
 * ----------------------------------------------------------------------------
 * A bench reported the bubble missing for ten minutes at a time on a site the
 * filler was turned on for, and the toolbar popup opening on a panel with
 * nothing in it and nothing to press.
 *
 * One cause for both. No call to the host had a deadline. A host that is
 * unreachable through a firewall does not refuse a connection — the packets
 * are dropped, so there is no answer and no error either, and the fetch never
 * finishes. The content script awaited that call BEFORE it mounted anything
 * and before it installed its watchers, so nothing appeared and nothing was
 * left running that would ever put a bubble there. The popup awaited the same
 * call and painted nothing.
 *
 * What this establishes: with a host that accepts the connection and then
 * says nothing — which is what a firewalled host looks like to a browser —
 * the bubble is still on the page, and it comes back when the page throws it
 * off.
 *
 *   npx tsx scripts/filler-bubble-check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const EXT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'extension');

console.log('\nEvery call to the host has a deadline');
console.log('-------------------------------------');
{
  const background = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
  const code = background.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const bare = [...code.matchAll(/await fetch\(/g)].length;
  // One: the single call inside fetchWithTimeout itself, which carries the signal.
  check('no call to the host is made without one', bare <= 1, `${bare} bare fetch call(s)`);
  check('the helper aborts rather than waiting forever', /AbortController/.test(code));
  check('and says so differently from a refusal', /code:\s*'timeout'/.test(code));

  const popup = fs.readFileSync(path.join(EXT, 'popup.js'), 'utf8');
  check('the popup gives up on the worker rather than sitting blank',
    /ASK_TIMEOUT_MS/.test(popup), 'popup.js still waits forever for an answer');
  check('and never leaves its panel empty',
    /Checking this page/.test(popup) && /Nothing could be checked/.test(popup));
}

console.log('\nThe bubble is mounted before anything that can hang');
console.log('----------------------------------------------------');
{
  const bubble = fs.readFileSync(path.join(EXT, 'bubble.js'), 'utf8');
  const start = bubble.lastIndexOf('void (async () => {');
  const tail = bubble.slice(start);
  const mountAt = tail.indexOf('mount()');
  const watchAt = tail.indexOf('watchNavigation()');
  const evalAt = tail.indexOf('await evaluate()');
  check('mount comes first', mountAt >= 0 && mountAt < evalAt, `mount ${mountAt}, evaluate ${evalAt}`);
  check('then the watchers', watchAt >= 0 && watchAt < evalAt, `watchers ${watchAt}, evaluate ${evalAt}`);
  check('and a throw from evaluate cannot take the page down with it',
    /catch \(error\) \{[\s\S]{0,200}standBy\(\)/.test(tail));
}

console.log('\nThe print button beside the live transmissions');
console.log('----------------------------------------------');
{
  const bubble = fs.readFileSync(path.join(EXT, 'bubble.js'), 'utf8');
  const header = bubble.match(/<div class="hd">[\s\S]*?<\/div>/)?.[0] ?? '';
  check('the header carries a print button immediately before the live button',
    /<button class="print[^"]*"[^>]*>\$\{PRINT\}<\/button>\s*<button class="live"/.test(header));
  check('and it stays hidden until the host says this person may print', /<button class="print hidden"/.test(header)
    && /verdict\?\.mayPrint/.test(bubble));
  check('it opens the print window through the worker', /ask\('openPrintWindow', request\)/.test(bubble));
  check('the live panel has a print button of its own, for the analyser chosen there',
    /class="lvprint/.test(bubble) && /ask\('openPrintWindow', \{ linkId: Number\(liveLinkId\) \|\| null \}\)/.test(bubble));
  check('nothing is printed from inside the form any more', !/print\.html/.test(bubble) && !/data-ask-field="/.test(bubble));
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  check('the extension exposes no page to the forms', !(manifest.web_accessible_resources ?? []).length);
  check('and carries no print page', !fs.existsSync(path.join(EXT, 'print.html')) && !fs.existsSync(path.join(EXT, 'print.js')));
  const background = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
  check('the worker asks the host for a sign-in code for the window', /call\('\/auth\/handoff', \{ method: 'POST'/.test(background));
  check('and opens the print page with the code after the #, never a token',
    /\/print-window\?opened=\$\{Date\.now\(\)\}#handoff=\$\{encodeURIComponent\(handoff\.code\)\}/.test(background)
    && !/print-window[^`]*sessionToken/.test(background));
  check('as a window of its own, one at a time', /chrome\.windows\.create\(\{ url, type: 'popup'/.test(background)
    && /heldPrintWindow\(\)/.test(background));
}

/* ==========================================================================
   In a real browser, against a host that never answers
   ======================================================================= */
console.log('\nOn a page, with the host unreachable');
console.log('-------------------------------------');

const require_ = createRequire(import.meta.url);
let chromium = null;
try { chromium = require_('playwright').chromium; } catch { chromium = null; }
const headed = (() => {
  try { execFileSync('which', ['xvfb-run'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
if (!chromium || !headed) {
  console.log('  SKIP  this needs Playwright and a display; an extension will not load headless');
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

/* A host that accepts the connection and then says nothing at all. */
const blackhole = net.createServer(socket => { socket.on('error', () => {}); });
await new Promise(r => blackhole.listen(0, '127.0.0.1', r));

const page_server = http.createServer((_q, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Enter Laboratory Results</h1>'
    + '<table><tr><td>UREA</td><td><input></td></tr></table></body></html>');
});
await new Promise(r => page_server.listen(0, '127.0.0.1', r));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-bubble-'));
const copy = path.join(work, 'extension');
const profile = path.join(work, 'profile');
fs.cpSync(EXT, copy, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(copy, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['http://127.0.0.1/*'];
fs.writeFileSync(path.join(copy, 'manifest.json'), JSON.stringify(manifest, null, 2));

let ctx = null;
try {
  ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [`--disable-extensions-except=${copy}`, `--load-extension=${copy}`, '--no-sandbox'],
  });
  const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 20_000 });
  await worker.evaluate(async host => {
    await chrome.storage.local.set({ host, bubbleEnabled: true, sessionToken: 'x', user: { fullName: 'Test' } });
  }, `http://127.0.0.1:${blackhole.address().port}`);
  await new Promise(r => setTimeout(r, 1200));

  const page = await ctx.newPage();
  const began = Date.now();
  await page.goto(`http://127.0.0.1:${page_server.address().port}/results`, { waitUntil: 'domcontentloaded' });

  const present = () => page.evaluate(() => Boolean(document.getElementById('sechlims-result-filler')));
  let appeared = null;
  for (let i = 0; i < 40 && appeared === null; i++) {
    if (await present()) appeared = Date.now() - began;
    else await page.waitForTimeout(250);
  }
  /*
   * The host is swallowing every request and will answer nothing. The bubble
   * still belongs on the page, and quickly: it is not waiting on an answer
   * to know that it exists.
   */
  check('the bubble appears even though the host never answers',
    appeared !== null, 'nothing appeared within 10 seconds');
  check('and without waiting on the host to time out',
    appeared !== null && appeared < 5_000, `${appeared} ms`);

  if (appeared !== null) {
    await page.evaluate(() => { document.body.innerHTML = '<p>the page redrew itself</p>'; });
    let back = null;
    for (let i = 0; i < 24 && back === null; i++) {
      if (await present()) back = i * 250;
      else await page.waitForTimeout(250);
    }
    check('a page that tears out its own body does not keep it off',
      back !== null, 'the bubble did not come back within 6 seconds');
  }
} finally {
  if (ctx) await ctx.close().catch(() => {});
  page_server.close();
  blackhole.close();
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* a temporary folder */ }
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
