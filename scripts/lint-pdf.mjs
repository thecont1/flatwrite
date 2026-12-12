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

// scripts/lint-pdf.mjs
// CI gate for a produced PDF.
//
//   (a) every embedded font family is one of the bundled families
//       (core/font-inventory.js) — no system fallback fonts;
//   (b) the text layer round-trips against the source markdown (whitespace
//       normalisation only).
//
//   node scripts/lint-pdf.mjs <file.pdf> [--markdown <src.md>] [--json]
//
// Exit codes: 0 pass, 1 gate failure, 2 usage / tool error.
//
// Strictness is switchable so the same command can run as a report locally:
//   FW_PDF_LINT_MODE=report   → never exit 1, just print the findings
//   FW_PDF_LINT_MODE=strict   → the default
//   FW_PDF_LINT_TEXT_TOLERANCE=0.02  → allowed share of source words that
//                                      may be missing from the text layer

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { FONT_INVENTORY } = require('../core/font-inventory.js');

const USAGE = `Usage: node scripts/lint-pdf.mjs <file.pdf> [options]

Options:
  --markdown <file.md>  source markdown to round-trip the text layer against
  --json                print the result as JSON
  --report              force report mode (never fail the build)
  --strict              force strict mode (fail the build)
  -h, --help            this message

Environment:
  FW_PDF_LINT_MODE=report|strict        default: strict
  FW_PDF_LINT_TEXT_TOLERANCE=<0..1>     default: 0.02
`;

function parseArgs(argv) {
  const options = { json: false, mode: null, markdown: null, input: null, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--markdown': {
        const value = argv[++i];
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new Error('--markdown requires a path');
        }
        options.markdown = value;
        break;
      }
      case '--json': options.json = true; break;
      case '--report': options.mode = 'report'; break;
      case '--strict': options.mode = 'strict'; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }
  options.input = positional[0] || null;
  return options;
}

function runTool(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    // A tool that exits nonzero has NOT completed the inspection, even
    // when it managed to print a header first. Partial stdout is kept
    // in the error for diagnosis, but it must never be parsed as a
    // successful result — main() turns the throw into exit 2.
    const partial = String((err && (err.stderr || err.stdout)) || '').trim().slice(0, 500);
    throw new Error(
      `${command} failed${err && err.status ? ` (exit ${err.status})` : ''}: `
      + `${(err && err.message ? err.message : String(err))}${partial ? ` — ${partial}` : ''}`,
    );
  }
}

/* ── (a) embedded fonts ────────────────────────────────────────────────── */

/**
 * A PDF font name looks like "ABCDEF+Inter-Regular_SemiBold": a 6-letter
 * subset prefix, then the PostScript name. Reduce it to the family so it
 * can be compared against the bundled inventory.
 */
function fontFamilyFromName(name) {
  let base = String(name || '').replace(/^[A-Z]{6}\+/, '');
  base = base.split(/[-_]/)[0];
  return base.replace(/\s+/g, '').toLowerCase();
}

