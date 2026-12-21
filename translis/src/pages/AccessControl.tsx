import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, User, Users } from 'lucide-react';
import { api, errorText } from '../../../src/services/api';
import TextField from '../../../src/components/ui/TextField';
import { Notice } from '../../../src/components/ui/Feedback';
import { LEVEL_ACTIONS, LEVEL_HINTS, LEVEL_LABELS, type AccessLevel } from '../../../shared/constants/features';

/**
 * Access Control.
 *
 * SECHLIMS's model, for the part of it TransLis has: a level on each area of
 * the middleware for each profile, and a decision about one person that
 * supersedes their profile. Authorising reports is a switch of its own, so a
 * level on the reports area never brings it with it.
 *
 * Administrators hold every right, Settings and Analyser Sync & Interfacing
 * included; only whether they authorise reports is set here.
 */

type Area = { key: string; label: string; desc: string; sensitive: boolean };
type Profile = { name: string; administrator: boolean; accounts: number; levels: Record<string, AccessLevel>; authorises: boolean };
type Account = {
  id: number; username: string; fullName: string; profile: string; administrator: boolean; isActive: boolean;
  levels: Record<string, { own: AccessLevel | null; effective: AccessLevel }>;
  authorise: { own: boolean | null; effective: boolean };
  decisions: number;
};
type Catalogue = { areas: Area[]; levels: AccessLevel[]; profiles: Profile[]; accounts: Account[] };
type Subject = { kind: 'profile'; name: string } | { kind: 'account'; id: number };

const REPORTS = 'analyser_middleware.reports';
const ADMINISTRATOR_NOTE = 'An administrator holds every right in TransLis, Settings and Analyser Sync & Interfacing included. Only whether they authorise reports is set here.';

/** The actions a level allows on an area. Authorising is never one of them here. */
function actionsOf(key: string, level: AccessLevel): string[] {
  return LEVEL_ACTIONS[level].filter(action => !(key === REPORTS && action === 'approve'));
}

type Choice = AccessLevel | 'inherit';

function Picker<T extends string>({ value, options, label, labelOf, hintOf, tone, disabled, onChange }: {
  value: T; options: T[]; label: string;
  labelOf: (option: T) => string; hintOf?: (option: T) => string;
  tone: string; disabled?: boolean; onChange: (option: T) => void;
}) {
  return (
    <div className={`lvl-picker tl-picker ${tone}`} role="group" aria-label={label}>
      {options.map(option => (
        <button key={option} type="button" disabled={disabled} aria-pressed={value === option}
          className={value === option ? 'active' : ''} title={hintOf?.(option)}
          onClick={() => { if (option !== value) onChange(option); }}>
          {labelOf(option)}
        </button>
      ))}
    </div>
  );
}

