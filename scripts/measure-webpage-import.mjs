#!/usr/bin/env node
/**
 * Phase 10 measurement harness — real Chromium, native DOMParser path.
 *
 * Unlike scripts/smoke-webpage-import.mjs (Bun + linkedom diagnostics),
 * this drives Playwright Chromium so conversion timings reflect the
 * release path: vendored Readability/Turndown on the browser's own
 * DOMParser. Endpoint fetch time and conversion time are recorded
 * separately, per the plan's measurement contract.
 *
 * Requires the local server (public/server.js) for /api/fetch-webpage:
 *
 *   PORT=8899 node public/server.js &
 *   bun scripts/measure-webpage-import.mjs --base http://127.0.0.1:8899
 *
 * Live upstream URLs are fetched through the real endpoint, so this
 * needs outbound network. --fixtures-only skips them.
 */
import { chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'webpage-import');

const LIVE_URLS = [
  ['example', 'https://example.com/'],
  ['mdn-fetch-api', 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API'],
  ['react-learn', 'https://react.dev/learn'],
  ['wikipedia-markdown', 'https://en.wikipedia.org/wiki/Markdown'],
  ['scroll-article', 'https://scroll.in/article/1097662/prashant-panjiars-ayodhya-epicentre-of-a-divide-is-a-testament-to-the-power-of-photographs'],
  ['redirect-http-example', 'http://example.com/'],
];

const FIXTURES = [
  ['fx-simple-article', 'simple-article.html', 'text/html; charset=utf-8'],
  ['fx-technical-docs', 'technical-docs.html', 'text/html; charset=utf-8'],
  ['fx-semantic-main', 'semantic-main.html', 'text/html; charset=utf-8'],
  ['fx-math-article', 'math-article.html', 'text/html; charset=utf-8'],
  ['fx-lazy-media', 'lazy-media.html', 'text/html; charset=utf-8'],
  ['fx-hostile', 'hostile.html', 'text/html; charset=utf-8'],
];

function parseArgs(argv) {
  const args = { base: process.env.FW_MEASURE_BASE || 'http://127.0.0.1:8899', runs: 9, fixturesOnly: false, json: false, deepLink: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') args.base = argv[++i];
    else if (a.startsWith('--base=')) args.base = a.slice(7);
    else if (a === '--runs') args.runs = parseInt(argv[++i], 10);
    else if (a === '--fixtures-only') args.fixturesOnly = true;
    else if (a === '--no-deep-link') args.deepLink = false;
    else if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: bun scripts/measure-webpage-import.mjs [--base URL] [--runs N] [--fixtures-only] [--no-deep-link] [--json]');
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { n: sorted.length, min: sorted[0], median: pick(0.5), p95: pick(0.95), max: sorted[sorted.length - 1] };
}

async function postFetchWebpage(base, url) {
  const endpoint = new URL('/api/fetch-webpage', base).href;
  const t0 = performance.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const ttfb = performance.now() - t0;
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    return { ok: false, status: res.status, code: data && data.code, error: data && data.error, ttfbMs: ttfb, totalMs: performance.now() - t0 };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    ok: true,
    status: res.status,
    ttfbMs: ttfb,
    totalMs: performance.now() - t0,
    bytes: buf,
    contentType: res.headers.get('x-flatwrite-source-content-type') || '',
    finalUrl: res.headers.get('x-flatwrite-source-url') || url,
    kind: res.headers.get('x-flatwrite-webpage-kind') || '',
    upstreamStatus: res.headers.get('x-flatwrite-upstream-status') || '',
    redirectCount: res.headers.get('x-flatwrite-redirect-count') || '',
  };
}

async function installConverter(page, base) {
  for (const src of [
    '/vendor/readability-0.6.0/Readability.js',
    '/vendor/turndown-7.2.5/turndown.js',
    '/vendor/turndown-plugin-gfm-1.0.2/turndown-plugin-gfm.js',
  ]) {
    await page.addScriptTag({ url: new URL(src, base).href });
  }
  await page.evaluate(() => import('/webpage-import.js'));
}

async function measureConversion(page, payload, runs) {
  return page.evaluate(async ({ b64, contentType, finalUrl, kind, runs }) => {
    const mod = await import('/webpage-import.js');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const times = [];
    let last = null;
    let error = null;
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      try {
        last = await mod.convertWebpageBytes({ bytes, contentType, finalUrl, kind });
        times.push(performance.now() - t0);
      } catch (e) {
        error = { code: e && e.code, message: e && e.message };
        times.push(performance.now() - t0);
        break;
      }
    }
    return {
      times,
      error,
      markdownChars: last && last.markdown ? last.markdown.length : 0,
      extractionMode: last && last.extraction ? last.extraction.mode : null,
      warnings: last && Array.isArray(last.warnings) ? last.warnings : [],
      title: last && last.metadata ? last.metadata.title : null,
    };
  }, { ...payload, runs });
}

