import {
  FormEvent, useEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link } from 'react-router-dom';
import { api, API_BASE, getToken, errorText } from '../services/api';
import type { Staff, Section, UnitSupervisor, UnitSupervisors } from '../../shared/types/api';
import { usePermissions } from '../hooks/usePermissions';
import TextField from '../components/ui/TextField';
import { Notice } from '../components/ui/Feedback';

// ==========================================================================
// Scheduling boards — the department duty roster (Excel-like editable grid),
// the unit/staff reassignment memo, and per-unit bench schedules. All three
// render a monthly, fully editable view for managers/unit supervisors and a
// read-only view for other staff, and each prints to match the paper form.
// ==========================================================================

export type ShiftType = { id: number; code: string; label: string; category: string; bg_color: string; text_color: string; display_order: number; is_active: number; is_system: number };
type RosterRow = { id: number; staff_id: number | null; label: string | null; display_order: number; staff_name?: string | null };
type Cell = { row_id: number; day: number; shift_code: string | null; note?: string | null };
type Roster = { id: number; roster_number: string; month: string; title: string; status: string; shift_codes: string; header_org?: string; header_facility?: string; header_subtitle?: string; notes?: string | null; department_name?: string; rows: RosterRow[]; cells: Cell[]; shiftTypes: ShiftType[] };

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAY = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function monthDays(month: string) {
  const [y, m] = (month || '').split('-').map(Number);
  const year = y || new Date().getFullYear();
  const mi = (m || new Date().getMonth() + 1) - 1;
  const days = new Date(year, mi + 1, 0).getDate();
  return { year, mi, days, label: `${MONTHS[mi]}, ${year}`, weekday: (d: number) => WEEKDAY[new Date(year, mi, d).getDay()], isWeekend: (d: number) => { const w = new Date(year, mi, d).getDay(); return w === 0 || w === 6; } };
}

/**
 * A rectangular block of the roster grid: rows by index, columns by day.
 *
 * Both ends are inclusive, because a selection of one cell is a real
 * selection and an exclusive end would have to encode it as a width of one.
 */
type GridRange = { r1: number; c1: number; r2: number; c2: number };
type GridCell = { r: number; c: number };
const rangeBetween = (a: GridCell, b: GridCell): GridRange => ({
  r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r), c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c),
});
const withinRange = (range: GridRange | null, r: number, c: number) =>
  !!range && r >= range.r1 && r <= range.r2 && c >= range.c1 && c <= range.c2;
/**
 * A selection is a LIST of blocks, because Ctrl-clicking adds one.
 *
 * Overlapping blocks are allowed and are counted once, so "36 cells
 * selected" is the number of cells a code would be written to rather than
 * the sum of the rectangles.
 */
const inSelection = (ranges: GridRange[], r: number, c: number) => ranges.some(g => withinRange(g, r, c));
const selectionKeys = (ranges: GridRange[]): Array<{ r: number; c: number }> => {
  const seen = new Set<string>();
  const out: Array<{ r: number; c: number }> = [];
  for (const g of ranges) {
    for (let r = g.r1; r <= g.r2; r++) {
      for (let c = g.c1; c <= g.c2; c++) {
        const key = `${r}:${c}`;
        if (seen.has(key)) continue;
        seen.add(key); out.push({ r, c });
      }
    }
  }
  return out;
};
const selectionSize = (ranges: GridRange[]) => selectionKeys(ranges).length;
/** The smallest block that holds every selected block — what a copy covers. */
const selectionBounds = (ranges: GridRange[]): GridRange | null => ranges.length === 0 ? null : ranges.reduce((a, g) => ({
  r1: Math.min(a.r1, g.r1), r2: Math.max(a.r2, g.r2), c1: Math.min(a.c1, g.c1), c2: Math.max(a.c2, g.c2),
}));

