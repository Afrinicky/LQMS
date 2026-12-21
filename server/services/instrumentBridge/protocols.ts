/**
 * What analysers actually say, and how to answer them.
 *
 * Two protocols cover every instrument in this laboratory and most others:
 * ASTM E1394 for the haematology and chemistry analysers, HL7 v2 over MLLP for
 * the newer Mindray. Both are byte-level protocols with framing and
 * handshaking, which is why "just open a socket and read" produces a stream of
 * half-messages and an analyser that eventually gives up and shows a
 * communication error on its own screen.
 *
 * The parsers here are deliberately forgiving about CONTENT and strict about
 * FRAMING. An analyser that sends a field the standard does not mention should
 * still have its results read; an analyser whose checksum does not match should
 * not, because that is a corrupted line and a corrupted haemoglobin is worse
 * than a missing one.
 *
 * Nothing in this file touches the network. It turns bytes into records and
 * records into bytes, which makes it testable without an analyser in the room —
 * and the test script does exactly that.
 */

/* ============================================================================
   ASTM E1394 control characters
   ========================================================================= */
export const ENQ = 0x05;   // "may I speak"
export const ACK = 0x06;   // "go ahead" / "got that"
export const NAK = 0x15;   // "say that again"
export const EOT = 0x04;   // "I have finished"
export const STX = 0x02;   // start of frame
export const ETX = 0x03;   // end of a final frame
export const ETB = 0x17;   // end of an intermediate frame
export const CR = 0x0d;
export const LF = 0x0a;

/* HL7 MLLP */
export const VT = 0x0b;    // start block
export const FS = 0x1c;    // end block

export interface AstmResult {
  /** The analyser's own mnemonic, before mapping. */
  code: string;
  value: string;
  unit: string | null;
  flag: string | null;
  completedAt: string | null;
  /**
   * The reference range the analyser itself transmitted, verbatim.
   *
   * Every analyser here sends one and this system used to throw it away. It
   * matters in exactly one situation, and it is a common one: a transmission
   * that carried no date of birth. The laboratory's own intervals are banded
   * by age, so none of them can be applied to a patient whose age nobody
   * knows — and the analyser's range, whatever population it was set for, is
   * then the only range anybody has.
   */
  referenceRange?: string | null;
  /**
   * A second unit the analyser says this reading can be expressed in, and the
   * number to multiply by to get there.
   *
   * Only an analyser that states both is believed. Creatinine in mg/dL and in
   * umol/L measure different kinds of thing, so no general rule can convert
   * between them — it needs the molar mass, and a wrong one gives a number
   * that looks entirely reasonable. The BT1500 publishes the factor it uses
   * (88.4 for creatinine, 0.1665 for urea), which is the analyser's own
   * arithmetic rather than anybody's guess.
   */
  altUnit?: string | null;
  altFactor?: number | null;
}

export interface AnalyserMessage {
  sampleId: string | null;
  /** The control lot or level, when the analyser names one separately. */
  lotNumber: string | null;
  instrument: string | null;
  runAt: string | null;
  results: AstmResult[];
  /**
   * The analyser said, in the protocol's own words, that this run is a control.
   *
   * ASTM has a field for exactly this — the order record's action code, 'Q',
   * meaning "treat this specimen as a quality control specimen" — and HL7 has
   * the same thing in OBR-11. When an analyser fills it in, no pattern needs to
   * be configured and no identifier needs to look like anything in particular.
   * `null` means the analyser said nothing either way, which is the usual case
   * and is where the identifier patterns take over.
   */
  controlHint: boolean | null;
  /** Everything received, verbatim, for the audit trail and for mapping later. */
  raw: string;
  /**
   * What the message's own check digits said, where the protocol carries any.
   *
   * Only the BT1500 fills this in today. It is a note rather than a verdict
   * because a result is not discarded over it — see the BT1500 section for why.
   */
  checksumNote?: string | null;
}

function blankMessage(instrument: string | null, raw: string): AnalyserMessage {
  return { sampleId: null, lotNumber: null, instrument, runAt: null, results: [], controlHint: null, raw };
}

/* ============================================================================
   ASTM: the checksum
   ----------------------------------------------------------------------------
   The sum of every byte after STX up to and including ETX/ETB, modulo 256, as
   two uppercase hex digits.
   ========================================================================= */
export function astmChecksum(bytes: Buffer): string {
  let sum = 0;
  for (const b of bytes) sum = (sum + b) & 0xff;
  return sum.toString(16).toUpperCase().padStart(2, '0');
}

/**
 * Pull the record text out of one ASTM frame.
 *
 * A frame is  STX <fn> <text> ETX|ETB <c1><c2> CR LF. The checksum is verified
 * when it is present and well-formed; a frame that fails it is rejected, which
 * makes the caller send NAK and the analyser repeat it. That repeat is the
 * whole point of the protocol and the reason a bad reading never lands.
 */
export function readAstmFrame(frame: Buffer): { text: string; frameNumber: number; ok: boolean; intermediate: boolean } {
  // frame arrives without STX, ending at the checksum + CRLF
  let end = frame.length;
  let intermediate = false;
  let terminatorAt = -1;
  for (let i = 0; i < frame.length; i++) {
    if (frame[i] === ETX || frame[i] === ETB) { terminatorAt = i; intermediate = frame[i] === ETB; break; }
  }
  if (terminatorAt === -1) {
    // No terminator: take what is there rather than losing the record. Some
    // analysers in the field omit it on the last frame.
    return { text: frame.toString('latin1').replace(/[\r\n]+$/, '').slice(1), frameNumber: frame[0] - 0x30, ok: true, intermediate: false };
  }

  const checksumBytes = frame.subarray(terminatorAt + 1, terminatorAt + 3).toString('latin1').trim();
  const computed = astmChecksum(frame.subarray(0, terminatorAt + 1));
  const ok = checksumBytes.length < 2 || checksumBytes.toUpperCase() === computed;
  end = terminatorAt;

  const body = frame.subarray(0, end).toString('latin1');
  const frameNumber = Number(body[0]);
  return { text: body.slice(1), frameNumber: Number.isFinite(frameNumber) ? frameNumber : 0, ok, intermediate };
}

/** Build one ASTM frame the way an analyser expects to receive it. */
export function buildAstmFrame(frameNumber: number, text: string, intermediate = false): Buffer {
  const terminator = intermediate ? ETB : ETX;
  const body = Buffer.from(`${frameNumber % 8}${text}`, 'latin1');
  const withTerminator = Buffer.concat([body, Buffer.from([terminator])]);
  const checksum = astmChecksum(withTerminator);
  return Buffer.concat([
    Buffer.from([STX]), withTerminator, Buffer.from(`${checksum}\r\n`, 'latin1'),
  ]);
}

/* ============================================================================
   Transport noise, and getting rid of it
   ----------------------------------------------------------------------------
   THIS IS THE PART THAT WAS MISSING, and it is why a laboratory could watch a
   result leave the analyser, watch the middleware acknowledge it, and find
   nothing in SECHLIMS.

   Over a socket the framer below strips the protocol's envelope as it reads,
   so what reaches the parser is clean. But a message read from a FILE — the
   LHIMS client's append log, an analyser's own export — has never been through
   a framer. Whatever the client wrote is what is there, and a client that
   writes down what it received writes down the envelope too:

       <ENQ><STX>1H|\^&|||XN-550^…|||E1394-97<ETX>DC<CR><LF>
            <STX>2P|1||||^^|||U|…<ETX>2D<CR><LF>
            <STX>4O|1||^^ CTRL-2609003058^M|…<ETX>0F<CR><LF>
            …
            <STX>2L|1|N<ETX>07<CR><LF><EOT>

   Every record carries a start-of-text byte, a single-digit frame number, an
   end-of-text byte and a two-character checksum. A parser looking for a record
   whose first field is `H` finds `<STX>1H` and recognises nothing; a splitter
   looking for the terminator record `L|` finds `<STX>2L|` and never sees the
   end of the transmission. So every byte is held back waiting for an end that
   has already gone past, the held text eventually grows past the size cap, and
   it is discarded. Nothing arrives, nothing errors, and the screen quite
   correctly says "nothing has ever arrived on this link".

   Taking the envelope off first makes all of it work, and makes it work for
   any client: one that writes the raw bytes, one that writes the records with
   the frame numbers left on, one that writes clean records, and one that
   writes a mixture because it was restarted half way through a transmission.
   Nothing here assumes LHIMS.
   ========================================================================= */

/** One record lifted out of a capture, and where it ended in the source. */
interface RawRecord { text: string; end: number }

const FRAME_NUMBER = /^[0-7](?=[A-Za-z]\|)/;

/** Transport bytes that are not part of any record. */
function isNoise(code: number): boolean {
  return code === ENQ || code === ACK || code === NAK || code === EOT
    || code === CR || code === LF || code === 0x00 || code === 0x1a;
}

/**
 * Strip one record's envelope: the frame number in front, the terminator and
 * checksum behind.
 */
