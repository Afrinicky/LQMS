/**
 * The toolbar panel.
 *
 * The bubble on the form is where the work happens; this is the housekeeping
 * behind it — which SECHLIMS, which browser, who is signed in, and whether the
 * filler is allowed to show itself on the site in front of you. It is also
 * where an administrator starts teaching the extension a form it does not know.
 */
const $ = id => document.getElementById(id);

/*
 * Ask the worker something, and always come back.
 *
 * The worker talks to the host, and a host that is unreachable through a
 * firewall does not refuse a connection — it swallows it. Without a deadline
 * here the answer never arrived and the popup sat blank: no steps, no
 * button, nothing to press. A panel that says it cannot reach the host is
 * worth everything over one that says nothing at all.
 */
const ASK_TIMEOUT_MS = 10_000;

const ask = (type, payload, timeout = ASK_TIMEOUT_MS) => new Promise(resolve => {
  let settled = false;
  const finish = answer => { if (!settled) { settled = true; resolve(answer); } };
  const timer = setTimeout(() => finish({
    ok: false,
    error: 'The extension did not answer in time. The SECHLIMS host may be unreachable from this computer.',
  }), timeout);
  try {
    chrome.runtime.sendMessage({ type, payload }, response => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) { finish({ ok: false, error: chrome.runtime.lastError.message }); return; }
      finish(response || { ok: false, error: 'No answer from the extension.' });
    });
  } catch (error) {
    clearTimeout(timer);
    finish({ ok: false, error: error?.message || String(error) });
  }
});

function say(message, kind = 'error') {
  const error = $('error');
  const notice = $('notice');
  error.classList.toggle('hidden', kind !== 'error' || !message);
  notice.classList.toggle('hidden', kind !== 'notice' || !message);
  if (kind === 'error') error.textContent = message || '';
  else notice.textContent = message || '';
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function originOf(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? `${parsed.origin}/*` : null;
  } catch { return null; }
}

let state = null;

async function paint() {
  const response = await ask('state');
  if (!response.ok) { say(response.error); return; }
  state = response.data;

  $('host-line').textContent = state.host || 'No address set';
  $('state-host').textContent = state.host || '—';

  const user = $('state-user');
  user.textContent = state.signedIn ? (state.user?.fullName || state.user?.username || 'Yes') : 'No';
  user.className = `chip ${state.signedIn ? 'ok' : 'warn'}`;

  // Nothing to enrol and no code to type: sign in and fill.
  $('signin').classList.toggle('hidden', state.signedIn || !state.host);
  $('page').classList.remove('hidden');
  $('packaged').textContent = state.host ? new URL(state.host).host : 'SECHLIMS';

  if (!state.host) say('Set the SECHLIMS address in Settings before signing in.');
  await paintPage();
}

/**
 * Why the bubble is, or is not, on the page in front of you.
 *
 * The extension used to answer that question with silence: no bubble, no
 * reason, nothing to act on. It now walks the same steps the bubble does and
 * shows where the chain breaks, with the one button that would mend it.
 */
let fixAction = null;
let updateUrl = null;

