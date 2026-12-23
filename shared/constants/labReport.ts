/**
 * The laboratory report — what a transmitted result looks like on paper.
 *
 * Every result an analyser has sent is already on the record. This turns one of
 * those records into the document a laboratory actually hands over: the
 * letterhead, the patient and sample block, the parameters with their units,
 * the analyser's own flags, the reference range each was read against, and
 * whatever the instrument said about the sample in its own words.
 *
 * Nothing here recalculates or reinterprets anything. The value printed is the
 * value received, the flag printed is the flag the analyser raised, and a
 * reference range is shown only where the laboratory has one on file. A report
 * that quietly improved on the transmission would be a different result from
 * the one the instrument issued.
 *
 * The appearance is configuration, so a laboratory changes its letterhead
 * without changing the system, and a second site can hold its own template.
 */

export const PAPER_SIZES = ['A4', 'Letter', 'A5'] as const;
export type PaperSize = (typeof PAPER_SIZES)[number];

export const HEADER_STYLES = ['letterhead', 'centred', 'left', 'banded', 'minimal'] as const;
export type HeaderStyle = (typeof HEADER_STYLES)[number];

export const HEADER_STYLE_LABELS: Record<HeaderStyle, string> = {
  letterhead: 'Letterhead — crest and name on the left, contacts on the right, a coloured band beneath',
  centred: 'Centred — crest left, titles centred, as the analyser printout',
  left: 'Left aligned — crest and titles on the left',
  banded: 'Banded — titles reversed out of a coloured band',
  minimal: 'Minimal — one rule, no crest',
};

export const DENSITIES = ['comfortable', 'compact'] as const;
export type Density = (typeof DENSITIES)[number];

export const DENSITY_LABELS: Record<Density, string> = {
  comfortable: 'Comfortable',
  compact: 'Compact — more parameters to a page',
};

export const FONT_CHOICES = [
  { key: 'serif', label: 'Serif (Times)', stack: '"Times New Roman", Times, Georgia, serif' },
  { key: 'sans', label: 'Sans (Arial)', stack: 'Arial, "Segoe UI", Helvetica, sans-serif' },
  { key: 'mixed', label: 'Serif headings, sans body', stack: 'Arial, "Segoe UI", Helvetica, sans-serif' },
  { key: 'mono-values', label: 'Sans with monospaced values', stack: 'Arial, "Segoe UI", Helvetica, sans-serif' },
] as const;
export type FontChoice = (typeof FONT_CHOICES)[number]['key'];

export function fontStack(choice: string | null | undefined): string {
  return FONT_CHOICES.find(f => f.key === choice)?.stack ?? FONT_CHOICES[1].stack;
}

/** The columns the parameter table may carry, in the order they are printed. */
export const REPORT_COLUMNS = ['parameter', 'result', 'flag', 'unit', 'reference', 'method'] as const;
export type ReportColumn = (typeof REPORT_COLUMNS)[number];

export const REPORT_COLUMN_LABELS: Record<ReportColumn, string> = {
  parameter: 'Parameter',
  result: 'Result',
  flag: 'Flag',
  unit: 'Unit',
  reference: 'Reference range',
  method: 'Method / analyser',
};

/** Columns a report cannot sensibly drop. */
export const REQUIRED_COLUMNS: ReportColumn[] = ['parameter', 'result'];

