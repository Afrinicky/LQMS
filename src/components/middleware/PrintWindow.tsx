import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Loader2, LogOut, PenLine, Printer, RefreshCw, Save, Search, ShieldCheck } from 'lucide-react';
import {
  API_BASE, ApiError, api, apiRead, beginWindowSession, errorText, getToken, hasWindowSession, setToken,
} from '../../services/api';
import { useAuth } from '../../hooks/useAuth';
import { PermissionProvider, usePermissions } from '../../hooks/usePermissions';
import { ChangePasswordModal } from '../ChangePasswordModal';
import { SignatureModal } from '../SignatureModal';
import TextField from '../ui/TextField';
import { PRODUCT } from '../../constants/product';
import type { PatientDetail } from '../../../shared/constants/reportTests';
import { when } from './shared';

/**
 * The print window: one result at a time, made ready and printed.
 *
 * Opened from the Result Filler's print button, from the live transmission
 * window, and by the QR code on a printed report. A result is chosen from the
 * list or scanned into the search; the details its report needs are completed
 * or corrected; an authoriser comments on it and authorises it; and it is
 * printed. The preview beside the form is the document the printer receives.
 *
 * It is a window of its own. Where it was opened with a sign-in of its own it
 * keeps that sign-in for itself, so who authorises a report never depends on
 * who happens to be signed in elsewhere on the machine.
 */

const F = 'analyser_middleware.reports';

type Source = 'manual' | 'page' | 'analyser' | 'derived';

type Row = {
  id: number; sample_id: string | null; lot_number: string | null; kind: string;
  received_at: string; instrument_run_at: string | null; instrument_name: string | null;
  result_count: number; link_name: string | null; equipment_name: string | null; authorised: number;
};

type Register = { total: number; rows: Row[]; sources: Array<{ id: number; name: string }> };

type Kept = {
  patientId: string | null; patientName: string | null; sex: 'M' | 'F' | null; birthDate: string | null;
  age: string | null; ward: string | null; doctor: string | null; collectedAt: string | null;
  enteredBy: string | null; enteredAt: string | null;
};

type Examination = {
  testCode: string; name: string; rows: number;
  interpretation: string | null; graphs: boolean; frames: number; pictures: number;
  comment: { text: string; writtenBy: string | null; writtenAt: string | null } | null;
};

/** One result as the window shows it: POST /transmission-reports/:id/prepare. */
type Prepared = {
  id: number;
  sampleId: string | null;
  kind: string;
  patient: {
    patientId: string | null; patientName: string | null; sex: string | null; age: string | null;
    birthDate: string | null; byHand: PatientDetail[]; sources: Partial<Record<PatientDetail, Source>>;
    enteredBy: string | null; enteredAt: string | null; missing: PatientDetail[]; notes: string[];
  };
  kept: Kept | null;
  missing: PatientDetail[];
  missingText: string;
  transmitted: {
    patientId: string | null; patientName: string | null; sex: string | null; birthDate: string | null;
    age: string | null; ward: string | null; doctor: string | null;
  };
  lotNumber: string | null;
  receivedAt: string;
  runAt: string | null;
  analyser: string | null;
  specimen: {
    collectedAt: string | null; ward: string | null; doctor: string | null;
    sources: { collectedAt: Source | null; ward: Source | null; doctor: Source | null };
  };
  graphsKept: boolean;
  graphsNote?: string | null;
  examinations: Examination[];
  release: { signerName: string; designation: string | null; signedAt: string } | null;
  withdrawal: { signerName: string; signedAt: string; withdrawnAt: string; withdrawnBy: string | null; reason: string | null } | null;
  /** What the report design prints. A detail it leaves off is still kept, but does not print. */
  design?: { birthDate: boolean; ward: boolean; doctor: boolean; collected: boolean; graphs: boolean };
};

type Authoriser = { mayAuthorise: boolean; name: string | null; designation: string | null; hasSignature: boolean; remedy: string | null };

/** What the result page said about the patient and the specimen, as the Result Filler read it. */
type Page = { lis?: Record<string, string | null>; specimen?: Record<string, string | null>; confirmedExtremes?: string[] };

/** What the window was opened for. */
type Opened = { messageId: number | null; linkId: number | null; page: Page | null; qrToken: string | null };

type Field = 'patientName' | 'patientId' | 'age' | 'sex' | 'birthDate' | 'ward' | 'doctor' | 'collectedDate' | 'collectedTime';

/** What a person has typed for one result and not yet saved. */
type Draft = { fields: Partial<Record<Field, string>>; comments: Record<string, string>; dirty: boolean };

type Tone = 'ok' | 'warn' | 'crit' | 'info';

const LABELS: Record<Field, string> = {
  patientName: 'Patient name', patientId: 'Patient ID', age: 'Age', sex: 'Sex', birthDate: 'Date of birth',
  ward: 'Ward', doctor: 'Requesting doctor', collectedDate: 'Collection date', collectedTime: 'Collection time',
};

const PATIENT_FIELDS: Field[] = ['patientName', 'patientId', 'age', 'sex', 'birthDate'];
const REQUEST_FIELDS: Field[] = ['ward', 'doctor', 'collectedDate', 'collectedTime'];

/* ============================================================================
   Opening the window
   ========================================================================= */

/** The handoff code the window was opened with, read once and taken out of the address. */
let handoffCode: string | null | undefined;

