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

// scripts/render-pdf.mjs
// Server-side PDF pipeline: markdown → HTML → paginated DOM → PDF bytes,
// plus the layout report and the lint findings for the same render.
//
//   node scripts/render-pdf.mjs <file.md> [--out preview/x.pdf] [--json]
//                             [--engine pagedjs|vivliostyle] [--font Lora]
//                             [--page-size A4] [--footer|--no-footer]
//
// The HTML is produced by the repo's own render path (core/render.js), so the
// fonts are inlined as base64 data URIs and the document CSS is the same CSS
// the editor previews with. The pagination engine is loaded from a PINNED
// URL (core/print-snapshot.js → PINNED_ENGINES); core/doc-engines.js is
// deliberately left alone.
//
// The print snapshot is the same module the browser export path will use
// (core/print-snapshot.js). It is NOT wired into public/app.js from here —
// public/app.js is owned by another change.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  renderToDocument,
  applyFlatWritePdfBreaks,
  applyFlatWritePageBreaks,
} = require('../core/render.js');
const { buildFontFaces } = require('../core/font-loader.js');
const { lintLayoutReport } = require('../core/pdf-lint.js');
const printSnapshot = require('../core/print-snapshot.js');
const { FONT_INVENTORY, UNICODE_RANGE } = require('../core/font-inventory.js');
const { getPageSizeMm } = require('../core/doc-engines.js');

const USAGE = `Usage: node scripts/render-pdf.mjs <file.md> [options]

Options:
  --out <path>          output PDF path (default: preview/<name>.pdf)
  --json                print the layout report + lint findings as JSON
  --engine <key>        pagedjs | vivliostyle (default: the file's frontmatter, else pagedjs)
  --font <name>         bundled font family (default: the file's frontmatter, else Inter)
  --page-size <size>    A4 | Letter | Legal | A5
  --orientation <dir>   portrait | landscape
  --footer / --no-footer
  --timeout <ms>        pagination timeout (default: 120000)
  -h, --help            this message
`;

/* ── Frontmatter ───────────────────────────────────────────────────────────
 *
 * The core render path (core/render.js → resolveRenderOptions) reads
 * camelCase keys — docEngine, pageSize, marginsLR, font, size, weight, line.
 * The share format written by the editor uses exactly those keys, so the
 * case is preserved here (public/extract-core.js's parseFrontmatter lowercases
 * its keys, which would not match).
 */
function splitFrontmatter(markdown) {
  const match = String(markdown).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { frontmatter: {}, body: String(markdown) };
  const frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const lineMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!lineMatch) continue;
    let value = lineMatch[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    frontmatter[lineMatch[1].trim()] = value;
  }
  return { frontmatter, body: String(markdown).slice(match[0].length) };
}