function thisMonthValue() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
function nextMonthValue() { const d = new Date(); d.setMonth(d.getMonth() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }

async function openPrintPage(path: string, onError: (m: string) => void) {
  try {
    const token = getToken();
    const res = await fetch(`${API_BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined });
    if (!res.ok) throw new Error(await res.text() || res.statusText);
    const html = await res.text();
    const w = window.open('', '_blank');
    if (!w) { onError('Pop-up blocked. Allow pop-ups to open the print dialog.'); return; }
    w.document.open(); w.document.write(html); w.document.close();
  } catch (e) { onError(errorText(e)); }
}

const statusBadge = (s: string) => <span className={`badge ${s === 'approved' ? 'approved' : s === 'published' ? 'active' : ''}`}>{s}</span>;

// ============================ Duty Roster Board ============================
export function DutyRosterBoard({ staff, canEdit }: { staff: Staff[]; canEdit: boolean }) {
  const { can } = usePermissions();
  const [rosters, setRosters] = useState<Array<{ id: number; roster_number: string; month: string; title: string; status: string }>>([]);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [newMonth, setNewMonth] = useState(nextMonthValue());
  const [copyFrom, setCopyFrom] = useState('');
  // The creation form, opened from the header rather than crowded into it:
  // a roster carries a title, the staff it covers and the shift codes it
  // uses, and none of those could be set until after it existed.
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newStaffIds, setNewStaffIds] = useState<string[]>([]);
  // Which of the open roster's side panels is showing: its details, or the
  // order and labels of its rows. One at a time, so the grid keeps the page.
  const [panel, setPanel] = useState<null | 'details' | 'rows'>(null);
  const [paint, setPaint] = useState<string>('M');
  const [erase, setErase] = useState(false);
  // local editable cell map: `${rowId}:${day}` -> code
  const [cellMap, setCellMap] = useState<Map<string, string>>(new Map());
  const dirty = useRef<Set<string>>(new Set());
  const [addStaffId, setAddStaffId] = useState('');
  const [addLabel, setAddLabel] = useState('');
  // The spreadsheet selection: the block that is selected, the cell the
  // keyboard is on, the corner a drag or a shift-click extends from, and
  // which kind of drag is in progress.
  const [selection, setSelection] = useState<GridRange[]>([]);
  const [active, setActive] = useState<GridCell | null>(null);
  const anchor = useRef<GridCell | null>(null);
  const dragging = useRef<null | 'cell' | 'row' | 'column' | 'fill'>(null);
  const typed = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const gridRef = useRef<HTMLDivElement | null>(null);
  // The fill handle: the block the pattern is taken from, and the block it is
  // being dragged out to. Both are refs, because the drag ends on a window
  // listener that would otherwise close over the state as it was when the
  // listener was registered.
  const fillFrom = useRef<GridRange | null>(null);
  const fillTo = useRef<GridRange | null>(null);
  const commitFill = useRef<() => void>(() => {});
  // Undo and redo: whole snapshots of the painted cells. A month for twenty
  // people is a few hundred short strings, so a depth of fifty is cheap, and
  // anything subtler would have to model each kind of edit separately.
  const history = useRef<{ past: Array<Map<string, string>>; future: Array<Map<string, string>> }>({ past: [], future: [] });
  const [historyDepth, setHistoryDepth] = useState({ past: 0, future: 0 });

  // A drag that ends anywhere on the page ends the drag: releasing the button
  // outside the table must not leave the grid still selecting. A fill is
  // applied at that moment, which is when the person has chosen how far.
  useEffect(() => {
    const stop = () => {
      if (dragging.current === 'fill') commitFill.current();
      dragging.current = null;
      fillFrom.current = null; fillTo.current = null;
    };
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, []);

  function loadList() { api<typeof rosters>('/scheduling/duty-rosters').then(setRosters).catch(e => setError(errorText(e))); }
  useEffect(() => { loadList(); }, []);

  async function open(id: number) {
    setError(null); setMsg(null);
    try {
      const r = await api<Roster>(`/scheduling/duty-rosters/${id}`);
      setRoster(r);
      const m = new Map<string, string>();
      for (const c of r.cells) if (c.shift_code) m.set(`${c.row_id}:${c.day}`, c.shift_code);
      setCellMap(m); dirty.current = new Set();
      setSelection([]); setActive(null); anchor.current = null; setPanel(null);
      history.current = { past: [], future: [] }; setHistoryDepth({ past: 0, future: 0 });
    } catch (e) { setError(errorText(e)); }
  }

  async function createRoster(e: FormEvent) {
    e.preventDefault(); setError(null); setMsg(null);
    try {
      const r = await api<{ id: number }>('/scheduling/duty-rosters', {
        method: 'POST',
        body: JSON.stringify({
          month: newMonth,
          copyFromId: copyFrom || undefined,
          title: newTitle.trim() || undefined,
          // Only when the person chose: an empty list means the whole
          // register, which is what most laboratories want.
          staffIds: !copyFrom && newStaffIds.length ? newStaffIds.map(Number) : undefined,
        }),
      });
      setCopyFrom(''); setNewTitle(''); setNewStaffIds([]); setCreating(false);
      loadList(); await open(r.id);
      setMsg(copyFrom
        ? 'The roster was created from the earlier one. Adjust the shifts and publish it.'
        : newStaffIds.length
          ? `The roster was created for ${newStaffIds.length} member(s) of staff. Select the cells and type a shift code.`
          : 'The roster was created for every active member of staff. Select the cells and type a shift code.');
    } catch (e) { setError(errorText(e)); }
  }

  const enabledShifts = useMemo(() => {
    if (!roster) return [] as ShiftType[];
    let codes: string[] = [];
    try { codes = JSON.parse(roster.shift_codes || '[]'); } catch { codes = []; }
    const active = roster.shiftTypes.filter(s => s.is_active);
    const chosen = codes.length ? active.filter(s => codes.includes(s.code)) : active;
    return chosen.sort((a, b) => a.display_order - b.display_order);
  }, [roster]);

  const shiftByCode = useMemo(() => new Map((roster?.shiftTypes || []).map(s => [s.code, s])), [roster]);
  const md = roster ? monthDays(roster.month) : null;

  /*
   * How wide the NAMES column has to be.
   *
   * It was a flat 168px with the text clipped, so the grid read "BENEDICT
   * ODEI-BAW" and "STEPHEN APPIAH-KA" — the people on duty, identifiable
   * only by guesswork, and the printed sheet carried the same truncation.
   * It is measured from the longest name instead, and bounded so a single
   * long name cannot push a month of days off the screen; a name longer
   * than the bound wraps rather than being cut.
   */
  // A row's own label is what it reads as, where one is given.
  const rowName = (row: RosterRow) => row.label || (row.staff_id ? row.staff_name || '' : '');
  const nameColumnWidth = useMemo(() => {
    const longest = (roster?.rows ?? []).reduce((widest, row) => Math.max(widest, rowName(row).length), 0);
    return Math.min(260, Math.max(168, Math.ceil(longest * 7.2) + 18));
  }, [roster]);

  /*
   * How far down the second header row is frozen.
   *
   * The two header rows are frozen separately, so the lower one needs the
   * upper one's height as its offset. Worked out in CSS it was a border
   * short, and the names scrolled through the hairline that left; measured
   * after the grid has rendered it is right at any font size or zoom.
   */
  useEffect(() => {
    const surface = gridRef.current;
    if (!surface) return;
    const first = surface.querySelector('thead tr:first-child') as HTMLElement | null;
    if (first) surface.style.setProperty('--rg-head-h', `${first.getBoundingClientRect().height}px`);
  }, [roster, nameColumnWidth]);


  /*
   * Writing cells: one state change for the whole selection.
   *
   * Filling a row used to call the single-cell writer thirty-one times, which
   * is thirty-one renders of the grid. A selection can be the whole month for
   * every member of staff, so every write — a keystroke, a paste, a fill —
   * goes in as one batch.
   */
  function writeCells(entries: Array<{ rowId: number; day: number; code: string }>) {
    if (!canEdit || entries.length === 0) return;
    // The state before this edit, so it can be stepped back. One snapshot per
    // user action: a fill, a keystroke, a paste.
    history.current.past.push(new Map(cellMap));
    if (history.current.past.length > 50) history.current.past.shift();
    history.current.future = [];
    setHistoryDepth({ past: history.current.past.length, future: 0 });
    for (const entry of entries) dirty.current.add(`${entry.rowId}:${entry.day}`);
    setCellMap(prev => {
      const next = new Map(prev);
      for (const entry of entries) {
        const key = `${entry.rowId}:${entry.day}`;
        if (entry.code) next.set(key, entry.code); else next.delete(key);
      }
      return next;
    });
  }

  /**
   * Step the grid back, or forward again.
   *
   * Whatever differs between the two states is marked unsaved, so stepping
   * back over a change that was already saved still sends the reversal to the
   * server on the next Save rather than leaving the sheet and the record
   * disagreeing.
   */
  function restore(to: Map<string, string>, from: Map<string, string>) {
    for (const key of new Set([...to.keys(), ...from.keys()])) {
      if (to.get(key) !== from.get(key)) dirty.current.add(key);
    }
    setCellMap(to);
  }
  function undo() {
    const previous = history.current.past.pop();
    if (!previous) return;
    history.current.future.push(new Map(cellMap));
    setHistoryDepth({ past: history.current.past.length, future: history.current.future.length });
    restore(previous, cellMap);
  }
  function redo() {
    const next = history.current.future.pop();
    if (!next) return;
    history.current.past.push(new Map(cellMap));
    setHistoryDepth({ past: history.current.past.length, future: history.current.future.length });
    restore(next, cellMap);
  }
  function setCell(rowId: number, day: number, code: string) { writeCells([{ rowId, day, code }]); }
  function fillRow(rowId: number) {
    if (!md) return;
    writeCells(Array.from({ length: md.days }, (_, i) => ({ rowId, day: i + 1, code: erase ? '' : paint })));
  }

  /* ====================================================================
     The grid's selection — the spreadsheet behaviour this board needed
     --------------------------------------------------------------------
     A month of duty for twenty people is 620 cells, and the only way to
     set them was one click per cell. The grid now selects the way a
     spreadsheet does: click and drag a block, click a name for the whole
     row, click a day for the whole column, shift-click to extend, the
     arrow keys to move and shift with them to extend. A shift code is then
     typed, or chosen from the toolbar, and applies to everything selected;
     Delete clears it; Ctrl/Cmd+C and Ctrl/Cmd+V copy and paste a block as
     tab-separated text, so a pattern can be taken from one week to the
     next or built up in a spreadsheet and brought in whole.

     Rows are addressed by their index in `roster.rows` and columns by the
     day of the month, which is what the cells themselves are keyed on.
     ==================================================================== */
  const rowCount = roster?.rows.length ?? 0;
  const dayCount = md?.days ?? 0;

  /**
   * How a new block joins the selection.
   *
   * `add` — Ctrl or Cmd held — puts a second block beside the first, the way
   * a spreadsheet does, so a week here and a week there can be filled in one
   * go. `extend` — Shift held — stretches the block last worked on. Neither
   * replaces everything.
   */
  function place(range: GridRange, how: { extend: boolean; add: boolean }) {
    setSelection(current => {
      if (how.add) return [...current, range];
      if (how.extend && current.length > 0) return [...current.slice(0, -1), range];
      return [range];
    });
  }
  function selectCell(r: number, c: number, extend: boolean, add = false) {
    const row = Math.max(0, Math.min(rowCount - 1, r));
    const col = Math.max(1, Math.min(dayCount, c));
    const from = extend && !add && anchor.current ? anchor.current : { r: row, c: col };
    if (!extend || add) anchor.current = { r: row, c: col };
    place(rangeBetween(from, { r: row, c: col }), { extend, add });
    setActive({ r: row, c: col });
  }
  function selectRowBand(r: number, extend: boolean, add = false) {
    const row = Math.max(0, Math.min(rowCount - 1, r));
    const from = extend && !add && anchor.current ? anchor.current.r : row;
    if (!extend || add) anchor.current = { r: row, c: 1 };
    place({ r1: Math.min(from, row), r2: Math.max(from, row), c1: 1, c2: Math.max(1, dayCount) }, { extend, add });
    setActive({ r: row, c: 1 });
  }
  function selectColumnBand(c: number, extend: boolean, add = false) {
    const col = Math.max(1, Math.min(dayCount, c));
    const from = extend && !add && anchor.current ? anchor.current.c : col;
    if (!extend || add) anchor.current = { r: 0, c: col };
    place({ r1: 0, r2: Math.max(0, rowCount - 1), c1: Math.min(from, col), c2: Math.max(from, col) }, { extend, add });
    setActive({ r: 0, c: col });
  }
  function selectEverything() {
    if (!rowCount || !dayCount) return;
    anchor.current = { r: 0, c: 1 };
    setSelection([{ r1: 0, r2: rowCount - 1, c1: 1, c2: dayCount }]);
    setActive({ r: 0, c: 1 });
  }

  /** Apply a shift code — or clear, with an empty code — to the whole selection. */
  function applyToSelection(code: string) {
    if (!canEdit || selection.length === 0 || !roster) return;
    const entries: Array<{ rowId: number; day: number; code: string }> = [];
    for (const cell of selectionKeys(selection)) {
      const row = roster.rows[cell.r];
      if (row) entries.push({ rowId: row.id, day: cell.c, code });
    }
    writeCells(entries);
  }

  /**
   * The fill handle, dragged out of the corner of a block.
   *
   * It extends along ONE axis — whichever the pointer has travelled further
   * in — and repeats the block's pattern over everything it covers, so a
   * fortnight of alternating duty is drawn once and pulled across the month.
   */
  function previewFill(r: number, c: number) {
    const origin = fillFrom.current;
    if (!origin) return;
    const down = r > origin.r2 ? r - origin.r2 : origin.r1 - r;
    const across = c > origin.c2 ? c - origin.c2 : origin.c1 - c;
    const next = { ...origin };
    if (down <= 0 && across <= 0) { fillTo.current = next; setSelection([next]); return; }
    if (down >= across) { if (r > origin.r2) next.r2 = r; else next.r1 = r; }
    else if (c > origin.c2) next.c2 = c; else next.c1 = c;
    fillTo.current = next;
    setSelection([next]);
  }
  commitFill.current = () => {
    const origin = fillFrom.current;
    const target = fillTo.current;
    if (!origin || !target || !roster) return;
    const height = origin.r2 - origin.r1 + 1;
    const width = origin.c2 - origin.c1 + 1;
    const entries: Array<{ rowId: number; day: number; code: string }> = [];
    for (let r = target.r1; r <= target.r2; r++) {
      for (let c = target.c1; c <= target.c2; c++) {
        if (withinRange(origin, r, c)) continue;
        // Modulo twice, so a block dragged UPWARDS reads from the right place
        // rather than from a negative offset.
        const sourceRow = roster.rows[origin.r1 + (((r - origin.r1) % height) + height) % height];
        const sourceDay = origin.c1 + (((c - origin.c1) % width) + width) % width;
        const targetRow = roster.rows[r];
        if (!sourceRow || !targetRow) continue;
        entries.push({ rowId: targetRow.id, day: c, code: cellMap.get(`${sourceRow.id}:${sourceDay}`) || '' });
      }
    }
    writeCells(entries);
  };

  /**
   * Typing a code.
   *
   * Codes are not all one letter — AL, SL, LWP — so the keystrokes are
   * gathered for a moment and matched as a prefix: "A" then "L" fills the
   * selection with annual leave, and a pause starts the next code afresh.
   */
  function typeShiftCode(character: string): boolean {
    const codes = enabledShifts.map(s => s.code.toUpperCase());
    if (codes.length === 0) return false;
    const now = Date.now();
    const carried = now - typed.current.at > 900 ? '' : typed.current.text;
    let attempt = (carried + character).toUpperCase();
    let candidates = codes.filter(c => c.startsWith(attempt));
    if (candidates.length === 0) {
      attempt = character.toUpperCase();
      candidates = codes.filter(c => c.startsWith(attempt));
    }
    if (candidates.length === 0) { typed.current = { text: '', at: now }; return false; }
    typed.current = { text: attempt, at: now };
    const exact = candidates.find(c => c === attempt) ?? (candidates.length === 1 ? candidates[0] : null);
    if (exact) {
      const shift = enabledShifts.find(s => s.code.toUpperCase() === exact);
      if (shift) { applyToSelection(shift.code); setPaint(shift.code); setErase(false); }
    }
    return true;
  }

  function moveActive(dr: number, dc: number, extend: boolean) {
    const base = active ?? { r: 0, c: 1 };
    selectCell(base.r + dr, base.c + dc, extend);
  }

  function onGridKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!roster || !md) return;
    const meta = e.ctrlKey || e.metaKey;
    if (meta) {
      const key = e.key.toLowerCase();
      if (key === 'a') { selectEverything(); e.preventDefault(); return; }
      if (key === 'z' && !e.shiftKey) { undo(); e.preventDefault(); return; }
      if (key === 'y' || (key === 'z' && e.shiftKey)) { redo(); e.preventDefault(); return; }
      return;                                          // leave copy, paste and the browser's own keys alone
    }
    switch (e.key) {
      case 'ArrowUp': moveActive(-1, 0, e.shiftKey); e.preventDefault(); return;
      case 'ArrowDown': moveActive(1, 0, e.shiftKey); e.preventDefault(); return;
      case 'ArrowLeft': moveActive(0, -1, e.shiftKey); e.preventDefault(); return;
      case 'ArrowRight': moveActive(0, 1, e.shiftKey); e.preventDefault(); return;
      case 'Home': selectCell(active?.r ?? 0, 1, e.shiftKey); e.preventDefault(); return;
      case 'End': selectCell(active?.r ?? 0, dayCount, e.shiftKey); e.preventDefault(); return;
      case 'Enter': moveActive(e.shiftKey ? -1 : 1, 0, false); e.preventDefault(); return;
      case 'Tab': moveActive(0, e.shiftKey ? -1 : 1, false); e.preventDefault(); return;
      case 'Delete': case 'Backspace': applyToSelection(''); e.preventDefault(); return;
      case 'Escape': setSelection([]); setActive(null); return;
      default: break;
    }
    if (e.key.length === 1 && e.key !== ' ' && typeShiftCode(e.key)) e.preventDefault();
    else if (e.key === ' ') { applyToSelection(erase ? '' : paint); e.preventDefault(); }
  }

  /**
   * The selection as tab-separated text, so it pastes into a spreadsheet.
   *
   * Several blocks are copied as the smallest block that holds them all,
   * with anything not selected left blank. A spreadsheet refuses this
   * outright; copying the rectangle is more use than an error, and it pastes
   * back exactly where it came from.
   */
  function selectionAsText(): string {
    const bounds = selectionBounds(selection);
    if (!bounds || !roster) return '';
    const lines: string[] = [];
    for (let r = bounds.r1; r <= bounds.r2; r++) {
      const row = roster.rows[r];
      if (!row) continue;
      const cols: string[] = [];
      for (let c = bounds.c1; c <= bounds.c2; c++) {
        cols.push(inSelection(selection, r, c) ? (cellMap.get(`${row.id}:${c}`) || '') : '');
      }
      lines.push(cols.join('\t'));
    }
    return lines.join('\n');
  }
  function onGridCopy(e: ReactClipboardEvent<HTMLDivElement>) {
    if (selection.length === 0) return;
    e.clipboardData.setData('text/plain', selectionAsText());
    e.preventDefault();
  }
  function onGridPaste(e: ReactClipboardEvent<HTMLDivElement>) {
    const bounds = selectionBounds(selection);
    if (!canEdit || !bounds || !roster || !md) return;
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    const block = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').map(line => line.split('\t'));
    const entries: Array<{ rowId: number; day: number; code: string }> = [];
    for (let i = 0; i < block.length; i++) {
      const row = roster.rows[bounds.r1 + i];
      if (!row) break;
      for (let j = 0; j < block[i].length; j++) {
        const day = bounds.c1 + j;
        if (day > md.days) break;
        // Only a code this roster knows is written; anything else clears the
        // cell rather than painting a shift the legend cannot explain.
        const raw = block[i][j].trim().toUpperCase();
        const known = raw ? roster.shiftTypes.find(st => st.code.toUpperCase() === raw) : null;
        entries.push({ rowId: row.id, day, code: known ? known.code : '' });
      }
    }
    writeCells(entries);
  }

  async function save() {
    if (!roster) return;
    setError(null); setMsg(null);
    const cells = Array.from(dirty.current).map(key => { const [rowId, day] = key.split(':').map(Number); return { rowId, day, shiftCode: cellMap.get(key) || '' }; });
    try {
      await api(`/scheduling/duty-rosters/${roster.id}/cells`, { method: 'POST', body: JSON.stringify({ cells }) });
      dirty.current = new Set(); setMsg('Saved.');
    } catch (e) { setError(errorText(e)); }
  }
  async function addRow(e: FormEvent) {
    e.preventDefault(); if (!roster) return;
    try {
      await api(`/scheduling/duty-rosters/${roster.id}/rows`, { method: 'POST', body: JSON.stringify({ staffId: addStaffId || null, label: addStaffId ? null : (addLabel || null) }) });
      setAddStaffId(''); setAddLabel(''); await open(roster.id);
    } catch (e) { setError(errorText(e)); }
  }
  async function deleteRow(rowId: number) {
    if (!roster || !confirm('Remove this row?')) return;
    try { await api(`/scheduling/duty-roster-rows/${rowId}`, { method: 'DELETE' }); await open(roster.id); } catch (e) { setError(errorText(e)); }
  }
  async function act(path: string, ok: string) {
    if (!roster) return; setError(null);
    try { await api(`/scheduling/duty-rosters/${roster.id}/${path}`, { method: 'POST', body: JSON.stringify({}) }); setMsg(ok); loadList(); await open(roster.id); } catch (e) { setError(errorText(e)); }
  }
  async function removeRoster(id: number) {
    if (!confirm('Delete this entire roster?')) return;
    try { await api(`/scheduling/duty-rosters/${id}`, { method: 'DELETE' }); if (roster?.id === id) setRoster(null); loadList(); } catch (e) { setError(errorText(e)); }
  }

  /** Save a change to the roster itself — its title, masthead, notes or codes. */
  async function saveDetails(patch: Record<string, unknown>) {
    if (!roster) return;
    setError(null); setMsg(null);
    try {
      await api(`/scheduling/duty-rosters/${roster.id}`, { method: 'PUT', body: JSON.stringify(patch) });
      loadList(); await open(roster.id); setMsg('The roster was saved.');
    } catch (e) { setError(errorText(e)); }
  }

  /** Give a row its own printed label, or take the override away. */
  async function renameRow(rowId: number, label: string) {
    if (!roster) return;
    setError(null);
    try {
      await api(`/scheduling/duty-roster-rows/${rowId}`, { method: 'PUT', body: JSON.stringify({ label: label.trim() || null }) });
      await open(roster.id);
    } catch (e) { setError(errorText(e)); }
  }

  /** Move a row up or down the sheet, and tell the server the whole order. */
  async function moveRow(rowId: number, by: -1 | 1) {
    if (!roster) return;
    const order = roster.rows.map(r => r.id);
    const from = order.indexOf(rowId);
    const to = from + by;
    if (from < 0 || to < 0 || to >= order.length) return;
    order.splice(to, 0, ...order.splice(from, 1));
    setError(null);
    try {
      await api(`/scheduling/duty-rosters/${roster.id}/rows/order`, { method: 'POST', body: JSON.stringify({ rowIds: order }) });
      await open(roster.id);
    } catch (e) { setError(errorText(e)); }
  }

  return <div>
    {error && <Notice kind="error">{error}</Notice>}
    {msg && <Notice kind="success">{msg}</Notice>}
    <div className="card">
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <h3 style={{ margin: 0 }}>Department Duty Roster</h3>
        {canEdit && <button type="button" style={{ marginLeft: 'auto' }} onClick={() => setCreating(v => !v)}>
          {creating ? 'Cancel' : '+ New roster'}
        </button>}
      </div>

      {/* The creation form. A roster used to be created from two fields in
          the header and everything else about it — its title, the staff it
          covers, the codes it uses — could only be changed afterwards, and
          some of it not at all. */}
      {canEdit && creating && <form className="form rg-new" onSubmit={createRoster}>
        <div className="form-grid">
          <label>Month
            <input type="month" value={newMonth} onChange={e => setNewMonth(e.target.value)} required />
          </label>
          <label>Title as printed
            <TextField value={newTitle} onValue={setNewTitle} placeholder="DUTY ROSTER" />
          </label>
          <label>Copy from an earlier roster
            <select value={copyFrom} onChange={e => setCopyFrom(e.target.value)}>
              <option value="">— start blank —</option>
              {rosters.map(r => <option key={r.id} value={r.id}>{r.roster_number}{r.month ? ` · ${monthDays(r.month).label}` : ''}</option>)}
            </select>
          </label>
        </div>
        {copyFrom
          ? <p className="hint">The earlier roster's staff, shifts and title are carried over. Choosing the staff is offered on a blank roster.</p>
          : <MemberPicker staff={staff} selected={newStaffIds} onChange={setNewStaffIds} all
              caption="Staff on this roster"
              empty="Every active member of staff, in register order" />}
        <button type="submit">Create roster</button>
      </form>}
      <table className="data-table"><thead><tr><th>Number</th><th>Month</th><th>Title</th><th>Status</th><th></th></tr></thead><tbody>
        {rosters.map(r => <tr key={r.id}>
          <td>{r.roster_number}</td><td>{r.month ? monthDays(r.month).label : '—'}</td><td>{r.title}</td><td>{statusBadge(r.status)}</td>
          <td><button onClick={() => open(r.id)}>Open</button> {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/duty-rosters/${r.id}/print`, setError)}>Print</button>}{canEdit && <> <button className="secondary" onClick={() => removeRoster(r.id)}>Delete</button></>}</td>
        </tr>)}
        {rosters.length === 0 && <tr><td colSpan={5} className="muted">No rosters yet.{canEdit ? ' Create one for next month above.' : ''}</td></tr>}
      </tbody></table>
    </div>

    {/* The grid scrolls inside its own surface now, so the card does not:
        two nested scroll boxes meant the frozen column scrolled away with
        the card before the grid had moved at all. */}
    {roster && md && <div className="card" style={{ marginTop: 16 }}>
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ margin: 0 }}>{roster.title} — {md.label} {statusBadge(roster.status)}</h3>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {canEdit && <button onClick={save} disabled={dirty.current.size === 0} title="Save the shifts you have set">Save changes</button>}
          {canEdit && <button className="secondary" onClick={() => setPanel(p => (p === 'details' ? null : 'details'))}>
            {panel === 'details' ? 'Hide details' : 'Roster details'}
          </button>}
          {canEdit && <button className="secondary" onClick={() => setPanel(p => (p === 'rows' ? null : 'rows'))}>
            {panel === 'rows' ? 'Hide rows' : 'Rows & order'}
          </button>}
          {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/duty-rosters/${roster.id}/print`, setError)}>Print / PDF</button>}
          {canEdit && roster.status !== 'published' && <button className="secondary" onClick={() => act('publish', 'Published — now visible to all staff (read-only).')}>Publish</button>}
          {canEdit && roster.status !== 'approved' && <button className="secondary" onClick={() => act('approve', 'Approved.')}>Approve</button>}
          <button className="secondary" onClick={() => setRoster(null)}>Close</button>
        </div>
      </div>

      {/* What the roster itself says: the title and masthead it prints under,
          the month it covers, the note kept with it, and which shift codes
          its legend offers. All of it was fixed at creation. */}
      {canEdit && panel === 'details' && <RosterDetails roster={roster} onSave={saveDetails} />}

      {/* The order of the rows, and the name each one prints under. */}
      {canEdit && panel === 'rows' && <section className="rg-rows">
        <h4>Rows &amp; order</h4>
        <p className="hint">
          The order here is the order on the sheet. A label replaces the name this row prints under — on this roster
          only; it never changes the staff register.
        </p>
        <table className="data-table">
          <thead><tr><th>Order</th><th>Row</th><th>Label as printed</th><th /></tr></thead>
          <tbody>
            {roster.rows.map((row, i) => <tr key={row.id}>
              <td className="rg-order">
                <button type="button" className="secondary tiny" disabled={i === 0} aria-label="Move up"
                  onClick={() => moveRow(row.id, -1)}>↑</button>
                <button type="button" className="secondary tiny" disabled={i === roster.rows.length - 1} aria-label="Move down"
                  onClick={() => moveRow(row.id, 1)}>↓</button>
                <span className="muted">{i + 1}</span>
              </td>
              <td>{row.staff_id ? (row.staff_name || '—') : <span className="muted">Label row</span>}</td>
              <td>
                <RowLabelField
                  value={row.label || ''}
                  placeholder={row.staff_id ? (row.staff_name || '') : 'e.g. MORNING SHIFT'}
                  onCommit={next => renameRow(row.id, next)} />
              </td>
              <td><button type="button" className="secondary tiny" onClick={() => deleteRow(row.id)}>Remove</button></td>
            </tr>)}
            {roster.rows.length === 0 && <tr><td colSpan={4} className="muted">This roster has no rows yet.</td></tr>}
          </tbody>
        </table>
      </section>}

      {canEdit && <div className="rg-toolbar">
        <span className="rg-toolbar-label">Shift</span>
        {enabledShifts.map(s => <button key={s.code} type="button"
          className={`rg-code${paint === s.code && !erase ? ' is-on' : ''}`}
          onClick={() => { setPaint(s.code); setErase(false); applyToSelection(s.code); }}
          title={`${s.label} — applies to the selected cells (keyboard: ${s.code})`}
          style={{ background: s.bg_color, color: s.text_color }}>{s.code}</button>)}
        <button type="button" className={`rg-code rg-erase${erase ? ' is-on' : ''}`}
          onClick={() => { setErase(true); applyToSelection(''); }}
          title="Clear the selected cells (keyboard: Delete)">Clear</button>
        <span className="rg-divider" aria-hidden="true" />
        <button type="button" className="secondary tiny" onClick={undo} disabled={historyDepth.past === 0}
          title="Undo the last change (Ctrl/Cmd + Z)">Undo</button>
        <button type="button" className="secondary tiny" onClick={redo} disabled={historyDepth.future === 0}
          title="Redo (Ctrl/Cmd + Y)">Redo</button>
        <span className="rg-selection-count">
          {selectionSize(selection) > 0
            ? `${selectionSize(selection)} cell${selectionSize(selection) === 1 ? '' : 's'} selected${selection.length > 1 ? ` in ${selection.length} blocks` : ''}`
            : 'No cells selected'}
        </span>
      </div>}
      {canEdit && <p className="rg-help">
        Click and drag to select a block; click a name to select the whole row and a date to select the whole column;
        hold Shift to extend the selection, Ctrl/Cmd to add a second block, and use the arrow keys to move it. Type a
        shift code, or choose one above, to fill the selection; press Delete to clear it. Drag the small square at the
        corner of a block to repeat its pattern across the month. Ctrl/Cmd&nbsp;+&nbsp;C and Ctrl/Cmd&nbsp;+&nbsp;V
        copy and paste, Ctrl/Cmd&nbsp;+&nbsp;Z and Ctrl/Cmd&nbsp;+&nbsp;Y undo and redo, and Ctrl/Cmd&nbsp;+&nbsp;A
        selects the whole roster.
      </p>}

      {/* The grid is one focusable surface: the keyboard, the clipboard and
          the drag selection all belong to it rather than to any one cell. */}
      <div
        className="rg-surface"
        ref={gridRef}
        tabIndex={0}
        role="grid"
        aria-label={`${roster.title}, ${md.label}`}
        onKeyDown={onGridKeyDown}
        onCopy={onGridCopy}
        onPaste={onGridPaste}
      >
      <table className="roster-grid" style={{ borderCollapse: 'collapse', fontSize: 11, tableLayout: 'fixed', width: 'max-content' }}>
        <colgroup><col style={{ width: nameColumnWidth }} />{Array.from({ length: md.days }).map((_, i) => <col key={i} style={{ width: 26 }} />)}{canEdit ? <col style={{ width: 30 }} /> : null}</colgroup>
        <thead>
          <tr>
            <th className="rg-monthcell" style={{ ...gridHead, textAlign: 'left', color: '#c85a2a', background: '#fff', fontStyle: 'italic' }}>{md.label}</th>
            {Array.from({ length: md.days }).map((_, i) => { const d = i + 1; return <th key={d} className="rg-weekhead" style={{ ...gridHead, background: md.isWeekend(d) ? '#a8471f' : '#c85a2a' }}>{md.weekday(d)}</th>; })}
            {canEdit && <th className="rg-weekhead" style={gridHead}></th>}
          </tr>
          <tr>
            {/* The corner selects the whole roster, as the corner of a
                spreadsheet does. */}
            <th
              className={`rg-corner${canEdit ? ' is-pickable' : ''}`}
              style={{ ...gridHead, textAlign: 'left' }}
              onMouseDown={canEdit ? () => { selectEverything(); gridRef.current?.focus(); } : undefined}
              title={canEdit ? 'Select the whole roster' : undefined}
            >NAMES</th>
            {Array.from({ length: md.days }).map((_, i) => {
              const d = i + 1;
              const on = selection.some(g => d >= g.c1 && d <= g.c2);
              return <th
                key={d}
                className={`rg-colhead${canEdit ? ' is-pickable' : ''}${on ? ' is-on' : ''}`}
                style={{ ...gridHead, background: md.isWeekend(d) ? '#a8471f' : '#c85a2a' }}
                title={canEdit ? `Select every shift on day ${d}` : undefined}
                onMouseDown={canEdit ? e => { dragging.current = 'column'; selectColumnBand(d, e.shiftKey, e.ctrlKey || e.metaKey); gridRef.current?.focus(); e.preventDefault(); } : undefined}
                onMouseEnter={canEdit ? () => { if (dragging.current === 'column') selectColumnBand(d, true); } : undefined}
              >{d}</th>;
            })}
            {canEdit && <th className="rg-colhead" style={gridHead}></th>}
          </tr>
        </thead>
        <tbody>
          {roster.rows.map((row, rowIndex) => {
            const rowOn = selection.some(g => rowIndex >= g.r1 && rowIndex <= g.r2);
            const label = rowName(row);
            return <tr key={row.id}>
            {/* The name is the row header: clicking it selects the row. */}
            <td
              className={`rg-rowhead${canEdit ? ' is-pickable' : ''}${rowOn ? ' is-on' : ''}`}
              style={{ ...gridCell, textAlign: 'left', fontFamily: 'monospace', fontWeight: 700, backgroundColor: '#fff', color: '#111' }}
              title={canEdit ? `${label} — select this whole row` : label}
              onMouseDown={canEdit ? e => { dragging.current = 'row'; selectRowBand(rowIndex, e.shiftKey, e.ctrlKey || e.metaKey); gridRef.current?.focus(); e.preventDefault(); } : undefined}
              onMouseEnter={canEdit ? () => { if (dragging.current === 'row') selectRowBand(rowIndex, true); } : undefined}
            >
              {label || '—'}
            </td>
            {Array.from({ length: md.days }).map((_, i) => {
              const d = i + 1; const code = cellMap.get(`${row.id}:${d}`) || '';
              const st = code ? shiftByCode.get(code) : null;
              const selected = inSelection(selection, rowIndex, d);
              const isActive = active?.r === rowIndex && active?.c === d;
              // The fill handle sits at the bottom-right of a single block,
              // where a spreadsheet puts it. Several blocks have no one
              // corner to drag, so it is not offered then.
              const handle = canEdit && selection.length === 1
                && selection[0].r2 === rowIndex && selection[0].c2 === d;
              return <td
                key={d}
                className={`rg-cell${selected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                onMouseDown={canEdit ? e => { dragging.current = 'cell'; selectCell(rowIndex, d, e.shiftKey, e.ctrlKey || e.metaKey); gridRef.current?.focus(); e.preventDefault(); } : undefined}
                onMouseEnter={canEdit ? () => {
                  if (dragging.current === 'fill') { previewFill(rowIndex, d); return; }
                  if (dragging.current === 'cell' && anchor.current) {
                    setSelection(current => {
                      const next = rangeBetween(anchor.current!, { r: rowIndex, c: d });
                      return current.length === 0 ? [next] : [...current.slice(0, -1), next];
                    });
                    setActive({ r: rowIndex, c: d });
                  }
                } : undefined}
                /* backgroundColor, not the `background` shorthand: the
                   shorthand resets background-image, and the selection tint
                   is painted as one so it shows over a coloured shift. */
                style={{ ...gridCell, position: handle ? 'relative' : undefined, cursor: canEdit ? 'cell' : 'default', backgroundColor: st ? st.bg_color : (md.isWeekend(d) ? '#f3d9cc' : '#fff'), color: st ? st.text_color : '#111', fontWeight: 700 }}>
                {code}
                {handle && <span
                  className="rg-fill-handle"
                  role="presentation"
                  title="Drag to repeat this block across the month"
                  onMouseDown={e => {
                    e.stopPropagation(); e.preventDefault();
                    dragging.current = 'fill';
                    fillFrom.current = selection[0]; fillTo.current = selection[0];
                    gridRef.current?.focus();
                  }}
                />}
              </td>;
            })}
            {canEdit && <td style={{ ...gridCell, whiteSpace: 'nowrap' }}>
              <button type="button" title={`Fill the whole row with ${erase ? 'nothing' : paint}`} onClick={() => fillRow(row.id)} style={{ border: 'none', background: 'none', cursor: 'pointer' }}>✎</button>
              <button type="button" title="Remove row" onClick={() => deleteRow(row.id)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#b00' }}>×</button>
            </td>}
          </tr>;
          })}
        </tbody>
      </table>
      </div>

      <div style={{ marginTop: 10, fontSize: 12, fontFamily: 'monospace' }}>
        {enabledShifts.map(s => <span key={s.code} style={{ marginRight: 24 }}><b>{s.code}</b>: {s.label.toUpperCase()}</span>)}
      </div>

      {canEdit && <form onSubmit={addRow} style={{ marginTop: 14, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ margin: 0 }}>Add staff row <select value={addStaffId} onChange={e => setAddStaffId(e.target.value)}><option value="">— pick staff —</option>{staff.map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select></label>
        <span className="muted">or</span>
        <label style={{ margin: 0 }}>label/spacer row <TextField value={addLabel} onValue={nextValue => setAddLabel(nextValue)} placeholder="e.g. MORNING SHIFT" /></label>
        <button type="submit">+ Add row</button>
      </form>}
    </div>}
  </div>;
}