export default function AccessControl() {
  const [data, setData] = useState<Catalogue | null>(null);
  const [subject, setSubject] = useState<Subject>({ kind: 'profile', name: 'Staff' });
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setData(await api<Catalogue>('/translis/access')); }
    catch (e) { setError(errorText(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(url: string, body: Record<string, unknown>, busyKey: string, said: string) {
    setBusy(busyKey); setError(null); setNotice(null);
    try {
      setData(await api<Catalogue>(url, { method: 'PUT', body: JSON.stringify(body) }));
      setNotice(said);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }

  const people = useMemo(() => {
    const q = find.trim().toLowerCase();
    return (data?.accounts ?? []).filter(a => !q || a.fullName.toLowerCase().includes(q) || a.username.toLowerCase().includes(q));
  }, [data, find]);

  if (!data) {
    return <div className="card">{error ? <Notice kind="error">{error}</Notice> : <p className="muted">Loading…</p>}</div>;
  }

  const profile = subject.kind === 'profile' ? data.profiles.find(p => p.name === subject.name) ?? null : null;
  const account = subject.kind === 'account' ? data.accounts.find(a => a.id === subject.id) ?? null : null;
  const accountProfile = account ? data.profiles.find(p => p.name === account.profile) ?? null : null;
  const fixed = Boolean(profile?.administrator || account?.administrator);
  const areaLabel = (key: string) => data.areas.find(a => a.key === key)?.label ?? key;
  const levelLabel = (level: Choice) => level === 'inherit' ? 'Follow profile' : LEVEL_LABELS[level];

  /** The level a row shows, and where it comes from. */
  const rowLevel = (key: string): Choice => {
    if (profile) return profile.levels[key];
    if (account?.administrator) return account.levels[key].effective;
    return account?.levels[key].own ?? 'inherit';
  };

  function setLevel(key: string, level: Choice) {
    if (profile) {
      void save(`/translis/access/profiles/${encodeURIComponent(profile.name)}`, { area: key, level }, key,
        `${profile.name}: ${levelLabel(level)} on ${areaLabel(key)}.`);
    } else if (account) {
      void save(`/translis/access/accounts/${account.id}`, { area: key, level }, key, level === 'inherit'
        ? `${account.fullName} follows the ${account.profile} profile on ${areaLabel(key)} again.`
        : `${account.fullName}: ${levelLabel(level)} on ${areaLabel(key)}.`);
    }
  }

  function setAuthorise(choice: 'yes' | 'no' | 'inherit') {
    if (profile) {
      void save(`/translis/access/profiles/${encodeURIComponent(profile.name)}`, { authorises: choice === 'yes' }, 'authorise',
        choice === 'yes' ? `The ${profile.name} profile authorises reports.` : `The ${profile.name} profile does not authorise reports.`);
    } else if (account) {
      void save(`/translis/access/accounts/${account.id}`, { authorise: choice === 'inherit' ? null : choice === 'yes' }, 'authorise',
        choice === 'inherit' ? `${account.fullName} follows the ${account.profile} profile on authorising reports again.`
          : choice === 'yes' ? `${account.fullName} authorises reports.` : `${account.fullName} does not authorise reports.`);
    }
  }

  const granted = data.areas.filter(area => {
    const level = rowLevel(area.key);
    const shown = level === 'inherit' && account ? account.levels[area.key].effective : level;
    return shown !== 'none';
  }).length;

  const authoriseValue: 'yes' | 'no' | 'inherit' = profile
    ? (profile.authorises ? 'yes' : 'no')
    : account?.authorise.own === null ? 'inherit' : account?.authorise.own ? 'yes' : 'no';
  const reportsInEffect: AccessLevel = account ? account.levels[REPORTS].effective : profile?.levels[REPORTS] ?? 'none';

  return (
    <div className="ac-body">
      <aside className="ac-subjects">
        <div className="ac-subject-head"><Users size={14} /> Access profiles</div>
        <div className="ac-subject-list">
          {data.profiles.map(p => (
            <button key={p.name} type="button" className={profile?.name === p.name ? 'active' : ''}
              onClick={() => { setSubject({ kind: 'profile', name: p.name }); setNotice(null); setError(null); }}>
              <strong>{p.name}</strong>
              <span>{p.accounts} {p.accounts === 1 ? 'account' : 'accounts'}{p.authorises ? ' · authorises reports' : ''}</span>
            </button>
          ))}
        </div>
        <div className="ac-subject-head"><User size={14} /> People</div>
        <div className="tl-find">
          <TextField value={find} onValue={setFind} placeholder="Find a person" aria-label="Find a person" />
        </div>
        <div className="ac-subject-list">
          {people.map(a => (
            <button key={a.id} type="button" className={account?.id === a.id ? 'active' : ''}
              onClick={() => { setSubject({ kind: 'account', id: a.id }); setNotice(null); setError(null); }}>
              <strong>{a.fullName}</strong>
              <span>
                {a.profile}
                {!a.isActive ? ' · suspended' : ''}
                {a.decisions > 0 ? ` · ${a.decisions} individual ${a.decisions === 1 ? 'decision' : 'decisions'}` : ''}
              </span>
            </button>
          ))}
          {people.length === 0 && <p className="muted" style={{ padding: 12, margin: 0, fontSize: 12.5 }}>Nobody matches.</p>}
        </div>
      </aside>

      <section className="ac-areas">
        <div className="ac-areas-head">
          <div>
            <h3>{profile ? `${profile.name} profile` : account?.fullName}</h3>
            <p className="muted">
              {granted} of {data.areas.length} areas granted
              {profile && <> · {profile.accounts} {profile.accounts === 1 ? 'account' : 'accounts'}</>}
              {account && <> · <code>{account.username}</code> · {account.profile} profile
                {account.decisions > 0 && <> · {account.decisions} individual {account.decisions === 1 ? 'decision' : 'decisions'}</>}</>}
            </p>
          </div>
        </div>

        {error && <Notice kind="error">{error}</Notice>}
        {notice && <Notice kind="success">{notice}</Notice>}
        {fixed && <Notice kind="info">{ADMINISTRATOR_NOTE}</Notice>}
        {account && !account.isActive && (
          <Notice kind="warn">This account is suspended and reaches nothing until it is restored under Accounts.</Notice>
        )}
        {account && !account.administrator && (
          <p className="hint" style={{ margin: 0 }}>
            A decision made here for {account.fullName} supersedes the {account.profile} profile, to grant or to withdraw.
            Choose Follow profile to remove it.
          </p>
        )}

        <div className="ac-group">
          <div className="ac-group-head"><h4>Analyser Transmission &amp; Middleware</h4></div>
          <ul className="ac-list">
            {data.areas.map(area => {
              const level = rowLevel(area.key);
              const shown: AccessLevel = level === 'inherit' ? (account?.levels[area.key].effective ?? 'none') : level;
              const open = expanded === area.key;
              const fromProfile = account && accountProfile ? accountProfile.levels[area.key] : null;
              const inEffect = account ? account.levels[area.key].effective : null;
              return (
                <li key={area.key} className={`ac-row${area.sensitive ? ' sensitive' : ''}`}>
                  <div className="ac-row-main">
                    <div className="ac-row-title">
                      {area.label}
                      {area.sensitive && <span className="ac-tag warn">Sensitive</span>}
                      {account && !account.administrator && account.levels[area.key].own && <span className="ac-tag">Individual decision</span>}
                    </div>
                    <p>{area.desc}</p>
                    <button type="button" className="ac-advanced-toggle" onClick={() => setExpanded(open ? null : area.key)}>
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {open ? 'Hide' : 'Show'} exact actions
                    </button>
                    {open && (
                      <div className="ac-advanced">
                        {actionsOf(area.key, 'full').map(action => {
                          const on = actionsOf(area.key, shown).includes(action);
                          return <span key={action} className={`ac-act ${on ? 'on' : 'off'}`}>{action.replace('_', ' / ')}</span>;
                        })}
                      </div>
                    )}
                  </div>
                  <div className="ac-row-control">
                    <Picker<Choice>
                      value={level}
                      options={account && !account.administrator ? ['inherit', ...data.levels] : data.levels}
                      label={`Access to ${area.label}`}
                      labelOf={levelLabel}
                      hintOf={option => option === 'inherit' ? 'Follow the profile: no decision for this person.' : LEVEL_HINTS[option]}
                      tone={`lvl-${level}`}
                      disabled={fixed || busy === area.key}
                      onChange={option => setLevel(area.key, option)} />
                    {account && !account.administrator && (
                      <span className="tl-in-effect">
                        {level === 'inherit'
                          ? <>Profile: {LEVEL_LABELS[fromProfile ?? 'none']}</>
                          : inEffect !== level ? <>In effect: {LEVEL_LABELS[inEffect ?? 'none']}</> : null}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="ac-group">
          <div className="ac-group-head"><h4>Authorising reports</h4></div>
          <ul className="ac-list">
            <li className="ac-row">
              <div className="ac-row-main">
                <div className="ac-row-title">
                  Authorise reports
                  {account && account.authorise.own !== null && <span className="ac-tag">Individual decision</span>}
                </div>
                <p>
                  Signs and authorises a report from the print window; the report then carries the signature, name and
                  designation of the person who authorised it. Set apart from the level on Transmitted result reports, so
                  an authoriser need not be able to change the report design.
                </p>
              </div>
              <div className="ac-row-control">
                <Picker<'yes' | 'no' | 'inherit'>
                  value={authoriseValue}
                  options={account ? ['inherit', 'yes', 'no'] : ['yes', 'no']}
                  label="Authorise reports"
                  labelOf={option => option === 'inherit' ? 'Follow profile' : option === 'yes' ? 'Authorises' : 'Does not authorise'}
                  tone={authoriseValue === 'yes' ? 'lvl-full' : authoriseValue === 'no' ? 'lvl-none' : 'lvl-inherit'}
                  disabled={busy === 'authorise'}
                  onChange={setAuthorise} />
                {account && (
                  <span className="tl-in-effect">
                    {authoriseValue === 'inherit'
                      ? <>Profile: {accountProfile?.authorises ? 'Authorises' : 'Does not authorise'}</>
                      : null}
                    {account.authorise.effective !== (authoriseValue === 'inherit' ? Boolean(accountProfile?.authorises) : authoriseValue === 'yes')
                      ? <> In effect: does not authorise</> : null}
                  </span>
                )}
              </div>
            </li>
          </ul>
        </div>
        {reportsInEffect === 'none' && authoriseValue !== 'no' && (
          <p className="hint" style={{ margin: 0 }}>
            Authorising needs at least View on Transmitted result reports, which {profile ? 'this profile' : 'this person'} does not have.
          </p>
        )}
      </section>
    </div>
  );
}
