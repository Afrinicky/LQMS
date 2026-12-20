/**
 * A child sending its transmissions on to the mother.
 *
 * Store and forward, in that order. The child records every transmission in
 * its own database first — which is what makes it useful on its own, and
 * what means a mother who is switched off costs nothing but a delay — and
 * then offers a copy to her. An offer that fails is kept and tried again.
 *
 * The retry is deliberately patient. A mother restarting, a switch rebooting,
 * somebody unplugging the wrong cable: all of those end, and a transmission
 * that waited twenty minutes is still the transmission. What it will not do
 * is retry for ever on something that will never be accepted, so the attempts
 * are capped — and even then the message stays on the child, where the
 * child's own benches can still populate from it.
 */
import { meshFetch, meshHeaders, meshSettings, MESH_MAX_ATTEMPTS } from './mesh.js';
import { recordTransmission } from './instrumentBridge/intake.js';
import { keepGraphs } from './instrumentBridge/graphics.js';

/** The same intake every road in uses, named locally for what it does here. */
const recordHere = (db: DB, intake: any) => recordTransmission(db, { linkId: null, forwardStatus: 'not_required', ...intake });
/**
 * Does this host already hold this exact message, from anywhere?
 *
 * Asked of the whole table rather than of one source, because what comes
 * back from the mother includes what this child sent her. Scoped to the
 * source, a child's own transmission would return from its mother as a
 * second record of the same run and the panel would offer the bench the
 * same results twice.
 */
function alreadyHeld(db: DB, fingerprint: string): boolean {
  if (!fingerprint) return false;
  try {
    return Boolean(db.prepare('SELECT id FROM instrument_messages WHERE message_hash = ? LIMIT 1').get(fingerprint));
  } catch { return false; }
}

type DB = any;
type DbGetter = () => DB;

/** How often a child looks for anything it has not managed to send. */
const SWEEP_MS = 20_000;

/** How many it offers in one sweep, so a backlog does not block the host. */
const BATCH = 20;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * Mark a transmission as one to send on.
 *
 * Called where a transmission is recorded. A host that is not a child marks
 * nothing, so the column stays 'not_required' and the sweep finds nothing.
 */
export function queueForMother(getDb: DbGetter, messageId: number): void {
  if (!messageId) return;
  try {
    if (meshSettings(getDb).role !== 'child') return;
    getDb().prepare("UPDATE instrument_messages SET mesh_status = 'pending' WHERE id = ?").run(messageId);
  } catch { /* the transmission is stored; forwarding is the lesser half */ }
}

async function sweep(getDb: DbGetter): Promise<void> {
  if (running) return;
  const settings = meshSettings(getDb);
  if (settings.role !== 'child' || !settings.motherUrl || !settings.secret) return;

  running = true;
  try {
    const db = getDb();
    let pending: any[] = [];
    try {
      pending = db.prepare(`SELECT id, raw_message, sample_id, lot_number, instrument_name,
            instrument_run_at, parsed_values, kind, message_hash, mesh_attempts
          FROM instrument_messages
          WHERE mesh_status = 'pending' AND mesh_attempts < ?
          ORDER BY id LIMIT ?`).all(MESH_MAX_ATTEMPTS, BATCH) as any[];
    } catch { return; }
    if (!pending.length) return;

    for (const message of pending) {
      let values: unknown[] = [];
      try { values = JSON.parse(message.parsed_values ?? '[]') ?? []; } catch { values = []; }

      try {
        const response = await meshFetch(`${settings.motherUrl}/api/mesh/transmissions`, {
          method: 'POST',
          headers: meshHeaders(settings),
          body: JSON.stringify({
            fingerprint: message.message_hash ?? null,
            raw: message.raw_message ?? '',
            sampleId: message.sample_id ?? null,
            lotNumber: message.lot_number ?? null,
            instrument: message.instrument_name ?? null,
            runAt: message.instrument_run_at ?? null,
            kind: message.kind ?? 'unknown',
            values,
          }),
        });

        if (response.ok) {
          db.prepare("UPDATE instrument_messages SET mesh_status = 'sent', mesh_error = NULL WHERE id = ?")
            .run(message.id);
          continue;
        }
        /*
         * A refused word or a mother who says she is not one will not come
         * right by itself, so it is reported and left pending for a person
         * to fix rather than burned through the attempt cap in a minute.
         */
        const settled = response.status === 401 || response.status === 404;
        const note = `${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`;
        db.prepare(`UPDATE instrument_messages
            SET mesh_attempts = mesh_attempts + ?, mesh_error = ? WHERE id = ?`)
          .run(settled ? 0 : 1, note, message.id);
        if (settled) break;
      } catch (error) {
        db.prepare(`UPDATE instrument_messages
            SET mesh_attempts = mesh_attempts + 1, mesh_error = ? WHERE id = ?`)
          .run(String((error as Error).message).slice(0, 200), message.id);
        // The mother is unreachable; the rest of this batch will fare no
        // better and the sweep comes round again shortly.
        break;
      }
    }
  } finally {
    running = false;
  }
}

