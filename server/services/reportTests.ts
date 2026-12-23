/**
 * The Tests register: which examinations a printed report is laid out by.
 *
 * Read by the report on every print, and edited under Result Reports, Tests.
 * The shipped definitions are written the first time the register is read, so
 * a laboratory starts with something to review rather than an empty list, and
 * nothing is written again once it has decided.
 */
import {
  DEFAULT_REPORT_TESTS, FORMER_FBC_MEMBERS, parameterKey, type ReportTest,
} from '../../shared/constants/reportTests.js';
import { ANALYTE_DICTIONARY, canonicalAnalyte } from '../../shared/constants/formIntelligence.js';
import { REPORT_PARAMETERS } from '../../shared/constants/reportParameters.js';
import { activeFormulas } from '../../shared/constants/clinicalFormulas.js';
import { allFormulas } from './clinicalFormulaStore.js';

type DB = any;

function list(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(item => String(item)).filter(Boolean) : [];
  } catch { return []; }
}

function methods(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [name, method] of Object.entries(parsed)) {
      const text = String(method ?? '').trim();
      if (text) out[String(name)] = text;
    }
    return out;
  } catch { return {}; }
}

function fromRow(row: any): ReportTest {
  return {
    id: Number(row.id),
    testCode: String(row.test_code),
    name: String(row.name),
    specimen: row.specimen ?? '',
    method: row.method ?? '',
    members: list(row.members),
    calculated: list(row.calculated),
    graphs: Number(row.graphs ?? 0) === 1,
    interpretation: row.interpretation ?? '',
    memberMethods: methods(row.member_methods),
    sortOrder: Number(row.sort_order ?? 100),
    isActive: Number(row.is_active) === 1,
    isBuiltIn: Number(row.is_builtin) === 1,
  };
}

/**
 * Write the shipped definitions the register does not hold yet.
 *
 * A shipped examination can be switched off but not removed, so one that is
 * absent is one this version brought. It is written switched on, unless the
 * laboratory already reports any of its parameters under an examination of
 * its own, which then stands. The blood count takes its fuller list only
 * where the laboratory never changed the one first shipped.
 */
