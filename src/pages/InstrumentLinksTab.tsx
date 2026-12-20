import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, Check, Cable, CheckCircle2, CircleDot, DownloadCloud, FolderOpen,
  Loader2, MonitorPlay, Play, Plug, Plus, Radio, ShieldCheck, Square,
  TestTube2, Trash2, Wifi, X,
} from 'lucide-react';
import { api, errorText } from '../services/api';
import { usePermissions } from '../hooks/usePermissions';
import TextField from '../components/ui/TextField';
import NumberField from '../components/ui/NumberField';
import { Notice } from '../components/ui/Feedback';
import PageHeader from '../components/ui/PageHeader';
import {
  LINK_MODES, LINK_MODE_HINTS, LINK_MODE_LABELS,
  LINK_PROTOCOLS, LINK_PROTOCOL_HINTS, LINK_PROTOCOL_LABELS,
  LINK_ROLES, LINK_ROLE_HINTS, LINK_ROLE_LABELS, LINK_STATE_LABELS,
  AFTER_TRANSMISSION_HINTS, AFTER_TRANSMISSION_LABELS, DEFAULT_CONTROL_PATTERNS, linkForwards, modeIsPassive,
  SERIAL_BAUD_RATES, SERIAL_DATA_BITS, SERIAL_DEFAULTS, SERIAL_FLOW_CONTROL, SERIAL_FLOW_LABELS,
  SERIAL_PARITIES, SERIAL_STOP_BITS, POLL_MODES, POLL_MODE_HINTS, POLL_MODE_LABELS, type PollMode,
  type LinkMode, type LinkProtocol, type LinkRole,
} from '../../shared/constants/instruments';
import { LHIMS_TAP_FILENAME, LHIMS_TAP_SETUP_STEPS } from '../../shared/constants/lhims';
import LiveTransmission from '../components/instruments/LiveTransmission';
import AnalyserModels from '../components/instruments/AnalyserModels';
import { IS_STANDALONE_MIDDLEWARE, PRODUCT } from '../constants/product';
import { withProduct } from '../../shared/constants/product';

/**
 * Analyser links.
 *
 * The screen exists to make one thing impossible to get wrong by accident: the
 * link the LHIMS middleware uses for patient results must be left alone. So
 * that link is recorded here too, and the system stays away from its port and
 * its address — anybody looking at this page can see at a glance which link is
 * which.
 *
 * Three arrangements, all of them additive:
 *
 *   An analyser transmitting nowhere gets its own port here. Both chemistry
 *   analysers and the second haematology analyser are this, and it costs the
 *   existing setup nothing.
 *
 *   The analyser LHIMS owns is copied by FOLLOWING the LHIMS client's own log —
 *   the file it already writes when WRITE_TO_FILE is on. Read-only, no port, no
 *   connection. That is how all four analysers reach SECHLIMS.
 *
 *   And in the other direction, a link can carry its patient results INTO
 *   LHIMS by making the same call the middleware makes, which is how the three
 *   analysers LHIMS never carried can start reaching it.
 */

type Link = {
  id: number; link_code: string; name: string;
  equipment_id: number | null; equipment_name?: string | null; equipment_number?: string | null;
  section_id: number | null; section_name?: string | null;
  profile_key: string | null; role: LinkRole; mode: LinkMode; protocol: LinkProtocol;
  listen_host: string | null; listen_port: number | null;
  remote_host: string | null; remote_port: number | null;
  watch_path: string | null;
  serial_path?: string | null; serial_baud?: number | null;
  serial_data_bits?: number | null; serial_stop_bits?: number | null;
  serial_parity?: string | null; serial_flow?: string | null;
  poll_mode?: string | null;
  analyte_map: Record<string, string>; control_patterns: string[];
  measure_map: Record<string, number>;
  forward_enabled: number; forward_host: string | null; forward_port: number | null;
  forward_target: string | null;
  lhims_url: string | null; lhims_username: string | null; lhims_password_set: boolean;
  lhims_map_key: string | null;
  tap_path: string | null; tap_offset: number | null;
  fetch_enabled: number; fetch_interval_seconds: number | null;
  last_fetch_at: string | null; last_fetch_note: string | null;
  file_pattern: string | null; archive_path: string | null; delete_after_read: number;
  graphs_enabled?: number; graph_folder?: string | null;
  auto_start: number; is_active: number;
  state: string; state_detail: string | null; last_error: string | null;
  last_connected_at: string | null; last_message_at: string | null;
  messages_received: number; controls_matched: number;
  message_count: number; control_count: number; forward_pending: number; last_peer?: string | null;
  close_after_message?: number;
  running: boolean; notes: string | null;
};

/** What the whole bridge is doing — the answer to "is transmission working?". */
type Overview = {
  links: number; running: number; blocked: number; failing: number;
  messagesToday: number; lastMessageAt: string | null;
  controlsWaiting: number; forwardPending: number; forwardFailed: number;
};

type HostInfo = { hostname: string; addresses: Array<{ name: string; address: string; kind?: string; note?: string }> };

type LinkCheck = { key: string; label: string; status: 'ok' | 'todo' | 'warn' | 'info'; detail: string; fix?: string };

type Checks = {
  linkId: number; transmitting: boolean; outstanding: number;
  counts: { total: number; controls: number; patients: number; unknown: number; lastAt: string | null };
  checks: LinkCheck[];
};

type Activity = {
  link: { id: number; name: string; state: string; last_message_at: string | null };
  today: number;
  byKind: Record<string, number>;
  recent: Array<{
    id: number; received_at: string; sample_id: string | null; lot_number: string | null;
    kind: string; result_count: number; forward_status: string; forward_error: string | null;
  }>;
};

type Profile = {
  key: string; label: string; vendor: string; discipline: string; protocol: string;
  notes: string | null; analyteCount: number;
  /** Shipped with the system, a discipline's starting set, or one this laboratory described. */
  origin?: 'builtin' | 'default' | 'custom';
};
type LhimsMap = { key: string; label: string; vendor: string; sourceConfig: string; measureCount: number };

const EMPTY = {
  name: '', equipmentId: '', sectionId: '', profileKey: 'sysmex_xn',
  role: 'sechlims_only' as LinkRole, mode: 'server' as LinkMode, protocol: 'astm' as LinkProtocol,
  listenHost: '', listenPort: '', remoteHost: '', remotePort: '', watchPath: '',
  serialPath: '', serialBaud: String(SERIAL_DEFAULTS.baudRate), serialDataBits: String(SERIAL_DEFAULTS.dataBits),
  serialStopBits: String(SERIAL_DEFAULTS.stopBits), serialParity: SERIAL_DEFAULTS.parity as string,
  serialFlow: SERIAL_DEFAULTS.flowControl as string,
  pollMode: 'listen' as PollMode,
  controlPatterns: DEFAULT_CONTROL_PATTERNS.join(', '),
  forwardEnabled: false, forwardHost: '', forwardPort: '', closeAfterMessage: false,
  forwardTarget: 'lhims_api',
  lhimsUrl: '', lhimsUsername: '', lhimsPassword: '', lhimsMapKey: '',
  tapPath: '',
  // Looking, as well as being sent to.
  fetchEnabled: false, fetchIntervalSeconds: '300',
  filePattern: '', archivePath: '', deleteAfterRead: false,
  autoStart: true, notes: '',
  // Graphs: whether to keep the pictures this analyser names, and where it saves them.
  graphsEnabled: false, graphFolder: '',
};

/** Only a folder or a log file can be asked to be read again ON A SCHEDULE. */
const CAN_FETCH = (mode: string) => mode === 'file_drop' || mode === 'lhims_tap';

/** What the pictures folder was found to hold. */
interface GraphFolderCheck { ok: boolean; note: string; fix?: string; pictures: number; newest: string | null }

/**
 * Can this link be asked for something NOW?
 *
 * A folder and a log can be re-read. So, unlike every other analyser here, can
 * a BT1500 — it transmits only when a host asks, so asking is the whole of how
 * its results arrive and "Fetch" is a real action on it rather than a polite
 * no-op.
 */
const CAN_ASK = (link: { mode: string; protocol: string }) =>
  CAN_FETCH(link.mode) || link.protocol === 'bt1500';

/**
 * A path that can only ever mean the disk in the machine reading it.
 *
 * `\\COMPUTER\Share` reaches another computer; `C:\…` never can, whoever typed
 * it and wherever they read it.
 */
function localDrivePath(value: string): boolean {
  const path = String(value ?? '').trim();
  return /^[A-Za-z]:[\\/]/.test(path);
}

