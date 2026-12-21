/**
 * The live transmissions view in the Result Filler's panel.
 *
 * Two faults from the bench are guarded here.
 *
 *   The live button opened a tab on the host. The browser's own session is
 *   not the extension's, so the tab landed on a login page. The view is now
 *   read through the extension's session and drawn in the panel.
 *
 *   A window onto the transmissions is not a place to change them. The view
 *   is read-only by construction: one control chooses which analyser to
 *   watch, one button opens the print window, and nothing on it writes to
 *   the host.
 *
 * A third rule is guarded with them. The panel is an operational surface, not
 * a settings screen: appearance is set under Analyser Transmission &
 * Middleware → Result Filler → Display, and the panel only reads it.
 *
 *   npx tsx scripts/live-transmissions-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const here = path.dirname(fileURLToPath(import.meta.url));
const read = name => fs.readFileSync(path.join(here, '..', 'extension', name), 'utf8');
const background = read('background.js');
const bubble = read('bubble.js');

/** One function, lifted verbatim out of the extension so the real code runs. */
function lift(source, name) {
  const start = source.indexOf(`\n  function ${name}(`);
  if (start < 0) throw new Error(`${name} is no longer in the extension — this check is testing nothing.`);
  let depth = 0, started = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') { depth++; started = true; }
    else if (source[i] === '}') { depth--; if (started && depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`${name} could not be read out of the extension.`);
}

/** The body of one handler on the background's message table. */
function liftHandler(name) {
  const start = background.indexOf(`\n  async ${name}(`);
  if (start < 0) throw new Error(`${name} is no longer in background.js — this check is testing nothing.`);
  let depth = 0, started = false;
  for (let i = start; i < background.length; i++) {
    if (background[i] === '{') { depth++; started = true; }
    else if (background[i] === '}') { depth--; if (started && depth === 0) return background.slice(start, i + 1); }
  }
  throw new Error(`${name} could not be read out of background.js.`);
}

console.log('\nThe view is read, not opened');
console.log('----------------------------');
check('the live transmissions are read through the extension',
  /async liveLinks\(/.test(background) && /async liveEvents\(/.test(background));
check('no tab is opened on the host for them',
  !/tabs\.create/.test(background), 'background.js still opens a tab');
check('and the old handler is gone', !/openLive/.test(background) && !/openLive/.test(bubble));

console.log('\nNothing on the view writes to the host');
console.log('--------------------------------------');
for (const name of ['liveLinks', 'liveEvents']) {
  const body = liftHandler(name);
  const verbs = body.match(/method:\s*'(\w+)'/g) || [];
  check(`${name} issues no POST, PUT, PATCH or DELETE`, verbs.length === 0, verbs.join(', '));
}
// Opening the print window asks the host for a one-time sign-in code and
// nothing else; the window itself is where a report is completed.
const printHandler = liftHandler('openPrintWindow');
const printCalls = [...printHandler.matchAll(/call\('([^']+)'(?:,\s*\{\s*method:\s*'(\w+)')?/g)].map(m => `${m[2] ?? 'GET'} ${m[1]}`);
check('opening the print window asks only for a sign-in code',
  printCalls.length === 1 && printCalls[0] === 'POST /auth/handoff', printCalls.join(', '));
const liveSection = bubble.slice(bubble.indexOf('async function toggleLive('), bubble.indexOf('function liveTone('));
check('the panel asks for nothing else while the view is open',
  !/ask\('(?!liveEvents|liveLinks|openPrintWindow)/.test(liveSection),
  (liveSection.match(/ask\('\w+/g) || []).join(', '));
check('and closing it stops the polling', /clearInterval\(liveTimer\)/.test(liveSection));

console.log('\nThe panel is not a settings screen');
console.log('----------------------------------');
check('appearance is read from the host, not set on the panel',
  /function applyDisplay\(/.test(bubble) && !/type="range"/.test(bubble),
  'bubble.js still carries a slider');
check('and nothing on it writes a display setting',
  !/result-filler\/display/.test(bubble) && !/saveDisplay|setSheet/.test(bubble));

/* ============================================================================
   The markup the view actually produces, built by a real browser.
   ========================================================================= */
console.log('\nWhat the view renders');
console.log('---------------------');
/*
 * A real browser, where there is one. Playwright is not a dependency of this
 * project — it is present on the machines that have it — so where it is
 * absent these are reported as not run rather than failing a build over a
 * tool that was never required.
 */
let chromium = null;
try {
  const { createRequire } = await import('node:module');
  chromium = createRequire(import.meta.url)('playwright').chromium;
} catch {
  try { chromium = (await import('playwright')).chromium; } catch { chromium = null; }
}
if (!chromium) {
  console.log('  SKIP  these need Playwright, which is not installed here');
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent('<!doctype html><html><body><div id="wrap"></div></body></html>');

  const harness = `
    const elements = { liveWrap: document.getElementById('wrap') };
    const liveRows = [
      { id: 7, name: 'HumaStar 300SR', state: 'listening' },
      { id: 9, name: 'Sysmex XN-550', state: 'listening' },
    ];
    let liveLinkId = '7';
    let liveCursor = 0;
    let liveLink = null;
    let liveError = null;
    let livePrinting = false;
    const state = { verdict: { mayPrint: true } };
    const PRINT = '<svg></svg>';
    async function printFromLive() {}
    const pollLive = async () => {};
    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    }
    const seenEvents = [];
    ${lift(bubble, 'liveTone')}
    ${lift(bubble, 'renderLive')}
    const events = [
      { id: 1, level: 'in', text: 'Sample 2401 received, 7 results', at: '2026-11-27T09:14:02Z' },
      { id: 2, level: 'warn', text: 'Unit not stated for Potassium', at: '2026-11-27T09:14:03Z' },
      { id: 3, level: 'error', text: 'Checksum rejected', at: '2026-11-27T09:14:09Z' },
    ];
    renderLive(events, { name: 'HumaStar 300SR', state: 'listening' }, null, false);
    const wrap = elements.liveWrap;
    return {
      buttons: wrap.querySelectorAll('button').length,
      printButtons: wrap.querySelectorAll('button.lvprint').length,
      inputs: wrap.querySelectorAll('input, textarea').length,
      links: wrap.querySelectorAll('a[href]').length,
      selects: [...wrap.querySelectorAll('select')].map(s => s.getAttribute('aria-label')),
      rows: wrap.querySelectorAll('li').length,
      text: wrap.textContent,
      first: wrap.querySelector('li')?.textContent?.trim() ?? '',
      escaped: wrap.innerHTML.includes('&lt;script&gt;'),
    };
  `;
  const out = await page.evaluate(new Function(harness));

  check('the one button opens the print window', out.buttons === 1 && out.printButtons === 1, String(out.buttons));
  check('no field is offered', out.inputs === 0, String(out.inputs));
  check('no link leads off the panel', out.links === 0, String(out.links));
  check('the one control chooses which analyser to watch',
    out.selects.length === 1 && out.selects[0] === 'Analyser', JSON.stringify(out.selects));
  check('every event is listed', out.rows === 3, String(out.rows));
  check('the newest is at the top', out.first.includes('Checksum rejected'), out.first);
  check('the link state is shown', out.text.includes('listening'));

  // A feed carries whatever the analyser sent, including text that looks like
  // markup. It is escaped on the way in.
  const injected = `
    ${harness.replace("{ id: 3, level: 'error', text: 'Checksum rejected', at: '2026-11-27T09:14:09Z' }",
      "{ id: 3, level: 'error', text: '<script>alert(1)</script>', at: '2026-11-27T09:14:09Z' }")}
  `;
  const unsafe = await page.evaluate(new Function(injected));
  check('an event that looks like markup is escaped, not run', unsafe.escaped === true);

  // Bounded: a busy analyser must not grow the list without end.
  const flood = harness.replace(
    'renderLive(events, { name: \'HumaStar 300SR\', state: \'listening\' }, null, false);',
    `renderLive(events, { name: 'HumaStar 300SR', state: 'listening' }, null, false);
     for (let i = 0; i < 400; i++) renderLive([{ id: 100 + i, level: 'in', text: 'Result ' + i, at: '2026-11-27T09:20:00Z' }], null, null, true);`);
  const bounded = await page.evaluate(new Function(flood));
  check('a long feed stays bounded', bounded.rows <= 120, String(bounded.rows));

  // Where the host has said this person may not print reports, there is no button.
  const noPrint = await page.evaluate(new Function(harness.replace('{ verdict: { mayPrint: true } }', '{ verdict: { mayPrint: false } }')));
  check('and no button where the person may not print', noPrint.buttons === 0, String(noPrint.buttons));
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