function ensureSeeded(db: DB): void {
  const held = db.prepare('SELECT test_code, members, calculated, is_builtin FROM rf_report_tests').all() as any[];
  const codes = new Set(held.map(row => String(row.test_code)));
  const missing = DEFAULT_REPORT_TESTS.filter(test => !codes.has(test.testCode));
  const count = held.find(row => row.test_code === 'FBC' && Number(row.is_builtin) === 1);
  const formerCount = count && JSON.stringify(list(count.members)) === JSON.stringify(FORMER_FBC_MEMBERS);
  if (!missing.length && !formerCount) return;

  const own = new Set(held.filter(row => Number(row.is_builtin) !== 1)
    .flatMap(row => [...list(row.members), ...list(row.calculated)]).map(name => parameterKey(name)));
  const insert = db.prepare(`INSERT OR IGNORE INTO rf_report_tests
      (test_code, name, specimen, method, members, calculated, graphs, sort_order, is_active, is_builtin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
  db.transaction(() => {
    for (const test of missing) {
      insert.run(test.testCode, test.name, test.specimen, test.method,
        JSON.stringify(test.members), JSON.stringify(test.calculated), test.graphs ? 1 : 0, test.sortOrder,
        test.members.some(name => own.has(parameterKey(name))) ? 0 : 1);
    }
    if (formerCount) {
      db.prepare("UPDATE rf_report_tests SET members = ? WHERE test_code = 'FBC' AND is_builtin = 1")
        .run(JSON.stringify(DEFAULT_REPORT_TESTS.find(test => test.testCode === 'FBC')!.members));
    }
  })();
}

/** The register, in print order. A database without the table prints one page of everything. */
export function loadTests(db: DB, options: { includeInactive?: boolean } = {}): ReportTest[] {
  try {
    ensureSeeded(db);
    const rows = db.prepare(`SELECT * FROM rf_report_tests
        ${options.includeInactive ? '' : 'WHERE is_active = 1'} ORDER BY sort_order, name, id`).all() as any[];
    return rows.map(fromRow);
  } catch {
    return [];
  }
}

export function testById(db: DB, id: number): ReportTest | null {
  ensureSeeded(db);
  const row = db.prepare('SELECT * FROM rf_report_tests WHERE id = ?').get(id) as any;
  return row ? fromRow(row) : null;
}

/** The parameters an examination may carry: this system's own names for them. */
export function parameterChoices(): Array<{ key: string; label: string; discipline: string }> {
  return [
    ...ANALYTE_DICTIONARY.map(entry => ({ key: entry.canonical, label: entry.canonical, discipline: entry.discipline as string })),
    ...REPORT_PARAMETERS.map(entry => ({ key: entry.name, label: entry.name, discipline: entry.discipline as string })),
  ];
}

/**
 * The calculated parameters an examination may report, one entry per name.
 *
 * A name with several equations — eGFR has three — is one choice, because
 * only one of them is switched on at a time and the report prints whichever
 * that is. A name whose equations are all switched off is still offered, and
 * marked, so a laboratory can see why it would not print.
 */
export function calculatedChoices(): Array<{ key: string; label: string; active: boolean; source: string | null }> {
  let formulas: ReturnType<typeof allFormulas> = [];
  try { formulas = allFormulas(); } catch { formulas = []; }
  const running = new Set(activeFormulas(formulas).map(formula => formula.key));
  const choices = new Map<string, { key: string; label: string; active: boolean; source: string | null }>();
  for (const formula of formulas) {
    const key = canonicalAnalyte(formula.name) ?? formula.name.toUpperCase();
    const held = choices.get(key);
    const active = running.has(formula.key);
    if (held) {
      if (active) { held.active = true; held.source = formula.source ?? held.source; }
      continue;
    }
    choices.set(key, { key, label: formula.name, active, source: active ? formula.source ?? null : null });
  }
  return [...choices.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export interface TestPayload {
  testCode: string;
  name: string;
  specimen: string;
  method: string;
  members: string[];
  calculated: string[];
  graphs: boolean;
  interpretation: string;
  memberMethods: Record<string, string>;
  sortOrder: number;
  isActive: boolean;
}

/** A method for each parameter the examination prints, and for nothing else. */
function methodsFor(value: unknown, parameters: string[]): Record<string, string> {
  const given = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const byKey = new Map(Object.entries(given).map(([name, method]) => [parameterKey(name), clean(method, 80)] as const));
  const out: Record<string, string> = {};
  for (const name of parameters) {
    const method = byKey.get(parameterKey(name));
    if (method) out[name] = method;
  }
  return out;
}

function clean(value: unknown, limit: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** Names as this system knows them, once each, in the order given. */
function names(value: unknown, limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const text = clean(raw, 60);
    if (!text) continue;
    const name = canonicalAnalyte(text) ?? text.toUpperCase();
    const key = parameterKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

/** What a request asks to be saved, checked. Returns the reason it cannot be, or the payload. */
export function testPayload(body: any, before: ReportTest | null): { error: string } | { payload: TestPayload } {
  const name = clean(body?.name ?? before?.name, 100);
  if (!name) return { error: 'Give the examination a name.' };
  // A shipped examination keeps its code: it is what the report number is built from.
  const code = before?.isBuiltIn
    ? before.testCode
    : clean(body?.testCode ?? before?.testCode, 16).toUpperCase().replace(/[^A-Z0-9-]+/g, '');
  if (!code) return { error: 'Give the examination a short code, such as FBC.' };
  if (code === 'OTHER') return { error: 'OTHER is the code the report uses for parameters no examination claims.' };
  const members = names(body?.members ?? before?.members, 80);
  const calculated = names(body?.calculated ?? before?.calculated, 20);
  if (!members.length && !calculated.length) return { error: 'An examination needs at least one parameter.' };
  const order = Number(body?.sortOrder ?? before?.sortOrder ?? 100);
  // Paragraphs are kept: an interpretation is often a short table of bands.
  const interpretation = String(body?.interpretation ?? before?.interpretation ?? '')
    .replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
  return {
    payload: {
      testCode: code,
      name,
      specimen: clean(body?.specimen ?? before?.specimen, 80),
      method: clean(body?.method ?? before?.method, 120),
      members,
      calculated,
      graphs: body?.graphs === undefined ? (before?.graphs ?? false) : body.graphs === true,
      interpretation,
      memberMethods: methodsFor(body?.memberMethods ?? before?.memberMethods, [...members, ...calculated]),
      sortOrder: Number.isFinite(order) ? Math.min(9999, Math.max(0, Math.round(order))) : 100,
      isActive: body?.isActive === undefined ? (before?.isActive ?? true) : body.isActive !== false,
    },
  };
}

export function createTest(db: DB, payload: TestPayload, userId: number): ReportTest {
  ensureSeeded(db);
  const taken = db.prepare('SELECT id FROM rf_report_tests WHERE test_code = ?').get(payload.testCode) as any;
  if (taken) throw new Error(`Another examination already uses the code ${payload.testCode}.`);
  const inserted = db.prepare(`INSERT INTO rf_report_tests
      (test_code, name, specimen, method, members, calculated, graphs, interpretation, member_methods,
       sort_order, is_active, is_builtin, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
    .run(payload.testCode, payload.name, payload.specimen || null, payload.method || null,
      JSON.stringify(payload.members), JSON.stringify(payload.calculated), payload.graphs ? 1 : 0,
      payload.interpretation || null, JSON.stringify(payload.memberMethods), payload.sortOrder,
      payload.isActive ? 1 : 0, userId);
  return testById(db, Number(inserted.lastInsertRowid))!;
}

export function updateTest(db: DB, id: number, payload: TestPayload, userId: number): ReportTest {
  const taken = db.prepare('SELECT id FROM rf_report_tests WHERE test_code = ? AND id != ?').get(payload.testCode, id) as any;
  if (taken) throw new Error(`Another examination already uses the code ${payload.testCode}.`);
  db.prepare(`UPDATE rf_report_tests SET test_code = ?, name = ?, specimen = ?, method = ?, members = ?,
      calculated = ?, graphs = ?, interpretation = ?, member_methods = ?, sort_order = ?, is_active = ?,
      updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(payload.testCode, payload.name, payload.specimen || null, payload.method || null,
      JSON.stringify(payload.members), JSON.stringify(payload.calculated), payload.graphs ? 1 : 0,
      payload.interpretation || null, JSON.stringify(payload.memberMethods), payload.sortOrder,
      payload.isActive ? 1 : 0, userId, id);
  return testById(db, id)!;
}

export function removeTest(db: DB, id: number): void {
  db.prepare('DELETE FROM rf_report_tests WHERE id = ? AND is_builtin = 0').run(id);
}
