/**
 * The Result Filler, as it appears to the bench.
 *
 * A small round bubble in the corner of any result-entry form SECHLIMS knows
 * about. It reads the identifier off the form, asks SECHLIMS whether that
 * identifier is one it holds results for, shows the answer, and — only then —
 * offers one button. Open the form, glance at the bubble, press Populate.
 *
 * It appears by itself on every page of a site the laboratory has allowed —
 * the pending list, each patient opened out of it, and back again — and stays
 * through navigation, so nobody has to go looking in the browser's toolbar for
 * it. On a page with nothing to fill it waits quietly and says so.
 *
 * One sign-in serves every tab. The credential lives in the background worker
 * and is shared by the whole browser profile; this script is only ever told
 * whether somebody is signed in and what they are called. Each tab keeps its
 * own sample, its own verdict and its own fill — nothing about the shared
 * session crosses between them.
 *
 * What it will not do is the point of it:
 *   · no identifier, an ambiguous one, or one that contradicts the record —
 *     nothing is filled and the bubble says why;
 *   · a field it cannot find exactly once is never guessed at;
 *   · a box that already has something in it is left alone unless the person
 *     says otherwise;
 *   · and it fills. It does not save, authorise or release anything.
 *
 * Everything privileged happens in the background worker. This script holds no
 * token and sees no credential; it asks questions and renders answers inside a
 * shadow root, so neither the page's styles nor its scripts can reach in.
 */