function bareRecord(text: string): string {
  let body = text;
  const terminator = body.search(/[\x03\x17]/);
  if (terminator >= 0) body = body.slice(0, terminator);
  return body.replace(FRAME_NUMBER, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim();
}

/**
 * Turn captured bytes into the records they contain.
 *
 * Framed records are read frame by frame; unframed ones are read line by line;
 * a capture holding both is read correctly because the decision is made per
 * record rather than once for the whole text.
 *
 * `end` on the last record is what lets a caller hold back a capture it caught
 * mid-append: everything after it is an incomplete record and belongs to the
 * next read, not to this one. Without that, half a transmission parses as a
 * whole one and a result lands with half its parameters missing.
 */
export function readRecords(source: string, options: { final?: boolean } = {}): { records: RawRecord[]; consumed: number } {
  const records: RawRecord[] = [];
  let i = 0;
  let consumed = 0;

  while (i < source.length) {
    const code = source.charCodeAt(i);

    if (isNoise(code)) { i++; consumed = i; continue; }

    if (code === STX) {
      let terminator = -1;
      for (let j = i + 1; j < source.length; j++) {
        const c = source.charCodeAt(j);
        if (c === ETX || c === ETB) { terminator = j; break; }
        // A start-of-text inside a frame means the previous one was never
        // finished — a client that was restarted mid-transmission. Give up on
        // the broken frame rather than swallowing the good one behind it.
        if (c === STX) break;
      }
      if (terminator === -1) {
        if (!options.final) break;   // the rest of it has not been written yet
        const text = bareRecord(source.slice(i + 1));
        if (text) records.push({ text, end: source.length });
        i = consumed = source.length;
        continue;
      }
      // The two checksum characters sit after the terminator. Wait for them,
      // because a frame cut between the terminator and its checksum is a frame
      // that has not finished arriving.
      if (terminator + 3 > source.length && !options.final) break;
      let end = Math.min(terminator + 3, source.length);
      while (end < source.length && (source.charCodeAt(end) === CR || source.charCodeAt(end) === LF)) end++;
      const text = bareRecord(source.slice(i + 1, terminator));
      if (text) records.push({ text, end });
      i = consumed = end;
      continue;
    }

    // An unframed record, ending at the next line break — or at a start-of-text
    // byte, for a client that writes some records framed and some not.
    let stop = source.length;
    for (let j = i; j < source.length; j++) {
      const c = source.charCodeAt(j);
      if (c === CR || c === LF || c === STX) { stop = j; break; }
    }
    const terminated = stop < source.length;
    if (!terminated && !options.final) break;    // still being written
    let end = stop;
    while (end < source.length && (source.charCodeAt(end) === CR || source.charCodeAt(end) === LF)) end++;
    const text = bareRecord(source.slice(i, stop));
    if (text) records.push({ text, end });
    i = consumed = end;
  }

  return { records, consumed };
}

/**
 * The same capture as clean text, for anything that only wants to read it.
 *
 * Used by the parsers, by protocol detection and by the "try a message"
 * screen, so a transmission pasted straight out of a client's log is
 * understood exactly as one read from the file would be.
 */
export function cleanTransmission(source: string): string {
  if (!source) return '';
  return readRecords(source, { final: true }).records.map(r => r.text).join('\r\n');
}

/**
 * Strip HL7's own envelope — the MLLP block characters a client writes down
 * along with the message.
 */
export function cleanHl7(source: string): string {
  return String(source ?? '').replace(/[\x0b\x1c]/g, '');
}

/* ============================================================================
   Working out what an analyser speaks
   ----------------------------------------------------------------------------
   A laboratory connecting an analyser knows its make and its port. It does not
   necessarily know whether the thing it is about to plug in talks ASTM or HL7,
   and getting that one dropdown wrong produces a link that receives messages
   and understands none of them — which looks exactly like a link that receives
   nothing.

   So the protocol can be left as "work it out", and this is what works it out:
   the shape of the records, not the make of the machine. An analyser nobody
   has ever heard of is read correctly on its first message.
   ========================================================================= */
export function detectProtocol(source: string): 'astm' | 'hl7' | 'delimited' | 'bt1500' | 'bt1500_file' | null {
  const text = String(source ?? '');
  if (!text.trim()) return null;
  if (/(^|[\r\n\x0b])\s*MSH\s*[|^]/.test(text)) return 'hl7';
  const clean = cleanTransmission(text);
  // An ASTM record is a single letter, a pipe, and a sequence number.
  if (/(^|[\r\n])[HPOQRCLMS]\|/.test(clean)) return 'astm';
  /*
   * The BT1500 is asked before delimited text, and asked by PARSING rather
   * than by pattern. Its reports carry no delimiter at all, so a loose regex
   * would either miss them or claim half the plain-text formats in the world.
   * Reading the columns and seeing the declared count account for every
   * character is a test nothing else passes by accident.
   */
  /*
   * The export file before the serial dialogue, and both before plain
   * delimited text: it is twenty-four fields with a date in the fifth, which
   * is a far more specific thing than "contains a separator".
   */
  if (looksLikeBt1500Export(text)) return 'bt1500_file';
  if (looksLikeBt1500(text)) return 'bt1500';
  if (/[,;\t]/.test(clean) || /^[^\r\n]+\s*[:=]\s*\S/m.test(clean)) return 'delimited';
  return null;
}

/**
 * The protocol to actually use for this text.
 *
 * `auto` asks; anything else is honoured as configured, because a laboratory
 * that has said what the analyser speaks should not be second-guessed on every
 * message. The one exception is handled by the caller: a configured protocol
 * that yields nothing is worth re-reading as what the message actually looks
 * like, rather than recording a message nobody can see inside.
 */
export function effectiveProtocol(configured: string | null | undefined, text: string): string {
  const set = String(configured ?? '').trim().toLowerCase();
  if (set && set !== 'auto') return set;
  return detectProtocol(text) ?? 'astm';
}

/* ============================================================================
   ASTM: records into a message
   ----------------------------------------------------------------------------
   H = header (the instrument), P = patient, O = order (the sample), R = result,
   C = comment, L = terminator. Fields are | separated, components ^ separated,
   repeats \ separated. Field 1 is the record type, so the array index and the
   standard's field numbers are off by one — which is the single most common
   source of a wrong column, so it is stated here once and honoured throughout:
   `field(record, n)` uses the STANDARD's numbering.
   ========================================================================= */
function field(record: string[], n: number): string {
  return (record[n - 1] ?? '').trim();
}

function component(value: string, n: number): string {
  return (value.split('^')[n - 1] ?? '').trim();
}

/**
 * The first component of a field that actually says something.
 *
 * ASTM's specimen identifier is a composite, and where in it the analyser puts
 * the number is a vendor decision: Sysmex sends `^^ CTRL-2609003058^M` — rack
 * and position empty, the identifier third — while others fill the first
 * component and leave the rest. Taking component 1 and falling back to the
 * WHOLE field, as this did, produced the sample identifier
 * `^^ CTRL-2609003058^M`: not what the analyser meant, not what matches a
 * control material, and not something anybody can search for.
 */
function identifier(value: string): string {
  const parts = String(value ?? '').split('^').map(p => p.trim()).filter(Boolean);
  if (parts.length) return parts[0];
  return String(value ?? '').trim();
}

/**
 * The analyser's own mnemonic for a parameter, out of the universal test ID.
 *
 * ASTM gives field 3 of a result record four components — the test id, its
 * name, its type, and the manufacturer's own code — and vendors use them as
 * they please. Most haematology analysers leave the first three empty and put
 * the mnemonic last: `^^^WBC`. A Sysmex XN does not. It writes `^^^^WBC^1`,
 * with a numeric sub-identifier after the mnemonic, and some clients write the
 * repeat delimiter around it as well: `^^^^\WBC\1`.
 *
 * Taking the last component, as this did, therefore read every parameter of a
 * Sysmex XbarM transmission as `1`. Sixteen parameters arrived, sixteen were
 * stored, and the control screen filled in none of them and reported that the
 * analyser had sent "1", which this control does not measure — perfectly
 * accurately, and uselessly.
 *
 * So the mnemonic is the last component that actually contains a LETTER, with
 * a preference for one carrying no spaces, since a component with spaces in it
 * is a test NAME and the one beside it is the code. A test id that is genuinely
 * numeric all the way through keeps the old answer, because then the number is
 * all there is.
 */
/**
 * The value SECHLIMS reads nothing into.
 *
 * The HumaStar writes a scheduled-but-unmeasured test out with the sentinel
 * -99000000000 and a completion date of 00010101000000. It is not a result and
 * must never be filed as one; a number that absurd would also sail through
 * every range check as "critically low".
 */
const NOT_MEASURED = /^-9{2}0{9}$/;

/** Does this field carry a reading, as opposed to a code, a flag or a date? */
function looksLikeAReading(value: string): boolean {
  const raw = String(value ?? '').trim();
  if (!raw || NOT_MEASURED.test(raw)) return false;
  // A lone number, or one decorated the way analysers decorate them: < 0.5,
  // 12.4 H, *8.9. A date stamp is 12 or 14 digits and is not one of these.
  if (/^\d{12,14}$/.test(raw)) return false;
  return /^[<>]?\s*-?\d+(\.\d+)?\s*[A-Za-z*]{0,3}$/.test(raw);
}

/**
 * Where this analyser put the reading.
 *
 * ASTM says R-4, and almost every analyser agrees. The HumaStar's own manual
 * says R-4 in its field table and then shows R-9 in both of its worked
 * examples, which is not a question a reader can settle — so it is not
 * guessed at. R-4 is taken whenever it carries a reading. Otherwise the fields
 * that have no business holding a number at all (R-8 to R-12: abnormality
 * testing, result status, operator, start time) are looked at, and a reading
 * is taken from there only when exactly ONE of them could be it.
 *
 * R-5 to R-7 are never considered however empty R-4 is: the unit, the
 * reference range and the flag are full of numbers that are not the result,
 * and "0.0 to 2.5" recorded as a haemoglobin is the fault this whole module
 * exists to prevent.
 */
function readingFrom(record: string[]): { value: string; from: number } | null {
  const direct = field(record, 4);
  if (looksLikeAReading(direct)) return { value: direct, from: 4 };
  // A qualitative result — POSITIVE, REACTIVE — is a reading too, and only
  // ever appears where the standard puts it.
  if (direct && !NOT_MEASURED.test(direct) && /[A-Za-z]{4,}/.test(direct)) return { value: direct, from: 4 };

  const strays: Array<{ value: string; from: number }> = [];
  for (let n = 8; n <= 12; n++) {
    const candidate = field(record, n);
    if (looksLikeAReading(candidate)) strays.push({ value: candidate, from: n });
  }
  return strays.length === 1 ? strays[0] : null;
}

export function testCode(universalTestId: string): string {
  const raw = String(universalTestId ?? '').trim();
  // Both ASTM separators: components are ^, repeats are \.
  const parts = raw.split(/[\^\\]/).map(p => p.trim()).filter(Boolean);
  if (!parts.length) return raw;
  const named = parts.filter(p => /[A-Za-z]/.test(p));
  if (!named.length) return parts[parts.length - 1];
  const tight = named.filter(p => !/\s/.test(p));
  const chosen = tight.length ? tight : named;
  return chosen[chosen.length - 1];
}

/**
 * Did the analyser itself say "this is a control"?
 *
 * ASTM's order record has a field for it — the action code, 'Q', meaning treat
 * this specimen as a quality control specimen. An analyser that fills it in
 * has told us plainly, and no pattern, identifier or configuration is needed.
 * Nothing is inferred here: only an explicit Q counts.
 */
function astmSaysControl(record: string[]): boolean {
  const action = field(record, 12).toUpperCase() || field(record, 11).toUpperCase();
  return action === 'Q' || action === 'QC';
}

/** ASTM timestamps are YYYYMMDDHHMMSS, sometimes truncated. */
export function astmTime(value: string | null | undefined): string | null {
  const raw = String(value ?? '').replace(/\D/g, '');
  if (raw.length < 8) return null;
  const [y, m, d] = [raw.slice(0, 4), raw.slice(4, 6), raw.slice(6, 8)];
  /*
   * "No time" written as a date.
   *
   * A HumaStar stamps a calculated parameter — LDL, VLDL, a ratio — with
   * 00010101000000, the zero of the .NET calendar, because the analyser never
   * measured it: it worked it out from the ones it did. The value is real and
   * must be kept. The date is not a date, and carried through it becomes a
   * result performed in the year 1, which sorts before every real result,
   * escapes every date filter the laboratory applies, and can become the whole
   * message's run time when a calculated parameter happens to come first.
   *
   * An empty field already means "not stated", so this is said the same way.
   */
  if (Number(y) < 1900) return null;
  const time = raw.length >= 14 ? `${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}`
    : raw.length >= 12 ? `${raw.slice(8, 10)}:${raw.slice(10, 12)}:00`
    : '00:00:00';
  return `${y}-${m}-${d}T${time}`;
}

/**
 * Turn a complete ASTM transmission into the messages it carries.
 *
 * One transmission can hold several samples — an analyser that has been running
 * while the link was down sends its backlog in one go — so this returns a list,
 * and each O record starts a new one.
 */
export function parseAstm(text: string): AnalyserMessage[] {
  // Whatever envelope the capture carried comes off first. Over a socket the
  // framer has already done this; from a file it has not, and that difference
  // is what made a transmission read from a client's log unreadable.
  const lines = cleanTransmission(text).split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  const messages: AnalyserMessage[] = [];
  let current: AnalyserMessage | null = null;
  let instrument: string | null = null;

  const push = () => {
    if (current && (current.sampleId || current.results.length)) {
      // Many analysers leave the order record's timestamps empty and stamp each
      // result instead. Taking the first stamped result is the difference
      // between a control run that lands on the right day and one that lands on
      // whatever day it happened to be read.
      if (!current.runAt) current.runAt = current.results.find(r => r.completedAt)?.completedAt ?? null;
      messages.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    const record = line.split('|');
    const type = (record[0] ?? '').replace(/^\d+/, '').toUpperCase();

    if (type === 'H') {
      // Field 5 is the sender: "XN-550^..." or "Sysmex^XN^..."
      const sender = field(record, 5);
      instrument = component(sender, 1) || sender || null;
      continue;
    }

    if (type === 'O') {
      // Field 3 is the specimen ID the laboratory gave it; field 4 is the
      // instrument's own. A control usually names itself in one or the other,
      // and either may be a composite with the identifier buried in it.
      const specimen = identifier(field(record, 3)) || identifier(field(record, 4));

      /*
       * One order is not always one sample.
       *
       * Most analysers put the specimen identifier on every order record, so
       * each O begins a new sample and starting one here is right. A chemistry
       * analyser that runs ten tests on one tube writes ONE patient record and
       * ten order records, with the identifier on the patient record and the
       * order records carrying only the method name — the HumaStar does
       * exactly this. Starting a new sample on each of those would file ten
       * single-parameter results where the laboratory ran one panel, and no
       * control would ever match a control material.
       *
       * So a new sample begins when the order names one, and otherwise the
       * order joins the sample already open.
       */
      const runAt = astmTime(field(record, 23) || field(record, 22) || null);
      const hint = astmSaysControl(record) ? true : null;

      if (current && !current.results.length) {
        // The sample is open and nothing has been reported for it yet — a
        // patient record opened it a moment ago, or this is the first order on
        // it. The order fills in what it knows rather than starting a second
        // sample that would never carry a result.
        if (specimen) current.sampleId = specimen;
        if (runAt && !current.runAt) current.runAt = runAt;
        if (hint !== null && current.controlHint === null) current.controlHint = hint;
      } else if (specimen || !current) {
        push();
        current = { ...blankMessage(instrument, text), sampleId: specimen || null, runAt, controlHint: hint };
      } else if (hint !== null && current.controlHint === null) {
        // Another order on the sample already being reported.
        current.controlHint = hint;
      }
      continue;
    }

    if (type === 'P') {
      /*
       * The patient record carries the sample identifier when the order
       * records do not. The HumaStar's manual is explicit about it: its
       * Laboratory ID field is the "default unique sample ID, for the order
       * records (used when Order SampleID is not defined)". Its Sex field is
       * used for the sample type, and reads "Control" for a control request.
       */
      const laboratoryId = identifier(field(record, 4)) || identifier(field(record, 3));
      const name = field(record, 6);
      const hint = /^control$/i.test(field(record, 9)) ? true : null;

      if (current && !current.results.length) {
        // A patient record that follows the order it belongs to, which is the
        // other order analysers write these two records in. It adds what the
        // order did not say and overrules nothing.
        if (!current.sampleId) current.sampleId = laboratoryId || identifier(name) || null;
        if (hint !== null && current.controlHint === null) current.controlHint = hint;
      } else {
        push();
        current = {
          ...blankMessage(instrument, text),
          sampleId: laboratoryId || identifier(name) || null,
          controlHint: hint,
        };
      }
      continue;
    }

    if (type === 'R') {
      if (!current) current = blankMessage(instrument, text);
      // Field 3 is the universal test ID, and which component holds the
      // mnemonic is a vendor decision. See `testCode`.
      // A HumaStar leaves R-3 empty and writes the method name in R-4, so the
      // name is looked for in the next field when the standard one is bare.
      const code = testCode(field(record, 3)) || testCode(field(record, 4));
      if (!code) continue;
      const reading = readingFrom(record);
      /*
       * No reading, or more than one field that could be it: the parameter is
       * recorded with no value rather than with a number out of the wrong
       * column. A scheduled test the analyser never ran reaches here too, and
       * is the commonest reason for an empty one.
       */
      const value = reading ? (component(reading.value, 1) || reading.value) : '';
      current.results.push({
        code,
        value,
        unit: field(record, 5) || null,
        flag: field(record, 7) || null,
        completedAt: astmTime(field(record, 13) || null),
        // R-6 in the standard's numbering: the reference ranges field.
        referenceRange: field(record, 6) || null,
      });
      continue;
    }

    if (type === 'C') {
      // Comments sometimes carry the control lot: "QC LOT 12345".
      const comment = field(record, 4);
      const lot = comment.match(/lot[\s:]*([A-Za-z0-9-]+)/i);
      if (current && lot && !current.lotNumber) current.lotNumber = lot[1];
      continue;
    }

    if (type === 'Q') {
      // A query record: the analyser asking for a worklist, not sending one.
      // Nothing to record, and nothing to mistake for a result.
      continue;
    }

    if (type === 'L') { push(); continue; }
  }

  push();
  return messages;
}

/* ============================================================================
   HL7 v2 ORU^R01
   ========================================================================= */

/** HL7 timestamps are YYYYMMDDHHMMSS[.S][+/-ZZZZ]. */
export function hl7Time(value: string | null | undefined): string | null {
  return astmTime(String(value ?? '').split(/[.+-]/)[0]);
}

export function parseHl7(text: string): AnalyserMessage[] {
  // The MLLP block characters come off first, for the same reason the ASTM
  // envelope does: a message read from a file still has them on it.
  const lines = cleanHl7(text).split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  const messages: AnalyserMessage[] = [];
  let current: AnalyserMessage | null = null;
  let instrument: string | null = null;
  let sending: string | null = null;

  const push = () => {
    if (current && (current.sampleId || current.results.length)) {
      if (!current.runAt) current.runAt = current.results.find(r => r.completedAt)?.completedAt ?? null;
      messages.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    const record = line.split('|');
    const type = (record[0] ?? '').toUpperCase();

    if (type === 'MSH') {
      // MSH is off by one from every other segment: the field separator itself
      // occupies position 1, so MSH-3 is record[2], not record[3].
      sending = (record[2] ?? '').split('^')[0] || null;
      instrument = (record[3] ?? '').split('^')[0] || sending;
      continue;
    }

    if (type === 'OBR') {
      push();
      const specimen = (record[3] ?? '').trim() || (record[2] ?? '').trim();
      // OBR-11, the specimen action code. 'Q' is HL7's way of saying the same
      // thing ASTM's order record says: treat this as quality control.
      const action = (record[11] ?? '').trim().toUpperCase();
      current = {
        ...blankMessage(instrument, text),
        sampleId: identifier(specimen) || null,
        runAt: hl7Time(record[7] ?? record[6] ?? null),
        controlHint: (action === 'Q' || action === 'QC') ? true : null,
      };
      continue;
    }

    if (type === 'OBX') {
      if (!current) current = blankMessage(instrument, text);
      // OBX-3 is the identifier, OBX-5 the value, OBX-6 the unit, OBX-8 flags.
      const identifier = (record[3] ?? '').trim();
      const parts = identifier.split('^').map(p => p.trim()).filter(Boolean);
      const code = parts.length > 1 ? parts[1] : parts[0] ?? '';
      const value = (record[5] ?? '').trim();
      if (!code) continue;
      current.results.push({
        code,
        value: value.split('^')[0] || value,
        unit: (record[6] ?? '').trim() || null,
        flag: (record[8] ?? '').trim() || null,
        completedAt: hl7Time(record[14] ?? null),
        // OBX-7, "References Range".
        referenceRange: (record[7] ?? '').trim() || null,
      });
      continue;
    }

    if (type === 'SPM') {
      // The specimen segment carries the sample id on newer analysers.
      const specimen = (record[2] ?? '').trim();
      if (current && !current.sampleId && specimen) current.sampleId = identifier(specimen) || null;
      continue;
    }

    if (type === 'INV' || type === 'NTE') {
      // An inventory segment names the control material and its lot outright;
      // a note sometimes carries the lot in prose. Either beats guessing.
      const joined = record.slice(1).join('|');
      const lot = joined.match(/lot[\s:#]*([A-Za-z0-9][A-Za-z0-9._-]{2,})/i);
      if (current && lot && !current.lotNumber) current.lotNumber = lot[1];
      if (current && type === 'INV' && current.controlHint === null) current.controlHint = true;
      continue;
    }
  }

  push();
  return messages;
}

/**
 * What an analyser told us about itself in its MSH.
 *
 * Read with the separators the message itself declares rather than assumed to
 * be pipes and carets, and read defensively: an analyser whose MSH is a field
 * short — and several are — would otherwise have its processing ID echoed back
 * as its message control id, which is an acknowledgement of a message it never
 * sent.
 */
export interface Hl7Header {
  separator: string;
  encoding: string;
  sendingApp: string;
  sendingFacility: string;
  trigger: string;
  controlId: string;
  /** MSH-11. P for a patient result, Q for a control run, on the machines that distinguish them. */
  processingId: string;
  version: string;
}

/** Does this field read like a message type — ORU^R01, ADT^A01, ACK? */
function looksLikeMessageType(field: string): boolean {
  return /^[A-Z]{3}(\^[A-Z0-9]+)*$/.test(String(field ?? '').trim());
}

export function readHl7Header(message: string): Hl7Header {
  const msh = String(message ?? '').split(/[\r\n]+/).find(line => line.trim().startsWith('MSH')) ?? '';
  const separator = msh.charAt(3) || '|';
  const fields = msh.split(separator);
  const at = (index: number) => String(fields[index] ?? '').trim();

  /*
   * MSH-9 belongs at index 8 and MSH-10 at index 9. Where it is not there —
   * an analyser that omits a field, or a log that lost one — the message type
   * is found by its shape and the control id is the field after it, because an
   * acknowledgement carrying the wrong control id is worse than none at all:
   * the analyser reads it, sees a reply to some other message, and stops.
   */
  let typeAt = 8;
  if (!looksLikeMessageType(at(8))) {
    const found = fields.findIndex((field, index) => index >= 4 && looksLikeMessageType(field));
    if (found > 0) typeAt = found;
  }
  const messageType = at(typeAt);
  const version = at(typeAt + 3) || at(11) || '2.3.1';

  return {
    separator,
    encoding: at(1) || '^~\\&',
    sendingApp: at(2),
    sendingFacility: at(3),
    trigger: messageType.includes('^') ? messageType.split('^')[1] ?? '' : '',
    controlId: at(typeAt + 1),
    processingId: at(typeAt + 2) || 'P',
    version: /^\d+(\.\d+)*$/.test(version) ? version : '2.3.1',
  };
}

/** A control id of our own, for the acknowledgement itself. */
let ackSerial = 0;
function newControlId(): string {
  ackSerial = (ackSerial + 1) % 100000;
  return `SECH${Date.now().toString(36).toUpperCase()}${String(ackSerial).padStart(5, '0')}`;
}

/**
 * The acknowledgement an HL7 sender waits for before sending the next message.
 *
 * Every segment ends with a carriage return, the last one included. HL7 has no
 * other segment terminator, so an acknowledgement whose MSA is not terminated
 * is an acknowledgement whose MSA a strict reader discards — and an analyser
 * that cannot find the MSA concludes its result was never taken, retries, and
 * then stops transmitting altogether. It costs one byte to be correct.
 */
export function hl7AckText(message: string): string {
  const header = readHl7Header(message);
  const now = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const type = header.trigger ? `ACK^${header.trigger}` : 'ACK';
  // The sender's own control id is echoed in MSA-2; MSH-10 is ours, as it is
  // the control id OF the acknowledgement rather than of what it answers.
  const echoed = header.controlId || newControlId();
  /*
   * MSH-11 is echoed, not assumed.
   *
   * An analyser that marks a QC transmission Q and a patient result P expects
   * its own value back — the HumaCount's interface manual says so outright:
   * "In an ACK message, the processing ID is consistent with the received
   * message", and a QC response "differs from a counting result response
   * message only in the value of MSH-11, which is Q". Answering every control
   * run with P is an acknowledgement of something else, and the laboratory
   * loses its quality control to a one-character mistake.
   */
  const processing = header.processingId || 'P';
  return [
    `MSH|^~\\&|SECHLIMS|SECHLIMS|${header.sendingApp}|${header.sendingFacility}|${now}||${type}`
      + `|${newControlId()}|${processing}|${header.version}|||||UNICODE`,
    `MSA|AA|${echoed}`,
    '',
  ].join('\r');
}

export function buildHl7Ack(message: string): Buffer {
  return Buffer.concat([Buffer.from([VT]), Buffer.from(hl7AckText(message), 'latin1'), Buffer.from([FS, CR])]);
}

/** The same acknowledgement for an analyser that sent no MLLP wrapper. */
export function buildBareHl7Ack(message: string): Buffer {
  return Buffer.from(hl7AckText(message), 'latin1');
}

/** Does this text carry an HL7 message, wrapper or no wrapper? */
export function carriesHl7(text: string): boolean {
  return /(^|[\r\n\x0b])\s*MSH\s*[|^]/.test(String(text ?? ''));
}

/**
 * An exported file, read as the analyser wrote it.
 *
 * Over a socket, latin1 is right: ASTM is an eight-bit protocol and every byte
 * has to survive the round trip to its checksum untouched. A file is a
 * different thing. The HumaStar writes its export in UTF-8, so latin1 turned
 * every micromole into `Î¼mol / L` on the bench's screen — not a wrong number,
 * but a unit nobody should have to decipher, carried into reports.
 *
 * Guessing between the two is not needed: UTF-8 is self-describing. A file
 * whose bytes decode cleanly as UTF-8 is UTF-8 — any other eight-bit text
 * containing a high byte will not, because the continuation bytes will not line
 * up. Plain ASCII is identical either way, so the common case cannot be harmed.
 */
export function decodeExport(raw: Buffer): string {
  // Nothing above 0x7F: identical under every encoding this could be.
  if (!raw.some(byte => byte > 0x7f)) return raw.toString('latin1');
  const utf8 = raw.toString('utf8');
  // U+FFFD only appears where a byte sequence was not valid UTF-8.
  return utf8.includes('�') ? raw.toString('latin1') : utf8;
}

/**
 * Bytes as a person can read them in a log.
 *
 * The control characters that do the framing are the ones worth seeing — a
 * reply missing its terminator, or an analyser sending a bare ENQ, is invisible
 * otherwise.
 */
export function printableBytes(raw: Buffer | string): string {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1');
  return text
    .replace(/\x0b/g, '<VT>')
    .replace(/\x1c/g, '<FS>')
    .replace(/\x05/g, '<ENQ>')
    .replace(/\x06/g, '<ACK>')
    .replace(/\x15/g, '<NAK>')
    .replace(/\x04/g, '<EOT>')
    .replace(/\x02/g, '<STX>')
    .replace(/\x03/g, '<ETX>')
    .replace(/\x17/g, '<ETB>')
    .replace(/\r/g, '<CR>\n')
    .replace(/\n\n/g, '\n');
}

/* ============================================================================
   Plain delimited text
   ========================================================================= */
/**
 * Which words an analyser uses for the sample it just ran.
 *
 * Every one of these has been seen on some machine's text export, and a link
 * that only understood `sample` or `id` silently filed the rest under no
 * sample at all.
 */
const SAMPLE_KEYS = /^(sample(\s*(id|no|number))?|specimen(\s*id)?|sid|s[\s_-]?id|barcode|bar[\s_-]?code|rack|seq(uence)?[\s_-]?no|patient[\s_-]?id|pid|accession)$/i;
const LOT_KEYS = /^(lot(\s*(no|number))?|control[\s_-]?lot|qc[\s_-]?lot)$/i;
const CONTROL_KEYS = /^(control|qc|control[\s_-]?(name|id|level)|qc[\s_-]?(name|id|level))$/i;
const INSTRUMENT_KEYS = /^(instrument|analyser|analyzer|device|machine|model)$/i;
const TIME_KEYS = /^(date|time|date[\s_-]?time|run[\s_-]?(at|date|time)|measured[\s_-]?(at|on)|completed[\s_-]?at)$/i;

export function parseDelimited(text: string): AnalyserMessage[] {
  const lines = cleanTransmission(text).split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  // The delimiter is whichever separator actually appears, decided over the
  // whole block rather than from the first line — which may be a title.
  const body = lines.join('\n');
  const delimiter = body.includes('\t') ? '\t' : body.includes(';') ? ';' : body.includes(',') ? ',' : '|';
  const results: AstmResult[] = [];
  let sampleId: string | null = null;
  let lotNumber: string | null = null;
  let instrument: string | null = null;
  let runAt: string | null = null;
  let controlHint: boolean | null = null;

  for (const line of lines) {
    // `WBC = 6.80` and `WBC: 6.80` are as common as `WBC,6.80`, and a link that
    // understood only one of the three read half of the analysers in the room.
    const pair = line.includes(delimiter) ? null : line.match(/^([^:=]{1,40}?)\s*[:=]\s*(.*)$/);
    const cells = pair ? [pair[1].trim(), pair[2].trim()] : line.split(delimiter).map(c => c.trim());
    const key = cells[0] ?? '';
    const value = cells[1] ?? '';

    if (SAMPLE_KEYS.test(key)) { if (!sampleId && value) sampleId = value; continue; }
    if (LOT_KEYS.test(key)) { if (!lotNumber && value) lotNumber = value; continue; }
    if (INSTRUMENT_KEYS.test(key)) { if (!instrument && value) instrument = value; continue; }
    if (TIME_KEYS.test(key)) { if (!runAt && value) runAt = astmTime(value) ?? runAt; continue; }
    if (CONTROL_KEYS.test(key)) {
      if (value) { controlHint = !/^(no|n|false|0|off|patient)$/i.test(value); if (!sampleId) sampleId = value; }
      continue;
    }

    if (cells.length < 2 || !key) continue;
    if (value === '' || Number.isNaN(Number(value.replace(/[^0-9.eE+-]/g, '')))) continue;
    results.push({ code: key, value, unit: cells[2] || null, flag: cells[3] || null, completedAt: null });
  }
  if (!results.length && !sampleId) return [];
  return [{ sampleId, lotNumber, instrument, runAt, results, controlHint, raw: text }];
}

/* ============================================================================
   Framing: turning a byte stream into whole messages
   ----------------------------------------------------------------------------
   TCP gives no message boundaries. A reader that treats each `data` event as a
   message works perfectly on a bench test and then splits a haemoglobin across
   two packets on the day it matters. These accumulators exist so that never
   happens: bytes go in, complete messages come out, and a partial message waits
   for the rest of itself.
   ========================================================================= */

export type Reply = Buffer | null;

export interface FramerOutput {
  /** Bytes to send straight back to the analyser (ACK, NAK, the HL7 ACK). */
  replies: Buffer[];
  /** Complete transmissions, ready to parse. */
  messages: string[];
}

/**
 * ASTM's session framing.
 *
 * The analyser sends ENQ and waits for ACK before it will send anything at all.
 * Every frame is acknowledged individually; EOT ends the transmission and is
 * the point at which the accumulated records are a complete message. An
 * implementation that skips the handshake receives nothing, and one that skips
 * the per-frame ACK receives the first frame and then a timeout.
 */
export class AstmFramer {
  private buffer = Buffer.alloc(0);
  private records: string[] = [];
  private maxBytes: number;

  constructor(maxBytes = 512 * 1024) { this.maxBytes = maxBytes; }

  push(chunk: Buffer): FramerOutput {
    const out: FramerOutput = { replies: [], messages: [] };
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > this.maxBytes) {
      // A runaway sender must not be allowed to exhaust the host. Drop what is
      // held, tell it to stop, and let it start again cleanly.
      this.buffer = Buffer.alloc(0);
      this.records = [];
      out.replies.push(Buffer.from([NAK]));
      return out;
    }

    for (;;) {
      if (!this.buffer.length) break;

      const first = this.buffer[0];

      if (first === ENQ) {
        this.buffer = this.buffer.subarray(1);
        this.records = [];
        out.replies.push(Buffer.from([ACK]));
        continue;
      }

      if (first === EOT) {
        this.buffer = this.buffer.subarray(1);
        if (this.records.length) { out.messages.push(this.records.join('\r\n')); this.records = []; }
        continue;
      }

      if (first === ACK || first === NAK || first === CR || first === LF) {
        this.buffer = this.buffer.subarray(1);
        continue;
      }

      if (first === STX) {
        // A frame ends at its terminator plus two checksum characters; wait if
        // the whole of it has not arrived.
        let terminatorAt = -1;
        for (let i = 1; i < this.buffer.length; i++) {
          if (this.buffer[i] === ETX || this.buffer[i] === ETB) { terminatorAt = i; break; }
        }
        if (terminatorAt === -1 || this.buffer.length < terminatorAt + 3) break;

        const frame = this.buffer.subarray(1, terminatorAt + 3);
        const parsed = readAstmFrame(frame);
        // Consume the frame and any trailing CR/LF.
        let consumed = terminatorAt + 3;
        while (consumed < this.buffer.length && (this.buffer[consumed] === CR || this.buffer[consumed] === LF)) consumed++;
        this.buffer = this.buffer.subarray(consumed);

        if (!parsed.ok) { out.replies.push(Buffer.from([NAK])); continue; }
        this.records.push(parsed.text);
        out.replies.push(Buffer.from([ACK]));
        continue;
      }

      // Anything else is noise between frames — a stray byte from a serial
      // converter, a keep-alive. Skip it rather than stalling the link.
      this.buffer = this.buffer.subarray(1);
    }

    return out;
  }

  /** Whatever is held but not yet terminated, for a link that is closing. */
  flush(): string | null {
    if (!this.records.length) return null;
    const text = this.records.join('\r\n');
    this.records = [];
    return text;
  }
}

/**
 * HL7's MLLP framing: 0x0B … 0x1C 0x0D, with an ACK for each message.
 *
 * And HL7 without it. An analyser set to send plain HL7 — several offer it,
 * and a firmware setting is all it takes — used to have every byte discarded
 * here without a word in the log, because a buffer with no 0x0B in it was
 * thrown away. It now keeps what it was sent, hands it over when the analyser
 * pauses, and answers with an acknowledgement wrapped the same way the message
 * came in: a sender that uses no wrapper is not expecting one back.
 */
export class Hl7Framer {
  private buffer = Buffer.alloc(0);
  private maxBytes: number;

  constructor(maxBytes = 512 * 1024) { this.maxBytes = maxBytes; }

  push(chunk: Buffer): FramerOutput {
    const out: FramerOutput = { replies: [], messages: [] };
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > this.maxBytes) { this.buffer = Buffer.alloc(0); return out; }

    for (;;) {
      const start = this.buffer.indexOf(VT);
      if (start === -1) break;
      const end = this.buffer.indexOf(FS, start + 1);
      if (end === -1) { if (start > 0) this.buffer = this.buffer.subarray(start); break; }

      const message = this.buffer.subarray(start + 1, end).toString('latin1');
      let consumed = end + 1;
      if (this.buffer[consumed] === CR) consumed++;
      this.buffer = this.buffer.subarray(consumed);

      out.messages.push(message);
      out.replies.push(buildHl7Ack(message));
    }
    return out;
  }

  /** Something unwrapped is waiting, and only a pause can say it is complete. */
  needsIdleFlush(): boolean {
    return this.buffer.length > 0 && this.buffer.indexOf(VT) === -1 && carriesHl7(this.buffer.toString('latin1'));
  }

  flushOutput(): FramerOutput {
    const text = this.buffer.toString('latin1');
    this.buffer = Buffer.alloc(0);
    if (!carriesHl7(text)) return { replies: [], messages: [] };
    return { replies: [buildBareHl7Ack(text)], messages: [text.trim()] };
  }

  flush(): string | null {
    const out = this.flushOutput();
    return out.messages[0] ?? null;
  }
}

/** A line-delimited stream, ended by a blank line or simply by time. */
export class LineFramer {
  private buffer = '';
  private maxBytes: number;

  constructor(maxBytes = 512 * 1024) { this.maxBytes = maxBytes; }

  push(chunk: Buffer): FramerOutput {
    this.buffer += chunk.toString('latin1');
    if (this.buffer.length > this.maxBytes) this.buffer = '';
    const out: FramerOutput = { replies: [], messages: [] };
    // A blank line ends a block; otherwise the caller flushes on idle.
    const blocks = this.buffer.split(/\r?\n\r?\n/);
    if (blocks.length > 1) {
      this.buffer = blocks.pop() ?? '';
      for (const block of blocks) if (block.trim()) out.messages.push(block);
    }
    return out;
  }

  needsIdleFlush(): boolean { return this.buffer.trim().length > 0; }

  flushOutput(): FramerOutput {
    const text = this.flush();
    return { replies: [], messages: text ? [text] : [] };
  }

  flush(): string | null {
    const text = this.buffer.trim();
    this.buffer = '';
    return text || null;
  }
}

export interface Framer {
  push(chunk: Buffer): FramerOutput;
  flush(): string | null;
  /**
   * Is something waiting that only a pause can declare finished?
   *
   * A protocol with an end-of-transmission marker always answers no. One
   * without — plain text, or HL7 an analyser sent without its MLLP wrapper —
   * answers yes while it holds anything, and the link then gives it a moment's
   * silence before taking what it has.
   */
  needsIdleFlush?(): boolean;
  /** What is left, with any reply it has earned. Used on a pause and on close. */
  flushOutput?(): FramerOutput;
}

/** What a framer has left at the end, for a framer that only implements flush(). */
export function drainFramer(framer: Framer): FramerOutput {
  if (typeof framer.flushOutput === 'function') return framer.flushOutput();
  const text = framer.flush();
  return { replies: [], messages: text && text.trim() ? [text] : [] };
}

/**
 * A framer that decides what it is reading from the first thing it is sent.
 *
 * An analyser announces its protocol in its very first byte: 0x0B begins an
 * HL7 block, ENQ or STX begins an ASTM session, and anything else is text. So
 * a link whose protocol nobody wrote down does not have to guess in advance —
 * it waits one byte and then knows. Until that byte arrives nothing is
 * consumed, so no handshake is missed.
 */
class AutoFramer implements Framer {
  private inner: Framer | null = null;
  private maxBytes: number | undefined;
  private peeked = Buffer.alloc(0);

  constructor(maxBytes?: number) { this.maxBytes = maxBytes; }

  /** Which protocol this link turned out to be speaking, once it has spoken. */
  decided(): string | null {
    if (this.inner instanceof Hl7Framer) return 'hl7';
    if (this.inner instanceof AstmFramer) return 'astm';
    if (this.inner instanceof LineFramer) return 'delimited';
    return null;
  }

  push(chunk: Buffer): FramerOutput {
    if (!this.inner) {
      this.peeked = Buffer.concat([this.peeked, chunk]);
      // Skip whitespace an analyser may send before it says anything.
      let i = 0;
      while (i < this.peeked.length && (this.peeked[i] === CR || this.peeked[i] === LF)) i++;
      if (i >= this.peeked.length) return { replies: [], messages: [] };
      const first = this.peeked[i];
      // A message that begins MSH| is HL7 whether or not anybody wrapped it.
      // Read as lines it would be held until the socket closed and answered
      // with nothing, which is how an analyser decides its result was lost.
      const bare = carriesHl7(this.peeked.subarray(i, i + 8).toString('latin1'));
      this.inner = (first === VT || bare) ? new Hl7Framer(this.maxBytes)
        : (first === ENQ || first === STX || first === EOT) ? new AstmFramer(this.maxBytes)
        : new LineFramer(this.maxBytes);
      const held = this.peeked;
      this.peeked = Buffer.alloc(0);
      return this.inner.push(held);
    }
    return this.inner.push(chunk);
  }

  needsIdleFlush(): boolean {
    return Boolean(this.inner && typeof this.inner.needsIdleFlush === 'function' && this.inner.needsIdleFlush());
  }

  flushOutput(): FramerOutput {
    return this.inner ? drainFramer(this.inner) : { replies: [], messages: [] };
  }

  flush(): string | null { return this.inner ? this.inner.flush() : null; }
}


/* ----------------------------------------------------------------------------
   The BT1500 dialogue, as the host side of it
   ----------------------------------------------------------------------------
   Every other framer in this file is passive: the analyser talks and we
   acknowledge. This one is the opposite, because the BT1500 never volunteers
   anything. Collecting a result means asking for it:

       us        STX
       analyser  ACK
       us        R  EOT
       analyser  the report, ending EOT        — or NAK, meaning none waiting

   The ask is driven from the link, which calls `poll()` when the connection
   opens and on a timer after that. Everything that follows is a reply to a
   byte we have just been sent, so it belongs here with the rest of the framing.

   After a report is taken the next poll goes out immediately rather than
   waiting for the timer: the analyser holds a queue, and a run of twenty
   samples should not take twenty times the poll interval to come across.
   -------------------------------------------------------------------------- */
export class Bt1500Framer implements Framer {
  private buffer = Buffer.alloc(0);
  private maxBytes: number;
  /** The command to send once the analyser answers our STX. */
  private command: string = BT1500_COMMANDS.next;
  /**
   * When we last opened an exchange, or 0 if we have not.
   *
   * A timestamp rather than a flag, because an exchange can go unanswered —
   * press "Fetch now" against an installation that only ever pushes and the
   * request is simply ignored. A flag would stay raised for ever, and the next
   * time the analyser's software opened a conversation of its own we would not
   * answer its handshake, having convinced ourselves we were mid-question. The
   * question is therefore given a life: after it, we are listening again.
   */
  private askedAt = 0;
  /** Set when the analyser last said it had nothing. */
  lastWasEmpty = false;

  constructor(maxBytes = 512 * 1024) { this.maxBytes = maxBytes; }

  /**
   * Begin one exchange. The bytes to put on the wire.
   *
   * `which` is the manual's own letter: the next uncollected report by
   * default, the last one again, or everything from the first.
   */
  poll(which: keyof typeof BT1500_COMMANDS = 'next'): Buffer {
    this.command = BT1500_COMMANDS[which];
    this.askedAt = Date.now();
    return Buffer.from([STX]);
  }

  /** Is an exchange in flight, and recent enough to still be waiting on? */
  get busy(): boolean { return this.askedAt > 0 && Date.now() - this.askedAt < BT1500_ASK_TIMEOUT_MS; }

  push(chunk: Buffer): FramerOutput {
    const out: FramerOutput = { replies: [], messages: [] };
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > this.maxBytes) {
      this.buffer = Buffer.alloc(0);
      this.askedAt = 0;
      return out;
    }

    let keep: number[] = [];
    const bytes = [...this.buffer];
    this.buffer = Buffer.alloc(0);

    for (const byte of bytes) {
      if (byte === ACK) {
        // Our STX was accepted. Ask for the report.
        if (this.busy) out.replies.push(Buffer.from(`${this.command}`, 'ascii'), Buffer.from([EOT]));
        continue;
      }
      if (byte === NAK) {
        // Nothing is waiting. Not an error, and much the commonest answer.
        this.askedAt = 0;
        this.lastWasEmpty = true;
        keep = [];
        continue;
      }
      if (byte === EOT) {
        const text = Buffer.from(keep).toString('latin1');
        keep = [];
        this.askedAt = 0;
        if (text.trim()) {
          this.lastWasEmpty = false;
          out.messages.push(text);
        }
        continue;
      }
      if (byte === STX) {
        /*
         * The analyser opening a conversation of its own. The manual gives it
         * no reason to, but the courteous answer is the one the protocol
         * defines, and refusing to answer would strand whatever it is doing.
         */
        if (!this.busy) out.replies.push(Buffer.from([ACK]));
        continue;
      }
      keep.push(byte);
    }

    this.buffer = Buffer.from(keep);
    return out;
  }

  /**
   * Nothing is taken on a pause.
   *
   * A report that has not reached its EOT is a report still arriving. Taking
   * it early would file a sample with half its results, which is worse than
   * filing it a second later.
   */
  needsIdleFlush(): boolean { return false; }

  flush(): string | null {
    const text = this.buffer.toString('latin1');
    this.buffer = Buffer.alloc(0);
    this.askedAt = 0;
    return text.trim() ? text : null;
  }
}

export function framerFor(protocol: string, maxBytes?: number): Framer {
  if (protocol === 'hl7') return new Hl7Framer(maxBytes);
  if (protocol === 'bt1500') return new Bt1500Framer(maxBytes);
  if (protocol === 'delimited') return new LineFramer(maxBytes);
  if (protocol === 'auto') return new AutoFramer(maxBytes);
  return new AstmFramer(maxBytes);
}


/* ============================================================================
   BT1500: fixed-width ASCII over a host-polled link
   ----------------------------------------------------------------------------
   The Biotecnica BT1500 speaks neither ASTM nor HL7. Its service manual
   (Section IV, 4-1 to 4-4) describes a fixed-width ASCII dialogue in which the
   HOST always speaks first — the analyser never pushes a result. To collect
   one, the host sends STX, waits for ACK, sends a one-letter command, sends
   EOT, and reads what comes back:

       R   the next report that has not been collected
       L   the last report again, when a reception went wrong
       A   from the first report again, to re-collect everything

   The answer is either NAK (0x15), meaning there is nothing waiting, or one
   report laid out in fixed columns and ended with EOT:

       patient code      15
       list type          1     T routine, R stat
       sample type        1     S serum, U urine
       number of results  3
       then, that many times:
         analysis code    4     space padded, e.g. "GLU "
         result           7     zero padded, e.g. "0010.10"
       check digits       3

   Two things in the manual disagree, and both are handled rather than guessed:

   1. The worked example in 4-3 carries BOTH a list type and a sample type
      (15 + 2 + 3), while the standard transmission script printed three pages
      later carries only the sample type (15 + 1 + 3). A laboratory may also
      have edited the script — that is what the Variable Serial Protocol is
      for. So the layout is not assumed: it is DEDUCED, by taking the declared
      number of results and seeing which arrangement accounts for every
      character of the report exactly. A report that fits neither is kept whole
      and parsed as nothing, which leaves the evidence rather than inventing a
      reading.

   2. 4-4 defines the check digits as the ASCII sum of the message modulo 256,
      but both worked examples in the manual come out exactly 8 below that sum.
      Two independent examples wrong by the same amount means the prose and the
      firmware do not agree, and until a real transmission settles it, neither
      number can be trusted to reject a patient result. So the sum is computed
      and recorded — expected against received, on every message — and a
      mismatch NEVER discards the reading. Throwing away a real result over
      arithmetic the manual contradicts would be the worse failure by far, and
      the first genuine transmission will show which rule the machine uses.
   ========================================================================= */
export const BT1500_CODE_WIDTH = 4;
export const BT1500_VALUE_WIDTH = 7;
const BT1500_CHECKSUM_WIDTH = 3;

/**
 * How long an unanswered request stays a request.
 *
 * Long enough that a slow analyser is not cut off mid-answer, short enough
 * that a request nobody was listening for does not leave this end deaf to the
 * next thing the analyser's software says.
 */
const BT1500_ASK_TIMEOUT_MS = 10_000;

/** The poll commands, in the manual's own letters. */
export const BT1500_COMMANDS = { next: 'R', again: 'L', fromFirst: 'A' } as const;

/**
 * The check digits for a BT1500 body: the ASCII sum, modulo 256.
 *
 * Exactly as 4-4 states it. See the note above about the manual's examples.
 */
export function bt1500Checksum(body: string): number {
  let total = 0;
  for (let i = 0; i < body.length; i++) total += body.charCodeAt(i) & 0xff;
  return total % 256;
}

/** One way the fixed columns could be arranged. */
interface Bt1500Layout {
  /** Characters before the result count: 15 + the one or two type characters. */
  header: number;
  /** Does the report end with three check digits? */
  checksum: boolean;
  listType: boolean;
}

const BT1500_LAYOUTS: Bt1500Layout[] = [
  { header: 17, checksum: true, listType: true },    // the manual's 4-3 example
  { header: 16, checksum: true, listType: false },   // the manual's standard script
  { header: 17, checksum: false, listType: true },   // check digits omitted (4-6 note a)
  { header: 16, checksum: false, listType: false },
];

/**
 * A value as the analyser writes it, as a number a person would recognise.
 *
 * "0010.10" is ten point one. The leading zeros are padding to the column
 * width and carry no meaning, so they come off — but the analyser's own
 * decimals stay exactly as sent, because the number of places it reports to is
 * a statement about the method and not ours to round.
 */
function bt1500Value(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  const match = /^([+-]?)0*(\d*\.?\d*)$/.exec(text);
  if (!match) return text;                 // not a number: kept exactly as sent
  const sign = match[1] === '-' ? '-' : '';
  const digits = match[2] === '' || match[2].startsWith('.') ? `0${match[2]}` : match[2];
  return `${sign}${digits}`;
}

/** Strip the dialogue's envelope, leaving the report itself. */
function bt1500Body(chunk: string): string {
  return chunk
    .replace(/[\x02\x06\x05\x15\x04\r\n]/g, '')   // STX ACK ENQ NAK EOT and line ends
    .replace(/^[RLA](?=\d)/, '');                 // a command echoed back at us
}

/**
 * Read one BT1500 report.
 *
 * Returns null when the text is not a report at all — a bare NAK, an
 * acknowledgement, or anything whose columns do not add up.
 */
export function parseBt1500Report(chunk: string): AnalyserMessage | null {
  const raw = String(chunk ?? '');
  const body = bt1500Body(raw);
  if (body.length < 19) return null;

  for (const layout of BT1500_LAYOUTS) {
    const countAt = layout.header;
    const count = Number(body.slice(countAt, countAt + 3));
    if (!Number.isInteger(count) || count < 0 || count > 99) continue;

    const per = BT1500_CODE_WIDTH + BT1500_VALUE_WIDTH;
    const expected = countAt + 3 + (count * per) + (layout.checksum ? BT1500_CHECKSUM_WIDTH : 0);
    if (expected !== body.length) continue;

    const sampleId = body.slice(0, 15).trim();
    // The sample type is the character immediately before the count; the list
    // type, where this layout has one, sits before that.
    const sampleType = body.charAt(countAt - 1).toUpperCase();
    const results: AstmResult[] = [];
    let at = countAt + 3;
    for (let i = 0; i < count; i++) {
      const code = body.slice(at, at + BT1500_CODE_WIDTH).trim();
      const value = bt1500Value(body.slice(at + BT1500_CODE_WIDTH, at + per));
      at += per;
      if (code) results.push({ code, value, unit: null, flag: null, completedAt: null });
    }

    let checksumNote: string | null = null;
    if (layout.checksum) {
      const received = body.slice(body.length - BT1500_CHECKSUM_WIDTH);
      const over = body.slice(0, body.length - BT1500_CHECKSUM_WIDTH);
      const computed = bt1500Checksum(over);
      checksumNote = Number(received) === computed
        ? `check digits agree (${computed})`
        : `check digits were ${received.trim()}; the sum of the message is ${computed}. `
          + 'The reading was kept — the manual’s own worked examples disagree with its formula.';
    }

    return {
      sampleId: sampleId || null,
      lotNumber: null,
      instrument: 'BT1500',
      runAt: null,
      results,
      // The standard report carries no control field at all; only a laboratory
      // that has edited the transmission script can send one. So nothing is
      // claimed either way here, and the link's own sample-identifier patterns
      // decide, exactly as they do for any other analyser.
      controlHint: null,
      raw,
      checksumNote,
    };
  }

  // No arrangement accounted for every character, so this is not a report.
  return null;
}

/** Every report in a captured BT1500 exchange. */
export function parseBt1500(text: string): AnalyserMessage[] {
  const source = String(text ?? '');
  if (!source.trim()) return [];
  const out: AnalyserMessage[] = [];
  // EOT ends each report. A capture may hold several, one after another.
  for (const chunk of source.split('\x04')) {
    if (!chunk.trim()) continue;
    const message = parseBt1500Report(chunk);
    if (message) out.push(message);
  }
  return out;
}

/** Does this text look like a BT1500 report? */
export function looksLikeBt1500(text: string): boolean {
  return parseBt1500(text).length > 0;
}

/**
 * The two ends of a reference range an analyser transmitted.
 *
 * There is no agreement at all on how to write one. ASTM suggests "low to
 * high"; Sysmex sends "4.00 to 10.00", Mindray "4.0-10.0", some HL7 senders
 * "4.0^10.0", and a one-sided limit arrives as "<5.0" or ">1.0". All of them
 * are read here, and anything else is left alone rather than guessed at — half
 * a range read wrongly is a wrong range, which is worse than none.
 *
 * The minus sign is the awkward one: "-1.5-3.0" is a range from minus one and
 * a half to three, not three ranges. So a separating hyphen is only one that
 * has a digit before it.
 */
export function splitReferenceRange(raw: unknown): { low: string | null; high: string | null } {
  const text = String(raw ?? '').trim();
  const none = { low: null, high: null };
  if (!text || /^(n\/?a|none|-{1,2}|\.)$/i.test(text)) return none;

  const clean = (value: string): string | null => {
    const trimmed = value.trim().replace(/^\+/, '');
    if (!trimmed) return null;
    return Number.isFinite(Number(trimmed)) ? trimmed : null;
  };

  // One-sided: "< 5.0", "<=5.0", "> 1.0".
  const upper = /^<=?\s*([+-]?[\d.]+)$/.exec(text);
  if (upper) return { low: null, high: clean(upper[1]) };
  const lower = /^>=?\s*([+-]?[\d.]+)$/.exec(text);
  if (lower) return { low: clean(lower[1]), high: null };

  // Two-sided, by whichever separator this analyser uses.
  const pair = /^([+-]?[\d.]+)\s*(?:to|\.\.|\^|—|–|~|\/)\s*([+-]?[\d.]+)$/i.exec(text)
    ?? /^([+-]?[\d.]+)\s*-\s*([+-]?[\d.]+)$/.exec(text)
    ?? /^([+-]?[\d.]+)(?<=\d)-([+-]?[\d.]+)$/.exec(text);
  if (pair) {
    const low = clean(pair[1]);
    const high = clean(pair[2]);
    if (low !== null || high !== null) return { low, high };
  }
  return none;
}


/* ============================================================================
   BT1500: the export file
   ----------------------------------------------------------------------------
   The other way a BT1500 gives up its results, and much the better one.

   Its software writes every result of a run to a file — "Fixed Length
   (separator |)" or "CSV Format (separator ;)" — and that sidesteps the whole
   serial problem. A COM port carries one program at each end, so the analyser
   software and this one cannot both hold it; a folder can be read by anything,
   needs no cable, no second port and no driver, and keeps working when
   somebody reboots the analyser PC.

   Both options are the same 24 fields in the same order, and only the
   separator differs, so both are read here. From the manufacturer's own
   specification:

      1 code            7 notes            13 2nd unit        19 2nd flags
      2 surname         8 analysis name    14 factor          20 test type
      3 name            9 analysis code    15 RESULT          21 urine 24h
      4 group          10 method           16 result flags    22 repetition
      5 date           11 UNIT             17 2nd result flag 23 MIN
      6 time           12 2nd unit flag    18 2nd result      24 MAX

   Three things about that layout are easy to get wrong and are worth stating,
   because each would produce a plausible wrong number rather than an error:

   THE RESULT IS IN THE FIRST UNIT, not the second. Field 15 is the reading in
   field 11; field 14 is the factor that would convert it to field 13, and
   field 18 — the converted value — is usually 0 because the analyser does not
   fill it in. A reader that took field 18 would report every result as zero.
   An HDL of 69.24 mg/dL has a factor of 0.0259, which is 1.79 mmol/L; both
   describe the same sample and only one of them is what was measured.

   THE MINIMUM AND MAXIMUM ARE IN THAT SAME FIRST UNIT, so they belong with the
   reading and are carried as the analyser's own reference range. This matters
   more here than anywhere else: the export has no date of birth, so this
   laboratory's age-banded intervals cannot be applied, and the analyser's own
   range is the only one there is.

   ONE LINE IS ONE RESULT, not one sample. A panel of twelve tests is twelve
   consecutive lines carrying the same patient code and the same timestamp, and
   a file holds a whole morning's work. They are grouped back into one message
   per sample, or a report would be printed for every individual analyte.
   ========================================================================= */

/** The manufacturer's field order, zero-based. */
const BT_EXPORT = {
  code: 0, surname: 1, name: 2, group: 3, date: 4, time: 5, notes: 6,
  analysisName: 7, analysisCode: 8, method: 9, unit: 10,
  secondUnitFlag: 11, secondUnit: 12, factor: 13, result: 14, resultFlags: 15,
  secondResultFlag: 16, secondResult: 17, secondResultFlags: 18,
  testType: 19, urine24h: 20, repetition: 21, min: 22, max: 23,
} as const;

const BT_EXPORT_FIELDS = 24;

/** Which character separates the fields on this line, if either does. */
function bt1500ExportSeparator(line: string): '|' | ';' | null {
  if (line.split('|').length === BT_EXPORT_FIELDS) return '|';
  if (line.split(';').length === BT_EXPORT_FIELDS) return ';';
  return null;
}

/** "20261120" and "11:43:35" as one timestamp. */
function bt1500ExportTime(date: string, time: string): string | null {
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(date.trim());
  if (!d) return null;
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time.trim());
  const hh = t ? t[1].padStart(2, '0') : '00';
  const mm = t ? t[2] : '00';
  const ss = t && t[3] ? t[3] : '00';
  return `${d[1]}-${d[2]}-${d[3]} ${hh}:${mm}:${ss}`;
}

/**
 * Every sample in a BT1500 export file.
 *
 * Lines that are not 24 fields are skipped rather than guessed at — a trailing
 * blank line, a header somebody added, or a file that is not this format at
 * all. A file in which nothing parses returns nothing, and the caller keeps
 * the text whole so somebody can look at what actually arrived.
 */
export function parseBt1500Export(text: string): AnalyserMessage[] {
  const source = String(text ?? '');
  if (!source.trim()) return [];

  const bySample = new Map<string, AnalyserMessage>();
  const rawLines = new Map<string, string[]>();
  const order: string[] = [];

  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = bt1500ExportSeparator(line);
    if (!separator) continue;
    const field = line.split(separator).map(part => part.trim());

    const code = field[BT_EXPORT.analysisCode] || field[BT_EXPORT.analysisName];
    const value = field[BT_EXPORT.result];
    if (!code || !value) continue;

    const sampleId = field[BT_EXPORT.code];
    const runAt = bt1500ExportTime(field[BT_EXPORT.date], field[BT_EXPORT.time]);
    // Same patient, same moment: one sample, however many lines it took. The
    // timestamp is part of the key, so the same patient run twice in a morning
    // is two samples rather than one with the results of both.
    const key = `${sampleId}|${field[BT_EXPORT.date]}|${field[BT_EXPORT.time]}`;
    let message = bySample.get(key);
    if (!message) {
      message = {
        sampleId: sampleId || null,
        lotNumber: null,
        instrument: 'BT1500',
        runAt,
        results: [],
        // The export says nothing about a control. The link's own sample
        // identifier patterns decide, as they do for any other analyser.
        controlHint: null,
        raw: '',
      };
      bySample.set(key, message);
      order.push(key);
    }
    // The record holds the lines this sample was actually built from, not a
    // reconstruction of them.
    const kept = rawLines.get(key);
    if (kept) kept.push(line); else rawLines.set(key, [line]);

    /*
     * The analyser's own reference interval, in the unit the result is in.
     * Carried only when it says something: a run of zeros is the analyser
     * declining to state one, not an interval from nothing to nothing.
     */
    const low = field[BT_EXPORT.min];
    const high = field[BT_EXPORT.max];
    const hasRange = (Number(low) || 0) !== 0 || (Number(high) || 0) !== 0;

    /*
     * The analyser's own second unit and the factor that reaches it. Kept
     * only when both are stated and the factor is a real multiplier, because
     * a factor of zero — which is what the file carries when there is no
     * second unit — would turn every reading into nothing.
     */
    const altUnit = field[BT_EXPORT.secondUnit] || null;
    const altFactor = Number(field[BT_EXPORT.factor]);
    const hasAlt = Boolean(altUnit) && Number.isFinite(altFactor) && altFactor !== 0;

    message.results.push({
      code,
      value,
      unit: field[BT_EXPORT.unit] || null,
      // "+" above, "-" below, and the analyser's own marks kept as sent.
      flag: field[BT_EXPORT.resultFlags] || null,
      completedAt: runAt,
      referenceRange: hasRange ? `${low} to ${high}` : null,
      ...(hasAlt ? { altUnit, altFactor } : {}),
    });
  }

  for (const key of order) {
    const message = bySample.get(key);
    if (message) message.raw = (rawLines.get(key) ?? []).join('\n');
  }
  return order.map(key => bySample.get(key)).filter((m): m is AnalyserMessage => Boolean(m));
}

