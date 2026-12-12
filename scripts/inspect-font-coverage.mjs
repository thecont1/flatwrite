#!/usr/bin/env node
/**
 * flatwrite.md - Minimalist Markdown Editor
 * 
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 * 
 * This file is part of flatwrite.md.
 * flatwrite.md is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published 
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * For commercial, closed-source embedding, and SaaS deployment exemptions,
 * a valid Commercial License Agreement is required. Contact: sales@flatwrite.md
 */

// scripts/inspect-font-coverage.mjs
//
// Report which codepoints each bundled font family actually covers.
//
// The inventory (core/font-inventory.js) declares what each @font-face
// claims; this script reports what the woff2 files really contain, so a
// face can never promise a glyph it does not ship (a .notdef box is worse
// than a system-font fallback).
//
// Usage:
//   node scripts/inspect-font-coverage.mjs [--method auto|fonttools|node|playwright]
//
// Methods:
//   fonttools  — reads the woff2 cmap tables with Python fontTools
//                (`pip install fonttools brotli`). Exact.
//   node       — reads the woff2 cmap tables with the built-in Brotli
//                decompressor in node:zlib. Exact, no dependencies.
//   playwright — renders each codepoint in Chromium and compares it with
//                the same codepoint rendered without the webfont.
//                Approximate: the browser's system fallback chain is not
//                observable, so a fallback glyph can be mistaken for a
//                bundled one. Last resort only.
//
// Exit code is always 0: this is a reporting tool, not a gate.

import { existsSync, readdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const fontDir = resolve(repoRoot, 'public', 'fonts');

// ── Codepoints under inspection ────────────────────────────────────────
const TARGETS = [
  { cp: 0x20b9, ch: '₹', label: '₹ rupee' },
  { cp: 0x00a0, ch: ' ', label: 'nbsp' },
  { cp: 0x2013, ch: '–', label: 'en dash' },
  { cp: 0x2014, ch: '—', label: 'em dash' },
  { cp: 0x2018, ch: '‘', label: 'left quote' },
  { cp: 0x2019, ch: '’', label: 'right quote' },
  { cp: 0x201c, ch: '“', label: 'left double quote' },
  { cp: 0x201d, ch: '”', label: 'right double quote' },
  { cp: 0x2022, ch: '•', label: 'bullet' },
  { cp: 0x2212, ch: '−', label: 'minus' },
  { cp: 0x20ac, ch: '€', label: 'euro' },
];

const CURRENCY_BLOCK = { from: 0x20a0, to: 0x20cf };

// ── Arguments ──────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const methodArg = (() => {
  const i = argv.indexOf('--method');
  return i !== -1 && argv[i + 1] ? argv[i + 1] : 'auto';
})();

// ── Inventory ──────────────────────────────────────────────────────────
const { FONT_INVENTORY } = await import('file://' + resolve(repoRoot, 'core', 'font-inventory.js'));

// ── Method A: fontTools cmap ───────────────────────────────────────────
const PY_PROBE = `
import glob, json, os, sys
from fontTools.ttLib import TTFont

font_dir = sys.argv[1]
targets = [int(t, 16) for t in sys.argv[2].split(',')]
out = {}
for path in sorted(glob.glob(os.path.join(font_dir, '*.woff2'))):
    font = TTFont(path, lazy=True)
    cmap = font.getBestCmap()
    out[os.path.basename(path)] = {
        'targets': sorted(cp for cp in targets if cp in cmap),
        'currency': sorted(cp for cp in cmap if 0x20A0 <= cp <= 0x20CF),
        'italic': bool(font.get('head').macStyle & 2),
        'axes': [a.axisTag for a in font['fvar'].axes] if 'fvar' in font else [],
    }
print(json.dumps(out))
`;

/**
 * Pick a Python interpreter that can import fontTools.
 * FONT_TOOLS_PYTHON wins if it is set.
 */