function parseArgs(argv) {
  const options = {
    json: false,
    footer: undefined,
    engine: null,
    font: null,
    pageSize: null,
    orientation: null,
    out: null,
    timeout: 120000,
    help: false,
    input: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--out': options.out = argv[++i]; break;
      case '--json': options.json = true; break;
      case '--engine': options.engine = argv[++i]; break;
      case '--font': options.font = argv[++i]; break;
      case '--page-size': options.pageSize = argv[++i]; break;
      case '--orientation': options.orientation = argv[++i]; break;
      case '--footer': options.footer = true; break;
      case '--no-footer': options.footer = false; break;
      case '--timeout': options.timeout = Number(argv[++i]); break;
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

/* ── FlatWrite markdown transforms ────────────────────────────────────────
 *
 * Ports of the two transforms public/app.js applies before rendering:
 * <fw-break lines="N"> becomes a spacer that survives pagination, and
 * <fw-hl colour="mint"> becomes a <mark>. Without them the server render
 * would paginate differently from the editor preview, and the layout report
 * would describe a document nobody sees. public/app.js stays the source of
 * truth; public/app.js is not modified by this change.
 */
const HIGHLIGHT_COLOURS = {
  mint: '#A7E8C8',
  blush: '#F7C2D6',
  yellow: '#FDFFB4',
  peach: '#F8B6A8',
  turquoise: '#C3EFFC',
};

/**
 * The highlight transform.
 *
 * <fw-hl> is still an editor-side transform — it lives in public/app.js and
 * has no counterpart in the core render path — so the CLI keeps its own
 * copy of it. The pagination transforms below are NOT duplicated: they come
 * from core/render.js, so the preview and the server cannot drift.
 */
function applyFlatWriteHighlights(markdown) {
  return String(markdown || '').replace(
    /<fw-hl\b([^>]*)>([\s\S]*?)<\/fw-hl\s*>/gi,
    (_match, attrs, inner) => {
      const colourMatch = String(attrs || '').match(/\b(?:colour|color)\s*=\s*["']([^"']*)["']/i);
      const colour = colourMatch ? colourMatch[1] : '';
      const resolved = HIGHLIGHT_COLOURS[colour.toLowerCase()] || colour;
      const styleAttr = resolved ? ' style="background-color:' + resolved + '"' : '';
      return '<mark' + styleAttr + '>' + inner + '</mark>';
    }
  );
}

function chapterTitleFromMarkdown(markdown) {
  const match = String(markdown || '').match(/^\s*#\s+(.+?)\s*$/m);
  return match ? match[1].trim() : '';
}

/**
 * The families the document needs at print time.
 *
 * The editor preview loads public/fonts.css, which declares every bundled
 * family. The server render path inlines only the selected document font, so
 * a run that references another bundled family (the document CSS always
 * references JetBrains Mono for code, and an author may name any bundled
 * family in an inline style) would silently fall back to a system font and
 * embed it in the PDF. Inline those faces too.
 */
function familiesNeeded(documentFont, html) {
  const families = new Set();
  if (documentFont && FONT_INVENTORY[documentFont]) families.add(documentFont);
  if (FONT_INVENTORY['JetBrains Mono']) families.add('JetBrains Mono');
  // Parse style ATTRIBUTES only, declaration by declaration: matching
  // font-family anywhere in the markup can run past the attribute
  // end (a semicolon-less declaration) or into prose, inventing or
  // losing families. Quoted names and fallback lists are preserved.
  const attrRe = /style\s*=\s*"([^"]*)"|style\s*=\s*'([^']*)'/gi;
  let attrMatch;
  while ((attrMatch = attrRe.exec(String(html || ''))) !== null) {
    const styleValue = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
    for (const decl of String(styleValue).split(';')) {
      const idx = decl.indexOf(':');
      if (idx < 1) continue;
      if (decl.slice(0, idx).trim().toLowerCase() !== 'font-family') continue;
      for (const part of decl.slice(idx + 1).split(',')) {
        const name = part.replace(/["']/g, '').trim();
        if (name && FONT_INVENTORY[name]) families.add(name);
      }
    }
  }
  return Array.from(families);
}

/**
 * Pull the @font-face blocks out of a rendered document head.
 */
function extractFontFaceCss(headHtml) {
  const faces = [];
  const re = /@font-face\s*\{[^}]*\}/g;
  let match;
  while ((match = re.exec(String(headHtml || ''))) !== null) {
    faces.push(match[0]);
  }
  return faces.join('\n');
}

/**
 * Pull the document CSS (the content of the head's <style> block) out of a
 * rendered document head, without the @page rule.
 *
 * Vivliostyle copies a subset of the computed styles onto the elements it
 * renders and drops the rest, so a print snapshot built from the viewer DOM
 * loses whatever the stylesheet was responsible for (a table header's
 * background, cell borders…). Repeating the document CSS in the viewer
 * shell puts it back into the snapshot.
 */
function extractDocumentCss(headHtml) {
  const match = /<style>([\s\S]*?)<\/style>/.exec(String(headHtml || ''));
  if (!match) return '';
  return match[1].replace(/@page\s*\{[^}]*\}/g, '');
}

/* ── HTML assembly ─────────────────────────────────────────────────────── */

function pinEngineScript(head, engine) {
  if (engine.key !== 'pagedjs') return head;
  /* Completion signal: the pinned Paged.js 0.4.3 polyfill awaits
     `window.PagedConfig.after(done)` after `previewer.preview`
     resolves (verified in the pinned dist). Registering it before
     the engine script loads lets the pipeline wait for pagination
     to be DONE, not merely stable for a few hundred ms. */
  const hook = '<script>window.PagedConfig = Object.assign({}, window.PagedConfig, '
    + '{ after: function () { window.__fwPagedDone = true; } });</script>';
  const pinned = hook + `<script src="${engine.script}" defer></script>`;
  const replaced = head.replace(
    /<script src="[^"]*pagedjs[^"]*"[^>]*>\s*<\/script>/,
    pinned
  );
  if (replaced === head) {
    /* The render head may already carry the pinned URL — the inventory
     * pins it now — or no engine script at all. Either is fine; only a
     * stale URL is worth rewriting. The completion hook still goes in
     * ahead of the engine script the head already carries. */
    if (/pagedjs@/.test(String(head || ''))) {
      if (String(head).includes('__fwPagedDone')) return head;
      return head.replace(/(<script src="[^"]*pagedjs@[^"]*"[^>]*>)/, hook + '$1');
    }
    throw new Error(`Could not pin the Paged.js script URL (no Paged.js <script> in the render head)`);
  }
  return replaced;
}

/**
 * The renderer fetches resources the markdown references. That is a
 * deliberate product behaviour for public http(s) (a document may
 * embed a remote image), but neither local-file access nor private
 * network destinations are: `file:` would read host files into the
 * delivered PDF, and a loopback/private/link-local http(s) target
 * would make the render host call its own internal endpoints.
 * Block non-web schemes outright, and IP-literal (or localhost)
 * destinations in loopback/private/link-local/CGNAT ranges.
 * Residual (deployment responsibility, contract section 10): DNS
 * names resolving to private addresses and redirects — an
 * in-process check cannot pin the connection IP; egress filtering
 * must enforce the boundary outside this process.
 */
function isPrivateIpLiteral(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    const firstHextet = host.split(':')[0];
    const first = firstHextet === '' ? 0 : parseInt(firstHextet, 16);
    if (first >= 0xfe80 && first <= 0xfebf) return true; // link-local fe80::/10
    if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return isPrivateIpLiteral(mapped[1]);
    return false;
  }
  return false;
}

