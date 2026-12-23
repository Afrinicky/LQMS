import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Download, FileSpreadsheet, FileText, Image, Loader2, Pencil, Plus, Printer, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import { api, apiRead, errorText, API_BASE, getToken } from '../../services/api';
import { usePermissions } from '../../hooks/usePermissions';
import { openPrintable } from '../../services/xlsx';
import {
  DEFAULT_LAYOUT, DEFAULT_TEXT_STYLES, REPORT_COLUMN_LABELS, REPORT_SWITCHES, SWITCH_GROUPS, SWITCH_GROUP_LABELS,
  TEXT_PARTS, ageToDays, describeAgeBand, isPlainTextStyle,
  type AgeUnit, type ReportColumn, type ReportTemplate,
} from '../../../shared/constants/labReport';
import { PATIENT_DETAIL_LABELS, type PatientDetail, type ReportTest } from '../../../shared/constants/reportTests';
import { Facts, Field, Note, Panel, Pick, Switch, when, type SectionProps } from './shared';
import TextField from '../ui/TextField';
import { Arrangement, Margins, PictureSizes, ResultsTable, TextStyles } from './ReportDesignParts';

/**
 * Every transmitted result, as the document the laboratory issues.
 *
 * The register beside it already says a message arrived and where it went.
 * This answers the question people actually ask of a result — what did the
 * report say — and makes it something that can be read on screen, printed,
 * or handed over as a PDF, a Word file or a spreadsheet.
 *
 * The design tab changes how it looks and nothing about what it says. Values,
 * units and the analyser's own flags are printed exactly as they were
 * received; a reference range appears only where the laboratory holds one.
 *
 * The tests tab says how a transmission is divided into examinations, each
 * printed on a page of its own, and which calculated parameters each reports.
 */

const TABS = ['Reports', 'Tests', 'Reference ranges', 'Design'] as const;
type Tab = (typeof TABS)[number];

type Row = {
  id: number; sample_id: string | null; lot_number: string | null; kind: string;
  received_at: string; instrument_run_at: string | null; instrument_name: string | null;
  result_count: number; link_name: string | null; equipment_name: string | null;
  section_name: string | null; mw_status: string | null; delivered: number;
};

type Reference = {
  papers: Array<{ key: string; label: string }>;
  headerStyles: Array<{ key: string; label: string }>;
  densities: Array<{ key: string; label: string }>;
  fonts: Array<{ key: string; label: string }>;
  columns: Array<{ key: ReportColumn; label: string; required: boolean }>;
  sexes: Array<{ key: string; label: string }>;
  ageUnits: Array<{ key: string; label: string }>;
  parameters: Array<{ key: string; label: string; discipline: string }>;
  analysers: Array<{ key: string; label: string }>;
  formRangeSource: string;
};

type RangeRow = {
  id: number; analyte: string; sex: string; age_min_days: number | null; age_max_days: number | null;
  age_label: string | null; low: string | null; high: string | null; text_value: string | null;
  unit: string | null; source: string | null; note: string | null; is_active: number;
  ageBand: string; created_by_name: string | null; profile_key: string | null;
};

/** The patient as a report prints them, and what it is still missing. */
type PatientAnswer = {
  id: number;
  sampleId: string | null;
  kind: string;
  patient: {
    patientId: string | null; patientName: string | null; sex: string | null; age: string | null;
    birthDate: string | null; byHand: PatientDetail[]; enteredBy: string | null; enteredAt: string | null;
    missing: PatientDetail[]; notes: string[];
  };
  /** What is held by hand for this result, and nothing else. */
  kept: { patientId: string | null; patientName: string | null; sex: 'M' | 'F' | null; birthDate: string | null; age: string | null } | null;
  missing: PatientDetail[];
  missingText: string;
  /** What the analyser itself was given. */
  transmitted: { patientId: string | null; patientName: string | null; sex: string | null; birthDate: string | null; age: string | null };
  pages: Array<{ testCode: string; name: string; rows: number }>;
};

type TestsData = {
  tests: ReportTest[];
  parameters: Array<{ key: string; label: string; discipline: string }>;
  calculated: Array<{ key: string; label: string; active: boolean; source: string | null }>;
};

/**
 * Printing, as the TransLis shell offers it.
 *
 * TransLis is a frameless window, and a report written into a second window
 * and printed from a script there can fail without a word on Windows. The
 * shell prints the page itself and says what happened, so this screen uses it
 * wherever it is present. SECHLIMS, in a browser or its own shell, has no such
 * bridge and prints as it always has.
 */
type ShellPrint = (job: { html: string; title: string; paper: string }) => Promise<{ ok: boolean; cancelled?: boolean; reason?: string; savedTo?: string }>;

function shellPrint(): ShellPrint | null {
  const bridge = (window as unknown as { transLis?: { print?: ShellPrint } }).transLis;
  return typeof bridge?.print === 'function' ? bridge.print : null;
}