function findFontToolsPython() {
  const candidates = [];
  if (process.env.FONT_TOOLS_PYTHON) candidates.push(process.env.FONT_TOOLS_PYTHON);
  candidates.push('python3', 'python3.13', 'python3.14', 'python3.12', 'python');
  for (const py of candidates) {
    try {
      execFileSync(py, ['-c', 'import fontTools, brotli'], { stdio: 'ignore' });
      return py;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function inspectWithFontTools() {
  const py = findFontToolsPython();
  if (!py) return null;
  const scriptPath = join(mkdtempSync(join(tmpdir(), 'fw-fontprobe-')), 'probe.py');
  writeFileSync(scriptPath, PY_PROBE);
  try {
    const stdout = execFileSync(
      py,
      [scriptPath, fontDir, TARGETS.map((t) => t.cp.toString(16)).join(',')],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );
    return { method: `fontTools (${py})`, exact: true, data: JSON.parse(stdout) };
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

// ── Method B: woff2 cmap reader (node:zlib only) ───────────────────────
// The reader lives in scripts/lib/woff2-cmap.mjs so the test suite can
// check the inventory against what the files really contain.
import { readWoff2Cmap } from './lib/woff2-cmap.mjs';

function inspectWithNode() {
  const data = {};
  for (const file of readdirSync(fontDir).filter((f) => f.endsWith('.woff2')).sort()) {
    const cmap = readWoff2Cmap(readFileSync(join(fontDir, file)));
    data[file] = {
      targets: TARGETS.map((t) => t.cp).filter((cp) => cmap.has(cp)),
      currency: [...cmap]
        .filter((cp) => cp >= CURRENCY_BLOCK.from && cp <= CURRENCY_BLOCK.to)
        .sort((a, b) => a - b),
    };
  }
  return { method: 'woff2 cmap reader (node:zlib Brotli)', exact: true, data };
}

// ── Method C: Chromium rendering (approximate) ──────────────────────────
async function inspectWithPlaywright() {
  const { chromium } = await import('@playwright/test');
  // Only enumerated font files may be served, by exact basename.
  // join(fontDir, decodeURIComponent(url)) without that check is a
  // path-traversal read of any file the process can open (../.env).
  const allowedFiles = new Set(readdirSync(fontDir).filter((f) => f.endsWith('.woff2')));
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/' || url === '/probe.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><style id="s"></style><body>probe</body>');
      return;
    }
    let name;
    try {
      name = decodeURIComponent(url).replace(/^\//, '');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (!allowedFiles.has(name)) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      res.writeHead(200, { 'content-type': 'font/woff2' });
      res.end(readFileSync(join(fontDir, name)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
  await page.goto(`http://localhost:${port}/probe.html`);

  const files = readdirSync(fontDir).filter((f) => f.endsWith('.woff2')).sort();
  const data = {};

  for (const file of files) {
    await page.evaluate(
      ([fileName]) => {
        document.querySelector('#s').textContent =
          `@font-face{font-family:'Probe';font-display:block;src:url('/${fileName}') format('woff2');}` +
          `@font-face{font-family:'Ref';font-display:block;src:url('/${fileName}') format('woff2');unicode-range:U+E000-10FFFF;}`;
      },
      [file]
    );
    await page.evaluate(async () => {
      await document.fonts.load('44px "Probe"');
      await document.fonts.ready;
    });

    // A codepoint counts as covered when the webfont renders it differently
    // from the font's own .notdef box AND from the same codepoint rendered
    // with the webfont out of the candidate set.
    const render = (family, text) =>
      page.evaluate(
        ([f, t]) => {
          const c = document.createElement('canvas');
          c.width = 96;
          c.height = 72;
          const x = c.getContext('2d');
          x.fillStyle = '#fff';
          x.fillRect(0, 0, c.width, c.height);
          x.fillStyle = '#000';
          x.font = `44px "${f}"`;
          x.textBaseline = 'top';
          x.fillText(t, 6, 6);
          const d = x.getImageData(0, 0, c.width, c.height).data;
          let h = 5381;
          let ink = 0;
          for (let i = 0; i < d.length; i++) {
            h = ((h * 33) ^ d[i]) >>> 0;
            if (d[i] < 200) ink++;
          }
          return `${h.toString(16)}/${ink}/${x.measureText(t).width.toFixed(2)}`;
        },
        [family, text]
      );

    const covered = [];
    const currency = [];
    const notdef = await render('Probe', '');
    const probeAll = async (ch) => {
      const withFont = await render('Probe', ch);
      const withoutFont = await render('Ref', ch);
      return withFont !== notdef && withFont !== withoutFont;
    };
    for (const t of TARGETS) {
      if (await probeAll(t.ch)) covered.push(t.cp);
    }
    for (let cp = CURRENCY_BLOCK.from; cp <= CURRENCY_BLOCK.to; cp++) {
      if (await probeAll(String.fromCodePoint(cp))) currency.push(cp);
    }
    data[file] = { targets: covered, currency };
    }

    return { method: 'Chromium rendering (Playwright, approximate)', exact: false, data };
  } finally {
    // Launch failure included: the server must never outlive the probe.
    if (browser) await browser.close().catch(() => {});
    await new Promise((r) => server.close(r));
  }
}

// ── Report ─────────────────────────────────────────────────────────────
function buildReport(perFile) {
  const rows = [];
  for (const [family, faces] of Object.entries(FONT_INVENTORY)) {
    const covered = new Set();
    const currency = new Set();
    const faceOf = {};
    for (const face of faces) {
      const info = perFile[face.file];
      if (!info) continue;
      for (const cp of info.targets || []) {
        covered.add(cp);
        if (!faceOf[cp]) faceOf[cp] = face.file;
      }
      for (const cp of info.currency || []) currency.add(cp);
    }
    rows.push({ family, faces, covered, currency, faceOf });
  }
  return rows;
}

function printTable(rows) {
  const header = ['Family', ...TARGETS.map((t) => t.label)];
  const cells = rows.map((row) => [
    row.family,
    ...TARGETS.map((t) => (row.covered.has(t.cp) ? 'Y' : '·')),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...cells.map((c) => String(c[i]).length))
  );
  const line = (parts) => parts.map((p, i) => String(p).padEnd(widths[i])).join('  ').trimEnd();
  console.log(line(header));
  console.log(widths.map((w) => '─'.repeat(w)).join('  '));
  for (const c of cells) console.log(line(c));
  console.log('\nY = covered by a bundled face · = not in any bundled face');
}

function printDetails(rows) {
  console.log('\nPer-family detail');
  console.log('────────────────');
  for (const row of rows) {
    const rupeeFace = row.faceOf[0x20b9];
    console.log(`\n${row.family}`);
    console.log(`  faces: ${row.faces.map((f) => `${f.style} ${f.weight} → ${f.file}`).join(', ')}`);
    console.log(`  currency block U+20A0-20CF: ${row.currency.size} glyph(s) in the bundled files`);
    console.log(
      `  rupee (U+20B9): ${row.covered.has(0x20b9) ? `covered by ${rupeeFace}` : 'NOT COVERED by any bundled face'}`
    );
    const missing = TARGETS.filter((t) => !row.covered.has(t.cp)).map((t) => t.label);
    console.log(`  missing of the inspected set: ${missing.length ? missing.join(', ') : 'none'}`);
  }
}

// ── Main ───────────────────────────────────────────────────────────────
if (!existsSync(fontDir)) {
  console.error(`font directory not found: ${fontDir}`);
  process.exit(1);
}

let result = null;
if (methodArg === 'auto' || methodArg === 'fonttools') {
  result = inspectWithFontTools();
  if (!result && methodArg === 'fonttools') {
    console.error('fontTools is not available. Install it with: pip install fonttools brotli');
    console.error('(or re-run with --method node / --method playwright)');
    process.exit(1);
  }
}
if (!result && (methodArg === 'auto' || methodArg === 'node')) {
  result = inspectWithNode();
}
if (!result) {
  result = await inspectWithPlaywright();
}

const rows = buildReport(result.data);

console.log(`Font coverage inspection — method: ${result.method}`);
if (!result.exact) {
  console.log('  NOTE: this method is approximate — the browser fallback chain can hide a missing glyph.');
}
console.log(`Font directory: ${fontDir}\n`);
printTable(rows);
printDetails(rows);

const missingRupee = rows.filter((r) => !r.covered.has(0x20b9)).map((r) => r.family);
console.log(
  '\nRupee (U+20B9) not available in the bundled files for:',
  missingRupee.length ? missingRupee.join(', ') : 'none — every family ships it'
);
