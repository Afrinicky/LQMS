/**
 * Handing the extension to a bench.
 *
 * A laboratory should not have to find a folder on a server to install this.
 * The settings screen offers a download, and what comes back is the extension
 * already pointed at THIS host: the address is written into the package at the
 * moment it is built, so the person at the bench loads it and enters a pairing
 * code, and nothing else needs configuring.
 *
 * The archiver is imported lazily for the reason documented beside every other
 * lazy archiver load in this codebase — a top-level import breaks the packaged
 * Electron app under app.asar.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import { createZipArchive } from '../../utils/zipArchive.js';

/** Where the extension's source sits, however this server was started. */
export function extensionRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../extension'),        // tsx, from server/services/resultFiller
    path.resolve(here, '../../../../extension'),     // compiled, from dist-server/server/services/resultFiller
    path.resolve(process.cwd(), 'extension'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) return candidate;
  }
  throw new Error('The extension source folder could not be found on this host.');
}

/** Files that belong in a package a person installs. */
function collect(dir: string, base = ''): Array<{ absolute: string; name: string }> {
  const out: Array<{ absolute: string; name: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const absolute = path.join(dir, entry.name);
    const name = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collect(absolute, name));
    else out.push({ absolute, name });
  }
  return out;
}

export interface PackageOptions {
  /** The API address the extension should talk to, written into its defaults. */
  host: string;
  /**
   * The name of the system handing this out. SECHLIMS by default, and TransLis
   * where the standalone middleware is serving it.
   */
  product?: string;
}

/**
 * The version of the extension this host holds.
 *
 * A side-loaded extension does not update itself: Chrome only does that for
 * one installed from its store or by enterprise policy. So the host says
 * which version it has, the extension compares that with its own, and a
 * browser running an older one is told — once, where somebody will see it,
 * with the new package one click away. Silence here is how a laboratory ends
 * up running six different versions of the filler without knowing it.
 */
export function packagedExtensionVersion(): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot(), 'manifest.json'), 'utf8'));
    const version = String(manifest?.version ?? '').trim();
    return version || null;
  } catch {
    return null;
  }
}

/**
 * Is `available` a later version than `installed`?
 *
 * Compared number by number, so 1.10.0 is after 1.9.0 — which a string
 * comparison gets backwards, and getting it backwards would nag every
 * browser that is already up to date.
 */
export function isNewerVersion(available: string | null, installed: string | null): boolean {
  if (!available || !installed) return false;
  const parts = (value: string) => value.split('.').map(part => Number.parseInt(part, 10) || 0);
  const left = parts(available);
  const right = parts(installed);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

/** Files whose text is rewritten on the way into the package. */
const TEXT = /\.(js|html|json|css|md|txt)$/i;

/**
 * Put the right product name into the extension's own wording.
 *
 * Only the standalone uppercase word, and only in text files. The extension
 * also carries the name in lower case inside storage keys, DOM element ids and
 * a window flag — `sechlims-result-filler-bubble`, `sechlimsShowAnyway` — and
 * renaming those would be a behaviour change: a browser already enrolled would
 * stop recognising its own stored session, and the bubble would mount twice.
 *
 * So the rule is a case-sensitive word match, which reaches all sixty-four
 * places the extension says the name to a person and none of the places it
 * says it to itself. For SECHLIMS the substitution is the word for itself, so
 * what it hands out is unchanged.
 */
function brand(text: string, product: string): string {
  return text.replace(/\bSECHLIMS\b/g, product);
}

export async function packageExtension(res: Response, options: PackageOptions): Promise<void> {
  const root = extensionRoot();
  const files = collect(root);
  const host = String(options.host ?? '').replace(/\/+$/, '');
  const product = String(options.product ?? 'SECHLIMS').trim() || 'SECHLIMS';
  const slug = product.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-result-filler.zip"`);

  const archive = await createZipArchive({ zlib: { level: 9 } });
  archive.on('error', (error: unknown) => { throw error; });
  archive.pipe(res);

  for (const file of files) {
    // One file carries the host, and it is generated rather than edited in
    // place, so the source folder on the server stays exactly as shipped.
    if (file.name === 'config.js') continue;
    if (TEXT.test(file.name)) {
      archive.append(brand(fs.readFileSync(file.absolute, 'utf8'), product), { name: file.name });
    } else {
      archive.file(file.absolute, { name: file.name });
    }
  }

  archive.append(
    `/* Written by ${product} when this package was downloaded. */\n`
    + `export const DEFAULT_HOST = ${JSON.stringify(host)};\n`
    + `export const PACKAGED_AT = ${JSON.stringify(new Date().toISOString())};\n`,
    { name: 'config.js' },
  );

  await archive.finalize();
}