/** A server-rendered report page. The token travels in a header, so it is fetched rather than linked to. */
async function fetchReport(path: string): Promise<string> {
  const token = getToken();
  const response = await fetch(`${API_BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!response.ok) throw new Error((await response.text()) || response.statusText);
  return response.text();
}

export default function LabReports({ onError, onNotice }: SectionProps) {
  const { can } = usePermissions();
  const mayDesign = can('analyser_middleware.reports', 'edit');
  const mayExport = can('analyser_middleware.reports', 'export');
  const mayPrint = can('analyser_middleware.reports', 'print');

  const [tab, setTab] = useState<Tab>('Reports');
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [sources, setSources] = useState<Array<{ id: number; name: string }>>([]);
  const [filter, setFilter] = useState({ search: '', kind: '', linkId: '', from: '', to: '' });
  const [selected, setSelected] = useState<number[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [preview, setPreview] = useState<string>('');
  const [template, setTemplate] = useState<ReportTemplate | null>(null);
  const [reference, setReference] = useState<Reference | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The patient of the report on screen, as it prints. */
  const [patient, setPatient] = useState<PatientAnswer | null>(null);
  /** A print waiting for details: the report that lacks them, and every report the print covers. */
  const [asking, setAsking] = useState<{ answer: PatientAnswer; ids: number[] } | null>(null);
  /*
   * Why the last print did not happen, said beside the button that was pressed.
   * The workspace banner is cleared by the register's own refresh, which is
   * how a refusal used to vanish before anybody had read it.
   */
  const [printError, setPrintError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const query = new URLSearchParams({ limit: '150' });
    if (filter.search) query.set('search', filter.search);
    if (filter.kind) query.set('kind', filter.kind);
    if (filter.linkId) query.set('linkId', filter.linkId);
    if (filter.from) query.set('from', filter.from);
    if (filter.to) query.set('to', filter.to);
    const data = await apiRead<{ total: number; rows: Row[]; sources: Array<{ id: number; name: string }> }>(
      `/transmission-reports?${query}`, { total: 0, rows: [], sources: [] });
    setRows(data.rows); setTotal(data.total); setSources(data.sources);
  }, [filter]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void (async () => {
      try {
        const [templates, ref] = await Promise.all([
          api<ReportTemplate[]>('/transmission-reports/templates'),
          api<Reference>('/transmission-reports/reference'),
        ]);
        setTemplate(templates[0] ?? null);
        setReference(ref);
      } catch (e) { onError(errorText(e)); }
    })();
  }, [onError]);

  // The report itself is server-rendered, and the token travels in a header, so
  // it is fetched and handed to the frame rather than linked to.
  const showReport = useCallback(async (id: number) => {
    setOpen(id); setBusy('preview'); onError(null);
    try {
      const [html, answer] = await Promise.all([
        fetchReport(`/transmission-reports/${id}/print?toolbar=0`),
        api<PatientAnswer>(`/transmission-reports/${id}/patient`).catch(() => null),
      ]);
      setPreview(html);
      setPatient(answer);
    } catch (e) { onError(errorText(e)); setPreview(''); setPatient(null); }
    finally { setBusy(null); }
  }, [onError]);

  useEffect(() => {
    if (open === null && rows.length) void showReport(rows[0].id);
    // Only when the register first arrives: re-opening on every change would
    // pull the reader off the report they are looking at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length]);

  const chosen = useMemo(() => (selected.length ? selected : open ? [open] : []), [selected, open]);

  async function download(format: 'docx' | 'xlsx') {
    if (!chosen.length) { onError('Choose at least one result.'); return; }
    setBusy(format); onError(null);
    try {
      const token = getToken();
      const response = await fetch(`${API_BASE}/transmission-reports/export.${format}?ids=${chosen.join(',')}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({ error: response.statusText }))).error ?? response.statusText);
      const blob = await response.blob();
      const match = (response.headers.get('Content-Disposition') || '').match(/filename="?([^"]+)"?/);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = match ? match[1] : `lab-report.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      onNotice(`${chosen.length} report(s) downloaded.`);
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /**
   * Print, once every report has the details it is not printed without.
   *
   * The patient's name, identifier, age and sex are asked for here, before the
   * print dialog, for any report that has none on record.
   */
  async function print(ids: number[] = chosen) {
    if (!ids.length) { setPrintError('Choose at least one result.'); return; }
    setBusy('print'); setPrintError(null); onError(null);
    try {
      const answers = await Promise.all(ids.map(id => api<PatientAnswer>(`/transmission-reports/${id}/patient`)));
      const lacking = answers.find(answer => answer.kind !== 'control' && answer.missing.length > 0);
      if (lacking) { setAsking({ answer: lacking, ids }); return; }
      setAsking(null);
      await sendToPrinter(ids);
    } catch (e) { setPrintError(errorText(e) || 'The report could not be printed.'); }
    finally { setBusy(null); }
  }

  async function sendToPrinter(ids: number[]) {
    const path = ids.length === 1
      ? `/transmission-reports/${ids[0]}/print`
      : `/transmission-reports/print?ids=${ids.join(',')}`;
    const join = path.includes('?') ? '&' : '?';
    const shell = shellPrint();
    if (!shell) { await openPrintable(`${path}${join}autoprint=1`); return; }
    const html = await fetchReport(`${path}${join}toolbar=0`);
    // The name the print window carries, and a saved PDF is offered under.
    const sample = ids.length === 1 ? rows.find(row => row.id === ids[0])?.sample_id : null;
    const title = ids.length === 1 ? `Laboratory report${sample ? ` ${sample}` : ''}` : 'Laboratory reports';
    const outcome = await shell({ html, title, paper: template?.paper ?? 'A4' });
    // Closing the dialog is a decision, not a fault, and is not reported as one.
    if (!outcome?.ok && !outcome?.cancelled) throw new Error(outcome?.reason || 'The printer did not accept the report.');
    // With no printer installed the shell offers a PDF instead, and says where it went.
    if (outcome?.savedTo) onNotice(`No printer is installed, so the report was saved as a PDF: ${outcome.savedTo}`);
  }

  /** Details were entered for a print that was waiting on them: check again, then print. */
  async function detailsSupplied(answer: PatientAnswer) {
    const waiting = asking;
    if (answer.id === open) void showReport(answer.id);
    if (waiting) await print(waiting.ids);
  }

  const toggle = (id: number) => setSelected(current => (current.includes(id) ? current.filter(x => x !== id) : [...current, id]));
  const pages = patient?.pages.length ?? 0;

  return (
    <>
      <div className="tabs is-inline rf-subtabs">
        {TABS.map(name => (
          <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{name}</button>
        ))}
      </div>

      {tab === 'Reports' && (
        <div className="rf-report-split">
          <div className="mw-main">
            <Panel
              title="Transmitted results"
              subtitle={`${total} on the record.`}
              actions={<button className="btn ghost" onClick={() => void load()}><RefreshCw size={13} /> Refresh</button>}
            >
              <div className="mw-grid">
                <Field label="Sample, lot or analyser" value={filter.search} onValue={v => setFilter(f => ({ ...f, search: v }))} />
                <Pick label="Kind" value={filter.kind} onValue={v => setFilter(f => ({ ...f, kind: v }))}
                  options={[{ key: 'patient', label: 'Patient' }, { key: 'control', label: 'Control' }]} blank="Any kind" />
                <Pick label="Analyser" value={filter.linkId} onValue={v => setFilter(f => ({ ...f, linkId: v }))}
                  options={sources.map(s => ({ key: String(s.id), label: s.name }))} blank="Any analyser" />
                <Field label="From" type="date" value={filter.from} onValue={v => setFilter(f => ({ ...f, from: v }))} />
                <Field label="To" type="date" value={filter.to} onValue={v => setFilter(f => ({ ...f, to: v }))} />
              </div>

              {!rows.length ? <Note>No transmitted result matches.</Note> : (
                <table className="data-table mw-table">
                  <thead>
                    <tr><th /><th>Received</th><th>Sample</th><th>Analyser</th><th className="num">Results</th><th>Kind</th></tr>
                  </thead>
                  <tbody>
                    {rows.map(row => (
                      <tr key={row.id} className={open === row.id ? 'is-selected' : undefined}>
                        <td><input type="checkbox" checked={selected.includes(row.id)} onChange={() => toggle(row.id)} /></td>
                        <td><button className="mw-list-button" onClick={() => void showReport(row.id)}>{when(row.received_at)}</button></td>
                        <td>
                          <strong>{row.sample_id ?? '—'}</strong>
                          {row.lot_number && <span className="mw-sub">Lot {row.lot_number}</span>}
                        </td>
                        <td>{row.link_name ?? row.equipment_name ?? row.instrument_name ?? '—'}</td>
                        <td className="num">{row.result_count}</td>
                        <td><span className={`mw-chip t-${row.kind === 'control' ? 'info' : row.kind === 'unknown' ? 'warn' : 'ok'}`}>{row.kind}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
          </div>

          <div className="mw-main">
            <Panel
              title="Report"
              subtitle={selected.length > 1
                ? `${selected.length} selected — printing and exporting cover all of them.`
                : pages > 1 ? `As it prints: ${pages} pages, one examination to each.` : 'As it prints.'}
              actions={(
                <>
                  {mayPrint && (
                    <button className="btn ghost" onClick={() => void print()} disabled={busy === 'print'}>
                      {busy === 'print' ? <Loader2 size={13} className="spin" /> : <Printer size={13} />} Print / PDF
                    </button>
                  )}
                  {mayExport && <button className="btn ghost" onClick={() => void download('docx')} disabled={busy === 'docx'}><FileText size={13} /> Word</button>}
                  {mayExport && <button className="btn ghost" onClick={() => void download('xlsx')} disabled={busy === 'xlsx'}><FileSpreadsheet size={13} /> Excel</button>}
                </>
              )}
            >
              {printError && <Note tone="crit">{printError}</Note>}
              {asking && (
                <div className="mw-inset rf-ask" role="group" aria-label="Details needed before printing">
                  <div className="rf-ask-head">
                    <strong>Before this report is printed</strong>
                    <span>
                      Sample {asking.answer.sampleId ?? asking.answer.id} has no {detailsPhrase(asking.answer.missing, 'or')} on
                      record. Enter {asking.answer.missing.length === 1 ? 'it' : 'them'} to print.
                    </span>
                  </div>
                  <DetailsForm
                    key={`ask-${asking.answer.id}`}
                    answer={asking.answer}
                    fields={asking.answer.missing}
                    required={asking.answer.missing}
                    submitLabel="Save and print"
                    onSaved={detailsSupplied}
                    onCancel={() => setAsking(null)}
                  />
                </div>
              )}
              {patient && open === patient.id && patient.kind !== 'control' && !asking && (
                <PatientCard key={patient.id} answer={patient} mayEdit={mayPrint}
                  onSaved={answer => { setPatient(answer); void showReport(answer.id); }} />
              )}
              {busy === 'preview' ? <Note><Loader2 size={13} className="spin" /> Preparing the report…</Note>
                : preview ? <Sheet html={preview} title="Laboratory report" />
                : <Note>Choose a transmitted result to see its report.</Note>}
            </Panel>
          </div>
        </div>
      )}

      {tab === 'Tests' && <Examinations mayEdit={mayDesign} onNotice={onNotice} />}

      {tab === 'Reference ranges' && (
        <ReferenceRanges reference={reference} mayEdit={mayDesign} busy={busy} setBusy={setBusy}
          onError={onError} onNotice={onNotice} />
      )}

      {tab === 'Design' && (
        <Design
          template={template} reference={reference} mayDesign={mayDesign} busy={busy} setBusy={setBusy}
          onError={onError} onNotice={onNotice} onSaved={setTemplate}
          sampleId={open ?? rows[0]?.id ?? null}
        />
      )}
    </>
  );
}

/* ============================================================================
   Reference ranges
   ----------------------------------------------------------------------------
   What a printed result is read against. The published intervals the system
   ships with are on file from the start, each with its source, and are the
   laboratory's to change. A parameter with no range on file prints a dash.
   ========================================================================= */
function ReferenceRanges({ reference, mayEdit, busy, setBusy, onError, onNotice }: {
  reference: Reference | null;
  mayEdit: boolean;
  busy: string | null;
  setBusy: (key: string | null) => void;
  onError: (message: string | null) => void;
  onNotice: (message: string | null) => void;
}) {
  const [rows, setRows] = useState<RangeRow[]>([]);
  const [inherited, setInherited] = useState<Array<{ analyte: string; population: string | null; lower_limit: string | null; upper_limit: string | null; unit: string | null }>>([]);
  const [search, setSearch] = useState('');
  /** Which analyser's ranges are listed: every one, those for any analyser, or one model's. */
  const [listed, setListed] = useState('');
  /*
   * The row being changed, or null when the form is adding a new one.
   *
   * The register could only be added to and deleted from: correcting a single
   * figure meant deleting the row and typing all of it again, which is how a
   * laboratory ends up with a parameter that has no range at all because
   * somebody was interrupted between the two halves of that. The server has
   * always been able to update one; nothing ever asked it to.
   */
  const [editingId, setEditingId] = useState<number | null>(null);
  const EMPTY_RANGE = {
    analyte: '', analyser: '', sex: 'any', low: '', high: '', textValue: '', unit: '',
    ageLabel: '', fromValue: '', fromUnit: 'years' as AgeUnit, toValue: '', toUnit: 'years' as AgeUnit, note: '',
  };
  const [form, setForm] = useState(EMPTY_RANGE);

  const load = useCallback(async () => {
    try {
      const data = await apiRead<{ rows: RangeRow[]; inherited: typeof inherited }>(
        '/transmission-reports/ranges', { rows: [], inherited: [] });
      setRows(data.rows);
      setInherited(data.inherited ?? []);
    } catch (e) { onError(errorText(e)); }
  }, [onError]);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    if (!form.analyte.trim()) { onError('Say which parameter the range is for.'); return; }
    setBusy('range'); onError(null);
    const body = JSON.stringify({
      ...form,
      ageMinDays: form.fromValue === '' ? null : ageToDays(Number(form.fromValue), form.fromUnit),
      ageMaxDays: form.toValue === '' ? null : ageToDays(Number(form.toValue), form.toUnit),
    });
    try {
      if (editingId !== null) {
        await api(`/transmission-reports/ranges/${editingId}`, { method: 'PUT', body });
        onNotice(`The ${form.analyte} range was changed. Reports printed from now on use it.`);
        setEditingId(null);
        setForm(EMPTY_RANGE);
      } else {
        await api('/transmission-reports/ranges', { method: 'POST', body });
        onNotice(`A range for ${form.analyte} was added.`);
        // The parameter is kept so several bands can be entered one after
        // another, which is how an age-banded parameter is actually typed in.
        setForm(f => ({ ...f, low: '', high: '', textValue: '', ageLabel: '', fromValue: '', toValue: '', note: '' }));
      }
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /**
   * Put a row into the form to be changed.
   *
   * The age band comes back in days rather than in the unit somebody first
   * typed, because days is what was stored and converting back to years would
   * turn a band of 2191 days into "6 years" and silently move its edge.
   */
  function edit(row: RangeRow) {
    setEditingId(row.id);
    setForm({
      analyte: row.analyte ?? '',
      analyser: row.profile_key ?? '',
      sex: row.sex ?? 'any',
      low: row.low ?? '',
      high: row.high ?? '',
      textValue: row.text_value ?? '',
      unit: row.unit ?? '',
      ageLabel: row.age_label ?? '',
      fromValue: row.age_min_days == null ? '' : String(row.age_min_days),
      fromUnit: 'days',
      toValue: row.age_max_days == null ? '' : String(row.age_max_days),
      toUnit: 'days',
      note: row.note ?? '',
    });
    onError(null);
  }

  async function remove(row: RangeRow) {
    setBusy(`r${row.id}`); onError(null);
    try { await api(`/transmission-reports/ranges/${row.id}`, { method: 'DELETE' }); await load(); }
    catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  async function loadFormRanges() {
    if (!window.confirm('Load the ranges this laboratory’s own result-entry forms display? Nothing already set is changed, and every range must be reviewed before a report is released on it.')) return;
    setBusy('seed'); onError(null);
    try {
      const outcome = await api<{ note: string }>('/transmission-reports/ranges/load-form-ranges', { method: 'POST', body: JSON.stringify({}) });
      onNotice(outcome.note);
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  const needle = search.trim().toUpperCase();
  const shown = rows.filter(row => (!needle || row.analyte.toUpperCase().includes(needle))
    && (!listed || (row.profile_key ?? 'any') === listed));
  const analysers = reference?.analysers ?? [];
  const analyserName = (key: string | null) => (key ? analysers.find(item => item.key === key)?.label ?? key : 'Any');
  /** The analysers that hold ranges of their own, for the list. */
  const holding = analysers.filter(item => rows.some(row => row.profile_key === item.key));

  return (
    <>
      <Panel
        title="Reference ranges"
        subtitle={editingId !== null
          ? 'Changing a range. What is saved applies to every report printed from now on; reports already issued are untouched.'
          : 'What a printed result is read against, chosen by the patient\u2019s age and sex and by the analyser. A parameter with no range prints a dash.'}
        actions={(
          <>
            <Field label="Find" value={search} onValue={setSearch} placeholder="HGB, sodium" />
            <Pick label="Analyser" value={listed} onValue={setListed} blank="All ranges"
              options={[{ key: 'any', label: 'For any analyser' }, ...holding]} />
            {mayEdit && (
              <button className="btn ghost" onClick={() => void loadFormRanges()} disabled={busy === 'seed'}>
                {busy === 'seed' ? <Loader2 size={13} className="spin" /> : <Download size={13} />} Load the ranges our forms use
              </button>
            )}
          </>
        )}
      >
        {mayEdit && (
          <div className="mw-inset mw-grid">
            <Pick label="Parameter" value={form.analyte} onValue={v => setForm(f => ({ ...f, analyte: v }))}
              options={(reference?.parameters ?? []).map(p => ({ key: p.key, label: `${p.label} (${p.discipline})` }))}
              blank="Choose the parameter" />
            <Pick label="Analyser" value={form.analyser} onValue={v => setForm(f => ({ ...f, analyser: v }))}
              options={analysers} blank="Any analyser" />
            <Pick label="Applies to" value={form.sex} onValue={v => setForm(f => ({ ...f, sex: v }))}
              options={reference?.sexes ?? []} />
            <Field label="Low" value={form.low} onValue={v => setForm(f => ({ ...f, low: v }))} placeholder="11.0" />
            <Field label="High" value={form.high} onValue={v => setForm(f => ({ ...f, high: v }))} placeholder="16.0" />
            <Field label="Unit" value={form.unit} onValue={v => setForm(f => ({ ...f, unit: v }))} placeholder="g/dL" />
            <label className="rf-age">
              <span>Age from</span>
              <div>
                <input type="number" min="0" value={form.fromValue} onChange={e => setForm(f => ({ ...f, fromValue: e.target.value }))} placeholder="birth" />
                <select value={form.fromUnit} onChange={e => setForm(f => ({ ...f, fromUnit: e.target.value as AgeUnit }))}>
                  {(reference?.ageUnits ?? []).map(unit => <option key={unit.key} value={unit.key}>{unit.label}</option>)}
                </select>
              </div>
            </label>
            <label className="rf-age">
              <span>Age to</span>
              <div>
                <input type="number" min="0" value={form.toValue} onChange={e => setForm(f => ({ ...f, toValue: e.target.value }))} placeholder="no limit" />
                <select value={form.toUnit} onChange={e => setForm(f => ({ ...f, toUnit: e.target.value as AgeUnit }))}>
                  {(reference?.ageUnits ?? []).map(unit => <option key={unit.key} value={unit.key}>{unit.label}</option>)}
                </select>
              </div>
            </label>
            <Field label="Expected result, in words" value={form.textValue} onValue={v => setForm(f => ({ ...f, textValue: v }))}
              placeholder="Negative" hint="For a parameter whose range is not a number." />
            <Field label="What this band is called" value={form.ageLabel} onValue={v => setForm(f => ({ ...f, ageLabel: v }))} placeholder="Newborn" />
            <Field label="Note" value={form.note} onValue={v => setForm(f => ({ ...f, note: v }))} wide />
            <div className="mw-actions">
              <button className="btn" onClick={() => void save()} disabled={busy === 'range'}>
                {busy === 'range' ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                {editingId !== null ? ' Save this range' : ' Add this range'}
              </button>
              {editingId !== null && (
                <button className="btn ghost" onClick={() => { setEditingId(null); setForm(EMPTY_RANGE); }}>
                  Cancel
                </button>
              )}
            </div>
          </div>
        )}

        {!shown.length ? (
          <Note tone="warn">
            {rows.length ? 'No range matches.' : 'No range is on file, so the reference column prints as a dash. Add the parameters this laboratory reports, or load the ranges its own result-entry forms display.'}
          </Note>
        ) : (
          <table className="data-table mw-table">
            <thead>
              <tr><th>Parameter</th><th>Analyser</th><th>Applies to</th><th>Age</th><th className="num">Low</th><th className="num">High</th><th>Unit</th><th>Source</th><th /></tr>
            </thead>
            <tbody>
              {shown.map(row => (
                <tr key={row.id} className={row.is_active ? undefined : 'mw-row-off'}>
                  <td><strong>{row.analyte}</strong>{row.note && <span className="mw-sub">{row.note}</span>}</td>
                  <td>{analyserName(row.profile_key)}</td>
                  <td>{row.sex === 'any' ? 'Anyone' : row.sex === 'male' ? 'Male' : 'Female'}</td>
                  <td>
                    {/* A name that states the ages, such as 18 – 40 years, is said once. */}
                    {row.age_label && /\d/.test(row.age_label) ? row.age_label : (
                      <>
                        {row.ageBand ?? describeAgeBand(row.age_min_days, row.age_max_days)}
                        {row.age_label && <span className="mw-sub">{row.age_label}</span>}
                      </>
                    )}
                  </td>
                  <td className="num">{row.low ?? (row.text_value ? '—' : '')}</td>
                  <td className="num">{row.high ?? ''}</td>
                  <td>{row.unit ?? ''}{row.text_value && <span className="mw-sub">{row.text_value}</span>}</td>
                  <td><span className="mw-sub">{row.source ?? '—'}</span></td>
                  <td className="mw-row-actions">
                    {mayEdit && (
                      <button className="btn ghost" title="Change this range" onClick={() => edit(row)}
                        disabled={busy === `r${row.id}`}><Pencil size={12} /></button>
                    )}
                    {mayEdit && <button className="btn ghost" title="Remove this range" onClick={() => void remove(row)} disabled={busy === `r${row.id}`}><Trash2 size={12} /></button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <Note>
          A range the laboratory set is used before one the system shipped, and one for the analyser before one for any
          analyser. Among those, a range for the patient’s sex comes before one for anyone, and a narrow age band
          before a wide one. A range whose band excludes the patient is not used.
        </Note>
        <Note>
          The shipped ranges are published intervals, each with its source beneath the parameter. The laboratory
          reviews them against its own methods and population before relying on them, and changes any it does not
          accept. A range changed here is marked as set by the laboratory and is not replaced by an update.
        </Note>
      </Panel>

      {inherited.length > 0 && (
        <Panel
          title="Already recorded under Verification & Validation"
          subtitle="Used for any parameter the laboratory has set no range for above, before the shipped range."
        >
          <table className="data-table mw-table">
            <thead><tr><th>Parameter</th><th>Population</th><th className="num">Low</th><th className="num">High</th><th>Unit</th></tr></thead>
            <tbody>
              {inherited.slice(0, 40).map((row, index) => (
                <tr key={index}>
                  <td>{row.analyte}</td><td>{row.population ?? '—'}</td>
                  <td className="num">{row.lower_limit ?? ''}</td><td className="num">{row.upper_limit ?? ''}</td>
                  <td>{row.unit ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
    </>
  );
}

/**
 * The report at its real proportions, scaled to fit beside the register.
 *
 * Shown in a frame rather than re-implemented: what is on screen is the same
 * document the printer and the Word export are built from, so a design is
 * judged on the thing itself rather than on an approximation of it.
 */
function Sheet({ html, title, tall, fit }: { html: string; title: string; tall?: boolean; fit?: boolean }) {
  /*
   * The frame is as tall as the document, so a report of several pages is
   * read by scrolling the panel rather than a frame inside it. Set to fit, the
   * page is drawn as wide as the panel allows, so none of it is cut off.
   */
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(SHEET_HEIGHT);
  const [scale, setScale] = useState(SHEET_SCALE);
  const measure = useCallback(() => {
    const next = frame.current?.contentDocument?.documentElement?.scrollHeight ?? 0;
    setHeight(Math.max(SHEET_HEIGHT, next));
  }, []);
  useEffect(() => {
    const node = box.current;
    if (!fit || !node) return;
    const observer = new ResizeObserver(() => {
      // The room inside the border and beside the scroll bar.
      const room = node.clientWidth;
      if (room > 0) setScale(Math.min(SHEET_SCALE, room / SHEET_WIDTH));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [fit]);
  return (
    <div ref={box} className={`rf-sheet${tall ? ' tall' : ''}`}>
      <div className="rf-sheet-inner" style={{ height: Math.ceil(height * scale), ...(fit ? { width: Math.floor(SHEET_WIDTH * scale) } : {}) }}>
        <iframe ref={frame} className="rf-preview" title={title} srcDoc={html} onLoad={measure}
          style={{ height, ...(fit ? { transform: `scale(${scale})` } : {}) }} />
      </div>
    </div>
  );
}

/** The preview's size and scale, as `.rf-preview` sets them. */
const SHEET_WIDTH = 832;
const SHEET_HEIGHT = 1176;
const SHEET_SCALE = 0.68;

/* ============================================================================
   Design
   ========================================================================= */
const DESIGN_SECTIONS = ['Letterhead', 'Contents', 'Text', 'Layout'] as const;
type DesignSection = (typeof DESIGN_SECTIONS)[number];

/** How long typing or dragging pauses before the preview is drawn again. */
const PREVIEW_PAUSE_MS = 280;

function Design({ template, reference, mayDesign, busy, setBusy, onError, onNotice, onSaved, sampleId }: {
  template: ReportTemplate | null;
  reference: Reference | null;
  mayDesign: boolean;
  busy: string | null;
  setBusy: (key: string | null) => void;
  onError: (message: string | null) => void;
  onNotice: (message: string | null) => void;
  onSaved: (template: ReportTemplate) => void;
  sampleId: number | null;
}) {
  const [draft, setDraft] = useState<ReportTemplate | null>(template);
  const [section, setSection] = useState<DesignSection>('Letterhead');
  const [preview, setPreview] = useState('');
  const [drawing, setDrawing] = useState(false);
  const [failed, setFailed] = useState(false);
  /** Asks for the preview again without a change to the design: a result may have changed. */
  const [redraw, setRedraw] = useState(0);
  const logoInput = useRef<HTMLInputElement>(null);
  /** How each analyser's graphs stand, so one that is switched on here and still missing says why. */
  const [standing, setStanding] = useState<Array<{ linkId: number; analyser: string; ok: boolean; note: string }>>([]);

  useEffect(() => { setDraft(template); }, [template]);
  useEffect(() => {
    void apiRead<{ analysers: typeof standing }>('/transmission-reports/graphs', { analysers: [] })
      .then(answer => setStanding(answer.analysers ?? []))
      .catch(() => setStanding([]));
  }, [redraw]);

  /*
   * The preview is the design as it stands on screen, saved or not, drawn by
   * the host on the most recent result once a change pauses. A newer change
   * cancels a drawing still under way, so the preview never steps back.
   */
  useEffect(() => {
    if (!sampleId || !draft) { setPreview(''); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        setDrawing(true);
        try {
          const token = getToken();
          const response = await fetch(`${API_BASE}/transmission-reports/templates/preview`, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ id: sampleId, template: draft }),
          });
          if (response.ok) { setPreview(await response.text()); setFailed(false); } else setFailed(true);
        } catch { /* cancelled by a newer change, or the host is away: the last preview stays */ }
        finally { if (!controller.signal.aborted) setDrawing(false); }
      })();
    }, PREVIEW_PAUSE_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [draft, sampleId, redraw]);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(template), [draft, template]);

  if (!draft) return <Note>The report template could not be read.</Note>;
  const set = (patch: Partial<ReportTemplate>) => setDraft(current => (current ? { ...current, ...patch } : current));

  async function save() {
    if (!draft) return;
    setBusy('template'); onError(null);
    try {
      const saved = await api<ReportTemplate>(`/transmission-reports/templates/${draft.templateCode || 'DEFAULT'}`, {
        method: 'PUT', body: JSON.stringify(draft),
      });
      onSaved(saved);
      onNotice('The report design was saved. It applies to every report from now on.');
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  function readLogo(file: File) {
    if (file.size > 600_000) { onError('Use a crest under 600 KB so the report stays quick to open.'); return; }
    const reader = new FileReader();
    reader.onload = () => set({ logoDataUri: String(reader.result) });
    reader.onerror = () => onError('That image could not be read.');
    reader.readAsDataURL(file);
  }

  const toggleColumn = (column: ReportColumn, on: boolean) => set({
    columns: on
      ? [...draft.columns.filter(c => c !== column), column]
      : draft.columns.filter(c => c !== column),
  });

  const styled = TEXT_PARTS.some(part => !isPlainTextStyle(draft.textStyles[part]));
  const arranged = JSON.stringify(draft.layout) !== JSON.stringify(DEFAULT_LAYOUT);

  return (
    <>
      <div className="rf-design-bar">
        <div className="tabs sub" role="tablist" aria-label="Parts of the design">
          {DESIGN_SECTIONS.map(name => (
            <button key={name} type="button" role="tab" aria-selected={section === name}
              className={section === name ? 'active' : ''} onClick={() => setSection(name)}>{name}</button>
          ))}
        </div>
        <div className="rf-design-actions">
          {dirty && <span className="rf-design-state">Changes not saved</span>}
          <button className="btn ghost" onClick={() => setDraft(template)} disabled={!dirty || busy === 'template'}>
            Discard changes
          </button>
          <button className="btn" onClick={() => void save()} disabled={!mayDesign || busy === 'template'}>
            {busy === 'template' ? <Loader2 size={13} className="spin" /> : null} Save design
          </button>
        </div>
      </div>

      <div className="rf-report-split">
        <div className="mw-main">
          {section === 'Letterhead' && (
            <>
              <Panel title="Letterhead" subtitle="The lines above the title, exactly as they should print.">
                <div className="mw-grid">
                  <Field label="Owning body" value={draft.organisation} onValue={v => set({ organisation: v })} placeholder="National Catholic Health Service" wide />
                  <Field label="Facility" value={draft.facility} onValue={v => set({ facility: v })} placeholder="St. Elizabeth Catholic Hospital" wide />
                  <Field label="Address" value={draft.addressLine} onValue={v => set({ addressLine: v })} placeholder="P.O. Box 4, Hwidiem, B/A — Goaso Diocese" wide />
                  <Field label="Contact" value={draft.contactLine} onValue={v => set({ contactLine: v })} placeholder="Telephone · email" wide />
                  <Field label="Report title" value={draft.reportTitle} onValue={v => set({ reportTitle: v })}
                    placeholder="Left blank, the analyser’s section names it" hint="e.g. HAEMATOLOGY REPORT" wide />
                  <div className="mw-actions">
                    <button className="btn ghost" onClick={() => logoInput.current?.click()}><Upload size={13} /> Crest or logo</button>
                    {draft.logoDataUri && <img className="rf-logo" src={draft.logoDataUri} alt="" />}
                    {draft.logoDataUri && <button className="btn ghost" onClick={() => set({ logoDataUri: null })}>Remove</button>}
                    <input ref={logoInput} type="file" accept="image/*" hidden
                      onChange={e => { const file = e.target.files?.[0]; if (file) readLogo(file); e.target.value = ''; }} />
                  </div>
                </div>
              </Panel>

              <Panel title="Appearance">
                <div className="mw-grid">
                  <Pick label="Header" value={draft.headerStyle} onValue={v => set({ headerStyle: v as ReportTemplate['headerStyle'] })} options={reference?.headerStyles ?? []} />
                  <Pick label="Typeface" value={draft.font} onValue={v => set({ font: v as ReportTemplate['font'] })} options={reference?.fonts ?? []} />
                  <Pick label="Paper" value={draft.paper} onValue={v => set({ paper: v as ReportTemplate['paper'] })} options={reference?.papers ?? []} />
                  <Pick label="Density" value={draft.density} onValue={v => set({ density: v as ReportTemplate['density'] })} options={reference?.densities ?? []} />
                  <label>
                    <span>Accent colour</span>
                    <input type="color" value={draft.accentColour} onChange={e => set({ accentColour: e.target.value })} />
                  </label>
                  <label>
                    <span>Text colour</span>
                    <input type="color" value={draft.textColour} onChange={e => set({ textColour: e.target.value })} />
                  </label>
                  <Field label="Watermark" value={draft.watermark} onValue={v => set({ watermark: v })} placeholder="e.g. COPY" />
                </div>
              </Panel>
            </>
          )}

          {section === 'Contents' && (
            <Panel title="What the report carries" subtitle="Grouped as the report prints them, from the top of the page. A part switched off is left off every report.">
              {SWITCH_GROUPS.map(group => (
                <div key={group} className="rf-switch-group">
                  <h5 className="mw-side-head">{SWITCH_GROUP_LABELS[group]}</h5>
                  <div className="mw-grid">
                    {group === 'results' && (reference?.columns ?? []).map(column => (
                      <Switch key={column.key}
                        label={`${REPORT_COLUMN_LABELS[column.key] ?? column.label} column`}
                        checked={draft.columns.includes(column.key)}
                        disabled={column.required}
                        onChange={on => toggleColumn(column.key, on)} />
                    ))}
                    {REPORT_SWITCHES.filter(item => item.group === group).map(item => (
                      <Switch key={item.key} label={item.label} checked={draft[item.key]}
                        onChange={v => set({ [item.key]: v } as Partial<ReportTemplate>)} />
                    ))}
                    {group === 'release' && (
                      <>
                        <Field label="Signature line reads" value={draft.signatureLine} onValue={v => set({ signatureLine: v })} />
                        <Field label="Disclaimer" value={draft.disclaimer} onValue={v => set({ disclaimer: v })} area wide />
                      </>
                    )}
                    {group === 'footer' && (
                      <Field label="Footer" value={draft.footerText} onValue={v => set({ footerText: v })} area wide />
                    )}
                  </div>
                </div>
              ))}
              <Note>
                The design changes how a report looks and nothing about what it says. Values and units always print as
                they were received, with a unit such as 10*3/uL written 10³/µL.
              </Note>
              <Note>
                The analyser’s graphs print where they are switched on here, for the examination under Tests, and for
                the analyser under Analyser Links, Graphs.
              </Note>
              {draft.showGraphs && standing.map(item => (
                <Note key={item.linkId} tone={item.ok ? undefined : 'warn'}>{item.note.includes(item.analyser) ? item.note : `${item.analyser}: ${item.note}`}</Note>
              ))}
            </Panel>
          )}

          {section === 'Text' && (
            <Panel
              title="Text"
              subtitle="The typeface, size, colour and emphasis of each part. A part left as it is keeps the design’s own."
              actions={(
                <button className="btn ghost" disabled={!styled} onClick={() => set({ textStyles: DEFAULT_TEXT_STYLES })}>
                  Restore all as designed
                </button>
              )}
            >
              <TextStyles draft={draft} set={set} />
              <Note>
                Each examination still prints on one page. A page that would run over is drawn smaller to fit.
              </Note>
            </Panel>
          )}

          {section === 'Layout' && (
            <>
              <Panel
                title="Arrangement"
                subtitle="The parts of each page, from the top. Move a part up or down, and set where its content sits."
                actions={(
                  <button className="btn ghost" disabled={!arranged} onClick={() => set({ layout: DEFAULT_LAYOUT })}>
                    Restore the standard layout
                  </button>
                )}
              >
                <Arrangement draft={draft} set={set} />
              </Panel>
              <Panel title="Margins" subtitle="The space between the edge of the paper and the report.">
                <Margins draft={draft} set={set} />
              </Panel>
              <Panel title="Results table" subtitle="The width and alignment of each column, and the space between columns and rows.">
                <ResultsTable draft={draft} set={set} />
              </Panel>
              <Panel title="Sizes" subtitle="The pictures on the page.">
                <PictureSizes draft={draft} set={set} />
                <Note>
                  Each examination still prints on one page. A page that would run over is drawn smaller to fit.
                </Note>
              </Panel>
            </>
          )}
        </div>

        <div className="mw-main rf-design-preview">
          <Panel
            title="Preview"
            subtitle={dirty
              ? 'The most recent transmitted result, with the changes not yet saved.'
              : 'The most recent transmitted result, as it will print.'}
            actions={(
              <>
                {drawing && <span className="rf-design-state"><Loader2 size={12} className="spin" /> Updating</span>}
                <button className="btn ghost" onClick={() => setRedraw(n => n + 1)}><Image size={13} /> Refresh</button>
              </>
            )}
          >
            {preview ? <Sheet html={preview} title="Report preview" tall fit />
              : !sampleId ? <Note>The preview is drawn on a transmitted result. None has been received yet.</Note>
              : failed ? <Note tone="warn">The preview could not be drawn. Refresh to try again.</Note>
              : <Note><Loader2 size={13} className="spin" /> Drawing the preview…</Note>}
          </Panel>
        </div>
      </div>
    </>
  );
}

/* ============================================================================
   The patient
   ----------------------------------------------------------------------------
   Who the report is about, as it prints. A detail nobody supplied is said
   plainly, because the report prints a dash in its place. A person who may
   print may correct any detail: what they enter is kept with this result,
   marked on the report as entered by hand, and every calculation that depends
   on it is worked out again.
   ========================================================================= */
const ALL_DETAILS: PatientDetail[] = ['patientName', 'patientId', 'sex', 'age', 'birthDate'];

/** 'age and sex', 'patient name, patient ID or age': the details, as a sentence names them. */
function detailsPhrase(details: PatientDetail[], conjunction: 'and' | 'or'): string {
  const names = details.map(field => (field === 'patientId' ? 'patient ID' : PATIENT_DETAIL_LABELS[field].toLowerCase()));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} ${conjunction} ${names[names.length - 1]}` : names[0] ?? '';
}

function PatientCard({ answer, mayEdit, onSaved }: {
  answer: PatientAnswer;
  mayEdit: boolean;
  onSaved: (answer: PatientAnswer) => void;
}) {
  const [editing, setEditing] = useState(false);
  const p = answer.patient;
  const values: Record<PatientDetail, string | null> = {
    patientName: p.patientName, patientId: p.patientId, sex: p.sex, age: p.age, birthDate: p.birthDate,
  };

  if (editing) {
    return (
      <div className="mw-inset rf-patient">
        <div className="rf-ask-head">
          <strong>Correct the patient details</strong>
          <span>Kept with this result and used by every later print and fill. Leave a box empty to use what the record says.</span>
        </div>
        <DetailsForm answer={answer} fields={ALL_DETAILS} submitLabel="Save details"
          onSaved={saved => { setEditing(false); onSaved(saved); }} onCancel={() => setEditing(false)} />
      </div>
    );
  }

  return (
    <div className="mw-inset rf-patient">
      <Facts items={ALL_DETAILS.map(field => ({
        label: PATIENT_DETAIL_LABELS[field],
        value: values[field]
          ? <>{values[field]}{p.byHand.includes(field) && <span className="mw-chip t-info">By hand</span>}</>
          : <span className={`mw-chip ${answer.missing.includes(field) ? 't-warn' : 't-idle'}`}>Not recorded</span>,
      }))} />
      <div className="rf-patient-foot">
        <span className="mw-sub">
          {answer.missing.length
            ? `The ${detailsPhrase(answer.missing, 'and')} must be entered before this report is printed.`
            : p.byHand.length
              ? `Entered by hand by ${p.enteredBy ?? 'a member of staff'}${p.enteredAt ? ` on ${when(p.enteredAt)}` : ''}.`
              : 'As the record holds them.'}
        </span>
        {mayEdit && (
          <button className="btn ghost" onClick={() => setEditing(true)}><Pencil size={12} /> Correct details</button>
        )}
      </div>
    </div>
  );
}

/**
 * The details a person enters by hand.
 *
 * Each box holds what is kept by hand for this result and nothing else, with
 * what the analyser was given shown beneath it. A box left empty means the
 * record is used, so correcting one detail never turns the others into
 * hand-entered ones.
 */
function DetailsForm({ answer, fields, required = [], submitLabel, onSaved, onCancel }: {
  answer: PatientAnswer;
  fields: PatientDetail[];
  required?: PatientDetail[];
  submitLabel: string;
  onSaved: (answer: PatientAnswer) => void | Promise<void>;
  onCancel: () => void;
}) {
  const kept = answer.kept;
  const held: Record<PatientDetail, string> = {
    patientName: kept?.patientName ?? '',
    patientId: kept?.patientId ?? '',
    sex: kept?.sex === 'M' ? 'Male' : kept?.sex === 'F' ? 'Female' : '',
    age: kept?.age ?? '',
    birthDate: kept?.birthDate ?? '',
  };
  const [form, setForm] = useState<Record<PatientDetail, string>>(held);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sent = answer.transmitted;
  const set = (field: PatientDetail, value: string) => setForm(current => ({ ...current, [field]: value }));
  const fromAnalyser = (value: string | null | undefined) => {
    const text = String(value ?? '').trim();
    return text && text !== 'Unknown' ? `The analyser was given ${text}.` : 'The analyser was given none.';
  };

  async function save() {
    const gap = required.find(field => !form[field].trim());
    if (gap) { setError(`Enter the ${PATIENT_DETAIL_LABELS[gap].toLowerCase()}.`); return; }
    setSaving(true); setError(null);
    try {
      // The whole set is replaced, so the details this form does not show are
      // sent as they are held.
      const body: Record<PatientDetail, string> = { ...held };
      for (const field of fields) body[field] = form[field].trim();
      const saved = await api<PatientAnswer>(`/transmission-reports/${answer.id}/patient`, {
        method: 'PUT', body: JSON.stringify(body),
      });
      await onSaved(saved);
    } catch (e) { setError(errorText(e) || 'The details could not be saved.'); }
    finally { setSaving(false); }
  }

  return (
    <form className="mw-grid" onSubmit={event => { event.preventDefault(); void save(); }}>
      {fields.includes('patientName') && (
        <Field label="Patient name" value={form.patientName} onValue={v => set('patientName', v)}
          placeholder={sent.patientName ?? ''} hint={fromAnalyser(sent.patientName)} />
      )}
      {fields.includes('patientId') && (
        <Field label="Patient ID" value={form.patientId} onValue={v => set('patientId', v)}
          placeholder={sent.patientId ?? ''} hint={fromAnalyser(sent.patientId)} />
      )}
      {fields.includes('sex') && (
        <Pick label="Sex" value={form.sex} onValue={v => set('sex', v)}
          options={[{ key: 'Female', label: 'Female' }, { key: 'Male', label: 'Male' }]}
          blank={required.includes('sex') ? 'Choose' : 'As the record holds it'} hint={fromAnalyser(sent.sex)} />
      )}
      {fields.includes('age') && (
        <Field label="Age" value={form.age} onValue={v => set('age', v)} placeholder="45 years"
          hint="With its unit: 45 years, 11 months, 3 weeks." />
      )}
      {fields.includes('birthDate') && (
        <Field label="Date of birth" type="date" value={form.birthDate} onValue={v => set('birthDate', v)}
          hint={fromAnalyser(sent.birthDate)} />
      )}
      {error && <Note tone="crit">{error}</Note>}
      <div className="mw-actions">
        <button type="submit" className="btn" disabled={saving}>
          {saving ? <Loader2 size={13} className="spin" /> : null} {submitLabel}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={saving}><X size={12} /> Cancel</button>
      </div>
    </form>
  );
}

/* ============================================================================
   Tests
   ----------------------------------------------------------------------------
   The examinations a report is laid out by: which parameters make up each, in
   the order they print, and which calculated parameters each reports. Every
   examination prints on a page of its own.
   ========================================================================= */
type TestDraft = Omit<ReportTest, 'sortOrder'> & { sortOrder: string };

const draftOf = (test: ReportTest): TestDraft => ({ ...test, sortOrder: String(test.sortOrder) });

const NEW_TEST: TestDraft = {
  id: null, testCode: '', name: '', specimen: '', method: '', members: [], calculated: [],
  graphs: false, interpretation: '', memberMethods: {},
  sortOrder: '100', isActive: true, isBuiltIn: false,
};

function Examinations({ mayEdit, onNotice }: { mayEdit: boolean; onNotice: (message: string | null) => void }) {
  const [data, setData] = useState<TestsData | null>(null);
  const [draft, setDraft] = useState<TestDraft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (keep?: number | null) => {
    try {
      const next = await api<TestsData>('/transmission-reports/tests');
      setData(next);
      const pick = next.tests.find(test => test.id === keep) ?? next.tests[0] ?? null;
      setDraft(pick ? draftOf(pick) : null);
    } catch (e) { setError(errorText(e) || 'The examinations could not be read.'); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!data) return error ? <Note tone="crit">{error}</Note> : <Note><Loader2 size={13} className="spin" /> Reading the examinations…</Note>;

  const set = (patch: Partial<TestDraft>) => setDraft(current => (current ? { ...current, ...patch } : current));
  const choose = (next: TestDraft) => { setDraft(next); setError(null); };
  const original = draft?.id ? data.tests.find(test => test.id === draft.id) ?? null : null;

  function move(index: number, by: number) {
    if (!draft) return;
    const members = [...draft.members];
    const [item] = members.splice(index, 1);
    members.splice(index + by, 0, item);
    set({ members });
  }

  async function save() {
    if (!draft) return;
    setBusy('save'); setError(null);
    const body = JSON.stringify({ ...draft, sortOrder: Number(draft.sortOrder) || 0 });
    try {
      const saved = draft.id
        ? await api<ReportTest>(`/transmission-reports/tests/${draft.id}`, { method: 'PUT', body })
        : await api<ReportTest>('/transmission-reports/tests', { method: 'POST', body });
      onNotice(`${saved.name} was saved. Reports printed from now on are laid out by it.`);
      await load(saved.id);
    } catch (e) { setError(errorText(e) || 'The examination could not be saved.'); }
    finally { setBusy(null); }
  }

  async function remove() {
    if (!draft?.id) return;
    if (!window.confirm(`Remove ${draft.name}? Its parameters will print with the other examinations.`)) return;
    setBusy('remove'); setError(null);
    try {
      await api(`/transmission-reports/tests/${draft.id}`, { method: 'DELETE' });
      onNotice(`${draft.name} was removed.`);
      await load(null);
    } catch (e) { setError(errorText(e) || 'The examination could not be removed.'); }
    finally { setBusy(null); }
  }

  const disciplineOf = new Map(data.parameters.map(parameter => [parameter.key, parameter.discipline]));
  const addable = draft
    ? data.parameters
      .filter(parameter => !draft.members.includes(parameter.key))
      .map(parameter => ({ key: parameter.key, label: `${parameter.label} (${parameter.discipline})` }))
    : [];
  // A calculated parameter held by this examination but no longer on record is
  // still shown, so it can be seen and switched off.
  const choices = [
    ...data.calculated,
    ...(draft?.calculated ?? [])
      .filter(key => !data.calculated.some(choice => choice.key === key))
      .map(key => ({ key, label: key, active: false, source: null })),
  ];

  return (
    <div className="rf-report-split">
      <div className="mw-main">
        <Panel
          title="Examinations"
          subtitle="Each prints on a page of its own, in this order."
          actions={mayEdit
            ? <button className="btn ghost" onClick={() => choose(NEW_TEST)}><Plus size={13} /> Add an examination</button>
            : undefined}
        >
          <ul className="mw-list">
            {data.tests.map(test => (
              <li key={test.id} className={draft?.id === test.id ? 'is-selected' : undefined}>
                <button className="mw-list-button" onClick={() => choose(draftOf(test))}>
                  <span className="mw-list-main">
                    <strong>
                      {test.name}
                      {!test.isActive && <span className="mw-chip t-idle">Switched off</span>}
                    </strong>
                    <span className="mw-sub">
                      {test.testCode} · {test.specimen || 'No specimen stated'} · {test.members.length} parameter{test.members.length === 1 ? '' : 's'}
                      {test.calculated.length ? `, ${test.calculated.length} calculated` : ''}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Note>
            A parameter listed under more than one examination prints with the one that covers most of the
            transmission. A parameter no examination lists prints under Other examinations.
          </Note>
        </Panel>
      </div>

      <div className="mw-main">
        {draft && (
          <Panel
            title={draft.id ? (original?.name ?? draft.name) : 'New examination'}
            subtitle={draft.isBuiltIn
              ? 'Shipped with the system as a starting point. Review it against what this laboratory issues.'
              : 'Added by this laboratory.'}
          >
            {error && <Note tone="crit">{error}</Note>}
            <div className="mw-grid">
              <Field label="Name" value={draft.name} onValue={v => set({ name: v })} disabled={!mayEdit}
                placeholder="Renal function tests" hint="The heading of its page." />
              <Field label="Code" value={draft.testCode} onValue={v => set({ testCode: v.toUpperCase() })}
                disabled={!mayEdit || draft.isBuiltIn} placeholder="RFT"
                hint={draft.isBuiltIn ? 'Fixed for a shipped examination.' : 'Part of the report number.'} />
              <Field label="Specimen" value={draft.specimen} onValue={v => set({ specimen: v })} disabled={!mayEdit}
                placeholder="Serum" hint="The primary sample, as the report states it." />
              <Field label="Method" value={draft.method} onValue={v => set({ method: v })} disabled={!mayEdit}
                placeholder="Optional" />
              <Field label="Print order" type="number" value={draft.sortOrder} onValue={v => set({ sortOrder: v })}
                disabled={!mayEdit} hint="Lower numbers print first." />
              <Switch label="Printed on a page of its own" checked={draft.isActive} onChange={v => set({ isActive: v })}
                disabled={!mayEdit} hint="Switched off, its parameters print with the other examinations." />
              <Switch label="Print the analyser's graphs" checked={draft.graphs} onChange={v => set({ graphs: v })}
                disabled={!mayEdit}
                hint="Scattergrams and distribution curves, beside the results. Printed only where the analyser's link keeps graphs as well." />
            </div>

            <h5 className="mw-side-head">Parameters, in print order</h5>
            {!draft.members.length ? <Note>No parameter yet.</Note> : (
              <ol className="rf-members">
                {draft.members.map((member, index) => (
                  <li key={member}>
                    <span className="rf-members-n">{index + 1}</span>
                    <span className="rf-members-name">
                      <strong>{member}</strong>
                      <span className="mw-sub">{disciplineOf.get(member) ?? ''}</span>
                    </span>
                    <TextField className="rf-members-method" value={draft.memberMethods[member] ?? ''}
                      aria-label={`Method for ${member}`} placeholder="Method" disabled={!mayEdit}
                      onValue={v => set({ memberMethods: { ...draft.memberMethods, [member]: v } })} />
                    {mayEdit && (
                      <span className="rf-members-actions">
                        <button type="button" className="btn ghost" title="Move up" aria-label={`Move ${member} up`}
                          disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={12} /></button>
                        <button type="button" className="btn ghost" title="Move down" aria-label={`Move ${member} down`}
                          disabled={index === draft.members.length - 1} onClick={() => move(index, 1)}><ArrowDown size={12} /></button>
                        <button type="button" className="btn ghost" title="Remove from this examination" aria-label={`Remove ${member}`}
                          onClick={() => set({ members: draft.members.filter(item => item !== member) })}><Trash2 size={12} /></button>
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            )}
            {mayEdit && (
              <div className="mw-grid">
                <Pick label="Add a parameter" value="" onValue={v => { if (v) set({ members: [...draft.members, v] }); }}
                  options={addable} blank="Choose a parameter" />
              </div>
            )}

            <h5 className="mw-side-head">Calculated parameters reported with it</h5>
            <div className="mw-grid">
              {choices.map(choice => (
                <Switch key={choice.key} label={choice.label}
                  checked={draft.calculated.includes(choice.key)} disabled={!mayEdit}
                  onChange={on => set({
                    calculated: on ? [...draft.calculated, choice.key] : draft.calculated.filter(key => key !== choice.key),
                  })}
                  hint={choice.active ? undefined : 'Its equation is switched off under Parameter Mappings, Calculated Parameters, so it does not print.'} />
              ))}
            </div>
            <Note>
              A calculated parameter prints only where the analyser did not measure it, and is marked Calculated beneath
              its name. A method entered beside a parameter above prints beneath its name in the same way.
            </Note>

            <h5 className="mw-side-head">Interpretation</h5>
            <div className="mw-grid">
              <Field label="Printed beneath the results of every report of this examination" area wide
                value={draft.interpretation} onValue={v => set({ interpretation: v })} disabled={!mayEdit}
                placeholder="Optional. For example, the decision limits this laboratory reports against." />
            </div>

            {mayEdit ? (
              <div className="mw-actions">
                <button className="btn" onClick={() => void save()} disabled={busy !== null}>
                  {busy === 'save' ? <Loader2 size={13} className="spin" /> : null} Save examination
                </button>
                <button className="btn ghost" onClick={() => choose(original ? draftOf(original) : NEW_TEST)} disabled={busy !== null}>
                  Discard changes
                </button>
                {draft.id && !draft.isBuiltIn && (
                  <button className="btn ghost" onClick={() => void remove()} disabled={busy !== null}>
                    <Trash2 size={12} /> Remove
                  </button>
                )}
              </div>
            ) : (
              <Note>Only those who may change the report’s design may change the examinations.</Note>
            )}
          </Panel>
        )}
      </div>
    </div>
  );
}