export function isBlockedRenderUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return true;
  }
  const protocol = parsed.protocol;
  if (!(protocol === 'http:' || protocol === 'https:' || protocol === 'data:'
    || protocol === 'blob:' || protocol === 'about:')) {
    return true;
  }
  if ((protocol === 'http:' || protocol === 'https:') && isPrivateIpLiteral(parsed.hostname)) {
    return true;
  }
  return false;
}

/** Abort blocked-scheme subresource loads on a page about to render. */
async function guardRenderPage(page) {
  await page.route('**/*', (route) => {
    if (isBlockedRenderUrl(route.request().url())) {
      return route.abort();
    }
    return route.continue();
  });
}

function buildDocumentHtml(head, body) {
  return '<!DOCTYPE html>\n<html lang="en">\n' + head + '\n' + body + '\n</html>';
}

/**
 * Vivliostyle does not paginate the document it is given; it paginates a
 * document loaded into a CoreViewer. The shell below mirrors the editor's
 * preview shell (public/app.js) closely enough for the print snapshot to
 * find the same page containers.
 *
 * The @font-face rules of the document are repeated in the shell: the
 * viewer renders the document into its own frame, but the print snapshot
 * clones the SHELL, and the shell is what ends up in the PDF. Without the
 * faces here, any run that names the document font outside the viewer's
 * alias scope (the page-margin boxes) falls back to a system font.
 */
function buildVivliostyleShell(innerHtml, engine, fontFaceCss, documentCss) {
  const moduleUrl = engine.script;
  const userAgentRoot = 'https://unpkg.com/@vivliostyle/core@' + engine.version + '/';
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n'
    + '<style id="_fw_vivl_shell">body{background:transparent!important;}#vivl-viewport{width:100%;height:100%;overflow:auto;background:transparent;}</style>\n'
    + (fontFaceCss ? '<style id="_fw_vivl_fonts">' + fontFaceCss + '</style>' : '')
    + (documentCss ? '<style id="_fw_vivl_doc">' + documentCss + '</style>' : '')
    + '</head>\n<body>\n<div id="vivl-viewport"></div>\n'
    + '<script type="module">\n'
    + 'import Vivliostyle from ' + JSON.stringify(moduleUrl) + ';\n'
    + 'const CoreViewer = Vivliostyle.CoreViewer;\n'
    + 'const docHTML = ' + JSON.stringify(innerHtml).replaceAll('</script', '<\\/script') + ';\n'
    + 'const blob = new Blob([docHTML], { type: "text/html" });\n'
    + 'const docURL = URL.createObjectURL(blob);\n'
    + 'const viewer = new CoreViewer({\n'
    + '  viewportElement: document.getElementById("vivl-viewport"),\n'
    + '  userAgentRootURL: ' + JSON.stringify(userAgentRoot) + ',\n'
    + '  window: window\n'
    + '});\n'
    + 'viewer.setOptions({ renderAllPages: true, pageViewMode: "autoSpread", zoom: 1, fitToScreen: false, autoResize: false, allowScripts: false });\n'
    + 'window.__fwVivlReady = false;\n'
    + 'window.__fwVivlError = null;\n'
    + 'viewer.addListener("loaded", function () { window.__fwVivlReady = true; });\n'
    + 'viewer.addListener("error", function (e) { window.__fwVivlError = String(e && e.message || e); });\n'
    + '(document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(function () { viewer.loadDocument(docURL); });\n'
    + '</script>\n</body>\n</html>';
}