function parsePdffonts(output) {
  const fonts = [];
  const lines = String(output || '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^name\s+type\s+encoding/i.test(line)) continue;
    if (/^-{3,}/.test(line.trim())) continue;
    const columns = line.split(/\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (columns.length < 4) continue;
    const flags = columns[3].split(/\s+/);
    fonts.push({
      name: columns[0],
      type: columns[1],
      encoding: columns[2],
      embedded: (flags[0] || '').toLowerCase() === 'yes',
      subset: (flags[1] || '').toLowerCase() === 'yes',
      unicode: (flags[2] || '').toLowerCase() === 'yes',
    });
  }
  return fonts;
}

function checkEmbeddedFonts(pdfPath) {
  const output = runTool('pdffonts', [pdfPath]);
  const fonts = parsePdffonts(output);
  const bundled = new Set(Object.keys(FONT_INVENTORY).map((name) => name.replace(/\s+/g, '').toLowerCase()));
  const families = [];
  const offenders = [];
  for (const font of fonts) {
    const family = fontFamilyFromName(font.name);
    if (families.indexOf(family) === -1) families.push(family);
    if (!font.embedded) {
      offenders.push({
        name: font.name,
        family,
        type: font.type,
        reason: 'not-embedded',
      });
    } else if (!bundled.has(family)) {
      offenders.push({
        name: font.name,
        family,
        type: font.type,
        reason: 'not-a-bundled-family',
      });
    }
  }
  return {
    ok: offenders.length === 0,
    families,
    fonts,
    offenders,
  };
}

/* ── (b) text round-trip ───────────────────────────────────────────────── */

/**
 * Reduce markdown to the words that are actually rendered, so the comparison
 * against the extracted PDF text is about the text layer and not about the
 * markdown syntax.
 */
function markdownToPlainText(markdown) {
  let text = String(markdown || '');
  text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');       // frontmatter
  /* Literal code (fenced blocks and inline spans) is page text exactly
     as written: a fenced `<widget>` must stay expected text, not be
     erased by the raw-HTML pass below. Park code content behind
     placeholders before any syntax stripping, restore it at the end. */
  const codeSegments = [];
  const park = (literal) => {
    codeSegments.push(literal);
    return `\uE000${codeSegments.length - 1}\uE001`;
  };
  text = text.replace(/```[^\n]*\n([\s\S]*?)(?:\n```|$)/g, (_m, literal) => park(literal));
  text = text.replace(/`([^`\n]+)`/g, (_m, literal) => park(literal));
  /* FlatWrite's own directives never reach the page: the column-width
     comment is consumed before rendering and the break tags become
     layout elements. They are not text, so they must not count as
     missing words — otherwise the gate fails on every document that
     uses the very conventions the skill recommends. */
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');                      // fw-cols and friends
  text = text.replace(/<\/?fw-[a-z-]+\b[^>]*>/g, ' ');              // fw-break, fw-pagebreak, fw-hl
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');                    // raw HTML
  text = text.replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, ' ');   // images: alt text is not page text when the image renders (destination may contain parentheses)
  text = text.replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1');   // links → label
  text = text.replace(/^\s{0,3}\|?[\s:|-]+\|\s*$/gm, ' ');           // table rules
  /* Emphasis/strikethrough markers are REMOVED, not blanked: blanking
     splits `**bold**.` into `bold` + `.` while the PDF carries the
     single token `bold.`. Structural characters (|, #, >) separate
     words, so they still become spaces. */
  text = text.replace(/[*_~]/g, '');
  text = text.replace(/[`|>#]/g, ' ');
  text = text.replace(/^\s*[-+]\s+/gm, ' ');                          // bullet markers
  text = text.replace(/^\s*\d+[.)]\s+/gm, ' ');                       // ordered markers
  text = text.replace(/^\s*>\s?/gm, ' ');                             // quote markers
  text = text.replace(/\uE000(\d+)\uE001/g, (_m, i) => codeSegments[Number(i)] ?? '');
  return text;
}

/**
 * Strip the punctuation that carries markdown meaning, so the source side
 * and the extracted side are compared on words rather than on syntax. The
 * same treatment is applied to both sides. Emphasis markers are removed
 * outright (keeping `bold.` one token); structural characters become
 * separators.
 */
