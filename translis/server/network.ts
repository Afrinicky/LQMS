/**
 * Where this host listens, which the transmission mode decides.
 *
 * This is the one place the two modes are more than wording.
 *
 *   direct — the software is standing on the analyser's own PC. It reads a
 *            folder on that machine, or a port on it, and the only browser
 *            that needs it is the one in front of the person using it. So it
 *            binds loopback, and nothing on the network can reach it at all.
 *
 *   lan    — the analysers transmit to this computer across the laboratory
 *            network and the benches open it by its address, so it binds every
 *            interface. That is an exposure, and it is one somebody chose.
 *
 * An installation nobody has set up yet binds loopback whichever way the
 * setting reads, because a host with no accounts on it should not be answering
 * the network while it waits for its first administrator.
 *
 * `TRANSLIS_HOST` overrides both, for a site that puts this behind something
 * of its own.
 */
import os from 'node:os';
import { getDb } from '../../server/db/database.js';
import { setupComplete } from './seed.js';
import { getSettings } from './settings.js';

export function listenHost(): string {
  if (process.env.TRANSLIS_HOST) return process.env.TRANSLIS_HOST;
  try {
    const db = getDb();
    if (!setupComplete(db)) return '127.0.0.1';
    return getSettings(db).mode === 'lan' ? '0.0.0.0' : '127.0.0.1';
  } catch {
    return '127.0.0.1';
  }
}

export function listenPort(): number {
  const port = Number(process.env.TRANSLIS_PORT);
  return Number.isFinite(port) && port > 0 ? port : 4330;
}

/**
 * The addresses a bench can actually type.
 *
 * 0.0.0.0 is what the host BINDS to: "every interface on this machine". It is
 * not somewhere another computer can connect to, and showing it on the
 * settings screen beside "reachable from the laboratory network" told people
 * to type it into a browser, where it means nothing.
 *
 * What a bench needs is this machine's own address on the laboratory network,
 * which is whatever its interfaces say it is — and there may be more than
 * one, on a computer with both a cable and wireless.
 */
export function reachableAddresses(): string[] {
  const found: string[] = [];
  let interfaces: ReturnType<typeof os.networkInterfaces>;
  try { interfaces = os.networkInterfaces(); } catch { return found; }

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      // Node has reported this as the string 'IPv4' and, on some versions,
      // the number 4. Accept either rather than depend on which.
      if (String(entry.family) !== 'IPv4' && String(entry.family) !== '4') continue;
      // Loopback is this computer only, and an unconfigured interface
      // answers on 169.254.x.x without being on anybody's network.
      if (entry.internal) continue;
      if (/^169\.254\./.test(entry.address)) continue;
      if (!found.includes(entry.address)) found.push(entry.address);
    }
  }
  return found;
}

/**
 * What to tell somebody who cannot reach this host from another computer.
 *
 * Bound to every interface and still unreachable is almost always the
 * computer's own firewall: Windows blocks an inbound port for a program it
 * has not been asked about, and nothing on this side can see that happening.
 */
export function reachabilityNote(boundTo: string, port: number): string | null {
  if (boundTo === '127.0.0.1') {
    return 'This host is answering on this computer only. Switch the transmission mode to '
      + 'Network (LAN) and restart it for the benches to reach it.';
  }
  if (!reachableAddresses().length) {
    return 'This computer has no network address at the moment, so nothing can reach it. '
      + 'Check that its cable or wireless is connected.';
  }
  return `If a bench still cannot open this host, allow inbound TCP port ${port} through this `
    + "computer's firewall. On Windows that is one command, run as administrator: "
    + `netsh advfirewall firewall add rule name="TransLis ${port}" dir=in action=allow protocol=TCP localport=${port}`;
}
