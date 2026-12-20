import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, Loader2, Plus, Save, Trash2 } from 'lucide-react';
import { api, apiRead, errorText } from '../../services/api';
import { usePermissions } from '../../hooks/usePermissions';
import { Field, Note, Panel, Pick, Switch, when, type Destination, type SectionProps } from './shared';
import { PRODUCT } from '../../constants/product';
import { READING_KINDS, READING_KIND_LABELS, readingKindSet, type ReadingKind } from '../../../shared/constants/analyserFlags';

/**
 * Parameter mappings — what a result is CALLED at each step of its journey.
 *
 * A result changes name twice between the analyser and the record it ends up
 * in. The machine sends its own mnemonic, which SECHLIMS has to read as a
 * parameter; and when SECHLIMS passes that result on — to LHIMS, or through
 * the Result Filler into a result-entry form — it has to be named again in the
 * receiving system's words.
 *
 * Those two translations used to be configured in different screens by
 * different people, and neither screen said the other existed. They are the
 * same kind of decision and they belong side by side, which is what this tab
 * is: one for each direction.
 *
 * Nothing here can touch a connection. A name is not a socket, so saving a
 * mapping refreshes the running link in place — an analyser mid-transmission
 * notices nothing at all.
 */

const TABS = ['Analyser → SECHLIMS', 'SECHLIMS → LIS', 'Calculated Parameters', 'Reporting Precision'] as const;
type Tab = (typeof TABS)[number];

/**
 * What each tab is CALLED, as against what it is keyed on.
 *
 * The keys above are compared against in three places and are not worth
 * churning for a word, so they stay. The label is what the laboratory reads,
 * and it names whichever product is rendering this.
 */
const TAB_LABELS: Record<Tab, string> = {
  'Analyser → SECHLIMS': `Analyser → ${PRODUCT}`,
  'SECHLIMS → LIS': `${PRODUCT} → LIS`,
  'Calculated Parameters': 'Calculated Parameters',
  'Reporting Precision': 'Reporting Precision',
};

type MappingLink = {
  id: number; name: string; profileKey: string | null; profileLabel: string | null;
  role: string; mode: string; equipmentName: string | null; sectionName: string | null;
  messages: number; analyteMap: Record<string, string>;
  /** Parameter -> the unit SECHLIMS keeps it in, rescaling on the way in. */
  unitMap: Record<string, string>;
  /** Parameter -> the unit the receiving system keeps it in. */
  outboundUnitMap: Record<string, string>;
  lhimsMapKey: string | null; measureMap: Record<string, number>; carriesOnward: boolean;
  /** Code -> what it is on the report, where the laboratory has set it. */
  readingKinds: Record<string, ReadingKind>;
};
type KnownUnit = { canonical: string; dimension: string };
type Profile = { key: string; label: string; vendor: string; discipline: string; analytes: Record<string, string> };
type LhimsMap = { key: string; label: string; vendor: string; measures: Array<{ code: string; measureId: number; label: string | null }> };
type Payload = { links: MappingLink[]; profiles: Profile[]; lhimsMaps: LhimsMap[]; units: KnownUnit[] };

type SeenCode = {
  code: string; analyte: string; count: number; lastSeen: string;
  unit: string | null; namedBy: 'link' | 'profile' | 'none';
  /** What the report makes of the code by its name alone. */
  automatic: ReadingKind;
};

/** How a notice names each kind, after "prints as". */
const KIND_PHRASES: Record<ReadingKind, string> = {
  measurement: 'a result', message: 'an IP message', graphic: 'a graph',
};

const EMPTY: Payload = { links: [], profiles: [], lhimsMaps: [], units: [] };

export default function MiddlewareParameterMappings({ destinations, canConfigure, onError, onNotice }: SectionProps) {
  const [tab, setTab] = useState<Tab>('Analyser → SECHLIMS');
  const [data, setData] = useState<Payload>(EMPTY);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setData(await apiRead<Payload>('/middleware/parameter-mappings', EMPTY)); }
    catch (e) { onError(errorText(e)); }
  }, [onError]);

  useEffect(() => { void load(); }, [load]);

  const shared = { links: data.links, canConfigure, busy, setBusy, onError, onNotice, reload: load };

  return (
    <>
      <div className="tabs is-inline rf-subtabs">
        {TABS.map(name => (
          <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{TAB_LABELS[name]}</button>
        ))}
      </div>

      {tab === 'Analyser → SECHLIMS' && <FromAnalyser profiles={data.profiles} units={data.units} {...shared} />}
      {tab === 'SECHLIMS → LIS' && <ToLis lhimsMaps={data.lhimsMaps} units={data.units} destinations={destinations} {...shared} />}
      {tab === 'Calculated Parameters' && (
        <CalculatedParameters onError={onError} onNotice={onNotice} mayEdit={canConfigure} mayRemove={canConfigure} />
      )}
      {tab === 'Reporting Precision' && (
        <ReportingPrecision onError={onError} onNotice={onNotice} mayEdit={canConfigure} />
      )}
    </>
  );
}


/* ============================================================================
   The names a parameter goes by, edited where they sit
   ----------------------------------------------------------------------------
   One component for both directions, so a name an analyser sends and a name a
   form asks for are worked on the same way. Press a name to change its
   characters, press the bin inside the editor to take it out of use, press
   "Add names" to put several in at once separated by commas.

   Nothing opens a dialog. A parameter's names are a small thing and editing
   one should be a small act, done where the name already is, with the row
   never moving under the hand that is working on it.
   ========================================================================= */
type NameTone = 'builtin' | 'added' | 'out';
export type EditableName = { key: string; text: string; tone: NameTone; note?: string };

function NameList({ names, canEdit, busy, onEdit, onRemove, onRestore, onAdd, addLabel, addHint, addPlaceholder }: {
  names: EditableName[];
  canEdit: boolean;
  busy: boolean;
  onEdit: (name: EditableName, next: string) => Promise<void>;
  onRemove: (name: EditableName) => Promise<void>;
  onRestore: (name: EditableName) => Promise<void>;
  onAdd: (values: string[]) => Promise<void>;
  addLabel?: string;
  addHint?: string;
  addPlaceholder?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState('');

  const open = (name: EditableName) => { setAdding(false); setEditing(name.key); setDraft(name.text); };
  const close = () => { setEditing(null); setDraft(''); };

  /** One name per comma, trimmed, with the blanks and the repeats dropped. */
  const split = (raw: string) => [...new Set(raw.split(',').map(v => v.trim()).filter(Boolean))];

  return (
    <ul className="pm-names">
      {names.map(name => {
        if (editing === name.key) {
          return (
            <li key={name.key}>
              <div className="pm-editor">
                <input autoFocus value={draft} onChange={e => setDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && draft.trim()) { void onEdit(name, draft.trim()).then(close); }
                    if (e.key === 'Escape') close();
                  }} />
                <div className="pm-editor-row">
                  <button className="btn" disabled={busy || !draft.trim() || draft.trim() === name.text}
                    onClick={() => void onEdit(name, draft.trim()).then(close)}>
                    {busy ? <Loader2 size={12} className="spin" /> : <Check size={12} />} Save
                  </button>
                  <button className="btn ghost" disabled={busy} onClick={close}>Cancel</button>
                  <button className="btn ghost pm-danger" disabled={busy} title="Take this name out of use"
                    onClick={() => void onRemove(name).then(close)}>
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            </li>
          );
        }
        return (
          <li key={name.key}>
            <span className={`pm-name${name.tone === 'added' ? ' is-added' : ''}${name.tone === 'out' ? ' is-out' : ''}`}>
              <button className="pm-text" disabled={!canEdit || name.tone === 'out'} title={name.note ?? 'Press to change or remove'}
                onClick={() => open(name)}>
                {name.text}
              </button>
              {name.tone === 'out' && canEdit && (
                <button className="pm-undo" disabled={busy} onClick={() => void onRestore(name)}>put back</button>
              )}
            </span>
          </li>
        );
      })}

      {canEdit && (
        <li>
          {adding ? (
            <div className="pm-editor">
              <input autoFocus value={fresh} onChange={e => setFresh(e.target.value)}
                placeholder={addPlaceholder ?? 'WBC, W.B.C, WHITE COUNT'}
                onKeyDown={e => {
                  if (e.key === 'Enter' && split(fresh).length) { void onAdd(split(fresh)).then(() => { setFresh(''); setAdding(false); }); }
                  if (e.key === 'Escape') { setFresh(''); setAdding(false); }
                }} />
              <span className="pm-editor-note">{addHint ?? 'Separate several with commas. Each becomes another name for this parameter.'}</span>
              <div className="pm-editor-row">
                <button className="btn" disabled={busy || !split(fresh).length}
                  onClick={() => void onAdd(split(fresh)).then(() => { setFresh(''); setAdding(false); })}>
                  {busy ? <Loader2 size={12} className="spin" /> : <Check size={12} />} Save
                </button>
                <button className="btn ghost" disabled={busy} onClick={() => { setFresh(''); setAdding(false); }}>Cancel</button>
              </div>
            </div>
          ) : (
            <button className="pm-add" disabled={busy} onClick={() => { setEditing(null); setAdding(true); }}>
              <Plus size={11} /> {addLabel ?? 'Add names'}
            </button>
          )}
        </li>
      )}
    </ul>
  );
}