function stripInlineSyntax(text) {
  return String(text || '')
    .replace(/[*_~]/g, '')
    .replace(/[`>#\[\]()|]/g, ' ');
}

function normalizeWords(text) {
  return stripInlineSyntax(text)
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function nonAsciiCharacters(text) {
  const seen = new Set();
  for (const char of String(text || '')) {
    if (char.codePointAt(0) > 127 && !/\s/.test(char)) seen.add(char);
  }
  return Array.from(seen);
}

/**
 * Find the source markdown for a PDF: the --markdown argument, else the
 * sidecar that scripts/render-pdf.mjs writes next to the PDF.
 */
function resolveMarkdown(pdfPath, explicit) {
  if (explicit) return path.resolve(explicit);
  const metaPath = pdfPath.replace(/\.pdf$/i, '') + '.meta.json';
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta && meta.input && fs.existsSync(meta.input)) return meta.input;
  } catch (err) { /* an unreadable sidecar is not fatal */ }
  return null;
}

function checkTextRoundTrip(pdfPath, markdownPath, tolerance) {
  if (!markdownPath) {
    return { ok: true, skipped: true, reason: 'no source markdown given', missingRatio: 0, missingWords: [] };
  }
  const source = fs.readFileSync(markdownPath, 'utf8');
  const extracted = runTool('pdftotext', [pdfPath, '-']);
  const plainSource = markdownToPlainText(source);
  const sourceWords = normalizeWords(plainSource);
  const pdfWords = normalizeWords(extracted);

  const pool = new Map();
  for (const word of pdfWords) pool.set(word, (pool.get(word) || 0) + 1);
  const missing = [];
  for (const word of sourceWords) {
    const available = pool.get(word) || 0;
    if (available > 0) {
      pool.set(word, available - 1);
    } else {
      missing.push(word);
    }
  }
  const ratio = sourceWords.length ? missing.length / sourceWords.length : 0;

  const pdfChars = new Set(Array.from(String(extracted || '')));
  const missingChars = nonAsciiCharacters(plainSource).filter((char) => !pdfChars.has(char));

  return {
    ok: ratio <= tolerance && missingChars.length === 0,
    skipped: false,
    sourceWordCount: sourceWords.length,
    pdfWordCount: pdfWords.length,
    missingRatio: Math.round(ratio * 10000) / 10000,
    tolerance,
    missingWords: missing.slice(0, 40),
    missingNonAsciiCharacters: missingChars,
  };
}

/* ── CLI ───────────────────────────────────────────────────────────────── */

function resolveMode(explicit) {
  if (explicit) return explicit;
  const env = String(process.env.FW_PDF_LINT_MODE || '').toLowerCase();
  if (env === 'report' || env === '0' || env === 'false') return 'report';
  return 'strict';
}

function printHumanSummary(result) {
  const lines = [];
  lines.push(`PDF      ${result.pdf}`);
  lines.push(`Mode     ${result.mode}`);
  lines.push(`Fonts    ${result.fonts.ok ? 'ok' : 'FAILED'} — ${result.fonts.families.join(', ') || '(none)'}`);
  for (const offender of result.fonts.offenders) {
    const why = offender.reason === 'not-embedded'
      ? 'is not embedded in the PDF'
      : 'is not a bundled family';
    lines.push(`  ✗ ${offender.name} (${offender.type}) ${why}`);
  }
  if (result.text.skipped) {
    lines.push(`Text     skipped (${result.text.reason})`);
  } else {
    lines.push(`Text     ${result.text.ok ? 'ok' : 'FAILED'} — ${result.text.missingRatio} of source words missing (tolerance ${result.text.tolerance})`);
    if (result.text.missingWords.length) {
      lines.push(`  missing: ${result.text.missingWords.slice(0, 12).join(' ')}`);
    }
    for (const char of result.text.missingNonAsciiCharacters) {
      lines.push(`  ✗ character ${char} (U+${char.codePointAt(0).toString(16).toUpperCase()}) did not round-trip`);
    }
  }
  lines.push(`Result   ${result.ok ? 'PASS' : 'FAIL'}`);
  process.stdout.write(lines.join('\n') + '\n');
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(String(err.message || err) + '\n\n' + USAGE);
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!options.input) {
    process.stderr.write('A PDF file is required.\n\n' + USAGE);
    return 2;
  }
  const pdfPath = path.resolve(options.input);
  if (!fs.existsSync(pdfPath)) {
    process.stderr.write(`No such file: ${options.input}\n`);
    return 2;
  }
  const mode = resolveMode(options.mode);
  const tolerance = Number.isFinite(Number(process.env.FW_PDF_LINT_TEXT_TOLERANCE))
    ? Number(process.env.FW_PDF_LINT_TEXT_TOLERANCE)
    : 0.02;

  let fonts;
  let text;
  const markdownPath = resolveMarkdown(pdfPath, options.markdown);
  try {
    fonts = checkEmbeddedFonts(pdfPath);
    text = checkTextRoundTrip(pdfPath, markdownPath, tolerance);
  } catch (err) {
    process.stderr.write('lint-pdf failed: ' + (err && err.message ? err.message : String(err)) + '\n');
    return 2;
  }

  const ok = fonts.ok && text.ok;
  const result = {
    ok,
    mode,
    pdf: pdfPath,
    markdown: markdownPath,
    fonts,
    text,
  };

  if (options.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    printHumanSummary(result);
  }
  if (ok) return 0;
  return mode === 'report' ? 0 : 1;
}

export { markdownToPlainText, normalizeWords };

const invokedDirectly = process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  // exitCode, not exit(): immediate exit can truncate piped JSON.
  process.exitCode = main();
}