/**
 * A row's printed label, committed when the field is left.
 *
 * Its own component so a keystroke re-renders the field and not the board:
 * the grid beside it is six hundred cells, and reconciling those on every
 * character is what makes a text box feel frozen.
 */
function RowLabelField({ value, placeholder, onCommit }: { value: string; placeholder?: string; onCommit: (next: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => { setText(value); }, [value]);
  return <TextField
    value={text}
    onValue={setText}
    placeholder={placeholder}
    onBlur={() => { if (text !== value) onCommit(text); }}
    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
  />;
}

/**
 * What the roster itself says.
 *
 * The title, the three masthead lines it prints under, the month it covers,
 * the note kept with it, and which shift codes its legend offers. Every one
 * of these was settled when the roster was created and could not be changed
 * afterwards from this screen, so a roster with the wrong title was deleted
 * and built again.
 *
 * Held in its own component, and in its own state until Save, so the grid is
 * not re-rendered on every keystroke and a half-typed title is never written.
 */
function RosterDetails({ roster, onSave }: { roster: Roster; onSave: (patch: Record<string, unknown>) => void | Promise<void> }) {
  const active = useMemo(() => roster.shiftTypes.filter(t => t.is_active).sort((a, b) => a.display_order - b.display_order), [roster]);
  const initial = () => {
    let codes: string[] = [];
    try { codes = JSON.parse(roster.shift_codes || '[]'); } catch { codes = []; }
    return {
      title: roster.title || '',
      month: roster.month || '',
      headerOrg: roster.header_org || '',
      headerFacility: roster.header_facility || '',
      headerSubtitle: roster.header_subtitle || '',
      notes: roster.notes || '',
      codes: codes.length ? codes : active.map(t => t.code),
    };
  };
  const [form, setForm] = useState(initial);
  useEffect(() => { setForm(initial()); }, [roster.id]);   // eslint-disable-line react-hooks/exhaustive-deps
  const toggleCode = (code: string) => setForm(f => ({
    ...f, codes: f.codes.includes(code) ? f.codes.filter(c => c !== code) : [...f.codes, code],
  }));

  return <section className="rg-details">
    <h4>Roster details</h4>
    <div className="form-grid">
      <label>Title as printed
        <TextField value={form.title} onValue={next => setForm({ ...form, title: next })} placeholder="DUTY ROSTER" />
      </label>
      <label>Month
        <input type="month" value={form.month} onChange={e => setForm({ ...form, month: e.target.value })} />
      </label>
      <label>Masthead — first line
        <TextField value={form.headerOrg} onValue={next => setForm({ ...form, headerOrg: next })} placeholder="The laboratory's name" />
      </label>
      <label>Masthead — second line
        <TextField value={form.headerFacility} onValue={next => setForm({ ...form, headerFacility: next })} placeholder="The facility" />
      </label>
      <label>Masthead — third line
        <TextField value={form.headerSubtitle} onValue={next => setForm({ ...form, headerSubtitle: next })} placeholder="Town, country" />
      </label>
    </div>
    <label className="rg-codes-label">Shift codes this roster uses
      <span className="hint">
        Only the codes ticked here appear on the toolbar and in the printed legend. Nothing already set on the grid is
        removed by unticking one.
      </span>
    </label>
    <div className="rg-codes">
      {active.map(t => <label key={t.code} className={`rg-code-tick${form.codes.includes(t.code) ? ' is-on' : ''}`}>
        <input type="checkbox" checked={form.codes.includes(t.code)} onChange={() => toggleCode(t.code)} />
        <span className="rg-code-swatch" style={{ background: t.bg_color, color: t.text_color }}>{t.code}</span>
        <span>{t.label}</span>
      </label>)}
    </div>
    <label>Note kept with this roster
      <TextField as="textarea" value={form.notes} onValue={next => setForm({ ...form, notes: next })} />
    </label>
    <div className="rg-details-actions">
      <button type="button" onClick={() => void onSave({
        title: form.title.trim() || 'DUTY ROSTER',
        month: /^\d{4}-\d{2}$/.test(form.month) ? form.month : undefined,
        headerOrg: form.headerOrg, headerFacility: form.headerFacility, headerSubtitle: form.headerSubtitle,
        notes: form.notes, shiftCodes: form.codes,
      })}>Save details</button>
      <button type="button" className="secondary" onClick={() => setForm(initial())}>Reset</button>
    </div>
  </section>;
}

const gridHead: CSSProperties = { border: '1px solid var(--muted)', color: '#fff', background: '#c85a2a', fontWeight: 700, textAlign: 'center', padding: 2, fontSize: 10 };
const gridCell: CSSProperties = { border: '1px solid var(--muted)', textAlign: 'center', padding: 1, height: 20 };

// ========================= Reassignment (memo) Board =========================
type ReRow = { id: number; unit_label: string; is_span: number; section_id: number | null; supervisor_staff_id: number | null; supervisor_text: string | null; supervisor_name?: string | null; supervisor_is_acting?: number; supervisor_locked?: number; deputy_staff_id: number | null; deputy_text: string | null; deputy_name?: string | null; members_text: string | null; member_ids: string | null; span_text: string | null; display_order: number };
type Reassign = { id: number; schedule_number: string; month: string; effective_date: string; memo_to: string; memo_from: string; memo_date: string; subject: string; intro_text: string; nb_notes: string; signatory_name: string; status: string; rows: ReRow[] };

const emptyReRow = { unitLabel: '', sectionId: '', supervisorStaffId: '', deputyStaffId: '', memberIds: [] as string[], isSpan: false, spanText: '' };

/**
 * Choosing people from the register.
 *
 * Shared by the reassignment memo, which picks a unit's members, and the
 * duty roster, which picks the staff a new roster covers. `caption` and
 * `empty` are the only difference between the two, so there is one picker
 * rather than two that drift apart.
 */
function MemberPicker({ staff, selected, exclude = [], onChange, caption = 'Members', empty, all = false }: {
  staff: Staff[]; selected: string[]; exclude?: string[]; onChange: (ids: string[]) => void;
  caption?: string; empty?: string; all?: boolean;
}) {
  const [q, setQ] = useState('');
  const ex = new Set(exclude.filter(Boolean).map(String));
  const choosable = staff.filter(s => !ex.has(String(s.id)));
  const list = choosable.filter(s => s.fullName.toLowerCase().includes(q.toLowerCase()));
  // Kept in register order rather than the order they were ticked, so the
  // list reads the same way the register does however it was built up.
  const order = new Map(staff.map((s, i) => [String(s.id), i]));
  const sort = (ids: string[]) => [...ids].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  const toggle = (id: string) => onChange(sort(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]));
  const nameOf = (id: string) => staff.find(s => String(s.id) === id)?.fullName || '';
  return <div className="member-picker">
    <span className="rf-cap">{caption}{selected.length ? ` · ${selected.length}` : ''}</span>
    {selected.length === 0 && empty && <span className="mp-default">{empty}</span>}
    {selected.length > 0 && <div className="mp-chips">{selected.map(id => <span key={id} className="mp-chip">{nameOf(id)}<button type="button" onClick={() => toggle(id)} aria-label="Remove">×</button></span>)}</div>}
    <div className="mp-tools">
      <TextField className="mp-search" value={q} onValue={nextValue => setQ(nextValue)} placeholder="Search staff…" />
      {all && <>
        <button type="button" className="secondary tiny" onClick={() => onChange(sort(list.map(s => String(s.id))))}>Select all</button>
        <button type="button" className="secondary tiny" onClick={() => onChange([])} disabled={selected.length === 0}>Clear</button>
      </>}
    </div>
    <div className="mp-list">
      {list.map(s => { const id = String(s.id); const on = selected.includes(id); return <label key={id} className={`mp-item${on ? ' on' : ''}`}><input type="checkbox" checked={on} onChange={() => toggle(id)} /><span>{s.fullName}</span></label>; })}
      {list.length === 0 && <div className="muted mp-empty">No match.</div>}
    </div>
  </div>;
}