/** Start sweeping. Safe to call twice. */
export function startMeshForwarder(getDb: DbGetter): void {
  if (timer) return;
  timer = setInterval(() => { void sweep(getDb); }, SWEEP_MS);
  // Node must not be held open by this alone.
  if (typeof timer === 'object' && timer && 'unref' in timer) (timer as any).unref();
  void sweep(getDb);
}

export function stopMeshForwarder(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/** Send what is waiting, now. What a settings screen presses. */
export async function flushToMother(getDb: DbGetter): Promise<{ pending: number }> {
  await sweep(getDb);
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM instrument_messages WHERE mesh_status = 'pending'")
    .get() as { n: number } | undefined;
  return { pending: Number(row?.n ?? 0) };
}

/**
 * Fetch what the mother holds for these identifiers, and keep it.
 *
 * Called before a bench's page is verified, when this host is a child. What
 * comes back is stored here exactly as a transmission read from an analyser
 * would be, and everything after it — matching a parameter to its box,
 * converting a unit, calculating a ratio, writing it at its reporting
 * precision — runs through the one path it always did. There is no second
 * way for a result from another machine to be wrong in.
 *
 * It is bounded tightly. Somebody is standing at a form waiting for it, so a
 * mother who does not answer costs a few seconds and the page fills from
 * what this host holds, which is what it would have done anyway.
 *
 * A pulled transmission is never forwarded back: only the bridge queues, and
 * the bridge did not read this.
 */
export async function pullFromMother(
  getDb: DbGetter,
  identifiers: string[],
  options: { lookbackHours?: number; kind?: string; normaliser?: string; matchLotNumber?: boolean } = {},
): Promise<{ asked: boolean; stored: number }> {
  const settings = meshSettings(getDb);
  if (settings.role !== 'child' || !settings.motherUrl || !settings.secret) return { asked: false, stored: 0 };

  const wanted = [...new Set(identifiers.map(value => String(value ?? '').trim()).filter(Boolean))].slice(0, 4);
  if (!wanted.length) return { asked: false, stored: 0 };

  const db = getDb();
  let stored = 0;

  for (const identifier of wanted) {
    let payload: any = null;
    try {
      const query = new URLSearchParams({
        identifier,
        lookbackHours: String(options.lookbackHours ?? 72),
        kind: options.kind ?? 'any',
        normaliser: options.normaliser ?? 'alnum',
        matchLotNumber: options.matchLotNumber ? 'true' : 'false',
      });
      const response = await meshFetch(
        `${settings.motherUrl}/api/mesh/transmissions?${query.toString()}`,
        { headers: meshHeaders(settings) },
        // A person is waiting. Shorter than the forwarder's patience.
        4_000,
      );
      if (!response.ok) continue;
      payload = await response.json();
    } catch {
      // Unreachable, or slow. The page fills from what this host holds.
      return { asked: true, stored };
    }

    for (const transmission of (payload?.transmissions ?? []).slice(0, 25)) {
      const fingerprint = String(transmission?.fingerprint ?? transmission?.messageHash ?? '').slice(0, 80)
        || `mother:${transmission?.id ?? ''}`;
      const peer = 'mesh:mother';
      try {
        if (alreadyHeld(db, fingerprint)) continue;
        const id = recordHere(db, {
          peer,
          raw: String(transmission?.raw ?? ''),
          sampleId: transmission?.sampleId ?? null,
          lotNumber: transmission?.lotNumber ?? null,
          instrument: transmission?.instrument ?? transmission?.instrumentName ?? null,
          runAt: transmission?.instrumentRunAt ?? transmission?.runAt ?? null,
          values: Array.isArray(transmission?.readings) ? transmission.readings : [],
          kind: transmission?.kind === 'control' ? 'control' : 'patient',
          fingerprint,
        });
        db.prepare("UPDATE instrument_messages SET mesh_origin = ?, mesh_status = 'received' WHERE id = ?")
          .run(String(transmission?.meshOrigin ?? 'the mother').slice(0, 80), id);
        // The graphs the mother holds for it, so this host's report shows them too.
        keepGraphs(db, id, transmission?.graphs);
        stored++;
      } catch { /* one that will not store must not stop the rest */ }
    }
  }
  return { asked: true, stored };
}