export interface ReportTemplate {
  id?: number;
  templateCode: string;
  name: string;
  /** The lines above the title: owning body, facility, address, contact. */
  organisation: string;
  facility: string;
  addressLine: string;
  contactLine: string;
  /** The document's own title, e.g. HAEMATOLOGY REPORT. Blank follows the discipline. */
  reportTitle: string;
  footerText: string;
  logoDataUri: string | null;
  accentColour: string;
  textColour: string;
  headerStyle: HeaderStyle;
  font: FontChoice;
  paper: PaperSize;
  density: Density;
  /** The margin of a side the layout sets none for. */
  marginMm: number;
  columns: ReportColumn[];
  showLogo: boolean;
  showFlagLegend: boolean;
  showInstrumentMessages: boolean;
  /*
   * The analyser's graphs. Switched off here, no report carries them. Switched
   * on, they print on the reports of an examination whose graphs are switched
   * on under Tests, from an analyser whose link keeps them.
   */
  showGraphs: boolean;
  /** The line naming the document, e.g. HAEMATOLOGY REPORT. */
  showReportTitle: boolean;
  /** The lines of the patient and request block that a laboratory may leave off. */
  showBirthDate: boolean;
  showWard: boolean;
  showRequestedBy: boolean;
  showCollected: boolean;
  showAnalysed: boolean;
  /** Beneath the examination's name: the specimen, the method and the analyser. */
  showSpecimen: boolean;
  showTestMethod: boolean;
  showAnalyserName: boolean;
  showSignature: boolean;
  signatureLine: string;
  showDeliveryState: boolean;
  /** Print the sex or age band a range was set for, beside the range. */
  showRangePopulation: boolean;
  /** The sample number as a barcode. */
  showBarcode: boolean;
  /** A QR code that opens this report on a signed-in device in the laboratory. */
  showQr: boolean;
  /** The crest, faint, behind the results. */
  showCrestWatermark: boolean;
  /** The method beneath each parameter's name, as set under Tests. */
  showMethods: boolean;
  /** The examination's interpretation, as set under Tests. */
  showInterpretation: boolean;
  /** The comment written on this report. */
  showComment: boolean;
  showEndOfReport: boolean;
  /** The lines saying when and by whom it was printed, and where the result came from. */
  showProvenance: boolean;
  watermark: string;
  disclaimer: string;
  /** The typeface, size, colour and emphasis of each part. */
  textStyles: ReportTextStyles;
  /** The order of the parts, their alignment and the size of the pictures. */
  layout: ReportLayout;
  isDefault?: boolean;
}

export type ReportSwitch = Exclude<{
  [K in keyof ReportTemplate]-?: ReportTemplate[K] extends boolean ? K : never;
}[keyof ReportTemplate], 'isDefault'>;

/** The groups the switches are offered in under Design, in the order the report prints them. */
export const SWITCH_GROUPS = ['heading', 'patient', 'examination', 'results', 'release', 'footer'] as const;
export type SwitchGroup = (typeof SWITCH_GROUPS)[number];

export const SWITCH_GROUP_LABELS: Record<SwitchGroup, string> = {
  heading: 'Heading',
  patient: 'Patient and request',
  examination: 'Examination',
  results: 'Results',
  release: 'Remarks and authorisation',
  footer: 'Footer and background',
};

/** The switches under Design, in the order they are offered, with their labels. */
export const REPORT_SWITCHES: Array<{ key: ReportSwitch; label: string; group: SwitchGroup }> = [
  { key: 'showLogo', label: 'Crest in the heading', group: 'heading' },
  { key: 'showReportTitle', label: 'Report title', group: 'heading' },
  { key: 'showBirthDate', label: 'Date of birth', group: 'patient' },
  { key: 'showBarcode', label: 'Sample number as a barcode', group: 'patient' },
  { key: 'showWard', label: 'Ward', group: 'patient' },
  { key: 'showRequestedBy', label: 'Requesting doctor', group: 'patient' },
  { key: 'showCollected', label: 'Collection time', group: 'patient' },
  { key: 'showAnalysed', label: 'Time of analysis', group: 'patient' },
  { key: 'showQr', label: 'QR code that opens the report', group: 'patient' },
  { key: 'showSpecimen', label: 'Specimen', group: 'examination' },
  { key: 'showTestMethod', label: 'Method of the examination', group: 'examination' },
  { key: 'showAnalyserName', label: 'Analyser', group: 'examination' },
  { key: 'showMethods', label: 'Method beneath each parameter', group: 'results' },
  { key: 'showFlagLegend', label: 'Flag legend', group: 'results' },
  { key: 'showRangePopulation', label: 'Say who a range was set for', group: 'results' },
  { key: 'showGraphs', label: 'Analyser graphs', group: 'results' },
  { key: 'showInstrumentMessages', label: 'Analyser messages', group: 'results' },
  { key: 'showInterpretation', label: 'Interpretation', group: 'release' },
  { key: 'showComment', label: 'Comment', group: 'release' },
  { key: 'showEndOfReport', label: 'End of report', group: 'release' },
  { key: 'showSignature', label: 'Authorisation and signature', group: 'release' },
  { key: 'showProvenance', label: 'When printed, and where the result came from', group: 'footer' },
  { key: 'showDeliveryState', label: 'Delivery state', group: 'footer' },
  { key: 'showCrestWatermark', label: 'Crest behind the results', group: 'footer' },
];

