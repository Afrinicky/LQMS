#!/usr/bin/env node
// Copies the Electron files the TypeScript build does not produce into the
// compiled output, beside main.js, so electron-builder packages them into
// resources/app.asar at the paths main.js references.
//
// The preload: hand-authored CommonJS, because the root package is ESM and a
// preload compiled from TypeScript would be rejected by Electron.
//
// The tray icon: read from disk at runtime. build-resources is a BUILD
// resource that electron-builder packages none of, so left there the file
// would not exist in an installed SECH_LIMS and the tray would carry its
// menu with no icon — the same fault TransLis had.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const out = path.join(root, 'dist-electron', 'electron');

const FILES = [
  [path.join(root, 'electron', 'preload.cjs'), 'preload.cjs'],
  [path.join(root, 'build-resources', 'tray.png'), 'tray.png'],
];

fs.mkdirSync(out, { recursive: true });
for (const [src, name] of FILES) {
  if (!fs.existsSync(src)) {
    console.error(`copy-preload: source not found: ${src}`);
    process.exit(1);
  }
  const dst = path.join(out, name);
  fs.copyFileSync(src, dst);
  console.log(`copy-preload: wrote ${path.relative(root, dst)}`);
}
