/**
 * The laboratory report, printed over the form it came from.
 *
 * The Result Filler panel puts this page inside the result form, out of
 * sight, and it does one thing: it prints the report the background worker is
 * holding for it under the key in its address. Printing from here, rather than
 * from a new tab, keeps the person on the patient they are working on; and
 * printing from the extension's own page, rather than from the form, keeps the
 * form's scripts and its security rules out of the report.
 *
 * The report carries a script that keeps each examination to one sheet. An
 * extension page runs no script it did not ship, so the same arithmetic is
 * done here: see FIT_SCRIPT in server/services/labReport.ts, which this
 * mirrors and must be kept in step with.
 */
(() => {
  const params = new URLSearchParams(location.hash.slice(1));
  const key = params.get('key') || '';
  const origin = params.get('origin') || '';

  /** Tell the panel how it went. Nothing about the report itself is said. */
  function tell(state, reason) {
    try {
      parent.postMessage({ sechlimsPrint: state, key, reason: reason || null }, /^https?:\/\//.test(origin) ? origin : '*');
    } catch { /* the form has gone */ }
  }

  const MM = 96 / 25.4;

  /** Shrink a page that would run onto a second sheet, never below 62 per cent. */
  function fit() {
    for (const page of document.querySelectorAll('.sheet > .page')) {
      const room = Number(page.getAttribute('data-fit-mm')) * MM;
      if (!room) continue;
      page.style.zoom = '';
      page.style.minHeight = '0px';
      const natural = page.scrollHeight;
      const zoom = natural > room ? Math.max(0.62, Math.floor((room / natural) * 1000) / 1000) : 1;
      if (zoom < 1) page.style.zoom = String(zoom);
      page.style.minHeight = `${room / zoom}px`;
    }
  }

  function takeReport() {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: 'takeReport', payload: { key } }, answer => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: 'The extension was reloaded. Reload the form and press Print again.' });
          else resolve(answer || { ok: false, error: 'No answer from the extension.' });
        });
      } catch {
        resolve({ ok: false, error: 'The extension is not available.' });
      }
    });
  }

  /** The crest and any picture are drawn, and the type is in, before anything is measured. */
  async function settled() {
    await Promise.all([...document.images].map(image => (image.complete ? null
      : new Promise(done => { image.addEventListener('load', done, { once: true }); image.addEventListener('error', done, { once: true }); }))));
    try { await document.fonts?.ready; } catch { /* measured as it stands */ }
  }

  void (async () => {
    const answer = await takeReport();
    if (!answer?.ok || !answer.data?.html) {
      tell('failed', answer?.error || 'The report was not available.');
      return;
    }

    const report = new DOMParser().parseFromString(answer.data.html, 'text/html');
    for (const script of report.querySelectorAll('script')) script.remove();
    for (const { name, value } of [...report.documentElement.attributes]) {
      document.documentElement.setAttribute(name, value);
    }
    document.head.replaceWith(document.adoptNode(report.head));
    document.body.replaceWith(document.adoptNode(report.body));

    await settled();
    fit();

    let began = false;
    window.addEventListener('beforeprint', () => { began = true; fit(); });
    window.addEventListener('afterprint', () => tell('done'), { once: true });
    tell('printing');
    window.print();
    // Returned without the dialog ever opening: the browser declined to print.
    if (!began) tell('failed', 'The browser did not open its print dialog.');
  })();
})();
