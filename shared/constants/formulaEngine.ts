/**
 * Working out a number from a formula a laboratory wrote.
 *
 * ----------------------------------------------------------------------------
 * Why this is not `eval`
 * ----------------------------------------------------------------------------
 * A laboratory may add and edit its own formulae, which means text somebody
 * typed into a settings page is evaluated on the server. Handing that to the
 * language's own evaluator would let a formula read the filesystem, reach the
 * network, or simply never return — and the person typing it need not have
 * meant any harm for the first mistake to take the service down.
 *
 * So this reads the text itself. It understands arithmetic, comparison, a
 * conditional, and a short list of named functions. There is no way to express
 * anything else: no property access, no calls to anything not on the list, no
 * loops, and therefore nothing that can run long. A formula either produces a
 * number or says why it could not.
 *
 * ----------------------------------------------------------------------------
 * What it understands
 * ----------------------------------------------------------------------------
 *   + - * / ^ ( )            arithmetic, ^ binding tightest and to the right
 *   < <= > >= == !=          comparison, giving 1 or 0
 *   && || !                  logic
 *   a ? b : c                a conditional
 *   min max abs round floor ceil sqrt ln log10 exp pow
 *   names                    supplied by the caller, and nothing else
 */

export interface FormulaResult {
  ok: boolean;
  value?: number;
  /** Which supplied names the expression actually read. */
  used?: string[];
  /** Names the expression needs that were not supplied. */
  missing?: string[];
  error?: string;
}

const FUNCTIONS: Record<string, { arity: number | 'any'; apply: (args: number[]) => number }> = {
  min: { arity: 'any', apply: args => Math.min(...args) },
  max: { arity: 'any', apply: args => Math.max(...args) },
  abs: { arity: 1, apply: ([a]) => Math.abs(a) },
  round: { arity: 'any', apply: ([a, places]) => {
    const p = Number.isFinite(places) ? Math.max(0, Math.min(6, Math.trunc(places))) : 0;
    return Number(a.toFixed(p));
  } },
  floor: { arity: 1, apply: ([a]) => Math.floor(a) },
  ceil: { arity: 1, apply: ([a]) => Math.ceil(a) },
  sqrt: { arity: 1, apply: ([a]) => Math.sqrt(a) },
  ln: { arity: 1, apply: ([a]) => Math.log(a) },
  log10: { arity: 1, apply: ([a]) => Math.log10(a) },
  exp: { arity: 1, apply: ([a]) => Math.exp(a) },
  pow: { arity: 2, apply: ([a, b]) => Math.pow(a, b) },
};

type Token = { kind: 'number'; value: number } | { kind: 'name'; value: string } | { kind: 'op'; value: string };

/** The longest operators first, so `<=` is never read as `<` then `=`. */
const OPERATORS = ['<=', '>=', '==', '!=', '&&', '||', '+', '-', '*', '/', '^', '(', ')', ',', '?', ':', '<', '>', '!'];

function tokenise(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const match = /^\d*\.?\d+(e[+-]?\d+)?/i.exec(source.slice(i));
      if (!match) throw new Error(`Cannot read a number at position ${i + 1}.`);
      tokens.push({ kind: 'number', value: Number(match[0]) });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i))!;
      tokens.push({ kind: 'name', value: match[0] });
      i += match[0].length;
      continue;
    }
    const op = OPERATORS.find(candidate => source.startsWith(candidate, i));
    if (!op) throw new Error(`"${ch}" has no meaning in a formula (position ${i + 1}).`);
    tokens.push({ kind: 'op', value: op });
    i += op.length;
  }
  return tokens;
}

/**
 * Read and evaluate in one pass.
 *
 * A separate tree would be tidier and is not worth it: these expressions are
 * one line long, and evaluating as it reads keeps the whole thing short enough
 * to check by eye, which matters more for something that computes a clinical
 * number than elegance does.
 */