async function paintPage() {
  const list = $('steps');
  const fix = $('fix');
  // Something is on the screen from the first moment, so a slow answer reads
  // as waiting rather than as a panel that does nothing.
  list.innerHTML = '<li><span class="mark">…</span><span><strong>Checking this page</strong></span></li>';

  let tab = null;
  let response;
  try {
    tab = await activeTab();
    response = await ask('diagnose', { url: tab?.url || '', tabId: tab?.id ?? null });
  } catch (error) {
    response = { ok: false, error: error?.message || String(error) };
  }

  if (!response.ok) {
    list.innerHTML = `<li class="bad"><span class="mark">!</span><span><strong>Could not check this page</strong><small>${escapeHtml(response.error)}</small></span></li>`;
    fix.classList.add('hidden');
    return;
  }

  /*
   * An update, before anything else on the panel.
   *
   * Chrome updates an extension from its store or enterprise policy, and
   * never one a laboratory side-loaded. So the browser is told here, where
   * somebody looking for an answer will see it, with the package one click
   * away.
   */
  try {
    const update = await ask('updateAvailable', {}, 4_000);
    if (update.ok && update.data?.newer) {
      const banner = document.createElement('li');
      banner.className = 'bad';
      banner.innerHTML = '<span class="mark">!</span><span><strong>A newer Result Filler is ready</strong>'
        + `<small>This browser has ${escapeHtml(update.data.installed)}; the host has `
        + `${escapeHtml(update.data.available)}. Download it, then drag it onto the extensions page.</small></span>`;
      list.innerHTML = '';
      list.appendChild(banner);
      if (update.data.download) {
        fix.textContent = 'Download the new version';
        fixAction = 'update';
        updateUrl = update.data.download;
        fix.classList.remove('hidden');
        return;
      }
    }
  } catch { /* an update notice is never a reason to hide the diagnosis */ }

  const steps = response.data?.steps || [];
  if (!steps.length) {
    list.innerHTML = '<li class="bad"><span class="mark">!</span><span><strong>Nothing could be checked</strong>'
      + '<small>The extension answered with no findings. Open Settings and confirm the SECHLIMS address.</small></span></li>';
    fix.textContent = 'Open settings';
    fixAction = 'settings';
    fix.classList.remove('hidden');
    return;
  }
  list.innerHTML = steps.map(step => `
    <li class="${step.ok ? 'good' : 'bad'}">
      <span class="mark">${step.ok ? '✓' : '!'}</span>
      <span><strong>${escapeHtml(step.label)}</strong><small>${escapeHtml(step.detail || '')}</small></span>
    </li>`).join('');

  const broken = steps.find(step => !step.ok && step.fix);
  fixAction = broken?.fix ?? null;
  const labels = {
    allow: 'Show the filler on this site',
    inject: 'Show the filler on this page now',
    settings: 'Open settings',
    signin: 'Sign in',
    teach: 'Teach this form',
  };
  if (fixAction && labels[fixAction]) {
    fix.textContent = labels[fixAction];
    fix.classList.remove('hidden');
  } else {
    fix.classList.add('hidden');
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** Allow this site, then put the bubble on the tab without waiting for a reload. */
async function allowThisSite() {
  const tab = await activeTab();
  const origin = tab ? originOf(tab.url) : null;
  if (!origin) { say('The filler works on http and https pages.'); return; }
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) { say('The filler cannot appear on a site it has not been allowed on.'); return; }
  await ask('register');
  const shown = await ask('showHere', { tabId: tab.id });
  say(shown.ok ? 'Allowed. The bubble is on this page now.' : `Allowed, but: ${shown.error}`, shown.ok ? 'notice' : 'error');
  await paint();
}

/* ============================================================================
   Actions
   ========================================================================= */
$('signin-go').addEventListener('click', async () => {
  say('');
  const response = await ask('signIn', { username: $('username').value.trim(), password: $('password').value });
  if (!response.ok) { say(response.error); return; }
  $('password').value = '';
  await paint();
});

$('signout').addEventListener('click', async () => { await ask('signOut'); await paint(); });
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

$('fix').addEventListener('click', async () => {
  say('');
  if (fixAction === 'update') {
    if (updateUrl) await chrome.tabs.create({ url: updateUrl });
    return;
  }
  if (fixAction === 'allow') { await allowThisSite(); return; }
  if (fixAction === 'inject') {
    const tab = await activeTab();
    const shown = await ask('showHere', { tabId: tab?.id ?? null });
    if (!shown.ok) { say(shown.error); return; }
    say('The filler is on this page.', 'notice');
    await paintPage();
    return;
  }
  if (fixAction === 'settings' || fixAction === 'signin') {
    if (fixAction === 'settings') { chrome.runtime.openOptionsPage(); return; }
    $('username')?.focus();
    return;
  }
  if (fixAction === 'teach') { $('capture').click(); }
});

/**
 * Teach the extension a form.
 *
 * The capture tool runs in the page, the administrator clicks the sample field
 * and each parameter, and what comes back is saved in SECHLIMS as an INACTIVE
 * draft. Nothing is ever filled from a captured form until somebody has
 * reviewed it.
 */
$('capture').addEventListener('click', async () => {
  say('');
  const tab = await activeTab();
  if (!tab?.id) { say('Open the form in a tab first.'); return; }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js'] });
    window.close();
  } catch (error) {
    say(`The capture tool could not be opened on this page: ${error.message}`);
  }
});

void paint();
