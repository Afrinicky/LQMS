/**
 * The formulae this laboratory runs, which are the built-in ones until it
 * says otherwise.
 *
 * Same shape as the analyser model registry: a built-in catalogue, a table of
 * whatever the laboratory changed, and one answer when anything asks. A
 * formula may be edited, switched off, deleted, or added; a built-in that was
 * edited can be put back.
 */
import { BUILT_IN_FORMULAS, type ClinicalFormula } from '../../shared/constants/clinicalFormulas.js';
import { checkFormula } from '../../shared/constants/formulaEngine.js';

type DB = any;
type DbGetter = () => DB;

let getDb: DbGetter | null = null;

export function installFormulaStore(db: DbGetter): void {
  getDb = db;
}

function rows(): any[] {
  if (!getDb) return [];
  try {
    return getDb().prepare('SELECT * FROM rf_formulas ORDER BY id').all() as any[];
  } catch { return []; }
}

function fromRow(row: any): ClinicalFormula {
  return {
    key: String(row.formula_key),
    name: String(row.name),
    aliases: safeJson<string[]>(row.aliases, []),
    unit: row.unit ?? null,
    inputs: safeJson<ClinicalFormula['inputs']>(row.inputs, []),
    needs: safeJson<string[]>(row.needs, []),
    expression: String(row.expression ?? ''),
    validWhen: row.valid_when ?? undefined,
    invalidNote: row.invalid_note ?? undefined,
    group: row.formula_group ?? undefined,
    active: Number(row.is_active ?? 0) === 1,
    source: String(row.source ?? ''),
  };
}

function safeJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try { return (JSON.parse(value) ?? fallback) as T; } catch { return fallback; }
}

/**
 * Every formula, built-in and otherwise.
 *
 * A stored row replaces the built-in of the same key outright rather than
 * being merged into it: a laboratory that rewrote an equation has rewritten
 * it, and quietly keeping half of the original would be worse than either.
 */
export function allFormulas(): ClinicalFormula[] {
  const stored = new Map<string, any>();
  for (const row of rows()) stored.set(String(row.formula_key), row);

  const out: ClinicalFormula[] = [];
  for (const builtIn of BUILT_IN_FORMULAS) {
    const row = stored.get(builtIn.key);
    if (!row) { out.push({ ...builtIn }); continue; }
    stored.delete(builtIn.key);
    if (Number(row.is_deleted ?? 0) === 1) continue;
    out.push(fromRow(row));
  }
  for (const row of stored.values()) {
    if (Number(row.is_deleted ?? 0) === 1) continue;
    out.push(fromRow(row));
  }
  return out;
}

/** Is this one of the formulae that ship with the system? */
export function isBuiltIn(key: string): boolean {
  return BUILT_IN_FORMULAS.some(formula => formula.key === key);
}

export interface FormulaDraft {
  key?: string;
  name: string;
  aliases?: string[];
  unit?: string | null;
  inputs?: ClinicalFormula['inputs'];
  needs?: string[];
  expression: string;
  validWhen?: string | null;
  invalidNote?: string | null;
  group?: string | null;
  active?: boolean;
  source?: string;
}

/**
 * Check a formula before it is kept.
 *
 * The expression must parse, and every name it reads must be something it can
 * be given: an input it declares, a patient detail it declares, or one of the
 * two the engine supplies from the sex. A formula naming anything else would
 * never produce a result and would say only that something was missing, which
 * is a confusing way to find out about a typo.
 */
export function checkDraft(draft: FormulaDraft): { ok: boolean; error?: string } {
  if (!String(draft.name ?? '').trim()) return { ok: false, error: 'A formula needs a name.' };
  const parsed = checkFormula(draft.expression);
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const supplied = new Set<string>(['female', 'male', 'age']);
  for (const input of draft.inputs ?? []) {
    if (!String(input?.name ?? '').trim()) return { ok: false, error: 'Every input needs a name.' };
    if (!String(input?.analyte ?? '').trim()) return { ok: false, error: `Input "${input.name}" names no parameter.` };
    supplied.add(input.name);
  }
  for (const need of draft.needs ?? []) supplied.add(need);

  const unknown = parsed.names.filter(name => !supplied.has(name));
  if (unknown.length) {
    return {
      ok: false,
      error: `The formula uses ${unknown.join(', ')}, which nothing supplies. `
        + 'Add an input of that name, or a patient detail it needs.',
    };
  }
  if (draft.validWhen) {
    const guard = checkFormula(draft.validWhen);
    if (!guard.ok) return { ok: false, error: `The condition: ${guard.error}` };
    const strays = guard.names.filter(name => !supplied.has(name));
    if (strays.length) return { ok: false, error: `The condition uses ${strays.join(', ')}, which nothing supplies.` };
  }
  return { ok: true };
}