/* ── Pipeline ──────────────────────────────────────────────────────────── */

export async function renderPdf(options) {
  /* The CLI renders a file; the service renders a string. Both paths
     share everything downstream of the markdown. */
  const inline = typeof options.markdown === 'string' ? options.markdown : null;
  const inputPath = inline === null ? path.resolve(options.input) : null;
  const source = inline === null ? fs.readFileSync(inputPath, 'utf8') : inline;
  const { frontmatter: fileFrontmatter, body } = splitFrontmatter(source);

  const frontmatter = { ...fileFrontmatter };
  if (options.engine) frontmatter.docEngine = options.engine;
  if (options.font) frontmatter.font = options.font;
  if (options.pageSize) frontmatter.pageSize = options.pageSize;
  if (options.orientation) frontmatter.orientation = options.orientation;
  if (options.marginsLR) frontmatter.marginsLR = options.marginsLR;
  if (options.marginsTB) frontmatter.marginsTB = options.marginsTB;
  if (options.footer !== undefined && options.footer !== null) frontmatter.footer = options.footer;
  /* The server path needs a pagination engine: without one the document is
     one continuous column and "page" means nothing. */
  if (!frontmatter.docEngine) frontmatter.docEngine = 'pagedjs';
  if (frontmatter.docEngine === 'none') {
    throw new Error('The server PDF path needs a pagination engine (--engine pagedjs|vivliostyle).');
  }

  const engineKey = frontmatter.docEngine === 'vivliostyle' ? 'vivliostyle' : 'pagedjs';
  const engine = printSnapshot.PINNED_ENGINES[engineKey];
  const pageSize = frontmatter.pageSize || 'A4';
  const orientation = frontmatter.orientation === 'landscape' ? 'landscape' : 'portrait';
  const sizeMm = getPageSizeMm(pageSize, orientation);
  const showFooter = frontmatter.footer === true || frontmatter.footer === 'true' || frontmatter.footer === 'on';
  const fontName = frontmatter.font || frontmatter.fontFamily || 'Inter';

  const { head, body: bodyHtml } = await renderToDocument(
    applyFlatWriteHighlights(
      applyFlatWritePageBreaks(applyFlatWritePdfBreaks(body, engineKey), engineKey)
    ),
    frontmatter,
    {}
  );

  /* Inline every bundled family the document references (see familiesNeeded). */
  let headHtml = head;
  const extraFamilies = familiesNeeded(fontName, bodyHtml).filter((family) => family !== fontName);
  for (const family of extraFamilies) {
    const faces = await buildFontFaces(family);
    if (faces.css) headHtml += '\n<style>' + faces.css + '</style>';
  }

  const snapshotOptions = {
    engine: engineKey,
    pageSizeMm: sizeMm,
    orientation,
    showFooter,
    fontFamily: fontName,
    autoPrint: false,
  };

  let documentHtml;
  if (engineKey === 'vivliostyle') {
    const footerCss = printSnapshot.buildFooterCss({
      showFooter,
      chapterTitle: chapterTitleFromMarkdown(body),
      fontFamily: fontName,
    });
    const inner = buildDocumentHtml(headHtml + '\n<style>' + footerCss + '</style>', bodyHtml);
    documentHtml = buildVivliostyleShell(
      inner,
      engine,
      extractFontFaceCss(headHtml),
      extractDocumentCss(headHtml)
    );
  } else {
    documentHtml = buildDocumentHtml(pinEngineScript(headHtml, engine), bodyHtml);
  }

  const browser = await chromium.launch();
  let context = null;
  let page = null;
  let printPage = null;
  let snapshot;
  let report;
  let pdfBuffer = null;
  /* One total deadline for the whole render: every phase draws from
     the same budget instead of restarting a full timeout per wait,
     so a caller-selected timeout bounds the browser's lifetime. */
  const timeoutMs = Number.isFinite(Number(options.timeout)) && Number(options.timeout) > 0
    ? Number(options.timeout)
    : 120000;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(250, deadline - Date.now());
  try {
    context = await browser.newContext();
    page = await context.newPage();
    await guardRenderPage(page);
    await page.setContent(documentHtml, { waitUntil: 'load' });

    if (engineKey === 'vivliostyle') {
      await page.waitForFunction(
        () => window.__fwVivlReady === true || window.__fwVivlError,
        null,
        { timeout: remainingMs() }
      );
      const vivlError = await page.evaluate(() => window.__fwVivlError);
      if (vivlError) throw new Error('Vivliostyle failed to load the document: ' + vivlError);
      await page.waitForSelector('[data-vivliostyle-page-container]', { timeout: remainingMs() });
    } else {
      await page.waitForSelector('.pagedjs_pages > .pagedjs_page', { timeout: remainingMs() });
      /* Pagination COMPLETE, not merely stable: the pinned polyfill
         awaits PagedConfig.after(done) once preview resolves (hook
         registered in pinEngineScript). Without this gate a page
         added after the stability window would leave the layout
         report and the printed snapshot counting different sets. */
      await page.waitForFunction(
        () => window.__fwPagedDone === true,
        null,
        { timeout: remainingMs() }
      );
    }
    /* Let the engine settle: the page count must stop changing before the
       snapshot is taken, otherwise the report and the PDF disagree. */
    await waitForStablePageCount(page, engineKey, remainingMs());

    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'core/print-snapshot.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'core/layout-report.js'), 'utf8') });

    report = await page.evaluate((opts) => {
      const snapshotApi = globalThis.FlatWritePrintSnapshot;
      const reportApi = globalThis.FlatWriteLayoutReport;
      if (opts.showFooter && opts.engine === 'pagedjs') {
        snapshotApi.applyFooterContent(document, opts);
      }
      if (opts.showFooter && opts.engine === 'vivliostyle') {
        snapshotApi.applyVivliostyleFooterContent(document, opts);
      }
      const printable = snapshotApi.collectPrintablePages(document);
      const layout = reportApi.buildLayoutReport(document, {
        engine: opts.engine,
        pages: printable.pages,
        fontInventory: opts.fontInventory,
        unicodeRange: opts.unicodeRange,
      });
      return { layout, phantomPagesRemoved: printable.phantomCount };
    }, {
      engine: engineKey,
      showFooter,
      pageSizeMm: sizeMm,
      orientation,
      fontInventory: FONT_INVENTORY,
      unicodeRange: UNICODE_RANGE,
    });

    snapshot = await page.evaluate((opts) => {
      const snapshotApi = globalThis.FlatWritePrintSnapshot;
      return snapshotApi.buildPrintSnapshot(document, opts);
    }, snapshotOptions);

    /* ── Print the snapshot to PDF ──────────────────────────────────────
     * Skipped entirely for layout-only checks: the iteration loop needs
     * the report and findings, not bytes, and printing is the expensive
     * half of every pass. */
    if (!options.layoutOnly) {
      printPage = await context.newPage();
      await guardRenderPage(printPage);
      await printPage.setContent(snapshot.html, { waitUntil: 'load' });
      await printPage.evaluate(() => (document.fonts && document.fonts.ready) || Promise.resolve());
      await printPage.emulateMedia({ media: 'print' });
      pdfBuffer = await printPage.pdf({ printBackground: true, preferCSSPageSize: true });
    }
  } finally {
    /* One browser-level finally: pagination timeouts and every other
     * failure path close the page, the context and the browser. A
     * leaked Chromium per failed render is a slow resource death. */
    if (printPage) await printPage.close().catch(() => {});
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  const write = options.write !== false && !options.layoutOnly;
  const outPath = write
    ? path.resolve(
      options.out || path.join(ROOT, 'preview', (inputPath ? path.basename(inputPath).replace(/\.md$/i, '') : 'rendered') + '.pdf')
    )
    : null;
  if (write) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pdfBuffer);
  }

  const lint = lintLayoutReport(report.layout);

  /* A sidecar next to the PDF records what it was rendered from, so
     scripts/lint-pdf.mjs can round-trip the text layer against the source
     markdown without being told where it is. */
  const metaPath = write ? outPath.replace(/\.pdf$/i, '') + '.meta.json' : null;
  const meta = {
    input: inputPath,
    pdf: outPath,
    engine: engine.key,
    engineVersion: engine.version,
    engineScript: engine.script,
    options: { pageSize, orientation, font: fontName, footer: showFooter },
    pageCount: snapshot.pageCount,
    bytes: pdfBuffer ? pdfBuffer.length : 0,
    sha256: pdfBuffer ? crypto.createHash('sha256').update(pdfBuffer).digest('hex') : null,
    generatedAt: new Date().toISOString(),
  };
  if (write) fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');

  return {
    ok: true,
    input: inputPath,
    pdf: {
      path: outPath,
      bytes: pdfBuffer ? pdfBuffer.length : 0,
      sha256: pdfBuffer ? crypto.createHash('sha256').update(pdfBuffer).digest('hex') : null,
      pageCount: snapshot.pageCount,
    },
    buffer: pdfBuffer,
    meta: metaPath,
    engine: {
      key: engine.key,
      label: engine.label,
      version: engine.version,
      script: engine.script,
    },
    options: {
      pageSize,
      orientation,
      font: fontName,
      footer: showFooter,
      pageSizeMm: sizeMm,
    },
    phantomPagesRemoved: report.phantomPagesRemoved,
    layout: report.layout,
    lint,
  };
}

