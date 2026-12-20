/**
 * What one host says to another.
 *
 * Three things, and no more: a child offers a transmission (and later the
 * graphs that came with it), a child asks for a sample it does not hold, and
 * either asks the other whether it is there.
 * Nothing here changes a link, a form or a setting on the far side — a
 * mother does not reach into a child and alter how it works.
 *
 * Every route is authenticated by the shared word the administrator set on
 * both sides, and by nothing else: these are machines talking, and a machine
 * has no session. The word is checked in constant time.
 */
import { Router } from 'express';
import { getDb } from '../db/database.js';
import { recordTransmission, alreadyRecorded } from '../services/instrumentBridge/intake.js';
import { findTransmissions } from '../services/resultFiller/pending.js';
import { meshFetch, meshHeaders, meshSettings, saveMeshSettings, secretMatches } from '../services/mesh.js';
import { flushToMother } from '../services/meshForwarder.js';
import { graphsForTransfer, keepGraphs } from '../services/instrumentBridge/graphics.js';
import { requirePermission } from '../middleware/permissions.js';
import { serverProductName } from '../services/productName.js';

export function meshRoutes() {
  const router = Router();

  /** Nothing here answers without the shared word. */
  const authorised = (req: any, res: any, next: any) => {
    const settings = meshSettings(getDb);
    if (settings.role !== 'mother') {
      return res.status(404).json({ error: 'This host is not a mother.' });
    }
    if (!secretMatches(req.get('x-mesh-secret'), settings.secret)) {
      return res.status(401).json({ error: 'That shared word is not the one this host was given.' });
    }
    return next();
  };

  /** Note which child this is, and that it was heard from just now. */
  function noteChild(req: any, received = 0): void {
    const key = String(req.get('x-mesh-host-key') ?? '').slice(0, 80);
    if (!key) return;
    const name = String(req.get('x-mesh-host-name') ?? '').slice(0, 80) || 'A host';
    const product = String(req.get('x-mesh-product') ?? '').slice(0, 40) || null;
    try {
      getDb().prepare(`INSERT INTO mesh_children (host_key, name, product, last_seen_at, messages_received)
          VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?)
          ON CONFLICT(host_key) DO UPDATE SET
            name = excluded.name, product = excluded.product,
            last_seen_at = CURRENT_TIMESTAMP,
            messages_received = mesh_children.messages_received + ?`)
        .run(key, name, product, received, received);
    } catch { /* the transmission matters; the register of children does not */ }
  }

  /**
   * Is the mother there, and is this the right word?
   *
   * What a child's settings screen presses to find out before saving, so a
   * mistyped address or word is found by the person who typed it rather than
   * by a result that never arrives.
   */
  router.get('/hello', authorised, (req, res) => {
    noteChild(req);
    res.json({ ok: true, product: serverProductName(), name: meshSettings(getDb).hostName });
  });

  /**
   * A child's transmission, offered to the mother.
   *
   * Stored exactly as one read from an analyser here would be, with the
   * child named on it. The child's fingerprint comes with it, so offering
   * the same transmission twice — which a child does whenever an answer is
   * lost on the way back — stores one.
   */
  router.post('/transmissions', authorised, (req, res) => {
    const db = getDb();
    const body = req.body ?? {};
    const fingerprint = String(body.fingerprint ?? '').slice(0, 80);
    const origin = String(req.get('x-mesh-host-name') ?? '').slice(0, 80) || 'A host';
    const key = String(req.get('x-mesh-host-key') ?? '').slice(0, 80);
    /*
     * The child is part of the identity. Two children may legitimately hold
     * the same transmission — a sample split across both — and those are two
     * records, from two machines.
     */
    const peer = `mesh:${key || origin}`;

    if (fingerprint && alreadyRecorded(db, null as any, fingerprint, peer)) {
      noteChild(req);
      return res.json({ ok: true, stored: false, note: 'Already held.' });
    }

    const values = Array.isArray(body.values) ? body.values : [];
    let id = 0;
    try {
      id = recordTransmission(db, {
        // Not this host's own link: it is another machine's. Left null so
        // nothing here tries to restart or reconfigure a link it does not have.
        linkId: null,
        peer,
        raw: String(body.raw ?? '').slice(0, 60_000),
        sampleId: body.sampleId ?? null,
        lotNumber: body.lotNumber ?? null,
        instrument: body.instrument ?? null,
        runAt: body.runAt ?? null,
        values,
        kind: body.kind === 'control' || body.kind === 'patient' ? body.kind : 'unknown',
        fingerprint,
        forwardStatus: 'not_required',
      });
      // Which machine it came from, so a bench can see it.
      db.prepare("UPDATE instrument_messages SET mesh_origin = ?, mesh_status = 'received' WHERE id = ?")
        .run(origin, id);
    } catch (error) {
      return res.status(500).json({ error: `That transmission could not be stored: ${(error as Error).message}` });
    }
    noteChild(req, 1);
    res.json({ ok: true, stored: true, id });
  });

  /**
   * The graphs of a transmission the mother already holds.
   *
   * A picture is often written after its result is sent, so a child sends the
   * graphs on their own once it has them. They are filed against the
   * transmission by its fingerprint; one for a transmission the mother has not
   * received is refused, and the child offers it again later.
   */
  router.post('/graphs', authorised, (req, res) => {
    const db = getDb();
    const fingerprint = String(req.body?.fingerprint ?? '').slice(0, 80);
    if (!fingerprint) return res.status(400).json({ error: 'Which transmission?' });
    const key = String(req.get('x-mesh-host-key') ?? '').slice(0, 80);
    const origin = String(req.get('x-mesh-host-name') ?? '').slice(0, 80) || 'A host';
    const held = db.prepare(`SELECT id FROM instrument_messages
        WHERE message_hash = ? AND peer = ? ORDER BY id DESC LIMIT 1`).get(fingerprint, `mesh:${key || origin}`) as any;
    if (!held) return res.status(409).json({ error: 'That transmission has not arrived here yet.' });
    try {
      const kept = keepGraphs(db, Number(held.id), req.body?.graphs);
      noteChild(req);
      res.json({ ok: true, kept });
    } catch (error) {
      res.status(500).json({ error: `Those graphs could not be stored: ${(error as Error).message}` });
    }
  });

  /**
   * A sample a child does not hold, asked of the mother.
   *
   * Read-only, and the same lookup the filler makes locally, so an answer
   * from the mother and one from the host itself are the same shape.
   */
  router.get('/transmissions', authorised, (req, res) => {
    const db = getDb();
    const identifier = String(req.query.identifier ?? '').trim();
    if (!identifier) return res.status(400).json({ error: 'Which sample?' });
    const lookbackHours = Number(req.query.lookbackHours ?? 72);
    const kind = req.query.kind === 'control' || req.query.kind === 'patient' ? String(req.query.kind) : 'any';
    noteChild(req);
    try {
      const found = findTransmissions(db, {
        identifier,
        lookbackHours: Number.isFinite(lookbackHours) ? lookbackHours : 72,
        messageKind: kind as any,
        normaliser: (String(req.query.normaliser ?? 'alnum') as any),
        matchLotNumber: req.query.matchLotNumber === 'true',
      });
      /*
       * The lookup answers with what a panel needs to show. A child is
       * storing the transmission, not showing it, so it also needs the two
       * fields that make its copy faithful: the message as the analyser
       * wrote it, and the fingerprint that tells the child it already has
       * this one.
       */
      res.json({
        transmissions: found.map(transmission => ({
          ...transmission, ...rawOf(db, transmission.id),
          // The pictures that came with it, so a report printed on the child
          // shows the same graphs.
          graphs: graphsForTransfer(db, transmission.id),
        })),
      });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  /* ========================================================================
     Setting the arrangement up, from either side
     ======================================================================= */

  /** What this host's part in it is, and how it is going. */
  router.get('/settings', requirePermission('analyser_middleware', 'view'), (_req, res) => {
    const db = getDb();
    const settings = meshSettings(getDb);
    const counts = (() => {
      try {
        return db.prepare(`SELECT
            SUM(CASE WHEN mesh_status = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN mesh_status = 'sent' THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN mesh_status = 'received' THEN 1 ELSE 0 END) AS received
          FROM instrument_messages`).get() as any;
      } catch { return {}; }
    })();
    const lastError = (() => {
      try {
        return (db.prepare(`SELECT mesh_error FROM instrument_messages
            WHERE mesh_error IS NOT NULL ORDER BY id DESC LIMIT 1`).get() as any)?.mesh_error ?? null;
      } catch { return null; }
    })();
    res.json({
      role: settings.role,
      motherUrl: settings.motherUrl,
      hostName: settings.hostName,
      hostKey: settings.hostKey,
      // Never sent back. A screen shows whether one is set, not what it is.
      secretSet: Boolean(settings.secret),
      product: serverProductName(),
      waiting: Number(counts?.pending ?? 0),
      sent: Number(counts?.sent ?? 0),
      received: Number(counts?.received ?? 0),
      lastError,
      children: settings.role === 'mother' ? childRows(db) : [],
    });
  });

  router.put('/settings', requirePermission('analyser_middleware', 'edit'), (req, res) => {
    try {
      saveMeshSettings(getDb, req.body ?? {});
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  /**
   * Can this child reach that mother, with that word?
   *
   * Pressed before saving, so a mistyped address is found by the person who
   * typed it rather than by results that never arrive.
   */
  router.post('/test', requirePermission('analyser_middleware', 'edit'), async (req, res) => {
    const settings = meshSettings(getDb);
    const url = String(req.body?.motherUrl ?? settings.motherUrl).trim().replace(/\/+$/, '');
    const secret = String(req.body?.secret ?? settings.secret);
    if (!url) return res.status(400).json({ error: "Give the mother's address first." });
    try {
      const response = await meshFetch(`${url}/api/mesh/hello`, {
        headers: { ...meshHeaders({ ...settings, secret }), 'content-type': 'application/json' },
      });
      if (response.status === 401) {
        return res.status(400).json({ error: 'That host answered, but the shared word does not match the one it holds.' });
      }
      if (response.status === 404) {
        return res.status(400).json({ error: 'That host answered, but it is not set up as a mother.' });
      }
      if (!response.ok) return res.status(400).json({ error: `That host answered ${response.status}.` });
      const payload = await response.json().catch(() => ({}));
      res.json({ ok: true, reached: payload?.name ?? url, product: payload?.product ?? null });
    } catch (error) {
      res.status(400).json({
        error: (error as any)?.code === 'timeout'
          ? `${url} did not answer. Check the address, and that the mother's firewall allows it.`
          : `${url} could not be reached: ${(error as Error).message}`,
      });
    }
  });

  /** Send what is waiting, now. */
  router.post('/flush', requirePermission('analyser_middleware', 'edit'), async (_req, res) => {
    try {
      res.json(await flushToMother(getDb));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  return router;
}

function rawOf(db: any, id: number): { raw: string; fingerprint: string | null } {
  try {
    const row = db.prepare('SELECT raw_message, message_hash FROM instrument_messages WHERE id = ?').get(id) as any;
    return { raw: String(row?.raw_message ?? ''), fingerprint: row?.message_hash ?? null };
  } catch { return { raw: '', fingerprint: null }; }
}

function childRows(db: any): Array<Record<string, unknown>> {
  try {
    return (db.prepare(`SELECT host_key, name, product, last_seen_at, messages_received, first_seen_at
        FROM mesh_children ORDER BY name`).all() as any[]).map(row => ({
      hostKey: String(row.host_key),
      name: String(row.name),
      product: row.product ?? null,
      lastSeenAt: row.last_seen_at ?? null,
      messages: Number(row.messages_received ?? 0),
      firstSeenAt: row.first_seen_at ?? null,
    }));
  } catch { return []; }
}
