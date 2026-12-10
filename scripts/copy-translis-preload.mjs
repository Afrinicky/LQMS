#!/usr/bin/env node
// Copies the TransLis Electron files that the TypeScript build does not
// produce into the compiled output, beside main.js, so electron-builder
// packages them at the paths main.js references.
//
// The preload: the root package is ESM, so a preload compiled from TypeScript
// would be treated as ESM by Node and rejected by Electron. Same reasoning as
// scripts/copy-preload.mjs.
//
// The tray icon: it is read from disk at runtime, and build-resources is a
// BUILD resource — electron-builder takes the application icon from it and
// packages none of it. Left there, the file did not exist in an installed
// TransLis, the tray fell back to an empty image, and the entry sat in the
// Windows tray with its tooltip and no icon at all.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const out = path.join(root, 'dist-translis-electron', 'translis', 'electron');

const FILES = [
  [path.join(root, 'translis', 'electron', 'preload.cjs'), 'preload.cjs'],
  [path.join(root, 'build-resources', 'translis', 'tray.png'), 'tray.png'],
  // The live transmission window the tray opens. Loaded from disk beside
  // main.js, so it travels the same way the preload does.
  [path.join(root, 'translis', 'electron', 'live.html'), 'live.html'],
  [path.join(root, 'translis', 'electron', 'live.js'), 'live.js'],
];

fs.mkdirSync(out, { recursive: true });
for (const [src, name] of FILES) {
  if (!fs.existsSync(src)) {
    console.error(`copy-translis-preload: source not found: ${src}`);
    process.exit(1);
  }
  const dst = path.join(out, name);
  fs.copyFileSync(src, dst);
  console.log(`copy-translis-preload: wrote ${path.relative(root, dst)}`);
}
