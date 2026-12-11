/**
 * One laboratory, several hosts.
 *
 * ----------------------------------------------------------------------------
 * The problem
 * ----------------------------------------------------------------------------
 * A unit with two analysers runs two machines, one per analyser, because each
 * piece of analyser software insists on the computer it was installed on. A
 * bench standing at either machine can populate only from the analyser in
 * front of it, and a patient whose chemistry ran on one and whose haematology
 * ran on the other has to be filled twice, from two screens.
 *
 * ----------------------------------------------------------------------------
 * The arrangement, which is OPTIONAL
 * ----------------------------------------------------------------------------
 * Nothing here happens unless a laboratory asks for it. Every SECHLIMS and
 * every TransLis is installed STANDALONE and stays standalone: it collects
 * from its own analysers, serves its own benches, and neither offers nor asks
 * anything of another machine. A single-machine laboratory, or several
 * machines with no reason to share, need never touch any of this, and the
 * code below costs them nothing — the forwarder sweeps nothing and the filler
 * asks nobody.
 *
 * An administrator who wants it says so, and can say otherwise again: setting
 * a host back to standalone stops it sending and stops it asking, and loses
 * nothing, because a child's transmissions were always stored on the child.
 *
 * When it IS asked for: one host is named the MOTHER. The others are her
 * CHILDREN.
 *
 *   A child keeps every transmission it receives, exactly as it does now, and
 *   ALSO sends a copy to the mother. It keeps its own copy because a network
 *   is a thing that fails: a child whose mother is switched off goes on
 *   collecting from its analyser and goes on serving its own benches, and
 *   sends what it collected when she answers again. Nothing waits on her.
 *
 *   The mother holds everything, from every child.
 *
 *   A bench asks the host its extension was installed from, as it always has.
 *   When that host does not hold the sample, it asks the mother. So an
 *   extension downloaded from any host reaches every analyser in the unit
 *   with nothing reconfigured in the browser — which is the whole point, and
 *   the reason the lookup goes through the host rather than through the
 *   browser.
 *
 * ----------------------------------------------------------------------------
 * What crosses the network
 * ----------------------------------------------------------------------------
 * Transmissions, and nothing else. Each host keeps its own forms, its own
 * aliases, its own calculated parameters and its own reporting precision; a
 * mother does not reach into a child and change how it works.
 *
 * Children authenticate with a shared word the administrator sets on both
 * sides. It is checked in constant time and never logged.
 */
import crypto from 'node:crypto';
import { serverProductName } from './productName.js';

type DB = any;
type DbGetter = () => DB;

export type MeshRole = 'standalone' | 'mother' | 'child';

export interface MeshSettings {
  role: MeshRole;
  /** Where the mother answers, as a child reaches her: http://10.10.0.9:4330 */
  motherUrl: string;
  /** The shared word, set the same on the mother and every child. */
  secret: string;
  /** What this host calls itself to the others. */
  hostName: string;
  /** This host's own identifier, generated once and kept. */
  hostKey: string;
}

const KEY = 'mesh.settings';

/*
 * A child that cannot reach the mother tries again, and stops trying after
 * this many goes so a message that will never be accepted does not retry for
 * ever. It stays on the child either way: nothing is deleted for failing to
 * forward.
 */
export const MESH_MAX_ATTEMPTS = 50;

/** How long a child waits on the mother before giving up on one attempt. */
export const MESH_TIMEOUT_MS = 8_000;

function blank(): MeshSettings {
  return { role: 'standalone', motherUrl: '', secret: '', hostName: '', hostKey: '' };
}

let cached: MeshSettings | null = null;

/** Read the arrangement this host is part of. */
export function meshSettings(getDb: DbGetter): MeshSettings {
  if (cached) return cached;
  let stored: Partial<MeshSettings> = {};
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    if (row?.value) stored = JSON.parse(row.value);
  } catch { /* an unconfigured host is standalone */ }

  const settings: MeshSettings = {
    role: (['standalone', 'mother', 'child'] as const).includes(stored.role as MeshRole)
      ? stored.role as MeshRole : 'standalone',
    motherUrl: String(stored.motherUrl ?? '').trim().replace(/\/+$/, ''),
    secret: String(stored.secret ?? ''),
    hostName: String(stored.hostName ?? '').trim() || `${serverProductName()} host`,
    hostKey: String(stored.hostKey ?? '').trim(),
  };
  // Generated once, then kept: the mother tells her children apart by it, and
  // a key that changed on every restart would make one child look like many.
  if (!settings.hostKey) {
    settings.hostKey = crypto.randomUUID();
    try { write(getDb, settings); } catch { /* used for this run even if unsaved */ }
  }
  cached = settings;
  return settings;
}

function write(getDb: DbGetter, settings: MeshSettings): void {
  getDb().prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(KEY, JSON.stringify(settings));
}

/** Save, and adopt. Throws with a sentence a person can act on. */
export function saveMeshSettings(getDb: DbGetter, patch: Partial<MeshSettings>): MeshSettings {
  const current = meshSettings(getDb);
  const next: MeshSettings = {
    ...current,
    ...(patch.role !== undefined ? { role: patch.role } : {}),
    ...(patch.motherUrl !== undefined ? { motherUrl: String(patch.motherUrl).trim().replace(/\/+$/, '') } : {}),
    ...(patch.secret !== undefined ? { secret: String(patch.secret) } : {}),
    ...(patch.hostName !== undefined ? { hostName: String(patch.hostName).trim() } : {}),
  };

  if (!(['standalone', 'mother', 'child'] as const).includes(next.role)) {
    throw new Error('A host is standalone, a mother, or a child.');
  }
  if (next.role === 'child') {
    if (!/^https?:\/\/[^/\s]+$/i.test(next.motherUrl)) {
      throw new Error("The mother's address looks like http://10.10.0.9:4330 — an address and a port, nothing after it.");
    }
    if (next.secret.length < 8) {
      throw new Error('The shared word must be at least 8 characters, and the same on the mother.');
    }
  }
  if (next.role === 'mother' && next.secret.length < 8) {
    throw new Error('Set a shared word of at least 8 characters for the children to use.');
  }
  if (!next.hostName) next.hostName = `${serverProductName()} host`;

  write(getDb, next);
  cached = next;
  return next;
}

/** Forget what was read, so the next read sees what was saved elsewhere. */
export function forgetMeshSettings(): void { cached = null; }

/**
 * Do these two shared words match?
 *
 * Compared in constant time. A comparison that returns early tells anybody
 * who can time it how much of the word they have right.
 */
export function secretMatches(given: unknown, expected: string): boolean {
  const a = Buffer.from(String(given ?? ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (!expected || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** fetch, with a deadline. A host that never answers must not hang a bench. */
export async function meshFetch(url: string, options: RequestInit = {}, timeout = MESH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error(`No answer within ${Math.round(timeout / 1000)} seconds.`), { code: 'timeout' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The headers a child presents to its mother. */
export function meshHeaders(settings: MeshSettings): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-mesh-secret': settings.secret,
    'x-mesh-host-key': settings.hostKey,
    'x-mesh-host-name': settings.hostName,
    'x-mesh-product': serverProductName(),
  };
}