(() => {
  if (window.__sechlimsResultFillerMounted) return;
  window.__sechlimsResultFillerMounted = true;

  /**
   * Shown because somebody asked for it, rather than because the page is one
   * the filler knows. It then appears whatever it finds, and says so — a tool
   * that answers "nothing here" is worth more than one that answers nothing.
   */
  let forced = Boolean(window.__sechlimsShowAnyway);

  const HOST_ID = 'sechlims-result-filler';
  const POSITION_KEY = 'rf_bubble_position';
  const RECHECK_MS = 1_500;

  /* ==========================================================================
     Talking to the background worker
     ======================================================================= */
  const ask = (type, payload) => new Promise(resolve => {
    try {
      chrome.runtime.sendMessage({ type, payload }, response => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: 'The extension was reloaded. Refresh this page.' });
          return;
        }
        resolve(response || { ok: false, error: 'No answer from the extension.' });
      });
    } catch {
      resolve({ ok: false, error: 'The extension is not available on this page.' });
    }
  });

  /* ==========================================================================
     Reading the page
     --------------------------------------------------------------------------
     Not "find the selector I was given" but "read this form". A result page
     prints the things that identify it — the sample barcode in a table cell,
     the folder number under the photograph — and writes the name of each
     parameter beside the box it belongs in. None of that is reachable through
     input elements alone, which is why the first version could not see the
     barcode at all.

     So the page is read three ways, in the order a person would:

       what a COLUMN HEADER says about the cell under it,
       what a CAPTION says about the value beside it,
       and failing both, what the value itself LOOKS like.

     Nothing found this way is trusted on its own. Everything goes to SECHLIMS,
     which decides which identifier it recognises and which reading belongs in
     which box, and says on what grounds.
     ======================================================================= */
  const norm = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
  const visible = el => Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const squash = value => String(value ?? '').replace(/[\u00a0\s]+/g, ' ').trim();

  const FILLABLE = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=file]):not([type=date]):not([type=time]):not([type=search]), textarea';
  const ROW = 'tr, [role="row"]';

  /**
   * An element's words, with the gaps the markup implies.
   *
   * `textContent` runs adjacent elements together: a label cell holding
   * `MPV`, `*`, `(Laser Flowcytometry)` and the previous value `0` comes back
   * as `MPV*(Laser Flowcytometry)0`, and the trailing value becomes part of the
   * name. Joining the text nodes keeps them apart, which is what a person
   * reading the cell sees.
   */
  const NOT_A_CAPTION = 'SELECT, OPTION, BUTTON, INPUT, TEXTAREA, SCRIPT, STYLE';

  function labelTextOf(element) {
    if (!element) return '';
    const parts = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        /*
         * A caption is text that is not inside another control.
         *
         * Where a form puts the box and its unit dropdown in one cell, the
         * cell's text is the UNIT — and a parameter called "x10^3/uL" matches
         * nothing at all, on every row, which is exactly how a form that looks
         * perfectly readable fills nothing. The selected option, the button
         * faces and the fields' own values are not what the box is called.
         */
        const parent = node.parentElement;
        return parent && parent.closest(NOT_A_CAPTION)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) {
      const text = squash(walker.currentNode.textContent);
      if (text) parts.push(text);
      if (parts.length > 40) break;
    }
    return parts.join(' ');
  }

  /**
   * Does this read like the name of a parameter?
   *
   * Used to tell a caption from a whole row swept up by a page whose markup
   * gives nothing smaller to hold on to.
   */
  function looksLikeParameterName(label) {
    if (!label || label.length > 56) return false;
    if (/\d\s*[-\u2013]\s*\d/.test(label)) return false;      // a reference range
    if (/\bmachine\b|\bsave\b|\bselect unit\b/i.test(label)) return false;
    return label.split(' ').filter(Boolean).length <= 7;
  }

  /**
   * The best name available for a box, out of what its container says.
   *
   * The whole text first; failing that, the leading words, which is where a
   * parameter's name sits on every form laid out this way.
   */
  function bestLabelFrom(element, control) {
    const own = labelTextOf(element).replace(textOf(control), '');
    const joined = cleanLabel(own);
    if (looksLikeParameterName(joined)) return joined;
    const words = joined.split(' ').filter(Boolean);
    for (let take = Math.min(4, words.length); take >= 1; take--) {
      const candidate = cleanLabel(words.slice(0, take).join(' '));
      if (looksLikeParameterName(candidate)) return candidate;
    }
    return joined;
  }

  /** The decoration a form puts on a label is not part of its name. */
  function cleanLabel(raw) {
    return squash(raw)
      .replace(/[*\u2020\u2021]+/g, ' ')
      .replace(/\s+0(\.0+)?\s*$/, '')
      .replace(/\s*[:\uff1a]\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isFillable(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (!visible(el)) return false;
    if (elements.host && elements.host.contains(el)) return false;
    const name = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''}`.toLowerCase();
    // A search box on a result page is not a result box.
    return !/search|filter|query|captcha|password/.test(name);
  }

  function textOf(el) {
    if (!el) return '';
    if ('value' in el && el.tagName !== 'BUTTON') return String(el.value ?? '').trim();
    return squash(el.textContent);
  }

  /** The cells of a row, whether the page builds rows from a table or from divs. */
  function cellsOf(row) {
    return Array.from(row.children).filter(cell =>
      /^(TD|TH)$/.test(cell.tagName) || cell.getAttribute('role') === 'cell' || cell.getAttribute('role') === 'columnheader');
  }

  /* ---- identifiers ------------------------------------------------------- */
  let detectionRules = { identifierRules: [], shapes: [] };

  function identifierKindOf(label) {
    const clean = cleanLabel(label).toUpperCase().replace(/[.\u00a0]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 40) return null;
    for (const rule of detectionRules.identifierRules || []) {
      for (const source of rule.patterns) {
        let pattern;
        try { pattern = new RegExp(source); } catch { continue; }
        if (pattern.test(clean)) return { kind: rule.kind, weight: rule.weight };
      }
    }
    return null;
  }

  /** A value that identifies a sample even where nothing labels it. */
  function looksLikeIdentifier(value) {
    const text = squash(value).toUpperCase();
    if (!text || text.length < 5 || text.length > 32) return null;
    if (/^\d{1,2}[-/ ]\d{1,2}[-/ ]\d{2,4}$/.test(text)) return null;
    if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(text)) return null;
    if (/^(NA|N\/A|NIL|NONE|-)$/.test(text)) return null;
    for (const shape of detectionRules.shapes || []) {
      let pattern;
      try { pattern = new RegExp(shape.pattern); } catch { continue; }
      if (pattern.test(text)) return { kind: shape.kind, weight: shape.weight, description: shape.description };
    }
    return null;
  }

  function addIdentifier(found, candidate) {
    const value = squash(candidate.value);
    if (!value || value === '-' || value.length > 64) return;
    // A value the page LABELLED is not also guessed at by its shape: an
    // insurance number that happens to be ten digits long is an insurance
    // number, and offering it as a second sample identifier only wastes a
    // lookup and clutters what the bench is shown.
    if (candidate.source === 'shape') {
      for (const held of found.values()) {
        if (norm(held.value) === norm(value) && held.source !== 'shape') return;
      }
    }
    const key = `${candidate.kind}:${norm(value)}`;
    const held = found.get(key);
    if (held) {
      // The same number printed twice on one page — the barcode appears in
      // Sample Details and again in Sample Remarks — is corroboration.
      held.confidence = Math.min(100, held.confidence + 6);
      if (!held.label && candidate.label) held.label = candidate.label;
      return;
    }
    found.set(key, {
      kind: candidate.kind,
      label: cleanLabel(candidate.label).slice(0, 80),
      value,
      source: candidate.source,
      confidence: Math.min(100, candidate.confidence),
    });
  }

  /** Column header above a cell: how a sample barcode is printed on every LIS. */
  function identifiersFromTables(found) {
    for (const table of document.querySelectorAll('table')) {
      if (elements.host && elements.host.contains(table)) continue;
      const rows = Array.from(table.querySelectorAll(ROW));
      if (rows.length < 2) continue;
      const headerCells = cellsOf(rows[0]);
      if (!headerCells.length) continue;
      const headers = headerCells.map(cell => cleanLabel(labelTextOf(cell)));
      const interesting = headers.map(identifierKindOf);
      if (!interesting.some(Boolean)) continue;

      for (const row of rows.slice(1, 12)) {
        const cells = cellsOf(row);
        if (cells.length !== headers.length) continue;
        interesting.forEach((rule, column) => {
          if (!rule) return;
          const cell = cells[column];
          const value = squash(labelTextOf(cell));
          if (!value) return;
          addIdentifier(found, {
            kind: rule.kind, label: headers[column], value,
            source: 'header', confidence: rule.weight,
          });
        });
      }
    }
  }

  /** A caption and the value beside it: `NHIA No. 29366816`. */
  function identifiersFromCaptions(found) {
    const captions = document.querySelectorAll('b, strong, label, th, td, span, div, dt, p');
    for (const caption of captions) {
      if (elements.host && elements.host.contains(caption)) continue;
      const own = squash(Array.from(caption.childNodes)
        .filter(node => node.nodeType === 3)
        .map(node => node.textContent).join(' '));
      const whole = squash(caption.textContent);
      const label = own || whole;
      if (!label || label.length > 40) continue;
      const rule = identifierKindOf(label);
      if (!rule) continue;

      // The value is whatever follows the caption: the rest of its own text,
      // the next cell, or the next node along.
      const candidates = [];
      if (whole.length > label.length) candidates.push(whole.slice(label.length));
      const sibling = caption.nextElementSibling;
      if (sibling) candidates.push(squash(sibling.textContent));
      let node = caption.nextSibling;
      while (node && candidates.length < 4) {
        if (node.nodeType === 3 && squash(node.textContent)) candidates.push(squash(node.textContent));
        node = node.nextSibling;
      }
      if (caption.htmlFor) {
        const target = document.getElementById(caption.htmlFor);
        if (target) candidates.push(textOf(target));
      }

      for (const candidate of candidates) {
        const value = squash(candidate).replace(/^[:\-\u2013\s]+/, '');
        if (!value || value.length > 64) continue;
        if (identifierKindOf(value)) continue;
        addIdentifier(found, { kind: rule.kind, label, value, source: 'caption', confidence: rule.weight - 4 });
        break;
      }
    }
  }

  /**
   * A page that says what it is, rather than being read.
   *
   * SECHLIMS's own forms carry `data-rf-identifier="sample|control|patient"` on
   * the element holding the identifier, and `data-rf-analyte` on each result
   * box. Reading a page is for the systems this extension does not own; where it
   * does own one, guessing at captions is a worse answer than being told.
   *
   * Nothing else changes: a page without these attributes is read exactly as
   * before, and a declared identifier is verified by SECHLIMS the same way as
   * one that was read off a caption.
   */
  function identifiersFromDeclarations(found) {
    for (const element of document.querySelectorAll('[data-rf-identifier]')) {
      if (elements.host && elements.host.contains(element)) continue;
      const declared = squash(element.getAttribute('data-rf-identifier')).toLowerCase();
      const kind = ['sample', 'control', 'patient', 'request'].includes(declared) ? declared : 'other';
      const value = squash(element.getAttribute('data-rf-value')) || textOf(element) || squash(element.textContent);
      if (!value) continue;
      addIdentifier(found, {
        kind, value, source: 'declared', confidence: 100,
        label: squash(element.getAttribute('data-rf-label')) || labelTextOf(element.previousElementSibling) || '',
      });
    }
  }

  /** A box somebody types the sample number into, where the form has one. */
  function identifiersFromInputs(found) {
    for (const input of document.querySelectorAll('input, select')) {
      if (!isFillable(input) && input.tagName !== 'SELECT') continue;
      const value = textOf(input);
      if (!value) continue;
      const names = [input.name, input.id, input.placeholder, input.getAttribute('aria-label')].filter(Boolean);
      let rule = null;
      let label = '';
      for (const name of names) {
        rule = identifierKindOf(String(name).replace(/[_\-]+/g, ' '));
        if (rule) { label = String(name); break; }
      }
      if (!rule) {
        const row = input.closest(ROW);
        const first = row ? cellsOf(row)[0] : null;
        if (first) { rule = identifierKindOf(labelTextOf(first)); label = cleanLabel(labelTextOf(first)); }
      }
      if (!rule) continue;
      addIdentifier(found, { kind: rule.kind, label, value, source: 'input', confidence: rule.weight });
    }
  }

  /** Nothing labelled it, but it is shaped like a sample number. */
  function identifiersFromShape(found) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        if (elements.host && elements.host.contains(node.parentElement)) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return squash(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let seen = 0;
    while (walker.nextNode() && seen < 4_000) {
      seen++;
      const text = squash(walker.currentNode.textContent);
      if (text.length > 64) continue;
      const shape = looksLikeIdentifier(text);
      if (!shape) continue;
      addIdentifier(found, { kind: shape.kind, label: '', value: text, source: 'shape', confidence: shape.weight });
    }
  }

  function detectIdentifiers() {
    const found = new Map();
    // Declared first, then labelled, then guessed, so a guess never displaces a
    // label and a label never displaces what the page states outright.
    identifiersFromDeclarations(found);
    identifiersFromTables(found);
    identifiersFromCaptions(found);
    identifiersFromInputs(found);
    identifiersFromShape(found);
    // A control lot below the sample rules and above the patient's: on a control
    // form it is the only identifier there is, and on a patient form a bare
    // "Lot No" is the reagent's.
    const rank = { sample: 0, request: 1, control: 2, patient: 3, other: 4 };
    return Array.from(found.values())
      .sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || b.confidence - a.confidence)
      .slice(0, 24);
  }

  /* ---- the result fields ------------------------------------------------- */

  /** What the form calls the box: the row it sits in, its label, or its name. */
  function labelForControl(control) {
    const row = control.closest(ROW);
    if (row) {
      const cells = cellsOf(row);
      const inputs = cells.flatMap(cell => Array.from(cell.querySelectorAll(FILLABLE)).filter(isFillable));
      // A first cell holding the box itself is not its caption.
      if (inputs.length <= 1 && cells.length && !cells[0].contains(control)) {
        const label = bestLabelFrom(cells[0], control);
        if (label) return { label, row, cells };
      }
    }
    if (control.id) {
      const tag = document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
      const label = tag ? cleanLabel(labelTextOf(tag)) : '';
      if (label) return { label, row, cells: row ? cellsOf(row) : [] };
    }
    const wrapping = control.closest('label');
    if (wrapping) {
      const label = bestLabelFrom(wrapping, control);
      if (label) return { label, row, cells: row ? cellsOf(row) : [] };
    }
    // A container a few levels up that holds this one box and some words.
    let node = control.parentElement;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const inputs = Array.from(node.querySelectorAll(FILLABLE)).filter(isFillable);
      if (inputs.length !== 1) break;
      const label = bestLabelFrom(node, control);
      if (label && label.length <= 90) return { label, row, cells: row ? cellsOf(row) : [] };
    }
    const previous = control.previousElementSibling;
    const label = previous ? cleanLabel(labelTextOf(previous)) : '';
    return { label, row, cells: row ? cellsOf(row) : [] };
  }

  /** The unit beside a result box, where the form offers one. */
  function unitNear(control, row) {
    const scope = row || control.parentElement;
    if (!scope) return null;
    for (const select of scope.querySelectorAll('select')) {
      const value = squash(select.options?.[select.selectedIndex]?.textContent ?? select.value);
      if (!value) continue;
      if (/^select\b/i.test(value) || /^--/.test(value)) return null;
      return value;
    }
    return null;
  }

  /** The reference range printed beside the box, kept for the record only. */
  function referenceNear(cells, labelCell) {
    for (let i = cells.length - 1; i > labelCell; i--) {
      const text = squash(cells[i].textContent);
      if (!text || text.length > 120) continue;
      if (/\d/.test(text) && /[-\u2013]|to\b|</.test(text)) return text;
    }
    return null;
  }

  /** Every box on this page that takes a result, with what the form calls it. */
  let fieldHandles = new Map();

  function detectFields() {
    fieldHandles = new Map();
    const fields = [];
    const controls = Array.from(document.querySelectorAll(FILLABLE)).filter(isFillable);

    for (const control of controls) {
      const read = labelForControl(control);
      // What the page calls the parameter, where it says so. A result grid laid
      // out in cards gives its boxes no cell to read a name out of, and the
      // name is the one thing a fill cannot get wrong.
      const declared = squash(control.getAttribute('data-rf-analyte'));
      const { row, cells } = read;
      const label = declared || read.label;
      if (!label) continue;
      // A box whose label names an identifier is not a result box.
      if (identifierKindOf(label)) continue;
      // Nor is a free-text remark or a signature.
      if (/remark|comment|note|reason|signature|verified|checked/i.test(label)) continue;
      if (label.length > 90) continue;

      const index = fields.length;
      fieldHandles.set(index, control);
      fields.push({
        index,
        label,
        unit: unitNear(control, row),
        referenceText: cells.length ? referenceNear(cells, 0) : null,
        current: textOf(control),
        kind: control.tagName === 'SELECT' ? 'select' : 'text',
      });
      if (fields.length >= 300) break;
    }
    return fields;
  }

  /** One pass over the page: what identifies it, and what it is asking for. */
  function scanPage() {
    /*
     * Identifiers first: the demographics read the patient number off them
     * rather than matching its shape a second time, so they have to be this
     * scan's and not the last one's.
     */
    const identifiers = detectIdentifiers();
    const demographics = detectDemographics(identifiers);
    return { identifiers, fields: detectFields(), demographics, demographicsTrace };
  }

  /* ---- who the patient is ------------------------------------------------ */

  /**
   * The patient's details, read off the result page.
   *
   * A derived result often needs the patient and not only the specimen: an
   * eGFR needs an age and a sex, and the analyser usually has neither. The
   * LIS does, printed at the top of the very page being filled.
   *
   * Read by LABEL rather than by position, because no two LIS products lay
   * this out the same way. Nothing here is specific to one of them: a caption
   * reading "Sex", "Gender", "DOB" or "Date of Birth" is what is looked for,
   * and the value is whatever follows it — the rest of its own text, the next
   * cell, or the next node along, exactly as identifiers are already read.
   *
   * Nothing is inferred from a name and nothing is guessed. A field this does
   * not find is reported absent, and the engine then asks for it rather than
   * assuming one.
   */
  const DEMOGRAPHIC_LABELS = [
    ['sex', /^(sex|gender)$/i],
    ['age', /^age$/i],
    ['birthDate', /^(d\.?o\.?b\.?|date of birth|birth date|birthdate|birth)$/i],
    ['patientName', /^(patient name|name of patient|full name|patient)$/i],
    ['specimenDate', /^(specimen date|sample date|collection date|collected|date collected|attendance date|visit date)$/i],
  ];
  /*
   * The sample barcode and the collection time are deliberately NOT above.
   * They are column headings in a table, and the caption walk takes whatever
   * follows a caption — which for a <th> is the NEXT COLUMN'S HEADING. It
   * read the collection time as "Collection Location". They are read from the
   * table by column instead, in readSampleDetails.
   */

  /* ==========================================================================
     Reading the patient off a result page
     --------------------------------------------------------------------------
     LHIMS labels most of its page and labels none of the part that matters.
     The name is a heading, the sex and age are bare text under it, and the
     date of birth is bare text under that. There is nothing to key on but the
     shapes themselves, so the shapes are written down here once.
     ======================================================================= */

  /*
   * An age, in any unit a register writes one in.
   *
   * LHIMS writes "21 Year(s)", and the same field has been seen as Years,
   * YEARS, year(s), YEAR(S), yrs, yr and 20yrs with no space. A baby is
   * "11 Month(s)", "36 Week(s)" or "0 Day(s)" — never years, because years
   * would say nothing about a baby.
   *
   * The unit is captured WITH the number and travels with it. Read as a bare
   * number, "11 Month(s)" is eleven years old and gets an adult's reference
   * intervals; the host reads the unit and converts, and this is where the
   * unit has to survive.
   */
  const AGE_SHAPE = /\b(\d{1,3}(?:\.\d{1,2})?)\s*(years?|yrs?|y|months?|mths?|mons?|mos?|mo|weeks?|wks?|w|days?|dys?|d)\b\s*(?:\(\s*s\s*\))?/i;
  const SEX_SHAPE = /\b(male|female)\b/i;
  /** dd-mm-yyyy, dd/mm/yyyy and the ISO order, which is what registers write. */
  const DATE_SHAPE = /\b(\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})\b/;

  /*
   * Words that appear in a patient header and are not a patient's name.
   *
   * A name is recognised by shape — letters, two or more words — and a page
   * is full of two-word headings. These are the ones that sit close enough to
   * the name to be mistaken for it.
   */
  const NOT_A_NAME = /^(basic information|patient details|patient|allergies|patient tags|sample details|membership type|blood group|is deceased|is pregnant|is staff patient|service parameters|lab result|lab report verification|male|female|none|nil|na|n\/a)$/i;

  /*
   * What a control says when nothing has been chosen in it.
   *
   * LHIMS puts a "Patient Name" dropdown on the result page whose first
   * option reads "Select Patient Name", and the caption walk took that as the
   * patient — so the panel showed "Select Patient Name" where the page's own
   * heading said who the patient actually was. An instruction to the person
   * using the form is never a value read off it.
   */
  const PLACEHOLDER = /^(--+\s*)?(please\s+)?(select|choose|pick|enter|search|type)\b|^(none selected|nothing selected|not selected|not set|not specified|--+)$/i;

  /*
   * A caption, not a value.
   *
   * "Patient No." is a column heading, and the panel showed it where the
   * patient's name belongs. A phrase ending in a field word is naming a box,
   * not a person. The word boundary matters: it rejects "Patient No." and
   * leaves a surname like Rashid alone.
   */
  const FIELD_CAPTION = /\b(no|num|number|id|code|tags?|type|date|status|group|name)\.?$/i;

  /**
   * Is this text a person's name?
   *
   * Letters, apostrophes and hyphens, in two or more words. No digits, which
   * rules out an identifier, a date and a money amount; nothing from the list
   * above; and a length a name actually has.
   */
  function looksLikeName(text) {
    const value = squash(text);
    if (!value || value.length < 3 || value.length > 70) return false;
    if (NOT_A_NAME.test(value) || PLACEHOLDER.test(value) || FIELD_CAPTION.test(value)) return false;
    if (/\d/.test(value)) return false;
    if (!/^[\p{L}][\p{L}'\-. ]*$/u.test(value)) return false;
    return value.split(/\s+/).filter(Boolean).length >= 2;
  }

  /**
   * Split a full name into its parts.
   *
   * First word is the given name, last is the family name, anything between
   * is a middle name. Nothing is reordered: a register that writes the family
   * name first would be mis-split by any rule, and guessing which convention
   * a page follows is worse than carrying the whole name as written.
   */
  function splitName(full) {
    const parts = squash(full).split(/\s+/).filter(Boolean);
    if (!parts.length) return null;
    return {
      full: parts.join(' '),
      firstName: parts[0],
      middleNames: parts.slice(1, -1).join(' ') || null,
      lastName: parts.length > 1 ? parts[parts.length - 1] : null,
    };
  }

  /*
   * Where each detail was found this time, reported back so the host can
   * learn the form. Reset at the start of every scan.
   */
  let demographicsTrace = [];

  /** Note that `field` came from `locator`, found by `strategy`. */
  function traceFound(field, strategy, locator, value) {
    if (!field || !locator) return;
    demographicsTrace.push({ field, strategy, locator: String(locator).slice(0, 300), value });
  }

  /** Note that a remembered place was tried and held nothing. */
  function traceMissed(field, strategy, locator) {
    demographicsTrace.push({ field, strategy, locator: String(locator).slice(0, 300), missed: true });
  }

  /**
   * What this form taught us last time, best place first.
   *
   * Tried BEFORE the shape search, never instead of it: a remembered place
   * that has stopped holding the value falls through to the search, and the
   * miss is reported so the host can retire it.
   */
  function recalledPlaces(field) {
    const memory = state.adapter?.memory;
    if (!Array.isArray(memory)) return [];
    return memory.filter(entry => entry && entry.field === field);
  }

  /**
   * Read one detail from a place this form has held it before.
   *
   * A locator is a caption for the label walk, a column heading for the
   * sample table, or a CSS path. Only the CSS path is resolved here; the
   * other two are what the ordinary passes already search for, and finding
   * them again is the ordinary pass doing its job.
   */
  /*
   * The shape each detail takes, so a remembered PLACE still yields the right
   * VALUE.
   *
   * A locator narrows where to look; it does not say what to take. The block
   * that holds the sex also holds the name, the age and the date of birth,
   * and returning its whole text as the sex would be worse than not
   * remembering at all. So the place is recalled and the shape still does the
   * extracting — on one element's text instead of the whole page.
   */
  const FIELD_SHAPES = {
    sex: text => (SEX_SHAPE.exec(text) ?? [])[1] ?? null,
    age: text => { const m = AGE_SHAPE.exec(text); return m ? squash(m[0]) : null; },
    birthDate: text => (DATE_SHAPE.exec(text) ?? [])[1] ?? null,
    patientName: text => (looksLikeName(text) ? squash(text) : null),
  };

  function readRemembered(field) {
    for (const place of recalledPlaces(field)) {
      if (!String(place.locator).startsWith('css:')) continue;
      let node = null;
      try { node = document.querySelector(String(place.locator).slice(4)); } catch { node = null; }
      if (!node || (elements.host && elements.host.contains(node))) {
        traceMissed(field, place.strategy || 'header', place.locator);
        continue;
      }
      const text = squash(textOf(node));
      const extract = FIELD_SHAPES[field];
      const value = extract ? extract(text) : text;
      if (value && !/^(na|n\/a|nil|none|-{1,2})$/i.test(value)) {
        traceFound(field, place.taught ? 'taught' : 'header', place.locator, value);
        return value;
      }
      traceMissed(field, place.strategy || 'header', place.locator);
    }
    return null;
  }

  /** A short, stable CSS path to one element, for remembering where it was. */
  function cssPathOf(node) {
    if (!node || node.nodeType !== 1) return null;
    const steps = [];
    let current = node;
    for (let depth = 0; current && current.nodeType === 1 && depth < 6; depth++) {
      if (current.id) { steps.unshift(`#${CSS.escape(current.id)}`); break; }
      const tag = current.tagName.toLowerCase();
      if (tag === 'body' || tag === 'html') break;
      const parent = current.parentElement;
      if (!parent) { steps.unshift(tag); break; }
      const siblings = [...parent.children].filter(child => child.tagName === current.tagName);
      steps.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(current) + 1})` : tag);
      current = parent;
    }
    return steps.length ? `css:${steps.join(' > ')}` : null;
  }

  function detectDemographics(identifiers) {
    const out = {};
    demographicsTrace = [];

    /*
     * What this form has held before, tried first. Everything below still
     * runs: a remembered place only saves the search, it never replaces it,
     * so a page that has been redesigned reads correctly on the first visit
     * after the change rather than reading stale.
     */
    for (const field of ['patientName', 'sex', 'age', 'birthDate', 'patientId']) {
      const value = readRemembered(field);
      if (value) out[field] = value;
    }
    const captions = document.querySelectorAll('b, strong, label, th, td, span, div, dt, p');
    for (const caption of captions) {
      if (elements.host && elements.host.contains(caption)) continue;
      const own = squash(Array.from(caption.childNodes)
        .filter(node => node.nodeType === 3).map(node => node.textContent).join(' '));
      // blockText, not textContent: a caption that WRAPS its control —
      // "Sex: <select>" — would otherwise carry every option it offers.
      const whole = blockText(caption);
      const label = (own || whole).replace(/[:?\s]+$/, '');
      if (!label || label.length > 32) continue;

      const field = DEMOGRAPHIC_LABELS.find(([, pattern]) => pattern.test(label));
      if (!field || out[field[0]]) continue;

      /*
       * The value is what follows the caption, and only that.
       *
       * The walk stops at the first element sibling. A definition list reads
       * <dt>Gender</dt><dd>NA</dd><dt>D.O.B.</dt>, and a walk that kept going
       * past the empty <dd> would take the NEXT FIELD'S LABEL as this field's
       * value — recording the sex as "D.O.B.". A caption is never a value, so
       * one that looks like a label is refused outright as well.
       */
      const candidates = [];
      if (whole.length > label.length) candidates.push(whole.slice(label.length));
      let node = caption.nextSibling;
      while (node) {
        if (node.nodeType === 3) { if (squash(node.textContent)) candidates.push(squash(node.textContent)); }
        else if (node.nodeType === 1) {
          /*
           * Read the way a person reads it. An element here may be a
           * control, and a <select>'s textContent is every option it offers
           * — so "Sex:" followed by an editor listing Female and Male gave
           * the sex as "FemaleMale". blockText takes the selected one.
           */
          candidates.push(blockText(node));
          break;
        }
        node = node.nextSibling;
      }
      if (caption.htmlFor) {
        const target = document.getElementById(caption.htmlFor);
        if (target) candidates.push(textOf(target));
      }
      for (const candidate of candidates) {
        const value = squash(candidate).replace(/^[:\-\u2013?\s]+/, '').slice(0, 60);
        if (!value || /^(na|n\/a|nil|none|unknown|-{1,2})$/i.test(value)) continue;
        /*
         * A caption gives us where to look, not what a name is. "Patient
         * Name" on LHIMS labels a dropdown, and what followed it was the
         * dropdown's own instruction rather than anybody's name.
         */
        if (field[0] === 'patientName' && !looksLikeName(value)) continue;
        if (DEMOGRAPHIC_LABELS.some(([, pattern]) => pattern.test(value.replace(/[:?\s]+$/, '')))) continue;
        out[field[0]] = value;
        traceFound(field[0], 'label', `label:${label}`, value);
        break;
      }
    }

    /*
     * A patient header that labels nothing.
     *
     * LHIMS prints the name as a heading and the sex, age and date of birth
     * as bare text beneath it, with no captions at all. Those shapes are
     * unmistakable on their own — "Male", "72 Year(s)", a dd-mm-yyyy date —
     * so they are read where a label did not supply them, and only from a
     * block that also holds one of the others, so a date somewhere else on
     * the page cannot be taken for a date of birth.
     */
    if (!out.sex || !out.age || !out.birthDate || !out.patientName) readPatientHeader(out, identifiers);
    readSampleDetails(out);

    /*
     * The patient number, which the page prints under the photograph with no
     * caption at all. The identifiers already detected know its shape — that
     * is what they are for — so the one the page calls a patient is taken
     * from there rather than matched a second time here.
     */
    if (!out.patientId) {
      const found = (identifiers ?? []).find(i => i.kind === 'patient');
      if (found?.value) {
        out.patientId = String(found.value).slice(0, 60);
        traceFound('patientId', 'label', `identifier:${found.label || found.kind}`, out.patientId);
      }
    }

    // The name as its parts, so the panel can show all of them.
    if (out.patientName) {
      const parts = splitName(out.patientName);
      if (parts) {
        out.patientName = parts.full;
        out.firstName = parts.firstName;
        if (parts.middleNames) out.middleNames = parts.middleNames;
        if (parts.lastName) out.lastName = parts.lastName;
      }
    }
    return out;
  }

  /**
   * The patient header, which labels nothing.
   *
   * LHIMS prints the name as a heading and the sex, age and date of birth as
   * bare text beneath it:
   *
   *     AKUA BOATENG MENSAH
   *     Female  -  22 Year(s)
   *     08-04-2004
   *     AS-A07-BBB1234
   *
   * Each of those has an unmistakable shape, so they are read where no label
   * supplied them, and only out of a block that holds at least two of them —
   * which is what makes it the patient's own block rather than a date
   * somewhere else on the page.
   */
  /**
   * An element's text, with the page's own structure respected.
   *
   * Two things textContent gets wrong here.
   *
   * It runs adjacent elements together, so <span>Mensah</span><span>Female
   * </span> reads as "MensahFemale" and the word boundary that finds a sex
   * is not there. Elements are joined with a space instead.
   *
   * And it returns every option of a <select>, so an inline sex editor
   * contributes "Male Female" to a block whatever the patient is. A control's
   * options are the choices on offer, not this patient's details, so only
   * the selected one is taken.
   */
  function blockText(element) {
    const parts = [];
    const walk = node => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          const text = squash(child.textContent);
          if (text) parts.push(text);
          continue;
        }
        if (child.nodeType !== 1) continue;
        if (elements.host && child === elements.host) continue;
        const tag = child.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'datalist') continue;
        if (tag === 'select') {
          const chosen = child.selectedOptions?.[0] ?? child.options?.[child.selectedIndex];
          const text = squash(chosen?.textContent);
          if (text && !PLACEHOLDER.test(text)) parts.push(text);
          continue;
        }
        walk(child);
      }
    };
    walk(element);
    return squash(parts.join(' '));
  }

  /** Does this block carry the identifier the page is about? */
  function holdsIdentifier(text, identifiers) {
    const haystack = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
    for (const identifier of identifiers ?? []) {
      const needle = String(identifier?.value ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
      if (needle.length >= 4 && haystack.includes(needle)) return true;
    }
    return false;
  }

  function readPatientHeader(out, identifiers) {
    /*
     * The block holding the MOST of the three, and the tightest such block.
     *
     * Most first, then shortest: a header holding sex, age and date of birth
     * contains a smaller element holding only sex and age, and taking the
     * shortest match outright would settle on that one and lose the date.
     */
    let best = null;
    let bestText = '';
    let bestScore = 0;
    let bestAnchored = false;
    for (const block of document.querySelectorAll('div, td, section, header, li, article')) {
      if (elements.host && elements.host.contains(block)) continue;
      const text = blockText(block);
      if (!text || text.length > 400) continue;
      const score = (SEX_SHAPE.test(text) ? 1 : 0) + (AGE_SHAPE.test(text) ? 1 : 0) + (DATE_SHAPE.test(text) ? 1 : 0);
      if (score < 2) continue;

      /*
       * A block carrying this page's patient number is this patient's block,
       * and that outranks any shape score.
       *
       * A result page holds more than one person's details: a picker, a
       * previous-visits list, a referral. One of those held a name, a sex, an
       * age and a date in a TIGHTER block than the patient's own, won on the
       * shortest-block rule, and the panel reported a thirty-four-year-old
       * woman for an eighteen-month-old boy. Sex and age drive the eGFR and
       * every paediatric reference interval, so the wrong block is not a
       * cosmetic fault.
       */
      const anchored = holdsIdentifier(text, identifiers);
      const better = anchored !== bestAnchored
        ? anchored
        : score !== bestScore
          ? score > bestScore
          : text.length < bestText.length;
      if (!best || better) {
        best = block;
        bestText = text;
        bestScore = score;
        bestAnchored = anchored;
      }
    }
    if (!best) return;

    const here = cssPathOf(best);
    if (!out.sex) {
      const m = SEX_SHAPE.exec(bestText);
      if (m) { out.sex = m[1]; traceFound('sex', 'header', here ?? 'header:patient-block', m[1]); }
    }
    /*
     * The age is taken WITH its unit — '22 Year(s)', not '22'. The host reads
     * the unit and converts; handing it a bare number would make every
     * infant an adult.
     */
    if (!out.age) {
      const m = AGE_SHAPE.exec(bestText);
      if (m) { out.age = squash(m[0]); traceFound('age', 'header', here ?? 'header:patient-block', out.age); }
    }

    /*
     * The date of birth, and only the date of birth.
     *
     * A result page carries several dates — attendance, collection, report —
     * and the one under the age is the only one that is a birth date. It is
     * taken from the patient block alone, and where the block holds more than
     * one date, the one that agrees with the stated age is taken.
     */
    if (!out.birthDate) {
      const dates = [...bestText.matchAll(new RegExp(DATE_SHAPE, 'g'))].map(m => m[1]);
      out.birthDate = dates.length > 1 ? (pickBirthDate(dates, out.age) ?? dates[0]) : dates[0] ?? undefined;
      if (!out.birthDate) delete out.birthDate;
      else traceFound('birthDate', 'header', here ?? 'header:patient-block', out.birthDate);
    }

    /*
     * The name is the heading of the block the sex and age are in: the first
     * thing inside it that reads as a person's name. Searched innermost-first
     * so a heading element wins over the whole block's run-together text.
     */
    if (!out.patientName) {
      /*
       * Headings first, then everything else.
       *
       * querySelectorAll returns DOCUMENT order, not selector order, so a
       * span earlier in the block beat the heading that actually carries the
       * name. The name is a heading on every LIS seen here, so headings are
       * searched as a group before anything else is considered.
       */
      const headings = [...best.querySelectorAll('h1, h2, h3, h4, h5, h6')];
      const rest = [...best.querySelectorAll('b, strong, a, span, div, p')];
      for (const node of [...headings, ...rest]) {
        if (elements.host && elements.host.contains(node)) continue;
        const own = squash(node.textContent);
        if (looksLikeName(own)) {
          out.patientName = own;
          traceFound('patientName', 'header', cssPathOf(node) ?? 'header:patient-block', own);
          break;
        }
      }
      // A heading that sits just ABOVE the block rather than inside it.
      if (!out.patientName) {
        let sibling = best.previousElementSibling;
        for (let steps = 0; sibling && steps < 3; steps++, sibling = sibling.previousElementSibling) {
          const own = squash(sibling.textContent);
          if (looksLikeName(own)) {
            out.patientName = own;
            traceFound('patientName', 'header', cssPathOf(sibling) ?? 'header:above-patient-block', own);
            break;
          }
        }
      }
    }
  }

  /**
   * Which of several dates in the patient block is the date of birth.
   *
   * The one that agrees with the age the page states. A page showing
   * "22 Year(s)" beside 08-04-2004 and 27-11-2026 is telling us which is
   * which, and reading the age is how we hear it.
   */
  function pickBirthDate(dates, ageText) {
    const stated = ageText ? AGE_SHAPE.exec(String(ageText)) : null;
    if (!stated) return null;
    const value = Number(stated[1]);
    const unit = String(stated[2] || 'y').toLowerCase()[0];
    const now = new Date();
    for (const text of dates) {
      const iso = isoFromLoose(text);
      if (!iso) continue;
      const born = new Date(`${iso}T00:00:00Z`);
      if (Number.isNaN(born.getTime()) || born > now) continue;
      const days = (now - born) / 86400000;
      const expected = unit === 'y' ? value * 365.25
        : unit === 'm' ? value * 30.436875
          : unit === 'w' ? value * 7 : value;
      // Within a year for an age stated in years, a month otherwise.
      if (Math.abs(days - expected) <= (unit === 'y' ? 366 : 31)) return text;
    }
    return null;
  }

  /** dd-mm-yyyy or yyyy-mm-dd to yyyy-mm-dd. Day-first where it is ambiguous. */
  function isoFromLoose(text) {
    const parts = String(text).split(/[-/.]/).map(p => p.trim());
    if (parts.length !== 3) return null;
    if (parts[0].length === 4) return `${parts[0]}-${pad(parts[1])}-${pad(parts[2])}`;
    const [a, b, c] = parts;
    if (Number(a) > 12) return `${c}-${pad(b)}-${pad(a)}`;
    if (Number(b) > 12) return `${c}-${pad(a)}-${pad(b)}`;
    return `${c}-${pad(b)}-${pad(a)}`;
  }

  function pad(value) { return String(value).padStart(2, '0'); }

  /**
   * The specimen, from the table the result page prints it in.
   *
   * LHIMS lists it under Sample Details, one row per specimen, with the
   * barcode, the collection date and the collection time in their own
   * columns. Read by COLUMN HEADING rather than by position, because a column
   * order is a layout decision and headings are not.
   */
  function readSampleDetails(out) {
    const WANTED = [
      ['sampleBarcode', /^(sample )?barcode$/i],
      ['specimenDate', /^collection date$/i],
      ['collectionTime', /^collection time$/i],
      ['sampleName', /^sample name$/i],
      ['sampleStatus', /^sample status$/i],
      ['collectionLocation', /^collection location$/i],
    ];
    for (const table of document.querySelectorAll('table')) {
      if (elements.host && elements.host.contains(table)) continue;
      const headers = [...table.querySelectorAll('thead th, thead td, tr:first-child th')]
        .map(cell => squash(cell.textContent).replace(/[:?\s]+$/, ''));
      if (!headers.length) continue;

      const columns = {};
      for (const [field, pattern] of WANTED) {
        const index = headers.findIndex(head => pattern.test(head));
        if (index >= 0) columns[field] = index;
      }
      // A barcode alone is not enough to call this the sample table.
      if (Object.keys(columns).length < 2) continue;

      const row = table.querySelector('tbody tr') ?? table.querySelectorAll('tr')[1];
      if (!row) continue;
      const cells = [...row.children].map(cell => squash(cell.textContent));
      for (const [field, index] of Object.entries(columns)) {
        const value = cells[index];
        if (!value || /^(na|n\/a|nil|none|-{1,2})$/i.test(value)) continue;
        /*
         * A labelled value already read off the page is not overwritten —
         * except the specimen date. The caption walk takes that from the
         * attendance date, which is the day the patient came in; the
         * collection date is the day the sample was drawn, and the age a
         * result belongs to is the age on the day of the sample.
         */
        if (!out[field] || field === 'specimenDate') {
          out[field] = value.slice(0, 60);
          traceFound(field, 'table', `column:${headers[index]}`, out[field]);
        }
      }
      return;
    }
  }

  /**
   * Put a value in, the way the page's own framework will notice.
   *
   * Assigning to `.value` is invisible to React, Vue and anything else holding
   * its own copy of the field's state: the box shows the number and the form
   * saves what the person last typed. The native setter plus the events is what
   * makes the framework agree with the screen. A plain PHP page needs none of
   * it and is unharmed by it.
   */
  function setValue(element, value) {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;

    if (element instanceof HTMLSelectElement) {
      const wanted = norm(value);
      const option = Array.from(element.options).find(o => norm(o.value) === wanted || norm(o.textContent) === wanted);
      if (!option) return false;
      element.value = option.value;
    } else if (setter) {
      setter.call(element, value);
    } else {
      element.value = value;
    }

    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    element.dispatchEvent(new Event('blur', { bubbles: true }));
    return true;
  }

  function flash(element, tone) {
    const previous = element.style.boxShadow;
    element.style.transition = 'box-shadow .25s ease';
    element.style.boxShadow = tone === 'ok' ? '0 0 0 2px #2DB7B2' : '0 0 0 2px #D97706';
    setTimeout(() => { element.style.boxShadow = previous; }, 1400);
  }

  /** Is this page actually the form, or only its address? */
  function formPresent(adapter) {
    const selector = String(adapter.formSelector || '').trim();
    if (!selector) return true;
    try { return Boolean(document.querySelector(selector)); } catch { return false; }
  }

  /* ==========================================================================
     The bubble
     ======================================================================= */
  /*
   * Two strokes and a dot: a transmission arriving. Hand-drawn because a
   * content script cannot reach an icon library at runtime, which is the one
   * place drawing a glyph is the honest option rather than the lazy one.
   */
  const LIVE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.8" stroke-linecap="round" aria-hidden="true">'
    + '<path d="M5 8a9 9 0 0 0 0 8M19 8a9 9 0 0 1 0 8M8.5 10.5a4 4 0 0 0 0 3M15.5 10.5a4 4 0 0 1 0 3"/>'
    + '<circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>';

  /* A single horizontal rule. Minimise, not close: the panel folds to its bar. */
  const MINIMISE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/></svg>';

  /*
   * A printer, in the same hand as the live icon beside it: the sheet going
   * in, the body, the sheet coming out, and the same small light.
   */
  const PRINT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M7.5 8.5V4h9v4.5"/>'
    + '<path d="M7.5 17H6a2.5 2.5 0 0 1-2.5-2.5V11A2.5 2.5 0 0 1 6 8.5h12a2.5 2.5 0 0 1 2.5 2.5v3.5A2.5 2.5 0 0 1 18 17h-1.5"/>'
    + '<path d="M7.5 14h9v6h-9z"/>'
    + '<circle cx="17" cy="11.3" r="1" fill="currentColor" stroke="none"/></svg>';

  const PANEL_CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; }
.wrap { position: fixed; z-index: 2147483000;
  font-family: var(--font, "Segoe UI", system-ui, -apple-system, Arial, sans-serif);
  color: #16202E; pointer-events: auto; }
.fab { width: 56px; height: 56px; border-radius: 50%; border: 0; cursor: grab; position: relative;
  display: flex; align-items: center; justify-content: center; color: #fff; touch-action: none;
  background: radial-gradient(circle at 30% 25%, #2A5CA8, #16284B); box-shadow: 0 8px 22px rgba(10, 22, 44, .34);
  transition: transform .12s ease, box-shadow .12s ease; }
.fab:hover { transform: scale(1.06); }
.fab:active { cursor: grabbing; }
.fab .ring { position: absolute; inset: 0; border-radius: 50%; border: 2px solid rgba(255,255,255,.18); }
.fab .dot { position: absolute; top: 3px; right: 3px; width: 14px; height: 14px; border-radius: 50%;
  border: 2px solid #16284B; background: #94A3B8; }
.fab .dot.ok { background: #16A34A; }
.fab .dot.warn { background: #D97706; }
.fab .dot.crit { background: #DC2626; }
.fab .dot.busy { background: #38BDF8; animation: pulse 1.1s ease-in-out infinite; }
@keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .35 } }

/* Keyboard focus, on everything that takes it. The panel sits on somebody
   else's page, so it cannot rely on that page having sane focus styles. */
.wrap button:focus-visible, .wrap input:focus-visible, .wrap select:focus-visible {
  outline: 2px solid #2DB7B2; outline-offset: 2px; }

/* Somebody who has asked for less motion gets none of it. The pulsing status
   dot is the only thing here that moves on its own, and it carries no
   information the colour does not. */
@media (prefers-reduced-motion: reduce) {
  .wrap *, .wrap *::before, .wrap *::after {
    animation-duration: .001ms !important; animation-iteration-count: 1 !important;
    transition-duration: .001ms !important; }
}

/*
 * The surface.
 *
 * --sheet is how opaque the panel is, set by the slider in the footer and
 * kept between .55 and 1. Below about .55 the page behind starts competing
 * with the result values, and a figure somebody is about to put in a
 * patient's record is the last thing that should be hard to read. The blur
 * does the work of separating the panel from the page; the transparency is
 * only how much of the page shows through it.
 *
 * Colours are unchanged: the same navy, slate and teal, now over glass.
 */
.panel { width: 376px; max-width: 94vw; max-height: 78vh; display: flex; flex-direction: column;
  font-size: calc(1em * var(--scale, 1));
  background: rgba(255, 255, 255, var(--sheet, .82));
  -webkit-backdrop-filter: blur(var(--blur, 22px)) saturate(150%);
  backdrop-filter: blur(var(--blur, 22px)) saturate(150%);
  border: 1px solid rgba(255, 255, 255, .55); border-radius: 18px; overflow: hidden;
  box-shadow: 0 1px 0 rgba(255,255,255,.7) inset, 0 20px 50px rgba(10, 22, 44, .22); }

/* Folded to its own bar. The host keeps receiving either way. */
.panel.min .body, .panel.min .ft, .panel.min .livewrap { display: none; }

/*
 * No blur where the person has asked for less transparency, and no
 * see-through either: the surface goes solid rather than merely unblurred,
 * which is what that setting is asking for.
 */
@media (prefers-reduced-transparency: reduce) {
  .panel { background: #fff; -webkit-backdrop-filter: none; backdrop-filter: none; }
}
.hd { display: flex; align-items: center; gap: 10px; padding: 11px 12px; cursor: grab; touch-action: none;
  background: var(--header, #16284B); color: #EAF1FF; }
.hd:active { cursor: grabbing; }
.hd .av { width: 32px; height: 32px; border-radius: 50%; flex: 0 0 auto; display: flex; align-items: center;
  justify-content: center; background: radial-gradient(circle at 30% 25%, #2A5CA8, #13315F); }
.hd .ti { flex: 1; min-width: 0; line-height: 1.2; }
.hd .ti strong { display: block; font-size: 13px; font-weight: 650; }
.hd .ti small { display: block; font-size: 10.5px; color: #A8BEE2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hd button { background: transparent; border: 0; color: #CFE0FF; cursor: pointer; padding: 4px; border-radius: 8px;
  display: flex; align-items: center; }
.hd button:hover { background: rgba(255,255,255,.14); }
.hd button:disabled { opacity: .38; cursor: default; }
.hd button:disabled:hover { background: transparent; }
/* The report on its way to the print dialog: the printer breathes until it opens. */
.hd button.working { opacity: 1; }
.hd button.working svg { animation: pulse 1.1s ease-in-out infinite; }

.body { padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto;
  background: rgba(247, 249, 252, .55); }
.row { display: flex; align-items: baseline; gap: 8px; font-size: 12px; }
.row span { color: #64748B; min-width: 74px; font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; }
.row strong { font-weight: 650; word-break: break-word; }
/* A result too extreme to calculate from, and the agreement to do it anyway. */
.extremes { border-left: 3px solid #D97706; }
.extreme + .extreme { margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(15,23,42,.08); }
.agree { display: flex; align-items: flex-start; gap: 8px; margin-top: 8px; cursor: pointer; }
.agree input { margin: 2px 0 0; width: 14px; height: 14px; accent-color: var(--accent, #1B3A6B); cursor: pointer; }
.agree span { font-size: 11.5px; line-height: 1.45; color: #16202E; }

.needrow { display: flex; align-items: center; gap: 8px; margin-top: 7px; }
.needrow span { color: #64748B; font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; flex: 1; }
.needrow input { width: 96px; padding: 5px 7px; font: inherit; font-size: 12px; color: #16202E;
  border: 1px solid #CBD5E1; border-radius: 8px; background: #fff; }
.needrow input:focus { outline: 2px solid #2DB7B2; outline-offset: 1px; border-color: #2DB7B2; }
.needrow select { width: 96px; padding: 5px 7px; font: inherit; font-size: 12px; color: #16202E;
  border: 1px solid #CBD5E1; border-radius: 8px; background: #fff; }
.needrow select:focus { outline: 2px solid #2DB7B2; outline-offset: 1px; border-color: #2DB7B2; }
.needrow.wide input, .needrow.wide select { width: 172px; }
/* What a report is not printed without, asked for when Print is pressed. */
.asks { border-left: 3px solid #D97706; }
.btn.small { padding: 6px 10px; font-size: 11.5px; border-radius: 8px; }
/* Correcting the patient's age or sex: a quiet text button on the row it corrects. */
.row .fix { margin-left: auto; flex: 0 0 auto; background: none; border: 0; padding: 0 2px; cursor: pointer;
  font: inherit; font-size: 10.5px; font-weight: 650; color: var(--accent, #1B3A6B); }
.row .fix:hover { text-decoration: underline; text-underline-offset: 2px; }
.row em.by { font-style: normal; font-weight: 400; color: #64748B; font-size: 10.5px; margin-left: 6px; }
.fixing { display: flex; flex-direction: column; padding: 2px 0; }
.fixing .pair { margin-top: 8px; }
.hint { display: block; margin-top: 7px; color: #64748B; font-size: 10.5px; }
.card { background: #fff; border: 1px solid #E2E8F0; border-radius: 10px; padding: 10px 11px; display: flex;
  flex-direction: column; gap: 7px; }
.chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px;
  font-size: 10.5px; font-weight: 700; letter-spacing: .02em; background: #EEF2F7; color: #475569; }
.chip.ok { background: #DCFCE7; color: #15803D; }
.chip.warn { background: #FEF3C7; color: #B45309; }
.chip.crit { background: #FEE2E2; color: #B91C1C; }
.chip.idle { background: #EEF2F7; color: #64748B; }
.msg { font-size: 11.5px; line-height: 1.5; color: #475569; margin: 0; }
.msg.crit { color: #B91C1C; }
.msg.warn { color: #B45309; }
.msg.err { color: #B91C1C; }
.results { list-style: none; margin: 0; padding: 0; max-height: 148px; overflow-y: auto;
  border: 1px solid #E2E8F0; border-radius: 10px; background: #fff; }
.results li { display: flex; justify-content: space-between; gap: 8px; padding: 4px 9px; font-size: 11.5px;
  border-bottom: 1px solid #F1F5F9; }
.results li:last-child { border-bottom: 0; }
.results li b { font-weight: 600; color: #0F172A; }
.results li em { font-style: normal; color: #64748B; font-variant-numeric: tabular-nums; }
.results li .flag { font-weight: 700; margin-left: 4px; }
.results li .flag.alert { color: #B91C1C; }
.results li .flag.quiet { color: #94A3B8; font-weight: 400; }
.card.compare { flex-direction: row; gap: 12px; }
.card.compare .col { flex: 1; min-width: 0; }
.card.compare h5 { margin: 0 0 4px; font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #64748B; font-weight: 700; }
.card.compare ul { list-style: none; margin: 0; padding: 0; max-height: 150px; overflow-y: auto; }
.card.compare li { font-size: 11px; padding: 1px 0; color: #0F172A; word-break: break-word; }
.card.compare li.more { color: #94A3B8; }
select.pick { width: 100%; font: inherit; font-size: 11.5px; padding: 5px 7px; border: 1px solid #CBD5E1;
  border-radius: 8px; background: #fff; }
.ft { padding: 10px 12px; border-top: 1px solid rgba(226, 232, 240, .9);
  background: rgba(255, 255, 255, .5); display: flex; flex-direction: column; gap: 8px; }

/* How much of the page shows through. One row, at the foot, out of the way. */
.sheet { display: flex; align-items: center; gap: 9px; }
.sheet span { color: #64748B; font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; white-space: nowrap; }
.sheet input[type=range] { flex: 1; accent-color: #1B3A6B; height: 18px; cursor: pointer; }

/* The live transmissions, read only. */
.livewrap { padding: 12px; display: flex; flex-direction: column; gap: 9px; overflow-y: auto;
  background: rgba(247, 249, 252, .55); }
.livewrap.hidden { display: none; }
.lvhd { display: flex; align-items: center; gap: 8px; }
.lvhd select { flex: 1; font: inherit; font-size: 12px; padding: 6px 8px; border-radius: 8px;
  border: 1px solid #CBD5E1; background: #fff; color: #16202E; }
.lvstate { font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; color: #64748B; }
.feed { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none;
  max-height: 46vh; overflow-y: auto; }
.feed li { display: flex; gap: 8px; font-size: 11.5px; line-height: 1.5; padding: 7px 9px;
  border: 1px solid rgba(226, 232, 240, .9); border-radius: 10px; background: rgba(255,255,255,.72); }
.feed li b { flex: 0 0 auto; font-weight: 600; font-variant-numeric: tabular-nums; color: #64748B; }
.feed li.ok b { color: #15803D; } .feed li.warn b { color: #B45309; } .feed li.err b { color: #B91C1C; }
.feed li span { word-break: break-word; }
.btn { font: inherit; font-size: 12.5px; font-weight: 600; padding: 9px 14px; border-radius: 10px; cursor: pointer;
  border: 1px solid var(--accent, #1B3A6B); background: var(--accent, #1B3A6B); color: #fff; display: flex; align-items: center;
  justify-content: center; gap: 7px; width: 100%; }
.btn:hover:not(:disabled) { background: #16284B; }
.btn:disabled { opacity: .45; cursor: default; }
.btn.ghost { background: #fff; color: #1B3A6B; }
.btn.ghost:hover:not(:disabled) { background: #EEF3FB; }
.btn.warn { background: #B45309; border-color: #B45309; }
.btn.warn:hover:not(:disabled) { background: #92400E; }
.pair { display: flex; gap: 8px; }
.note { font-size: 10.5px; color: #94A3B8; text-align: center; margin: 0; }
.hidden { display: none !important; }
`;

  const ICON = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v7.5L5.6 18A2.5 2.5 0 0 0 7.8 21h8.4a2.5 2.5 0 0 0 2.2-3L14 10.5V3"/><path d="M7 15h10"/></svg>`;
  const CLOSE = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`;

  /* ==========================================================================
     State
     ======================================================================= */
  const state = {
    adapter: null,
    /** What the last scan of the page found. */
    scan: { identifiers: [], fields: [], demographics: {}, demographicsTrace: [] },
    // Extreme readings agreed to for THIS page, cleared with everything else.
    confirmedExtremes: [],
    /**
     * Patient details typed in here because nothing else holds them — a
     * weight for a creatinine clearance, an age the register never recorded.
     * They last as long as the panel is open and are never saved.
     */
    manualInputs: {},
    verdict: null,
    busy: false,
    open: false,
    error: null,
    notice: null,
    chosenId: '',
    held: [],          // fields whose boxes already had something in them
    mismatch: null,    // what the form asked for against what the transmission holds
    heldPlan: null,
    lastUrl: location.href,
    lastIdentifier: '',
    /** The signature of the last page state scanned, so a re-scan is cheap. */
    lastShape: '',
    /** Why there is nothing to fill here, when there is nothing to fill here. */
    standBy: null,
    /** What SECHLIMS called the last refusal, when it refused. */
    errorCode: null,
    /** A print waiting on patient details nobody holds: which, what has been typed, and any refusal. */
    asking: null,
    /** The report is on its way to the print dialog. */
    printing: false,
    /** A patient detail is being kept with the result. */
    saving: false,
    /** The patient's age and sex open for correction, with what has been typed. */
    correcting: null,
    /** An age or sex typed into the awaiting card, until it has been kept. */
    typedDetails: {},
    /** This form has been populated for the sample on it. */
    populated: false,
    /**
     * The calculated values this panel wrote into the form, box by box. A
     * corrected age or sex rewrites these and nothing else: a box somebody
     * has typed into since is theirs.
     */
    written: [],
  };

  /**
   * Who is signed in, as the background worker reports it.
   *
   * A name and a yes or no, never a token. The session itself is held by the
   * worker for the whole browser profile, which is what lets six tabs work from
   * one sign-in.
   */
  let session = { signedIn: null, user: null };

  /** Turned off from Settings: the bubble leaves the page and stays away. */
  let stopped = false;

  let shadow = null;
  let elements = {};

  function mount() {
    const standing = document.getElementById(HOST_ID);
    // Already ours and still on the page: nothing to do.
    if (standing && elements.host === standing) return;
    /*
     * An element with our id that this script does not hold a reference to
     * is the wreckage of a mount that did not finish. Clearing it is what
     * lets the watchdog rebuild rather than find the id taken and give up.
     */
    if (standing) standing.remove();
    const host = document.createElement('div');
    host.id = HOST_ID;
    /*
     * The host takes no space and inherits nothing.
     *
     * `all: initial` alone leaves it an inline box sitting in the page's flow,
     * which on a long form puts it a thousand pixels below the fold and at the
     * mercy of whatever the page does to its own layout. Pinned, sized to
     * nothing and transparent to the pointer, it cannot be pushed about, and
     * the panel inside the shadow decides for itself where it sits.
     */
    host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0;'
      + ' margin: 0; padding: 0; border: 0; z-index: 2147483000; pointer-events: none;';
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <button class="fab" title="SECHLIMS Result Filler" part="fab">
        <span class="ring"></span><span class="dot idle"></span>${ICON}
      </button>
      <div class="panel hidden">
        <div class="hd">
          <span class="av">${ICON}</span>
          <span class="ti"><strong>SECHLIMS Result Filler</strong><small class="form-name">Checking this page…</small></span>
          <button class="print hidden" title="Print the report" aria-label="Print the report">${PRINT}</button>
          <button class="live" title="Live transmissions" aria-label="Live transmissions">${LIVE}</button>
          <button class="min" title="Minimise" aria-label="Minimise">${MINIMISE}</button>
          <button class="close" title="Close" aria-label="Close">${CLOSE}</button>
        </div>
        <div class="body"></div>
        <div class="livewrap hidden"></div>
        <div class="ft"></div>
      </div>`;

    shadow.append(style, wrap);
    // Inside the body where a page expects its own elements, not after it.
    (document.body || document.documentElement).appendChild(host);

    elements = {
      host, wrap,
      fab: wrap.querySelector('.fab'),
      dot: wrap.querySelector('.dot'),
      panel: wrap.querySelector('.panel'),
      header: wrap.querySelector('.hd'),
      formName: wrap.querySelector('.form-name'),
      body: wrap.querySelector('.body'),
      footer: wrap.querySelector('.ft'),
      close: wrap.querySelector('.close'),
      live: wrap.querySelector('.live'),
      print: wrap.querySelector('.print'),
      min: wrap.querySelector('.min'),
      panelEl: wrap.querySelector('.panel'),
      liveWrap: wrap.querySelector('.livewrap'),
    };

    elements.fab.addEventListener('click', event => { if (!dragged) { event.stopPropagation(); toggle(true); } });
    elements.close.addEventListener('click', () => toggle(false));
    // Draws the live transmissions inside the panel, read-only. Opening a tab
    // on the host was the earlier behaviour and the wrong one: the browser's
    // own session is not the extension's, so the tab landed on a login page.
    elements.live.addEventListener('click', event => { event.stopPropagation(); void toggleLive(); });
    // This result as the laboratory report, printed over the form. Shown only
    // to somebody who may print reports.
    elements.print.addEventListener('click', event => { event.stopPropagation(); void printReport(); });
    elements.min.addEventListener('click', event => {
      event.stopPropagation();
      elements.panelEl.classList.toggle('min');
      elements.min.title = elements.panelEl.classList.contains('min') ? 'Restore' : 'Minimise';
    });

    draggable(elements.fab);
    draggable(elements.header);
    restorePosition();
    /*
     * The appearance, now that there is something to apply it to. The
     * settings arrive with the forms, on a call made before this ran.
     */
    applyDisplay(null);
  }

  function unmount() {
    document.getElementById(HOST_ID)?.remove();
    shadow = null;
    elements = {};
  }

  /* ---- where it sits, and where the person left it ----------------------- */
  let dragged = false;
  function place(x, y) {
    const wrap = elements.wrap;
    if (!wrap) return;
    const maxX = Math.max(8, window.innerWidth - 80);
    const maxY = Math.max(8, window.innerHeight - 80);
    wrap.style.left = `${Math.min(Math.max(8, x), maxX)}px`;
    wrap.style.top = `${Math.min(Math.max(8, y), maxY)}px`;
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
  }

  function restorePosition() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(POSITION_KEY) || 'null'); } catch { saved = null; }
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(saved.x, saved.y);
    else place(window.innerWidth - 84, window.innerHeight - 96);
  }

  function draggable(handle) {
    let startX = 0, startY = 0, originX = 0, originY = 0, dragging = false;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      /*
       * A button inside the drag handle is a button, not a grab point.
       *
       * The panel is dragged by its header, and the close button sits in that
       * header. Capturing the pointer here sends every event that follows —
       * the click included — to the handle that captured it, so the close
       * button was never told it had been pressed and the panel would not
       * shut. The bubble itself is its own handle, which is why it opened
       * perfectly well while the X did nothing at all.
       */
      const control = event.target instanceof Element ? event.target.closest('button') : null;
      if (control && control !== handle) return;
      dragging = true; dragged = false;
      startX = event.clientX; startY = event.clientY;
      const rect = elements.wrap.getBoundingClientRect();
      originX = rect.left; originY = rect.top;
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', event => {
      if (!dragging) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragged = true;
      place(originX + dx, originY + dy);
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      const rect = elements.wrap.getBoundingClientRect();
      try { localStorage.setItem(POSITION_KEY, JSON.stringify({ x: rect.left, y: rect.top })); } catch { /* private window */ }
      setTimeout(() => { dragged = false; }, 60);
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  /**
   * Keep whatever is showing inside the window.
   *
   * The bubble lives in a corner, and the panel is twenty times its size: left
   * at the bubble's own position it opens off the bottom of the screen, which
   * is how a tool that works perfectly looks broken.
   */
  function clampIntoView() {
    const wrap = elements.wrap;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(rect.top, window.innerHeight - rect.height - 8));
    wrap.style.left = `${left}px`;
    wrap.style.top = `${top}px`;
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
  }

  function toggle(open) {
    state.open = open;
    elements.panel?.classList.toggle('hidden', !open);
    elements.fab?.classList.toggle('hidden', open);
    if (open) {
      void refresh();
      // Measured after the panel is laid out, not guessed at from its CSS.
      requestAnimationFrame(clampIntoView);
    } else {
      // Nothing keeps polling behind a closed panel.
      closeLive();
      restorePosition();
    }
  }

  /* ==========================================================================
     Rendering
     ======================================================================= */
  /**
   * ASTM fills its abnormality field on every result, and on a normal one it
   * says N. Painting that red turns a clean count into a wall of alarms.
   */
  /*
   * Age and sex, where the page supplied them.
   *
   * Shown because a derived result depends on them, so the bench can see at a
   * glance what a calculation had to work with. One line, and nothing at all
   * when there is nothing to say.
   */
  function patientLine() {
    const patient = state.verdict?.patient;
    if (!patient) return '';
    const rows = [];

    /*
     * The whole name, not the first of it.
     *
     * A BT1500 is handed a first name and nothing else, and the panel showed
     * that while the page itself carried all three. Whichever source holds
     * the fuller name is the one shown.
     */
    if (patient.patientName) {
      rows.push(`<div class="row"><span>Name</span><strong>${escapeHtml(patient.patientName)}</strong></div>`);
    }

    const parts = [];
    if (patient.sex) parts.push(patient.sex === 'M' ? 'Male' : 'Female');
    /*
     * The age as the register states it — '11 months', '36 weeks' — and not
     * as whole years, which is 0 for every infant and says nothing about
     * which infant.
     */
    if (patient.ageDetail?.label) parts.push(patient.ageDetail.label);
    else if (patient.age !== null && patient.age !== undefined) parts.push(`${patient.age} yr`);
    /*
     * The age and sex can be corrected here. What is entered is kept with the
     * result, the calculations are worked out again, and the boxes this panel
     * filled with them are rewritten.
     */
    const correctable = Boolean(state.verdict?.mayFill) && chosenTransmission()?.kind !== 'control';
    if (state.correcting && correctable) {
      rows.push(correctionBlock());
    } else if (parts.length) {
      const conflict = (patient.conflicts || []).length
        ? `<span class="flag warn">${escapeHtml((patient.conflicts || []).map(c => c.field).join(', '))} differs</span>` : '';
      // Marked where a person entered it, as the report marks it.
      const byHand = ['sex', 'age', 'birthDate'].some(field => patient.sources?.[field] === 'manual')
        ? '<em class="by">by hand</em>' : '';
      const fix = correctable ? '<button class="fix" data-fix="open" title="Correct the age or sex">Correct</button>' : '';
      rows.push(`<div class="row"><span>Patient details</span><strong>${escapeHtml(parts.join(' · '))}${conflict}${byHand}</strong>${fix}</div>`);
    }
    return rows.join('');
  }

  /** The age and sex, open for correction. */
  function correctionBlock() {
    const fixing = state.correcting;
    return `<div class="fixing" role="group" aria-label="Correct the patient details">
      <label class="needrow wide"><span>Sex</span>${detailInput('sex', fixing.sex, 'data-fix-field')}</label>
      <label class="needrow wide"><span>Age</span>${detailInput('age', fixing.age, 'data-fix-field')}</label>
      ${fixing.error ? `<p class="msg err">${escapeHtml(fixing.error)}</p>` : ''}
      <small class="hint">Kept with this result and used for its calculations${state.populated ? ', and the calculated boxes this panel filled are rewritten' : ''}.</small>
      <div class="pair">
        <button class="btn small" data-fix="save" ${state.saving ? 'disabled' : ''}>${state.saving ? 'Saving…' : 'Save'}</button>
        <button class="btn small ghost" data-fix="cancel">Cancel</button>
      </div>
    </div>`;
  }

  /*
   * A calculation that cannot run yet, and what it is waiting for.
   *
   * A patient detail nobody holds can be supplied here and the calculation
   * then completes. Everything else fills meanwhile — nothing waits on this.
   * A missing RESULT is not asked for: that is a parameter the analyser did
   * not send, and typing one in would put a number nobody measured into a
   * patient's record.
   */
  const NEED_LABELS = { age: 'Age', sex: 'Sex', weight: 'Weight in kg', height: 'Height in cm' };
  /**
   * The details kept with the result once typed, as against those used for
   * this form only. An age or a sex belongs to the patient and is printed on
   * the report; a weight is the day's.
   */
  const KEPT_NEEDS = new Set(['age', 'sex']);

  function pendingBlock() {
    const pending = (state.verdict?.pendingCalculations || []).filter(p => (p.missingPatient || []).length);
    if (!pending.length) return '';
    const wanted = [...new Set(pending.flatMap(p => p.missingPatient || []))];
    const rows = wanted.map(need => KEPT_NEEDS.has(need) ? `
      <label class="needrow">
        <span>${escapeHtml(NEED_LABELS[need])}</span>
        ${detailInput(need, state.typedDetails[need] ?? '', 'data-keep')}
      </label>` : `
      <label class="needrow">
        <span>${escapeHtml(NEED_LABELS[need] || need)}</span>
        <input class="need" data-need="${escapeHtml(need)}" type="number"
          value="${escapeHtml(state.manualInputs[need] || '')}" />
      </label>`).join('');
    const one = wanted.length === 1;
    const kept = wanted.some(need => KEPT_NEEDS.has(need))
      ? ' An age or sex entered here is kept with the result and printed on its report.' : '';
    return `<div class="card">
      <div class="row"><span>Awaiting</span><strong>${escapeHtml(pending.map(p => p.analyte).join(', '))}</strong></div>
      ${rows}
      <small class="hint">Calculated as soon as ${one ? 'it is' : 'these are'} entered.${kept} Everything else populates without ${one ? 'it' : 'them'}.</small>
    </div>`;
  }

  /*
   * A result too extreme to calculate from, and the one decision this panel
   * ever asks for.
   *
   * A urea:creatinine ratio divided by a creatinine of 8 umol/L is
   * arithmetically fine and clinically meaningless — a diluted sample, a
   * short draw, a decimal point in the wrong place — and the ratio built on
   * it lands in a record looking like a finding.
   *
   * So the calculations that depend on it wait, and nothing else does: the
   * measured values populate as usual on the same click. The question is
   * asked only when a reading is actually outside the laboratory's limits,
   * which is the only time a question is worth a person's time.
   */
  function extremeBlock() {
    const held = (state.verdict?.pendingCalculations || []).filter(p => (p.extremes || []).length);
    if (!held.length) return '';

    // One entry per reading, however many calculations it holds up.
    const byToken = new Map();
    for (const entry of held) {
      for (const extreme of entry.extremes || []) {
        const token = extremeToken(extreme);
        if (!byToken.has(token)) byToken.set(token, { extreme, waiting: [] });
        byToken.get(token).waiting.push(entry.analyte);
      }
    }

    const rows = [...byToken.entries()].map(([token, { extreme, waiting }]) => `
      <div class="extreme">
        <p class="msg warn">${escapeHtml(extreme.message)}</p>
        <div class="row"><span>Waiting on it</span><strong>${escapeHtml(waiting.join(', '))}</strong></div>
        <label class="agree">
          <input type="checkbox" data-extreme="${escapeHtml(token)}"
            ${state.confirmedExtremes.includes(token) ? 'checked' : ''} />
          <span>I have checked this result. Calculate from it.</span>
        </label>
      </div>`).join('');

    return `<div class="card extremes">
      <div class="row"><span>Held</span><strong>${escapeHtml([...new Set(held.map(h => h.analyte))].join(', '))}</strong></div>
      ${rows}
      <small class="hint">Everything else populates without this.</small>
    </div>`;
  }

  /** The same identity the host gives a finding, so an agreement matches it. */
  function extremeToken(extreme) {
    const tidy = value => String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
    return `${tidy(extreme.analyte)}|${tidy(extreme.unit)}|${extreme.value}`;
  }

  /* ==========================================================================
     The report, and the patient details it is not printed without
     --------------------------------------------------------------------------
     The printer in the header prints this result as the laboratory report,
     each examination on a page of its own, over the form and without leaving
     it. A report is not printed without the patient's name, identifier, age
     and sex: where nobody holds one of them it is asked for when Print is
     pressed, and kept with the result so it is never asked for again.

     An age or sex entered here, whether asked for, supplied to a calculation
     or corrected, is kept with the transmission exactly as one entered under
     Result Reports is. The calculations are worked out again at once, and a
     form already populated has the calculated boxes this panel filled brought
     up to date. Filling never waits on any of it.
     ======================================================================= */
  const DETAIL_LABELS = { patientName: 'Patient name', patientId: 'Patient ID', age: 'Age', sex: 'Sex' };
  const DETAIL_WORDS = { patientName: 'patient name', patientId: 'patient ID', age: 'age', sex: 'sex' };

  /** The transmission the panel is showing: the one chosen, or the first. */
  function chosenTransmission() {
    const offered = state.verdict?.transmissions || [];
    return offered.find(t => String(t.id) === String(state.chosenId)) ?? offered[0] ?? null;
  }

  /** "age and sex", "patient ID, age or sex". */
  function detailsPhrase(fields, joiner) {
    const words = fields.map(field => DETAIL_WORDS[field] || field);
    return words.length > 1 ? `${words.slice(0, -1).join(', ')} ${joiner} ${words[words.length - 1]}` : (words[0] || '');
  }

  /** A box for one patient detail. */
  function detailInput(field, value, attribute) {
    if (field === 'sex') {
      return `<select ${attribute}="sex">
        <option value="">Choose</option>
        <option value="M"${value === 'M' ? ' selected' : ''}>Male</option>
        <option value="F"${value === 'F' ? ' selected' : ''}>Female</option>
      </select>`;
    }
    return `<input ${attribute}="${escapeHtml(field)}" type="text" value="${escapeHtml(value ?? '')}"${field === 'age' ? ' placeholder="45 years"' : ''} />`;
  }

  function setPrintButton() {
    const button = elements.print;
    if (!button) return;
    const verdict = state.verdict;
    // For somebody who may print reports, on a form being worked.
    const offered = Boolean(state.adapter && verdict?.mayPrint);
    button.classList.toggle('hidden', !offered);
    if (!offered) return;
    const ready = Boolean(verdict.mayFill && chosenTransmission());
    button.disabled = !ready || state.printing || state.saving;
    button.classList.toggle('working', state.printing);
    const title = state.printing ? 'Preparing the report'
      : ready ? 'Print the report'
      : 'The report can be printed once this form matches a transmission';
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  /** The details a print is waiting for, asked for in one card. */
  function askBlock() {
    const asking = state.asking;
    if (!asking) return '';
    const sample = chosenTransmission()?.sampleId || state.verdict?.matchedOn?.value || '';
    const one = asking.missing.length === 1;
    const rows = asking.missing.map(field => `
      <label class="needrow wide"><span>${escapeHtml(DETAIL_LABELS[field] || field)}</span>
        ${detailInput(field, asking.values[field] ?? '', 'data-ask-field')}</label>`).join('');
    return `<div class="card asks" role="group" aria-label="Details needed before printing">
      <div class="row"><span>Before printing</span><strong>${sample ? `Sample ${escapeHtml(sample)}` : 'This result'}</strong></div>
      <p class="msg">It has no ${escapeHtml(detailsPhrase(asking.missing, 'or'))} on record. Enter ${one ? 'it' : 'them'} to print the report.</p>
      ${rows}
      ${asking.error ? `<p class="msg err">${escapeHtml(asking.error)}</p>` : ''}
      <small class="hint">Kept with this result and marked on the report as entered by hand.</small>
      <div class="pair">
        <button class="btn small" data-ask="print" ${state.saving || state.printing ? 'disabled' : ''}>${state.saving ? 'Saving…' : 'Save and print'}</button>
        <button class="btn small ghost" data-ask="cancel">Cancel</button>
      </div>
    </div>`;
  }

  async function printReport() {
    if (state.printing || state.saving || !state.adapter || !state.verdict?.mayFill || !state.verdict?.mayPrint) return;
    const chosen = chosenTransmission();
    if (!chosen) return;
    state.error = null;
    state.notice = null;
    const missing = chosen.kind === 'control' ? [] : (state.verdict.printNeeds || []);
    if (missing.length) {
      state.asking = { missing, values: {}, error: null };
      // Folded to its bar, the question would be asked where nobody can see it.
      elements.panelEl?.classList.remove('min');
      if (elements.min) elements.min.title = 'Minimise';
      render();
      requestAnimationFrame(() => elements.body?.querySelector('[data-ask-field]')?.focus());
      return;
    }
    state.asking = null;
    await sendToPrint(chosen);
  }

  /** Keep what was typed into the card, ask again, then print. */
  async function askAndPrint() {
    const asking = state.asking;
    if (!asking || state.saving || state.printing) return;
    const values = {};
    for (const field of asking.missing) values[field] = String(asking.values[field] ?? '').trim();
    const empty = asking.missing.filter(field => !values[field]);
    if (empty.length) { asking.error = `Enter the ${detailsPhrase(empty, 'and')}.`; render(); return; }
    asking.error = null;
    const kept = await keepDetails(values);
    if (!kept.ok) {
      if (state.asking) state.asking.error = kept.error;
      render();
      return;
    }
    await afterDetailsChanged();
    // Whatever still stands in the way is what the host now says.
    const still = state.verdict?.printNeeds || [];
    if (still.length) {
      state.asking = { missing: still, values: {}, error: `The ${detailsPhrase(still, 'and')} ${still.length === 1 ? 'is' : 'are'} still needed.` };
      render();
      return;
    }
    state.asking = null;
    const chosen = chosenTransmission();
    if (chosen) await sendToPrint(chosen);
    else render();
  }

  /** What the form itself says about the patient and the specimen, so the report says the same. */
  function pageDetails() {
    const found = state.scan.demographics || {};
    const pick = keys => Object.fromEntries(keys.map(key => [key, found[key] ?? null]));
    return {
      lis: pick(['patientId', 'patientName', 'firstName', 'middleNames', 'lastName', 'sex', 'birthDate', 'age']),
      specimen: {
        sampleName: found.sampleName ?? null,
        collectionDate: found.specimenDate ?? null,
        collectionTime: found.collectionTime ?? null,
        collectionLocation: found.collectionLocation ?? null,
      },
    };
  }

  async function sendToPrint(chosen) {
    state.printing = true;
    state.error = null;
    render();
    const answer = await ask('reportHtml', {
      messageId: chosen.id,
      ...pageDetails(),
      confirmedExtremes: state.confirmedExtremes,
    });
    const outcome = answer.ok ? await printFrame(answer.data.key) : { ok: false, reason: answer.error };
    state.printing = false;
    if (!outcome.ok) state.error = `The report was not printed. ${outcome.reason}`;
    render();
  }

  /**
   * Print a report the worker is holding, from the extension's own page.
   *
   * The page is put inside the form, out of sight, and prints itself: the
   * browser's print dialog opens over the form, and the page is taken away
   * again once the dialog closes. Nothing navigates and no tab opens. The
   * page answers only with the key it was given, so nothing else on the form
   * can pass for it.
   */
  function printFrame(key) {
    return new Promise(resolve => {
      if (!shadow) { resolve({ ok: false, reason: 'The panel is no longer on this page.' }); return; }
      const page = new URL(chrome.runtime.getURL('print.html'));
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      // Laid out at a sheet's width, so a page can be measured, and kept off the screen.
      frame.style.cssText = 'position: fixed; left: -12000px; top: 0; width: 900px; height: 1300px;'
        + ' border: 0; opacity: 0; pointer-events: none;';
      let settled = false;
      let timer = null;
      const listen = event => {
        const data = event.data;
        if (event.origin !== page.origin || !data || data.key !== key) return;
        // The dialog is opening, and it stays open for as long as it takes.
        if (data.sechlimsPrint === 'printing') clearTimeout(timer);
        else if (data.sechlimsPrint === 'done') finish({ ok: true });
        else if (data.sechlimsPrint === 'failed') finish({ ok: false, reason: data.reason || 'The print page could not print it.' });
      };
      const finish = outcome => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', listen);
        // A moment's grace, so the page is not taken away under a closing dialog.
        setTimeout(() => frame.remove(), 1_000);
        resolve(outcome);
      };
      window.addEventListener('message', listen);
      // A page that never answers is one the browser would not open.
      timer = setTimeout(() => finish({
        ok: false, reason: 'The print page did not open. Reload this page and press Print again.',
      }), 15_000);
      page.hash = new URLSearchParams({ key, origin: location.origin }).toString();
      frame.src = page.href;
      shadow.appendChild(frame);
    });
  }

  /**
   * Keep patient details with the transmission on show.
   *
   * The host verifies the identifier again and keeps them only against a
   * transmission that still matches this form; the audit trail records who
   * entered them. Answers whether they were kept, and why not.
   */
  let keeping = Promise.resolve();
  function keepDetails(details) {
    const run = async () => {
      const chosen = chosenTransmission();
      if (!state.adapter || !chosen) return { ok: false, error: 'This form no longer matches a transmission.' };
      state.saving = true;
      state.busy = true;
      render();
      const answer = await ask('savePatient', {
        adapterCode: state.adapter.adapterCode,
        detectedIdentifiers: state.scan.identifiers,
        messageId: chosen.id,
        details,
      });
      state.saving = false;
      state.busy = false;
      render();
      return answer.ok ? { ok: true } : { ok: false, error: answer.error };
    };
    // One at a time, so two details typed in quick succession are both kept.
    const turn = keeping.then(run, run);
    keeping = turn.catch(() => null);
    return turn;
  }

  /** The patient changed: ask again, and bring the calculated boxes this panel filled up to date. */
  async function afterDetailsChanged() {
    await refresh({ force: true });
    if (state.populated) await rewriteCalculated();
  }

  /** An age or sex typed into the awaiting card: kept, and the calculation runs. */
  async function keepTyped(field, raw) {
    const value = String(raw ?? '').trim();
    state.typedDetails[field] = value;
    if (!value) return;
    const kept = await keepDetails({ [field]: value });
    if (!kept.ok) { state.error = kept.error; render(); return; }
    delete state.typedDetails[field];
    await afterDetailsChanged();
  }

  function openCorrection() {
    const patient = state.verdict?.patient;
    const sex = patient?.sex ?? '';
    const age = patient?.ageDetail?.label
      || (patient?.age !== null && patient?.age !== undefined ? `${patient.age} years` : '');
    state.correcting = { sex, age, was: { sex, age }, error: null };
    render();
    requestAnimationFrame(() => elements.body?.querySelector('[data-fix-field]')?.focus());
  }

  async function saveCorrection() {
    const fixing = state.correcting;
    if (!fixing || state.saving) return;
    // Only what was changed: an untouched detail stays with whatever holds it.
    const changed = {};
    for (const field of ['sex', 'age']) {
      const now = String(fixing[field] ?? '').trim();
      if (now !== String(fixing.was[field] ?? '').trim()) changed[field] = now;
    }
    if (!Object.keys(changed).length) { state.correcting = null; render(); return; }
    const kept = await keepDetails(changed);
    if (!kept.ok) {
      if (state.correcting) state.correcting.error = kept.error;
      render();
      return;
    }
    state.correcting = null;
    await afterDetailsChanged();
  }

  /** Mark the boxes a plan fills with a calculated parameter rather than a measured one. */
  function markCalculated(entries, plan) {
    const calculated = new Set((plan.calculated || []).map(result => norm(result.analyte)));
    const sources = plan.mode === 'detected' ? plan.assignments || [] : plan.fields || [];
    entries.forEach((entry, index) => {
      const source = sources[index];
      entry.calculated = Boolean(source) && calculated.has(norm(source.sourceCode || source.analyte));
    });
  }

  /** Note which calculated values are in the form because this panel put them there. */
  function rememberWritten(entries) {
    for (const entry of entries) {
      if (!entry.calculated || !entry.element) continue;
      const now = textOf(entry.element);
      if (!now || norm(now) !== norm(entry.value)) continue;
      state.written = state.written.filter(written => written.element !== entry.element);
      state.written.push({ element: entry.element, value: now, label: entry.label });
    }
  }

  /**
   * The patient's age or sex changed after the form was populated.
   *
   * The calculated values are worked out again and written into the boxes
   * this panel filled with them. A box somebody has typed into since is left
   * as they left it, a calculation that can now run fills its empty box, and
   * one that can no longer run has the figure it left taken away rather than
   * left standing. A measured value is never touched.
   */
  async function rewriteCalculated() {
    if (!state.adapter || !state.verdict?.mayFill || !state.populated) return;
    state.busy = true;
    render();
    state.scan = scanPage();
    // The request Populate makes, for the transmission on show. The match was
    // confirmed when the form was populated.
    const response = await ask('populate', {
      adapterCode: state.adapter.adapterCode,
      detectedIdentifiers: state.scan.identifiers,
      detectedDemographics: state.scan.demographics || {},
      demographicsTrace: state.scan.demographicsTrace || [],
      confirmedExtremes: state.confirmedExtremes,
      manualInputs: state.manualInputs,
      detectedFields: state.scan.fields,
      messageId: state.chosenId || undefined,
      confirmed: true,
      url: location.href,
      title: document.title,
    });
    state.busy = false;
    if (!response.ok) { state.error = response.error; render(); return; }

    const plan = response.data;
    const entries = plan.mode === 'detected' ? resolveAssignments(plan) : resolveConfigured(plan);
    markCalculated(entries, plan);
    const current = entries.filter(entry => entry.calculated && entry.element);

    let filled = 0;
    let overwritten = 0;
    const updated = [];
    const left = [];
    const cleared = [];
    const failures = [];
    for (const entry of current) {
      const before = state.written.find(written => written.element === entry.element);
      const now = textOf(entry.element);
      // A figure somebody typed, or one they have changed since it was filled.
      if (before ? now !== before.value : now !== '') { left.push(entry.label); continue; }
      if (norm(now) === norm(entry.value)) continue;
      if (setValue(entry.element, entry.value)) {
        filled++;
        if (now) overwritten++;
        updated.push(entry.label);
        flash(entry.element, now ? 'warn' : 'ok');
      } else {
        failures.push(`${entry.label}: this field would not take the value ${entry.value}`);
      }
    }
    for (const before of state.written) {
      if (current.some(entry => entry.element === before.element)) continue;
      if (!document.contains(before.element) || textOf(before.element) !== before.value) continue;
      if (setValue(before.element, '')) { cleared.push(before.label); flash(before.element, 'warn'); }
    }
    state.written = state.written.filter(written => !cleared.includes(written.label));
    rememberWritten(current);
    await report(plan, filled, left.length + failures.length, overwritten, failures);

    const said = [];
    if (updated.length) said.push(`Updated for the patient details: ${updated.join(', ')}.`);
    if (cleared.length) said.push(`${cleared.join(', ')} cleared, as ${cleared.length === 1 ? 'it' : 'they'} can no longer be calculated.`);
    if (left.length) said.push(`${left.join(', ')} left as typed.`);
    state.notice = said.length ? `${said.join(' ')} Review and save as usual.` : null;
    state.error = failures.length ? failures.join(' · ') : null;
    render();
  }

  /** Another sample, or another page: nothing about the last one carries over. */
  function forgetSample() {
    state.asking = null;
    state.correcting = null;
    state.typedDetails = {};
    state.populated = false;
    state.written = [];
    state.chosenId = '';
  }

  /* ==========================================================================
     How the panel looks
     --------------------------------------------------------------------------
     Set by an administrator under Result Filler, Display, and read from there.
     None of it is adjustable on this panel: the panel is where a result is
     filled, not where the software is configured, and a bench finding a
     slider under the Confirm button is a bench about to press the wrong
     thing.

     Whatever arrives is clamped. Transparency below about .55 lets the page
     behind compete with the result values, and a figure somebody is about to
     put in a patient's record is the last thing that should be hard to read.
     ======================================================================= */
  const SHEET_MIN = 0.55;
  const SHEET_MAX = 1;

  /*
   * How the panel looks, as an administrator set it under Display.
   *
   * Kept here as well as applied, for two reasons. The settings arrive with
   * the forms, on a call made BEFORE the panel is built, so there was nothing
   * to apply them to and they were silently dropped — which is why nothing an
   * administrator set ever showed on a bench. And the panel is rebuilt
   * whenever the bubble is remounted, so the last known settings have to be
   * reapplied rather than re-fetched.
   */
  let currentDisplay = null;

  function applyDisplay(display) {
    if (display) currentDisplay = display;
    const settings = currentDisplay;
    /*
     * Set on the WRAP, not the panel.
     *
     * --font is read by .wrap, which is the panel's ancestor; set on the
     * panel it could never reach the rule that uses it, so the typeface
     * setting did nothing at all. Custom properties inherit downward, so the
     * wrap serves every rule that reads one.
     */
    const target = elements.wrap;
    if (!settings || !target) return;

    /*
     * A number, or the default. `Number(x) ?? fallback` does NOT do this:
     * Number(undefined) is NaN, and ?? only catches null and undefined, so an
     * unset blur produced blur(NaNpx) — which a browser discards, taking the
     * glass with it.
     */
    const number = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

    const sheet = Math.min(SHEET_MAX, Math.max(SHEET_MIN, number(settings.surfaceOpacity, 0.82)));
    target.style.setProperty('--sheet', String(sheet));
    target.style.setProperty('--blur', `${Math.min(40, Math.max(0, number(settings.blur, 22)))}px`);
    if (settings.accent) target.style.setProperty('--accent', String(settings.accent));
    if (settings.headerColour) target.style.setProperty('--header', String(settings.headerColour));
    const scale = Math.min(1.3, Math.max(0.85, number(settings.fontScale, 1)));
    target.style.setProperty('--scale', String(scale));
    if (settings.fontFamily) {
      target.style.setProperty('--font', `${settings.fontFamily}, "Segoe UI", system-ui, sans-serif`);
    } else {
      target.style.removeProperty('--font');
    }
  }

  /* ==========================================================================
     The live transmissions
     --------------------------------------------------------------------------
     Read only, by construction. It lists what the analysers have sent and
     says nothing that could change a link: there is no fetch, no start, no
     stop and no setting here, because a result-entry form is not where a
     transmission should be reconfigured.

     Polled only while it is open, and the timer is cleared the moment it
     closes, so a panel sitting idle on a page costs nothing.
     ======================================================================= */
  let liveTimer = null;
  let liveCursor = 0;
  let liveLinkId = '';
  let liveRows = [];

  async function toggleLive() {
    const showing = !elements.liveWrap.classList.contains('hidden');
    if (showing) { closeLive(); return; }
    elements.panelEl.classList.remove('min');
    elements.liveWrap.classList.remove('hidden');
    elements.live.title = 'Close live transmissions';

    if (!liveRows.length) {
      const answer = await ask('liveLinks');
      if (!answer.ok) {
        elements.liveWrap.innerHTML = `<div class="msg err">${escapeHtml(answer.error)}</div>`;
        return;
      }
      liveRows = answer.data || [];
    }
    if (!liveRows.length) {
      elements.liveWrap.innerHTML = '<div class="msg">No analyser link is configured.</div>';
      return;
    }
    // The analyser this form's results came from, where that is known.
    const fromHere = state.verdict?.transmissions?.[0]?.linkId;
    liveLinkId = String(fromHere && liveRows.some(r => r.id === fromHere) ? fromHere : liveRows[0].id);
    liveCursor = 0;
    renderLive([], null);
    await pollLive();
    liveTimer = setInterval(() => { void pollLive(); }, 2500);
  }

  function closeLive() {
    elements.liveWrap.classList.add('hidden');
    elements.live.title = 'Live transmissions';
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  }

  async function pollLive() {
    if (!liveLinkId) return;
    const answer = await ask('liveEvents', { linkId: liveLinkId, after: liveCursor });
    if (!answer.ok) { renderLive([], null, answer.error); return; }
    liveCursor = answer.data.cursor ?? liveCursor;
    renderLive(answer.data.events ?? [], answer.data.link, null, true);
  }

  const seenEvents = [];

  function renderLive(events, link, error, append) {
    if (!append) seenEvents.length = 0;
    for (const event of events) seenEvents.push(event);
    // The newest at the top, and a bounded list: a busy analyser would
    // otherwise grow this without end while the panel sits open.
    while (seenEvents.length > 120) seenEvents.shift();

    const options = liveRows.map(row =>
      `<option value="${row.id}"${String(row.id) === liveLinkId ? ' selected' : ''}>${escapeHtml(row.name)}</option>`).join('');
    const body = error
      ? `<div class="msg err">${escapeHtml(error)}</div>`
      : !seenEvents.length
        ? '<div class="msg">Nothing has arrived yet. This updates as the analyser transmits.</div>'
        : `<ul class="feed">${[...seenEvents].reverse().map(event => `
            <li class="${liveTone(event.level)}"><b>${escapeHtml(String(event.at ?? '').slice(11, 19) || '--:--:--')}</b>
            <span>${escapeHtml(event.text)}</span></li>`).join('')}</ul>`;

    elements.liveWrap.innerHTML = `
      <div class="lvhd">
        <select class="lvpick" aria-label="Analyser">${options}</select>
        <span class="lvstate">${escapeHtml(link?.state ? String(link.state) : 'live')}</span>
      </div>
      ${body}`;
    elements.liveWrap.querySelector('.lvpick')?.addEventListener('change', event => {
      liveLinkId = event.target.value;
      liveCursor = 0;
      seenEvents.length = 0;
      void pollLive();
    });
  }

  function liveTone(level) {
    if (level === 'error') return 'err';
    if (level === 'warn') return 'warn';
    if (level === 'ok' || level === 'in') return 'ok';
    return '';
  }

  function flagTone(flag) {
    const raw = String(flag ?? '').trim().toUpperCase();
    if (!raw || raw === 'N' || raw === 'NORM' || raw === 'NORMAL' || raw === 'NR') return 'quiet';
    return 'alert';
  }

  const TONES = {
    verified: 'ok', near_match: 'warn', already_entered: 'warn',
    ambiguous: 'crit', no_identifier: 'crit', not_found: 'crit', blocked: 'crit', no_results: 'idle',
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function setDot() {
    if (!elements.dot) return;
    const tone = state.busy ? 'busy'
      : state.error ? 'crit'
      : state.verdict ? (TONES[state.verdict.status] || 'idle')
      : state.standBy?.tone === 'crit' ? 'crit'
      : state.standBy?.tone === 'warn' ? 'warn'
      : 'idle';
    elements.dot.className = `dot ${tone}`;
  }

  function render() {
    setDot();
    setPrintButton();
    if (!elements.panel || !state.open) return;
    if (!state.adapter) { renderStandBy(); return; }

    elements.formName.textContent = state.adapter.name;

    const verdict = state.verdict;
    const chosen = verdict?.transmissions?.find(t => String(t.id) === String(state.chosenId)) ?? verdict?.transmissions?.[0];
    const sample = verdict?.matchedOn ?? primaryIdentifier();
    const patient = state.scan.identifiers.find(i => i.kind === 'patient');

    const parts = [];

    // What the page was read as, first: the bench should be able to see that
    // the right sample was picked up before looking at anything else.
    parts.push(`<div class="card">
      <div class="row"><span>${escapeHtml(sample?.label || 'Sample')}</span><strong>${sample?.value
        ? escapeHtml(sample.value)
        : '<em style="color:#B91C1C;font-style:normal">no sample identifier found on this page</em>'}</strong></div>
      ${patient ? `<div class="row"><span>${escapeHtml(patient.label || 'Patient')}</span><strong>${escapeHtml(patient.value)}</strong></div>` : ''}
      <div class="row"><span>Read</span><strong>${state.scan.fields.length} result field(s)</strong></div>
      ${verdict ? `<div class="row"><span>Status</span><span class="chip ${TONES[verdict.status] || 'idle'}">${escapeHtml(verdict.label)}</span></div>` : ''}
      ${verdict?.summary ? `<p class="msg ${TONES[verdict.status] === 'crit' ? 'crit' : TONES[verdict.status] === 'warn' ? 'warn' : ''}">${escapeHtml(verdict.summary)}</p>` : ''}
      ${(verdict?.warnings || []).map(w => `<p class="msg warn">${escapeHtml(w)}</p>`).join('')}
    </div>`);

    if (state.error) parts.push(`<p class="msg crit">${escapeHtml(state.error)}</p>`);
    parts.push(askBlock());

    if (state.mismatch) {
      const column = (title, items) => `<div class="col"><h5>${title}</h5><ul>${
        items.slice(0, 10).map(item => `<li>${escapeHtml(item)}</li>`).join('')
      }${items.length > 10 ? `<li class="more">and ${items.length - 10} more</li>` : ''}</ul></div>`;
      parts.push(`<div class="card compare">
        ${column('This form asks for', state.mismatch.asksFor.map(f => f.label))}
        ${column('The transmission has', state.mismatch.carries.map(r => r.analyte || r.code))}
      </div>`);
      if (state.mismatch.suggestions.length) {
        parts.push(`<p class="msg warn">Closest: ${state.mismatch.suggestions.slice(0, 3)
          .map(s => `${escapeHtml(s.sourceCode)} → ${escapeHtml(s.fieldLabel)}`).join(', ')}. Add an alias under Result Filler to accept it.</p>`);
      }
    }
    if (state.notice) parts.push(`<p class="msg">${escapeHtml(state.notice)}</p>`);

    if (verdict?.transmissions?.length > 1) {
      parts.push(`<select class="pick">${verdict.transmissions.map(t => `
        <option value="${t.id}" ${String(t.id) === String(chosen?.id) ? 'selected' : ''}>
          ${escapeHtml(t.sampleId || t.id)} · ${escapeHtml(String(t.receivedAt).replace('T', ' ').slice(0, 16))} · ${t.results} result(s)
        </option>`).join('')}</select>`);
    }

    if (chosen?.readings?.length) {
      parts.push(`<div class="card">
        <div class="row"><span>From</span><strong>${escapeHtml(chosen.analyser || 'Analyser')} · ${escapeHtml(String(chosen.receivedAt).replace('T', ' ').slice(0, 16))}</strong></div>
        ${chosen.patient ? `<div class="row"><span>Patient</span><strong>${escapeHtml(chosen.patient)}</strong></div>` : ''}
        ${patientLine()}
        <ul class="results">${chosen.readings.map(r => `
          <li><b>${escapeHtml(r.analyte || r.code)}</b><em>${escapeHtml(r.value)}${r.unit ? ` ${escapeHtml(r.unit)}` : ''}${r.flag ? `<span class="flag ${flagTone(r.flag)}">${escapeHtml(r.flag)}</span>` : ''}</em></li>`).join('')}
        </ul>
      </div>`);
    }

    parts.push(extremeBlock());
    parts.push(pendingBlock());

    /*
     * A box being typed in keeps the cursor when the panel is redrawn round
     * it, which it now is as soon as a detail is entered.
     */
    const focused = shadow?.activeElement;
    const focusKey = focused && ['data-need', 'data-keep', 'data-ask-field', 'data-fix-field']
      .map(name => (focused.getAttribute?.(name) ? `[${name}="${focused.getAttribute(name)}"]` : null))
      .find(Boolean);
    elements.body.innerHTML = parts.join('\n');
    if (focusKey) elements.body.querySelector(focusKey)?.focus();
    requestAnimationFrame(clampIntoView);
    for (const box of elements.body.querySelectorAll('.need')) {
      box.addEventListener('input', event => {
        const name = event.target.getAttribute('data-need');
        const value = event.target.value.trim();
        if (value) state.manualInputs[name] = value;
        else delete state.manualInputs[name];
      });
      // Used at once: the calculation waiting on it is asked for again.
      box.addEventListener('change', () => { void refresh({ force: true }); });
    }
    // An age or sex a calculation is waiting on: kept with the result as soon as it is entered.
    for (const box of elements.body.querySelectorAll('[data-keep]')) {
      const field = box.getAttribute('data-keep');
      box.addEventListener('input', event => { state.typedDetails[field] = event.target.value; });
      box.addEventListener('change', event => { void keepTyped(field, event.target.value); });
    }
    // The details a print is waiting for.
    for (const box of elements.body.querySelectorAll('[data-ask-field]')) {
      const field = box.getAttribute('data-ask-field');
      const hold = event => { if (state.asking) state.asking.values[field] = event.target.value; };
      box.addEventListener('input', hold);
      box.addEventListener('change', hold);
      box.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        void askAndPrint();
      });
    }
    elements.body.querySelector('[data-ask="print"]')?.addEventListener('click', () => { void askAndPrint(); });
    elements.body.querySelector('[data-ask="cancel"]')?.addEventListener('click', () => { state.asking = null; render(); });
    // Correcting the age or sex.
    elements.body.querySelector('[data-fix="open"]')?.addEventListener('click', () => openCorrection());
    for (const box of elements.body.querySelectorAll('[data-fix-field]')) {
      const field = box.getAttribute('data-fix-field');
      const hold = event => { if (state.correcting) state.correcting[field] = event.target.value; };
      box.addEventListener('input', hold);
      box.addEventListener('change', hold);
      box.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        void saveCorrection();
      });
    }
    elements.body.querySelector('[data-fix="save"]')?.addEventListener('click', () => { void saveCorrection(); });
    elements.body.querySelector('[data-fix="cancel"]')?.addEventListener('click', () => { state.correcting = null; render(); });
    /*
     * Agreeing to an extreme reading re-asks the host at once, so the held
     * calculations appear without a second click. The agreement is kept on
     * this scan only: it travels with the request and is not stored.
     */
    for (const box of elements.body.querySelectorAll('[data-extreme]')) {
      box.addEventListener('change', event => {
        const token = event.target.getAttribute('data-extreme');
        if (event.target.checked) {
          if (!state.confirmedExtremes.includes(token)) state.confirmedExtremes.push(token);
        } else {
          state.confirmedExtremes = state.confirmedExtremes.filter(t => t !== token);
        }
        void refresh();
      });
    }
    elements.body.querySelector('.pick')?.addEventListener('change', event => {
      state.chosenId = event.target.value;
      state.asking = null;
      state.correcting = null;
      // Its own patient, calculations and report, asked for at once.
      void refresh({ force: true });
    });

    renderFooter(verdict);
  }

  /**
   * The panel on a page with nothing to fill.
   *
   * Which is most pages: the pending-results list, a search, whatever the bench
   * had open already. The bubble is there because being there is the point —
   * the next patient's form is one click away — so it says plainly why it is
   * waiting, and nothing more.
   */
  function renderStandBy() {
    const waiting = state.standBy || { title: 'Checking this page…', text: '' };
    elements.formName.textContent = waiting.title;
    const rows = [];
    if (session.signedIn && session.user?.fullName) {
      rows.push(`<div class="row"><span>Signed in</span><strong>${escapeHtml(session.user.fullName)}</strong></div>`);
    }
    if (state.scan.fields.length) {
      rows.push(`<div class="row"><span>Read</span><strong>${state.scan.fields.length} result field(s)</strong></div>`);
    }
    elements.body.innerHTML = `<div class="card">
      ${waiting.text ? `<p class="msg ${waiting.tone === 'crit' ? 'crit' : waiting.tone === 'warn' ? 'warn' : ''}">${escapeHtml(waiting.text)}</p>` : ''}
      ${rows.join('')}
    </div>`;
    elements.footer.innerHTML = `<div class="pair">
      <button class="btn ghost" data-action="recheck">Check again</button>
      <button class="btn ghost" data-action="options">Settings</button>
    </div>`;
    wireFooter();
    requestAnimationFrame(clampIntoView);
  }

  function renderFooter(verdict) {
    const buttons = [];
    const canFill = Boolean(verdict?.mayFill) && Boolean(state.adapter) && !state.busy;
    const needsAgreement = verdict && (verdict.status === 'near_match' || verdict.status === 'already_entered');

    if (state.held.length) {
      buttons.push(`<p class="msg warn">${state.held.length} field(s) on this form already have a value.</p>`);
      buttons.push(`<div class="pair">
        <button class="btn warn" data-action="overwrite">Overwrite them</button>
        <button class="btn ghost" data-action="keep">Keep what is there</button>
      </div>`);
    } else {
      buttons.push(`<button class="btn" data-action="populate" ${canFill ? '' : 'disabled'}>
        ${state.busy ? 'Working…' : needsAgreement ? 'Confirm and populate results' : 'Populate results'}
      </button>`);
      buttons.push(`<div class="pair">
        <button class="btn ghost" data-action="recheck">Re-check</button>
        <button class="btn ghost" data-action="options">Settings</button>
      </div>`);
    }
    buttons.push('<p class="note">Populates the form only. Review, save and authorise as usual.</p>');

    elements.footer.innerHTML = buttons.join('\n');
    wireFooter();
  }

  function wireFooter() {
    elements.footer.querySelectorAll('button[data-action]').forEach(button => {
      button.addEventListener('click', () => {
        const action = button.dataset.action;
        if (action === 'populate') void populate({ confirmed: true, overwrite: false });
        if (action === 'overwrite') void fillHeld();
        if (action === 'keep') void keepHeld();
        if (action === 'recheck') {
          // On a form, ask SECHLIMS again. On a page with nothing to fill, read
          // the page again first — it may have become one since.
          if (state.adapter) void refresh({ force: true });
          else { state.scan = scanPage(); void evaluate(); }
        }
        if (action === 'options') void ask('openOptions');
      });
    });
  }

  /* ==========================================================================
     The flow
     ======================================================================= */
  async function detectAdapter() {
    const response = await ask('adapters', { url: location.href });
    if (!response.ok) {
      state.error = response.error;
      state.errorCode = response.code || null;
      state.adapter = null;
      return false;
    }
    // The rules for recognising an identifier come from SECHLIMS, so the page
    // and the server can never disagree about what a barcode looks like.
    if (response.data.detection) detectionRules = response.data.detection;
    // How the panel looks, as an administrator set it.
    if (response.data.display) applyDisplay(response.data.display);
    // A sign-out carries no name, and keeping the last one would have the
    // panel ask for a sign-in under the name of whoever signed out.
    session = response.data.signedIn === false
      ? { signedIn: false, user: null }
      : { signedIn: true, user: response.data.user || session.user };
    const candidates = (response.data.matched || []).filter(formPresent);
    state.adapter = candidates[0] || null;
    state.error = null;
    state.errorCode = null;
    return Boolean(state.adapter);
  }

  /** The identifier a fill would be filed against, as the page gave it. */
  function primaryIdentifier() {
    return state.scan.identifiers.find(i => i.kind === 'sample')
      ?? state.scan.identifiers.find(i => i.kind === 'request')
      ?? state.scan.identifiers.find(i => i.kind === 'control')
      ?? state.scan.identifiers.find(i => i.kind === 'patient')
      ?? null;
  }

  /** Enough of the page's state to notice it has changed, without re-reading it. */
  function pageShape() {
    const identifiers = state.scan.identifiers.map(i => `${i.kind}=${i.value}`).join('|');
    return `${location.href}#${identifiers}#${state.scan.fields.length}`;
  }

  async function refresh({ force = false } = {}) {
    if (!state.adapter && !(await detectAdapter())) {
      // Nothing to verify. Read the page anyway while somebody is looking at
      // the panel, so it can say what it found rather than only what it could
      // not do — "33 result fields and no form configured for this address" is
      // the one answer an administrator can act on.
      if (state.open && !state.scan.fields.length) state.scan = scanPage();
      standBy();
      return;
    }

    state.scan = scanPage();
    const identifier = primaryIdentifier();
    const shape = pageShape();

    if (!identifier) {
      state.verdict = {
        status: 'no_identifier',
        label: 'No identifier on the page',
        summary: state.scan.fields.length
          ? 'This page carries result fields but nothing that identifies the sample. Nothing will be filled.'
          : 'Nothing on this page identifies a sample yet.',
        mayFill: false, transmissions: [],
      };
      state.lastShape = shape;
      render();
      return;
    }
    if (!force && shape === state.lastShape && state.verdict) { render(); return; }
    if (identifier.value !== state.lastIdentifier) forgetSample();

    state.busy = true; state.error = null; state.notice = null; state.held = []; render();
    const response = await ask('verify', {
      adapterCode: state.adapter.adapterCode,
      detectedIdentifiers: state.scan.identifiers,
      detectedDemographics: state.scan.demographics || {},
      // Where each detail was found, so the host learns this form. Sent on a
      // request that was already being made; nothing waits on it.
      demographicsTrace: state.scan.demographicsTrace || [],
      // Extreme readings this person has looked at and accepted.
      confirmedExtremes: state.confirmedExtremes,
      manualInputs: state.manualInputs,
      detectedFields: state.scan.fields,
      // The transmission chosen in the panel, so the patient and the
      // calculations shown are that transmission's.
      messageId: state.chosenId || undefined,
      url: location.href,
      title: document.title,
    });
    state.busy = false;
    if (!response.ok) {
      state.error = response.error;
      state.verdict = null;
    } else {
      state.verdict = response.data;
      // Chosen stays chosen, while it is still offered.
      const offered = response.data.transmissions || [];
      state.chosenId = offered.some(t => String(t.id) === String(state.chosenId)) ? state.chosenId : offered[0]?.id ?? '';
      state.lastShape = shape;
      state.lastIdentifier = identifier.value;
    }
    render();
  }

  /**
   * Fill the form.
   *
   * The page is read AGAIN first. Between the bubble appearing and the button
   * being pressed a person may have opened a panel, switched sample or had the
   * page reload a section under them, and filling a plan built against the page
   * as it used to be is how a number lands in the wrong box.
   */
  async function populate({ confirmed, overwrite }) {
    if (!state.adapter || !state.verdict?.mayFill) return;
    state.busy = true; state.error = null; state.notice = null; render();

    state.scan = scanPage();
    const response = await ask('populate', {
      adapterCode: state.adapter.adapterCode,
      detectedIdentifiers: state.scan.identifiers,
      detectedDemographics: state.scan.demographics || {},
      // Where each detail was found, so the host learns this form. Sent on a
      // request that was already being made; nothing waits on it.
      demographicsTrace: state.scan.demographicsTrace || [],
      // Extreme readings this person has looked at and accepted.
      confirmedExtremes: state.confirmedExtremes,
      manualInputs: state.manualInputs,
      detectedFields: state.scan.fields,
      messageId: state.chosenId || undefined,
      confirmed: Boolean(confirmed),
      url: location.href,
      title: document.title,
    });
    state.busy = false;

    if (!response.ok) {
      state.error = response.error;
      // Show the two lists side by side: a mismatch nobody can see is a
      // mismatch nobody can fix.
      state.mismatch = response.detail?.unmatched?.length || response.detail?.unfilled?.length
        ? { carries: response.detail.unmatched || [], asksFor: response.detail.unfilled || [], suggestions: response.detail.suggestions || [] }
        : null;
      render();
      return;
    }
    state.mismatch = null;
    const plan = response.data;
    const entries = plan.mode === 'detected' ? resolveAssignments(plan) : resolveConfigured(plan);
    markCalculated(entries, plan);

    const unresolvedRequired = entries.filter(entry => !entry.element && entry.required);
    if (unresolvedRequired.length) {
      await ask('outcome', {
        fillUid: plan.fillUid, filled: 0, skipped: entries.length, abandoned: false,
        failures: unresolvedRequired.map(entry => `${entry.label}: ${entry.reason}`),
      });
      state.error = `Stopped before populating anything: ${unresolvedRequired.map(e => e.label).join(', ')} could not be found on this form (${unresolvedRequired[0].reason}).`;
      render();
      return;
    }

    const failures = entries.filter(entry => !entry.element).map(entry => `${entry.label}: ${entry.reason}`);
    for (const left of plan.unmatched || []) {
      failures.push(`${left.analyte || left.code}: this form has no field for it`);
    }
    /*
     * Boxes deliberately left alone because the unit could not be reconciled.
     *
     * These are reported exactly like any other field that was not filled, so
     * a result withheld for its unit is as visible as one the form had no box
     * for. A box quietly skipped is the one outcome worse than a box filled
     * wrongly, because nobody looks for it.
     */
    for (const held of plan.unitReview || []) {
      failures.push(`${held.fieldLabel || held.analyte}: ${held.units ? held.units.note : 'the unit could not be reconciled'}`);
    }
    /*
     * Filled, but with no unit stated on one side to check against. Not a
     * failure — a form naming no unit is the ordinary case — so it is said
     * once, plainly, rather than listed as an error beside each box.
     */
    const unverified = (plan.unitUnverified || []).map(a => a.fieldLabel || a.analyte);
    /*
     * Parameters worked out rather than measured. Named in the notice so a
     * calculated figure is never mistaken for one the analyser sent.
     */
    const worked = (plan.calculated || []).map(c => c.analyte);
    for (const waiting of plan.pendingCalculations || []) {
      const wants = [...(waiting.missingResults || []), ...(waiting.missingPatient || [])];
      if (waiting.note) failures.push(`${waiting.analyte}: ${waiting.note}`);
      else if (wants.length) failures.push(`${waiting.analyte}: needs ${wants.join(', ')}`);
    }
    const targets = entries.filter(entry => entry.element);
    const occupied = targets.filter(entry => textOf(entry.element) !== '');
    const free = targets.filter(entry => textOf(entry.element) === '');

    let filled = 0;
    let overwritten = 0;
    for (const entry of free) {
      if (setValue(entry.element, entry.value)) { filled++; flash(entry.element, 'ok'); }
      else failures.push(`${entry.label}: this field would not take the value ${entry.value}`);
    }

    const policy = plan.overwritePolicy || 'confirm';
    if (occupied.length && (overwrite || policy === 'allow')) {
      for (const entry of occupied) {
        if (setValue(entry.element, entry.value)) { filled++; overwritten++; flash(entry.element, 'warn'); }
      }
    }
    // What this panel put where a calculated parameter goes, so that a
    // corrected age or sex rewrites those boxes and no others.
    rememberWritten(targets);
    state.populated = true;

    if (occupied.length && !overwrite && policy === 'confirm') {
      state.held = occupied;
      state.heldPlan = { plan, filled, overwritten, failures };
      state.notice = `${filled} field(s) populated.`;
      render();
      return;
    }

    const skipped = (occupied.length && !overwrite && policy === 'never') ? occupied.length : 0;
    await report(plan, filled, skipped + failures.length, overwritten, failures);
    state.notice = `${filled} field(s) populated${skipped ? `, ${skipped} left as they were` : ''}${failures.length ? `, ${failures.length} not populated` : ''}.`
      + `${worked.length ? ` ${worked.join(', ')} calculated, not measured.` : ''}`
      + `${unverified.length ? ` ${unverified.length} field(s) state no unit on this form. Check ${unverified.slice(0, 4).join(', ')}.` : ''}`
      + ' Review and save as usual.';
    state.error = failures.length ? failures.join(' · ') : null;
    render();
  }

  /**
   * A plan SECHLIMS built against the page's own fields.
   *
   * The handles are the ones this scan created, so no selector is resolved and
   * nothing can be mistaken for something else: assignment 7 is the box the
   * scanner labelled 7 and no other.
   */
  function resolveAssignments(plan) {
    return (plan.assignments || []).map(assignment => {
      const element = fieldHandles.get(assignment.index);
      return {
        label: assignment.fieldLabel || assignment.analyte,
        value: assignment.value,
        required: Boolean(assignment.required),
        element: element && isFillable(element) ? element : null,
        reason: element ? 'that field is no longer editable' : 'that field is no longer on the page',
      };
    });
  }

  /** A plan built from configured selectors, for a form that reads as nothing. */
  function resolveConfigured(plan) {
    return (plan.fields || []).map(field => {
      const found = resolveControl(field, plan);
      return {
        label: field.analyte || field.sourceCode,
        value: field.value,
        required: Boolean(field.required),
        element: found.element,
        reason: found.reason || 'not found',
      };
    });
  }

  /** One field, found exactly once — or not used at all. */
  function resolveControl(spec, meta) {
    const kind = spec.selectorKind || 'row';
    const selector = String(spec.selector || '').trim();
    if (!selector) return { element: null, reason: 'no selector configured' };
    try {
      if (kind === 'css' || kind === 'name' || kind === 'id') {
        const query = kind === 'css' ? selector
          : kind === 'name' ? `[name="${CSS.escape(selector)}"]`
          : `#${CSS.escape(selector)}`;
        const found = Array.from(document.querySelectorAll(query)).filter(isFillable);
        if (found.length === 1) return { element: found[0], reason: null };
        if (found.length > 1) return { element: null, reason: `${found.length} fields match that selector, so none was populated` };
        return { element: null, reason: 'no field matches that selector' };
      }
      // Everything else is a name on the page, which the scanner already read.
      const wanted = [selector, ...(spec.aliases || [])].map(norm);
      for (const [index, control] of fieldHandles) {
        const field = state.scan.fields[index];
        if (!field) continue;
        const label = norm(field.label);
        if (wanted.some(want => want && (label === want || label.startsWith(want)))) {
          return { element: control, reason: null };
        }
      }
      return { element: null, reason: 'no field on this page carries that name' };
    } catch (error) {
      return { element: null, reason: `that selector could not be read: ${error.message}` };
    }
  }

  async function fillHeld() {
    const context = state.heldPlan;
    if (!context) return;
    let filled = context.filled;
    let overwritten = context.overwritten;
    for (const entry of state.held) {
      if (setValue(entry.element, entry.value)) { filled++; overwritten++; flash(entry.element, 'warn'); }
      else context.failures.push(`${entry.label}: this field would not take the value`);
    }
    rememberWritten(state.held);
    await report(context.plan, filled, context.failures.length, overwritten, context.failures);
    state.notice = `${filled} field(s) populated, ${overwritten} overwritten. Review and save as usual.`;
    state.held = []; state.heldPlan = null;
    render();
  }

  async function keepHeld() {
    const context = state.heldPlan;
    if (!context) return;
    await report(context.plan, context.filled, state.held.length + context.failures.length, context.overwritten, context.failures);
    state.notice = `${context.filled} field(s) filled. ${state.held.length} left exactly as they were.`;
    state.held = []; state.heldPlan = null;
    render();
  }

  function report(plan, filled, skipped, overwritten, failures) {
    return ask('outcome', { fillUid: plan.fillUid, filled, skipped, overwritten, failures });
  }

  /* ==========================================================================
     Staying put
     ----------------------------------------------------------------------------
     A result-entry screen is usually one page that changes underneath, so the
     bubble follows the address rather than the load, and re-reads the
     identifier as the person works.
     ======================================================================= */
  /**
   * Decide whether this page is one of ours, and get ready on it.
   *
   * The scan runs whether or not the panel is open, so the bubble's dot is
   * already green by the time somebody looks at it: on a form the laboratory
   * uses forty times a morning, the answer should be waiting rather than
   * fetched when asked for.
   */
  async function evaluate() {
    if (stopped) return;
    const matched = await detectAdapter();
    /*
     * The bubble belongs on the page whatever the page turns out to be.
     *
     * A laboratory works in tabs: the pending list, six patients opened out of
     * it, back to the list, a search, another patient. A bubble that removed
     * itself from everything but a recognised form was absent from most of that
     * — and absent from every newly opened tab until its form was recognised,
     * which is indistinguishable from broken. So it mounts here and stays, and
     * says for itself when there is nothing to fill.
     */
    mount();
    if (matched) {
      armRetry(false);
      await refresh();
      return;
    }
    if (state.open && !state.scan.fields.length) state.scan = scanPage();
    standBy();
  }

  /**
   * There is nothing to fill here, and this is why.
   *
   * Three reasons, and each needs a different thing from the person: sign in,
   * wait for SECHLIMS, or open a patient's form. Only the first two are worth
   * coming back from by themselves, so only they arm a retry.
   */
  function standBy() {
    state.verdict = null;
    state.held = [];
    state.mismatch = null;
    if (session.signedIn === false) {
      state.standBy = {
        title: 'Waiting for a sign-in',
        tone: 'warn',
        text: 'Sign in once from the SECHLIMS Result Filler button in the toolbar. '
          + 'Every tab in this browser then works from that sign-in.',
      };
      armRetry(true);
    } else if (state.error) {
      state.standBy = { title: 'SECHLIMS could not be reached', tone: 'crit', text: state.error };
      armRetry(true);
    } else {
      const identifier = primaryIdentifier();
      state.standBy = {
        title: 'Nothing to populate on this page',
        tone: '',
        text: state.scan.fields.length
          ? `No form is configured for this address, though the page offers ${state.scan.fields.length} result field(s)`
            + `${identifier ? ` and an identifier that reads ${identifier.value}` : ''}`
            + '. Add a form for it under Result Filler in SECHLIMS, or use Teach this form.'
          : 'Open a result or control entry form and the filler will read it.',
      };
      armRetry(false);
    }
    render();
  }

  /**
   * Come back and look again.
   *
   * SECHLIMS being unreachable for a moment, or nobody having signed in yet,
   * used to settle the matter for the life of the tab: the first look decided
   * it and nothing looked again. The bench would reload the page, or give up on
   * the bubble. It now waits and tries again, a little longer each time.
   */
  let retryTimer = null;
  let retryDelay = 0;
  function armRetry(on) {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (!on || stopped) { retryDelay = 0; return; }
    retryDelay = Math.min(retryDelay ? retryDelay * 2 : 4_000, 60_000);
    retryTimer = setTimeout(() => { retryTimer = null; void evaluate(); }, retryDelay);
  }

  function watchNavigation() {
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      history[method] = function patched(...args) {
        const result = original.apply(this, args);
        window.dispatchEvent(new Event('sechlims:navigated'));
        return result;
      };
    }
    const onMove = () => {
      if (location.href === state.lastUrl) return;
      state.lastUrl = location.href;
      state.verdict = null; state.lastShape = ''; state.held = []; state.notice = null;
      forgetSample();
      void evaluate();
    };
    window.addEventListener('sechlims:navigated', onMove);
    window.addEventListener('popstate', onMove);

    /*
     * A result page changes under the person working on it: a panel is
     * expanded, a sample is chosen, a barcode is scanned into a box that was
     * empty. Re-reading the page is cheap; asking SECHLIMS again is not, so it
     * happens only when what was read has actually changed.
     */
    setInterval(() => {
      onMove();
      if (!state.adapter || state.busy || state.held.length) return;
      const previous = pageShape();
      state.scan = scanPage();
      if (pageShape() !== previous) void refresh();
      else setDot();
    }, RECHECK_MS);

    // A page that builds its sections after load — LHIMS expands its panels —
    // is caught by watching for them rather than by polling faster.
    try {
      const observer = new MutationObserver(() => {
        if (!state.adapter || state.busy || state.open || state.held.length) return;
        clearTimeout(observer.timer);
        observer.timer = setTimeout(() => {
          const previous = pageShape();
          state.scan = scanPage();
          if (pageShape() !== previous) void refresh();
        }, 700);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    } catch { /* an older browser polls instead */ }

    window.addEventListener('resize', () => { if (state.open) clampIntoView(); else restorePosition(); });

    // A page that redraws its body would otherwise carry the bubble away with
    // it, and nothing would say why it vanished.
    setInterval(() => {
      if (stopped) return;
      try {
        // Carried away by a page that redrew its body: put it back.
        if (elements.host && !document.contains(elements.host)) {
          (document.body || document.documentElement).appendChild(elements.host);
          restorePosition();
          return;
        }
        /*
         * Never mounted, or mounted and then removed outright.
         *
         * Re-attaching only covers a host this script still holds a
         * reference to. A page that replaced the body before the bubble was
         * built, or a first attempt that threw, leaves nothing to re-attach
         * — and that is the state the bench saw as the bubble vanishing.
         */
        if (!elements.host || !document.getElementById(HOST_ID)) {
          mount();
          render();
        }
      } catch { /* the next tick tries again */ }
    }, 2_000);
  }

  /**
   * "Show the filler on this page now."
   *
   * The content script runs on every page of an allowed site, and on one it
   * does not recognise it goes quiet. Re-injecting it then does nothing — it
   * is already there — so the popup asks it to show itself instead, and it
   * appears and says what it found.
   */
  try {
    chrome.runtime.onMessage.addListener((message, _sender, respond) => {
      // What this page was read as — so the popup can answer "why is nothing
      // being offered?" without the person having to find the bubble first.
      if (message?.type === 'rf-state') {
        const identifier = primaryIdentifier();
        respond({
          ok: true,
          state: {
            adapter: state.adapter?.name ?? null,
            identifier: identifier?.value ?? null,
            identifierLabel: identifier?.label ?? null,
            fields: state.scan.fields.length,
            status: state.verdict?.label ?? null,
            mayFill: Boolean(state.verdict?.mayFill),
          },
        });
        return true;
      }
      /*
       * Look at this page again, now.
       *
       * Sent when something outside the tab has changed: somebody signed in at
       * the toolbar, the site was allowed, the bubble was turned back on. The
       * tab catches up without being reloaded, which is what makes one sign-in
       * serve the tabs that were already open.
       */
      if (message?.type === 'rf-wake') {
        stopped = false;
        retryDelay = 0;
        void evaluate();
        respond({ ok: true });
        return true;
      }

      // Who is signed in has changed. Nothing here holds a credential; this is
      // a name and a yes or no, and the page is re-read on the strength of it.
      if (message?.type === 'rf-session') {
        session = { signedIn: Boolean(message.signedIn), user: message.user || null };
        retryDelay = 0;
        void evaluate();
        respond({ ok: true });
        return true;
      }

      // Turned off in Settings: leave the page, and leave it alone.
      if (message?.type === 'rf-hide') {
        stopped = true;
        armRetry(false);
        state.open = false;
        unmount();
        respond({ ok: true });
        return true;
      }

      if (message?.type !== 'rf-show') return false;
      forced = true;
      stopped = false;
      void (async () => {
        await evaluate();
        if (elements.panel) toggle(true);
        respond({ ok: true, shown: Boolean(document.getElementById(HOST_ID)) });
      })();
      return true;
    });
  } catch { /* an injected script with no messaging still works on its own */ }

  /*
   * Starting up, in the order that keeps the bubble on the page.
   *
   * This used to be: ask the host what this page is, THEN mount, THEN install
   * the watchers. Every one of those waited on the one before, and the first
   * of them waits on the network — so on a bench that could not reach the
   * host, nothing mounted and no watcher was ever installed. No bubble, and
   * nothing left running that would ever put one there. It looked like the
   * filler had been turned off, and it stayed that way until the tab was
   * reloaded, which is the ten minutes the bench reported.
   *
   * So the order is reversed. The bubble goes on the page first and says it
   * is checking; the watchers are installed next, so the page is held
   * whatever happens after; and only then is the host asked. A host that
   * never answers now costs a bubble that says so, which is the whole
   * difference between a fault somebody can see and one they cannot.
   */
  void (async () => {
    try { mount(); } catch { /* the watchers below will try again */ }
    try { watchNavigation(); } catch { /* a page that refuses them still fills */ }

    try {
      await evaluate();
    } catch (error) {
      // An unreachable host, a page that throws while being read: neither may
      // take the bubble down with it.
      state.error = error?.message || String(error);
      try { standBy(); } catch { /* nothing more to say */ }
    }

    // Injected because somebody pressed "Show the filler on this page": open
    // it, rather than leaving them to find the bubble they just asked for.
    if (forced && elements.panel && !state.open) toggle(true);
  })();
})();