async function measureDeepLink(context, base, targetUrl, label) {
  // targetUrl like https://scroll.in/article/... → deep link /scroll.in/article/...
  const u = new URL(targetUrl);
  const deepPath = '/' + u.host + u.pathname + u.search;
  const page = await context.newPage();
  const t0 = performance.now();
  await page.goto(base + deepPath, { waitUntil: 'domcontentloaded' });
  // Wait for the deep-link import to populate the editor (non-empty).
  await page.waitForFunction(() => {
    const el = document.getElementById('editor');
    return el && el.value && el.value.trim().length > 40;
  }, null, { timeout: 60000 });
  const totalMs = performance.now() - t0;
  const markdown = await page.evaluate(() => document.getElementById('editor').value);
  await page.close();
  return { label, deepPath, totalMs, markdownChars: markdown.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(args.base + '/', { waitUntil: 'domcontentloaded' });
  await installConverter(page, args.base);

  const rows = [];

  // Live endpoint + conversion measurements.
  if (!args.fixturesOnly) {
    for (const [name, url] of LIVE_URLS) {
      const fetched = await postFetchWebpage(args.base, url);
      if (!fetched.ok) {
        rows.push({ name, url, endpoint: { ok: false, status: fetched.status, code: fetched.code, error: fetched.error, ttfbMs: +fetched.ttfbMs.toFixed(1), totalMs: +fetched.totalMs.toFixed(1) }, conversion: null });
        continue;
      }
      const conv = await measureConversion(page, {
        b64: fetched.bytes.toString('base64'),
        contentType: fetched.contentType,
        finalUrl: fetched.finalUrl,
        kind: fetched.kind,
      }, args.runs);
      rows.push({
        name, url,
        endpoint: {
          ok: true, status: fetched.status,
          ttfbMs: +fetched.ttfbMs.toFixed(1), totalMs: +fetched.totalMs.toFixed(1),
          htmlBytes: fetched.bytes.byteLength,
          upstreamStatus: fetched.upstreamStatus, redirectCount: fetched.redirectCount,
          kind: fetched.kind, finalUrl: fetched.finalUrl,
        },
        conversion: {
          stats: stats(conv.times),
          error: conv.error,
          markdownChars: conv.markdownChars,
          mode: conv.extractionMode,
          warnings: conv.warnings,
          title: conv.title,
        },
      });
      console.error(`[measure] ${name}: fetch ${fetched.totalMs.toFixed(0)}ms, conv median ${stats(conv.times).median.toFixed(1)}ms`);
    }
  }

  // Fixture corpus through the same in-page conversion path.
  for (const [name, file, contentType] of FIXTURES) {
    const bytes = await readFile(path.join(FIXTURE_DIR, file));
    const conv = await measureConversion(page, {
      b64: bytes.toString('base64'),
      contentType,
      finalUrl: `https://fixture.example/${file}`,
      kind: 'html',
    }, Math.min(args.runs, 5));
    rows.push({
      name, url: `fixture:${file}`,
      endpoint: { ok: true, note: 'local fixture, no network' },
      inputBytes: bytes.byteLength,
      conversion: {
        stats: stats(conv.times),
        error: conv.error,
        markdownChars: conv.markdownChars,
        mode: conv.extractionMode,
        warnings: conv.warnings,
        title: conv.title,
      },
    });
  }

  // Deep-link end-to-end (cold + warm) for the Scroll article.
  const deepLinks = [];
  if (args.deepLink && !args.fixturesOnly) {
    const scroll = LIVE_URLS.find(([, u]) => u.includes('scroll.in'))[1];
    const deepLinkContext = await browser.newContext();
    try {
      deepLinks.push(await measureDeepLink(deepLinkContext, args.base, scroll, 'scroll-cold'));
      deepLinks.push(await measureDeepLink(deepLinkContext, args.base, scroll, 'scroll-warm'));
    } finally {
      await deepLinkContext.close();
    }
  }

  await browser.close();

  if (args.json) {
    console.log(JSON.stringify({ base: args.base, runs: args.runs, rows, deepLinks }, null, 2));
    return;
  }

  console.log('\nname\tendpointMs\tttfbMs\tbytes\tkind\tconvMedianMs\tp95Ms\tmdChars\tmode\twarnings');
  for (const row of rows) {
    const ep = row.endpoint || {};
    const cv = row.conversion;
    if (!cv) {
      console.log([row.name, `${ep.status} ${ep.code || ''}`, ep.ttfbMs ?? '-', '-', '-', '-', '-', '-', '-', (ep.error || '').slice(0, 60)].join('\t'));
      continue;
    }
    const s = cv.stats;
    console.log([
      row.name,
      ep.totalMs !== undefined ? ep.totalMs.toFixed(0) : '-',
      ep.ttfbMs !== undefined ? ep.ttfbMs.toFixed(0) : '-',
      ep.htmlBytes !== undefined ? ep.htmlBytes : (row.inputBytes || '-'),
      ep.kind || '-',
      s.median.toFixed(1),
      s.p95.toFixed(1),
      cv.markdownChars,
      cv.mode || (cv.error && cv.error.code) || '-',
      Array.isArray(cv.warnings) ? cv.warnings.length : '-',
    ].join('\t'));
  }
  for (const d of deepLinks) {
    console.log(`deep-link ${d.label}\t${d.totalMs.toFixed(0)}ms total → editor (${d.markdownChars} chars md)`);
  }
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; });