export function ReassignmentBoard({ staff, sections, canEdit, onNavigate }: { staff: Staff[]; sections: Section[]; canEdit: boolean; onNavigate?: (tab: string) => void }) {
  const { can } = usePermissions();
  const [list, setList] = useState<Array<{ id: number; schedule_number: string; month: string; status: string; subject: string }>>([]);
  const [sched, setSched] = useState<Reassign | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [newMonth, setNewMonth] = useState(nextMonthValue());
  const [copyFrom, setCopyFrom] = useState('');
  const [editingRow, setEditingRow] = useState<ReRow | null>(null);
  const [heads, setHeads] = useState<Record<number, UnitSupervisor>>({});
  /*
   * The units this memo may name.
   *
   * Every clinical unit, plus the offices a laboratory has said to roster
   * beside them — the Stores is sometimes on the memo, the Quality Office
   * almost never is. The page's shared `sections` list is clinical-only and
   * is right for the bench schedules, which is why this board asks for its
   * own: a pseudo unit that belongs on the memo could not be chosen at all.
   * It is opted in per unit on Settings → Section / Unit Configuration.
   */
  const [rosteredUnits, setRosteredUnits] = useState<Section[] | null>(null);
  const unitChoices = rosteredUnits ?? sections;

  function loadList() { api<typeof list>('/scheduling/reassignments').then(setList).catch(e => setError(errorText(e))); }
  useEffect(() => { loadList(); }, []);
  useEffect(() => {
    api<Section[]>('/sections?kind=rostered').then(setRosteredUnits).catch(() => setRosteredUnits(null));
  }, []);
  useEffect(() => { api<UnitSupervisors>('/scheduling/unit-supervisors').then(r => setHeads(Object.fromEntries(r.units.map(u => [u.section_id, u])))).catch(() => setHeads({})); }, []);
  async function open(id: number) { setError(null); setMsg(null); setEditingRow(null); try { setSched(await api<Reassign>(`/scheduling/reassignments/${id}`)); } catch (e) { setError(errorText(e)); } }
  async function create(e: FormEvent) {
    e.preventDefault(); setError(null);
    try { const r = await api<{ id: number }>('/scheduling/reassignments', { method: 'POST', body: JSON.stringify({ month: newMonth, copyFromId: copyFrom || undefined }) }); setCopyFrom(''); loadList(); await open(r.id); }
    catch (e) { setError(errorText(e)); }
  }
  async function saveHeader(patch: Record<string, unknown>) {
    if (!sched) return; try { await api(`/scheduling/reassignments/${sched.id}`, { method: 'PUT', body: JSON.stringify(patch) }); await open(sched.id); setMsg('Saved.'); } catch (e) { setError(errorText(e)); }
  }
  // Add or update a unit row — same form, in place, so an existing row can be
  // corrected rather than deleted and retyped.
  async function submitRow(body: Record<string, unknown>, editingId: number | null) {
    if (!sched) return;
    setError(null);
    try {
      if (editingId) await api(`/scheduling/reassignment-rows/${editingId}`, { method: 'PUT', body: JSON.stringify(body) });
      else await api(`/scheduling/reassignments/${sched.id}/rows`, { method: 'POST', body: JSON.stringify(body) });
      setEditingRow(null); await open(sched.id);
    } catch (e) { setError(errorText(e)); throw e; }
  }
  async function delRow(id: number) { if (!sched) return; try { await api(`/scheduling/reassignment-rows/${id}`, { method: 'DELETE' }); if (editingRow?.id === id) setEditingRow(null); await open(sched.id); } catch (e) { setError(errorText(e)); } }
  async function act(path: string, ok: string) { if (!sched) return; try { const r = await api<{ staffReassigned?: number[] }>(`/scheduling/reassignments/${sched.id}/${path}`, { method: 'POST', body: JSON.stringify({}) }); setMsg(ok + (r?.staffReassigned?.length ? ` ${r.staffReassigned.length} staff moved to their new unit on the register.` : '')); loadList(); await open(sched.id); } catch (e) { setError(errorText(e)); } }
  async function remove(id: number) { if (!confirm('Delete this schedule?')) return; try { await api(`/scheduling/reassignments/${id}`, { method: 'DELETE' }); if (sched?.id === id) setSched(null); loadList(); } catch (e) { setError(errorText(e)); } }

  return <div>
    {error && <Notice kind="error">{error}</Notice>}
    {msg && <Notice kind="success">{msg}</Notice>}
    <div className="card">
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <h3 style={{ margin: 0 }}>Unit / Staff Reassignment Schedule</h3>
        {canEdit && <form onSubmit={create} style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label style={{ margin: 0 }}>Copy from <select value={copyFrom} onChange={e => setCopyFrom(e.target.value)}><option value="">— blank —</option>{list.map(s => <option key={s.id} value={s.id}>{s.schedule_number}{s.month ? ` (${monthDays(s.month).label})` : ''}</option>)}</select></label>
          <label style={{ margin: 0 }}>New schedule <input type="month" value={newMonth} onChange={e => setNewMonth(e.target.value)} required /></label>
          <button type="submit">+ Create</button>
        </form>}
      </div>
      <table className="data-table"><thead><tr><th>Number</th><th>Month</th><th>Subject</th><th>Status</th><th></th></tr></thead><tbody>
        {list.map(s => <tr key={s.id}><td>{s.schedule_number}</td><td>{s.month ? monthDays(s.month).label : '—'}</td><td>{s.subject}</td><td>{statusBadge(s.status)}</td>
          <td><button onClick={() => open(s.id)}>Open</button> {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/reassignments/${s.id}/print`, setError)}>Print</button>}{canEdit && <> <button className="secondary" onClick={() => remove(s.id)}>Delete</button></>}</td></tr>)}
        {list.length === 0 && <tr><td colSpan={5} className="muted">No reassignment schedules yet.</td></tr>}
      </tbody></table>
    </div>

    {sched && <div className="card" style={{ marginTop: 16 }}>
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ margin: 0 }}>{sched.schedule_number} {statusBadge(sched.status)}</h3>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/reassignments/${sched.id}/print`, setError)}>Print / PDF</button>}
          {canEdit && sched.status !== 'published' && <button className="secondary" onClick={() => act('publish', 'Published to all staff.')}>Publish</button>}
          {canEdit && <button className="secondary" onClick={() => act('apply-to-register', 'Applied.')}>Apply to register</button>}
          {canEdit && sched.status !== 'approved' && <button className="secondary" onClick={() => act('approve', 'Approved.')}>Approve</button>}
          <button className="secondary" onClick={() => setSched(null)}>Close</button>
        </div>
      </div>

      {canEdit && <div className="form-grid" style={{ marginBottom: 12 }}>
        <label>Memo TO<input defaultValue={sched.memo_to} onBlur={e => saveHeader({ memoTo: e.target.value })} /></label>
        <label>Memo FROM<input defaultValue={sched.memo_from} onBlur={e => saveHeader({ memoFrom: e.target.value })} /></label>
        <label>Date<input type="date" defaultValue={sched.memo_date} onBlur={e => saveHeader({ memoDate: e.target.value })} /></label>
        <label>Subject<input defaultValue={sched.subject} onBlur={e => saveHeader({ subject: e.target.value })} /></label>
        <label>Effective date<input type="date" defaultValue={sched.effective_date} onBlur={e => saveHeader({ effectiveDate: e.target.value })} /></label>
        <label>Signatory name<input defaultValue={sched.signatory_name || ''} onBlur={e => saveHeader({ signatoryName: e.target.value })} placeholder="e.g. Dr Paul Ntiamoah" /></label>
        <label style={{ gridColumn: '1 / -1' }}>Intro line<input defaultValue={sched.intro_text || ''} onBlur={e => saveHeader({ introText: e.target.value })} /></label>
        <label style={{ gridColumn: '1 / -1' }}>NB notes (one per line)<textarea defaultValue={sched.nb_notes || ''} rows={4} onBlur={e => saveHeader({ nbNotes: e.target.value })} /></label>
      </div>}

      <table className="data-table re-table"><thead><tr><th>Unit</th><th>Supervisor</th><th>Deputy</th><th>Member(s)</th>{canEdit && <th></th>}</tr></thead><tbody>
        {sched.rows.map(r => <tr key={r.id} className={editingRow?.id === r.id ? 'row-editing' : ''}>
          <td><strong>{r.unit_label}</strong></td>
          {r.is_span ? <td colSpan={3}>{r.span_text || r.members_text || ''}</td> : <>
            <td>{r.supervisor_text || r.supervisor_name || '—'}{r.supervisor_is_acting ? <span className="badge acting" style={{ marginLeft: 6 }}>Acting</span> : null}</td>
            <td>{r.deputy_text || r.deputy_name || '—'}</td>
            <td>{r.members_text || '—'}</td>
          </>}
          {canEdit && <td className="re-row-actions">
            <button className="secondary tiny" onClick={() => setEditingRow(r)}>Edit</button>
            <button className="secondary tiny" onClick={() => delRow(r.id)} aria-label="Remove row">×</button>
          </td>}
        </tr>)}
        {sched.rows.length === 0 && <tr><td colSpan={canEdit ? 5 : 4} className="muted">No unit rows yet.</td></tr>}
      </tbody></table>

      {canEdit && <ReRowForm staff={staff} sections={unitChoices} heads={heads} editing={editingRow}
        onSubmit={submitRow} onCancel={() => setEditingRow(null)} />}
      {!canEdit && <p className="muted" style={{ marginTop: 12 }}>Read-only.</p>}
    </div>}
  </div>;
}