/**
 * Every 24-field line of an export file, already split.
 *
 * Shared so that whatever needs the patient's name reads it out of the same
 * columns the results were read from, rather than counting separators again.
 */
export function bt1500ExportFields(text: string): string[][] {
  const out: string[][] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = bt1500ExportSeparator(line);
    if (!separator) continue;
    out.push(line.split(separator).map(part => part.trim()));
  }
  return out;
}

/** Does this text look like a BT1500 export file? */
export function looksLikeBt1500Export(text: string): boolean {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = bt1500ExportSeparator(line);
    if (!separator) return false;
    // A date in field 5 is what tells this apart from any other delimited text
    // that happens to have twenty-four columns.
    const field = line.split(separator).map(p => p.trim());
    return /^\d{8}$/.test(field[BT_EXPORT.date]) && Boolean(field[BT_EXPORT.analysisCode] || field[BT_EXPORT.analysisName]);
  }
  return false;
}

export function parseFor(protocol: string, text: string): AnalyserMessage[] {
  /*
   * A link set to the BT1500's SERIAL protocol but handed an export file is
   * not corrected here, deliberately. `ingest` already re-reads a message that
   * yielded nothing using the protocol the text actually is, and it warns the
   * bench to correct the setting. Silently reading it as an export would work
   * and would suppress that warning, leaving a link permanently mis-set and
   * nobody told — so the general mechanism is left to do its job.
   */
  const kind = (!protocol || protocol === 'auto') ? (detectProtocol(text) ?? 'astm') : protocol;
  if (kind === 'hl7') return parseHl7(text);
  if (kind === 'bt1500_file') return parseBt1500Export(text);
  if (kind === 'bt1500') return parseBt1500(text);
  if (kind === 'delimited') return parseDelimited(text);
  return parseAstm(text);
}