function slug(name: string): string {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
    || `formula_${Date.now().toString(36)}`;
}

/** Save a formula, built-in or the laboratory's own. */
export function saveFormula(draft: FormulaDraft): ClinicalFormula {
  const verdict = checkDraft(draft);
  if (!verdict.ok) throw new Error(verdict.error);
  const key = String(draft.key ?? '').trim() || slug(draft.name);

  /*
   * One equation per group at a time. Switching this one on switches off
   * whichever member was on, because two of them reporting the same parameter
   * would put two different numbers in one box.
   */
  if (draft.active && draft.group) {
    for (const other of allFormulas()) {
      if (other.key !== key && other.group === draft.group && other.active) {
        writeRow({ ...other, active: false });
      }
    }
  }
  writeRow({
    key,
    name: String(draft.name).trim(),
    aliases: (draft.aliases ?? []).map(a => String(a).trim()).filter(Boolean),
    unit: draft.unit ?? null,
    inputs: draft.inputs ?? [],
    needs: draft.needs ?? [],
    expression: String(draft.expression).trim(),
    validWhen: draft.validWhen || undefined,
    invalidNote: draft.invalidNote || undefined,
    group: draft.group || undefined,
    active: draft.active !== false,
    source: String(draft.source ?? '').trim(),
  });
  return allFormulas().find(formula => formula.key === key)!;
}

function writeRow(formula: ClinicalFormula): void {
  if (!getDb) throw new Error('The formula store is not ready.');
  getDb().prepare(`INSERT INTO rf_formulas
      (formula_key, name, aliases, unit, inputs, needs, expression, valid_when, invalid_note,
       formula_group, is_active, is_deleted, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(formula_key) DO UPDATE SET
        name = excluded.name, aliases = excluded.aliases, unit = excluded.unit,
        inputs = excluded.inputs, needs = excluded.needs, expression = excluded.expression,
        valid_when = excluded.valid_when, invalid_note = excluded.invalid_note,
        formula_group = excluded.formula_group, is_active = excluded.is_active,
        is_deleted = 0, source = excluded.source, updated_at = CURRENT_TIMESTAMP`)
    .run(formula.key, formula.name, JSON.stringify(formula.aliases), formula.unit,
      JSON.stringify(formula.inputs), JSON.stringify(formula.needs), formula.expression,
      formula.validWhen ?? null, formula.invalidNote ?? null, formula.group ?? null,
      formula.active ? 1 : 0, formula.source);
}

/**
 * Remove a formula.
 *
 * A laboratory's own is deleted. A built-in is marked removed rather than
 * deleted, because the catalogue would otherwise put it back on the next
 * start — and it can be restored.
 */
export function removeFormula(key: string): void {
  if (!getDb) throw new Error('The formula store is not ready.');
  if (isBuiltIn(key)) {
    const current = allFormulas().find(formula => formula.key === key) ?? BUILT_IN_FORMULAS.find(f => f.key === key)!;
    writeRow({ ...current, active: false });
    getDb().prepare('UPDATE rf_formulas SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE formula_key = ?').run(key);
    return;
  }
  getDb().prepare('DELETE FROM rf_formulas WHERE formula_key = ?').run(key);
}

/** Put a built-in back the way it shipped. */
export function restoreFormula(key: string): ClinicalFormula | null {
  if (!getDb || !isBuiltIn(key)) return null;
  getDb().prepare('DELETE FROM rf_formulas WHERE formula_key = ?').run(key);
  return allFormulas().find(formula => formula.key === key) ?? null;
}