function readHandoffCode(): string | null {
  if (handoffCode !== undefined) return handoffCode;
  const match = /(?:^#|&)handoff=([0-9a-f]{16,128})/i.exec(typeof location === 'undefined' ? '' : location.hash);
  handoffCode = match ? match[1] : null;
  // The code is spent on first use, but it should not sit in the address bar,
  // the window's history or a bookmark either.
  if (match) {
    try { history.replaceState(history.state, '', `${location.pathname}${location.search}`); } catch { /* the address stays as it was */ }
  }
  return handoffCode;
}

type Redeemed = { token: string; payload: unknown } | { error: string };
let redemption: Promise<Redeemed> | null = null;

/** Exchange the code for a sign-in of this window's own. Asked once, however often it is called. */
function redeemHandoff(code: string): Promise<Redeemed> {
  redemption ??= api<{ token: string; payload: unknown }>('/auth/handoff/redeem', {
    method: 'POST', body: JSON.stringify({ code }),
  }).catch(error => ({ error: errorText(error) || 'This window could not be opened. Open it again from the Result Filler.' }));
  return redemption;
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function openedFromAddress(): Opened {
  const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const qr = /^\/r\/([A-Za-z0-9_-]{4,64})\/?$/.exec(typeof location === 'undefined' ? '' : location.pathname);
  return { messageId: positive(params.get('message')), linkId: positive(params.get('link')), page: null, qrToken: qr ? qr[1] : null };
}

/** What the Result Filler sent with the window, checked: it was read off a web page. */
function openedFromHandoff(payload: unknown, fallback: Opened): Opened {
  const given = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const strings = (source: unknown): Record<string, string | null> => {
    const out: Record<string, string | null> = {};
    if (source && typeof source === 'object') {
      for (const [key, value] of Object.entries(source as Record<string, unknown>).slice(0, 20)) {
        out[key] = value == null ? null : String(value).slice(0, 200);
      }
    }
    return out;
  };
  const hasPage = Boolean(given.lis || given.specimen);
  return {
    ...fallback,
    messageId: positive(given.messageId) ?? fallback.messageId,
    linkId: positive(given.linkId) ?? fallback.linkId,
    page: hasPage ? {
      lis: strings(given.lis),
      specimen: strings(given.specimen),
      confirmedExtremes: Array.isArray(given.confirmedExtremes)
        ? given.confirmedExtremes.map(token => String(token).slice(0, 80)).slice(0, 20)
        : [],
    } : null,
  };
}

/* ============================================================================
   Talking to the host
   ========================================================================= */

/** A report as a page, for the preview and the printer. The sign-in travels in a header, so it is fetched. */
async function reportPage(id: number, body: Record<string, unknown>): Promise<{ html: string; pages: number; paper: string }> {
  const token = getToken();
  const response = await fetch(`${API_BASE}/transmission-reports/${id}/print`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try { message = String((JSON.parse(text) as { error?: string }).error ?? text); } catch { /* plain text */ }
    throw new ApiError(message || response.statusText, response.status, {}, 'POST');
  }
  return {
    html: await response.text(),
    pages: Number(response.headers.get('X-Report-Pages')) || 1,
    paper: response.headers.get('X-Report-Paper') || 'A4',
  };
}

/** Printing, as the TransLis shell offers it: the shell prints the page itself and says what happened. */
type ShellPrint = (job: { html: string; title: string; paper: string }) => Promise<{ ok: boolean; cancelled?: boolean; reason?: string; savedTo?: string }>;

function shellPrint(): ShellPrint | null {
  const bridge = (window as unknown as { transLis?: { print?: ShellPrint } }).transLis;
  return typeof bridge?.print === 'function' ? bridge.print : null;
}

/**
 * Print a report from a frame of its own, off screen.
 *
 * The frame is laid out at the width of the paper so the report's own fitting
 * measures what will be printed, and it is given a moment after loading for
 * its pictures. The browser's print dialog then belongs to the report, not to
 * this window.
 */
function printInFrame(html: string, title: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;left:-12000px;top:0;width:900px;height:1300px;border:0;';
    frame.onload = () => {
      window.setTimeout(() => {
        try {
          const view = frame.contentWindow;
          if (!view) throw new Error('The report could not be prepared for printing.');
          view.document.title = title;
          // Removed once its dialog has closed, or after two minutes whatever happened.
          const gone = window.setTimeout(() => frame.remove(), 120_000);
          view.addEventListener('afterprint', () => { window.clearTimeout(gone); window.setTimeout(() => frame.remove(), 500); });
          view.focus();
          view.print();
          resolve();
        } catch (error) {
          frame.remove();
          reject(error);
        }
      }, 350);
    };
    document.body.appendChild(frame);
    frame.srcdoc = html;
  });
}

/* ============================================================================
   Reading a result
   ========================================================================= */

function sexWord(value: string | null | undefined): string {
  const text = String(value ?? '').trim();
  if (/^m(ale)?$/i.test(text)) return 'Male';
  if (/^f(emale)?$/i.test(text)) return 'Female';
  return /^(u|unknown)$/i.test(text) ? '' : text;
}

/** What is held by hand for a field, which is what its box shows. */
function saved(prepared: Prepared, field: Field): string {
  const kept = prepared.kept;
  switch (field) {
    case 'sex': return kept?.sex === 'M' ? 'Male' : kept?.sex === 'F' ? 'Female' : '';
    case 'collectedDate': return (kept?.collectedAt ?? '').slice(0, 10);
    case 'collectedTime': return (kept?.collectedAt ?? '').slice(11, 16);
    default: return kept?.[field] ?? '';
  }
}

/** What the report prints for a field now, and where it came from. */
function printed(prepared: Prepared, field: Field): { value: string; source: Source | null } {
  const patient = prepared.patient;
  const specimen = prepared.specimen;
  switch (field) {
    case 'patientName': case 'patientId': case 'age': case 'birthDate':
      return { value: patient[field] ?? '', source: patient.sources?.[field] ?? null };
    case 'sex': return { value: sexWord(patient.sex), source: patient.sources?.sex ?? null };
    case 'ward': return { value: specimen.ward ?? '', source: specimen.sources.ward };
    case 'doctor': return { value: specimen.doctor ?? '', source: specimen.sources.doctor };
    case 'collectedDate': case 'collectedTime':
      return { value: specimen.collectedAt ?? '', source: specimen.sources.collectedAt };
  }
}

/** What the record holds for a field with anything entered by hand set aside: what an empty box prints. */
function recorded(prepared: Prepared, page: Page | null, field: Field): string {
  const lis = page?.lis ?? {};
  const specimen = page?.specimen ?? {};
  const sent = prepared.transmitted;
  const first = (...values: unknown[]) => {
    for (const value of values) {
      const text = String(value ?? '').trim();
      if (text && !/^unknown$/i.test(text)) return text;
    }
    return '';
  };
  switch (field) {
    case 'patientName': return first(lis.patientName, sent.patientName);
    case 'patientId': return first(lis.patientId, sent.patientId);
    case 'age': return first(lis.age, sent.age);
    case 'sex': return sexWord(first(lis.sex, sent.sex));
    case 'birthDate': return first(lis.birthDate, sent.birthDate);
    case 'ward': return first(specimen.collectionLocation, sent.ward);
    case 'doctor': return first(sent.doctor);
    case 'collectedDate': case 'collectedTime':
      return [first(specimen.collectionDate), first(specimen.collectionTime)].filter(Boolean).join(' ');
  }
}

function dirtyOf(draft: Draft, prepared: Prepared): boolean {
  for (const [field, value] of Object.entries(draft.fields) as Array<[Field, string]>) {
    if (value.trim() !== saved(prepared, field)) return true;
  }
  for (const exam of prepared.examinations) {
    const value = draft.comments[exam.testCode];
    if (value !== undefined && value.trim() !== (exam.comment?.text ?? '')) return true;
  }
  return false;
}