/* ============================================================================
   Text styles
   ----------------------------------------------------------------------------
   Nine parts of the report, each with its own typeface, size, colour and
   emphasis. A value left blank keeps the design's own, so a report nobody has
   styled prints exactly as designed, and a part can always be put back.

   The design's own sizes are those of a clinical document read on a ward: the
   results and the patient at 9 points or more, nothing that carries meaning
   below 7.5, and every colour dark enough on white to survive a photocopy.
   ========================================================================= */
export const TEXT_PARTS = [
  'labName', 'address', 'reportTitle', 'examHeading', 'patient', 'results', 'remarks', 'signature', 'footer',
] as const;
export type TextPart = (typeof TEXT_PARTS)[number];

export const TEXT_PART_LABELS: Record<TextPart, string> = {
  labName: 'Laboratory name',
  address: 'Address lines',
  reportTitle: 'Report title',
  examHeading: 'Examination headings',
  patient: 'Patient details',
  results: 'Results table',
  remarks: 'Remarks',
  signature: 'Signature block',
  footer: 'Footer',
};

export interface TextStyle {
  /** A key of TEXT_FONTS. Blank follows the report's typeface. */
  font: string;
  /** In points. Null keeps the design's size. */
  size: number | null;
  /** #rrggbb. Blank keeps the design's colour. */
  colour: string;
  /** Null keeps the design's weight. */
  bold: boolean | null;
  italic: boolean;
  underline: boolean;
}

export type ReportTextStyles = Record<TextPart, TextStyle>;

/** The typefaces a part may be set in: those every laboratory computer has, each with its fallbacks. */
export const TEXT_FONTS = [
  { key: 'arial', label: 'Arial', stack: 'Arial, Helvetica, sans-serif' },
  { key: 'calibri', label: 'Calibri', stack: 'Calibri, Carlito, "Segoe UI", Arial, sans-serif' },
  { key: 'cambria', label: 'Cambria', stack: 'Cambria, Caladea, Georgia, serif' },
  { key: 'georgia', label: 'Georgia', stack: 'Georgia, "Times New Roman", serif' },
  { key: 'segoe', label: 'Segoe UI', stack: '"Segoe UI", Arial, sans-serif' },
  { key: 'tahoma', label: 'Tahoma', stack: 'Tahoma, Verdana, Arial, sans-serif' },
  { key: 'times', label: 'Times New Roman', stack: '"Times New Roman", Times, serif' },
  { key: 'verdana', label: 'Verdana', stack: 'Verdana, Tahoma, Arial, sans-serif' },
  { key: 'courier', label: 'Courier New', stack: '"Courier New", Courier, monospace' },
] as const;

/** The sizes a part may be set at, in points. */
export const TEXT_SIZE_LIMITS = { min: 5, max: 32 } as const;

export const PLAIN_TEXT_STYLE: TextStyle = { font: '', size: null, colour: '', bold: null, italic: false, underline: false };

export const DEFAULT_TEXT_STYLES: ReportTextStyles = Object.fromEntries(
  TEXT_PARTS.map(part => [part, { ...PLAIN_TEXT_STYLE }]),
) as ReportTextStyles;

/**
 * What a part prints as before it is styled: its size in points, whether it is
 * bold, and its colour. The heading's sizes and colours follow its style.
 */
