/**
 * How the Result Filler's panel looks, as an administrator set it.
 *
 * ----------------------------------------------------------------------------
 * The fault
 * ----------------------------------------------------------------------------
 * Nothing set under Result Filler -> Display ever showed on a bench.
 *
 * Two causes. The settings arrive with the forms, on the call that detects
 * which form a page is — and that call is made BEFORE the panel is built, so
 * applyDisplay found no panel, returned, and the settings were dropped. And
 * --font is read by .wrap, the panel's ancestor, while applyDisplay set every
 * variable on the panel itself, so a custom property set on a descendant
 * could never reach the rule that used it.
 *
 * What this establishes is that every setting reaches the rendered panel, and
 * that the panel is still readable at the most transparent setting allowed.
 *
 *   npx tsx scripts/filler-display-check.mjs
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
const source = fs.readFileSync(path.join(here, '..', 'extension', 'bubble.js'), 'utf8');

function lift(name) {
  const start = source.indexOf(`\n  function ${name}(`);
  if (start < 0) throw new Error(`${name} is no longer in bubble.js — this check is testing nothing.`);
  let depth = 0, started = false;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') { depth++; started = true; }
    else if (source[i] === '}') { depth--; if (started && depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`${name} could not be read out of bubble.js.`);
}

function template(name) {
  const start = source.indexOf(`const ${name} = \``);
  if (start < 0) throw new Error(`${name} is no longer in bubble.js.`);
  const from = source.indexOf('`', start) + 1;
  let i = from;
  while (i < source.length) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === '`') break;
    i++;
  }
  return source.slice(from, i);
}

console.log('\nThe settings are applied after the panel exists');
console.log('-----------------------------------------------');
/*
 * Order matters and is not visible from the rendered result: a call that
 * happens to run second today would silently stop working if it ran first.
 */
const mountBody = lift('mount');
check('mount applies the appearance once it has built the panel',
  /applyDisplay\(/.test(mountBody), 'mount() never calls applyDisplay');
check('and applyDisplay keeps the settings for the next mount',
  /currentDisplay/.test(lift('applyDisplay')), 'nothing is kept between mounts');
check('the variables are set on the wrap, which is what reads --font',
  /const target = elements\.wrap/.test(lift('applyDisplay')),
  'applyDisplay still writes to the panel, so --font cannot reach .wrap');

/* ==========================================================================
   Rendered, in a real browser
   ======================================================================= */
console.log('\nWhat an administrator set, on the rendered panel');
console.log('------------------------------------------------');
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

/* Deliberately unlike the defaults, so nothing passes by coincidence. */
const SET = {
  surfaceOpacity: 0.6, blur: 30, headerColour: '#0B5345',
  accent: '#117A65', fontScale: 1.25, fontFamily: 'Georgia',
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  await page.setContent('<!doctype html><html><body style="margin:0;background:#eef1f6">'
    + '<h1 style="padding:24px">Enter Laboratory Results</h1><div id="h"></div></body></html>');

  const measure = async display => page.evaluate(({ CSS, display, applySrc }) => {
    document.getElementById('h').innerHTML = '';
    const host = document.getElementById('h');
    host.attachShadow && !host.shadowRoot && host.attachShadow({ mode: 'open' });
    const shadow = host.shadowRoot;
    shadow.innerHTML = '';
    const style = document.createElement('style');
    style.textContent = CSS;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = '<div class="panel"><div class="hd"><span class="ti"><strong>Result Filler</strong></span></div>'
      + '<div class="body"><div class="card"><div class="row"><span>Name</span><strong>A B C</strong></div></div></div>'
      + '<div class="ft"><button class="btn">Populate results</button></div></div>';
    shadow.append(style, wrap);

    const SHEET_MIN = 0.55, SHEET_MAX = 1;
    const elements = { wrap, panelEl: wrap.querySelector('.panel') };
    let currentDisplay = null;
    eval(applySrc);
    applyDisplay(display);

    const panel = wrap.querySelector('.panel');
    const cs = getComputedStyle(panel);
    return {
      background: cs.backgroundColor,
      backdrop: cs.backdropFilter || cs.webkitBackdropFilter,
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      header: getComputedStyle(wrap.querySelector('.hd')).backgroundColor,
      button: getComputedStyle(wrap.querySelector('.btn')).backgroundColor,
    };
  }, { CSS: template('PANEL_CSS'), display, applySrc: lift('applyDisplay') });

  const set = await measure(SET);
  check('the surface opacity reaches the panel', set.background === 'rgba(255, 255, 255, 0.6)', set.background);
  check('the background blur reaches it', /blur\(30px\)/.test(set.backdrop), set.backdrop);
  check('the title bar colour reaches it', set.header === 'rgb(11, 83, 69)', set.header);
  check('the button colour reaches it', set.button === 'rgb(17, 122, 101)', set.button);
  check('the text size reaches it', set.fontSize === '20px', set.fontSize);
  check('the typeface reaches it, which it could not before', /Georgia/.test(set.fontFamily), set.fontFamily);

  /*
   * The floor exists so a figure somebody is about to put in a patient's
   * record is never hard to read. A setting below it is raised, not obeyed.
   */
  const tooFaint = await measure({ ...SET, surfaceOpacity: 0.1, blur: 999, fontScale: 9 });
  check('a transparency below the floor is raised to it',
    tooFaint.background === 'rgba(255, 255, 255, 0.55)', tooFaint.background);
  check('a blur beyond the ceiling is capped', /blur\(40px\)/.test(tooFaint.backdrop), tooFaint.backdrop);
  check('and so is a text size', tooFaint.fontSize === '20.8px', tooFaint.fontSize);

  /* Nothing set at all must still render the panel as designed. */
  const bare = await measure({});
  check('with nothing set, the defaults still render',
    bare.background === 'rgba(255, 255, 255, 0.82)' && /blur\(22px\)/.test(bare.backdrop),
    `${bare.background} ${bare.backdrop}`);
  check('and no typeface is forced on the bench computer',
    !/Georgia/.test(bare.fontFamily), bare.fontFamily);
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