/* ============================================================================
   Splitting an append log back into transmissions
   ----------------------------------------------------------------------------
   A client writes each message it receives to the end of one file, one after
   another, with no separator of its own. What marks the boundary is the
   protocol's own terminator: ASTM ends a transmission with an L record, HL7
   with the start of the next message's MSH.

   Anything after the last terminator is held back rather than parsed, because
   the file may have been read half way through an append — and half a
   transmission parsed as a whole one is a result with parameters missing.

   `final` says the source has ended and will not grow: a file that was read
   whole rather than followed. Then the last transmission counts even if the
   client never wrote its terminator, which some do not.
   ========================================================================= */
export function splitTransmissions(
  text: string, protocol: string, options: { final?: boolean } = {},
): { complete: string[]; remainder: string } {
  if (!text) return { complete: [], remainder: '' };
  const kind = String(protocol ?? '').toLowerCase();
  let resolved = (!kind || kind === 'auto') ? (detectProtocol(text) ?? 'astm') : kind;

  // A link set to ASTM that is being handed HL7 would wait for an ASTM
  // terminator that is never coming, holding every message back until the size
  // cap discarded them — silently, and for as long as the mistake stood. HL7
  // announces itself unmistakably, so the split follows the text rather than
  // the setting. Nothing is lost by being right: the message is still parsed
  // by whatever the link says, and the checklist names the mismatch.
  if (resolved !== 'hl7' && detectProtocol(text) === 'hl7') resolved = 'hl7';

  /*
   * The BT1500 ends every report with EOT, which makes the boundary explicit —
   * no record type to look for and no guessing. Anything after the last EOT is
   * a report still arriving, so it is held back.
   */
  /*
   * An export file is taken whole. Every line is a complete record, the file
   * holds many samples, and the parser groups them — so there is nothing to
   * hold back waiting for a terminator that this format does not have.
   */
  // Same reasoning as the HL7 override above: a BT1500 link handed an export
  // file is reading a file, not a serial dialogue, and there is no EOT coming.
  if (resolved === 'bt1500' && looksLikeBt1500Export(text)) resolved = 'bt1500_file';

  if (resolved === 'bt1500_file') {
    return options.final ? { complete: [text], remainder: '' } : { complete: [], remainder: text };
  }

  if (resolved === 'bt1500') {
    const parts = text.split('\x04');
    const tail = parts.pop() ?? '';
    const complete = parts.map(part => `${part}\x04`).filter(part => part.replace(/[\x02\x06\x04\r\n]/g, '').trim());
    if (options.final && tail.replace(/[\x02\x06\x04\r\n]/g, '').trim()) complete.push(tail);
    return { complete, remainder: options.final ? '' : tail };
  }

  if (resolved === 'hl7') {
    // Each message starts at an MSH. A new MSH means the previous one finished.
    const clean = cleanHl7(text);
    const parts = clean.split(/(?=MSH\s*[|^])/g).filter(p => p.trim());
    if (!parts.length) return { complete: [], remainder: text };
    if (options.final) return { complete: parts, remainder: '' };
    if (parts.length <= 1) return { complete: [], remainder: text };
    return { complete: parts.slice(0, -1), remainder: parts[parts.length - 1] };
  }

  // The envelope comes off before anything is looked for. This is the fix: a
  // terminator record inside an ASTM frame reads as `<STX>2L|1|N<ETX>07`, which
  // matches nothing, so every transmission was held back for ever and the held
  // text was eventually discarded for being too large. Nothing arrived, and
  // nothing said why.
  const { records } = readRecords(text, { final: options.final });

  const complete: string[] = [];
  let current: string[] = [];
  let closedAt = -1;

  for (const record of records) {
    current.push(record.text);
    // ASTM's terminator record. Delimited text has none, so a delimited source
    // is only ever whole when the caller says it has ended.
    if (resolved !== 'delimited' && /^L\|/i.test(record.text.trim())) {
      complete.push(current.join('\r\n'));
      current = [];
      closedAt = record.end;
    }
  }

  if (options.final) {
    // Nothing more is coming. An unterminated tail is a whole transmission from
    // a client that does not write the terminator, not a half-written one.
    if (current.length) complete.push(current.join('\r\n'));
    return { complete, remainder: '' };
  }

  // Everything after the last terminator waits for the rest of itself.
  if (closedAt === -1) return { complete: [], remainder: text };
  return { complete, remainder: text.slice(closedAt) };
}

