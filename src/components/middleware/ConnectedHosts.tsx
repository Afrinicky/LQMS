import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, errorText } from '../../services/api';
import { Facts, Note, Panel, Field, Pick, ago } from './shared';

/**
 * Connected Hosts.
 *
 * OPTIONAL, and off until somebody turns it on. Every installation of either
 * product stands on its own and stays that way unless an administrator here
 * decides otherwise. What follows is for the laboratory that wants it.
 *
 * A unit with two analysers runs two machines, because each piece of analyser
 * software insists on the computer it was installed on. A bench at either
 * machine can populate only from the analyser in front of it, and a patient
 * whose chemistry ran on one and whose haematology ran on the other is filled
 * twice, from two screens.
 *
 * This is where that is settled. One host is named the mother; the others are
 * her children. A child goes on collecting from its own analyser and goes on
 * serving its own benches exactly as it does today, and additionally sends a
 * copy of every transmission to the mother. When a bench asks its own host for
 * a sample that host does not hold, the host asks the mother. Nothing changes
 * in the browser: the extension keeps talking to the host it was installed
 * from.
 *
 * Transmissions cross the network and nothing else. Forms, aliases, calculated
 * parameters and reporting precision stay on the host they were set on — a
 * mother does not reach into a child and change how it works.
 */

type Child = {
  hostKey: string; name: string; product: string | null;
  lastSeenAt: string | null; messages: number; firstSeenAt: string | null;
};

type State = {
  role: 'standalone' | 'mother' | 'child';
  motherUrl: string; hostName: string; hostKey: string;
  secretSet: boolean; product: string;
  waiting: number; sent: number; received: number;
  lastError: string | null;
  children: Child[];
};

const ROLES = [
  { key: 'standalone', label: 'On its own — the default, and no part in any arrangement' },
  { key: 'mother', label: 'The mother — other hosts send their transmissions here' },
  { key: 'child', label: 'A child — this host sends its transmissions to the mother' },
];

