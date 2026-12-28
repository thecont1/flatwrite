#!/usr/bin/env node
/**
 * Local measurement/smoke harness for webpage import.
 *
 * Default mode reads the synthetic fixtures under test/fixtures/webpage-import/
 * and, once public/webpage-import.js exists, times browser-local conversion.
 * Live mode is intentionally opt-in:
 *
 *   FW_WEBPAGE_IMPORT_LIVE=1 FW_WEBPAGE_IMPORT_BASE=http://127.0.0.1:4173 \
 *     bun scripts/smoke-webpage-import.mjs --live
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');
const turndownPluginGfm = require('turndown-plugin-gfm');
const LIBS = { Readability, TurndownService, turndownPluginGfm };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'webpage-import');

const FIXTURES = [
  ['simple-article', 'simple-article.html', 'html', 'text/html; charset=utf-8'],
  ['technical-docs', 'technical-docs.html', 'html', 'text/html; charset=utf-8'],
  ['lazy-media', 'lazy-media.html', 'html', 'text/html; charset=utf-8'],
  ['math-article', 'math-article.html', 'html', 'text/html; charset=utf-8'],
  ['thin-shell', 'thin-shell.html', 'html', 'text/html; charset=utf-8'],
  ['captcha', 'captcha.html', 'html', 'text/html; charset=utf-8'],
  ['semantic-main', 'semantic-main.html', 'html', 'text/html; charset=utf-8'],
  ['malformed', 'malformed.html', 'html', 'text/html; charset=utf-8'],
  ['hostile', 'hostile.html', 'html', 'text/html; charset=utf-8'],
  ['markdown-passthrough', 'markdown-response.md', 'markdown', 'text/markdown; charset=utf-8'],
  ['base-href', 'base-href.html', 'html', 'text/html; charset=utf-8'],
  ['legacy-encoding', 'legacy-encoding.html', 'html', 'text/html; charset=utf-8'],
];

const LIVE_URLS = [
  'https://example.com/',
  'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
  'https://react.dev/learn',
  'https://en.wikipedia.org/wiki/Markdown',
  'https://scroll.in/article/1097662/prashant-panjiars-ayodhya-epicentre-of-a-divide-is-a-testament-to-the-power-of-photographs',
];

function parseArgs(argv) {
  const args = { live: false, json: false, base: process.env.FW_WEBPAGE_IMPORT_BASE || 'http://127.0.0.1:4173' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') args.live = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--base') args.base = argv[++i];
    else if (arg.startsWith('--base=')) args.base = arg.slice('--base='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: bun scripts/smoke-webpage-import.mjs [--live] [--base URL] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

async function loadConverter() {
  try {
    return await import('../public/webpage-import.js');
  } catch (error) {
    if (error && error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

async function makeDomContext() {
  try {
    const linkedom = await import('linkedom');
    return {
      parseHTML(html) {
        const looksLikeDocument = /^\s*(<!doctype\s+html|<html[\s>])/i.test(html);
        const wrapped = looksLikeDocument ? html : `<!doctype html><html><head></head><body>${html}</body></html>`;
        return linkedom.parseHTML(wrapped).document;
      },
    };
  } catch {
    return null;
  }
}

async function convertIfAvailable(converter, domContext, input) {
  if (!converter || !converter.convertWebpageBytes || !domContext) {
    return { skipped: true, reason: !converter ? 'webpage-import module unavailable' : 'DOM context unavailable' };
  }
  const started = performance.now();
  try {
    const result = await converter.convertWebpageBytes({ ...input, domContext, libs: LIBS });
    return {
      skipped: false,
      conversionMs: performance.now() - started,
      outputBytes: Buffer.byteLength(result.markdown || '', 'utf8'),
      extractionMode: result.extraction && result.extraction.mode,
      warnings: Array.isArray(result.warnings) ? result.warnings.length : 0,
      title: result.metadata && result.metadata.title || null,
    };
  } catch (error) {
    return {
      skipped: false,
      conversionMs: performance.now() - started,
      error: error && error.code || 'CONVERSION_FAILED',
      message: error && error.message || String(error),
    };
  }
}

function record(base, extra = {}) {
  return {
    name: base.name,
    url: base.url || null,
    inputBytes: base.inputBytes,
    fetchMs: base.fetchMs ?? null,
    conversion: base.conversion || { skipped: true, reason: 'not run' },
    ...extra,
  };
}

async function localRun(converter, domContext) {
  const rows = [];
  for (const [name, file, kind, contentType] of FIXTURES) {
    const bytes = await readFile(path.join(FIXTURE_DIR, file));
    const conversion = await convertIfAvailable(converter, domContext, {
      bytes,
      contentType,
      finalUrl: `https://fixture.example/${file}`,
      kind,
    });
    rows.push(record({
      name,
      inputBytes: bytes.byteLength,
      fetchMs: 0,
      conversion,
    }));
  }
  return rows;
}

async function liveRun(converter, domContext, baseUrl) {
  const endpoint = new URL('/api/fetch-webpage', baseUrl).href;
  const rows = [];
  for (const url of LIVE_URLS) {
    const started = performance.now();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const fetchMs = performance.now() - started;
    if (!response.ok) {
      rows.push(record({ name: url, url, fetchMs, inputBytes: 0, conversion: { skipped: true, reason: `endpoint ${response.status}` } }));
      continue;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const conversion = await convertIfAvailable(converter, domContext, {
      bytes,
      contentType: response.headers.get('x-flatwrite-source-content-type') || '',
      finalUrl: response.headers.get('x-flatwrite-source-url') || url,
      kind: response.headers.get('x-flatwrite-webpage-kind') || 'html',
    });
    rows.push(record({ name: url, url, fetchMs, inputBytes: bytes.byteLength, conversion }));
  }
  return rows;
}

function printTable(rows) {
  console.log('name\tinputBytes\tfetchMs\tconversionMs\toutputBytes\tmode\twarnings');
  for (const row of rows) {
    const c = row.conversion || {};
    const conversionMs = c.skipped ? '-' : c.conversionMs.toFixed(1);
    const outputBytes = c.error ? c.error : (c.skipped ? '-' : c.outputBytes);
    const mode = c.error ? '-' : (c.skipped ? '-' : c.extractionMode || '-');
    const warnings = c.error ? '-' : (c.skipped ? '-' : c.warnings);
    const fetchMs = row.fetchMs === null ? '-' : row.fetchMs.toFixed(1);
    console.log([row.name, row.inputBytes, fetchMs, conversionMs, outputBytes, mode, warnings].join('\t'));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const live = args.live || process.env.FW_WEBPAGE_IMPORT_LIVE === '1';
  if (live && !process.env.FW_WEBPAGE_IMPORT_LIVE && !args.live) {
    throw new Error('Live mode requires --live or FW_WEBPAGE_IMPORT_LIVE=1');
  }
  const converter = await loadConverter();
  const domContext = await makeDomContext();
  const rows = live ? await liveRun(converter, domContext, args.base) : await localRun(converter, domContext);
  if (args.json) console.log(JSON.stringify(rows, null, 2));
  else printTable(rows);
  const skipped = rows.filter(row => row.conversion && row.conversion.skipped).length;
  if (skipped) {
    const summary = `conversion skipped for ${skipped}/${rows.length} row(s)`;
    if (args.json) console.error(summary);
    else console.log(summary);
  }
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