export function evaluateFormula(expression: string, variables: Record<string, number | null | undefined>): FormulaResult {
  const text = String(expression ?? '').trim();
  if (!text) return { ok: false, error: 'The formula is empty.' };
  if (text.length > 600) return { ok: false, error: 'The formula is too long to be one.' };

  let tokens: Token[];
  try { tokens = tokenise(text); }
  catch (error) { return { ok: false, error: (error as Error).message }; }
  if (!tokens.length) return { ok: false, error: 'The formula is empty.' };

  let at = 0;
  const used = new Set<string>();
  const missing = new Set<string>();

  const peek = (): Token | null => tokens[at] ?? null;
  const isOp = (value: string): boolean => { const t = peek(); return Boolean(t && t.kind === 'op' && t.value === value); };
  const take = (value: string): boolean => { if (!isOp(value)) return false; at++; return true; };
  const expect = (value: string): void => { if (!take(value)) throw new Error(`Expected "${value}".`); };

  function conditional(): number {
    const test = logicalOr();
    if (!take('?')) return test;
    const whenTrue = conditional();
    expect(':');
    const whenFalse = conditional();
    return test ? whenTrue : whenFalse;
  }
  function logicalOr(): number {
    let left = logicalAnd();
    while (take('||')) { const right = logicalAnd(); left = (left || right) ? 1 : 0; }
    return left;
  }
  function logicalAnd(): number {
    let left = comparison();
    while (take('&&')) { const right = comparison(); left = (left && right) ? 1 : 0; }
    return left;
  }
  function comparison(): number {
    let left = additive();
    for (;;) {
      if (take('<=')) left = left <= additive() ? 1 : 0;
      else if (take('>=')) left = left >= additive() ? 1 : 0;
      else if (take('==')) left = left === additive() ? 1 : 0;
      else if (take('!=')) left = left !== additive() ? 1 : 0;
      else if (take('<')) left = left < additive() ? 1 : 0;
      else if (take('>')) left = left > additive() ? 1 : 0;
      else return left;
    }
  }
  function additive(): number {
    let left = multiplicative();
    for (;;) {
      if (take('+')) left += multiplicative();
      else if (take('-')) left -= multiplicative();
      else return left;
    }
  }
  function multiplicative(): number {
    let left = power();
    for (;;) {
      if (take('*')) left *= power();
      else if (take('/')) {
        const divisor = power();
        if (divisor === 0) throw new Error('This formula divides by zero for these results.');
        left /= divisor;
      } else return left;
    }
  }
  function power(): number {
    const base = unary();
    // Right-associative, and the exponent may itself be signed: 2^-1.2.
    if (take('^')) return Math.pow(base, power());
    return base;
  }
  function unary(): number {
    if (take('-')) return -unary();
    if (take('+')) return unary();
    if (take('!')) return unary() ? 0 : 1;
    return primary();
  }
  function primary(): number {
    const token = peek();
    if (!token) throw new Error('The formula ends before it is finished.');
    if (token.kind === 'number') { at++; return token.value; }
    if (token.kind === 'op' && token.value === '(') {
      at++;
      const value = conditional();
      expect(')');
      return value;
    }
    if (token.kind === 'name') {
      at++;
      const name = token.value;
      const fn = FUNCTIONS[name];
      if (isOp('(')) {
        if (!fn) throw new Error(`There is no function called "${name}".`);
        at++;
        const args: number[] = [];
        if (!isOp(')')) {
          do { args.push(conditional()); } while (take(','));
        }
        expect(')');
        if (fn.arity !== 'any' && args.length !== fn.arity) {
          throw new Error(`${name} takes ${fn.arity} value(s), not ${args.length}.`);
        }
        if (!args.length) throw new Error(`${name} needs something to work on.`);
        return fn.apply(args);
      }
      if (fn) throw new Error(`"${name}" is a function and needs brackets.`);
      const value = variables[name];
      if (value === null || value === undefined || !Number.isFinite(Number(value))) {
        missing.add(name);
        // Carried on with, so EVERY missing name is reported rather than only
        // the first — a form asking for three things it has none of should say
        // so once.
        return Number.NaN;
      }
      used.add(name);
      return Number(value);
    }
    throw new Error(`"${token.value}" cannot start a value.`);
  }

  let value: number;
  try { value = conditional(); }
  catch (error) { return { ok: false, error: (error as Error).message, missing: [...missing] }; }
  if (at < tokens.length) {
    return { ok: false, error: 'There is something left over at the end of the formula.' };
  }
  if (missing.size) return { ok: false, missing: [...missing], used: [...used], error: 'Some values are not available.' };
  if (!Number.isFinite(value)) return { ok: false, used: [...used], error: 'The formula did not produce a number.' };
  return { ok: true, value, used: [...used], missing: [] };
}

/** Every name a formula reads, without evaluating it. */
export function formulaNames(expression: string): string[] {
  let tokens: Token[];
  try { tokens = tokenise(String(expression ?? '')); } catch { return []; }
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== 'name') continue;
    const next = tokens[i + 1];
    if (next && next.kind === 'op' && next.value === '(') continue;
    if (FUNCTIONS[token.value]) continue;
    names.add(token.value);
  }
  return [...names];
}

/**
 * Does this text parse, and what does it need? Used before a formula is saved.
 *
 * The expression is run once over stand-in numbers to catch what a reading
 * pass cannot — a function given the wrong number of arguments, say. Two kinds
 * of complaint from that run are NOT faults in the formula:
 *
 *   Missing values, because the point is to check the text, not to have data.
 *
 *   A division by zero. The stand-ins are arbitrary, and a sound formula can
 *   divide by a difference between two of them: `albumin / (total_protein -
 *   albumin)` is the albumin/globulin ratio and is correct, but with equal
 *   stand-ins its denominator is nothing. Refusing it would stop a laboratory
 *   saving a formula that works perfectly on real results. Whether a real
 *   specimen divides by zero is decided when it is run, and reported then.
 */
export function checkFormula(expression: string): { ok: boolean; error?: string; names: string[] } {
  const names = formulaNames(expression);
  const probe: Record<string, number> = {};
  // Distinct values, so a difference between two names is rarely zero.
  names.forEach((name, index) => { probe[name] = index + 2; });
  const outcome = evaluateFormula(expression, probe);
  if (!outcome.ok && outcome.error && !outcome.missing?.length && !/divides by zero/i.test(outcome.error)) {
    return { ok: false, error: outcome.error, names };
  }
  return { ok: true, names };
}
