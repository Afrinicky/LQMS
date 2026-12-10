/**
 * The Connected Hosts screen, rendered in a real browser.
 *
 * A screen that compiles is not a screen that works: a class name already
 * used elsewhere, a value that reads NaN, a table with no rows — none of
 * those show up in a typecheck. This renders the panel against a running
 * host in each of its three states and photographs what a person would see.
 *
 *   TRANSLIS_PORT=4431 SECH_LIMS_DATA_DIR=/tmp/translis-check \
 *     npx tsx translis/server/index.ts
 *   npx tsx scripts/connected-hosts-check.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require_ = createRequire(import.meta.url);
let chromium = null;
try { chromium = require_('playwright').chromium; } catch { chromium = null; }

const BASE = process.env.UI || 'http://127.0.0.1:4431';
const OUT = process.env.OUT || '/tmp/hosts-screens';
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

if (!chromium) {
  console.log('  SKIP  this needs Playwright');
  process.exit(0);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const complaints = [];
page.on('console', m => { if (m.type() === 'error') complaints.push(m.text()); });

try {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="username"], input[type="text"]', process.env.USER_NAME || 'checkadmin');
  await page.fill('input[type="password"]', process.env.USER_PW || 'TransLis!check1');
  await page.click('button[type="submit"], button:has-text("Sign in")');
  await page.waitForSelector('.module-page', { timeout: 20_000 });

  const tab = page.locator('button', { hasText: 'Connected Hosts' }).first();
  check('the section is offered', await tab.count() > 0);
  await tab.click();
  /*
   * The picker, not merely a panel: while the host's settings are still being
   * read the section renders a panel saying so, and a check that reads the
   * page at that moment is reading the waiting message.
   */
  await page.waitForSelector('.mw-panel select', { timeout: 15_000 });

    /*
   * Lower-cased, because labels are set in capitals by the stylesheet and
   * innerText reports text as it is painted. Asserting the capitals would be
   * asserting the stylesheet.
   */
  const body = async () => (await page.locator('.module-page').innerText()).toLowerCase();
  const first = await body();
  check('it opens on this host', first.includes('this host'), first.slice(0, 160));
  check('it says plainly that this is a choice',
    first.includes('optional') && first.includes('not a requirement'), first.slice(0, 300));
  check('and that a host arrives standing on its own',
    first.includes('standing on its own'), first.slice(0, 300));
  check('a standalone host is told it is fine as it is',
    first.includes('this host stands on its own'), first.slice(-300));
  check('and is asked to decide nothing else',
    !first.includes('what this host is called'), first.slice(0, 400));
  check('nothing reads NaN or undefined', !/nan|undefined/.test(first),
    first.match(/.{0,40}(nan|undefined).{0,40}/)?.[0]);
  await page.screenshot({ path: `${OUT}/01-standalone.png`, fullPage: true });

  // The mother.
  await page.selectOption('.mw-panel select', 'mother');
  await page.waitForTimeout(250);
  const asMother = await body();
  check('a mother is asked for a shared word and no address', asMother.includes('shared word')
    && !asMother.includes("the mother's address"), asMother.slice(0, 200));
  await page.screenshot({ path: `${OUT}/02-mother.png`, fullPage: true });

  // The child.
  await page.selectOption('.mw-panel select', 'child');
  await page.waitForTimeout(250);
  const asChild = await body();
  check('what crosses the network is said where it applies', asChild.includes('transmissions cross the network'));
  check('a child is asked for the address and the word',
    asChild.includes("the mother's address") && asChild.includes('shared word'), asChild.slice(0, 200));
  check('and is shown the example address', await page.locator('input[placeholder="http://10.10.0.9:4330"]').count() === 1);
  check('the connection can be tested before saving', asChild.includes('test the connection'));
  // What is below must describe the arrangement as saved, not as picked.
  check('an unsaved choice does not contradict itself',
    asChild.includes('has not been given that part yet')
    && !asChild.includes('neither sends nor receives'), asChild.slice(-200));
  await page.screenshot({ path: `${OUT}/03-child.png`, fullPage: true });

  // A refusal a person can act on, rather than a silent failure.
  await page.fill('input[placeholder="http://10.10.0.9:4330"]', 'not-an-address');
  await page.locator('button', { hasText: 'Save' }).first().click();
  await page.waitForTimeout(1_200);
  const refused = await body();
  check('a mistyped address is refused in words', refused.includes('looks like http://10.10.0.9:4330'),
    refused.slice(-240));
  await page.screenshot({ path: `${OUT}/04-refusal.png`, fullPage: true });

  // The panel must not escape its own box, which is how a reused class name shows.
  const box = await page.locator('.mw-panel').first().boundingBox();
  check('the panel stays inside the page', box && box.width > 300 && box.width <= 1280 && box.height < 1600,
    JSON.stringify(box));

  /*
   * A failed request is not a fault in this screen: the page asks for a
   * favicon that is not served, and the refusal above was asked for. What
   * must not appear is a fault in the screen's own code.
   */
  const faults = complaints.filter(text => !/Failed to load resource/i.test(text));
  check('the screen itself threw nothing', faults.length === 0, faults.slice(0, 3).join(' | '));

  console.log(`\n  ${pass} passed, ${fail} failed`);
  console.log(`  Screens in ${OUT}\n`);
} finally {
  await browser.close();
}
process.exit(fail ? 1 : 0);