// The add / edit row form, kept in its own component so a keystroke only
// re-renders the form — not the whole board and its tables. (A controlled input
// living on a large parent is what made the box feel frozen: every character
// reconciled the entire page before it could paint.)
function ReRowForm({ staff, sections, heads, editing, onSubmit, onCancel }: {
  staff: Staff[]; sections: Section[]; heads: Record<number, UnitSupervisor>;
  editing: ReRow | null;
  onSubmit: (body: Record<string, unknown>, editingId: number | null) => Promise<void>;
  onCancel: () => void;
}) {
  const [form, setForm] = useState(emptyReRow);
  const staffName = (id: number | string) => staff.find(s => String(s.id) === String(id))?.fullName || '';

  useEffect(() => {
    if (!editing) { setForm(emptyReRow); return; }
    let members: string[] = [];
    try { members = JSON.parse(editing.member_ids || '[]').map((x: unknown) => String(x)); } catch { members = []; }
    setForm({
      unitLabel: editing.unit_label || '', sectionId: editing.section_id ? String(editing.section_id) : '',
      supervisorStaffId: editing.supervisor_staff_id ? String(editing.supervisor_staff_id) : '',
      deputyStaffId: editing.deputy_staff_id ? String(editing.deputy_staff_id) : '',
      memberIds: members, isSpan: !!editing.is_span, spanText: editing.span_text || '',
    });
  }, [editing]);

  const linkedHead = form.sectionId ? heads[Number(form.sectionId)] : undefined;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form.unitLabel.trim()) return;
    const membersText = form.memberIds.map(staffName).filter(Boolean).join(', ');
    const body = { unitLabel: form.unitLabel, sectionId: form.sectionId || null, isSpan: form.isSpan, spanText: form.spanText,
      supervisorStaffId: form.supervisorStaffId || null, deputyStaffId: form.deputyStaffId || null, memberIds: form.memberIds, membersText };
    try { await onSubmit(body, editing ? editing.id : null); setForm(emptyReRow); } catch { /* parent shows the error */ }
  }

  return <form onSubmit={submit} className={`re-rowform${editing ? ' editing' : ''}`}>
    {editing && <div className="rf-editing-tag">Editing <strong>{editing.unit_label}</strong></div>}
    <div className="rf-line">
      <label className="rf-unit">Unit
        <select value={form.sectionId} onChange={e => { const sid = e.target.value; const nm = sections.find(s => String(s.id) === sid)?.name; setForm({ ...form, sectionId: sid, unitLabel: sid ? (nm || form.unitLabel) : form.unitLabel }); }}>
          <option value="">— not linked —</option>
          {sections.map(s => <option key={s.id} value={s.id}>{s.name}{s.unitKind === 'administrative' ? ' (office)' : ''}</option>)}
        </select>
      </label>
      <label className="rf-label">Label as printed
        <TextField value={form.unitLabel} onValue={nextValue => setForm({ ...form, unitLabel: nextValue })} placeholder="e.g. Microbiology & GeneXpert" required />
      </label>
      <label className="rf-span check-inline"><input type="checkbox" checked={form.isSpan} onChange={e => setForm({ ...form, isSpan: e.target.checked })} /> Wide cell</label>
    </div>

    {form.isSpan ? <label className="rf-full">People<TextField value={form.spanText} onValue={nextValue => setForm({ ...form, spanText: nextValue })} placeholder="e.g. Evans Owusu, Nicholas Afriyie" /></label> : <>
      <div className="rf-line">
        <div className="rf-sup">
          <span className="rf-cap">{linkedHead?.acting ? 'Acting Unit Supervisor' : 'Supervisor'}</span>
          {form.sectionId
            ? <div className="rf-locked">
                {linkedHead?.effective_name || '— no supervisor set —'}{linkedHead?.acting && <span className="badge acting">Acting</span>}
                {/* The schedule READS who runs the unit; it does not decide
                    it. Changing that — substantively or by standing somebody
                    in — is one place, and this is the way there. */}
                <Link className="link-button rf-change" to="/settings/people?view=appointments">
                  Change? Appoint a supervisor or a stand-in →
                </Link>
              </div>
            : <select value={form.supervisorStaffId} onChange={e => setForm({ ...form, supervisorStaffId: e.target.value })}><option value="">—</option>{staff.map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select>}
        </div>
        <label className="rf-dep">Deputy
          <select value={form.deputyStaffId} onChange={e => setForm({ ...form, deputyStaffId: e.target.value })}><option value="">—</option>{staff.filter(s => String(s.id) !== String(linkedHead?.effective_staff_id ?? '')).map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select>
        </label>
      </div>
      <MemberPicker staff={staff} selected={form.memberIds} exclude={[String(linkedHead?.effective_staff_id ?? ''), form.deputyStaffId]} onChange={ids => setForm({ ...form, memberIds: ids })} />
    </>}
    <div className="rf-actions">
      {editing && <button type="button" className="secondary" onClick={onCancel}>Cancel</button>}
      <button type="submit">{editing ? 'Save changes' : 'Add row'}</button>
    </div>
  </form>;
}

// ========================= Bench Schedule Board =========================
type BenchRow = { id: number; staff_id: number | null; label: string | null; staff_name?: string | null; display_order: number };
type BenchCell = { row_id: number; day: number; value: string | null };
type BenchDef = { id: number; name: string; code: string | null; display_order: number; is_active: number };
type Bench = { id: number; schedule_number: string; section_id: number; section_name: string; month: string; title: string; status: string; rows: BenchRow[]; cells: BenchCell[]; benches: BenchDef[] };

/**
 * What this account may do here, straight from the server.
 *
 * Two different people use this board: somebody who builds every unit's
 * schedule, and somebody who runs one unit and builds only theirs. Both are
 * legitimate, and only the server can say which one is signed in — so it does,
 * and the board draws exactly that rather than guessing from the permission
 * map and offering a unit the API would refuse.
 */
type BenchAccess = {
  canCreateAll: boolean; canEditAll: boolean; canApproveAll: boolean; canDeleteAll: boolean;
  unitsLed: Array<{ id: number; name: string; acting: boolean }>;
  units: Array<{ id: number; name: string }>;
};

export function BenchScheduleBoard({ sections, staff, canEdit }: { sections: Section[]; staff: Staff[]; canEdit: boolean }) {
  const { can } = usePermissions();
  const [list, setList] = useState<Array<{ id: number; schedule_number: string; section_id: number; section_name: string; month: string; status: string }>>([]);
  const [access, setAccess] = useState<BenchAccess | null>(null);
  const [bs, setBs] = useState<Bench | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [form, setForm] = useState({ sectionId: '', month: nextMonthValue() });
  const [copyFrom, setCopyFrom] = useState('');
  const [paint, setPaint] = useState('');
  const [addStaffId, setAddStaffId] = useState('');
  const [addLabel, setAddLabel] = useState('');
  const [cellMap, setCellMap] = useState<Map<string, string>>(new Map());
  const dirty = useRef<Set<string>>(new Set());

  const ledIds = useMemo(() => new Set((access?.unitsLed ?? []).map(u => Number(u.id))), [access]);
  /** Units this account may draw up a schedule for: all of them, or the ones it runs. */
  const unitChoices: Array<{ id: number; name: string }> = access
    ? access.units
    : (canEdit ? sections.map(sec => ({ id: sec.id, name: sec.name })) : []);
  const mayStart = access ? (access.canCreateAll || access.unitsLed.length > 0) : canEdit;
  /** May this account change a schedule that belongs to `sectionId`? */
  const mayWork = (sectionId: number | null | undefined) =>
    access ? (access.canEditAll || (sectionId != null && ledIds.has(Number(sectionId)))) : canEdit;
  const mayApprove = (sectionId: number | null | undefined) =>
    access ? (access.canApproveAll || (sectionId != null && ledIds.has(Number(sectionId)))) : canEdit;
  const mayDelete = (sectionId: number | null | undefined) =>
    access ? (access.canDeleteAll || (sectionId != null && ledIds.has(Number(sectionId)))) : canEdit;

  function loadList() { api<typeof list>('/scheduling/bench-schedules').then(setList).catch(e => setError(errorText(e))); }
  useEffect(() => { loadList(); }, []);
  useEffect(() => { api<BenchAccess>('/scheduling/bench-schedules/access').then(setAccess).catch(() => setAccess(null)); }, []);
  // Bench schedules for the unit chosen in the create form, offered as templates.
  const templatesForSection = form.sectionId ? list.filter(s => String(s.section_id) === form.sectionId) : list;
  async function open(id: number) {
    setError(null); setMsg(null);
    try {
      const b = await api<Bench>(`/scheduling/bench-schedules/${id}`);
      setBs(b); const m = new Map<string, string>(); for (const c of b.cells) if (c.value) m.set(`${c.row_id}:${c.day}`, c.value); setCellMap(m); dirty.current = new Set();
      setPaint(b.benches[0]?.code || b.benches[0]?.name || '');
    } catch (e) { setError(errorText(e)); }
  }
  async function create(e: FormEvent) {
    e.preventDefault(); setError(null);
    if (!form.sectionId) { setError('Pick a unit.'); return; }
    try { const r = await api<{ id: number }>('/scheduling/bench-schedules', { method: 'POST', body: JSON.stringify({ ...form, copyFromId: copyFrom || undefined }) }); setCopyFrom(''); loadList(); await open(r.id); }
    catch (e) { setError(errorText(e)); }
  }
  const md = bs ? monthDays(bs.month) : null;
  function setCell(rowId: number, day: number, v: string) { const key = `${rowId}:${day}`; setCellMap(prev => { const n = new Map(prev); if (v) n.set(key, v); else n.delete(key); return n; }); dirty.current.add(key); }
  async function save() {
    if (!bs) return; setError(null);
    const cells = Array.from(dirty.current).map(key => { const [rowId, day] = key.split(':').map(Number); return { rowId, day, value: cellMap.get(key) || '' }; });
    try { await api(`/scheduling/bench-schedules/${bs.id}/cells`, { method: 'POST', body: JSON.stringify({ cells }) }); dirty.current = new Set(); setMsg('Saved.'); } catch (e) { setError(errorText(e)); }
  }
  async function act(path: string, ok: string) { if (!bs) return; try { await api(`/scheduling/bench-schedules/${bs.id}/${path}`, { method: 'POST', body: JSON.stringify({}) }); setMsg(ok); loadList(); await open(bs.id); } catch (e) { setError(errorText(e)); } }
  async function remove(id: number) { if (!confirm('Delete this bench schedule?')) return; try { await api(`/scheduling/bench-schedules/${id}`, { method: 'DELETE' }); if (bs?.id === id) setBs(null); loadList(); } catch (e) { setError(errorText(e)); } }
  // A schedule starts with the unit's staff on it, but the month is not the
  // register: somebody transfers in, a student arrives, a locum covers a week.
  // Whoever prepares the schedule adds and removes those lines here.
  async function addRow(e: FormEvent) {
    e.preventDefault(); if (!bs) return; setError(null);
    if (!addStaffId && !addLabel.trim()) { setError('Pick a member of staff, or type a label for the line.'); return; }
    try {
      await api(`/scheduling/bench-schedules/${bs.id}/rows`, { method: 'POST', body: JSON.stringify({ staffId: addStaffId || null, label: addStaffId ? null : addLabel.trim() }) });
      setAddStaffId(''); setAddLabel(''); await open(bs.id);
    } catch (err) { setError(errorText(err)); }
  }
  async function removeRow(rowId: number) {
    if (!bs || !confirm('Take this line off the schedule?')) return;
    try { await api(`/scheduling/bench-schedule-rows/${rowId}`, { method: 'DELETE' }); await open(bs.id); }
    catch (err) { setError(errorText(err)); }
  }

  return <div>
    {error && <Notice kind="error">{error}</Notice>}
    {msg && <Notice kind="success">{msg}</Notice>}
    <div className="card">
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <h3 style={{ margin: 0 }}>Unit Bench Schedules</h3>
        {mayStart && <form onSubmit={create} style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select value={form.sectionId} onChange={e => { setForm({ ...form, sectionId: e.target.value }); setCopyFrom(''); }} required><option value="">— unit —</option>{unitChoices.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
          <input type="month" value={form.month} onChange={e => setForm({ ...form, month: e.target.value })} required />
          <select value={copyFrom} onChange={e => setCopyFrom(e.target.value)} title="Copy a previous schedule as a template"><option value="">— blank —</option>{templatesForSection.map(s => <option key={s.id} value={s.id}>copy {s.schedule_number}{s.month ? ` (${monthDays(s.month).label})` : ''}</option>)}</select>
          <button type="submit">+ Create</button>
        </form>}
      </div>
      <table className="data-table"><thead><tr><th>Number</th><th>Unit</th><th>Month</th><th>Status</th><th></th></tr></thead><tbody>
        {list.map(s => <tr key={s.id}><td>{s.schedule_number}</td><td>{s.section_name}</td><td>{s.month ? monthDays(s.month).label : '—'}</td><td>{statusBadge(s.status)}</td>
          <td><button onClick={() => open(s.id)}>Open</button> {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/bench-schedules/${s.id}/print`, setError)}>Print</button>}{mayDelete(s.section_id) && <> <button className="secondary" onClick={() => remove(s.id)}>Delete</button></>}</td></tr>)}
        {list.length === 0 && <tr><td colSpan={5} className="muted">No bench schedules yet.</td></tr>}
      </tbody></table>
    </div>

    {bs && md && <div className="card" style={{ marginTop: 16, overflowX: 'auto' }}>
      <div className="section-head" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ margin: 0 }}>{bs.section_name} — {md.label} {statusBadge(bs.status)}</h3>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {mayWork(bs.section_id) && <button onClick={save} disabled={dirty.current.size === 0}>Save changes</button>}
          {can('personnel.rosters', 'print') && <button className="secondary" onClick={() => openPrintPage(`/scheduling/bench-schedules/${bs.id}/print`, setError)}>Print / PDF</button>}
          {mayWork(bs.section_id) && bs.status !== 'published' && <button className="secondary" onClick={() => act('publish', 'Published to all staff.')}>Publish</button>}
          {mayApprove(bs.section_id) && bs.status !== 'approved' && <button className="secondary" onClick={() => act('approve', 'Approved.')}>Approve</button>}
          <button className="secondary" onClick={() => setBs(null)}>Close</button>
        </div>
      </div>
      {bs.benches.length === 0 ? <div className="notice">No benches configured for this unit yet. Add them in <em>Settings → Section/Unit Configuration → Benches</em>.</div> : mayWork(bs.section_id) && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', margin: '4px 0 12px' }}>
        <span className="muted" style={{ fontSize: 12 }}>Paint bench:</span>
        {bs.benches.filter(b => b.is_active).map(b => { const v = b.code || b.name; return <button key={b.id} type="button" onClick={() => setPaint(v)} title={b.name} style={{ padding: '4px 10px', border: paint === v ? '2px solid #111' : '1px solid var(--border-strong)', borderRadius: 5, background: 'var(--panel-2)', color: '#111', cursor: 'pointer', fontWeight: 700 }}>{v}</button>; })}
        <button type="button" onClick={() => setPaint('')} style={{ padding: '4px 10px', border: paint === '' ? '2px solid #111' : '1px solid var(--border-strong)', borderRadius: 5, background: '#fff', color: '#111', fontWeight: 700, cursor: 'pointer' }}>Erase</button>
      </div>}

      <table style={{ borderCollapse: 'collapse', fontSize: 11, tableLayout: 'fixed', width: 'max-content' }}>
        <colgroup><col style={{ width: 168 }} />{Array.from({ length: md.days }).map((_, i) => <col key={i} style={{ width: 26 }} />)}{mayWork(bs.section_id) ? <col style={{ width: 30 }} /> : null}</colgroup>
        <thead>
          <tr><th style={{ ...gridHead, textAlign: 'left', background: '#fff', color: '#c85a2a', fontStyle: 'italic' }}>{md.label}</th>{Array.from({ length: md.days }).map((_, i) => { const d = i + 1; return <th key={d} style={{ ...gridHead, background: md.isWeekend(d) ? '#a8471f' : '#c85a2a' }}>{md.weekday(d)}</th>; })}{mayWork(bs.section_id) && <th style={gridHead}></th>}</tr>
          <tr><th style={{ ...gridHead, textAlign: 'left' }}>STAFF</th>{Array.from({ length: md.days }).map((_, i) => { const d = i + 1; return <th key={d} style={{ ...gridHead, background: md.isWeekend(d) ? '#a8471f' : '#c85a2a' }}>{d}</th>; })}{mayWork(bs.section_id) && <th style={gridHead}></th>}</tr>
        </thead>
        <tbody>
          {bs.rows.map(row => <tr key={row.id}>
            <td style={{ ...gridCell, textAlign: 'left', fontFamily: 'monospace', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', background: '#fff', color: '#111' }}>{row.staff_id ? row.staff_name : row.label}</td>
            {Array.from({ length: md.days }).map((_, i) => { const d = i + 1; const v = cellMap.get(`${row.id}:${d}`) || ''; const editable = mayWork(bs.section_id); return <td key={d} onClick={() => editable && setCell(row.id, d, paint)} style={{ ...gridCell, cursor: editable ? 'pointer' : 'default', background: md.isWeekend(d) ? '#f3d9cc' : '#fff', color: '#0b1f33', fontWeight: 800, fontSize: 11 }}>{v}</td>; })}
            {mayWork(bs.section_id) && <td style={{ ...gridCell, whiteSpace: 'nowrap' }}>
              <button type="button" className="tiny" title="Remove this line" onClick={() => removeRow(row.id)}>×</button>
            </td>}
          </tr>)}
        </tbody>
      </table>
      {mayWork(bs.section_id) && <form onSubmit={addRow} style={{ marginTop: 14, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <select value={addStaffId} onChange={e => setAddStaffId(e.target.value)}>
          <option value="">— add a member of staff —</option>
          {staff.filter(st => !bs.rows.some(r => Number(r.staff_id) === Number(st.id)))
            .map(st => <option key={st.id} value={st.id}>{st.fullName}</option>)}
        </select>
        <span className="muted">or</span>
        <TextField value={addLabel} onValue={setAddLabel} placeholder="a label for the line" />
        <button type="submit">Add line</button>
      </form>}
      {bs.benches.length > 0 && <div style={{ marginTop: 10, fontSize: 12, fontFamily: 'monospace' }}>{bs.benches.map(b => <span key={b.id} style={{ marginRight: 20 }}><b>{b.code || b.name}</b>: {b.name}</span>)}</div>}
      {!mayWork(bs.section_id) && <p className="muted" style={{ marginTop: 12 }}>Read-only.</p>}
    </div>}
  </div>;
}

// ========================= Unit supervisors & acting supervisors =========================
// The substantive supervisor of a unit lives on the unit record (Settings →
// Sections). This board shows who is effectively in charge of each unit today,
// and lets a manager appoint an acting supervisor for a fixed period when the

/* The acting-supervisor board that stood here has moved.
 *
 * It answered "who runs each unit today" and appointed stand-ins, which made
 * it one of six places a unit's supervisor could be set — none of them aware
 * of the others. Both questions are answered together in the appointment
 * register: Settings → People & Access → Positions & Organogram →
 * Appointments. What remains here are the rosters and schedules that READ who
 * runs a unit; none of them decides it.
 */
