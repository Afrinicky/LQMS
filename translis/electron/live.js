/*
 * The live transmission window the tray opens.
 *
 * It shows one thing: what the analysers are saying, as they say it. No
 * sign-in, because the person at this keyboard is standing at the machine
 * the host runs on and the log is already scrolling past inside it; and
 * nothing that changes a link, because this is a window onto the
 * transmissions and not a place to reconfigure them.
 *
 * It reads the host over loopback only. The endpoints it uses refuse any
 * request that did not come from this computer.
 *
 * Print opens the print window on the results from the analyser chosen here,
 * to find one, complete its details, authorise it and print it. That window
 * asks for a sign-in where TransLis has none; this one never does.
 */
(() => {
  const BASE = new URLSearchParams(location.search).get('base') || 'http://127.0.0.1:4330';
  const POLL_MS = 1_500;
  const MAX_LINES = 400;

  const $ = id => document.getElementById(id);
  const feed = $('feed');
  const note = $('note');

  let linkId = null;
  let cursor = 0;
  let lines = [];
  let timer = null;

  const say = text => { note.textContent = text || ''; note.style.display = text ? '' : 'none'; };

  async function get(path) {
    const response = await fetch(`${BASE}/api/translis${path}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json();
  }

  function tone(level) {
    if (level === 'error') return 'err';
    if (level === 'warn') return 'warn';
    if (level === 'ok' || level === 'in') return level === 'in' ? 'in' : 'ok';
    return '';
  }

  function draw() {
    feed.innerHTML = lines.map(event => `
      <li class="${tone(event.level)}"><b>${String(event.at ?? '').slice(11, 19) || '--:--:--'}</b>
      <span></span></li>`).join('');
    // Text is set rather than interpolated: a transmission carries whatever
    // the analyser sent, and that is never markup here.
    [...feed.querySelectorAll('li span')].forEach((node, index) => { node.textContent = lines[index]?.text ?? ''; });
    say(lines.length ? '' : 'Nothing has arrived yet. This updates as the analyser transmits.');
  }

  async function loadLinks() {
    const data = await get('/live/links');
    document.title = `${data.product} — live transmission`;
    $('title').textContent = `${data.product} — live transmission`;
    const select = $('link');
    select.innerHTML = data.links
      .map(link => `<option value="${link.id}">${link.name}</option>`).join('');
    if (!data.links.length) { say('No analyser link is configured.'); return false; }
    linkId = Number(select.value);
    return true;
  }

  async function poll() {
    if (linkId === null) return;
    try {
      const data = await get(`/live/links/${linkId}/events?after=${cursor}`);
      cursor = data.cursor ?? cursor;
      $('state').textContent = data.running ? 'listening' : 'stopped';
      if (data.events?.length) {
        lines = [...data.events.reverse(), ...lines].slice(0, MAX_LINES);
        draw();
      } else if (!lines.length) {
        draw();
      }
    } catch (error) {
      say(`The host is not answering on ${BASE}. Retrying…`);
    }
  }

  $('link').addEventListener('change', event => {
    linkId = Number(event.target.value);
    cursor = 0; lines = [];
    draw();
    void poll();
  });
  $('print').addEventListener('click', () => {
    // The shell opens it as the print window, with its own title bar.
    window.open(`${BASE}/print-window${linkId ? `?link=${encodeURIComponent(linkId)}` : ''}`, '_blank');
  });
  $('clear').addEventListener('click', () => { lines = []; draw(); });
  $('close').addEventListener('click', () => { window.close(); });

  void (async () => {
    try {
      if (!(await loadLinks())) return;
    } catch {
      say(`The host is not answering on ${BASE}.`);
    }
    await poll();
    timer = setInterval(() => { void poll(); }, POLL_MS);
    window.addEventListener('beforeunload', () => clearInterval(timer));
  })();
})();