export default function ConnectedHosts({ canConfigure }: { canConfigure: boolean }) {
  const [state, setState] = useState<State | null>(null);
  const [form, setForm] = useState({ role: 'standalone', motherUrl: '', hostName: '', secret: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (adopt: boolean) => {
    try {
      const answer = await api<State>('/mesh/settings');
      setState(answer);
      // Only on the first read. Refreshing must not overwrite what is being typed.
      if (adopt) setForm({ role: answer.role, motherUrl: answer.motherUrl, hostName: answer.hostName, secret: '' });
      setError(null);
    } catch (e) { setError(errorText(e)); }
  }, []);

  useEffect(() => { void load(true); }, [load]);
  useEffect(() => {
    const timer = setInterval(() => { void load(false); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);

  async function run(what: () => Promise<string>) {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await what()); await load(false); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  const save = () => run(async () => {
    const body: Record<string, unknown> = {
      role: form.role, motherUrl: form.motherUrl, hostName: form.hostName,
    };
    // A blank box keeps the word that is stored rather than erasing it.
    if (form.secret) body.secret = form.secret;
    await api('/mesh/settings', { method: 'PUT', body: JSON.stringify(body) });
    setForm(f => ({ ...f, secret: '' }));
    return 'Saved.';
  });

  const test = () => run(async () => {
    const answer = await api<{ reached: string; product: string | null }>('/mesh/test', {
      method: 'POST',
      body: JSON.stringify({ motherUrl: form.motherUrl, ...(form.secret ? { secret: form.secret } : {}) }),
    });
    return `Reached ${answer.reached}${answer.product ? ` (${answer.product})` : ''}.`;
  });

  const flush = () => run(async () => {
    const answer = await api<{ pending: number }>('/mesh/flush', { method: 'POST' });
    return answer.pending
      ? `${answer.pending} transmission${answer.pending === 1 ? '' : 's'} still waiting.`
      : 'Everything has been sent.';
  });

  if (!state) return <Panel title="Connected Hosts"><p className="mw-sub">Reading this host's settings.</p></Panel>;

  const isChild = form.role === 'child';
  const isMother = form.role === 'mother';
  /*
   * What follows describes the arrangement as it is SAVED. While the picker
   * holds a part this host has not been given yet, saying anything about how
   * it is going would contradict the picker directly above it.
   */
  const settled = form.role === state.role;

  return <>
    <Panel
      title="This host"
      subtitle="Optional. Every installation stands on its own until somebody here decides otherwise."
    >
      <Note>
        Joining hosts together is a choice, not a requirement. Every installation arrives standing on its own
        and stays that way: it collects from its own analysers and serves its own benches, and nothing leaves it. A laboratory running one machine, or running several that have no reason to share,
        need do nothing on this screen. The arrangement below is for a unit whose analysers sit on different
        machines and whose benches should not have to fill a patient twice. It can be undone by setting this host
        back to standing on its own, and no transmission is lost by doing so.
      </Note>
      <div className="mw-grid">
        <Pick label="Part in the unit" value={form.role} onValue={v => setForm(f => ({ ...f, role: v }))}
          options={ROLES} disabled={!canConfigure} wide />
        {/* It is a name for the other hosts. A host on its own has none. */}
        {form.role !== 'standalone' && (
          <Field label="What this host is called" value={form.hostName}
            onValue={v => setForm(f => ({ ...f, hostName: v }))} disabled={!canConfigure}
            placeholder="Chemistry bench" hint="Shown on the other hosts, so a transmission says which machine it came from." />
        )}
        {isChild && (
          <Field label="The mother's address" value={form.motherUrl}
            onValue={v => setForm(f => ({ ...f, motherUrl: v }))} disabled={!canConfigure}
            placeholder="http://10.10.0.9:4330"
            hint="The address and port the mother answers on, as this machine reaches it over the laboratory network." />
        )}
        {(isChild || isMother) && (
          <Field label="Shared word" value={form.secret} type="password"
            onValue={v => setForm(f => ({ ...f, secret: v }))} disabled={!canConfigure}
            hint={state.secretSet
              ? 'A word is stored. Leave this blank to keep it, or type a new one.'
              : 'At least eight characters. Set the same word on the mother and on every child.'} />
        )}
      </div>
      {canConfigure && (
        <div className="pr-btns">
          <button type="button" className="btn" disabled={busy} onClick={() => void save()}>
            {busy ? <Loader2 size={13} className="pd-spin" /> : null} Save
          </button>
          {isChild && (
            <button type="button" className="secondary" disabled={busy || !form.motherUrl} onClick={() => void test()}>
              Test the connection
            </button>
          )}
          {isChild && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void flush()}>
              Send what is waiting
            </button>
          )}
        </div>
      )}
      {error && <Note tone="warn">{error}</Note>}
      {notice && <Note tone="ok">{notice}</Note>}
      {form.role !== 'standalone' && (
        <Note>
          Transmissions cross the network and nothing else. Forms, aliases, calculated parameters and reporting
          precision stay on the host they were set on.
        </Note>
      )}
    </Panel>

    {settled && state.role === 'child' && (
      <Panel title="Sending to the mother" subtitle="What this host has passed on, and what it is still holding.">
        <Facts items={[
          { label: 'Sent', value: state.sent },
          { label: 'Waiting', value: state.waiting },
          { label: 'Fetched from the mother', value: state.received },
        ]} />
        {state.waiting > 0 && (
          <Note tone="warn">
            {state.waiting} transmission{state.waiting === 1 ? ' is' : 's are'} waiting. They are stored on this host
            and this host's benches can populate from them now; they are sent on as soon as the mother answers.
          </Note>
        )}
        {state.lastError && <Note tone="warn">Last refusal from the mother: {state.lastError}</Note>}
      </Panel>
    )}

    {settled && state.role === 'mother' && (
      <Panel title="Children" subtitle="The hosts sending their transmissions to this one.">
        {state.children.length === 0
          ? <p className="mw-sub">No other host has reported in yet. Set this host's address and shared word on each child.</p>
          : (
            <table className="data-table mw-table">
              <thead>
                <tr><th>Host</th><th>Product</th><th className="num">Transmissions</th><th>Last heard from</th></tr>
              </thead>
              <tbody>
                {state.children.map(child => (
                  <tr key={child.hostKey}>
                    <td>{child.name}</td>
                    <td>{child.product ?? '—'}</td>
                    <td className="num">{child.messages}</td>
                    <td>{ago(child.lastSeenAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        <Facts items={[{ label: 'Received from children', value: state.received }]} />
      </Panel>
    )}

    {settled && state.role === 'standalone' && (
      <Note tone="ok">
        This host stands on its own. It neither sends nor receives, nothing is asked of any other machine, and its
        benches populate from the analysers connected to it — which is how every installation arrives, and a
        perfectly good way to leave it.
      </Note>
    )}

    {!settled && <Note tone="warn">This host has not been given that part yet. Press Save.</Note>}
  </>;
}
