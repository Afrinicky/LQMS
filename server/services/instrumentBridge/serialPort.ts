/**
 * The serial ports this computer has, and what it means when one will not open.
 *
 * ----------------------------------------------------------------------------
 * Why this exists
 * ----------------------------------------------------------------------------
 * A laboratory wired a Sysmex XN-550 to a host with a serial cable, pointed
 * the link at COM4, and the log filled with this, every fifteen seconds, for
 * as long as anybody watched it:
 *
 *     COM4 could not be opened: Open (SetCommState): Unknown error code 31
 *
 * That line is true and completely useless. Nobody standing at a bench knows
 * that 31 is ERROR_GEN_FAILURE, that SetCommState is the third of four calls
 * Windows makes when a port is opened, or — the part that actually matters —
 * that reaching SetCommState at all means the port EXISTS and was opened, and
 * that what failed was configuring the device behind it. The fault is not the
 * COM number and not the cable: it is the adapter or its driver.
 *
 * Windows reports where it gave up, and where it gave up is the diagnosis:
 *
 *   "Opening COM4: File not found"        there is no such port on this
 *                                         computer. Usually the COM number
 *                                         was read off the ANALYSER's own
 *                                         screen, which is the analyser's
 *                                         port, not this computer's.
 *
 *   "Opening COM4: Access denied"         the port is real and another
 *                                         program already holds it.
 *
 *   "Open (GetCommState): ..."            the port opened but will not
 *   "Open (SetCommState): ..."            accept settings. The device behind
 *                                         it is not working — which is a
 *                                         different problem from every other
 *                                         one on this list, and needs Device
 *                                         Manager rather than this screen.
 *
 * Of those, SetCommState failing with 31 has one overwhelmingly common cause
 * in the field: a cheap USB-to-serial adapter whose chip is a counterfeit of
 * the one its driver expects. Windows enumerates the port, shows it in the
 * port list, lets it be opened — and then refuses to configure it, usually
 * with a warning triangle and "This device cannot start (Code 10)" against it
 * in Device Manager. No setting on this screen can mend that, so the link
 * says so instead of inviting somebody to try every baud rate in turn.
 *
 * Error 87 is the opposite case and must not be confused with it: there the
 * driver is working and has rejected the SETTINGS, so the settings are worth
 * changing.
 */
type PortRow = { path: string; label: string | null };

export interface SerialFault {
  /** What happened, for somebody standing at the bench. */
  note: string;
  /** What to do about it. */
  fix: string | null;
  /** A few words for the link's state line. */
  label: string;
  /**
   * Can this come right on its own, if the link keeps trying?
   *
   * A port that appears when the analyser is switched on can. An adapter
   * Windows refuses to configure cannot, and retrying it every fifteen
   * seconds for a weekend writes thousands of identical lines into the log
   * and tells nobody anything they did not know after the first one.
   */
  transient: boolean;
}

/** The ports this computer can see, with the names Windows gives them. */
export async function listSerialPorts(): Promise<{ ports: PortRow[]; note: string | null }> {
  try {
    const { SerialPort } = await import('serialport');
    const ports = await SerialPort.list();
    return {
      ports: ports.map(port => ({
        path: port.path,
        // friendlyName is Windows' own description of the device — "USB
        // Serial Port (COM3)", "Prolific USB-to-Serial Comm Port (COM4)" —
        // and is what tells one identical adaptor from another, and a real
        // serial port from a Bluetooth one. It is not on every platform's
        // port record, which is why it is read defensively.
        label: [port.manufacturer, (port as { friendlyName?: string }).friendlyName ?? port.pnpId]
          .filter(Boolean).join(' · ') || null,
      })),
      note: ports.length ? null : 'This computer reports no serial ports. Type the port in if the analyser is not powered on yet.',
    };
  } catch (error) {
    /*
     * Not an error to shout about. A host with no serial driver, or one whose
     * operating system will not enumerate ports, can still run a cabled link:
     * the port is simply typed in.
     */
    return { ports: [], note: `The port list could not be read here (${(error as Error).message}). Type the port in instead.` };
  }
}

