/**
 * Getting the filler working on a computer, and who may.
 *
 * ----------------------------------------------------------------------------
 * What this replaced
 * ----------------------------------------------------------------------------
 * A browser had to be ENROLLED before it could do anything. An administrator
 * generated a pairing code in SECHLIMS, read it out to whoever was at the
 * bench, and they typed it into the extension's options — two people and a
 * code, once per computer, before a single result could be filled, and again
 * whenever the extension was reinstalled.
 *
 * It bought less than it cost. The browser proved only that somebody had once
 * been given a code; WHO was filling a form was always the session token's
 * question, and the account's permissions were always what decided what could
 * be done. The pairing guarded a door beside an open one.
 *
 * It also broke Teach outright. Capturing a form posts to an endpoint behind
 * the same device gate, so on any browser that had never been paired — which
 * is every browser an administrator sits down at to teach a new form — the
 * capture was refused and the feature appeared simply not to work.
 *
 * So: install, sign in, fill. The browser is still recorded, silently, the
 * first time it is seen, because an audit trail that names the person and not
 * the machine is half a record. Revoking one still stops it.
 *
 *   npx tsx scripts/filler-access-check.mjs      (needs a host on API)
 */
const API = process.env.API || 'http://127.0.0.1:4430/api';
const PW = 'Passw0rd!test';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

async function j(path, { method = 'GET', body, token, device, agent } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': agent || 'Mozilla/5.0 (Windows NT 10.0) Chrome/120' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (device) headers['x-sechlims-device'] = device;
  const response = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let payload = null;
  try { payload = await response.json(); } catch { /* some replies carry none */ }
  return { status: response.status, json: payload, issued: response.headers.get('x-sechlims-device-issued') };
}

const setup = await j('/setup/status');
if (!setup.json?.setupComplete) {
  await j('/setup/initialize', { method: 'POST', body: { facilityName: 'L', username: 'admin', password: PW, fullName: 'A' } });
}
const TOKEN = (await j('/auth/login', { method: 'POST', body: { username: 'admin', password: PW } })).json.token;
const devices = async () => (await j('/result-filler/devices', { token: TOKEN })).json ?? [];

/*
 * The register is a real table on a real host, and this check is run against
 * hosts that have been used before. What matters is how many rows THIS run
 * adds, so everything below counts from a baseline taken here rather than
 * asserting the register's absolute contents.
 */
const BEFORE = (await devices()).map(d => d.id);
const added = async () => (await devices()).filter(d => !BEFORE.includes(d.id));

console.log('\nInstall, sign in, fill');
console.log('----------------------');
const first = await j('/result-filler/context', { token: TOKEN });
check('a browser nobody has ever seen is served', first.status === 200, String(first.status));
check('and handed a token so it can be recognised again', Boolean(first.issued));
const token = first.issued;

const again = await j('/result-filler/context', { token: TOKEN, device: token });
check('presenting it, no second token is issued', again.status === 200 && !again.issued);
const list = await added();
check('the browser is on the register once', list.length === 1, JSON.stringify(list.map(d => d.label)));
check('named from what the browser called itself', /chrome/i.test(String(list[0]?.label)), String(list[0]?.label));
await j('/result-filler/context', { token: TOKEN, device: token });
check('and using it repeatedly adds no more rows', (await added()).length === 1,
  JSON.stringify((await added()).map(d => d.label)));

console.log('\nThere is nothing left to enrol');
console.log('------------------------------');
const enrol = await j('/result-filler/enrol', { method: 'POST', body: { pairingCode: 'ABCD-EFGH' } });
check('the enrolment endpoint is gone', enrol.status === 404 || enrol.status === 401, String(enrol.status));
const byHand = await j('/result-filler/devices', { method: 'POST', token: TOKEN, body: { label: 'Bench 1' } });
check('and a browser cannot be registered in advance by hand',
  byHand.status === 404 || byHand.status === 405, String(byHand.status));

console.log('\nThe account is the control');
console.log('--------------------------');
const anonymous = await j('/result-filler/context');
check('an unauthenticated request is refused', anonymous.status === 401, String(anonymous.status));
check('and records no browser', (await added()).length === 1,
  JSON.stringify((await added()).map(d => d.label)));
const anonymousTeach = await j('/result-filler/captured', { method: 'POST', body: { name: 'X', url: 'http://x/y' } });
check('so is an unauthenticated attempt to teach a form', anonymousTeach.status === 401, String(anonymousTeach.status));

console.log('\nTeaching a form, which the device gate used to prevent');
console.log('------------------------------------------------------');
const taught = await j('/result-filler/captured', { method: 'POST', token: TOKEN, device: token, body: {
  name: 'A captured form', url: 'http://10.0.0.5/lis/results.php',
  identifiers: [{ kind: 'sample', selectorKind: 'css', selector: '#sample', primary: true }],
  fields: [{ label: 'UREA', selectorKind: 'css', selector: '#urea' }],
} });
check('a form can be taught', taught.status === 200 || taught.status === 201,
  `${taught.status} ${JSON.stringify(taught.json).slice(0, 120)}`);
const adapters = (await j('/result-filler/adapters', { token: TOKEN })).json ?? [];
const draft = adapters.find(a => a.name === 'A captured form');
check('and lands on the register', Boolean(draft));
/*
 * As a DRAFT. A form captured by clicking around a page is a proposal, and
 * nothing is ever filled from it until somebody has reviewed and activated it.
 */
check('inactive, so nothing is filled from it until it is reviewed',
  draft && draft.isActive === false, JSON.stringify({ isActive: draft?.isActive }));

/*
 * And from a browser that has never been seen, which is the case that was
 * broken: an administrator sits down at a machine to teach a new form, and
 * that machine has no token.
 */
const freshTeach = await j('/result-filler/captured', { method: 'POST', token: TOKEN, agent: 'Firefox/121', body: {
  name: 'Taught on a new browser', url: 'http://10.0.0.5/lis/other.php', identifiers: [], fields: [],
} });
check('teaching works from a browser with no token at all',
  freshTeach.status === 200 || freshTeach.status === 201, String(freshTeach.status));
check('and that browser is recorded too', (await added()).length === 2,
  JSON.stringify((await added()).map(d => d.label)));

console.log('\nRevoking still stops a browser');
console.log('------------------------------');
const mine = (await added()).find(d => /chrome/i.test(String(d.label)));
await j(`/result-filler/devices/${mine.id}/revoke`, { method: 'POST', token: TOKEN, body: {} });
const blocked = await j('/result-filler/context', { token: TOKEN, device: token });
check('a revoked browser is refused even with a valid sign-in', blocked.status === 403, String(blocked.status));
check('and is told why', /revoked/i.test(String(blocked.json?.error)), String(blocked.json?.error));
/*
 * The important half: a revoked browser must not simply be recorded again
 * under a new name on its next request, which would make revoking useless.
 */
check('it is not quietly re-recorded as a new browser', (await added()).length === 2,
  JSON.stringify((await added()).map(d => [d.label, d.state])));
check('and the other browser still works',
  (await j('/result-filler/context', { token: TOKEN, agent: 'Firefox/121' })).status === 200);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