type PartProps = {
  links: MappingLink[];
  canConfigure: boolean;
  busy: string | null;
  setBusy: (value: string | null) => void;
  onError: (message: string | null) => void;
  onNotice: (message: string | null) => void;
  reload: () => Promise<void>;
};

/** The analyser picker both halves start from. */
function ChooseLink({ links, value, onValue, empty }: {
  links: MappingLink[]; value: string; onValue: (v: string) => void; empty: string;
}) {
  if (!links.length) return <Note>{empty}</Note>;
  return (
    <Pick
      label="Analyser" value={value} onValue={onValue} wide
      options={links.map(l => ({
        key: String(l.id),
        label: `${l.name}${l.sectionName ? ` · ${l.sectionName}` : ''}${l.profileLabel ? ` · ${l.profileLabel}` : ''}`,
      }))}
      blank="Choose the analyser"
    />
  );
}

/* ============================================================================
   Analyser → SECHLIMS
   ----------------------------------------------------------------------------
   What the machine's own mnemonic means. Most analysers need nothing here: the
   model's profile already names what it sends. This is for the machine that
   disagrees with the book, and for the parameter nobody has named yet.
   ========================================================================= */
function FromAnalyser({ links, profiles, units, canConfigure, busy, setBusy, onError, onNotice, reload }: PartProps & { profiles: Profile[]; units: KnownUnit[] }) {
  const [linkId, setLinkId] = useState('');
  const [codes, setCodes] = useState<SeenCode[]>([]);
  const [search, setSearch] = useState('');
  const [newParameter, setNewParameter] = useState('');

  const link = links.find(l => String(l.id) === linkId) ?? null;
  const profile = profiles.find(p => p.key === link?.profileKey) ?? null;
  /*
   * What each code is on the report, as last saved. Held here and replaced by
   * what the server stored, so setting one code does not redraw the table.
   */
  const [kinds, setKinds] = useState<Record<string, ReadingKind>>({});
  useEffect(() => { setKinds(link?.readingKinds ?? {}); }, [link]);

  useEffect(() => {
    setCodes([]);
    setSearch('');
    if (!link) return;
    void (async () => {
      try {
        const seen = await apiRead<{ codes: SeenCode[] }>(`/middleware/parameter-mappings/${link.id}/codes`, { codes: [] });
        setCodes(seen.codes);
      } catch (e) { onError(errorText(e)); }
    })();
  }, [link, onError]);

  /**
   * What this analyser's codes mean, gathered the way a person thinks of them.
   *
   * Not a list of codes with a name beside each, which is how the database
   * holds it, but one row per PARAMETER with every code that reaches it. A
   * machine that sends HGB and another that sends HB are the same question
   * asked twice, and the answer belongs in one place.
   *
   * A code the link maps to its own spelling is one the laboratory has taken
   * out of use: the model would otherwise have claimed it, and this is how
   * that claim is refused without editing the release.
   */
  const parameters = useMemo(() => {
    const overrides = link?.analyteMap ?? {};
    const byParameter = new Map<string, EditableName[]>();
    const place = (parameter: string, name: EditableName) => {
      const list = byParameter.get(parameter) ?? [];
      list.push(name);
      byParameter.set(parameter, list);
    };
    const overriddenKey = (code: string) =>
      Object.keys(overrides).find(key => key.toUpperCase() === code.toUpperCase()) ?? null;

    for (const [code, parameter] of Object.entries(profile?.analytes ?? {})) {
      const own = overriddenKey(code);
      if (own && overrides[own].toUpperCase() === code.toUpperCase()) {
        place(parameter, { key: `out:${code}`, text: code, tone: 'out', note: parameter });
      } else if (!own) {
        place(parameter, { key: `builtin:${code}`, text: code, tone: 'builtin', note: parameter });
      }
    }
    for (const [code, parameter] of Object.entries(overrides)) {
      if (parameter.toUpperCase() === code.toUpperCase()) continue;   // taken out of use, above
      place(parameter, { key: `added:${code}`, text: code, tone: 'added', note: parameter });
    }
    return [...byParameter.entries()]
      .map(([parameter, names]) => ({ parameter, names }))
      .sort((a, b) => a.parameter.localeCompare(b.parameter));
  }, [link, profile]);

  /** Write a changed map, leaving the connection exactly where it was. */
  async function write(next: Record<string, string>, note: string) {
    if (!link) return;
    setBusy('analyte'); onError(null);
    try {
      await api(`/middleware/parameter-mappings/${link.id}`, { method: 'PUT', body: JSON.stringify({ analyteMap: next }) });
      onNotice(`${note} The analyser was not disconnected.`);
      await reload();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /** Set what a code is on the report, or return it to being decided by its name. */
  async function saveKind(code: string, kind: ReadingKind | null) {
    if (!link) return;
    const next = { ...kinds };
    for (const key of Object.keys(next)) if (key.toUpperCase() === code.toUpperCase()) delete next[key];
    if (kind) next[code] = kind;
    setBusy('kinds'); onError(null);
    try {
      const saved = await api<{ readingKinds?: Record<string, ReadingKind> }>(`/middleware/parameter-mappings/${link.id}`, {
        method: 'PUT', body: JSON.stringify({ readingKinds: next }),
      });
      setKinds(saved.readingKinds ?? next);
      const entry = codes.find(c => c.code === code);
      const now = kind ?? entry?.automatic ?? 'measurement';
      onNotice(`Reports print ${code} as ${KIND_PHRASES[now]}${kind ? '' : ', as its name decides'}.`
        + (now === 'graphic' && kind ? ' Its picture is kept from the next transmission, where this analyser\u2019s graphs are kept.' : ''));
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  async function saveUnits(next: Record<string, string>) {
    if (!link) return;
    setBusy('units'); onError(null);
    try {
      await api(`/middleware/parameter-mappings/${link.id}`, { method: 'PUT', body: JSON.stringify({ unitMap: next }) });
      onNotice('Saved. Readings arriving from now on are rescaled; the analyser was not disconnected.');
      await reload();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  const current = () => ({ ...(link?.analyteMap ?? {}) });
  const dropKey = (map: Record<string, string>, code: string) => {
    for (const key of Object.keys(map)) if (key.toUpperCase() === code.toUpperCase()) delete map[key];
  };

  async function editCode(name: EditableName, next: string) {
    const map = current();
    dropKey(map, name.text);
    // The model still claims the old spelling, so it is taken out of use
    // rather than simply forgotten.
    if (name.key.startsWith('builtin:')) map[name.text] = name.text;
    map[next] = name.note ?? '';
    await write(map, `${name.text} is read as ${next}.`);
  }

  async function removeCode(name: EditableName) {
    const map = current();
    dropKey(map, name.text);
    if (name.key.startsWith('builtin:')) map[name.text] = name.text;
    await write(map, `${name.text} no longer means ${name.note}.`);
  }

  async function restoreCode(name: EditableName) {
    const map = current();
    dropKey(map, name.text);
    await write(map, `${name.text} means ${name.note} again.`);
  }

  async function addCodes(parameter: string, values: string[]) {
    const map = current();
    for (const code of values) { dropKey(map, code); map[code] = parameter; }
    await write(map, `${values.length} code(s) now mean ${parameter}.`);
  }

  const unnamed = codes.filter(c => c.namedBy === 'none');
  const needle = search.trim().toUpperCase();
  const shown = needle
    ? parameters.filter(row => `${row.parameter} ${row.names.map(n => n.text).join(' ')}`.toUpperCase().includes(needle))
    : parameters;

  return (
    <>
      <Panel
        title="What this analyser calls each parameter"
        subtitle="Read when a message arrives, before anything is matched to a control or a form. Press a code to change or remove it."
        actions={link ? <Field label="Find" value={search} onValue={setSearch} placeholder="HGB, Neutrophils" /> : undefined}
      >
        <div className="mw-inset mw-grid">
          <ChooseLink links={links} value={linkId} onValue={setLinkId}
            empty="No analyser link is configured yet. Add one under Connection Setup." />
        </div>

        {!link ? <Note>Choose an analyser to see what its codes mean.</Note> : (
          <>
            {profile
              ? <Note tone="ok">{profile.label} — {Object.keys(profile.analytes).length} codes understood before anything is added here.</Note>
              : (
                <>
                  <Note tone="warn">
                    No model is chosen for this link, so nothing is understood by default. Take the standard set for
                    the work this analyser does — it is every parameter this system knows for that discipline, and
                    everything in it can be changed here afterwards.
                  </Note>
                  {canConfigure && (
                    <StandardSet
                      busy={busy === 'analyte'}
                      onApply={async (analytes, unitMap) => {
                        const map = { ...(link.analyteMap ?? {}), ...analytes };
                        setBusy('analyte'); onError(null);
                        try {
                          await api(`/middleware/parameter-mappings/${link.id}`, {
                            method: 'PUT',
                            body: JSON.stringify({
                              analyteMap: map,
                              // The link's own scales win: a laboratory that has
                              // already set one meant it.
                              unitMap: { ...unitMap, ...(link.unitMap ?? {}) },
                            }),
                          });
                          onNotice(`${Object.keys(analytes).length} parameters are now mapped on this link. The analyser was not disconnected.`);
                          await reload();
                        } catch (e) { onError(errorText(e)); }
                        finally { setBusy(null); }
                      }}
                    />
                  )}
                </>
              )}

            {!shown.length ? (
              <Note>{needle ? 'No parameter matches.' : 'Nothing is mapped on this analyser yet. Add a parameter below.'}</Note>
            ) : (
              <table className="data-table mw-table">
                <thead><tr><th style={{ width: '22%' }}>Parameter</th><th>The analyser sends</th></tr></thead>
                <tbody>
                  {shown.map(row => (
                    <tr key={row.parameter}>
                      <td>
                        <span className="pm-param">
                          <strong>{row.parameter}</strong>
                          <small>{(() => {
                            const live = row.names.filter(n => n.tone !== 'out').length;
                            return live === 1 ? '1 code' : `${live} codes`;
                          })()}</small>
                        </span>
                      </td>
                      <td>
                        <NameList
                          canEdit={canConfigure}
                          busy={busy === 'analyte'}
                          names={row.names}
                          onEdit={editCode}
                          onRemove={removeCode}
                          onRestore={restoreCode}
                          onAdd={values => addCodes(row.parameter, values)}
                          addLabel="Add codes"
                          addHint="Separate several with commas. Each code the analyser sends will be read as this parameter."
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {canConfigure && (
              <div className="mw-inset mw-grid">
                <Field label="A parameter this analyser sends that is not listed" value={newParameter}
                  onValue={setNewParameter} placeholder="Reticulocyte haemoglobin" wide />
                <div className="mw-actions">
                  <button className="btn ghost" disabled={!newParameter.trim()}
                    onClick={() => {
                      const parameter = newParameter.trim();
                      setNewParameter('');
                      setSearch(parameter);
                      void addCodes(parameter, [parameter]);
                    }}>
                    <Plus size={13} /> Add the parameter
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </Panel>

      {link && (
        <UnitMapPanel
          title={`The scale ${PRODUCT} keeps each parameter in`}
          blurb={'An analyser\u2019s transmitted unit is not always the one on its screen. A Sysmex XN shows RET# as '
            + '267.3 x10^9/L and sends 0.2673 x10^6/uL \u2014 the same concentration at two scales. Set the scale this '
            + 'laboratory keeps, and readings are rescaled onto it as they arrive, with the original kept beside them.'}
          parameters={[...new Set([...parameters.map(p => p.parameter), ...Object.keys(link.unitMap ?? {})])]
            .sort((a, b) => a.localeCompare(b))}
          value={link.unitMap ?? {}}
          observed={Object.fromEntries(codes.map(c => [c.analyte, c.unit]))}
          units={units} canConfigure={canConfigure} busy={busy} onSave={saveUnits}
        />
      )}

      {link && (
        <Panel
          title="Codes this analyser has actually sent"
          subtitle="From the transmissions on the record, so nobody has to guess what the machine uses."
          actions={unnamed.length ? <span className="mw-chip t-warn">{unnamed.length} unnamed</span> : <span className="mw-chip t-ok">all named</span>}
        >
          {!codes.length ? <Note>Nothing has arrived on this link yet.</Note> : (
            <table className="data-table mw-table">
              <thead>
                <tr><th>Code</th><th>Read as</th><th>Unit</th><th>Seen</th><th>Named by</th><th>On the report</th></tr>
              </thead>
              <tbody>
                {codes.map(entry => {
                  const set = readingKindSet(kinds, entry.code);
                  const automatic = `Automatic \u00b7 ${READING_KIND_LABELS[entry.automatic]}`;
                  return (
                    <tr key={entry.code}>
                      <td><strong>{entry.code}</strong></td>
                      <td>{entry.analyte}</td>
                      <td className="mw-sub">{entry.unit ?? '—'}</td>
                      <td>{entry.count}<span className="mw-sub">{when(entry.lastSeen)}</span></td>
                      <td>
                        {entry.namedBy === 'link' && <span className="mw-chip t-info">this analyser</span>}
                        {entry.namedBy === 'profile' && <span className="mw-chip t-ok">the model</span>}
                        {entry.namedBy === 'none' && <span className="mw-chip t-warn">nothing — its own spelling</span>}
                      </td>
                      <td>
                        {canConfigure ? (
                          <select className={`pm-kind${set ? ' is-set' : ''}`} value={set ?? ''}
                            aria-label={`What ${entry.code} is on the report`}
                            disabled={busy === 'kinds'}
                            onChange={e => { void saveKind(entry.code, (e.target.value || null) as ReadingKind | null); }}>
                            <option value="">{automatic}</option>
                            {READING_KINDS.map(kind => <option key={kind} value={kind}>{READING_KIND_LABELS[kind]}</option>)}
                          </select>
                        ) : (
                          <span className={set ? undefined : 'mw-sub'}>{set ? READING_KIND_LABELS[set] : automatic}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {unnamed.length > 0 && (
            <Note tone="warn">
              Find the parameter each of these belongs to in the table above and add the code to it, or add the
              parameter if this analyser measures something the model does not list.
            </Note>
          )}
          {codes.length > 0 && (
            <Note>
              On the report, each code prints as a result, an IP message or a graph. Automatic decides by the
              code: the analyser&rsquo;s known messages and any code ending in a question mark are IP messages, and
              codes beginning SCAT, DIST or HISTOGRAM are graphs. Only the report follows this column; delivery to
              the LIS and the Result Filler are unchanged.
            </Note>
          )}
        </Panel>
      )}
    </>
  );
}

/* ============================================================================
   SECHLIMS → LIS
   ----------------------------------------------------------------------------
   The other half of the journey: what the receiving system calls the parameter
   SECHLIMS is handing it. Two destinations, two vocabularies — the names the
   Result Filler types into a result-entry form, and the measure ids the LHIMS
   middleware files a result under.
   ========================================================================= */
function ToLis({ links, lhimsMaps, units, destinations, canConfigure, busy, setBusy, onError, onNotice, reload }:
PartProps & { lhimsMaps: LhimsMap[]; units: KnownUnit[]; destinations: Destination[] }) {
  return (
    <>
      <ParameterNames canConfigure={canConfigure} busy={busy} setBusy={setBusy} onError={onError} onNotice={onNotice} />
      <ToLhims links={links} lhimsMaps={lhimsMaps} canConfigure={canConfigure}
        busy={busy} setBusy={setBusy} onError={onError} onNotice={onNotice} reload={reload} />
      <OutboundUnits links={links} units={units} canConfigure={canConfigure}
        busy={busy} setBusy={setBusy} onError={onError} onNotice={onNotice} reload={reload} />
      <ToDestination destinations={destinations} canConfigure={canConfigure}
        busy={busy} setBusy={setBusy} onError={onError} onNotice={onNotice} />
    </>
  );
}

/**
 * The scale the RECEIVING system keeps each parameter in.
 *
 * The scale SECHLIMS holds a result in need not be the scale LHIMS files it
 * under, and a number delivered into a field that means something else by it
 * is a wrong result in somebody's record. Where this says what the receiver
 * expects, the delivery is rescaled; where the arithmetic is not certain the
 * result is withheld and named rather than sent on a guess.
 */
function OutboundUnits({ links, units, canConfigure, busy, setBusy, onError, onNotice, reload }:
PartProps & { units: KnownUnit[] }) {
  const carrying = links.filter(l => l.carriesOnward);
  const [linkId, setLinkId] = useState('');
  const link = carrying.find(l => String(l.id) === linkId) ?? carrying[0] ?? null;

  async function save(next: Record<string, string>) {
    if (!link) return;
    setBusy('units'); onError(null);
    try {
      await api(`/middleware/parameter-mappings/${link.id}`, {
        method: 'PUT', body: JSON.stringify({ outboundUnitMap: next }),
      });
      onNotice('Saved. The analyser was not disconnected.');
      await reload();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  if (!carrying.length) {
    return (
      <section className="pq-card">
        <h4>The scale the receiving system keeps each parameter in</h4>
        <p className="muted">
          No link carries results onward to LHIMS at the moment, so there is nothing to convert for. A link
          carries onward only when its role is &ldquo;{PRODUCT} receives, and passes a copy on to LHIMS&rdquo;.
        </p>
      </section>
    );
  }

  return (
    <>
      {carrying.length > 1 && (
        <label className="pm-unit-filter">
          <span>Which link</span>
          <select value={String(link?.id ?? '')} onChange={e => setLinkId(e.target.value)}>
            {carrying.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </label>
      )}
      <UnitMapPanel
        title="The scale the receiving system keeps each parameter in"
        blurb={`Set this where LHIMS files a parameter at a different scale from the one ${PRODUCT} holds it in. `
          + 'A result that cannot be rescaled with certainty is withheld from the delivery and named, rather '
          + 'than sent in the wrong scale.'}
        parameters={parametersOf(link)}
        value={link?.outboundUnitMap ?? {}}
        units={units} canConfigure={canConfigure} busy={busy} onSave={save}
      />
    </>
  );
}

/** Every parameter name this link is known to carry, for the unit pickers. */
function parametersOf(link: MappingLink | null): string[] {
  if (!link) return [];
  const names = new Set<string>(Object.values(link.analyteMap ?? {}));
  for (const key of Object.keys(link.unitMap ?? {})) names.add(key);
  for (const key of Object.keys(link.outboundUnitMap ?? {})) names.add(key);
  for (const key of Object.keys(link.measureMap ?? {})) names.add(key);
  return [...names].sort((a, b) => a.localeCompare(b));
}


/* ============================================================================
   The scale a parameter is kept in
   ----------------------------------------------------------------------------
   An analyser's transmitted unit is not always its displayed one. A Sysmex XN
   shows RET# as 267.3 x10^9/L and sends 0.2673 x10^6/uL — the same
   concentration, written at two scales. Recorded as it arrived, the bench
   reads a number that contradicts the analyser in front of them, and a control
   reading in one scale gets charted against a target in the other.

   So the laboratory says which scale it keeps, per parameter, and the value is
   rescaled as it passes. Only where the arithmetic is certain: anything
   needing to know what the analyte is — mg/dL to mmol/L wants a molar mass —
   is refused rather than guessed, and the reading is left exactly as it came.
   ========================================================================= */
function UnitMapPanel({
  title, blurb, parameters, value, units, canConfigure, busy, onSave, observed,
}: {
  title: string;
  blurb: string;
  /** Every parameter worth offering, in the order a person reads them. */
  parameters: string[];
  value: Record<string, string>;
  units: KnownUnit[];
  canConfigure: boolean;
  busy: string | null;
  onSave: (next: Record<string, string>) => void | Promise<void>;
  /** What the analyser has actually been sending, where that is known. */
  observed?: Record<string, string | null>;
}) {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? parameters.filter(p => p.toLowerCase().includes(needle))
    : parameters.filter(p => value[p] || observed?.[p]);

  const set = (parameter: string, unit: string) => {
    const next = { ...value };
    if (unit) next[parameter] = unit;
    else delete next[parameter];
    void onSave(next);
  };

  const grouped = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const u of units) {
      const list = out.get(u.dimension) ?? [];
      list.push(u.canonical);
      out.set(u.dimension, list);
    }
    return [...out];
  }, [units]);

  return (
    <section className="pq-card pm-units">
      <h4>{title}</h4>
      <p className="muted">{blurb}</p>
      <label className="pm-unit-filter">
        <span className="sr-only">Find a parameter</span>
        <input value={filter} onChange={e => setFilter(e.target.value)}
          placeholder="Find a parameter — or leave empty to show the ones already set" />
      </label>
      {!shown.length ? (
        <p className="muted">
          {needle ? 'No parameter here matches that.'
            : 'Nothing is being rescaled. Search for a parameter to set the scale this laboratory keeps it in.'}
        </p>
      ) : (
        <table className="pq-table pm-unit-table">
          <thead>
            <tr><th>PARAMETER</th><th>ARRIVES AS</th><th>KEPT AS</th></tr>
          </thead>
          <tbody>
            {shown.slice(0, 60).map(parameter => (
              <tr key={parameter}>
                <td>{parameter}</td>
                <td className="muted">{observed?.[parameter] || '\u2014'}</td>
                <td>
                  <select value={value[parameter] ?? ''} disabled={!canConfigure || busy === 'units'}
                    onChange={e => set(parameter, e.target.value)}>
                    <option value="">leave as it arrives</option>
                    {grouped.map(([dimension, list]) => (
                      <optgroup key={dimension} label={dimension.replace(/_/g, ' ')}>
                        {list.map(u => <option key={u} value={u}>{u}</option>)}
                      </optgroup>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="lf-hint">
        Only a change of scale is done automatically — <code>10^6/uL</code> to <code>10^9/L</code> is arithmetic.
        A conversion that needs to know what the analyte is, such as <code>mg/dL</code> to <code>mmol/L</code>,
        is refused and the reading is kept exactly as it came, because a plausible wrong number is worse than
        an unconverted one.
      </p>
    </section>
  );
}

/* ---------------------------------------------------------------- aliases */
type AliasRow = {
  id: number; canonical: string; alias: string; adapter_id: number | null;
  adapter_name: string | null; note: string | null; created_by_name: string | null; created_at: string;
};
type DictionaryEntry = { canonical: string; discipline: string; aliases: string[] };
type FillerAdapter = { id: number; name: string };

/**
 * The names a result-entry form uses.
 *
 * Taught once here and understood everywhere, with no reinstall on any bench.
 * The Result Filler reads exactly this register; moving the screen into this
 * tab changed where it is edited and nothing about what it does.
 */
function ParameterNames({ canConfigure, busy, setBusy, onError, onNotice }: {
  canConfigure: boolean; busy: string | null; setBusy: (v: string | null) => void;
  onError: (m: string | null) => void; onNotice: (m: string | null) => void;
}) {
  const { can } = usePermissions();
  const mayRead = can('analyser_middleware.result_filler', 'view');
  const mayEdit = canConfigure && can('analyser_middleware.result_filler', 'edit');

  const [rows, setRows] = useState<AliasRow[]>([]);
  const [withdrawn, setWithdrawn] = useState<AliasRow[]>([]);
  const [dictionary, setDictionary] = useState<DictionaryEntry[]>([]);
  const [adapters, setAdapters] = useState<FillerAdapter[]>([]);
  const [search, setSearch] = useState('');
  const [form, setForm] = useState({ canonical: '', alias: '', adapterId: '', note: '', newParameter: '' });

  const load = useCallback(async () => {
    if (!mayRead) return;
    try {
      const data = await apiRead<{ rows: AliasRow[]; withdrawn: AliasRow[]; dictionary: DictionaryEntry[] }>(
        '/result-filler/aliases', { rows: [], withdrawn: [], dictionary: [] });
      setRows(data.rows);
      setWithdrawn(data.withdrawn ?? []);
      setDictionary(data.dictionary);
      const forms = await apiRead<{ adapters: FillerAdapter[] }>('/result-filler/adapters', { adapters: [] });
      setAdapters(forms.adapters ?? []);
    } catch (e) { onError(errorText(e)); }
  }, [mayRead, onError]);

  useEffect(() => { void load(); }, [load]);

  async function add() {
    // A parameter typed in wins over one chosen from the list, so a laboratory
    // can name something the built-in list has never heard of.
    const canonical = form.newParameter.trim() || form.canonical.trim();
    if (!canonical || !form.alias.trim()) { onError('Give the parameter and the other name for it.'); return; }
    setBusy('alias'); onError(null);
    try {
      await api('/result-filler/aliases', {
        method: 'POST',
        body: JSON.stringify({ canonical, alias: form.alias, adapterId: form.adapterId, note: form.note }),
      });
      onNotice(`“${form.alias}” now means ${canonical}.`);
      setForm({ canonical: '', alias: '', adapterId: '', note: '', newParameter: '' });
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /**
   * Change the characters of a name.
   *
   * A name this laboratory added is simply renamed. A BUILT-IN name cannot be
   * rewritten in place — it lives in the release, not in this database — so it
   * is withdrawn and the new spelling added, which is also the honest record
   * of what happened: one word stopped being used and another started.
   */
  async function editName(name: EditableName, next: string) {
    const [kind, id] = name.key.split(':');
    setBusy(`n${name.key}`); onError(null);
    try {
      if (kind === 'added') {
        await api(`/result-filler/aliases/${id}`, { method: 'PUT', body: JSON.stringify({ alias: next }) });
      } else {
        await api('/result-filler/aliases', {
          method: 'POST', body: JSON.stringify({ canonical: name.note, alias: name.text, withdraw: true }),
        });
        await api('/result-filler/aliases', {
          method: 'POST', body: JSON.stringify({ canonical: name.note, alias: next }),
        });
      }
      onNotice(`Now read as ${next}.`);
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /** Take a name out of use: delete one this laboratory added, withdraw a built-in. */
  async function removeName(name: EditableName) {
    const [kind, id] = name.key.split(':');
    setBusy(`n${name.key}`); onError(null);
    try {
      if (kind === 'added') await api(`/result-filler/aliases/${id}`, { method: 'DELETE' });
      else {
        await api('/result-filler/aliases', {
          method: 'POST', body: JSON.stringify({ canonical: name.note, alias: name.text, withdraw: true }),
        });
      }
      onNotice(`\u201c${name.text}\u201d is no longer read as ${name.note}.`);
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  /**
   * Several names at once, which is how a laboratory actually thinks of them.
   *
   * Each is offered on its own so one that is already spoken for does not take
   * the others down with it, and the summary says exactly which went in.
   */
  async function addNames(canonical: string, values: string[]) {
    setBusy(`n${canonical}`); onError(null);
    const added: string[] = [];
    /*
     * The REASON each name was refused, not just the fact of it.
     *
     * This used to swallow the error and report every refusal as "already
     * means something else". That sentence is sometimes true and sometimes a
     * fabrication: adding RET# to the parameter RET# is refused because it is
     * the parameter's own name, and the server says exactly that. Being told
     * instead that it clashes with another parameter sends somebody looking
     * for a conflict that does not exist. The server knows why; it only had to
     * be allowed to say so.
     */
    const refused: Array<{ alias: string; why: string }> = [];
    /*
     * A name that already means another parameter is the one refusal that
     * stands, because the alternative is filing a result under the wrong
     * parameter. It is no longer a dead end: the administrator is asked
     * whether to move it, and moving it withdraws the old meaning and adds
     * the new one in one act.
     */
    for (const alias of values) {
      try {
        await api('/result-filler/aliases', { method: 'POST', body: JSON.stringify({ canonical, alias }) });
        added.push(alias);
      } catch (e) {
        const clash = (e as { data?: { clashesWith?: string; mayReassign?: boolean } })?.data;
        if (clash?.mayReassign && window.confirm(
          `“${alias}” currently means ${clash.clashesWith}.\n\n`
          + `Move it to ${canonical}? It will stop meaning ${clash.clashesWith}, and both halves are recorded.`)) {
          try {
            await api('/result-filler/aliases', {
              method: 'POST', body: JSON.stringify({ canonical, alias, reassign: true }),
            });
            added.push(alias);
            continue;
          } catch (again) { refused.push({ alias, why: errorText(again) }); continue; }
        }
        refused.push({ alias, why: errorText(e) });
      }
    }
    await load();
    setBusy(null);
    const why = refused.map(r => `“${r.alias}” — ${r.why}`).join(' ');
    if (added.length && !refused.length) onNotice(`${added.length} name(s) added to ${canonical}.`);
    else if (added.length) onNotice(`${added.join(', ')} added. ${why}`);
    else onError(why || 'Nothing was added.');
  }

  async function restore(row: AliasRow) {
    setBusy(`w${row.id}`); onError(null);
    try {
      await api(`/result-filler/aliases/${row.id}`, { method: 'DELETE' });
      onNotice(`“${row.alias}” is understood as ${row.canonical} again.`);
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  async function remove(row: AliasRow) {
    setBusy(`x${row.id}`); onError(null);
    try { await api(`/result-filler/aliases/${row.id}`, { method: 'DELETE' }); await load(); }
    catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  const needle = search.trim().toUpperCase();
  const shown = needle
    ? dictionary.filter(entry => entry.canonical.toUpperCase().includes(needle)
      || entry.aliases.some(alias => alias.toUpperCase().includes(needle)))
    : dictionary;

  if (!mayRead) {
    return (
      <Panel title="Names a result-entry form uses" subtitle="What the Result Filler types into a form on the laboratory's behalf.">
        <Note>These names are part of the Result Filler, which you do not have rights to see.</Note>
      </Panel>
    );
  }

  return (
    <>
      <Panel
        title="Names this laboratory has taught it"
        subtitle="What a result-entry form may call a parameter. Added here, understood everywhere — no reinstall on any bench."
        actions={<span className="mw-chip t-info">{rows.length} added</span>}
      >
        {mayEdit && (
          <div className="mw-inset mw-grid">
            <Pick label="Parameter" value={form.canonical} onValue={v => setForm(f => ({ ...f, canonical: v, newParameter: '' }))}
              options={dictionary.map(entry => ({ key: entry.canonical, label: `${entry.canonical} (${entry.discipline})` }))}
              blank="Choose the parameter" />
            <Field label="…or one not on the list" value={form.newParameter}
              onValue={v => setForm(f => ({ ...f, newParameter: v, canonical: v ? '' : f.canonical }))}
              placeholder="Procalcitonin" />
            <Field label="Is also called" value={form.alias} onValue={v => setForm(f => ({ ...f, alias: v }))} placeholder="HB CONC" />
            <Pick label="On which form" value={form.adapterId} onValue={v => setForm(f => ({ ...f, adapterId: v }))}
              options={adapters.map(a => ({ key: String(a.id), label: a.name }))} blank="Every form" />
            <Field label="Note" value={form.note} onValue={v => setForm(f => ({ ...f, note: v }))} />
            <div className="mw-actions">
              <button className="btn" onClick={() => void add()} disabled={busy === 'alias'}>
                {busy === 'alias' ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} Teach this name
              </button>
            </div>
          </div>
        )}

        {!rows.length ? <Note>Nothing has needed teaching yet.</Note> : (
          <table className="data-table mw-table">
            <thead><tr><th>Parameter</th><th>Also called</th><th>On</th><th>Added by</th><th /></tr></thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.id}>
                  <td><strong>{row.canonical}</strong></td>
                  <td>{row.alias}{row.note && <span className="mw-sub">{row.note}</span>}</td>
                  <td>{row.adapter_name ?? 'Every form'}</td>
                  <td>{row.created_by_name ?? '—'}<span className="mw-sub">{when(row.created_at)}</span></td>
                  <td className="mw-row-actions">
                    {mayEdit && <button className="btn ghost" onClick={() => void remove(row)} disabled={busy === `x${row.id}`}><Trash2 size={12} /></button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <Panel
        title="Names it already knows"
        subtitle="What an analyser may send, and what a form may ask for. Press × on a name this laboratory uses for something else, and nothing reads it as that parameter any more."
        actions={<Field label="Find" value={search} onValue={setSearch} placeholder="sodium, SGPT, HGB" />}
      >
        {!shown.length ? <Note>No parameter matches.</Note> : (
          <table className="data-table mw-table">
            <thead><tr><th>Parameter</th><th>Also understood as</th><th>Discipline</th></tr></thead>
            <tbody>
              {shown.map(entry => (
                <tr key={entry.canonical}>
                  <td><strong>{entry.canonical}</strong></td>
                  <td>
                    <NameList
                      canEdit={mayEdit}
                      busy={Boolean(busy && busy.startsWith('n'))}
                      names={[
                        ...entry.aliases.map(alias => {
                          const out = withdrawn.find(w => w.alias.toUpperCase() === alias.toUpperCase());
                          return out
                            ? { key: `out:${out.id}`, text: alias, tone: 'out' as const, note: entry.canonical }
                            : { key: `builtin:${alias}`, text: alias, tone: 'builtin' as const, note: entry.canonical };
                        }),
                        ...rows.filter(row => row.canonical === entry.canonical)
                          .map(row => ({ key: `added:${row.id}`, text: row.alias, tone: 'added' as const, note: entry.canonical })),
                      ]}
                      onEdit={editName}
                      onRemove={removeName}
                      onRestore={name => restore(withdrawn.find(w => `out:${w.id}` === name.key)!)}
                      onAdd={values => addNames(entry.canonical, values)}
                    />
                  </td>
                  <td>{entry.discipline}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}

/* ------------------------------------------------------------------ LHIMS */
/**
 * What LHIMS files each parameter under.
 *
 * LHIMS stores a result against a numeric measure id, not a name, so a result
 * carried onward has to be translated into those ids. Getting one wrong files
 * a haemoglobin under whatever parameter happened to hold that number, which
 * is why a code with no id is never sent rather than guessed at.
 */
function ToLhims({ links, lhimsMaps, canConfigure, busy, setBusy, onError, onNotice, reload }: PartProps & { lhimsMaps: LhimsMap[] }) {
  const [linkId, setLinkId] = useState('');
  const [mapKey, setMapKey] = useState('');
  const [rows, setRows] = useState<Array<{ name: string; measureId: string }>>([]);
  const [draft, setDraft] = useState({ name: '', measureId: '' });

  const carriers = useMemo(() => links.filter(l => l.carriesOnward), [links]);
  const link = links.find(l => String(l.id) === linkId) ?? null;
  const chosen = lhimsMaps.find(m => m.key === (mapKey || link?.lhimsMapKey)) ?? null;

  useEffect(() => {
    setMapKey(link?.lhimsMapKey ?? '');
    setRows(Object.entries(link?.measureMap ?? {}).map(([name, measureId]) => ({ name, measureId: String(measureId) })));
    setDraft({ name: '', measureId: '' });
  }, [link]);

  async function save(nextRows: Array<{ name: string; measureId: string }>, nextKey: string) {
    if (!link) return;
    setBusy('measures'); onError(null);
    try {
      const measureMap: Record<string, number> = {};
      for (const row of nextRows) {
        const id = Number(row.measureId);
        if (row.name.trim() && Number.isFinite(id) && id > 0) measureMap[row.name.trim()] = id;
      }
      await api(`/middleware/parameter-mappings/${link.id}`, {
        method: 'PUT', body: JSON.stringify({ measureMap, lhimsMapKey: nextKey || null }),
      });
      onNotice('Saved. The analyser was not disconnected.');
      await reload();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  return (
    <Panel
      title="What LHIMS calls each parameter"
      subtitle="Only for a link that carries a copy of its results onward; LHIMS files a result against a numeric measure id, not a name."
    >
      {!carriers.length ? (
        <Note>
          No link carries results onward to LHIMS at the moment, so nothing here is in use. A link does so only
          under the role “{PRODUCT} receives, and passes a copy on to LHIMS”.
        </Note>
      ) : (
        <div className="mw-inset mw-grid">
          <ChooseLink links={carriers} value={linkId} onValue={setLinkId} empty="" />
          {link && (
            <Pick label="Which LHIMS map" value={mapKey} onValue={v => { setMapKey(v); void save(rows, v); }}
              options={lhimsMaps.map(m => ({ key: m.key, label: `${m.label} (${m.vendor})` }))}
              blank="None — set every id by hand" disabled={!canConfigure} />
          )}
        </div>
      )}

      {link && (
        <>
          {chosen
            ? <Note tone="ok">{chosen.label} — {chosen.measures.length} parameter(s) already carry an id.</Note>
            : <Note tone="warn">No map is chosen, so every parameter needs an id set by hand below. A parameter with no id is not sent to LHIMS.</Note>}

          {!rows.length ? <Note>No id has been set by hand on this link.</Note> : (
            <table className="data-table mw-table">
              <thead><tr><th>{PRODUCT} calls it</th><th /><th>LHIMS measure id</th><th /></tr></thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={`${row.name}-${index}`}>
                    <td><strong>{row.name}</strong></td>
                    <td className="mw-sub"><ArrowRight size={12} /></td>
                    <td>
                      {canConfigure
                        ? <Field label="" value={row.measureId} type="number"
                            onValue={v => setRows(r => r.map((x, i) => (i === index ? { ...x, measureId: v } : x)))} />
                        : row.measureId}
                    </td>
                    <td className="mw-row-actions">
                      {canConfigure && (
                        <button className="btn ghost" onClick={() => { const next = rows.filter((_, i) => i !== index); setRows(next); void save(next, mapKey); }}>
                          <Trash2 size={12} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {canConfigure && (
            <div className="mw-inset mw-grid">
              <Field label={`${PRODUCT} calls it`} value={draft.name} onValue={v => setDraft(d => ({ ...d, name: v }))} placeholder="Haemoglobin" />
              <Field label="LHIMS measure id" value={draft.measureId} type="number" onValue={v => setDraft(d => ({ ...d, measureId: v }))} placeholder="3" />
              <div className="mw-actions">
                <button className="btn ghost" disabled={busy === 'measures' || !draft.name.trim() || !draft.measureId.trim()}
                  onClick={() => { const next = [...rows, draft]; setRows(next); setDraft({ name: '', measureId: '' }); void save(next, mapKey); }}>
                  <Plus size={13} /> Add
                </button>
                <button className="btn" disabled={busy === 'measures'} onClick={() => void save(rows, mapKey)}>
                  {busy === 'measures' ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save the ids
                </button>
              </div>
            </div>
          )}

          {chosen && (
            <table className="data-table mw-table">
              <thead><tr><th>In the map</th><th>LHIMS measure id</th><th>Overridden here</th></tr></thead>
              <tbody>
                {chosen.measures.map(measure => {
                  const override = rows.find(r => r.name.toUpperCase() === (measure.label ?? measure.code).toUpperCase());
                  return (
                    <tr key={measure.code}>
                      <td><strong>{measure.label ?? measure.code}</strong></td>
                      <td>{measure.measureId}</td>
                      <td>{override ? <span className="mw-chip t-info">{override.measureId}</span> : <span className="mw-sub">—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------- a LIS destination */
type DestinationMapping = {
  id: number; destination_id: number; source_code: string;
  target_code: string | null; target_name: string | null; target_unit: string | null;
  factor: number | null; offset_value: number | null; decimals: number | null;
  value_map: Record<string, string>; is_required: number; is_active: number; note: string | null;
};

const BLANK_MAPPING = {
  sourceCode: '', targetCode: '', targetName: '', targetUnit: '',
  factor: '', decimals: '', required: false,
};

/**
 * What a destination calls each parameter, and in what unit.
 *
 * The third vocabulary, and the one with teeth: a destination that stores
 * results against its own test codes gets nothing for a code nobody has
 * mapped. SECHLIMS withholds it and names it on the delivery rather than
 * sending the analyser's word and hoping — a haemoglobin filed under whatever
 * test happened to answer to "HGB" at the far end is not a near miss.
 *
 * It lived beside the routing rules, where it was a register one could add a
 * blank row to and delete a row from. It is editable here: the code, the name,
 * the unit, a linear factor and the decimals, which is what a destination with
 * its own vocabulary actually needs.
 */
function ToDestination({ destinations, canConfigure, busy, setBusy, onError, onNotice }: {
  destinations: Destination[]; canConfigure: boolean; busy: string | null;
  setBusy: (v: string | null) => void; onError: (m: string | null) => void; onNotice: (m: string | null) => void;
}) {
  // A protected destination is one SECHLIMS deliberately stays away from.
  const usable = useMemo(() => destinations.filter(d => !d.is_protected), [destinations]);
  const [forId, setForId] = useState('');
  const [rows, setRows] = useState<DestinationMapping[]>([]);
  const [observed, setObserved] = useState<Array<{ code: string; count: number }>>([]);
  const [draft, setDraft] = useState(BLANK_MAPPING);

  const load = useCallback(async (destinationId: string) => {
    if (!destinationId) { setRows([]); setObserved([]); return; }
    try {
      const data = await apiRead<{ mappings: DestinationMapping[]; observedCodes: Array<{ code: string; count: number }> }>(
        `/middleware/destinations/${destinationId}/mappings`, { mappings: [], observedCodes: [] });
      setRows(data.mappings);
      setObserved(data.observedCodes);
    } catch (e) { onError(errorText(e)); }
  }, [onError]);

  useEffect(() => { void load(forId); }, [forId, load]);

  async function save(row: typeof BLANK_MAPPING) {
    if (!forId || !row.sourceCode.trim()) { onError('Name the code the analyser sends.'); return; }
    setBusy(`d${row.sourceCode}`); onError(null);
    try {
      await api(`/middleware/destinations/${forId}/mappings`, {
        method: 'POST',
        body: JSON.stringify({ rows: [{
          sourceCode: row.sourceCode.trim(),
          targetCode: row.targetCode.trim() || null,
          targetName: row.targetName.trim() || null,
          targetUnit: row.targetUnit.trim() || null,
          factor: row.factor.trim() ? Number(row.factor) : null,
          decimals: row.decimals.trim() ? Number(row.decimals) : null,
          required: row.required,
          active: true,
        }] }),
      });
      onNotice(`${row.sourceCode} mapped.`);
      setDraft(BLANK_MAPPING);
      await load(forId);
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  async function remove(id: number) {
    setBusy(`d${id}`); onError(null);
    try { await api(`/middleware/mappings/${id}`, { method: 'DELETE', body: JSON.stringify({}) }); await load(forId); }
    catch (e) { onError(errorText(e)); }
    finally { setBusy(null); }
  }

  const unmapped = observed.filter(entry => !rows.some(r => r.source_code.toUpperCase() === entry.code.toUpperCase()));

  return (
    <Panel
      title="What a connected system calls each parameter"
      subtitle="Per destination. A code with no mapping is withheld and named on the delivery, never filed under a guess."
    >
      {!usable.length ? (
        <Note>No destination is configured. One is added under Destinations before its codes can be mapped.</Note>
      ) : (
        <div className="mw-inset mw-grid">
          <Pick label="Destination" value={forId} onValue={setForId} wide
            options={usable.map(d => ({ key: String(d.id), label: `${d.name}${d.state ? ` · ${d.state}` : ''}` }))}
            blank="Choose a destination" />
        </div>
      )}

      {!forId ? null : (
        <>
          {!rows.length ? (
            <Note>
              No mapping is defined, so every result goes with the analyser&rsquo;s own test code and unit. That is
              correct for a system that already speaks the analyser&rsquo;s codes.
            </Note>
          ) : (
            <table className="data-table mw-table">
              <thead>
                <tr><th>The analyser sends</th><th>It is filed as</th><th>Name</th><th>Unit</th><th>Factor</th><th>Decimals</th><th>Required</th><th /></tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.id} className={row.target_code ? undefined : 'mw-row-warn'}>
                    <td className="mono"><strong>{row.source_code}</strong></td>
                    <td className="mono">{row.target_code ?? <span className="t-warn">not set — withheld</span>}</td>
                    <td>{row.target_name ?? '—'}</td>
                    <td>{row.target_unit ?? '—'}</td>
                    <td className="num">{row.factor ?? '—'}</td>
                    <td className="num">{row.decimals ?? '—'}</td>
                    <td>{row.is_required ? 'Yes' : '—'}</td>
                    <td className="mw-row-actions">
                      {canConfigure && (
                        <>
                          <button className="btn ghost" onClick={() => setDraft({
                            sourceCode: row.source_code,
                            targetCode: row.target_code ?? '',
                            targetName: row.target_name ?? '',
                            targetUnit: row.target_unit ?? '',
                            factor: row.factor == null ? '' : String(row.factor),
                            decimals: row.decimals == null ? '' : String(row.decimals),
                            required: row.is_required === 1,
                          })}>Edit</button>
                          <button className="btn ghost" disabled={busy === `d${row.id}`} onClick={() => void remove(row.id)}>
                            <Trash2 size={12} />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {canConfigure && (
            <div className="mw-inset mw-grid">
              <Field label="The analyser sends" value={draft.sourceCode} onValue={v => setDraft(d => ({ ...d, sourceCode: v }))} placeholder="HGB" />
              <Field label="File it as" value={draft.targetCode} onValue={v => setDraft(d => ({ ...d, targetCode: v }))} placeholder="the destination's own code" />
              <Field label="Name there" value={draft.targetName} onValue={v => setDraft(d => ({ ...d, targetName: v }))} />
              <Field label="Unit there" value={draft.targetUnit} onValue={v => setDraft(d => ({ ...d, targetUnit: v }))} placeholder="g/dL" />
              <Field label="Multiply by" value={draft.factor} type="number" onValue={v => setDraft(d => ({ ...d, factor: v }))} hint="For a destination that stores a different unit." />
              <Field label="Decimals" value={draft.decimals} type="number" onValue={v => setDraft(d => ({ ...d, decimals: v }))} />
              <Switch label="The destination must receive this one"
                checked={draft.required} onChange={v => setDraft(d => ({ ...d, required: v }))}
                hint="Its absence fails the delivery loudly, rather than quietly." />
              <div className="mw-actions">
                <button className="btn" disabled={busy?.startsWith('d') || !draft.sourceCode.trim()} onClick={() => void save(draft)}>
                  {busy?.startsWith('d') ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save this mapping
                </button>
                {draft.sourceCode && (
                  <button className="btn ghost" onClick={() => setDraft(BLANK_MAPPING)}>Clear</button>
                )}
              </div>
            </div>
          )}

          {unmapped.length > 0 && (
            <>
              <h5 className="mw-side-head">Codes that have arrived and are not mapped</h5>
              <Note tone="warn">
                These go with the analyser&rsquo;s own code, and the receiving system decides what to do with each.
                Press one to start mapping it.
              </Note>
              <ul className="mw-chips">
                {unmapped.slice(0, 40).map(entry => (
                  <li key={entry.code}>
                    <button type="button" className="mw-chip t-info" disabled={!canConfigure}
                      onClick={() => setDraft({ ...BLANK_MAPPING, sourceCode: entry.code })}>
                      {entry.code} <span className="mw-sub">{entry.count}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Panel>
  );
}


/* ============================================================================
   The standard set, for a link with no model
   ----------------------------------------------------------------------------
   A link saved without a model understands nothing, and this screen used to
   say so and stop. Choosing the discipline here copies that discipline's
   starting set onto the link in one action — the same set a "not listed"
   model would have loaded — so the laboratory is editing a full table rather
   than typing one out.

   It is copied ONTO the link rather than pointing the link at a model,
   because the link may already have names on it that somebody chose
   deliberately. Those win: the set fills the gaps around them.
   ========================================================================= */
function StandardSet({ busy, onApply }: {
  busy: boolean;
  onApply: (analytes: Record<string, string>, units: Record<string, string>) => Promise<void>;
}) {
  const [sets, setSets] = useState<Array<{
    discipline: string; label: string;
    analytes: Record<string, string>; units: Record<string, string>;
  }>>([]);
  const [chosen, setChosen] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const data = await apiRead<{ defaults: typeof sets }>('/instrument-links/models', { defaults: [] } as any);
        setSets(data.defaults ?? []);
      } catch { /* the link can still be mapped by hand */ }
    })();
  }, []);

  if (!sets.length) return null;
  const set = sets.find(s => s.discipline === chosen) ?? null;

  return (
    <div className="mw-inset mw-grid">
      <Pick
        label="What does this analyser measure?" value={chosen} onValue={setChosen} wide
        blank="Choose a discipline"
        options={sets.map(s => ({
          key: s.discipline,
          label: `${s.label} — ${Object.keys(s.analytes).length} codes`,
        }))}
      />
      <div className="mw-actions">
        <button className="btn ghost" disabled={!set || busy}
          onClick={() => { if (set) void onApply(set.analytes, set.units); }}>
          <Plus size={13} /> Use this set
        </button>
      </div>
    </div>
  );
}

/* ============================================================================
   Calculated parameters
   ----------------------------------------------------------------------------
   The formulae for parameters no analyser measures. Each input declares the
   unit its equation was written for, so whatever unit a machine reports in,
   the equation is fed the number it expects — one equation serves every
   analyser in the laboratory.
   ========================================================================= */
interface FormulaRow {
  key: string;
  name: string;
  aliases: string[];
  unit: string | null;
  inputs: Array<{ name: string; analyte: string; unit: string | null }>;
  needs: string[];
  expression: string;
  validWhen?: string | null;
  invalidNote?: string | null;
  group?: string | null;
  active: boolean;
  source: string;
  builtIn: boolean;
}

const BLANK_FORMULA: FormulaRow = {
  key: '', name: '', aliases: [], unit: '', inputs: [], needs: [],
  expression: '', validWhen: '', invalidNote: '', group: '', active: true, source: '', builtIn: false,
};

function CalculatedParameters({ onError, onNotice, mayEdit, mayRemove }: {
  onError: (message: string | null) => void;
  onNotice: (message: string) => void;
  mayEdit: boolean;
  mayRemove: boolean;
}) {
  const [rows, setRows] = useState<FormulaRow[] | null>(null);
  const [editing, setEditing] = useState<FormulaRow | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setRows((await api<{ formulas: FormulaRow[] }>('/result-filler/formulas')).formulas); }
    catch { /* the panel simply does not appear */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!rows) return null;

  async function act(run: () => Promise<unknown>, note: string) {
    setBusy(true); onError(null);
    try { await run(); onNotice(note); await load(); setEditing(null); }
    catch (e) { onError(errorText(e)); }
    finally { setBusy(false); }
  }

  const set = (patch: Partial<FormulaRow>) => setEditing(current => (current ? { ...current, ...patch } : current));

  return (
    <>
      <ExtremeLimits {...{ onError, onNotice, mayEdit }} />
      <Panel
        title="Calculated parameters"
        subtitle="Parameters worked out from results and patient details rather than measured. Each populates its box alongside the measured results."
        actions={mayEdit && <button className="btn" onClick={() => setEditing({ ...BLANK_FORMULA })}><Plus size={13} /> Add a formula</button>}
      >
        {!rows.length ? <Note>No formula is configured.</Note> : (
          <table className="data-table mw-table">
            <thead>
              <tr><th>Parameter</th><th>Formula</th><th>Needs</th><th>Unit</th><th>State</th><th /></tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.key}>
                  <td>
                    <strong>{row.name}</strong>
                    {row.group && <div className="mw-sub">One of several for {row.group.replace(/_/g, ' ')}</div>}
                  </td>
                  <td><code className="mw-code">{row.expression}</code></td>
                  <td>{row.needs.length ? row.needs.join(', ') : '—'}</td>
                  <td>{row.unit || '—'}</td>
                  <td>{row.active ? 'Active' : 'Disabled'}</td>
                  <td className="mw-right">
                    {mayEdit && (
                      <button className="btn ghost" disabled={busy} onClick={() => setEditing(row)}>Edit</button>
                    )}
                    {mayEdit && (
                      <button
                        className="btn ghost"
                        disabled={busy}
                        onClick={() => void act(
                          () => api(`/result-filler/formulas/${row.key}`, { method: 'PUT', body: JSON.stringify({ ...row, active: !row.active }) }),
                          `${row.name} ${row.active ? 'disabled' : 'enabled'}.`)}
                      >{row.active ? 'Disable' : 'Enable'}</button>
                    )}
                    {mayRemove && !row.builtIn && (
                      <button
                        className="btn ghost"
                        disabled={busy}
                        onClick={() => void act(() => api(`/result-filler/formulas/${row.key}`, { method: 'DELETE' }), `${row.name} removed.`)}
                      >Remove</button>
                    )}
                    {mayEdit && row.builtIn && (
                      <button
                        className="btn ghost"
                        disabled={busy}
                        onClick={() => void act(() => api(`/result-filler/formulas/${row.key}/restore`, { method: 'POST' }), `${row.name} restored.`)}
                      >Restore</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      {editing && (
        <Panel
          title={editing.key ? `Edit ${editing.name}` : 'New formula'}
          subtitle="Each input names a parameter and the unit the equation expects. The reading is converted to that unit before the equation sees it."
        >
          <div className="mw-grid">
            <Field label="Parameter name" value={editing.name} onValue={value => set({ name: value })}
              hint="What a result field for it is called, for instance eGFR." />
            <Field label="Unit" value={editing.unit ?? ''} onValue={value => set({ unit: value })}
              hint="The unit the equation produces. Leave empty for a ratio." />
            <Field label="Other names on forms" value={editing.aliases.join(', ')}
              onValue={value => set({ aliases: value.split(',').map(a => a.trim()).filter(Boolean) })}
              hint="Comma separated, for forms that label the box differently." wide />
            <Field label="Formula" value={editing.expression} onValue={value => set({ expression: value })}
              hint="Arithmetic over the input names, plus age, female and male. For instance: urea / creatinine" wide />
            <Field label="Inputs" value={editing.inputs.map(i => `${i.name}=${i.analyte}${i.unit ? ` in ${i.unit}` : ''}`).join('; ')}
              onValue={value => set({
                inputs: value.split(';').map(part => {
                  const [left, right = ''] = part.split('=');
                  const [analyte, unit] = right.split(/\s+in\s+/);
                  return { name: (left || '').trim(), analyte: (analyte || '').trim(), unit: (unit || '').trim() || null };
                }).filter(input => input.name && input.analyte),
              })}
              hint="Semicolon separated, as name=Parameter in unit. For instance: urea=Urea in mmol/L; creatinine=Creatinine in mmol/L" wide />
            <Field label="Patient details needed" value={editing.needs.join(', ')}
              onValue={value => set({ needs: value.split(',').map(n => n.trim()).filter(Boolean) })}
              hint="Comma separated: age, sex, weight, height. Leave empty where the equation needs none." />
            <Field label="Only when" value={editing.validWhen ?? ''} onValue={value => set({ validWhen: value })}
              hint="A condition that must hold, for instance age >= 18. Leave empty to apply always." />
            <Field label="Why not reported" value={editing.invalidNote ?? ''} onValue={value => set({ invalidNote: value })}
              hint="Shown when the condition does not hold." wide />
            <Field label="Group" value={editing.group ?? ''} onValue={value => set({ group: value })}
              hint="Formulae sharing a group report the same parameter; only one is active at a time." />
            <Field label="Source" value={editing.source} onValue={value => set({ source: value })}
              hint="Where the equation comes from. Kept with every result it produces." wide />
          </div>
          <div className="pr-btns">
            <button className="btn ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
            <button
              className="btn"
              disabled={busy || !editing.name.trim() || !editing.expression.trim()}
              onClick={() => void act(
                () => (editing.key
                  ? api(`/result-filler/formulas/${editing.key}`, { method: 'PUT', body: JSON.stringify(editing) })
                  : api('/result-filler/formulas', { method: 'POST', body: JSON.stringify(editing) })),
                `${editing.name} saved.`)}
            >Save</button>
          </div>
        </Panel>
      )}
    </>
  );
}

/* ============================================================================
   Reporting precision
   ----------------------------------------------------------------------------
   How many decimal places each parameter is written to. An analyser sends
   every figure its arithmetic produced — albumin as 24.7643 g/L — and no assay
   measures albumin to four decimal places. The built-in convention applies
   unless this laboratory reports otherwise.
   ========================================================================= */
interface PrecisionPayload {
  overrides: Record<string, number>;
  maxDecimals: number;
  parameters: Array<{ analyte: string; unit: string | null; decimals: number | null; kind?: 'measured' | 'calculated' }>;
}

function ReportingPrecision({ onError, onNotice, mayEdit }: {
  onError: (message: string | null) => void;
  onNotice: (message: string) => void;
  mayEdit: boolean;
}) {
  const [payload, setPayload] = useState<PrecisionPayload | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [extra, setExtra] = useState({ analyte: '', unit: '', decimals: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<PrecisionPayload>('/result-filler/reporting-precision');
      setPayload(data);
      setDraft(Object.fromEntries(Object.entries(data.overrides).map(([k, v]) => [k, String(v)])));
    } catch { /* the panel simply does not appear */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!payload) return null;

  const keyOf = (analyte: string, unit: string | null) => `${analyte.toUpperCase()}|${(unit ?? '').toUpperCase()}`;

  async function save() {
    setBusy(true); onError(null);
    try {
      const overrides: Record<string, number> = {};
      for (const [key, value] of Object.entries(draft)) {
        const text = String(value).trim();
        if (!text) continue;
        overrides[key] = Number(text);
      }
      const saved = await api<{ overrides: Record<string, number> }>(
        '/result-filler/reporting-precision', { method: 'PUT', body: JSON.stringify({ overrides }) });
      setPayload(current => (current ? { ...current, overrides: saved.overrides } : current));
      onNotice('Reporting precision saved. It applies to every fill from now on.');
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(false); }
  }

  return (
    <Panel
      title="Reporting precision"
      subtitle="Decimal places each parameter is written to. Blank follows the standard convention for that unit."
      actions={mayEdit && (
        <>
          <button className="btn ghost" disabled={busy} onClick={() => setDraft({})}>Clear overrides</button>
          <button className="btn" disabled={busy} onClick={() => void save()}>Save</button>
        </>
      )}
    >
      {!payload.parameters.length ? <Note>No transmission has arrived yet, so there is nothing to set.</Note> : (
        <table className="data-table mw-table">
          <thead>
            <tr><th>Parameter</th><th>Unit</th><th>Source</th><th>Decimal places</th><th>Override</th></tr>
          </thead>
          <tbody>
            {payload.parameters.map(row => {
              const key = keyOf(row.analyte, row.unit);
              const override = draft[key] ?? '';
              return (
                <tr key={key}>
                  <td>{row.analyte}</td>
                  <td>{row.unit ?? '—'}</td>
                  <td>{row.kind === 'calculated' ? 'Calculated' : 'Measured'}</td>
                  <td>{row.decimals === null ? 'as received' : row.decimals}</td>
                  <td>
                    <input
                      type="number"
                      min={0}
                      max={payload.maxDecimals}
                      value={override}
                      disabled={!mayEdit}
                      placeholder={row.decimals === null ? '—' : String(row.decimals)}
                      onChange={event => setDraft(current => {
                        const next = { ...current };
                        if (!event.target.value.trim()) delete next[key];
                        else next[key] = event.target.value;
                        return next;
                      })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Note>
        The analyser's own figure is kept on the record unchanged; this is only how a result is written into a form.
        A reading that would round away to zero keeps enough places to remain a number.
      </Note>
      {mayEdit && (
        <div className="mw-inset mw-grid">
          <Field
            label="A parameter not listed above"
            value={extra.analyte}
            onValue={value => setExtra(current => ({ ...current, analyte: value }))}
            placeholder="Parameter name"
            hint="For a parameter no transmission has carried yet."
          />
          <Field
            label="Unit"
            value={extra.unit}
            onValue={value => setExtra(current => ({ ...current, unit: value }))}
            placeholder="Leave empty to apply to every unit"
          />
          <Field
            label="Decimal places"
            value={extra.decimals}
            onValue={value => setExtra(current => ({ ...current, decimals: value }))}
            type="number"
          />
          <div className="mw-actions">
            <button
              className="btn"
              disabled={busy || !extra.analyte.trim() || extra.decimals === ''}
              onClick={() => {
                const key = `${extra.analyte.trim().toUpperCase()}${extra.unit.trim() ? `|${extra.unit.trim().toUpperCase()}` : ''}`;
                setDraft(current => ({ ...current, [key]: extra.decimals }));
                setExtra({ analyte: '', unit: '', decimals: '' });
              }}
            >Add</button>
          </div>
        </div>
      )}
    </Panel>
  );
}


/* ============================================================================
   Results too extreme to calculate from
   ----------------------------------------------------------------------------
   A urea:creatinine ratio divided by a creatinine of 8 umol/L is
   arithmetically fine and clinically meaningless: a diluted sample, a short
   draw, a decimal point in the wrong place. The ratio built on it reaches a
   patient's record looking like a finding.

   A reading outside these limits does not silently produce a calculated
   result. Everything that does not depend on it still populates, and the
   calculations that do are held on the panel with the reason, for the person
   at the bench to confirm or leave.
   ========================================================================= */
interface ExtremeLimit {
  analyte: string;
  unit: string;
  low: number | null;
  high: number | null;
  note: string;
}

const BLANK_LIMIT: ExtremeLimit = { analyte: '', unit: '', low: null, high: null, note: '' };

function ExtremeLimits({ onError, onNotice, mayEdit }: {
  onError: (message: string | null) => void;
  onNotice: (message: string) => void;
  mayEdit: boolean;
}) {
  const [limits, setLimits] = useState<ExtremeLimit[] | null>(null);
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<{ limits: ExtremeLimit[]; custom: boolean }>('/result-filler/extreme-limits');
      setLimits(data.limits);
      setCustom(data.custom);
    } catch { /* the panel simply does not appear */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!limits) return null;

  const edit = (index: number, patch: Partial<ExtremeLimit>) =>
    setLimits(current => (current ?? []).map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const number = (value: string): number | null => (value.trim() === '' ? null : Number(value));

  async function save(next: ExtremeLimit[] | null) {
    setBusy(true); onError(null);
    try {
      await api('/result-filler/extreme-limits', { method: 'PUT', body: JSON.stringify({ limits: next }) });
      onNotice(next === null ? 'The built-in limits are back.' : 'Limits saved.');
      await load();
    } catch (e) { onError(errorText(e)); }
    finally { setBusy(false); }
  }

  return (
    <Panel
      title="Results too extreme to calculate from"
      subtitle={custom
        ? 'Set by this laboratory. A reading outside these limits holds the calculations that depend on it until somebody at the bench confirms it.'
        : 'The built-in limits. A reading outside them holds the calculations that depend on it until somebody at the bench confirms it.'}
      actions={mayEdit && (
        <>
          <button className="btn ghost" disabled={busy} onClick={() => void save(null)}>Restore defaults</button>
          <button className="btn ghost" disabled={busy}
            onClick={() => setLimits(current => [...(current ?? []), { ...BLANK_LIMIT }])}>
            <Plus size={13} /> Add a limit
          </button>
          <button className="btn" disabled={busy} onClick={() => void save(limits)}>Save</button>
        </>
      )}
    >
      {!limits.length ? <Note>No limit is set, so every figure calculates.</Note> : (
        <table className="data-table mw-table">
          <thead>
            <tr><th>Parameter</th><th>Unit</th><th>Hold below</th><th>Hold above</th><th>What to tell the bench</th><th /></tr>
          </thead>
          <tbody>
            {limits.map((row, index) => (
              <tr key={index}>
                <td><input value={row.analyte} disabled={!mayEdit} placeholder="CREATININE"
                  onChange={e => edit(index, { analyte: e.target.value.toUpperCase() })} /></td>
                <td><input value={row.unit} disabled={!mayEdit} placeholder="umol/L"
                  onChange={e => edit(index, { unit: e.target.value })} /></td>
                <td><input type="number" step="any" value={row.low ?? ''} disabled={!mayEdit}
                  onChange={e => edit(index, { low: number(e.target.value) })} /></td>
                <td><input type="number" step="any" value={row.high ?? ''} disabled={!mayEdit}
                  onChange={e => edit(index, { high: number(e.target.value) })} /></td>
                <td><input value={row.note} disabled={!mayEdit}
                  onChange={e => edit(index, { note: e.target.value })} /></td>
                <td>
                  {mayEdit && (
                    <button className="btn ghost" disabled={busy}
                      onClick={() => setLimits(current => (current ?? []).filter((_, i) => i !== index))}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Note>
        A limit is read against the unit beside it, so the same parameter needs one row per unit an analyser
        may send it in: 15 umol/L and 0.17 mg/dL are the same creatinine. Leave a bound empty for no limit in
        that direction.
      </Note>
    </Panel>
  );
}