/** "COM3, COM4 (Prolific USB-to-Serial Comm Port)", or nothing at all. */
function nameThePorts(ports: PortRow[]): string {
  if (!ports.length) return '';
  return ports.map(port => (port.label ? `${port.path} (${port.label})` : port.path)).join(', ');
}

/** What this computer calls the device behind a port, where it says. */
function deviceBehind(path: string, ports: PortRow[]): string | null {
  const found = ports.find(port => port.path.toLowerCase() === path.toLowerCase());
  return found?.label ?? null;
}

/**
 * Turn what the operating system said into something a laboratory can act on.
 *
 * `ports` is what this computer could see at the moment of the failure, not
 * when the link was configured. An adapter that has fallen off the bus is
 * absent from that list, and saying so is half the answer.
 */
export function describeSerialFault(path: string, message: string, ports: PortRow[]): SerialFault {
  const said = String(message ?? '');
  const known = ports.some(port => port.path.toLowerCase() === path.toLowerCase());
  const visible = nameThePorts(ports);
  const device = deviceBehind(path, ports);

  /* ----------------------------------------------------------------------
     The port opened, and then would not take its settings.
     ----------------------------------------------------------------------
     Windows says so as a failure of GetCommState or SetCommState. Linux and
     macOS say it as an ioctl that the device would not answer — most often
     while setting the baud rate. They are the same fault and get the same
     answer: the port is real, the configuring of it is what failed.
     ---------------------------------------------------------------------- */
  if (/Open \((?:Set|Get)CommState\)/i.test(said)
    || /inappropriate ioctl|setting custom baud rate|Error: Inappropriate/i.test(said)) {
    // 87 means the driver is working and has refused these particular
    // settings. Everything else means the driver is not working.
    const badSettings = /parameter is incorrect/i.test(said) || /code 87\b/.test(said);
    if (badSettings) {
      return {
        label: 'The adapter will not take these settings',
        note: `${path} opened, but the port refused the settings it was given. The port and the cable are not the `
          + 'problem; one of the baud rate, data bits, parity or stop bits is something this adapter cannot do.',
        fix: 'Set the link to 9600 baud, 8 data bits, no parity, 1 stop bit — which every analyser here supports — '
          + 'and work up from there to match the analyser\'s service menu.',
        transient: false,
      };
    }
    return {
      label: 'The adapter is not working',
      note: `${path} exists on this computer and was opened, but Windows would not configure it`
        + `${device ? `. The device behind it is "${device}"` : ''}. That is a fault in the adapter or its driver, `
        + 'not in the cable, the COM number or any setting on this screen — a working port accepts 9600 8-N-1 '
        + 'without complaint. A USB-to-serial adapter whose chip is a counterfeit of the one its driver expects '
        + 'behaves in exactly this way: it appears in the port list, it opens, and it refuses every setting.',
      fix: `Open Device Manager on this computer and look at ${path} under Ports (COM & LPT). If it carries a warning `
        + 'triangle, or its properties read "This device cannot start (Code 10)", the adapter or its driver is at '
        + 'fault: unplug it and plug it back in, then install the manufacturer\'s own driver, and if it still '
        + 'refuses, use a different adapter. An FTDI-based one is the safe choice.',
      transient: false,
    };
  }

  /* ----------------------------------------------------------------------
     There is no such port here.
     ---------------------------------------------------------------------- */
  if (/File not found|no such file|cannot find/i.test(said)) {
    return {
      label: `No port called ${path}`,
      note: `This computer has no port called ${path}`
        + (visible ? `. The ports it can see now are: ${visible}.` : ', and reports no serial ports at all.')
        + ' The COM number shown in the analyser\'s own service menu is the port on the ANALYSER, not on this '
        + 'computer; the two are almost never the same number.',
      fix: visible
        ? 'Set the link to one of the ports listed above — the one whose description names the adapter the cable is plugged into.'
        : 'Plug the serial cable in, switch the analyser on, and check that the adapter appears in Device Manager under Ports (COM & LPT).',
      transient: true,
    };
  }

  /* ----------------------------------------------------------------------
     Something else already has it.
     ---------------------------------------------------------------------- */
  if (/permission denied/i.test(said)) {
    return {
      label: `This computer will not let the application open ${path}`,
      note: `${path} exists, but the account this application runs under is not allowed to open it. That is a `
        + 'permission on the port itself, not a fault in the cable, the adapter or the analyser.',
      fix: 'On Linux, add the account to the "dialout" group and sign in again. On Windows, run the application '
        + 'as a user who may use the port.',
      transient: true,
    };
  }

  if (/access denied|resource busy|cannot open|busy/i.test(said)) {
    return {
      label: `${path} is held by another program`,
      note: `${path} is already open in another program. A serial port carries one program at each end, and two `
        + 'programs on one computer cannot share it: what the other program receives does not reach anything else '
        + 'on this machine. On a BT1500 PC the other program is almost always the analyser\'s own software.',
      fix: 'Either run this link on the computer at the other end of the cable, or install a linked pair of virtual '
        + 'ports on this one and have the other program send into one while this link reads the other.',
      transient: true,
    };
  }

  /* ----------------------------------------------------------------------
     Anything else, said as plainly as it can be.
     ---------------------------------------------------------------------- */
  return {
    label: `${path} could not be opened`,
    note: `${path} could not be opened: ${said}`
      + (known || !visible ? '' : `. This computer can see ${visible}.`),
    fix: null,
    transient: true,
  };
}