function shortWhen(value: string | null | undefined): string {
  const text = when(value);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return text.slice(0, 10) === today ? text.slice(11) : text;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

/* ============================================================================
   The window
   ========================================================================= */
export default function PrintWindow({ frame, signatureEndpoint }: {
  /** The window's own title bar, where the shell draws none. */
  frame?: ReactNode;
  /** Where the signed-in person's signature is kept, for adding one from here. */
  signatureEndpoint?: string;
}) {
  useEffect(() => { document.title = 'Laboratory reports'; }, []);
  return (
    <PermissionProvider>
      <div className="rpw">
        {frame}
        <Entrance signatureEndpoint={signatureEndpoint} />
      </div>
    </PermissionProvider>
  );
}

/** Opening, signing in, and checking the account may read reports. */
function Entrance({ signatureEndpoint }: { signatureEndpoint?: string }) {
  const { user, loading, refreshUser } = useAuth();
  const { can, permissions, loading: checking } = usePermissions();
  const [opening, setOpening] = useState(() => Boolean(readHandoffCode()));
  const [opened, setOpened] = useState<Opened>(() => openedFromAddress());
  const [refused, setRefused] = useState<string | null>(null);

  useEffect(() => {
    const code = readHandoffCode();
    if (!code) return;
    let live = true;
    void redeemHandoff(code).then(async outcome => {
      if (!live) return;
      if ('error' in outcome) {
        setRefused(outcome.error);
      } else {
        setToken(outcome.token);
        await refreshUser();
        if (!live) return;
        setOpened(current => openedFromHandoff(outcome.payload, current));
      }
      setOpening(false);
    });
    return () => { live = false; };
    // Once, for the code the window was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (opening || loading) return <Waiting text="Opening the window" />;
  if (!user) return <SignIn notice={refused} />;
  if (user.mustChangePassword) {
    return (
      <div className="rpw-gate">
        <ChangePasswordModal required onClose={() => undefined} onChanged={() => { void refreshUser(); }} />
      </div>
    );
  }
  if (checking && !Object.keys(permissions).length) return <Waiting text="Checking your access" />;
  if (!can(F, 'view')) return <NoAccess />;
  return <Workbench opened={opened} signatureEndpoint={signatureEndpoint} />;
}

function Waiting({ text }: { text: string }) {
  return (
    <div className="rpw-gate" aria-busy="true">
      <p className="rpw-waiting"><Loader2 size={15} className="spin" aria-hidden="true" /> {text}</p>
    </div>
  );
}

function SignIn({ notice }: { notice: string | null }) {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get('username') ?? username).trim();
    const password = String(form.get('password') ?? '');
    if (!name || !password) { setError('Enter your username and password.'); return; }
    setBusy(true); setError(null);
    try {
      await login(name, password);
    } catch (e) {
      setError(errorText(e) || 'You could not be signed in.');
      setBusy(false);
    }
  }

  return (
    <div className="rpw-gate">
      <form className="rpw-card" onSubmit={event => void submit(event)} noValidate>
        <div className="rpw-card-head">
          <h1>Sign in</h1>
          <p>Use your {PRODUCT} account to complete, authorise and print reports.</p>
        </div>
        {notice && <p className="rpw-card-note t-warn" role="status">{notice}</p>}
        <label>
          Username
          <TextField name="username" value={username} onValue={setUsername} autoFocus autoComplete="username" />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" />
        </label>
        {error && <p className="rpw-card-note t-crit" role="alert">{error}</p>}
        <button type="submit" disabled={busy}>
          {busy && <Loader2 size={14} className="spin" aria-hidden="true" />} Sign in
        </button>
      </form>
    </div>
  );
}

function NoAccess() {
  const { user } = useAuth();
  return (
    <div className="rpw-gate">
      <div className="rpw-card">
        <div className="rpw-card-head">
          <h1>No access to reports</h1>
          <p>{user?.fullName || user?.username} may not open laboratory reports. An administrator can grant access.</p>
        </div>
        <ChangeAccount dirty={false} />
      </div>
    </div>
  );
}

/**
 * Sign this window in as somebody else.
 *
 * The window takes a sign-in of its own first, so signing out of it never
 * signs anybody out of the application or another window.
 */
function ChangeAccount({ dirty, compact }: { dirty: boolean; compact?: boolean }) {
  const { logout } = useAuth();
  async function change() {
    if (dirty && !window.confirm('Changes not yet saved in this window will be discarded. Change account?')) return;
    if (!hasWindowSession()) beginWindowSession();
    await logout();
  }
  if (compact) {
    return (
      <button type="button" className="icon-btn rpw-account-change" aria-label="Change account" title="Change account"
        onClick={() => void change()}>
        <LogOut size={15} aria-hidden="true" />
      </button>
    );
  }
  return (
    <button type="button" className="secondary" onClick={() => void change()}>
      <LogOut size={13} aria-hidden="true" /> Change account
    </button>
  );
}

/* ============================================================================
   The workbench: the list, the result, and the preview
   ========================================================================= */
type Busy = 'saving' | 'authorising' | 'printing' | null;
type Status = { tone: Tone; text: string } | null;

function Workbench({ opened, signatureEndpoint }: { opened: Opened; signatureEndpoint?: string }) {
  const { user, logout } = useAuth();
  const { can } = usePermissions();
  const mayPrint = can(F, 'print');
  const mayComment = can(F, 'approve');

  /* ---- The list ---- */
  const [search, setSearch] = useState('');
  const [linkId, setLinkId] = useState(opened.linkId ? String(opened.linkId) : '');
  const [limit, setLimit] = useState(100);
  const [register, setRegister] = useState<Register | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listing, setListing] = useState(false);

  /* ---- The result ---- */
  const [selected, setSelected] = useState<number | null>(opened.messageId);
  const [waitingForCode, setWaitingForCode] = useState(Boolean(opened.qrToken));
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<{ id: number; html: string; pages: number; paper: string } | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [authoriser, setAuthoriser] = useState<Authoriser | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [status, setStatus] = useState<Status>(null);
  const [view, setView] = useState<'details' | 'preview'>('details');
  const [signing, setSigning] = useState(false);

  /*
   * Drafts, per result. Held in a ref as well as in state, so an action
   * pressed straight after typing acts on what was typed: the click blurs the
   * box, the box hands over its text, and the ref has it before the handler
   * runs, where state would not until the next render.
   */
  const draftsRef = useRef<Record<number, Draft>>({});
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const writeDrafts = useCallback((next: Record<number, Draft>) => { draftsRef.current = next; setDrafts(next); }, []);

  const pageFor = useCallback((id: number): Page => (opened.messageId === id && opened.page ? opened.page : {}), [opened]);

  /** A sign-in that has expired or been revoked sends the window back to the sign-in. */
  const signedOut = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) { void logout(); return true; }
    return false;
  }, [logout]);

  /* ---- Loading the list ---- */
  const listTicket = useRef(0);
  const loadList = useCallback(async (quiet = false) => {
    const ticket = ++listTicket.current;
    if (!quiet) { setListing(true); setListError(null); }
    const query = new URLSearchParams({ limit: String(limit) });
    if (search.trim()) query.set('search', search.trim());
    if (linkId) query.set('linkId', linkId);
    try {
      const data = await apiRead<Register>(`/transmission-reports?${query}`, { total: 0, rows: [], sources: [] });
      if (ticket === listTicket.current) { setRegister(data); setListError(null); }
    } catch (e) {
      if (ticket !== listTicket.current || signedOut(e)) return;
      if (!quiet) setListError(errorText(e) || 'The list of results could not be loaded.');
    } finally {
      if (ticket === listTicket.current) setListing(false);
    }
  }, [limit, search, linkId, signedOut]);

  useEffect(() => { void loadList(); }, [loadList]);

  // Opened on an analyser that has sent nothing yet: the list shows every analyser, as its filter then says.
  const openedLinkChecked = useRef(false);
  useEffect(() => {
    if (!register || openedLinkChecked.current) return;
    openedLinkChecked.current = true;
    if (linkId && !register.sources.some(source => String(source.id) === linkId)) setLinkId('');
  }, [register, linkId]);

  // New results keep arriving while the window is open.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadList(true);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [loadList]);

  /* ---- Who is signing ---- */
  const loadAuthoriser = useCallback(async () => {
    try {
      setAuthoriser(await api<Authoriser>('/transmission-reports/authoriser'));
    } catch (e) {
      if (!signedOut(e)) setAuthoriser(null);
    }
  }, [signedOut]);
  useEffect(() => { void loadAuthoriser(); }, [loadAuthoriser]);

  /* ---- The report a QR code names ---- */
  useEffect(() => {
    if (!opened.qrToken) return;
    let live = true;
    api<{ id: number }>(`/transmission-reports/qr/${encodeURIComponent(opened.qrToken)}`)
      .then(answer => { if (live) setSelected(answer.id); })
      .catch(e => { if (live && !signedOut(e)) setLoadError(errorText(e) || 'That code does not name a report on this host.'); })
      .finally(() => { if (live) setWaitingForCode(false); });
    return () => { live = false; };
  }, [opened.qrToken, signedOut]);

  // Opened for no result in particular: the newest is the one most likely wanted.
  useEffect(() => {
    if (selected === null && !waitingForCode && !loadError && register?.rows.length) setSelected(register.rows[0].id);
  }, [selected, waitingForCode, loadError, register]);

  /* ---- Loading one result ---- */
  const reportTicket = useRef(0);
  const loadReport = useCallback((id: number) => {
    const ticket = ++reportTicket.current;
    const page = pageFor(id);
    setLoadError(null);
    void api<Prepared>(`/transmission-reports/${id}/prepare`, { method: 'POST', body: JSON.stringify(page) })
      .then(answer => {
        if (ticket !== reportTicket.current) return;
        setPrepared(answer);
        // What counts as changed is measured against what is now saved.
        const draft = draftsRef.current[id];
        if (draft) {
          const dirty = dirtyOf(draft, answer);
          if (dirty !== draft.dirty) writeDrafts({ ...draftsRef.current, [id]: { ...draft, dirty } });
        }
      })
      .catch(e => {
        if (ticket !== reportTicket.current || signedOut(e)) return;
        setLoadError(errorText(e) || 'This result could not be opened.');
      });
    if (!mayPrint) { setSheet(null); setSheetError(null); return; }
    setSheetLoading(true);
    void reportPage(id, { ...page, preview: true })
      .then(answer => { if (ticket === reportTicket.current) { setSheet({ id, ...answer }); setSheetError(null); } })
      .catch(e => {
        if (ticket !== reportTicket.current || signedOut(e)) return;
        setSheetError(errorText(e) || 'The preview could not be prepared.');
      })
      .finally(() => { if (ticket === reportTicket.current) setSheetLoading(false); });
  }, [pageFor, mayPrint, signedOut, writeDrafts]);

  useEffect(() => {
    if (selected !== null) loadReport(selected);
  }, [selected, loadReport]);

  const current = prepared && prepared.id === selected ? prepared : null;
  const draft = current ? drafts[current.id] : undefined;

  /* ---- Editing ---- */
  const valueOf = useCallback((field: Field): string => {
    if (!current) return '';
    return draftsRef.current[current.id]?.fields[field] ?? saved(current, field);
    // `drafts` is read so the boxes follow every change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, drafts]);

  const change = useCallback((field: Field, value: string) => {
    if (!current) return;
    const before = draftsRef.current[current.id] ?? { fields: {}, comments: {}, dirty: false };
    const next: Draft = { ...before, fields: { ...before.fields, [field]: value } };
    next.dirty = dirtyOf(next, current);
    writeDrafts({ ...draftsRef.current, [current.id]: next });
    setStatus(null);
  }, [current, writeDrafts]);

  const changeComment = useCallback((testCode: string, value: string) => {
    if (!current) return;
    const before = draftsRef.current[current.id] ?? { fields: {}, comments: {}, dirty: false };
    const next: Draft = { ...before, comments: { ...before.comments, [testCode]: value } };
    next.dirty = dirtyOf(next, current);
    writeDrafts({ ...draftsRef.current, [current.id]: next });
    setStatus(null);
  }, [current, writeDrafts]);

  const anyDirty = useMemo(() => Object.values(drafts).some(entry => entry.dirty), [drafts]);

  // A window closed with changes not saved asks first.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!Object.values(draftsRef.current).some(entry => entry.dirty)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  /** The required details still missing once what has been typed is counted. */
  const missingFor = useCallback((target: Prepared): PatientDetail[] => {
    if (target.kind === 'control') return [];
    const entry = draftsRef.current[target.id];
    const value = (field: Field) => (entry?.fields[field] ?? saved(target, field)).trim();
    return target.missing.filter(field => {
      if (field === 'age') return !value('age') && !value('birthDate');
      if (field === 'birthDate') return false;
      return !value(field as Field);
    });
  }, []);
  // `drafts` is read so the list follows every change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stillMissing = useMemo(() => (current ? missingFor(current) : []), [current, drafts, missingFor]);

  const signs = Boolean(authoriser?.mayAuthorise && authoriser.hasSignature);
  const withdraws = Boolean(current?.release && draft?.dirty);
  const authorisesOnPrint = Boolean(current && current.kind !== 'control' && signs && (!current.release || withdraws));

  function focusField(field: PatientDetail) {
    setView('details');
    window.setTimeout(() => document.getElementById(`rpw-${field}`)?.focus(), 30);
  }

  /** Hand over whatever box has the caret, so what is on screen is what is saved. */
  function settle() {
    const active = document.activeElement as HTMLElement | null;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) active.blur();
  }

  /** Save one result's draft: its details, then each comment that changed. */
  async function saveDraft(target: Prepared): Promise<void> {
    const entry = draftsRef.current[target.id];
    if (!entry?.dirty) return;
    const value = (field: Field) => (entry.fields[field] ?? saved(target, field)).trim();
    const detailsChanged = (Object.keys(entry.fields) as Field[]).some(field => value(field) !== saved(target, field));
    if (detailsChanged) {
      const date = value('collectedDate');
      const time = value('collectedTime');
      if (time && !date) throw new Error('Enter the collection date as well as the time.');
      await api(`/transmission-reports/${target.id}/patient`, {
        method: 'PUT',
        body: JSON.stringify({
          patientName: value('patientName'), patientId: value('patientId'), age: value('age'),
          sex: value('sex'), birthDate: value('birthDate'), ward: value('ward'), doctor: value('doctor'),
          collectedAt: date ? (time ? `${date} ${time}` : date) : '',
        }),
      });
    }
    for (const exam of target.examinations) {
      const typed = entry.comments[exam.testCode];
      if (typed === undefined || typed.trim() === (exam.comment?.text ?? '')) continue;
      await api(`/transmission-reports/${target.id}/comments`, {
        method: 'PUT', body: JSON.stringify({ testCode: exam.testCode, comment: typed.trim() }),
      });
    }
    const rest = { ...draftsRef.current };
    delete rest[target.id];
    writeDrafts(rest);
  }

  async function save() {
    if (!current || busy) return;
    settle();
    const target = current;
    setBusy('saving'); setStatus(null);
    try {
      await saveDraft(target);
      setStatus({ tone: 'ok', text: 'Saved.' });
    } catch (e) {
      if (!signedOut(e)) setStatus({ tone: 'crit', text: errorText(e) || 'The changes could not be saved.' });
    } finally {
      setBusy(null);
      loadReport(target.id);
      void loadList(true);
    }
  }

  /**
   * Make the report ready and print it: save what was typed, check it again,
   * authorise it where the person printing may, and send it to the printer.
   */
  async function issue() {
    if (!current || busy || !mayPrint) return;
    settle();
    const target = current;
    const gaps = missingFor(target);
    if (gaps.length) {
      setStatus({ tone: 'warn', text: `Enter the ${gaps.map(field => LABELS[field as Field].toLowerCase()).join(', ')} to print this report.` });
      focusField(gaps[0]);
      return;
    }
    const id = target.id;
    const page = pageFor(id);
    let authorised = false;
    try {
      if (draftsRef.current[id]?.dirty) { setBusy('saving'); await saveDraft(target); }
      const fresh = await api<Prepared>(`/transmission-reports/${id}/prepare`, { method: 'POST', body: JSON.stringify(page) });
      setPrepared(fresh);
      if (fresh.kind !== 'control' && fresh.missing.length) {
        setStatus({ tone: 'warn', text: `Enter the ${fresh.missingText.toLowerCase()} to print this report.` });
        return;
      }
      if (fresh.kind !== 'control' && !fresh.release && signs) {
        setBusy('authorising');
        await api(`/transmission-reports/${id}/release`, { method: 'POST', body: JSON.stringify(page) });
        authorised = true;
      }
      setBusy('printing');
      const job = await reportPage(id, { ...page, from: 'print window' });
      const title = `Laboratory report${fresh.sampleId ? ` ${fresh.sampleId}` : ''}`;
      const shell = shellPrint();
      if (shell) {
        const outcome = await shell({ html: job.html, title, paper: job.paper });
        if (!outcome?.ok && !outcome?.cancelled) throw new Error(outcome?.reason || 'The printer did not accept the report.');
        if (outcome?.cancelled) {
          setStatus({ tone: 'info', text: authorised ? 'Authorised. Printing was cancelled.' : 'Printing was cancelled.' });
        } else if (outcome?.savedTo) {
          setStatus({ tone: 'ok', text: `No printer is installed, so the report was saved as a PDF: ${outcome.savedTo}` });
        } else {
          setStatus({ tone: 'ok', text: authorised ? 'Authorised and sent to the printer.' : 'Sent to the printer.' });
        }
      } else {
        await printInFrame(job.html, title);
        setStatus({ tone: 'ok', text: authorised ? 'Authorised and sent to the print dialog.' : 'Sent to the print dialog.' });
      }
    } catch (e) {
      if (signedOut(e)) return;
      const reason = errorText(e) || 'The report could not be printed.';
      setStatus({ tone: 'crit', text: authorised ? `Authorised, but not printed: ${reason}` : reason });
    } finally {
      setBusy(null);
      loadReport(id);
      void loadList(true);
    }
  }

  // Print and save from the keyboard. The browser's own print would print this window, not the report.
  const keys = useRef<{ issue: () => void; save: () => void }>({ issue: () => undefined, save: () => undefined });
  keys.current = signing
    ? { issue: () => undefined, save: () => undefined }
    : { issue: () => void issue(), save: () => void save() };
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'p') { event.preventDefault(); keys.current.issue(); }
      if (key === 's') { event.preventDefault(); keys.current.save(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---- Choosing a result ---- */
  function choose(id: number) {
    if (id === selected) return;
    setSelected(id);
    setStatus(null);
    setLoadError(null);
  }

  /** A scanned sample barcode or report QR code, entered into the search. */
  async function scanned(text: string) {
    const value = text.trim();
    if (!value) return;
    const code = /\/r\/([A-Za-z0-9_-]{4,64})/.exec(value)?.[1];
    try {
      if (code) {
        const answer = await api<{ id: number }>(`/transmission-reports/qr/${encodeURIComponent(code)}`);
        setSearch('');
        choose(answer.id);
        return;
      }
      const query = new URLSearchParams({ limit: '20', search: value });
      if (linkId) query.set('linkId', linkId);
      const data = await apiRead<Register>(`/transmission-reports?${query}`, { total: 0, rows: [], sources: [] });
      const exact = data.rows.find(row => (row.sample_id ?? '').toLowerCase() === value.toLowerCase());
      const only = data.rows.length === 1 ? data.rows[0] : null;
      if (exact ?? only) choose((exact ?? only)!.id);
    } catch (e) {
      if (!signedOut(e)) setListError(errorText(e) || 'That code could not be read.');
    }
  }

  function onListKey(event: KeyboardEvent<HTMLUListElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = register?.rows ?? [];
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.findIndex(row => row.id === selected);
    const next = rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))];
    choose(next.id);
    window.setTimeout(() => (document.querySelector(`[data-row="${next.id}"]`) as HTMLElement | null)?.focus(), 0);
  }

  /* ---- What the action bar says ---- */
  const line: Status = (() => {
    if (status) return status;
    if (!current) return null;
    if (!mayPrint) return { tone: 'info', text: 'This account may view reports but not print them.' };
    if (stillMissing.length) {
      return { tone: 'warn', text: `Required before printing: ${stillMissing.map(field => LABELS[field as Field]).join(', ')}.` };
    }
    if (withdraws) {
      return {
        tone: 'warn',
        text: signs
          ? 'Saving withdraws the authorisation. Printing authorises the report again.'
          : 'Saving withdraws the authorisation, and the report prints as not authorised.',
      };
    }
    if (draft?.dirty) return { tone: 'info', text: 'Changes not yet saved. Printing saves them first.' };
    if (current.kind === 'control') return { tone: 'info', text: 'A control run prints without authorisation.' };
    if (current.release) return { tone: 'ok', text: 'Authorised. Every copy prints with the signature.' };
    if (authorisesOnPrint) return { tone: 'info', text: 'Printing authorises this report with your signature.' };
    if (authoriser?.mayAuthorise && !authoriser.hasSignature) {
      return { tone: 'warn', text: 'No signature is on file for you, so this report prints as not authorised.' };
    }
    return { tone: 'info', text: 'This report prints as not authorised.' };
  })();

  const primaryLabel = busy === 'saving' ? 'Saving' : busy === 'authorising' ? 'Authorising' : busy === 'printing' ? 'Printing'
    : authorisesOnPrint ? 'Authorise and print' : 'Print';

  const rows = register?.rows ?? [];
  const who = user?.fullName || user?.username || '';

  return (
    <div className="rpw-body" data-view={view}>
      {/* ---------------------------------------------------------------- list */}
      <aside className="rpw-rail" aria-label="Transmitted results">
        <div className="rpw-rail-head">
          <div className="rpw-rail-title">
            <h1>Transmitted results</h1>
            <button type="button" className="ghost rpw-icon" onClick={() => void loadList()} disabled={listing}
              aria-label="Refresh the list" title="Refresh the list">
              <RefreshCw size={13} className={listing ? 'spin' : undefined} aria-hidden="true" />
            </button>
          </div>
          <div className="rpw-search">
            <Search size={14} aria-hidden="true" />
            <TextField
              aria-label="Search by sample, lot or analyser"
              placeholder="Sample, lot or analyser"
              value={search}
              onValue={value => { setSearch(value); setLimit(100); }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void scanned(event.currentTarget.value); } }}
            />
          </div>
          <select aria-label="Analyser" value={linkId} onChange={event => { setLinkId(event.target.value); setLimit(100); }}>
            <option value="">All analysers</option>
            {(register?.sources ?? []).map(source => <option key={source.id} value={String(source.id)}>{source.name}</option>)}
          </select>
        </div>

        {listError && <p className="rpw-rail-note t-crit" role="alert">{listError}</p>}
        {!register && !listError ? (
          <ul className="rpw-list" aria-hidden="true">
            {Array.from({ length: 7 }, (_, i) => (
              <li key={i} className="rpw-row-skeleton"><span className="rpw-skel w60" /><span className="rpw-skel w40" /></li>
            ))}
          </ul>
        ) : rows.length === 0 ? (
          <div className="rpw-rail-empty">
            <strong>{search || linkId ? 'No result matches' : 'No result has been transmitted yet'}</strong>
            <span>{search || linkId
              ? 'Search by the sample ID as the analyser sent it, or choose all analysers.'
              : 'Results appear here as the analysers send them.'}</span>
          </div>
        ) : (
          <ul className="rpw-list" onKeyDown={onListKey}>
            {rows.map(row => {
              const chosen = row.id === selected;
              const edited = drafts[row.id]?.dirty;
              return (
                <li key={row.id}>
                  <button type="button" data-row={row.id} className={`rpw-row${chosen ? ' is-selected' : ''}`}
                    aria-current={chosen ? 'true' : undefined} onClick={() => choose(row.id)}>
                    <span className="rpw-row-top">
                      <strong>{row.sample_id ?? `Result ${row.id}`}</strong>
                      <time dateTime={row.received_at}>{shortWhen(row.received_at)}</time>
                    </span>
                    <span className="rpw-row-meta">
                      <span>{row.link_name ?? row.equipment_name ?? row.instrument_name ?? 'Analyser not named'}</span>
                      <span>{plural(row.result_count, 'result')}</span>
                    </span>
                    <span className="rpw-row-tags">
                      {row.kind === 'control'
                        ? <span className="mw-chip t-info">Control</span>
                        : row.authorised
                          ? <span className="mw-chip t-ok">Authorised</span>
                          : <span className="mw-chip t-idle">Not authorised</span>}
                      {edited && <span className="rpw-edited">Not saved</span>}
                    </span>
                  </button>
                </li>
              );
            })}
            {register && register.total > rows.length && (
              <li className="rpw-more">
                {limit < 300
                  ? <button type="button" className="ghost rpw-small" onClick={() => setLimit(value => Math.min(300, value + 100))}>Show more</button>
                  : <span>The newest 300 are listed. Search to find an older result.</span>}
              </li>
            )}
          </ul>
        )}

        <div className="rpw-account">
          <span className="rpw-avatar" aria-hidden="true">{initials(who)}</span>
          <span className="rpw-account-who">
            <strong title={who}>{who}</strong>
            <span title={authoriser?.designation || user?.roleName || undefined}>{authoriser?.designation || user?.roleName || 'Signed in'}</span>
          </span>
          <ChangeAccount dirty={anyDirty} compact />
        </div>
      </aside>

      {/* -------------------------------------------------------------- result */}
      <section className="rpw-work" aria-label="The chosen result">
        {current ? (
          <header className="rpw-work-head">
            <div className="rpw-title">
              <h2>{current.sampleId ? `Sample ${current.sampleId}` : `Result ${current.id}`}</h2>
              {current.kind === 'control' ? <span className="mw-chip t-info">Control run</span>
                : current.release ? <span className="mw-chip t-ok">Authorised</span>
                : current.withdrawal ? <span className="mw-chip t-warn">Authorisation withdrawn</span>
                : <span className="mw-chip t-idle">Not authorised</span>}
            </div>
            <p className="rpw-meta">
              {current.analyser && <span>{current.analyser}</span>}
              <span>Received {when(current.receivedAt)}</span>
              {current.lotNumber && <span>Lot {current.lotNumber}</span>}
              <span>{plural(current.examinations.length, 'examination')}</span>
            </p>
            <div className="rpw-switch" role="group" aria-label="Show">
              <button type="button" className={view === 'details' ? 'is-on' : ''} aria-pressed={view === 'details'} onClick={() => setView('details')}>Details</button>
              <button type="button" className={view === 'preview' ? 'is-on' : ''} aria-pressed={view === 'preview'} onClick={() => setView('preview')}>Preview</button>
            </div>
          </header>
        ) : <header className="rpw-work-head is-empty" />}

        <div className="rpw-panes">
          <div className="rpw-main">
            {selected === null && !waitingForCode && !loadError ? (
              <div className="rpw-empty">
                <strong>Choose a result</strong>
                <span>Choose a result from the list, or scan its sample barcode or the QR code of a printed report into the search.</span>
              </div>
            ) : loadError && !current ? (
              <div className="rpw-empty">
                <strong>This result could not be opened</strong>
                <span>{loadError}</span>
                {selected !== null && <button type="button" className="secondary" onClick={() => loadReport(selected)}>Try again</button>}
              </div>
            ) : !current ? (
              <DetailsSkeleton />
            ) : (
              <Details
                prepared={current}
                page={pageFor(current.id)}
                draft={draft}
                valueOf={valueOf}
                onChange={change}
                onComment={changeComment}
                mayEdit={mayPrint && busy === null}
                mayComment={mayComment && busy === null}
                authoriser={authoriser}
                signs={signs}
                onAddSignature={() => setSigning(true)}
              />
            )}
          </div>

          <Preview
            sheet={sheet && sheet.id === selected ? sheet : null}
            loading={sheetLoading}
            error={sheetError}
            mayPrint={mayPrint}
            chosen={selected !== null}
            stale={Boolean(draft?.dirty)}
          />
        </div>

        {current && (
          <footer className="rpw-actions">
            <p className={`rpw-status${line ? ` t-${line.tone}` : ''}`} role="status" aria-live="polite">
              {line && (line.tone === 'ok' ? <CircleCheck size={14} aria-hidden="true" /> : line.tone === 'info' ? null : <CircleAlert size={14} aria-hidden="true" />)}
              <span>{line?.text}</span>
            </p>
            <div className="rpw-buttons">
              {draft?.dirty && (
                <button type="button" className="secondary" onClick={() => void save()} disabled={busy !== null} title="Save (Ctrl+S)">
                  {busy === 'saving' && !authorisesOnPrint ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />} Save
                </button>
              )}
              {mayPrint && (
                <button type="button" onClick={() => void issue()} disabled={busy !== null} title={`${primaryLabel} (Ctrl+P)`}>
                  {busy ? <Loader2 size={14} className="spin" aria-hidden="true" />
                    : authorisesOnPrint ? <ShieldCheck size={14} aria-hidden="true" /> : <Printer size={14} aria-hidden="true" />}
                  {primaryLabel}
                </button>
              )}
            </div>
          </footer>
        )}
      </section>

      {signing && (
        <SignatureModal
          endpoint={signatureEndpoint}
          onClose={() => { setSigning(false); void loadAuthoriser(); }}
        />
      )}
    </div>
  );
}