/* ============================================================================
   Speaking, as well as listening
   ----------------------------------------------------------------------------
   Everything above reads what an analyser says. The middleware has to be able
   to SAY it — to a hospital information system expecting HL7, to a laboratory
   system expecting the analyser's own dialect, to a folder somebody imports
   from. These builders are here rather than in the middleware because they are
   the same protocol, with the same framing, the same checksum and the same
   escaping as the parsers directly above them; two files that each know half of
   ASTM is how an escape rule gets fixed in one of them.

   They build from one canonical shape — a sample identifier, a run time and a
   list of results — so every transport renders the same message and a
   destination's format is a rendering choice rather than a different message.
   ========================================================================= */

/** The canonical outbound message every builder below renders. */
export interface OutboundMessage {
  sampleId: string;
  patientId?: string | null;
  runAt?: string | null;
  instrument?: string | null;
  /** 'control' marks a quality-control run, where the protocol can say so. */
  kind?: string | null;
  results: Array<{
    code: string;
    name?: string | null;
    value: string;
    unit?: string | null;
    flag?: string | null;
  }>;
}

export interface OutboundHeader {
  sendingApplication?: string | null;
  sendingFacility?: string | null;
  receivingApplication?: string | null;
  receivingFacility?: string | null;
  /** The message's own identifier, which the acknowledgement must echo. */
  controlId: string;
}