/**
 * Actually try the port, and say what happened.
 *
 * What "Try one" used to do for a cabled analyser was recite the settings
 * back — port, baud, data bits, parity — and declare the cable open. It never
 * touched the port. A laboratory could run the diagnostic against an adapter
 * Windows would not configure, read "The cable is open", and be no wiser.
 *
 * This opens the port with exactly the settings the link uses, closes it
 * again at once, and reports what the operating system said. It is the one
 * question worth asking, and the only way to ask it is to ask it.
 */
export async function probeSerialPort(settings: {
  path: string; baudRate: number; dataBits: number; stopBits: number; parity: string; rtscts: boolean;
}): Promise<{ ok: boolean; note: string; fix: string | null }> {
  const { ports } = await listSerialPorts();
  let SerialPort: any;
  try {
    ({ SerialPort } = await import('serialport'));
  } catch {
    return {
      ok: false,
      note: 'The serial driver is not installed on this computer, so a cabled analyser cannot be opened.',
      fix: "Install the application's dependencies and start it again.",
    };
  }

  return new Promise(resolve => {
    let port: any;
    try {
      port = new SerialPort({
        path: settings.path,
        baudRate: settings.baudRate,
        dataBits: settings.dataBits as 7 | 8,
        stopBits: settings.stopBits as 1 | 2,
        parity: settings.parity as 'none' | 'even' | 'odd',
        rtscts: settings.rtscts,
        autoOpen: false,
      });
    } catch (error) {
      const fault = describeSerialFault(settings.path, (error as Error).message, ports);
      return resolve({ ok: false, note: fault.note, fix: fault.fix });
    }

    // A port left open by a diagnostic is a port the link itself cannot have.
    const done = (answer: { ok: boolean; note: string; fix: string | null }) => {
      try { port.close(() => undefined); } catch { /* it never opened */ }
      resolve(answer);
    };

    port.open((error: Error | null) => {
      if (error) {
        const fault = describeSerialFault(settings.path, error.message, ports);
        return done({ ok: false, note: fault.note, fix: fault.fix });
      }
      const device = ports.find(row => row.path.toLowerCase() === settings.path.toLowerCase())?.label;
      done({
        ok: true,
        note: `${settings.path} opened at ${settings.baudRate} ${settings.dataBits}`
          + `${String(settings.parity)[0].toUpperCase()}${settings.stopBits}`
          + `${device ? ` on ${device}` : ''}, and closed again. The port and its adapter are working.`
          + ' Whether results arrive now depends on the analyser sending them, and on every one of these'
          + " settings matching the analyser's own service menu.",
        fix: null,
      });
    });
  });
}
