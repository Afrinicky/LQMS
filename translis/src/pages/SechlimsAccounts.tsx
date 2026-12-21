import { useEffect, useRef, useState } from 'react';
import { api, errorText } from '../../../src/services/api';
import { Notice } from '../../../src/components/ui/Feedback';

/**
 * Accounts from SECHLIMS.
 *
 * Read SECHLIMS on this computer or a SECHLIMS backup, see who would be
 * copied and as what, then copy. SECHLIMS is only read: the host copies its
 * database into this installation's own folder before opening it.
 */

type Outcome = 'copy' | 'here' | 'suspended' | 'ended' | 'not_clinical' | 'no_grade' | 'unreadable';

type Found = {
  username: string;
  fullName: string;
  designation: string | null;
  grade: string | null;
  profile: string | null;
  signature: 'on_file' | 'none' | 'unreadable';
  outcome: Outcome;
};

type Reading = {
  reading: string;
  source: { kind: 'local' | 'backup'; name: string; takenAt: string | null };
  accounts: Found[];
};

type Local = { found: boolean; folder: string | null };

/** Why an account is not copied. */
const NOT_COPIED: Record<Exclude<Outcome, 'copy'>, string> = {
  here: 'The username is already here.',
  suspended: 'Suspended in SECHLIMS.',
  ended: 'The placement has ended.',
  not_clinical: 'Not a clinical grade',
  no_grade: 'No grade recorded in SECHLIMS.',
  unreadable: 'The password cannot be checked here.',
};

const SIGNATURE: Record<Found['signature'], string> = {
  on_file: 'On file',
  none: 'None',
  unreadable: 'Could not be read',
};

function takenAt(iso: string | null): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? null
    : at.toLocaleString(undefined, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? one : `${n} ${many}`;
}

export default function SechlimsAccounts({ onCopied }: { onCopied: () => Promise<void> }) {
  const [local, setLocal] = useState<Local | null>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [busy, setBusy] = useState<'local' | 'backup' | 'copy' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    api<{ local: Local }>('/translis/sechlims')
      .then(answer => setLocal(answer.local))
      .catch(() => setLocal({ found: false, folder: null }));
  }, []);

  async function read(file: File | null) {
    setBusy(file ? 'backup' : 'local'); setError(null); setMessage(null);
    try {
      let body: FormData | string;
      if (file) { body = new FormData(); body.append('file', file); }
      else body = JSON.stringify({ source: 'local' });
      setReading(await api<Reading>('/translis/sechlims/read', { method: 'POST', body }));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(null); if (picker.current) picker.current.value = ''; }
  }

  async function copy() {
    if (!reading) return;
    setBusy('copy'); setError(null); setMessage(null);
    try {
      const result = await api<{ copied: Array<{ username: string }>; left: number }>('/translis/sechlims/copy',
        { method: 'POST', body: JSON.stringify({ reading: reading.reading }) });
      setReading(null);
      setMessage(result.copied.length === 0
        ? 'No account was copied: each one is already here.'
        : `${count(result.copied.length, 'One account was', 'accounts were')} copied. `
          + 'Each signs in with the username and password it has in SECHLIMS.');
      await onCopied();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }

  function close() {
    if (reading) void api(`/translis/sechlims/read/${reading.reading}`, { method: 'DELETE' }).catch(() => undefined);
    setReading(null); setError(null);
  }

  const toCopy = reading?.accounts.filter(account => account.outcome === 'copy') ?? [];
  const notCopied = reading?.accounts.filter(account => account.outcome !== 'copy') ?? [];
  const taken = takenAt(reading?.source.takenAt ?? null);

  return (
    <div className="card">
      <div className="section-head"><h3>Accounts from SECHLIMS</h3></div>
      <p className="hint" style={{ marginTop: 0 }}>
        Copies SECHLIMS accounts with their usernames, passwords, designations and signatures.
        Clinical accounts are copied as <strong>Staff</strong> and administrator accounts
        as <strong>Administrator</strong>; no other account is copied. SECHLIMS is read and never
        changed. An account whose username is already here keeps what this installation holds.
      </p>

      {!reading && (
        <div className="cx-actions">
          <button className="secondary" disabled={busy !== null || !local?.found} onClick={() => void read(null)}>
            {busy === 'local' ? 'Reading SECHLIMS…' : 'Read SECHLIMS on this computer'}
          </button>
          <input ref={picker} type="file" accept=".zip,application/zip" style={{ display: 'none' }}
            onChange={e => { const file = e.target.files?.[0] ?? null; if (file) void read(file); }} />
          <button className="secondary" disabled={busy !== null} onClick={() => picker.current?.click()}>
            {busy === 'backup' ? 'Reading the backup…' : 'Choose a SECHLIMS backup'}
          </button>
          {local && (
            <span className="muted" style={{ fontSize: 12.5 }}>
              {local.found ? <>SECHLIMS data: <code>{local.folder}</code></> : 'SECHLIMS was not found on this computer.'}
            </span>
          )}
        </div>
      )}

      {reading && <>
        <p className="hint">
          {reading.source.kind === 'local'
            ? <>Read from SECHLIMS on this computer, <code>{reading.source.name}</code>.</>
            : <>Read from the backup <code>{reading.source.name}</code>{taken ? `, taken ${taken}` : ''}.</>}
          {' '}
          {toCopy.length === 0
            ? 'No account is to be copied.'
            : `${count(toCopy.length, 'One account is', 'accounts are')} to be copied.`}
        </p>

        {toCopy.length > 0 && (
          <table className="table">
            <thead>
              <tr><th>Name</th><th>Username</th><th>Copied as</th><th>Signature</th></tr>
            </thead>
            <tbody>
              {toCopy.map(account => (
                <tr key={account.username}>
                  <td>
                    {account.fullName}
                    {account.designation && <span className="mw-sub">{account.designation}</span>}
                  </td>
                  <td><code>{account.username}</code></td>
                  <td>{account.profile}</td>
                  <td>{SIGNATURE[account.signature]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {notCopied.length > 0 && <>
          <h4 style={{ margin: '18px 0 8px' }}>Not copied</h4>
          <table className="table">
            <thead>
              <tr><th>Name</th><th>Username</th><th>Reason</th></tr>
            </thead>
            <tbody>
              {notCopied.map(account => (
                <tr key={account.username}>
                  <td>
                    {account.fullName}
                    {account.designation && <span className="mw-sub">{account.designation}</span>}
                  </td>
                  <td><code>{account.username}</code></td>
                  <td className="muted">
                    {account.outcome === 'not_clinical'
                      ? `${NOT_COPIED.not_clinical}${account.grade ? `: ${account.grade}` : ''}.`
                      : NOT_COPIED[account.outcome as Exclude<Outcome, 'copy'>]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>}

        <div className="cx-actions">
          {toCopy.length > 0 && (
            <button className="primary" disabled={busy !== null} onClick={() => void copy()}>
              {busy === 'copy' ? 'Copying…' : toCopy.length === 1 ? 'Copy the account' : `Copy ${toCopy.length} accounts`}
            </button>
          )}
          <button className="secondary" disabled={busy !== null} onClick={close}>
            {toCopy.length > 0 ? 'Cancel' : 'Close'}
          </button>
        </div>
      </>}

      {message && <Notice kind="success">{message}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
    </div>
  );
}