export function textDefaults(
  part: TextPart,
  template: Pick<ReportTemplate, 'headerStyle' | 'accentColour' | 'textColour'>,
): { size: number; bold: boolean; colour: string } {
  const letterhead = template.headerStyle === 'letterhead';
  switch (part) {
    case 'labName': return {
      size: letterhead ? 16 : 13, bold: true,
      colour: letterhead ? template.accentColour : template.headerStyle === 'banded' ? '#ffffff' : template.textColour,
    };
    case 'address': return { size: 8.5, bold: false, colour: template.headerStyle === 'banded' ? '#ffffff' : '#374151' };
    case 'reportTitle': return { size: 9, bold: true, colour: '#374151' };
    case 'examHeading': return { size: 12, bold: true, colour: template.accentColour };
    case 'patient': return { size: 9, bold: true, colour: '#111827' };
    case 'results': return { size: 9.5, bold: false, colour: template.textColour };
    case 'remarks': return { size: 9, bold: false, colour: '#1f2937' };
    case 'signature': return { size: 9.5, bold: true, colour: '#111827' };
    case 'footer': return { size: 8, bold: false, colour: '#374151' };
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/** A part's style as stored, read leniently: anything unrecognised is the design's own. */
function textStyleOf(value: unknown): TextStyle {
  const given = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const size = Number(given.size);
  return {
    font: TEXT_FONTS.some(font => font.key === given.font) ? String(given.font) : '',
    size: given.size != null && given.size !== '' && Number.isFinite(size)
      ? Math.round(Math.min(TEXT_SIZE_LIMITS.max, Math.max(TEXT_SIZE_LIMITS.min, size)) * 100) / 100
      : null,
    colour: HEX.test(String(given.colour ?? '')) ? String(given.colour).toLowerCase() : '',
    bold: typeof given.bold === 'boolean' ? given.bold : null,
    italic: given.italic === true,
    underline: given.underline === true,
  };
}

/** Every part's style, from what was stored or sent: an object, or its JSON. */
export function normaliseTextStyles(value: unknown): ReportTextStyles {
  let given: unknown = value;
  if (typeof given === 'string') { try { given = JSON.parse(given); } catch { given = null; } }
  const parts = (given && typeof given === 'object' ? given : {}) as Record<string, unknown>;
  return Object.fromEntries(TEXT_PARTS.map(part => [part, textStyleOf(parts[part])])) as ReportTextStyles;
}

/** Whether a part prints exactly as designed. */
export function isPlainTextStyle(style: TextStyle): boolean {
  return !style.font && style.size == null && !style.colour && style.bold == null && !style.italic && !style.underline;
}

/* ============================================================================
   Layout
   ----------------------------------------------------------------------------
   The parts of a page between the letterhead and the footer, in the order
   they print. Free space is a part of its own: what is listed after it sits
   at the foot of the page, above the footer, and what is listed before it
   follows on from the heading.
   ========================================================================= */
export const LAYOUT_PARTS = [
  'title', 'identity', 'examination', 'results', 'messages', 'interpretation', 'comment', 'disclaimer',
  'space', 'end', 'signature',
] as const;
export type LayoutPart = (typeof LAYOUT_PARTS)[number];

export const LAYOUT_PART_LABELS: Record<LayoutPart, string> = {
  title: 'Report title',
  identity: 'Patient and request',
  examination: 'Examination heading',
  results: 'Results, with the flag legend and graphs',
  messages: 'Analyser messages',
  interpretation: 'Interpretation',
  comment: 'Comment',
  disclaimer: 'Disclaimer',
  space: 'Free space',
  end: 'End of report',
  signature: 'Signature',
};

/** The parts whose content can be set to the left, the centre or the right. */
export const ALIGNABLE_PARTS = ['title', 'examination', 'disclaimer', 'end', 'signature'] as const;
export type AlignablePart = (typeof ALIGNABLE_PARTS)[number];

export const ALIGNMENTS = ['left', 'center', 'right'] as const;
export type Alignment = (typeof ALIGNMENTS)[number];

export const ALIGNMENT_LABELS: Record<Alignment, string> = { left: 'Left', center: 'Centre', right: 'Right' };

export const DEFAULT_ALIGNMENT: Record<AlignablePart, Alignment> = {
  title: 'center', examination: 'center', disclaimer: 'left', end: 'center', signature: 'right',
};

/** The pictures whose size can be set, in millimetres, or for the graphs a share of the width. */
export const LAYOUT_SIZES = [
  { key: 'crest', label: 'Crest', unit: 'mm', min: 10, max: 40, step: 1 },
  { key: 'barcode', label: 'Barcode', unit: 'mm', min: 5, max: 16, step: 0.5 },
  { key: 'qr', label: 'QR code', unit: 'mm', min: 12, max: 30, step: 1 },
  { key: 'graphs', label: 'Graphs', unit: '%', min: 30, max: 60, step: 1 },
  { key: 'signature', label: 'Signature', unit: 'mm', min: 8, max: 26, step: 1 },
] as const;
export type LayoutSize = (typeof LAYOUT_SIZES)[number]['key'];

/** The page margins, each set on its own, in millimetres. */
export const MARGIN_SIDES = ['top', 'bottom', 'left', 'right'] as const;
export type MarginSide = (typeof MARGIN_SIDES)[number];

export const MARGIN_LABELS: Record<MarginSide, string> = { top: 'Top', bottom: 'Bottom', left: 'Left', right: 'Right' };

/** Below 4 mm most printers cannot reach the paper, and the edge of the report is cut off. */
export const MARGIN_LIMITS = { min: 4, max: 40, step: 0.5 } as const;

/** What a margin is until it is set. */
export const DEFAULT_MARGIN_MM = 10;

/** The margin every design carried before its sides could be set. Read as the standard margin. */
const FORMER_MARGIN_MM = 13;

/** The width a column of the results table may be given, in millimetres. */
export const COLUMN_WIDTH_LIMITS = { min: 8, max: 90, step: 1 } as const;

/** Where each column's content sits until it is set. The heading follows its column. */
export const DEFAULT_COLUMN_ALIGNMENT: Record<ReportColumn, Alignment> = {
  parameter: 'left', result: 'right', flag: 'center', unit: 'left', reference: 'left', method: 'left',
};

/** The spaces of the results table, in millimetres. */
export const TABLE_SPACINGS = [
  { key: 'row', label: 'Space between rows', min: 0, max: 5, step: 0.1 },
  { key: 'column', label: 'Space between columns', min: 0, max: 14, step: 0.5 },
] as const;
export type TableSpacing = (typeof TABLE_SPACINGS)[number]['key'];

export interface ReportLayout {
  order: LayoutPart[];
  align: Record<AlignablePart, Alignment>;
  /** Null keeps the design's size. */
  sizes: Record<LayoutSize, number | null>;
  /** Null keeps the standard margin. */
  margins: Record<MarginSide, number | null>;
  /** The width of each column of the results table. Null fits the column to its content. */
  columnWidths: Record<ReportColumn, number | null>;
  columnAlign: Record<ReportColumn, Alignment>;
  /** Null keeps the design's spacing, which closes up on a long examination. */
  spacing: Record<TableSpacing, number | null>;
}

const blank = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(key => [key, null])) as Record<K, null>;

export const DEFAULT_LAYOUT: ReportLayout = {
  order: [...LAYOUT_PARTS],
  align: { ...DEFAULT_ALIGNMENT },
  sizes: { crest: null, barcode: null, qr: null, graphs: null, signature: null },
  margins: blank(MARGIN_SIDES),
  columnWidths: blank(REPORT_COLUMNS),
  columnAlign: { ...DEFAULT_COLUMN_ALIGNMENT },
  spacing: { row: null, column: null },
};

/** The page margins a design prints with. */
export function pageMargins(template: Pick<ReportTemplate, 'marginMm' | 'layout'>): Record<MarginSide, number> {
  const held = Number(template.marginMm);
  const standard = Number.isFinite(held) && held > 0 && held !== FORMER_MARGIN_MM
    ? Math.min(MARGIN_LIMITS.max, Math.max(MARGIN_LIMITS.min, held)) : DEFAULT_MARGIN_MM;
  return Object.fromEntries(MARGIN_SIDES.map(side => [side, template.layout.margins[side] ?? standard])) as Record<MarginSide, number>;
}

/** The design's own spacing between rows and between columns, before either is set. */
export function spacingDefault(key: TableSpacing, density: Density): number {
  if (key === 'column') return 3.6;
  return density === 'compact' ? 1 : 1.8;
}

/** A picture's size before it is set. The crest follows the heading's style. */
export function sizeDefault(key: LayoutSize, headerStyle: HeaderStyle): number {
  switch (key) {
    case 'crest': return headerStyle === 'letterhead' ? 21 : 17;
    case 'barcode': return 8.5;
    case 'qr': return 17;
    case 'graphs': return 43;
    case 'signature': return 13;
  }
}

/**
 * The layout from what was stored or sent, an object or its JSON. Every part
 * appears exactly once: one unknown is dropped, one missing is put back where
 * the standard order has it.
 */
export function normaliseLayout(value: unknown): ReportLayout {
  let given: unknown = value;
  if (typeof given === 'string') { try { given = JSON.parse(given); } catch { given = null; } }
  const layout = (given && typeof given === 'object' ? given : {}) as Record<string, unknown>;

  const order: LayoutPart[] = [];
  for (const part of Array.isArray(layout.order) ? layout.order : []) {
    if ((LAYOUT_PARTS as readonly string[]).includes(part) && !order.includes(part)) order.push(part);
  }
  LAYOUT_PARTS.forEach((part, index) => {
    if (order.includes(part)) return;
    const before = LAYOUT_PARTS.slice(0, index).reverse().find(earlier => order.includes(earlier));
    order.splice(before ? order.indexOf(before) + 1 : 0, 0, part);
  });

  const alignGiven = (layout.align && typeof layout.align === 'object' ? layout.align : {}) as Record<string, unknown>;
  const align = Object.fromEntries(ALIGNABLE_PARTS.map(part => [part,
    (ALIGNMENTS as readonly string[]).includes(String(alignGiven[part])) ? alignGiven[part] : DEFAULT_ALIGNMENT[part],
  ])) as Record<AlignablePart, Alignment>;

  const sizesGiven = (layout.sizes && typeof layout.sizes === 'object' ? layout.sizes : {}) as Record<string, unknown>;
  const sizes = Object.fromEntries(LAYOUT_SIZES.map(size => {
    const raw = sizesGiven[size.key];
    const number = Number(raw);
    return [size.key, raw != null && raw !== '' && Number.isFinite(number)
      ? Math.min(size.max, Math.max(size.min, Math.round(number * 2) / 2)) : null];
  })) as Record<LayoutSize, number | null>;

  const part = (name: string) => (layout[name] && typeof layout[name] === 'object' ? layout[name] : {}) as Record<string, unknown>;
  const measure = (raw: unknown, limits: { min: number; max: number }): number | null => {
    const number = Number(raw);
    return raw != null && raw !== '' && Number.isFinite(number)
      ? Math.round(Math.min(limits.max, Math.max(limits.min, number)) * 10) / 10 : null;
  };
  const marginsGiven = part('margins');
  const widthsGiven = part('columnWidths');
  const columnAlignGiven = part('columnAlign');
  const spacingGiven = part('spacing');

  return {
    order, align, sizes,
    margins: Object.fromEntries(MARGIN_SIDES.map(side => [side, measure(marginsGiven[side], MARGIN_LIMITS)])) as ReportLayout['margins'],
    columnWidths: Object.fromEntries(REPORT_COLUMNS.map(column => [column,
      measure(widthsGiven[column], COLUMN_WIDTH_LIMITS)])) as ReportLayout['columnWidths'],
    columnAlign: Object.fromEntries(REPORT_COLUMNS.map(column => [column,
      (ALIGNMENTS as readonly string[]).includes(String(columnAlignGiven[column]))
        ? columnAlignGiven[column] : DEFAULT_COLUMN_ALIGNMENT[column]])) as ReportLayout['columnAlign'],
    spacing: Object.fromEntries(TABLE_SPACINGS.map(item => [item.key, measure(spacingGiven[item.key], item)])) as ReportLayout['spacing'],
  };
}

/**
 * The template a laboratory gets before it has configured one.
 *
 * Modelled on the haematology report this laboratory already issues, so the
 * first document produced is recognisable rather than something to be made
 * recognisable.
 */
export const DEFAULT_TEMPLATE: ReportTemplate = {
  templateCode: 'DEFAULT',
  name: 'Standard laboratory report',
  organisation: '',
  facility: '',
  addressLine: '',
  contactLine: '',
  reportTitle: '',
  footerText: 'Results relate only to the sample received.',
  logoDataUri: null,
  accentColour: '#1B3A6B',
  textColour: '#111827',
  headerStyle: 'letterhead',
  font: 'sans',
  paper: 'A4',
  density: 'comfortable',
  marginMm: DEFAULT_MARGIN_MM,
  columns: ['parameter', 'result', 'flag', 'unit', 'reference'],
  showLogo: true,
  showFlagLegend: true,
  showInstrumentMessages: true,
  showGraphs: true,
  showReportTitle: true,
  showBirthDate: true,
  showWard: true,
  showRequestedBy: true,
  showCollected: true,
  showAnalysed: true,
  showSpecimen: true,
  showTestMethod: true,
  showAnalyserName: true,
  showSignature: true,
  signatureLine: 'Authorised by',
  showDeliveryState: false,
  showRangePopulation: false,
  showBarcode: true,
  showQr: true,
  showCrestWatermark: true,
  showMethods: true,
  showInterpretation: true,
  showComment: true,
  showEndOfReport: true,
  showProvenance: true,
  watermark: '',
  disclaimer: '',
  textStyles: DEFAULT_TEXT_STYLES,
  layout: DEFAULT_LAYOUT,
  isDefault: true,
};

/* ============================================================================
   Flags
   ----------------------------------------------------------------------------
   Analysers do not agree on how to say "high". ASTM writes H, L, A; a Sysmex
   printout carries +, -, *. Both are kept as sent and read into one meaning for
   the legend, so a report prints the instrument's own mark and still explains
   what it meant.
   ========================================================================= */
export type FlagMeaning = 'high' | 'low' | 'abnormal' | 'critical' | 'none';

export const FLAG_MEANING_LABELS: Record<FlagMeaning, string> = {
  high: 'Above the reference range',
  low: 'Below the reference range',
  abnormal: 'Flagged by the analyser',
  critical: 'Critical',
  none: 'Within range',
};

export function flagMeaning(flag: unknown): FlagMeaning {
  const raw = String(flag ?? '').trim();
  if (!raw) return 'none';
  const upper = raw.toUpperCase();
  // ASTM's result-abnormality field is filled in on EVERY result, and on a
  // normal one it says so: N. Colouring that red turns a clean full blood
  // count into a page of alarms, which is how a report stops being read.
  if (upper === 'N' || upper === 'NORM' || upper === 'NORMAL' || upper === 'NR') return 'none';
  if (upper === 'HH' || upper === 'LL' || upper === '!' || upper === '++' || upper === '--') return 'critical';
  if (upper === 'H' || raw === '+' || upper === 'HI' || upper === 'HIGH' || raw === '>') return 'high';
  if (upper === 'L' || raw === '-' || upper === 'LO' || upper === 'LOW' || raw === '<') return 'low';
  return 'abnormal';
}

/**
 * A limit, or nothing at all.
 *
 * `Number(null)` is 0, and 0 is a perfectly finite number — so a parameter
 * with no upper limit on file was read as having an upper limit of zero, and
 * every value above zero was therefore above range. Nothing showed it while
 * the printed flag came from the analyser; the moment the flag was derived
 * from the range instead, every unranged parameter on the report would have
 * been marked high. An absent limit has to be absent, not zero.
 */
function limit(value: unknown): number | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * Is this value outside the range the laboratory holds for it?
 *
 * This decides the flag the report prints, so that the flag and the range
 * beside it can never contradict each other. Where the laboratory holds no
 * range, it returns null and the report says nothing — an honest blank rather
 * than a judgement nothing made.
 */
export function outsideRange(value: unknown, lower: unknown, upper: unknown): 'high' | 'low' | null {
  /*
   * A result with no digits in it is not a number, and must not be compared
   * as one. "****" and "ERROR" strip to an empty string, which Number() reads
   * as zero — and zero is below every lower limit, so an analyser's error
   * marker was being reported as a low result.
   */
  const v = limit(String(value ?? '').replace(/[^\d.+-]/g, ''));
  if (v === null) return null;
  const lo = limit(lower);
  const hi = limit(upper);
  if (hi !== null && v > hi) return 'high';
  if (lo !== null && v < lo) return 'low';
  return null;
}

/* ============================================================================
   Reference ranges
   ----------------------------------------------------------------------------
   A range is the laboratory's clinical decision. Nothing here invents one: a
   parameter with none on file prints a dash, because a number somebody might
   trust is worse than an honest blank.

   What this does decide is WHICH of the laboratory's ranges applies, when it
   has set several — and on a full blood count it usually has, because a
   newborn's haematocrit and a grown man's are different numbers.
   ========================================================================= */
export const RANGE_SEXES = ['any', 'male', 'female'] as const;
export type RangeSex = (typeof RANGE_SEXES)[number];

export const RANGE_SEX_LABELS: Record<RangeSex, string> = {
  any: 'Any',
  male: 'Male',
  female: 'Female',
};

export const AGE_UNITS = [
  { key: 'days', label: 'days', days: 1 },
  { key: 'weeks', label: 'weeks', days: 7 },
  { key: 'months', label: 'months', days: 30.4375 },
  { key: 'years', label: 'years', days: 365.25 },
] as const;
export type AgeUnit = (typeof AGE_UNITS)[number]['key'];

export function ageToDays(value: number | null | undefined, unit: AgeUnit): number | null {
  if (value == null || !Number.isFinite(Number(value))) return null;
  const found = AGE_UNITS.find(entry => entry.key === unit) ?? AGE_UNITS[3];
  return Math.round(Number(value) * found.days);
}

/** `0–56` days reads as `birth – 8 weeks`, which is how a laboratory says it. */
export function describeAgeBand(minDays: number | null, maxDays: number | null): string {
  if (minDays == null && maxDays == null) return 'Any age';
  const say = (days: number) => {
    if (days < 14) return `${days} day${days === 1 ? '' : 's'}`;
    if (days < 60) return `${Math.round(days / 7)} weeks`;
    if (days < 730) return `${Math.round(days / 30.4375)} months`;
    return `${Math.round(days / 365.25)} years`;
  };
  if (minDays == null) return `under ${say(maxDays as number)}`;
  if (maxDays == null) return `${say(minDays)} and over`;
  return `${say(minDays)} – ${say(maxDays)}`;
}

export interface ReferenceRange {
  id?: number;
  analyte: string;
  sex: RangeSex;
  ageMinDays: number | null;
  ageMaxDays: number | null;
  ageLabel: string | null;
  low: string | null;
  high: string | null;
  textValue: string | null;
  unit: string | null;
  source: string | null;
  note: string | null;
  isActive?: boolean;
  /** The analyser it was set for, by profile. Null applies to every analyser. */
  analyser?: string | null;
  /** Came with the system, and not yet changed by the laboratory. */
  shipped?: boolean;
}

/** Whole days between a birth date and the day the sample was run. */
export function ageInDays(birthDate: string | null | undefined, on: string | null | undefined): number | null {
  if (!birthDate) return null;
  const born = Date.parse(`${String(birthDate).slice(0, 10)}T00:00:00Z`);
  const at = on ? Date.parse(`${String(on).replace(' ', 'T').slice(0, 19)}Z`) : Date.now();
  if (!Number.isFinite(born) || !Number.isFinite(at) || at < born) return null;
  return Math.floor((at - born) / 86_400_000);
}

/**
 * Which of the laboratory's ranges applies to this result.
 *
 * The most specific wins: a range set for this sex beats one set for anybody,
 * and a narrow age band beats a wide one. A range whose band excludes the
 * patient is not used at all — a range that does not apply is not a fallback,
 * it is the wrong answer.
 *
 * Where the patient's age or sex is unknown — the transmission carried none —
 * only ranges that ask for neither are eligible, for the same reason.
 *
 * What the laboratory set comes before what the system shipped, and within
 * each, a range for the analyser that produced the result comes before one for
 * any analyser. A range for another analyser is never used.
 */
export function pickRange(
  ranges: ReferenceRange[],
  patient: { sex?: string | null; ageDays?: number | null },
  analyser?: string | null,
): ReferenceRange | null {
  const eligible = ranges.filter(range => !range.analyser || range.analyser === analyser);
  for (const shipped of [false, true]) {
    for (const named of [true, false]) {
      const found = bestFit(eligible.filter(range => Boolean(range.shipped) === shipped && Boolean(range.analyser) === named), patient);
      if (found) return found;
    }
  }
  return null;
}

function bestFit(
  ranges: ReferenceRange[],
  patient: { sex?: string | null; ageDays?: number | null },
): ReferenceRange | null {
  const sex = String(patient.sex ?? '').trim().toLowerCase().startsWith('m') ? 'male'
    : String(patient.sex ?? '').trim().toLowerCase().startsWith('f') ? 'female' : null;
  const age = patient.ageDays ?? null;

  let best: { range: ReferenceRange; score: number } | null = null;
  for (const range of ranges) {
    if (range.isActive === false) continue;

    let score = 0;
    if (range.sex !== 'any') {
      if (!sex || range.sex !== sex) continue;
      score += 10;
    }
    const banded = range.ageMinDays != null || range.ageMaxDays != null;
    if (banded) {
      if (age == null) continue;
      if (range.ageMinDays != null && age < range.ageMinDays) continue;
      if (range.ageMaxDays != null && age > range.ageMaxDays) continue;
      // A narrower band is a more deliberate decision than a wide one.
      const width = (range.ageMaxDays ?? 40_000) - (range.ageMinDays ?? 0);
      score += 20 + Math.max(0, 20 - Math.round(width / 2_000));
    }
    if (!best || score > best.score) best = { range, score };
  }
  return best?.range ?? null;
}

/** The export formats offered beside the on-screen report. */
export const REPORT_FORMATS = ['pdf', 'docx', 'xlsx'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export const REPORT_FORMAT_LABELS: Record<ReportFormat, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
};