async function waitForStablePageCount(page, engineKey, timeout) {
  const selector = engineKey === 'vivliostyle'
    ? '[data-vivliostyle-page-container]'
    : '.pagedjs_pages > .pagedjs_page';
  const deadline = Date.now() + timeout;
  let previous = -1;
  let stableRounds = 0;
  while (Date.now() < deadline) {
    const count = await page.evaluate((sel) => document.querySelectorAll(sel).length, selector);
    if (count === previous && count > 0) {
      stableRounds++;
      if (stableRounds >= 3) return count;
    } else {
      stableRounds = 0;
    }
    previous = count;
    await page.waitForTimeout(150);
  }
  // An unsettled page count is a failed render, not a usable one:
  // returning the last count would let the caller report and print a
  // document whose pagination was still moving.
  throw new Error(
    `pagination did not stabilize within ${timeout}ms (last page count ${previous})`,
  );
}

/* ── CLI ───────────────────────────────────────────────────────────────── */

function printHumanSummary(result) {
  const lines = [];
  lines.push(`PDF      ${result.pdf.path} (${result.pdf.bytes} bytes, ${result.pdf.pageCount} pages)`);
  lines.push(`Engine   ${result.engine.label} ${result.engine.version} — ${result.engine.script}`);
  lines.push(`Options  ${result.options.pageSize} ${result.options.orientation}, font ${result.options.font}, footer ${result.options.footer ? 'on' : 'off'}`);
  lines.push(`Pages    ${result.layout.pageCount}`);
  for (const page of result.layout.pages) {
    const kinds = page.blocks.map((b) => b.type).join(', ') || '(empty)';
    lines.push(`  page ${page.index}: ${page.blockCount} block(s) [${kinds}] whitespace ${Math.round(page.whitespaceRatio * 100)}%`);
  }
  lines.push(`Findings ${result.lint.summary.total} (${result.lint.summary.error} error, ${result.lint.summary.warning} warning, ${result.lint.summary.info} info)`);
  for (const finding of result.lint.findings) {
    lines.push(`  [${finding.severity}] ${finding.code} page ${finding.page}: ${finding.message}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(String(err.message || err) + '\n\n' + USAGE);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!options.input) {
    process.stderr.write('A markdown file is required.\n\n' + USAGE);
    process.exit(2);
  }
  if (!fs.existsSync(path.resolve(options.input))) {
    process.stderr.write(`No such file: ${options.input}\n`);
    process.exit(2);
  }

  const result = await renderPdf(options);
  if (options.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    printHumanSummary(result);
  }
}

const invokedDirectly = process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write('render-pdf failed: ' + (err && err.message ? err.message : String(err)) + '\n');
    process.exit(1);
  });
}