/** The network path that local one was probably meant to be. */
function suggestShare(value: string): string {
  const leaf = String(value ?? '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop();
  return `\\\\ANALYSER-PC\\${leaf || 'Shared Folder'}`;
}

/**
 * `standalone` renders the page's own heading and the overview strip. The
 * component is the same one on both routes on purpose: Settings and the IQC tab
 * showing subtly different versions of an analyser's state is exactly how two
 * screens come to disagree about whether transmission is working.
 */
export default function InstrumentLinksTab({ standalone = false }: { standalone?: boolean } = {}) {
  const { can } = usePermissions();
  const canEdit = can('iqc', 'edit');
  const [links, setLinks] = useState<Link[] | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [lhimsMaps, setLhimsMaps] = useState<LhimsMap[]>([]);
  const [equipment, setEquipment] = useState<Array<{ id: number; name: string; section_id?: number | null }>>([]);
  const [sections, setSections] = useState<Array<{ id: number; name: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Link | null>(null);
  const [form, setForm] = useState({ ...EMPTY });
  const [busy, setBusy] = useState<number | 'save' | null>(null);
  const [openMessages, setOpenMessages] = useState<Link | null>(null);
  const [openFiles, setOpenFiles] = useState<Link | null>(null);
  const [trying, setTrying] = useState<Link | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [fetching, setFetching] = useState<number | 'all' | null>(null);
  const [transmission, setTransmission] = useState<Link | null>(null);
  const [live, setLive] = useState<Link | null>(null);
  const [host, setHost] = useState<HostInfo | null>(null);
  const [showHost, setShowHost] = useState(false);

  const load = useCallback(async () => {
    try {
      const [rows, summary] = await Promise.all([
        api<Link[]>('/instrument-links'),
        // The overview is a convenience; the list is the record. A summary that
        // will not load must not empty the screen.
        api<Overview>('/instrument-links/overview').catch(() => null),
      ]);
      setLinks(rows);
      if (summary) setOverview(summary);
      setError(null);
    } catch (e) { setError(errorText(e)); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void (async () => {
      /*
       * Each list is fetched on its own, and a failure in one may not empty
       * the others.
       *
       * These were fetched with Promise.all inside a single catch that
       * swallowed everything. TransLis mounts no equipment or sections
       * routes — it is a middleware, it has no equipment register — so both
       * of those requests answer 404, the whole Promise.all rejects, and the
       * MODELS were discarded along with them. The Model list then rendered
       * its group headings with nothing underneath, which reads as a product
       * that knows no analysers at all rather than as two endpoints that are
       * not there. The list that matters was lost to the failure of two that
       * were never expected to answer.
       */
      const [p, e, s] = await Promise.allSettled([
        api<{ profiles: Profile[]; lhimsMaps: LhimsMap[] }>('/instrument-links/profiles'),
        api<Array<{ id: number; name: string; section_id?: number | null }>>('/equipment'),
        api<Array<{ id: number; name: string }>>('/sections'),
      ]);
      if (p.status === 'fulfilled') {
        setProfiles(p.value.profiles ?? []);
        setLhimsMaps(p.value.lhimsMaps ?? []);
      } else {
        // The one list nothing else can stand in for: without it no analyser
        // can be chosen, so it is said out loud rather than left blank.
        setError('The analyser models could not be read, so the Model list is empty. '
          + 'Everything else on this screen still works.');
      }
      if (e.status === 'fulfilled') setEquipment(e.value ?? []);
      if (s.status === 'fulfilled') setSections(s.value ?? []);
      // What to type into the analyser. Nobody should have to find this
      // machine's address from a command prompt in another room.
      try { setHost(await api<HostInfo>('/instrument-links/host')); } catch { /* shown only when known */ }
    })();
  }, []);

  // A link's state changes without anything happening on this page — an
  // analyser connects, a transmission arrives — so the list refreshes itself.
  useEffect(() => {
    const timer = setInterval(() => { void load(); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);

  async function save() {
    setBusy('save'); setError(null);
    const payload = {
      name: form.name,
      equipmentId: form.equipmentId ? Number(form.equipmentId) : null,
      sectionId: form.sectionId ? Number(form.sectionId) : null,
      profileKey: form.profileKey || null,
      role: form.role, mode: form.mode, protocol: form.protocol,
      listenHost: form.listenHost || null,
      listenPort: form.listenPort ? Number(form.listenPort) : null,
      remoteHost: form.remoteHost || null,
      remotePort: form.remotePort ? Number(form.remotePort) : null,
      watchPath: form.watchPath || null,
      /*
       * The cable, and who starts the conversation.
       *
       * These were collected by the form and never put in the payload, so a
       * serial link could not be saved at all: the server fell back to the
       * stored value, found none on a new link, and refused it for having no
       * port. Every field the form holds is sent, and the check below keeps
       * it that way.
       */
      serialPath: form.serialPath || null,
      serialBaud: Number(form.serialBaud) || SERIAL_DEFAULTS.baudRate,
      serialDataBits: Number(form.serialDataBits) || SERIAL_DEFAULTS.dataBits,
      serialStopBits: Number(form.serialStopBits) || SERIAL_DEFAULTS.stopBits,
      serialParity: form.serialParity || SERIAL_DEFAULTS.parity,
      serialFlow: form.serialFlow || SERIAL_DEFAULTS.flowControl,
      pollMode: form.pollMode,
      controlPatterns: form.controlPatterns.split(',').map(p => p.trim()).filter(Boolean),
      closeAfterMessage: form.closeAfterMessage,
      forwardEnabled: form.forwardEnabled,
      forwardHost: form.forwardHost || null,
      forwardPort: form.forwardPort ? Number(form.forwardPort) : null,
      forwardTarget: form.forwardTarget,
      lhimsUrl: form.lhimsUrl || null,
      lhimsUsername: form.lhimsUsername || null,
      // Left out entirely when untouched, so an edit does not blank a stored
      // password the screen was never shown.
      ...(form.lhimsPassword ? { lhimsPassword: form.lhimsPassword } : {}),
      lhimsMapKey: form.lhimsMapKey || null,
      tapPath: form.tapPath || null,
      fetchEnabled: form.fetchEnabled,
      fetchIntervalSeconds: Number(form.fetchIntervalSeconds) || 300,
      filePattern: form.filePattern || null,
      archivePath: form.archivePath || null,
      deleteAfterRead: form.deleteAfterRead,
      autoStart: form.autoStart, notes: form.notes || null,
      graphsEnabled: form.graphsEnabled,
      graphFolder: form.graphFolder.trim() || null,
    };
    try {
      if (editing) await api(`/instrument-links/${editing.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      else await api('/instrument-links', { method: 'POST', body: JSON.stringify(payload) });
      setShowForm(false); setEditing(null); setForm({ ...EMPTY });
      setNotice(editing ? 'The link was updated and restarted.' : 'The link was added.');
      await load();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }

  /**
   * Ask one link to look now.
   *
   * The answer is always stated, including when the answer is "there is nothing
   * to fetch on a link the analyser connects to" — a button that quietly does
   * nothing teaches people the feature is broken.
   */
  async function fetchOne(link: Link) {
    setFetching(link.id); setError(null); setNotice(null);
    try {
      const answer = await api<{ ok: boolean; read: number; note: string }>(`/instrument-links/${link.id}/fetch`, { method: 'POST' });
      if (answer.ok) setNotice(`${link.name}: ${answer.note}`); else setError(`${link.name}: ${answer.note}`);
      await load();
    } catch (e) { setError(errorText(e)); }
    finally { setFetching(null); }
  }

  /** The one button after the host has been switched off overnight. */
  async function fetchAll() {
    setFetching('all'); setError(null); setNotice(null);
    try {
      const answer = await api<{ note: string }>('/instrument-links/fetch-all', { method: 'POST' });
      setNotice(answer.note);
      await load();
    } catch (e) { setError(errorText(e)); }
    finally { setFetching(null); }
  }

  async function act(link: Link, action: 'start' | 'stop') {
    setBusy(link.id); setError(null);
    try { await api(`/instrument-links/${link.id}/${action}`, { method: 'POST' }); await load(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }

  const ours = (links ?? []).filter(l => l.role !== 'lhims_owned');
  const theirs = (links ?? []).filter(l => l.role === 'lhims_owned');

  return (
    <div>
      {standalone && (
        <PageHeader
          eyebrow="Settings"
          title="Analyser sync"
        />
      )}

      {/* Is transmission working? One strip, so the answer does not require
          opening every link in turn and reading its state — which is why
          nobody could answer it. */}
      {overview && (
        <div className="il-overview">
          <OverviewStat label="Links configured" value={overview.links} />
          <OverviewStat label="Running now" value={overview.running} tone={overview.running ? 'ok' : undefined} />
          {/* Blocked is not broken. It is the bridge deliberately staying away
              from the transmission LHIMS owns, which is the most important
              safety rule in this system working exactly as intended. */}
          {overview.blocked > 0 && <OverviewStat label="Left alone (LHIMS)" value={overview.blocked} tone="lhims" />}
          {overview.failing > 0 && <OverviewStat label="Failing" value={overview.failing} tone="crit" />}
          <OverviewStat label="Messages today" value={overview.messagesToday}
            note={overview.lastMessageAt ? `last at ${String(overview.lastMessageAt).slice(11, 16)}` : 'nothing yet today'} />
          {/* Controls waiting on the IQC bench. Only where there IS an IQC
              bench: the standalone middleware receives control runs but has no
              quality control module to accept them into, and a count pointing
              at a screen that does not exist is worse than no count. */}
          {!IS_STANDALONE_MIDDLEWARE && (
            <OverviewStat label="Controls on the bench" value={overview.controlsWaiting}
              tone={overview.controlsWaiting ? 'warn' : undefined} note="waiting to be accepted in IQC" />
          )}
          {overview.forwardPending > 0 && <OverviewStat label="Waiting for LHIMS" value={overview.forwardPending} tone="warn" />}
          {overview.forwardFailed > 0 && <OverviewStat label="LHIMS refused" value={overview.forwardFailed} tone="crit" />}
        </div>
      )}

      {/*
        * The models, above the links that use them.
        *
        * Closed by default: most days this is not the job. It is open on the
        * day an analyser arrives that is not on the list, which used to be the
        * day somebody discovered there was nothing they could do about it.
        */}
      <AnalyserModels canEdit={canEdit} />

      <div className="card">
        <div className="pp-head">
          <div>
            <h3><Cable size={16} /> Analyser links</h3>
          </div>
          <div className="il-head-actions">
            {/* Fetching exists because everything else here waits to be spoken
                to. After a night with the host switched off, this is the button. */}
            <button type="button" className="secondary" onClick={() => setShowHost(v => !v)}>
              <Wifi size={13} /> {showHost ? 'Hide the address' : 'Point an analyser here'}
            </button>
            <button type="button" className="secondary" disabled={fetching !== null} onClick={() => void fetchAll()}>
              {fetching === 'all' ? <Loader2 size={13} className="pd-spin" /> : <DownloadCloud size={13} />} Fetch now
            </button>
            {canEdit && (
              <button type="button" onClick={() => { setEditing(null); setForm({ ...EMPTY }); setShowForm(true); }}>
                <Plus size={13} /> Add a link
              </button>
            )}
          </div>
        </div>

        {error && <Notice kind="error">{error}</Notice>}
        {notice && <Notice kind="success">{notice}</Notice>}

        <div className="il-safety">
          <ShieldCheck size={15} />
          <div>
            <strong>Nothing here touches a transmission that already works.</strong>
          </div>
        </div>

        {showHost && <HostPanel host={host} links={links ?? []} />}

        {!links ? <p className="muted">Loading…</p> : (
          <>
            {ours.length === 0 && theirs.length === 0 && (
              <p className="muted">No analyser links yet.</p>
            )}

            {ours.length > 0 && (
              <ul className="il-list">
                {ours.map(link => (
                  <LinkRow key={link.id} link={link} canEdit={canEdit} busy={busy === link.id}
                    fetching={fetching === link.id}
                    onStart={() => void act(link, 'start')} onStop={() => void act(link, 'stop')}
                    onEdit={() => { setEditing(link); setForm(formFrom(link)); setShowForm(true); }}
                    onMessages={() => setOpenMessages(link)} onFiles={() => setOpenFiles(link)}
                    onFetch={() => void fetchOne(link)} onTry={() => setTrying(link)}
                    onTransmission={() => setTransmission(link)} onLive={() => setLive(link)} />
                ))}
              </ul>
            )}

            {theirs.length > 0 && (
              <>
                <h4 className="rw-subhead">Links LHIMS owns — recorded so the system stays away from them</h4>
                <ul className="il-list">
                  {theirs.map(link => (
                    <LinkRow key={link.id} link={link} canEdit={canEdit} busy={busy === link.id}
                      fetching={fetching === link.id}
                      onStart={() => void act(link, 'start')} onStop={() => void act(link, 'stop')}
                      onEdit={() => { setEditing(link); setForm(formFrom(link)); setShowForm(true); }}
                      onMessages={() => setOpenMessages(link)} onFiles={() => setOpenFiles(link)}
                      onFetch={() => void fetchOne(link)} onTry={() => setTrying(link)}
                      onTransmission={() => setTransmission(link)} onLive={() => setLive(link)} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>

      {showForm && (
        <LinkForm form={form} setForm={setForm} profiles={profiles} lhimsMaps={lhimsMaps}
          equipment={equipment} sections={sections} host={host}
          editing={Boolean(editing)} lastPeer={editing?.last_peer ?? null}
          passwordSet={Boolean(editing?.lhims_password_set)} busy={busy === 'save'} error={error}
          onSave={() => void save()} onClose={() => { setShowForm(false); setEditing(null); setError(null); }} />
      )}
      {openMessages && <MessagesDialog link={openMessages} onClose={() => setOpenMessages(null)} />}
      {openFiles && <FilesDialog link={openFiles} onClose={() => setOpenFiles(null)} />}
      {trying && <TryDialog link={trying} onClose={() => setTrying(null)} />}
      {live && <LiveTransmission linkId={live.id} canEdit={canEdit} onClose={() => { setLive(null); void load(); }} />}
      {transmission && (
        <TransmissionDialog
          link={transmission} host={host} canEdit={canEdit}
          onClose={() => setTransmission(null)}
          onSettings={() => {
            const link = transmission;
            setTransmission(null);
            setEditing(link); setForm(formFrom(link)); setShowForm(true);
          }}
          onTakeCopy={() => {
            const link = transmission;
            setTransmission(null);
            setEditing(link); setForm({ ...formFrom(link), mode: 'lhims_tap' }); setShowForm(true);
          }}
          onLive={() => { const link = transmission; setTransmission(null); setLive(link); }}
          onChanged={load} />
      )}
    </div>
  );
}

function formFrom(link: Link) {
  return {
    name: link.name,
    equipmentId: link.equipment_id ? String(link.equipment_id) : '',
    sectionId: link.section_id ? String(link.section_id) : '',
    profileKey: link.profile_key ?? '',
    role: link.role, mode: link.mode, protocol: link.protocol,
    listenHost: link.listen_host ?? '', listenPort: link.listen_port ? String(link.listen_port) : '',
    remoteHost: link.remote_host ?? '', remotePort: link.remote_port ? String(link.remote_port) : '',
    watchPath: link.watch_path ?? '',
    serialPath: link.serial_path ?? '',
    serialBaud: String(link.serial_baud ?? SERIAL_DEFAULTS.baudRate),
    serialDataBits: String(link.serial_data_bits ?? SERIAL_DEFAULTS.dataBits),
    serialStopBits: String(link.serial_stop_bits ?? SERIAL_DEFAULTS.stopBits),
    serialParity: link.serial_parity ?? SERIAL_DEFAULTS.parity,
    serialFlow: link.serial_flow ?? SERIAL_DEFAULTS.flowControl,
    pollMode: (link.poll_mode ?? 'listen') as PollMode,
    controlPatterns: (link.control_patterns ?? []).join(', '),
    closeAfterMessage: Boolean(link.close_after_message),
    forwardEnabled: Boolean(link.forward_enabled),
    forwardHost: link.forward_host ?? '', forwardPort: link.forward_port ? String(link.forward_port) : '',
    forwardTarget: link.forward_target ?? 'lhims_api',
    lhimsUrl: link.lhims_url ?? '', lhimsUsername: link.lhims_username ?? '',
    lhimsPassword: '',
    lhimsMapKey: link.lhims_map_key ?? '',
    tapPath: link.tap_path ?? '',
    fetchEnabled: Boolean(link.fetch_enabled),
    fetchIntervalSeconds: String(link.fetch_interval_seconds ?? 300),
    filePattern: link.file_pattern ?? '', archivePath: link.archive_path ?? '',
    deleteAfterRead: Boolean(link.delete_after_read),
    autoStart: Boolean(link.auto_start), notes: link.notes ?? '',
    graphsEnabled: Boolean(link.graphs_enabled), graphFolder: link.graph_folder ?? '',
  };
}

function OverviewStat({ label, value, note, tone }: {
  label: string; value: number; note?: string; tone?: 'ok' | 'warn' | 'crit' | 'lhims';
}) {
  return (
    <div className={`il-ov${tone ? ` t-${tone}` : ''}`}>
      <strong>{value}</strong>
      <span>{label}</span>
      {note && <em>{note}</em>}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   One link
   ------------------------------------------------------------------------- */
function LinkRow({ link, canEdit, busy, fetching, onStart, onStop, onEdit, onMessages, onFiles, onFetch, onTry, onTransmission, onLive }: {
  link: Link; canEdit: boolean; busy: boolean; fetching: boolean;
  onStart: () => void; onStop: () => void; onEdit: () => void;
  onMessages: () => void; onFiles: () => void; onFetch: () => void; onTry: () => void;
  onTransmission: () => void; onLive: () => void;
}) {
  // A link the bridge will never open cannot transmit, however healthy its
  // settings look. Saying it on the row itself is the difference between a
  // bench waiting all morning and a bench fixing it in a minute.
  const willNeverOpen = link.role === 'lhims_owned' && !modeIsPassive(link.mode);
  const silent = !willNeverOpen && link.message_count === 0;
  const tone = link.state === 'connected' ? 'ok'
    : link.state === 'listening' || link.state === 'following' ? 'ok'
    : link.state === 'blocked' ? 'lhims'
    : link.state === 'error' ? 'crit' : 'idle';

  return (
    <li className={`il-row t-${tone}`}>
      <span className={`il-rail ${tone}`} />
      <div className="il-main">
        <span className="il-name">
          {link.name}
          <span className={`il-state s-${link.state}`}>
            {link.state === 'connected' && <Radio size={10} />}
            {LINK_STATE_LABELS[link.state as keyof typeof LINK_STATE_LABELS] ?? link.state}
          </span>
          {link.role === 'lhims_owned' && <span className="badge">LHIMS</span>}
          {modeIsPassive(link.mode) && <span className="badge">read-only copy</span>}
          {linkForwards(link.role, link.forward_enabled) && <span className="badge">carries to LHIMS</span>}
        </span>
        <span className="il-meta">
          {link.equipment_name && <span>{link.equipment_name}</span>}
          {link.section_name && <span>{link.section_name}</span>}
          <span>{LINK_PROTOCOL_LABELS[link.protocol]?.split('(')[0].trim() ?? link.protocol}</span>
          <span>
            {/*
              * Every mode says where it is reached, in its own terms.
              *
              * A serial link fell through to the watched-folder wording and
              * printed "watches null", because it has no folder — it has a
              * cable. A link describing itself with the word "null" reads as
              * a link that is broken.
              */}
            {link.mode === 'server' ? `listening on ${link.listen_host || 'every interface'}:${link.listen_port ?? '—'}`
              : link.mode === 'client' ? `dials ${link.remote_host}:${link.remote_port}`
              : link.mode === 'serial'
                ? `${link.serial_path || 'no port set'} at ${link.serial_baud ?? 9600} `
                  + `${link.serial_data_bits ?? 8}${String(link.serial_parity ?? 'none')[0].toUpperCase()}${link.serial_stop_bits ?? 1}`
              : link.mode === 'lhims_tap' ? `reads ${link.tap_path}`
              : `watches ${link.watch_path}`}
          </span>
          {link.message_count > 0 && <span>{link.message_count} message{link.message_count === 1 ? '' : 's'}</span>}
          {link.control_count > 0 && <span>{link.control_count} control{link.control_count === 1 ? '' : 's'}</span>}
          {link.last_message_at && <span>last heard {String(link.last_message_at).slice(0, 16).replace('T', ' ')}</span>}
          {link.forward_pending > 0 && <span className="warn">{link.forward_pending} waiting to forward</span>}
          {Boolean(link.fetch_enabled) && CAN_FETCH(link.mode) && (
            <span>checked every {Math.round((link.fetch_interval_seconds ?? 300) / 60)} min</span>
          )}
          {link.last_fetch_at && <span>last looked {String(link.last_fetch_at).slice(0, 16).replace('T', ' ')}</span>}
        </span>
        {/* What the last look found, in its own words. "Nothing new in the
            folder" is an answer, and not showing it is how somebody concludes
            the button does nothing. */}
        {link.last_fetch_note && <p className="il-detail is-fetch">{link.last_fetch_note}</p>}
        {link.state_detail && <p className={`il-detail${link.state === 'error' ? ' is-error' : ''}`}>{link.state_detail}</p>}
        {willNeverOpen && (
          <p className="il-blocked">
            <AlertTriangle size={12} />
            <span>
              Nothing will arrive on this link. It is recorded as one LHIMS owns and set to bind or dial, so
              {PRODUCT} never opens it.
              {' '}<button type="button" className="pq-link" onClick={onTransmission}>See what to do</button>
            </span>
          </p>
        )}
        {silent && (
          <p className="il-detail is-quiet">
            Nothing has arrived on this link yet.
            {' '}<button type="button" className="pq-link" onClick={onTransmission}>Check why</button>
          </p>
        )}
      </div>
      <div className="il-side">
        {canEdit && (link.role !== 'lhims_owned' || modeIsPassive(link.mode)) && (
          link.running
            ? <button type="button" className="pq-link" disabled={busy} onClick={onStop}><Square size={12} /> Stop</button>
            : <button type="button" className="pq-link" disabled={busy} onClick={onStart}>
                {busy ? <Loader2 size={12} className="pd-spin" /> : <Play size={12} />} Start
              </button>
        )}
        {CAN_ASK(link) && (link.role !== 'lhims_owned' || modeIsPassive(link.mode)) && (
          <button type="button" className="pq-link" disabled={fetching} onClick={onFetch}>
            {fetching ? <Loader2 size={12} className="pd-spin" /> : <DownloadCloud size={12} />} Fetch
          </button>
        )}
        <button type="button" className="pq-link" onClick={onLive}><MonitorPlay size={12} /> Live</button>
        <button type="button" className="pq-link" onClick={onTransmission}><Activity size={12} /> Transmission</button>
        <button type="button" className="pq-link" onClick={onMessages}>Messages</button>
        {link.mode === 'file_drop' && <button type="button" className="pq-link" onClick={onFiles}><FolderOpen size={12} /> Files</button>}
        <button type="button" className="pq-link" onClick={onTry}><TestTube2 size={12} /> Try one</button>
        {canEdit && <button type="button" className="pq-link" onClick={onEdit}>Settings</button>}
      </div>
    </li>
  );
}

/* ----------------------------------------------------------------------------
   What to type into the analyser
   ----------------------------------------------------------------------------
   Setting an analyser up means walking to it and entering a host address and a
   port. Both are known here, and neither was shown, so the last step of every
   installation was somebody finding this machine's address from a command
   prompt in another room.
   ------------------------------------------------------------------------- */
function HostPanel({ host, links }: { host: HostInfo | null; links: Link[] }) {
  const listening = links.filter(l => l.mode === 'server' && l.listen_port);
  return (
    <div className="il-host">
      <div className="il-host-head"><Wifi size={14} /> <strong>Point an analyser at this machine</strong></div>
      {!host || host.addresses.length === 0 ? (
        <p className="muted">
          This host has no network address other than its own loopback, so an analyser on the bench cannot
          reach it. Connect it to the laboratory network first.
        </p>
      ) : (
        <>
          <p className="muted">
            On the analyser&rsquo;s host-communication screen, set the address to one of these and the port to the
            one on the link it should reach.
          </p>
          <ul className="il-host-addr">
            {host.addresses.map(a => (
              <li key={a.address}><code>{a.address}</code><span className="muted">{a.name}</span></li>
            ))}
          </ul>
          {listening.length > 0 && (
            <ul className="il-host-ports">
              {listening.map(l => (
                <li key={l.id}><strong>{l.name}</strong><code>port {l.listen_port}</code></li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   Is it transmitting, and if not, why not
   ----------------------------------------------------------------------------
   One place that answers the question people actually arrive with. A checklist
   that names what is left to do rather than a status word; a port test that
   separates "the port is not open" from "the analyser is not sending"; and the
   messages arriving, watched live, because seeing a transmission land settles
   the question better than any label.
   ------------------------------------------------------------------------- */
function TransmissionDialog({ link, host, canEdit, onClose, onSettings, onTakeCopy, onLive, onChanged }: {
  link: Link; host: HostInfo | null; canEdit: boolean;
  onClose: () => void; onSettings: () => void; onTakeCopy: () => void; onLive: () => void; onChanged: () => void;
}) {
  const [checks, setChecks] = useState<Checks | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; note: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, a] = await Promise.all([
        api<Checks>(`/instrument-links/${link.id}/checks`),
        api<Activity>(`/instrument-links/${link.id}/activity`),
      ]);
      setChecks(c); setActivity(a); setProblem(null);
    } catch (e) { setProblem(errorText(e)); }
  }, [link.id]);

  useEffect(() => { void load(); }, [load]);
  // Watched live, so a transmission arriving while somebody is looking at this
  // screen appears on it. That is the answer to "is it working", not a label.
  useEffect(() => {
    const timer = setInterval(() => { void load(); }, 5_000);
    return () => clearInterval(timer);
  }, [load]);

  const willNeverOpen = link.role === 'lhims_owned' && !modeIsPassive(link.mode);

  async function selfTest() {
    setTesting(true); setTest(null);
    try { setTest(await api<{ ok: boolean; note: string }>(`/instrument-links/${link.id}/self-test`, { method: 'POST' })); }
    catch (e) { setProblem(errorText(e)); }
    finally { setTesting(false); onChanged(); }
  }

  return (
    <div className="ls-modal-back" onClick={onClose}>
      <div className="ls-modal is-wide" onClick={e => e.stopPropagation()}>
        <header>
          <h4><Activity size={15} /> {link.name} — transmission</h4>
          <button type="button" className="pq-link" onClick={onClose}><X size={14} /></button>
        </header>

        {problem && <Notice kind="error">{problem}</Notice>}

        {/* The verdict, in one line, before any detail. */}
        {checks && (
          <div className={`il-verdict ${checks.transmitting ? 'ok' : willNeverOpen ? 'crit' : 'todo'}`}>
            {checks.transmitting ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
            <div>
              <strong>
                {checks.transmitting
                  ? 'This analyser is transmitting.'
                  : willNeverOpen
                    ? 'Nothing will ever arrive on this link as it stands.'
                    : `${checks.outstanding} thing${checks.outstanding === 1 ? '' : 's'} left before this transmits.`}
              </strong>
              <span>
                {checks.counts.total > 0
                  ? `${checks.counts.total} message(s) received — ${checks.counts.controls} control run(s), ${checks.counts.patients} patient result(s).`
                  : 'Nothing has arrived here yet.'}
              </span>
            </div>
            {willNeverOpen && canEdit && (
              <button type="button" onClick={onTakeCopy}>Take a copy instead</button>
            )}
          </div>
        )}

        {/* The checklist. Each line says what it found and what to change. */}
        {!checks ? <p className="muted"><Loader2 size={13} className="pd-spin" /> Looking…</p> : (
          <ul className="il-checks">
            {checks.checks.map(check => (
              <li key={check.key} className={`s-${check.status}`}>
                <span className="il-check-mark">
                  {check.status === 'ok' ? <CheckCircle2 size={13} />
                    : check.status === 'info' ? <CircleDot size={13} />
                    : <AlertTriangle size={13} />}
                </span>
                <div>
                  <strong>{check.label}</strong>
                  <p>{check.detail}</p>
                  {check.fix && <p className="il-check-fix">{check.fix}</p>}
                </div>
              </li>
            ))}
          </ul>
        )}

        {/* The address, right where somebody is about to walk to the analyser. */}
        {link.mode === 'server' && host && host.addresses.length > 0 && (
          <div className="il-host inline">
            <div className="il-host-head"><Wifi size={13} /> <strong>On the analyser, set</strong></div>
            <ul className="il-host-addr">
              {host.addresses.map(a => <li key={a.address}><code>{a.address}</code><span className="muted">{a.name}</span></li>)}
              <li><code>port {link.listen_port ?? '—'}</code><span className="muted">this link</span></li>
            </ul>
          </div>
        )}

        <div className="il-trans-acts">
          {/* The checklist says what is left to do; this says whether it is
              happening. Somebody standing at the analyser wants the second one. */}
          <button type="button" className="secondary" onClick={onLive}>
            <MonitorPlay size={13} /> Watch it live
          </button>
          <button type="button" className="secondary" disabled={testing} onClick={() => void selfTest()}>
            {testing ? <Loader2 size={13} className="pd-spin" /> : <Plug size={13} />} Test the connection
          </button>
          {canEdit && <button type="button" className="secondary" onClick={onSettings}>Open its settings</button>}
          <button type="button" className="secondary" onClick={() => void load()}>Refresh</button>
        </div>
        {test && <Notice kind={test.ok ? 'success' : 'error'}>{test.note}</Notice>}

        {/* Watching it arrive. */}
        <h5 className="il-sub">What has arrived</h5>
        {!activity ? <p className="muted">…</p> : (
          <>
            <div className="il-kinds">
              <span className="k-control">{activity.byKind.control ?? 0} control</span>
              <span className="k-patient">{activity.byKind.patient ?? 0} patient</span>
              <span className="k-unknown">{activity.byKind.unknown ?? 0} unreadable</span>
              <span className="muted">{activity.today} today</span>
            </div>
            {activity.recent.length === 0 ? (
              <p className="muted">Nothing yet. This list fills itself while it is open.</p>
            ) : (
              <ul className="il-stream">
                {activity.recent.map(row => (
                  <li key={row.id} className={`k-${row.kind}`}>
                    <span className="il-stream-time">{String(row.received_at).slice(11, 19)}</span>
                    <span className={`badge ${row.kind === 'control' ? 'done' : row.kind === 'unknown' ? 'warning' : ''}`}>{row.kind}</span>
                    <strong>{row.sample_id || '(no sample id)'}</strong>
                    <span className="muted">
                      {row.result_count} result{row.result_count === 1 ? '' : 's'}
                      {row.lot_number ? ` · lot ${row.lot_number}` : ''}
                    </span>
                    {row.forward_status === 'failed' && <span className="badge failed">{row.forward_error || 'refused'}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <div className="pr-btns"><button type="button" className="secondary" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

/**
 * One short explanation, folded away until somebody wants it.
 *
 * The form was right about what it had to say and wrong about when. Every
 * field carried its full reasoning as a paragraph, so setting an analyser up
 * meant reading four hundred words to fill in six boxes — and the sentence
 * that actually mattered was buried among the ones that did not. Nothing is
 * dropped; it is one line, and the rest opens on a click.
 */
function Why({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="lf-why">
      <summary>{summary}</summary>
      <div>{children}</div>
    </details>
  );
}

function Section({ step, title, children }: { step: number; title: string; children: ReactNode }) {
  return (
    <section className="lf-section">
      <h5><span className="lf-step">{step}</span> {title}</h5>
      {children}
    </section>
  );
}

/* ----------------------------------------------------------------------------
   Adding or changing a link
   ----------------------------------------------------------------------------
   Grouped the way the job is actually done: say what the machine is, say how
   it is reached, say how a control is recognised, and only then the things
   most links never touch. Every field the form had is still here — what
   changed is that the reading is optional and the order matches the walk to
   the analyser.
   ------------------------------------------------------------------------- */
function LinkForm({ form, setForm, profiles, lhimsMaps, equipment, sections, editing, lastPeer, passwordSet, busy, host, error, onSave, onClose }: {
  form: typeof EMPTY; setForm: (fn: (f: typeof EMPTY) => typeof EMPTY) => void;
  profiles: Profile[]; lhimsMaps: LhimsMap[];
  equipment: Array<{ id: number; name: string }>; sections: Array<{ id: number; name: string }>;
  editing: boolean; lastPeer: string | null; passwordSet: boolean; busy: boolean; host: HostInfo | null;
  /** Why the last attempt to save was refused, shown beside the button that tried. */
  error: string | null;
  onSave: () => void; onClose: () => void;
}) {
  const set = <K extends keyof typeof EMPTY>(key: K, value: (typeof EMPTY)[K]) => setForm(f => ({ ...f, [key]: value }));
  const profile = profiles.find(p => p.key === form.profileKey);
  const lhimsOwned = form.role === 'lhims_owned';
  const sharesForward = form.role === 'shared_forward';
  // The one combination the bridge refuses to open. Saying it here, beside the
  // two fields that cause it, is the difference between a link that works and
  // a morning spent wondering why nothing arrives.
  const willNeverOpen = lhimsOwned && !modeIsPassive(form.mode);

  // What the pictures folder was found to hold, when somebody asked.
  const [graphCheck, setGraphCheck] = useState<GraphFolderCheck | 'busy' | null>(null);
  async function checkGraphFolder() {
    setGraphCheck('busy');
    try {
      setGraphCheck(await api<GraphFolderCheck>('/instrument-links/graph-folder/check', {
        method: 'POST', body: JSON.stringify({ folder: form.graphFolder.trim() }),
      }));
    } catch (e) {
      setGraphCheck({ ok: false, note: errorText(e), pictures: 0, newest: null });
    }
  }

  return (
    <div className="ls-modal-back" onClick={onClose}>
      <div className="ls-modal is-wide lf" onClick={e => e.stopPropagation()}>
        <header>
          <h4><Cable size={15} /> {editing ? 'Change this link' : 'Add an analyser link'}</h4>
          <button type="button" className="pq-link" onClick={onClose}><X size={14} /></button>
        </header>

        {/* 1 — which machine */}
        <Section step={1} title="Which analyser">
          <div className="lf-grid">
            <label className="lf-wide"><span>What to call it</span>
              <TextField value={form.name} onValue={v => set('name', v)} autoFocus
                placeholder="Haematology 2 — Sysmex XN-330" /></label>
            {/*
              * The equipment register and the laboratory's units, where there
              * are any.
              *
              * TransLis is the middleware on its own: it keeps no equipment
              * register and has no units, and it serves neither route. Both
              * boxes could therefore never hold anything but their own
              * placeholder, and a permanently empty picker reads as a list
              * that failed to load rather than one that does not apply here.
              */}
            {!IS_STANDALONE_MIDDLEWARE && (
              <>
                <label><span>The instrument</span>
                  <select value={form.equipmentId} onChange={e => set('equipmentId', e.target.value)}>
                    <option value="">Not linked to a registered instrument</option>
                    {equipment.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
                <label><span>Unit</span>
                  <select value={form.sectionId} onChange={e => set('sectionId', e.target.value)}>
                    <option value="">—</option>
                    {sections.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              </>
            )}
            {/*
              * Grouped, because the list now holds three different kinds of
              * thing. The standard sets are what "not listed" used to mean,
              * and they are a real choice rather than an absence of one: each
              * loads every parameter this system knows for that discipline,
              * which is the difference between a mapping screen somebody can
              * work with and the empty one this replaced.
              */}
            <label className="lf-wide"><span>Model</span>
              <select value={form.profileKey} onChange={e => {
                const next = profiles.find(p => p.key === e.target.value);
                setForm(f => ({ ...f, profileKey: e.target.value, protocol: (next?.protocol as LinkProtocol) ?? f.protocol }));
              }}>
                <option value="">Not chosen — nothing will be understood</option>
                <optgroup label="Analysers this system knows">
                  {profiles.filter(p => (p.origin ?? 'builtin') === 'builtin' && !p.key.startsWith('generic_'))
                    .map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                </optgroup>
                {profiles.some(p => p.origin === 'custom') && (
                  <optgroup label="Models this laboratory added">
                    {profiles.filter(p => p.origin === 'custom')
                      .map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                  </optgroup>
                )}
                <optgroup label="Not on the list — start from a standard set">
                  {profiles.filter(p => p.key.startsWith('generic_'))
                    .map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                </optgroup>
              </select>
            </label>
          </div>
          {profile ? (
            <p className="lf-hint">
              <Check size={12} /> {profile.analyteCount} parameters already mapped for this model.
              {profile.key.startsWith('generic_')
                ? ' They are the standard set for this discipline, editable on this link and, for every future '
                  + 'link, under Analyser models above.'
                : null}
              {profile.notes ? <Why summary="What this model needs">{withProduct(profile.notes, PRODUCT)}</Why> : null}
            </p>
          ) : (
            <p className="lf-hint">
              <AlertTriangle size={12} /> Nothing this analyser sends will be understood until a model is chosen.
              If it is not on the list, take the standard set for its discipline — it starts with every parameter
              this system knows for that work.
            </p>
          )}
        </Section>

        {/* 2 — how it is reached. The safety-critical pair, side by side. */}
        <Section step={2} title="How it connects">
          <div className="lf-grid">
            <label className="lf-wide"><span>What this link is for</span>
              <select value={form.role} onChange={e => set('role', e.target.value as LinkRole)}>
                {LINK_ROLES.map(r => <option key={r} value={r}>{withProduct(LINK_ROLE_LABELS[r], PRODUCT)}</option>)}
              </select>
            </label>
            <label><span>How it is reached</span>
              <select value={form.mode} onChange={e => set('mode', e.target.value as LinkMode)}>
                {LINK_MODES.map(m => <option key={m} value={m}>{withProduct(LINK_MODE_LABELS[m], PRODUCT)}</option>)}
              </select>
            </label>
            <label><span>What it speaks</span>
              <select value={form.protocol} onChange={e => set('protocol', e.target.value as LinkProtocol)}>
                {LINK_PROTOCOLS.map(p => <option key={p} value={p}>{LINK_PROTOCOL_LABELS[p]}</option>)}
              </select>
            </label>
          </div>

          {/*
            * Which way round the conversation goes. Only the BT1500 can work
            * both ways, and only it has no interface of its own to make the
            * answer obvious, so the question is asked exactly where that is
            * the case rather than on every link.
            */}
          {form.protocol === 'bt1500' && (
            <>
              <label className="lf-full"><span>How results arrive</span>
                <select value={form.pollMode} onChange={e => set('pollMode', e.target.value as PollMode)}>
                  {POLL_MODES.map(m => (
                    <option key={m} value={m}>{withProduct(POLL_MODE_LABELS[m], PRODUCT)}</option>
                  ))}
                </select>
              </label>
              <p className="lf-hint">{withProduct(POLL_MODE_HINTS[form.pollMode], PRODUCT)}</p>
            </>
          )}

          {willNeverOpen ? (
            <p className="lf-alert">
              <AlertTriangle size={13} />
              <span>
                Nothing will arrive on this link. {PRODUCT} never binds or dials a link LHIMS owns.
                {' '}<button type="button" className="pq-link" onClick={() => set('mode', 'lhims_tap')}>
                  Follow its log instead
                </button> — that reads a file and touches nothing.
              </span>
            </p>
          ) : (
            <Why summary="What these three choices mean">
              <p><strong>{withProduct(LINK_ROLE_LABELS[form.role], PRODUCT)}</strong> — {withProduct(LINK_ROLE_HINTS[form.role], PRODUCT)}</p>
              <p><strong>{withProduct(LINK_MODE_LABELS[form.mode], PRODUCT)}</strong> — {withProduct(LINK_MODE_HINTS[form.mode], PRODUCT)}</p>
              <p><strong>{LINK_PROTOCOL_LABELS[form.protocol]}</strong> — {LINK_PROTOCOL_HINTS[form.protocol]}</p>
            </Why>
          )}

          {form.mode === 'server' && (
            <>
              <div className="lf-grid">
                <label><span>Port the analyser sends to</span>
                  <NumberField min={1} max={65535} value={form.listenPort ? Number(form.listenPort) : null}
                    onValue={n => set('listenPort', n ? String(n) : '')} />
                </label>
                <label><span>Bind to (optional)</span>
                  <TextField value={form.listenHost} onValue={v => set('listenHost', v)} placeholder="every interface" /></label>
              </div>
              {/* The address to walk over and type in, right where it is needed. */}
              {host && host.addresses.length > 0 && (
                <p className="lf-hint">
                  On the analyser, set the host to <code>{host.addresses[0].address}</code>
                  {form.listenPort ? <> and the port to <code>{form.listenPort}</code></> : null}.
                  {/*
                    * An analyser on the bench reaches this computer over the hospital
                    * network and nothing else. Where the only address on offer is a
                    * remote-access one, saying so beats letting somebody type it in
                    * and wait for a transmission that cannot arrive.
                    */}
                  {host.addresses[0].kind === 'remote' && (
                    <> This is a remote-access address; an analyser on the bench cannot reach it. Connect this
                    computer to the hospital network, then read the address again.</>
                  )}
                  {host.addresses.length > 1 && (
                    <Why summary="This machine has other addresses">
                      {host.addresses.map(a => (
                        <div key={a.address}><code>{a.address}</code> — {a.name}{a.note ? ` · ${a.note}` : ''}</div>
                      ))}
                    </Why>
                  )}
                </p>
              )}
              {/*
                * What to do with the connection once a result is in. The two
                * kinds of analyser want opposite things, and nothing in a
                * transmission says which kind this one is.
                */}
              <label className="lf-full"><span>After each transmission</span>
                <select value={form.closeAfterMessage ? 'close' : 'hold'}
                  onChange={e => set('closeAfterMessage', e.target.value === 'close')}>
                  <option value="hold">{AFTER_TRANSMISSION_LABELS.hold}</option>
                  <option value="close">{AFTER_TRANSMISSION_LABELS.close}</option>
                </select>
              </label>
              <p className="lf-hint">
                {withProduct(form.closeAfterMessage ? AFTER_TRANSMISSION_HINTS.close : AFTER_TRANSMISSION_HINTS.hold, PRODUCT)}
              </p>
            </>
          )}
          {form.mode === 'serial' && <SerialFields form={form} set={set} />}
          {form.mode === 'client' && (
            <>
              <div className="lf-grid">
                <label><span>Analyser address</span>
                  <TextField value={form.remoteHost} onValue={v => set('remoteHost', v)} placeholder="10.10.0.9" /></label>
                <label><span>Port the analyser listens on</span>
                  <NumberField min={1} max={65535} value={form.remotePort ? Number(form.remotePort) : null}
                    onValue={n => set('remotePort', n ? String(n) : '')} />
                </label>
              </div>
              {/*
                * The two mistakes this mode invites, both of which produce the
                * same bare "connection refused" and neither of which is the
                * analyser's fault. Said here rather than in a log afterwards.
                */}
              <p className="lf-hint">
                This dials the analyser, so the analyser has to be LISTENING on that port. Most analysers that
                transmit do the dialling themselves and listen on nothing at all — for those, use
                &ldquo;{withProduct(LINK_MODE_LABELS.server, PRODUCT)}&rdquo; instead.
                {lastPeer && (
                  <> This one last transmitted to {PRODUCT} from <code>{String(lastPeer).replace(/^::ffff:/, '').replace(/:\d+$/, '')}</code>,
                  which is where it is, though not necessarily a port it accepts connections on.</>
                )}
              </p>
              {form.remotePort && form.listenPort && form.remotePort === form.listenPort && (
                <p className="lf-hint warn">
                  Port {form.remotePort} is the port {PRODUCT} itself listens on for this link, not a port on the
                  analyser. Dialling it reaches nothing.
                </p>
              )}
            </>
          )}
          {form.mode === 'file_drop' && (
            <>
              <label className="lf-full"><span>Folder to watch</span>
                <TextField value={form.watchPath} onValue={v => set('watchPath', v)}
                  placeholder="\\\\ANALYSER-PC\\Output Worklist" /></label>
              {/*
                * Said here, while it is still being typed, because afterwards it
                * is invisible: the folder genuinely does not exist on this host,
                * so every message downstream is "not found" and the laboratory
                * checks a spelling that was right all along. The path is read
                * off the analyser's own Explorer window, and a drive letter
                * there means the analyser's disk, not this one.
                */}
              {localDrivePath(form.watchPath) && (
                <p className="lf-hint warn">
                  <AlertTriangle size={13} /> A drive letter means the disk in <strong>this</strong> computer — the
                  one {PRODUCT} runs on. If the analyser&rsquo;s software is on another computer, share that folder
                  and enter it as <code>{suggestShare(form.watchPath)}</code> instead: the computer&rsquo;s name,
                  then the share name.
                </p>
              )}
              <div className="lf-grid">
                <label><span>Which files (optional)</span>
                  <TextField value={form.filePattern} onValue={v => set('filePattern', v)} placeholder="*.astm, *.txt" /></label>
                <label><span>Move read files to (optional)</span>
                  <TextField value={form.archivePath} onValue={v => set('archivePath', v)}
                    placeholder="leave empty" /></label>
              </div>
              <Why summary="About the folder">
                <p>
                  Left blank, every file in the folder is read — usually right, since a folder an analyser
                  exports into holds nothing else.
                </p>
                <label className="ls-check">
                  <input type="checkbox" checked={form.deleteAfterRead} disabled={Boolean(form.archivePath)}
                    onChange={e => set('deleteAfterRead', e.target.checked)} />
                  <span>
                    Delete each file once it has been read
                    <em>
                      {' '}— leave this off unless the folder must stay empty. The export is your own record of
                      what the analyser sent, and it is worth keeping. Moving files aside is the safer way to
                      keep the folder clear.
                    </em>
                  </span>
                </label>
              </Why>
            </>
          )}
          {form.mode === 'lhims_tap' && (
            <>
              <label className="lf-full"><span>Path to the LHIMS client&rsquo;s {LHIMS_TAP_FILENAME}</span>
                <TextField value={form.tapPath} onValue={v => set('tapPath', v)}
                  placeholder={`\\\\HAEM-PC\\LHIMS CLIENT\\${LHIMS_TAP_FILENAME}`} /></label>
              <Why summary="How to switch that log on">
                <ol className="lf-steps">{LHIMS_TAP_SETUP_STEPS.map((step, i) => <li key={i}>{withProduct(step, PRODUCT)}</li>)}</ol>
              </Why>
            </>
          )}
        </Section>

        {/* 3 — telling a control from a patient */}
        <Section step={3} title="Recognising a control">
          <label className="lf-full"><span>Sample identifiers that mean &ldquo;this is a control&rdquo;</span>
            <TextField value={form.controlPatterns} onValue={v => set('controlPatterns', v)} />
          </label>
          <Why summary="How the match is made">
            Separated by commas. A message is treated as a control only when its sample identifier actually says
            so — a patient sample numbered SC2024-QC-0031 is not swept into the QC record because three of its
            characters spell QC.
          </Why>
        </Section>

        {/* 4 — the settings most links never touch */}
        <Section step={4} title="Options">
          <label className="ls-check">
            <input type="checkbox" checked={form.autoStart} onChange={e => set('autoStart', e.target.checked)} />
            <span>Start this link automatically when the host starts</span>
          </label>

          {CAN_FETCH(form.mode) && (
            <>
              <label className="ls-check">
                <input type="checkbox" checked={form.fetchEnabled} onChange={e => set('fetchEnabled', e.target.checked)} />
                <span>
                  Look for new results on a schedule
                  <em> — catches up after the host has been switched off, and picks up files that were already there.</em>
                </span>
              </label>
              {form.fetchEnabled && (
                <div className="lf-grid">
                  <label><span>How often to look (seconds)</span>
                    <NumberField min={30} max={86400} value={Number(form.fetchIntervalSeconds) || 300}
                      onValue={n => set('fetchIntervalSeconds', String(n ?? 300))} />
                  </label>
                </div>
              )}
              {form.fetchEnabled && (
                <Why summary="Choosing an interval">
                  Five minutes suits most folders. A share polled harder than it needs starts refusing
                  connections, so choose the slowest interval the bench can live with.
                </Why>
              )}
            </>
          )}

          {/*
            * Carrying results onward belongs to the role that says so. Offering
            * the choice under every role is how a link ends up describing
            * itself as transmitting to nothing else while it quietly delivers
            * to LHIMS.
            */}
          {sharesForward ? (
            <label className="ls-check">
              <input type="checkbox" checked={form.forwardEnabled}
                onChange={e => set('forwardEnabled', e.target.checked)} />
              <span>
                Also carry this analyser&rsquo;s patient results into LHIMS
                <em> — only for an analyser LHIMS is not already receiving. Control runs are never sent.</em>
              </span>
            </label>
          ) : (
            <p className="ls-note">
              This link carries its results to {PRODUCT} and nowhere else.
              {lhimsOwned
                ? ' A link LHIMS already receives is never delivered back into LHIMS; two copies of one result is worse than none.'
                : ` To pass a copy on to LHIMS as well, set what this link is for to “${withProduct(LINK_ROLE_LABELS.shared_forward, PRODUCT)}”.`}
            </p>
          )}
          {form.forwardEnabled && (
            <>
              <div className="lf-grid">
                <label className="lf-wide"><span>How to deliver</span>
                  <select value={form.forwardTarget} onChange={e => set('forwardTarget', e.target.value)}>
                    <option value="lhims_api">Post each result to the LHIMS API, as the middleware does</option>
                    <option value="tcp">Hand the raw transmission to another program</option>
                  </select>
                </label>
              </div>
              {form.forwardTarget === 'lhims_api' ? (
                <>
                  <div className="lf-grid">
                    <label><span>LHIMS address</span>
                      <TextField value={form.lhimsUrl} onValue={v => set('lhimsUrl', v)}
                        placeholder="http://10.10.0.5/lhims/" /></label>
                    <label><span>Username</span>
                      <TextField value={form.lhimsUsername} onValue={v => set('lhimsUsername', v)} /></label>
                    <label><span>Password</span>
                      <input type="password" value={form.lhimsPassword} autoComplete="new-password"
                        placeholder={passwordSet ? 'unchanged' : ''}
                        onChange={e => set('lhimsPassword', e.target.value)} />
                    </label>
                    <label className="lf-wide"><span>What LHIMS calls each parameter</span>
                      <select value={form.lhimsMapKey} onChange={e => set('lhimsMapKey', e.target.value)}>
                        <option value="">Choose the analyser&rsquo;s LHIMS map…</option>
                        {lhimsMaps.map(m => (
                          <option key={m.key} value={m.key}>{m.label} — {m.measureCount} parameters</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <Why summary="About the parameter map">
                    These are the measure ids from your own LHIMS client configuration files, so a result lands
                    in the same LHIMS field the middleware would have put it in. A parameter with no id is not
                    sent — it is listed for you instead, because LHIMS storing a value under the wrong id is
                    worse than not storing it. Use &ldquo;Try one&rdquo; to see exactly which would go and which
                    would not.
                  </Why>
                </>
              ) : (
                <div className="lf-grid">
                  <label><span>Address</span>
                    <TextField value={form.forwardHost} onValue={v => set('forwardHost', v)} placeholder="10.10.0.5" /></label>
                  <label><span>Port</span>
                    <NumberField min={1} max={65535} value={form.forwardPort ? Number(form.forwardPort) : null}
                      onValue={n => set('forwardPort', n ? String(n) : '')} />
                  </label>
                </div>
              )}
            </>
          )}
        </Section>

        {/* 5 — graphs */}
        <Section step={5} title="Graphs">
          <label className="ls-check">
            <input type="checkbox" checked={form.graphsEnabled}
              onChange={e => { set('graphsEnabled', e.target.checked); setGraphCheck(null); }} />
            <span>
              Keep the graphs this analyser sends
              <em> — scattergrams and distribution curves, printed on the reports of tests whose graphs are switched on.</em>
            </span>
          </label>
          {form.graphsEnabled && (
            <>
              <div className="lf-full">
                <span id="lf-graph-folder">Folder the analyser saves its graphs in</span>
                <div className="lf-inline">
                  <TextField value={form.graphFolder} onValue={v => { set('graphFolder', v); setGraphCheck(null); }}
                    aria-labelledby="lf-graph-folder" placeholder={'\\\\HAEM-PC\\Graphs'} />
                  <button type="button" className="secondary" disabled={!form.graphFolder.trim() || graphCheck === 'busy'}
                    onClick={() => void checkGraphFolder()}>
                    {graphCheck === 'busy' ? <Loader2 size={13} className="pd-spin" /> : <FolderOpen size={13} />} Check
                  </button>
                </div>
              </div>
              {graphCheck && graphCheck !== 'busy' && (
                <p className={`lf-hint lf-graph-check${graphCheck.ok && graphCheck.pictures ? '' : ' warn'}`}>
                  {graphCheck.ok && graphCheck.pictures ? <Check size={12} /> : <AlertTriangle size={12} />}
                  {' '}{graphCheck.note}{graphCheck.fix ? ` ${graphCheck.fix}` : ''}
                </p>
              )}
              {localDrivePath(form.graphFolder) && (
                <p className="lf-hint lf-graph-check warn">
                  <AlertTriangle size={12} /> A drive letter means the disk in <strong>this</strong> computer. If the
                  analyser saves its graphs on another computer, share that folder and enter it as{' '}
                  <code>{suggestShare(form.graphFolder)}</code>.
                </p>
              )}
              <Why summary="About graphs">
                The analyser names each graph and the picture file it saved for it. {PRODUCT} reads that file from
                the folder above, as this computer reaches it, and keeps the picture with the result. An analyser
                that sends its pictures inside the message needs no folder.
              </Why>
            </>
          )}
        </Section>

        {/*
          * A refusal, where the person who caused it is looking.
          *
          * This was reported on the page BEHIND this dialog. The dialog stays
          * open when a save is refused, so the message was drawn underneath
          * it and the button appeared to do nothing at all — which is how a
          * link that the server rejected for a missing serial port reads as a
          * screen that simply ignores the Save button.
          */}
        {error && <Notice kind="error">{error}</Notice>}

        <div className="pr-btns">
          <button type="button" disabled={busy || !form.name.trim()} onClick={onSave}>
            {busy ? <Loader2 size={14} className="pd-spin" /> : <Check size={14} />} {editing ? 'Save and restart' : 'Add it'}
          </button>
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------
   What the analyser has said
   ------------------------------------------------------------------------- */
function MessagesDialog({ link, onClose }: { link: Link; onClose: () => void }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  // Control runs, patient results and messages nothing could be read out of are
  // three different questions asked of the same list. Patient results in
  // particular were buried: they are what a previously run sample is enrolled
  // from, so they have to be findable.
  const [kind, setKind] = useState<'' | 'control' | 'patient' | 'unknown'>('');

  useEffect(() => {
    setRows(null);
    void (async () => {
      try { setRows(await api<any[]>(`/instrument-links/${link.id}/messages${kind ? `?kind=${kind}` : ''}`)); }
      catch { setRows([]); }
    })();
  }, [link.id, kind]);

  return (
    <div className="ls-modal-back" onClick={onClose}>
      <div className="ls-modal is-wide" onClick={e => e.stopPropagation()}>
        <header>
          <h4>{link.name} — what it has sent</h4>
          <button type="button" className="pq-link" onClick={onClose}><X size={14} /></button>
        </header>
        <p className="iqc-modal-lead">
          Everything received, verbatim, whether or not it could be understood — a message nobody could map is
          exactly what is needed in order to map it.
        </p>
        <div className="tabs inline">
          {([['', 'Everything'], ['control', 'Control runs'], ['patient', 'Patient results'], ['unknown', 'Unreadable']] as const)
            .map(([key, label]) => (
              <button key={key} type="button" className={kind === key ? 'active' : ''} onClick={() => setKind(key)}>{label}</button>
            ))}
        </div>
        {!rows ? <p className="muted">Loading…</p> : rows.length === 0 ? (
          <p className="muted">Nothing yet.</p>
        ) : (
          <ul className="il-messages">
            {rows.map(row => (
              <li key={row.id}>
                <div className="il-msg-head" onClick={() => setExpanded(expanded === row.id ? null : row.id)}>
                  <span className={`badge ${row.kind === 'control' ? 'done' : row.kind === 'unknown' ? 'warning' : ''}`}>{row.kind}</span>
                  <strong>{row.sample_id || '(no sample id)'}</strong>
                  <span className="muted">
                    {row.result_count} result{row.result_count === 1 ? '' : 's'}
                    {row.lot_number ? ` · lot ${row.lot_number}` : ''}
                    {' · '}{String(row.received_at).slice(0, 16).replace('T', ' ')}
                    {row.forward_status !== 'not_required' ? ` · forward ${row.forward_status}` : ''}
                  </span>
                </div>
                {expanded === row.id && (
                  <div className="il-msg-body">
                    {row.parsed_values?.length > 0 && (
                      <table className="iqc-sheet">
                        <thead><tr><th>Analyser code</th><th>Read as</th><th>Value</th><th>Unit</th><th>Flag</th></tr></thead>
                        <tbody>
                          {row.parsed_values.map((v: any, i: number) => (
                            <tr key={i}>
                              <td>{v.code}</td>
                              <td className={v.analyte === v.code ? 'u' : ''}>{v.analyte}</td>
                              <td>{v.value}</td><td className="u">{v.unit ?? ''}</td><td className="u">{v.flag ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    <pre className="il-raw">{row.raw_message}</pre>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="pr-btns"><button type="button" className="secondary" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------
   Proving a mapping before trusting it
   ------------------------------------------------------------------------- */
function TryDialog({ link, onClose }: { link: Link; onClose: () => void }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<any>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <div className="ls-modal-back" onClick={onClose}>
      <div className="ls-modal is-wide" onClick={e => e.stopPropagation()}>
        <header>
          <h4><TestTube2 size={15} /> Try a transmission on {link.name}</h4>
          <button type="button" className="pq-link" onClick={onClose}><X size={14} /></button>
        </header>
        <p className="iqc-modal-lead">
          Paste a transmission this analyser actually produced and see exactly what {PRODUCT} would make of it —
          which analytes, and whether it would be treated as a control. Nothing is recorded; this answers a
          question rather than making an entry.
        </p>
        <TextField as="textarea" rows={8} className="iqc-paste" value={text} onValue={setText}
          placeholder={'H|\\^&|||XN-550^1.0|||||||P|1|20260829103000\nO|1|QC2||^^^^FBC|R||20260829102800|||||||||||||||||F\nR|1|^^^HGB|13.4|g/dL||N||F\nL|1|N'} />
        {problem && <Notice kind="error">{problem}</Notice>}
        {result && (
          <div className="il-try-result">
            {result.messages.map((message: any, index: number) => (
              <div key={index}>
                <p>
                  <strong>{message.sampleId || '(no sample id)'}</strong>
                  {' — would be treated as '}
                  <span className={`badge ${message.wouldBeTreatedAs === 'control' ? 'done' : 'warning'}`}>{message.wouldBeTreatedAs}</span>
                  {message.instrument ? ` · ${message.instrument}` : ''}
                </p>
                <table className="iqc-sheet">
                  <thead><tr><th>Analyser code</th><th>Read as</th><th>Value</th><th>Unit</th></tr></thead>
                  <tbody>
                    {message.results.map((r: any, i: number) => (
                      <tr key={i}>
                        <td>{r.code}</td>
                        <td className={r.mapped ? '' : 'u'}>{r.analyte}{!r.mapped && ' (not mapped)'}</td>
                        <td>{r.value}</td><td className="u">{r.unit ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            {result.messages.length === 0 && <p className="muted">Nothing in that could be read as {result.protocol}.</p>}
          </div>
        )}
        <div className="pr-btns">
          <button type="button" disabled={busy || !text.trim()} onClick={async () => {
            setBusy(true); setProblem(null);
            try { setResult(await api(`/instrument-links/${link.id}/simulate`, { method: 'POST', body: JSON.stringify({ text }) })); }
            catch (e) { setProblem(errorText(e)); setResult(null); }
            finally { setBusy(false); }
          }}>
            {busy ? <Loader2 size={14} className="pd-spin" /> : <TestTube2 size={14} />} Try it
          </button>
          <button type="button" className="secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

export { Trash2 as RetireLinkIcon };


/* ----------------------------------------------------------------------------
   Which files this link has read
   ----------------------------------------------------------------------------
   The record that makes a folder sweep safe, shown rather than only kept. A
   file that was read, when, and how many messages came out of it — so "the
   analyser definitely exported that run" is settled here instead of argued
   about, and a file that was read but held nothing is visible as such rather
   than looking like it was missed.
   ------------------------------------------------------------------------- */
function FilesDialog({ link, onClose }: { link: Link; onClose: () => void }) {
  const [rows, setRows] = useState<Array<Record<string, any>> | null>(null);

  useEffect(() => {
    void (async () => {
      try { setRows(await api<Array<Record<string, any>>>(`/instrument-links/${link.id}/files`)); }
      catch { setRows([]); }
    })();
  }, [link.id]);

  return (
    <div className="ls-modal-back" onClick={onClose}>
      <div className="ls-modal is-wide" onClick={e => e.stopPropagation()}>
        <header>
          <h4><FolderOpen size={15} /> Files read — {link.name}</h4>
          <button type="button" className="pq-link" onClick={onClose}><X size={14} /></button>
        </header>
        <p className="iqc-panel-lead">
          Watching <code>{link.watch_path}</code>. A file is remembered by its name, its size and its own
          modification time, so looking again picks up what was missed without reading yesterday&rsquo;s results a
          second time — re-reading a control run would put a point on a Levey-Jennings chart that never happened.
        </p>
        {!rows ? <p className="muted"><Loader2 size={13} className="pd-spin" /> Loading…</p>
          : rows.length === 0 ? (
            <p className="muted">
              Nothing read from this folder yet. Press <strong>Fetch</strong> on the link to look now — files
              already sitting in the folder are picked up, not just ones that arrive from here on.
            </p>
          ) : (
            <table className="data-table">
              <thead><tr><th>File</th><th>Read</th><th>Messages</th><th>Size</th><th>Outcome</th></tr></thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.id}>
                    <td>{row.file_name}</td>
                    <td>{String(row.read_at ?? '').slice(0, 16).replace('T', ' ')}</td>
                    <td>{row.message_count}</td>
                    <td>{row.file_size ?? '—'}</td>
                    <td>
                      <span className={`badge ${row.outcome === 'error' ? 'failed' : row.outcome === 'empty' ? 'pending' : 'done'}`}>
                        {row.outcome}
                      </span>
                      {row.note && <div className="muted" style={{ fontSize: 11 }}>{row.note}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
    </div>
  );
}

/* ============================================================================
   A cabled analyser
   ----------------------------------------------------------------------------
   Six settings, and all six have to match the analyser's own service menu. A
   mismatch does not announce itself: the wrong baud rate produces a steady
   stream of plausible rubbish rather than an error, which is why every one of
   them is a list rather than something to type, and why the defaults are the
   BT1500's own.

   The port is the exception, and stays typeable. This computer's list is
   offered because "is it COM3 or COM4" is the thing people actually get
   wrong — but a port that only appears once the analyser is powered on would
   be impossible to choose from a list that was read before it was.
   ========================================================================= */
function SerialFields({ form, set }: {
  form: typeof EMPTY;
  set: <K extends keyof typeof EMPTY>(key: K, value: (typeof EMPTY)[K]) => void;
}) {
  const [ports, setPorts] = useState<Array<{ path: string; label: string | null }>>([]);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const data = await api<{ ports: typeof ports; note: string | null }>('/instrument-links/serial-ports');
        setPorts(data.ports ?? []);
        setNote(data.note ?? null);
      } catch { /* the port is typed in instead */ }
    })();
  }, []);

  return (
    <>
      <div className="lf-grid">
        <label className="lf-wide"><span>The port this computer calls it</span>
          <TextField value={form.serialPath} onValue={v => set('serialPath', v)}
            placeholder="COM1" list="il-serial-ports" />
          <datalist id="il-serial-ports">
            {ports.map(port => <option key={port.path} value={port.path}>{port.label ?? port.path}</option>)}
          </datalist>
        </label>
        <label><span>Baud rate</span>
          <select value={form.serialBaud} onChange={e => set('serialBaud', e.target.value)}>
            {SERIAL_BAUD_RATES.map(rate => <option key={rate} value={String(rate)}>{rate}</option>)}
          </select>
        </label>
        <label><span>Data bits</span>
          <select value={form.serialDataBits} onChange={e => set('serialDataBits', e.target.value)}>
            {SERIAL_DATA_BITS.map(bits => <option key={bits} value={String(bits)}>{bits}</option>)}
          </select>
        </label>
        <label><span>Parity</span>
          <select value={form.serialParity} onChange={e => set('serialParity', e.target.value)}>
            {SERIAL_PARITIES.map(parity => <option key={parity} value={parity}>{parity}</option>)}
          </select>
        </label>
        <label><span>Stop bits</span>
          <select value={form.serialStopBits} onChange={e => set('serialStopBits', e.target.value)}>
            {SERIAL_STOP_BITS.map(bits => <option key={bits} value={String(bits)}>{bits}</option>)}
          </select>
        </label>
        <label><span>Handshake</span>
          <select value={form.serialFlow} onChange={e => set('serialFlow', e.target.value)}>
            {SERIAL_FLOW_CONTROL.map(flow => (
              <option key={flow} value={flow}>{SERIAL_FLOW_LABELS[flow] ?? flow}</option>
            ))}
          </select>
        </label>
      </div>
      <p className="lf-hint">
        {ports.length > 0
          ? <>This computer reports {ports.map(p => p.path).join(', ')}. </>
          : null}
        {note}
        {' '}Every setting here must match the sending software exactly. A BT1500 leaves the factory at
        9600, 8 data bits, no parity, 1 stop bit, hardware handshake.
        <Why summary="If the port is already in use">
          <p>
            A serial port carries one program at each end, and what a program sends out of it goes down the cable —
            not to anything else on the same computer. So {PRODUCT} cannot read the port the analyser's own software
            is sending from, if both are on that one machine.
          </p>
          <p>
            <strong>Two computers.</strong> Run a cable from the analyser PC's serial port to a serial port on this
            one. The analyser software sends on its port, this link reads on ours, and neither has to share
            anything. Nothing extra to install.
          </p>
          <p>
            <strong>One computer.</strong> Install a linked pair of virtual serial ports, point the analyser's
            software at one of the pair and this link at the other. Whatever is sent into one comes out of the
            other, which is the same arrangement as the cable without the cable.
          </p>
        </Why>
      </p>
    </>
  );
}
