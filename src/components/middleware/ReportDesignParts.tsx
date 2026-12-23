import { ArrowDown, ArrowUp, Bold, Italic, RotateCcw, TextAlignCenter, TextAlignEnd, TextAlignStart, Underline } from 'lucide-react';
import {
  ALIGNABLE_PARTS, ALIGNMENTS, ALIGNMENT_LABELS, COLUMN_WIDTH_LIMITS, LAYOUT_PART_LABELS, LAYOUT_SIZES, MARGIN_LABELS,
  MARGIN_LIMITS, MARGIN_SIDES, PLAIN_TEXT_STYLE, REPORT_COLUMNS, REPORT_COLUMN_LABELS, TABLE_SPACINGS, TEXT_FONTS,
  TEXT_PARTS, TEXT_PART_LABELS, TEXT_SIZE_LIMITS, isPlainTextStyle, pageMargins, sizeDefault, spacingDefault, textDefaults,
  type AlignablePart, type Alignment, type LayoutPart, type LayoutSize, type ReportLayout, type ReportTemplate,
  type TextPart, type TextStyle,
} from '../../../shared/constants/labReport';

/**
 * The parts of Result Reports, Design that set how each part of the report is
 * written and where it sits: the text styles, the order of the page and the
 * size of its pictures. Each edits the design being drawn beside it, which is
 * saved with the rest of the design.
 */

type EditorProps = {
  draft: ReportTemplate;
  set: (patch: Partial<ReportTemplate>) => void;
};

/** A size in points as a person reads it: 14.25 is 14.3, 7.5 stays 7.5. */
const points = (value: number) => String(Math.round(value * 10) / 10);

/* ============================================================================
   Text
   ========================================================================= */
