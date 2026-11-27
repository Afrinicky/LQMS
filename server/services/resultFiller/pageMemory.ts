/**
 * The Intelligent Parameter Memory Engine.
 *
 * ----------------------------------------------------------------------------
 * What it is for
 * ----------------------------------------------------------------------------
 * A LHIMS result page does not label the patient. The name is a heading, the
 * sex and age are bare text beneath it, the date of birth is bare text under
 * that, and the patient number sits under the photograph with no caption at
 * all. The filler finds them by shape, and finding them by shape works.
 *
 * It works from nothing every single time, though, and that is the waste.
 * A laboratory uses two or three result pages and uses them all day. Where a
 * field was found on this form yesterday is almost certainly where it is
 * today, so it is written down and tried first, and the shape search becomes
 * the fallback rather than the only method.
 *
 * ----------------------------------------------------------------------------
 * How it learns
 * ----------------------------------------------------------------------------
 * Passively. Nothing is added to filling a form — no click, no wait, no
 * question — because the filler is used for being fast. Every scan already
 * tells the host what it read; it now also says WHERE each value came from,
 * and that arrives on a request that was being made anyway.
 *
 *   A place that holds the field again gains a hit.
 *   A place that has stopped holding it gains a miss.
 *   A place a person corrects is marked taught and outranks the rest.
 *
 * Confidence is hits against attempts, and a place that has failed its last
 * several visits is retired. A taught place is never retired by arithmetic:
 * somebody said so, and that outranks a count.
 *
 * ----------------------------------------------------------------------------
 * What it does NOT keep
 * ----------------------------------------------------------------------------
 * Any patient's details. A locator is where to look. A shape is what the
 * value looked like with its digits and letters blanked — '22 Year(s)' is
 * kept as 'NN Aaaa(a)' — which is enough to recognise the same KIND of value
 * next time and not enough to be anybody's record.
 */
type DB = any;
type DbGetter = () => DB;

/** The details a result page can be asked for. */
export const MEMORABLE_FIELDS = [
  'patientName', 'firstName', 'middleNames', 'lastName', 'sex', 'age', 'birthDate',
  'patientId', 'sampleBarcode', 'sampleName', 'sampleStatus', 'collectionDate',
  'collectionTime', 'collectionLocation', 'specimenDate',
] as const;

export type MemorableField = (typeof MEMORABLE_FIELDS)[number];

export type Strategy = 'label' | 'header' | 'table' | 'taught';
const STRATEGIES: Strategy[] = ['label', 'header', 'table', 'taught'];

/** One place a field has been found, and how well that has gone. */
export interface Recollection {
  field: string;
  strategy: Strategy;
  locator: string;
  shape: string | null;
  hits: number;
  misses: number;
  taught: boolean;
  confidence: number;
}

/** What the extension reports about one field after a scan. */
export interface Observation {
  field: string;
  strategy: Strategy;
  locator: string;
  /** The value read, used only to derive a shape. Never stored. */
  value?: string | null;
  /** True when this place was tried and held nothing. */
  missed?: boolean;
  /** Set when a person corrected the reading rather than the page supplying it. */
  taughtBy?: number | null;
}

/*
 * A place that has failed this many times in a row, and never succeeded more
 * often than it failed, is not worth trying again. Low enough that a page
 * redesign is forgotten quickly; high enough that one odd page does not
 * discard a locator that has served for months.
 */
const RETIRE_AFTER_MISSES = 5;

/**
 * A value's shape, with everything identifying removed.
 *
 * Digits become N and letters become A or a, so '22 Year(s)' is 'NN Aaaa(a)'
 * and 'AS-A07-BBB1234' is 'AA-ANN-AAANNNN'. Punctuation is kept because it is
 * what makes a barcode look unlike a date.
 */
export function shapeOf(value: unknown): string | null {
  const text = String(value ?? '').trim().slice(0, 40);
  if (!text) return null;
  /*
   * One pass. Replacing digits with N and then capitals with A turns every N
   * just written into an A, and '22 Year(s)' came out as 'AA Aaaa(a)'.
   */
  return text.replace(/[0-9A-Za-z]/g, c =>
    (c >= '0' && c <= '9') ? 'N' : (c >= 'A' && c <= 'Z') ? 'A' : 'a');
}