/* ============================================================================
   The details of one result
   ========================================================================= */
function Details({
  prepared, page, draft, valueOf, onChange, onComment, mayEdit, mayComment, authoriser, signs, onAddSignature,
}: {
  prepared: Prepared;
  page: Page;
  draft: Draft | undefined;
  valueOf: (field: Field) => string;
  onChange: (field: Field, value: string) => void;
  onComment: (testCode: string, value: string) => void;
  mayEdit: boolean;
  mayComment: boolean;
  authoriser: Authoriser | null;
  signs: boolean;
  onAddSignature?: () => void;
}) {
  const control = prepared.kind === 'control';

  /**
   * The word beside a field: that it was changed here, where its value came
   * from, or that it is required.
   */
  const chip = (field: Field, required: boolean): { tone: string; text: string } => {
    if (leftOff(field)) return { tone: 'idle', text: 'Not printed' };
    const pair: Field[] = field === 'collectedDate' ? ['collectedDate', 'collectedTime'] : [field];
    if (pair.some(name => draft?.fields[name] !== undefined && (draft.fields[name] ?? '').trim() !== saved(prepared, name))) {
      return { tone: 'info', text: 'Edited' };
    }
    const { value, source } = printed(prepared, field);
    if (value) {
      if (source === 'manual') return { tone: 'info', text: 'By hand' };
      if (source === 'page') return { tone: 'idle', text: 'Result page' };
      if (source === 'analyser') return { tone: 'idle', text: 'Analyser' };
      if (source === 'derived') return { tone: 'idle', text: 'From date of birth' };
      return { tone: 'idle', text: 'On record' };
    }
    // An age is worked out from a date of birth, once one is given.
    if (field === 'age' && valueOf('birthDate').trim()) return { tone: 'idle', text: 'From date of birth' };
    return required ? { tone: 'warn', text: 'Required' } : { tone: 'idle', text: 'Optional' };
  };

  /** Whether the report design leaves this detail off the page. */
  function leftOff(field: Field): boolean {
    const design = prepared.design;
    if (!design) return false;
    if (field === 'birthDate') return !design.birthDate;
    if (field === 'ward') return !design.ward;
    if (field === 'doctor') return !design.doctor;
    if (field === 'collectedDate' || field === 'collectedTime') return !design.collected;
    return false;
  }
  const leftOffHint = (field: Field) => (leftOff(field)
    ? <span className="rpw-field-hint">{field === 'birthDate'
      ? 'The report design leaves this off. An age is still worked out from it.'
      : 'The report design leaves this off.'}</span>
    : null);

  /** What an empty box prints: the value on record, with anything entered by hand set aside. */
  const placeholder = (field: Field): string => {
    const now = printed(prepared, field);
    return now.source === 'manual' ? recorded(prepared, page, field) : now.value;
  };

  const text = (field: Field, extra?: { hint?: ReactNode; required?: boolean }) => {
    const id = `rpw-${field}`;
    const required = Boolean(extra?.required);
    const mark = chip(field, required);
    return (
      <div className={`rpw-field${mark.text === 'Required' ? ' is-wanted' : ''}`} key={field}>
        <div className="rpw-field-label">
          <label htmlFor={id}>{LABELS[field]}</label>
          <span className={`mw-chip t-${mark.tone}`}>{mark.text}</span>
        </div>
        <TextField id={id} value={valueOf(field)} onValue={value => onChange(field, value)}
          placeholder={placeholder(field)} disabled={!mayEdit} aria-required={required || undefined} />
        {extra?.hint && <span className="rpw-field-hint">{extra.hint}</span>}
        {leftOffHint(field)}
      </div>
    );
  };

  const onRecord = (field: Field): string | null => {
    const now = printed(prepared, field);
    const value = now.source === 'manual' ? recorded(prepared, page, field) : now.value;
    return value ? `On record: ${value}.` : null;
  };

  const sexMark = chip('sex', true);
  const birthMark = chip('birthDate', false);
  const drawnMark = chip('collectedDate', false);
  const recordedSex = placeholder('sex');

  return (
    <div className="rpw-details">
      {control ? (
        <Section title="Patient">
          <p className="rpw-quiet">A control run has no patient. It prints as the analyser sent it.</p>
        </Section>
      ) : (
        <>
          <Section title="Patient" aside={prepared.patient.byHand.length > 0 && prepared.patient.enteredBy
            ? `Entered by hand by ${prepared.patient.enteredBy}${prepared.patient.enteredAt ? ` on ${when(prepared.patient.enteredAt)}` : ''}`
            : undefined}>
            <div className="rpw-fields">
              {text('patientName', { required: true })}
              {text('patientId', { required: true })}
              {text('age', { required: true, hint: 'With its unit: 45 years, 11 months, 3 weeks.' })}
              <div className={`rpw-field${sexMark.text === 'Required' ? ' is-wanted' : ''}`}>
                <div className="rpw-field-label">
                  <label htmlFor="rpw-sex">Sex</label>
                  <span className={`mw-chip t-${sexMark.tone}`}>{sexMark.text}</span>
                </div>
                <select id="rpw-sex" value={valueOf('sex')} onChange={event => onChange('sex', event.target.value)}
                  disabled={!mayEdit} aria-required="true">
                  <option value="">{recordedSex ? `As recorded: ${recordedSex}` : 'Choose'}</option>
                  <option value="Female">Female</option>
                  <option value="Male">Male</option>
                </select>
              </div>
              <div className="rpw-field">
                <div className="rpw-field-label">
                  <label htmlFor="rpw-birthDate">Date of birth</label>
                  <span className={`mw-chip t-${birthMark.tone}`}>{birthMark.text}</span>
                </div>
                <input id="rpw-birthDate" type="date" value={valueOf('birthDate')} max={new Date().toISOString().slice(0, 10)}
                  onChange={event => onChange('birthDate', event.target.value)} disabled={!mayEdit} />
                {!valueOf('birthDate') && onRecord('birthDate') && <span className="rpw-field-hint">{onRecord('birthDate')}</span>}
                {leftOffHint('birthDate')}
              </div>
            </div>
            {prepared.patient.notes.map(note => <p key={note} className="rpw-quiet">{note}</p>)}
          </Section>

          <Section title="Request">
            <div className="rpw-fields">
              {text('ward')}
              {text('doctor')}
              <div className="rpw-field rpw-field-wide rpw-collected">
                <div className="rpw-field-label">
                  <label htmlFor="rpw-collectedDate">Collected</label>
                  <span className={`mw-chip t-${drawnMark.tone}`}>{drawnMark.text}</span>
                </div>
                <input id="rpw-collectedDate" type="date" aria-label="Collection date" value={valueOf('collectedDate')}
                  max={new Date().toISOString().slice(0, 10)}
                  onChange={event => onChange('collectedDate', event.target.value)} disabled={!mayEdit} />
                <input id="rpw-collectedTime" type="time" aria-label="Collection time" value={valueOf('collectedTime')}
                  onChange={event => onChange('collectedTime', event.target.value)} disabled={!mayEdit} />
                {!valueOf('collectedDate') && onRecord('collectedDate') && <span className="rpw-field-hint">{onRecord('collectedDate')}</span>}
                {leftOffHint('collectedDate')}
              </div>
            </div>
          </Section>
        </>
      )}

      <Section title="Examinations">
        {prepared.examinations.length === 0 ? (
          <p className="rpw-quiet">This transmission carried no result to report.</p>
        ) : (
          <ol className="rpw-exams">
            {prepared.examinations.map(exam => (
              <li key={exam.testCode} className="rpw-exam">
                <div className="rpw-exam-head">
                  <strong>{exam.name}</strong>
                  <span>{plural(exam.rows, 'parameter')}</span>
                </div>
                <Graphs exam={exam} kept={prepared.graphsKept} note={prepared.graphsNote ?? null} printed={prepared.design?.graphs ?? true} />
                {exam.interpretation && (
                  <div className="rpw-interp">
                    <span>Interpretation</span>
                    <p>{exam.interpretation}</p>
                  </div>
                )}
                {!control && (
                  <Comment exam={exam} draft={draft} mayComment={mayComment} onComment={onComment} />
                )}
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Authorisation">
        <Authorisation prepared={prepared} authoriser={authoriser} signs={signs} onAddSignature={onAddSignature} />
      </Section>
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rpw-section" aria-label={title}>
      <header>
        <h3>{title}</h3>
        {aside && <span>{aside}</span>}
      </header>
      {children}
    </section>
  );
}

/** Whether the examination's graphs print, and how many have arrived. */
function Graphs({ exam, kept, note, printed }: { exam: Examination; kept: boolean; note: string | null; printed: boolean }) {
  if (!printed) return exam.graphs ? <p className="rpw-graphs">Graphs are switched off in the report design.</p> : null;
  if (!exam.graphs) return kept ? <p className="rpw-graphs">Graphs are switched off for this examination.</p> : null;
  // Switched on for the examination, so a report without them says why.
  if (!kept || !exam.frames) {
    return (
      <p className="rpw-graphs t-warn">
        <CircleAlert size={13} aria-hidden="true" /> {note ?? 'The analyser named no graph for this examination.'}
      </p>
    );
  }
  const all = exam.pictures >= exam.frames;
  return (
    <p className={`rpw-graphs${all ? ' t-ok' : ' t-warn'}`}>
      {all ? <CircleCheck size={13} aria-hidden="true" /> : <CircleAlert size={13} aria-hidden="true" />}
      {exam.pictures} of {plural(exam.frames, 'graph')} received.
      {!all && ` ${note ? `${note} ` : ''}The page keeps a frame for each one still to arrive.`}
    </p>
  );
}

function Comment({ exam, draft, mayComment, onComment }: {
  exam: Examination; draft: Draft | undefined; mayComment: boolean; onComment: (testCode: string, value: string) => void;
}) {
  const savedText = exam.comment?.text ?? '';
  const value = draft?.comments[exam.testCode] ?? savedText;
  const by = exam.comment?.writtenBy
    ? `Written by ${exam.comment.writtenBy}${exam.comment.writtenAt ? ` on ${when(exam.comment.writtenAt)}` : ''}.`
    : null;
  if (!mayComment) {
    if (!savedText) return null;
    return (
      <div className="rpw-comment">
        <span>Comment</span>
        <p>{savedText}</p>
        {by && <em>{by}</em>}
      </div>
    );
  }
  const id = `rpw-comment-${exam.testCode}`;
  return (
    <div className="rpw-comment">
      <label htmlFor={id}>Comment</label>
      <TextField as="textarea" id={id} rows={2} value={value} maxLength={1000}
        placeholder="Printed under the results of this examination."
        onValue={next => onComment(exam.testCode, next)} />
      {by && value.trim() === savedText && savedText && <em>{by}</em>}
    </div>
  );
}

function Authorisation({ prepared, authoriser, signs, onAddSignature }: {
  prepared: Prepared; authoriser: Authoriser | null; signs: boolean; onAddSignature?: () => void;
}) {
  if (prepared.kind === 'control') {
    return <p className="rpw-quiet">A control run is not authorised.</p>;
  }
  const release = prepared.release;
  if (release) {
    return (
      <div className="rpw-signed">
        <span className="rpw-seal t-ok" aria-hidden="true"><ShieldCheck size={16} /></span>
        <div>
          <strong>Authorised by {release.signerName}</strong>
          <span>{[release.designation, `on ${when(release.signedAt)}`].filter(Boolean).join(', ')}</span>
          <span className="rpw-quiet">Changing a detail or a comment withdraws the authorisation.</span>
        </div>
      </div>
    );
  }
  const withdrawal = prepared.withdrawal;
  return (
    <div className="rpw-signed">
      <span className={`rpw-seal${signs ? ' t-info' : ''}`} aria-hidden="true">
        {signs ? <ShieldCheck size={16} /> : <PenLine size={15} />}
      </span>
      <div>
        <strong>Not authorised</strong>
        {withdrawal && (
          <span>
            The authorisation given by {withdrawal.signerName} on {when(withdrawal.signedAt)} was withdrawn
            {withdrawal.withdrawnAt ? ` on ${when(withdrawal.withdrawnAt)}` : ''}{withdrawal.reason ? `: ${withdrawal.reason}` : '.'}
          </span>
        )}
        {signs ? (
          <span>Printing authorises it as {authoriser?.name}{authoriser?.designation ? `, ${authoriser.designation}` : ''}, with your signature and the date.</span>
        ) : authoriser?.mayAuthorise ? (
          <>
            <span>You may authorise reports, but no signature is on file for you. Until one is added, reports print as not authorised.</span>
            {onAddSignature && (
              <button type="button" className="secondary rpw-small" onClick={onAddSignature}><PenLine size={13} aria-hidden="true" /> Add my signature</button>
            )}
          </>
        ) : (
          <span>Only an authoriser&rsquo;s print authorises a report. Printed now, it reads &ldquo;Not authorised&rdquo;.</span>
        )}
      </div>
    </div>
  );
}

function DetailsSkeleton() {
  return (
    <div className="rpw-details" aria-busy="true" aria-label="Opening the result">
      {[5, 3, 2].map((fields, i) => (
        <div key={i} className="rpw-section">
          <span className="rpw-skel w30" />
          <div className="rpw-fields">
            {Array.from({ length: fields }, (_, j) => (
              <div key={j} className="rpw-field"><span className="rpw-skel w40" /><span className="rpw-skel box" /></div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ============================================================================
   The preview
   ----------------------------------------------------------------------------
   The report itself, at its real proportions, scaled to the column. What is on
   screen is the document the printer receives.
   ========================================================================= */
function Preview({ sheet, loading, error, mayPrint, chosen, stale }: {
  sheet: { html: string; pages: number; paper: string } | null;
  loading: boolean;
  error: string | null;
  mayPrint: boolean;
  chosen: boolean;
  stale: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [natural, setNatural] = useState({ width: 822, height: 1150 });
  /** The pages as laid out, which an examination longer than one page adds to. */
  const [drawnPages, setDrawnPages] = useState<number | null>(null);
  const [room, setRoom] = useState(0);

  useEffect(() => {
    const node = scroller.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setRoom(entries[0]?.contentRect.width ?? 0));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const measure = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.documentElement) return;
    // The page sits on this window's own surround rather than the report's grey.
    doc.documentElement.style.background = 'transparent';
    if (doc.body) doc.body.style.background = 'transparent';
    const page = doc.querySelector('.sheet') as HTMLElement | null;
    const drawn = page ? page.getBoundingClientRect().width : doc.documentElement.scrollWidth;
    if (!drawn) return;
    const width = page ? Math.ceil(drawn) + 28 : drawn;
    setDrawnPages(doc.querySelectorAll('.sheet').length || null);
    setNatural({ width: Math.max(320, width), height: Math.max(400, doc.documentElement.scrollHeight) });
  }, []);

  const scale = room ? Math.min(1, (room - 4) / natural.width) : 0.6;
  // A pane that is not shown has no layout, so the report would fit itself to nothing.
  // It is drawn once the pane can be seen, and drawn again when the pane is shown again.
  const shown = room > 0;

  return (
    <section className="rpw-preview" aria-label="Preview">
      <header>
        <strong>Preview</strong>
        <span>{loading && sheet ? 'Updating' : sheet ? `${plural(drawnPages ?? sheet.pages, 'page')}, ${sheet.paper}` : ''}</span>
      </header>
      {stale && sheet && <p className="rpw-preview-stale">The preview shows the details as last saved.</p>}
      <div className="rpw-preview-scroll" ref={scroller}>
        {!chosen ? null
          : !mayPrint ? <p className="rpw-preview-note">This account may not print reports, so no preview is shown.</p>
          : error && !sheet ? <p className="rpw-preview-note t-crit">{error}</p>
          : !sheet || !shown ? <div className="rpw-sheet-skeleton" style={{ width: Math.round(794 * scale), height: Math.round(1123 * scale) }} aria-hidden="true" />
          : (
            <div className="rpw-stage" style={{ width: Math.floor(natural.width * scale), height: Math.ceil(natural.height * scale) }}>
              <iframe
                ref={frame}
                title="The report as it prints"
                srcDoc={sheet.html}
                tabIndex={-1}
                style={{ width: natural.width, height: natural.height, transform: `scale(${scale})`, colorScheme: 'light' }}
                onLoad={() => { measure(); window.setTimeout(measure, 160); }}
              />
            </div>
          )}
      </div>
    </section>
  );
}