export function TextStyles({ draft, set }: EditorProps) {
  const update = (part: TextPart, patch: Partial<TextStyle>) => set({
    textStyles: { ...draft.textStyles, [part]: { ...draft.textStyles[part], ...patch } },
  });

  return (
    <ul className="rf-type">
      {TEXT_PARTS.map(part => {
        const label = TEXT_PART_LABELS[part];
        const named = label.toLowerCase();
        const style = draft.textStyles[part];
        const standard = textDefaults(part, draft);
        const bold = style.bold ?? standard.bold;
        return (
          <li key={part}>
            <div className="rf-type-head">
              <strong>{label}</strong>
              {!isPlainTextStyle(style) && (
                <button type="button" className="rf-type-restore" onClick={() => update(part, { ...PLAIN_TEXT_STYLE })}
                  aria-label={`Restore the ${named} as designed`}>
                  <RotateCcw size={12} aria-hidden="true" /> As designed
                </button>
              )}
            </div>
            <div className="rf-type-controls">
              <select aria-label={`Typeface of the ${named}`} value={style.font}
                onChange={event => update(part, { font: event.target.value })}>
                <option value="">As the report</option>
                {TEXT_FONTS.map(font => <option key={font.key} value={font.key}>{font.label}</option>)}
              </select>
              <span className="rf-type-size">
                <input type="number" inputMode="decimal" aria-label={`Size of the ${named}, in points`}
                  min={TEXT_SIZE_LIMITS.min} max={TEXT_SIZE_LIMITS.max} step={0.5}
                  value={style.size ?? ''} placeholder={points(standard.size)}
                  onChange={event => {
                    const typed = event.target.value;
                    update(part, { size: typed === '' || !Number.isFinite(Number(typed)) ? null : Number(typed) });
                  }}
                  onBlur={() => {
                    if (style.size == null) return;
                    const kept = Math.min(TEXT_SIZE_LIMITS.max, Math.max(TEXT_SIZE_LIMITS.min, style.size));
                    if (kept !== style.size) update(part, { size: kept });
                  }} />
                <span aria-hidden="true">pt</span>
              </span>
              <input type="color" className="rf-type-colour" aria-label={`Colour of the ${named}`}
                value={style.colour || standard.colour}
                onChange={event => update(part, { colour: event.target.value })} />
              <span className="rf-toggles" role="group" aria-label={`Emphasis of the ${named}`}>
                <button type="button" className="rf-toggle" aria-pressed={bold} title="Bold" aria-label="Bold"
                  // Pressed again, a part goes back to the design's own weight.
                  onClick={() => update(part, { bold: bold === standard.bold ? !standard.bold : null })}>
                  <Bold size={13} aria-hidden="true" />
                </button>
                <button type="button" className="rf-toggle" aria-pressed={style.italic} title="Italic" aria-label="Italic"
                  onClick={() => update(part, { italic: !style.italic })}>
                  <Italic size={13} aria-hidden="true" />
                </button>
                <button type="button" className="rf-toggle" aria-pressed={style.underline} title="Underline" aria-label="Underline"
                  onClick={() => update(part, { underline: !style.underline })}>
                  <Underline size={13} aria-hidden="true" />
                </button>
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/* ============================================================================
   Layout
   ========================================================================= */
const ALIGN_ICONS: Record<Alignment, typeof TextAlignStart> = {
  left: TextAlignStart, center: TextAlignCenter, right: TextAlignEnd,
};

const alignable = (part: LayoutPart): part is AlignablePart => (ALIGNABLE_PARTS as readonly string[]).includes(part);

/** Why a part listed will not print, as things stand: switched off, or nothing to print. */
function leftOff(part: LayoutPart, draft: ReportTemplate): string | null {
  switch (part) {
    case 'title': return draft.showReportTitle ? null : 'Switched off under Contents';
    case 'messages': return draft.showInstrumentMessages ? null : 'Switched off under Contents';
    case 'interpretation': return draft.showInterpretation ? null : 'Switched off under Contents';
    case 'comment': return draft.showComment ? null : 'Switched off under Contents';
    case 'disclaimer': return draft.disclaimer.trim() ? null : 'No disclaimer entered under Contents';
    case 'end': return draft.showEndOfReport ? null : 'Switched off under Contents';
    case 'signature': return draft.showSignature ? null : 'Switched off under Contents';
    default: return null;
  }
}

/** What a reader needs to know about a part that prints. */
const PART_NOTES: Partial<Record<LayoutPart, string>> = {
  messages: 'Where the analyser sends any',
  interpretation: 'Where the examination has one, under Tests',
  comment: 'Where a comment was written on the report',
  space: 'What is listed below it sits at the foot of the page',
  end: 'On the last page of the report',
};

export function Arrangement({ draft, set }: EditorProps) {
  const layout = draft.layout;
  const setLayout = (patch: Partial<ReportLayout>) => set({ layout: { ...layout, ...patch } });

  function move(index: number, by: number) {
    const order = [...layout.order];
    const [part] = order.splice(index, 1);
    order.splice(index + by, 0, part);
    setLayout({ order });
  }

  return (
    <ol className="rf-parts">
      <li className="is-fixed">
        <span className="rf-parts-name">
          <strong>Letterhead</strong>
          <span className="mw-sub">Fixed at the top of every page</span>
        </span>
      </li>
      {layout.order.map((part, index) => {
        const off = leftOff(part, draft);
        const label = LAYOUT_PART_LABELS[part];
        return (
          <li key={part} className={`${part === 'space' ? 'is-space' : ''}${off ? ' is-off' : ''}`.trim() || undefined}>
            <span className="rf-parts-name">
              <strong>{label}{off && <span className="mw-chip t-idle">Not printed</span>}</strong>
              {(off ?? PART_NOTES[part]) && <span className="mw-sub">{off ?? PART_NOTES[part]}</span>}
            </span>
            {alignable(part) ? (
              <span className="rf-toggles" role="group" aria-label={`Alignment of the ${label.toLowerCase()}`}>
                {ALIGNMENTS.map(alignment => {
                  const Icon = ALIGN_ICONS[alignment];
                  return (
                    <button key={alignment} type="button" className="rf-toggle" title={ALIGNMENT_LABELS[alignment]}
                      aria-label={ALIGNMENT_LABELS[alignment]} aria-pressed={layout.align[part] === alignment}
                      onClick={() => setLayout({ align: { ...layout.align, [part]: alignment } })}>
                      <Icon size={13} aria-hidden="true" />
                    </button>
                  );
                })}
              </span>
            ) : <span />}
            <span className="rf-parts-move">
              <button type="button" className="rf-toggle" title="Move up" aria-label={`Move the ${label.toLowerCase()} up`}
                disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={13} aria-hidden="true" /></button>
              <button type="button" className="rf-toggle" title="Move down" aria-label={`Move the ${label.toLowerCase()} down`}
                disabled={index === layout.order.length - 1} onClick={() => move(index, 1)}><ArrowDown size={13} aria-hidden="true" /></button>
            </span>
          </li>
        );
      })}
      <li className="is-fixed">
        <span className="rf-parts-name">
          <strong>Footer</strong>
          <span className="mw-sub">Fixed at the foot of every page</span>
        </span>
      </li>
    </ol>
  );
}

/** Why a picture's size changes nothing on the page as it stands. */
function sizeNote(key: LayoutSize, draft: ReportTemplate): string {
  switch (key) {
    case 'crest':
      if (!draft.logoDataUri) return 'No crest is set under Letterhead.';
      return draft.showLogo ? 'The crest in the heading.' : 'The crest is switched off under Contents.';
    case 'barcode': return draft.showBarcode ? 'The height of the sample barcode.' : 'The barcode is switched off under Contents.';
    case 'qr': return draft.showQr ? 'Each side of the QR code.' : 'The QR code is switched off under Contents.';
    case 'graphs': return draft.showGraphs ? 'The share of the width the graphs take beside the results.' : 'The graphs are switched off under Contents.';
    case 'signature': return draft.showSignature ? 'The height of the signature applied on authorisation.' : 'The signature is switched off under Contents.';
  }
}

export function PictureSizes({ draft, set }: EditorProps) {
  const sizes = draft.layout.sizes;
  return (
    <div className="mw-grid">
      {LAYOUT_SIZES.map(size => {
        const value = sizes[size.key] ?? sizeDefault(size.key, draft.headerStyle);
        return (
          <label key={size.key} className="mw-range">
            <span>{size.label} · <b className="rf-range-value">{value}{size.unit === '%' ? '%' : ` ${size.unit}`}</b></span>
            <input type="range" min={size.min} max={size.max} step={size.step} value={value}
              onChange={event => set({
                layout: { ...draft.layout, sizes: { ...sizes, [size.key]: Number(event.target.value) } },
              })} />
            <small>{sizeNote(size.key, draft)}</small>
          </label>
        );
      })}
    </div>
  );
}

/**
 * A measurement in millimetres that has a standard value.
 *
 * Emptied, it goes back to the standard, which is shown in its place. What is
 * typed is brought within its limits when the box is left, so a figure half
 * typed is not corrected under the typist.
 */
function Millimetres({ label, value, standard, limits, onValue }: {
  label: string;
  value: number | null;
  standard: string;
  limits: { min: number; max: number; step: number };
  onValue: (value: number | null) => void;
}) {
  return (
    <span className="rf-type-size">
      <input type="number" inputMode="decimal" aria-label={label} min={limits.min} max={limits.max} step={limits.step}
        value={value ?? ''} placeholder={standard}
        onChange={event => {
          const typed = event.target.value;
          onValue(typed === '' || !Number.isFinite(Number(typed)) ? null : Number(typed));
        }}
        onBlur={() => {
          if (value == null) return;
          const kept = Math.min(limits.max, Math.max(limits.min, value));
          if (kept !== value) onValue(kept);
        }} />
      <span aria-hidden="true">mm</span>
    </span>
  );
}

export function Margins({ draft, set }: EditorProps) {
  const { layout } = draft;
  const standard = pageMargins({ marginMm: draft.marginMm, layout: { ...layout, margins: { top: null, bottom: null, left: null, right: null } } });
  return (
    <div className="rf-measures">
      {MARGIN_SIDES.map(side => (
        <div key={side} className="rf-measure">
          <span aria-hidden="true">{MARGIN_LABELS[side]}</span>
          <Millimetres label={`${MARGIN_LABELS[side]} margin, in millimetres`} value={layout.margins[side]}
            standard={String(standard[side])} limits={MARGIN_LIMITS}
            onValue={value => set({ layout: { ...layout, margins: { ...layout.margins, [side]: value } } })} />
        </div>
      ))}
    </div>
  );
}

export function ResultsTable({ draft, set }: EditorProps) {
  const { layout } = draft;
  const setLayout = (patch: Partial<ReportLayout>) => set({ layout: { ...layout, ...patch } });
  return (
    <>
      <ul className="rf-type">
        {REPORT_COLUMNS.filter(column => draft.columns.includes(column)).map(column => {
          const label = REPORT_COLUMN_LABELS[column];
          const named = label.toLowerCase();
          return (
            <li key={column}>
              <div className="rf-type-head"><strong>{label}</strong></div>
              <div className="rf-type-controls">
                <Millimetres label={`Width of the ${named} column, in millimetres`} value={layout.columnWidths[column]}
                  standard="Auto" limits={COLUMN_WIDTH_LIMITS}
                  onValue={value => setLayout({ columnWidths: { ...layout.columnWidths, [column]: value } })} />
                <span className="rf-toggles" role="group" aria-label={`Alignment of the ${named} column`}>
                  {ALIGNMENTS.map(alignment => {
                    const Icon = ALIGN_ICONS[alignment];
                    return (
                      <button key={alignment} type="button" className="rf-toggle" title={ALIGNMENT_LABELS[alignment]}
                        aria-label={ALIGNMENT_LABELS[alignment]} aria-pressed={layout.columnAlign[column] === alignment}
                        onClick={() => setLayout({ columnAlign: { ...layout.columnAlign, [column]: alignment } })}>
                        <Icon size={13} aria-hidden="true" />
                      </button>
                    );
                  })}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="rf-measures">
        {TABLE_SPACINGS.map(item => (
          <div key={item.key} className="rf-measure">
            <span aria-hidden="true">{item.label}</span>
            <Millimetres label={`${item.label}, in millimetres`} value={layout.spacing[item.key]}
              standard={String(spacingDefault(item.key, draft.density))} limits={item}
              onValue={value => setLayout({ spacing: { ...layout.spacing, [item.key]: value } })} />
          </div>
        ))}
      </div>
    </>
  );
}