function tidy(value: unknown, limit: number): string {
  return String(value ?? '').trim().slice(0, limit);
}

/**
 * What this form has taught us, best place first.
 *
 * Taught places lead, then the most confident, then the most recently seen.
 * Retired places are left out: they are kept in the table as a record of what
 * was tried, and simply not offered.
 */
export function recall(getDb: DbGetter, adapterId: number): Recollection[] {
  if (!Number.isInteger(adapterId) || adapterId <= 0) return [];
  const rows = getDb().prepare(`
    SELECT field, strategy, locator, shape, hits, misses, taught_by
      FROM rf_page_memory
     WHERE adapter_id = ?
     ORDER BY (taught_by IS NOT NULL) DESC, (CAST(hits AS REAL) / (hits + misses + 1)) DESC, last_seen_at DESC
  `).all(adapterId) as Array<Record<string, unknown>>;

  return rows
    .map(row => {
      const hits = Number(row.hits) || 0;
      const misses = Number(row.misses) || 0;
      return {
        field: String(row.field),
        strategy: (STRATEGIES.includes(String(row.strategy) as Strategy) ? String(row.strategy) : 'header') as Strategy,
        locator: String(row.locator),
        shape: row.shape === null || row.shape === undefined ? null : String(row.shape),
        hits,
        misses,
        taught: row.taught_by !== null && row.taught_by !== undefined,
        confidence: hits / (hits + misses + 1),
      };
    })
    .filter(entry => entry.taught || entry.misses < RETIRE_AFTER_MISSES || entry.hits > entry.misses);
}

/**
 * Write down what this scan found, and where.
 *
 * Called with whatever the extension reports after reading a page. Unknown
 * fields and unknown strategies are dropped rather than stored, because this
 * arrives from a web page and a web page can say anything.
 */
export function remember(getDb: DbGetter, adapterId: number, observations: Observation[]): number {
  if (!Number.isInteger(adapterId) || adapterId <= 0) return 0;
  if (!Array.isArray(observations) || !observations.length) return 0;

  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO rf_page_memory (adapter_id, field, strategy, locator, shape, hits, misses, taught_by, last_seen_at)
    VALUES (@adapterId, @field, @strategy, @locator, @shape, @hit, @miss, @taughtBy, CURRENT_TIMESTAMP)
    ON CONFLICT(adapter_id, field, locator) DO UPDATE SET
      hits = hits + @hit,
      misses = misses + @miss,
      strategy = excluded.strategy,
      shape = COALESCE(excluded.shape, rf_page_memory.shape),
      taught_by = COALESCE(excluded.taught_by, rf_page_memory.taught_by),
      last_seen_at = CURRENT_TIMESTAMP
  `);

  let written = 0;
  const run = db.transaction((entries: Observation[]) => {
    for (const entry of entries) {
      const field = tidy(entry?.field, 40);
      const locator = tidy(entry?.locator, 300);
      const strategy = tidy(entry?.strategy, 20) as Strategy;
      if (!field || !locator) continue;
      if (!(MEMORABLE_FIELDS as readonly string[]).includes(field)) continue;
      if (!STRATEGIES.includes(strategy)) continue;

      const taughtBy = Number.isInteger(entry?.taughtBy) ? Number(entry!.taughtBy) : null;
      upsert.run({
        adapterId,
        field,
        strategy: taughtBy ? 'taught' : strategy,
        locator,
        shape: shapeOf(entry?.value),
        hit: entry?.missed ? 0 : 1,
        miss: entry?.missed ? 1 : 0,
        taughtBy,
      });
      written++;
    }
  });
  run(observations.slice(0, 40));
  return written;
}

/** Everything remembered about a form, for the page that shows it. */
export function memoryFor(getDb: DbGetter, adapterId: number): Recollection[] {
  return recall(getDb, adapterId);
}

/** Forget one place, so the search finds it afresh. */
export function forget(getDb: DbGetter, adapterId: number, field: string, locator?: string | null): number {
  const db = getDb();
  const result = locator
    ? db.prepare('DELETE FROM rf_page_memory WHERE adapter_id = ? AND field = ? AND locator = ?')
      .run(adapterId, field, locator)
    : db.prepare('DELETE FROM rf_page_memory WHERE adapter_id = ? AND field = ?').run(adapterId, field);
  return Number(result.changes) || 0;
}