/** `20260420153000`, which is what both protocols want. */
export function protocolTimestamp(value?: string | null): string {
  const when = value ? new Date(String(value).replace(' ', 'T')) : new Date();
  const at = Number.isNaN(when.getTime()) ? new Date() : when;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
    + `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

/**
 * HL7 v2 escaping.
 *
 * A reagent name with an ampersand in it, or a comment carrying a pipe, breaks
 * every segment after it unless it is escaped — and the receiving system reads
 * the wreckage as fields that happen to be in the wrong places, which is worse
 * than a rejection.
 */
export function hl7Escape(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/\\/g, '\\E\\')
    .replace(/\|/g, '\\F\\')
    .replace(/\^/g, '\\S\\')
    .replace(/~/g, '\\R\\')
    .replace(/&/g, '\\T\\')
    .replace(/[\r\n]+/g, ' ');
}

/**
 * One ORU^R01, unframed.
 *
 * MSH, PID, OBR and one OBX per result — the segments a result message is
 * actually required to carry. A control run is marked in OBR-25 as 'Q', which
 * is how a receiving system is told this is quality control and not a patient,
 * rather than it having to guess from the sample identifier.
 */
export function buildHl7Oru(message: OutboundMessage, header: OutboundHeader): string {
  const now = protocolTimestamp();
  const observed = protocolTimestamp(message.runAt ?? null);
  const control = String(message.kind ?? '') === 'control';
  const sample = hl7Escape(message.sampleId);

  const segments: string[] = [];
  segments.push([
    'MSH', '^~\\&',
    hl7Escape(header.sendingApplication || 'SECHLIMS'),
    hl7Escape(header.sendingFacility || 'SECHLIMS'),
    hl7Escape(header.receivingApplication || ''),
    hl7Escape(header.receivingFacility || ''),
    now, '', 'ORU^R01', hl7Escape(header.controlId), 'P', '2.3.1',
  ].join('|'));
  // A control run has no patient. The segment is still required, so it carries
  // the sample identifier and nothing that could be read as a person.
  segments.push(['PID', '1', '', control ? sample : hl7Escape(message.patientId || message.sampleId), '', '', '', '', '', ''].join('|'));
  segments.push([
    'OBR', '1', sample, sample,
    hl7Escape(message.instrument || ''), '', '', observed,
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
    control ? 'Q' : 'F',
  ].join('|'));

  let index = 0;
  for (const result of message.results) {
    index++;
    segments.push([
      'OBX', String(index),
      // Numeric where it is a number, string where it is not, so a receiving
      // system is not handed 'POSITIVE' in a numeric field.
      /^-?\d+(\.\d+)?$/.test(String(result.value).trim()) ? 'NM' : 'ST',
      `${hl7Escape(result.code)}^${hl7Escape(result.name || result.code)}^L`,
      '', hl7Escape(result.value), hl7Escape(result.unit || ''),
      '', hl7Escape(result.flag || ''), '', '',
      control ? 'F' : 'F', '', '', observed,
    ].join('|'));
  }
  // Every segment ends with a carriage return, the last one included: HL7 has
  // no other terminator, and a reader that insists on one drops the segment.
  return `${segments.join('\r')}\r`;
}

/** Frame a message for MLLP: VT, the message, FS CR. */
export function frameMllp(message: string): Buffer {
  return Buffer.concat([Buffer.from([VT]), Buffer.from(message, 'latin1'), Buffer.from([FS, CR])]);
}

/** Strip MLLP framing off an acknowledgement. */
export function unframeMllp(raw: Buffer | string): string {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1');
  // eslint-disable-next-line no-control-regex
  return text.replace(/^\x0b/, '').replace(/\x1c\r?$/, '').trim();
}

export interface Hl7AckVerdict {
  /** AA accepted, AE application error, AR rejected, '' nothing recognisable. */
  code: string;
  accepted: boolean;
  /** Whether the far end rejected it outright, which is not worth retrying. */
  rejected: boolean;
  text: string;
  controlId: string | null;
}

/**
 * What the far end said.
 *
 * The distinction that decides the delivery's fate: AA is acceptance, AE is
 * the receiving application failing — usually temporary, worth another go — and
 * AR is a refusal, which will be refused identically for ever and belongs in
 * front of a person instead of in a retry loop.
 */
export function readHl7Ack(raw: Buffer | string): Hl7AckVerdict {
  const text = unframeMllp(raw);
  const msa = text.split(/[\r\n]+/).find(line => line.startsWith('MSA')) ?? '';
  const fields = msa.split('|');
  const code = (fields[1] ?? '').trim().toUpperCase();
  return {
    code,
    accepted: code === 'AA' || code === 'CA',
    rejected: code === 'AR' || code === 'CR',
    text: (fields[3] ?? text).slice(0, 400),
    controlId: fields[2] ? fields[2].trim() : null,
  };
}

/**
 * The ASTM records for one transmission, unframed.
 *
 * H, P, O, one R per result, L — the shape every analyser in this laboratory
 * emits, built in the same order so a receiving system written against an
 * analyser accepts it unchanged.
 */
export function buildAstmRecords(message: OutboundMessage, header: OutboundHeader): string[] {
  const now = protocolTimestamp();
  const observed = protocolTimestamp(message.runAt ?? null);
  const control = String(message.kind ?? '') === 'control';
  const clean = (value: string | null | undefined) => String(value ?? '').replace(/[|^&\\\r\n]/g, ' ').trim();

  const records: string[] = [];
  records.push(`H|\\^&|||${clean(header.sendingApplication || 'SECHLIMS')}^1|||||${clean(header.receivingApplication || '')}||P|1|${now}`);
  records.push(`P|1|||${clean(message.patientId || '')}`);
  records.push(`O|1|${clean(message.sampleId)}|${clean(message.sampleId)}|^^^ALL|R|${observed}|||||${control ? 'Q' : 'N'}||||${clean(message.instrument || '')}`);
  let index = 0;
  for (const result of message.results) {
    index++;
    records.push(`R|${index}|^^^${clean(result.code)}|${clean(result.value)}|${clean(result.unit || '')}||${clean(result.flag || '')}||${control ? 'Q' : 'F'}||||${observed}`);
  }
  records.push('L|1|N');
  return records;
}

/** Every record of a transmission, framed, numbered and checksummed in order. */
export function frameAstmRecords(records: string[]): Buffer[] {
  return records.map((record, index) => buildAstmFrame((index + 1) % 8, `${record}\r`));
}
