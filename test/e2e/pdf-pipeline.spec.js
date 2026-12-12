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

/**
 * End-to-end test for the server-side PDF pipeline:
 *
 *   markdown → core/render.js → paginated DOM → core/print-snapshot.js
 *            → Playwright page.pdf() → bytes
 *
 * plus the layout report (core/layout-report.js), the lint
 * (core/pdf-lint.js) and the CI gate (scripts/lint-pdf.mjs).
 *
 * The broken fixture is written to a temp directory at run time: it belongs
 * to this spec, not to the shared fixture corpus.
 */

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '../..');
const FIXTURE = path.join(ROOT, 'test/fixtures/pagination.md');
const RENDER_CLI = path.join(ROOT, 'scripts/render-pdf.mjs');
const LINT_CLI = path.join(ROOT, 'scripts/lint-pdf.mjs');

/* The pagination fixture spans two A4 pages with the current bundled font
   metrics. The invariant that must hold whatever the metrics are: the PDF
   has exactly as many pages as the layout report describes. */
const EXPECTED_PAGES = 2;

const BROKEN_FIXTURE = [
  '---',
  'docEngine: pagedjs',
  'pageSize: A4',
  'orientation: portrait',
  'marginsLR: normal',
  'marginsTB: normal',
  'footer: true',
  'font: Inter',
  '---',
  '',
  '# Broken layout fixture',
  '',
  'This document is deliberately hard to lay out.',
  '',
  '<div style="width: 1200px; height: 48px">A block that is wider than the page content box and gets clipped in the PDF.</div>',
  '',
  'This filler paragraph gives the page some pressure so the following heading lands close to the foot of the page. '.repeat(38),
  '',
  '## A heading at the foot of a page',
  '',
  'A trailing paragraph that belongs to the heading above.',
  '',
  '| Date | Event | Notes |',
  '| --- | --- | --- |',
  ...Array.from({ length: 25 }, (_, i) => {
    const id = String(i + 1).padStart(2, '0');
    return `| ${id} | Event ${id} | note ${id} |`;
  }),
  '',
  '## A heading above a figure that cannot fit',
  '',
  '<img src="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'600\' height=\'520\'%3E%3Crect width=\'600\' height=\'520\' fill=\'%23ddd\'/%3E%3C/svg%3E" width="600" height="520" alt="A figure too tall for the remaining space">',
  '',
].join('\n');

let renderPdf;

function pdfPageCount(pdfPath) {
  const info = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
  const match = info.match(/^Pages:\s+(\d+)/m);
  if (!match) throw new Error(`pdfinfo did not report a page count for ${pdfPath}`);
  return Number(match[1]);
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flatwrite-pdf-'));
}

test.beforeAll(async () => {
  const module = await import(pathToFileURL(RENDER_CLI).href);
  renderPdf = module.renderPdf;
});

test.describe('server-side PDF pipeline', () => {
  test('renders the pagination fixture to a PDF with the expected page count', async () => {
    const out = path.join(tmpDir(), 'pagination.pdf');
    const result = await renderPdf({ input: FIXTURE, out, timeout: 120000 });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.statSync(out).size).toBeGreaterThan(10000);
    expect(result.pdf.pageCount).toBe(EXPECTED_PAGES);

    /* The PDF must have exactly as many pages as the layout report
       describes — no phantom pages, no page spilling onto a second sheet. */
    expect(pdfPageCount(out)).toBe(result.pdf.pageCount);
    expect(result.layout.pageCount).toBe(EXPECTED_PAGES);
    expect(result.layout.pages).toHaveLength(EXPECTED_PAGES);

    /* Per-page block inventory, with a short excerpt per block. */
    for (const page of result.layout.pages) {
      expect(page.index).toBeGreaterThan(0);
      expect(page.blocks.length).toBeGreaterThan(0);
      expect(page.whitespaceRatio).toBeGreaterThanOrEqual(0);
      expect(page.whitespaceRatio).toBeLessThanOrEqual(1);
      for (const block of page.blocks) {
        expect(block.type).toBeTruthy();
        expect(typeof block.text).toBe('string');
      }
    }
    const types = result.layout.pages.flatMap((page) => page.blocks.map((b) => b.type));
    expect(types).toContain('heading');
    expect(types).toContain('paragraph');
    expect(types).toContain('table');
    expect(types).toContain('code');

    expect(Array.isArray(result.lint.findings)).toBe(true);
    expect(result.lint.summary.total).toBe(result.lint.findings.length);
  });

  test('the produced PDF passes the embedded-font gate', async () => {
    const out = path.join(tmpDir(), 'gated.pdf');
    await renderPdf({ input: FIXTURE, out, timeout: 120000 });

    const result = JSON.parse(execFileSync(
      process.execPath,
      [LINT_CLI, out, '--markdown', FIXTURE, '--json'],
      { encoding: 'utf8' }
    ));

    /* Every embedded family must be a bundled one — a system fallback in
       the PDF is a defect whatever the rest of the document looks like. */
    expect(result.fonts.ok).toBe(true);
    expect(result.fonts.offenders).toEqual([]);
    expect(result.fonts.families.length).toBeGreaterThan(0);
    expect(result.text.skipped).toBe(false);
    expect(typeof result.text.missingRatio).toBe('number');
  });

  test('the CI gate passes a clean document', async () => {
    const dir = tmpDir();
    const source = path.join(dir, 'clean.md');
    fs.writeFileSync(source, [
      '---',
      'docEngine: pagedjs',
      'pageSize: A4',
      'font: Inter',
      'footer: true',
      '---',
      '',
      '# A clean document',
      '',
      'A short paragraph that fits on one page and therefore round-trips through the text layer without losing a word.',
      '',
      'A second paragraph, so the text layer has more than one line to carry.',
      '',
    ].join('\n'));

    const out = path.join(dir, 'clean.pdf');
    await renderPdf({ input: source, out, timeout: 120000 });

    const result = JSON.parse(execFileSync(
      process.execPath,
      [LINT_CLI, out, '--markdown', source, '--json'],
      { encoding: 'utf8' }
    ));

    expect(result.fonts.ok).toBe(true);
    expect(result.text.ok).toBe(true);
    expect(result.text.missingRatio).toBeLessThanOrEqual(result.text.tolerance);
    expect(result.text.missingNonAsciiCharacters).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('the CI gate rejects a PDF with a system fallback font', async ({ page }) => {
    const dir = tmpDir();
    const out = path.join(dir, 'system-font.pdf');
    await page.setContent(
      '<!DOCTYPE html><html><body style="font-family: Helvetica, serif; font-size: 20px">' +
      '<p>A document rendered with a system font that FlatWrite does not bundle.</p>' +
      '</body></html>',
      { waitUntil: 'load' }
    );
    fs.writeFileSync(out, await page.pdf({ printBackground: true }));

    let exitCode = 0;
    let stdout = '';
    try {
      stdout = execFileSync(
        process.execPath,
        [LINT_CLI, out, '--json', '--strict'],
        { encoding: 'utf8' }
      );
    } catch (err) {
      exitCode = err.status === undefined ? 1 : err.status;
      stdout = err.stdout || '';
    }

    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(false);
    expect(result.fonts.ok).toBe(false);
    expect(result.fonts.offenders.length).toBeGreaterThan(0);

    /* Report mode reports the same failure without failing the build. */
    const report = JSON.parse(execFileSync(
      process.execPath,
      [LINT_CLI, out, '--json', '--report'],
      { encoding: 'utf8' }
    ));
    expect(report.ok).toBe(false);
    expect(report.mode).toBe('report');
  });

  test('the CLI writes the PDF and prints the layout report as JSON', async () => {
    const out = path.join(tmpDir(), 'cli.pdf');
    const stdout = execFileSync(
      process.execPath,
      [RENDER_CLI, FIXTURE, '--out', out, '--json'],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );

    const result = JSON.parse(stdout);
    expect(result.pdf.path).toBe(out);
    expect(result.pdf.pageCount).toBe(EXPECTED_PAGES);
    expect(result.engine.key).toBe('pagedjs');
    expect(result.engine.version).toBeTruthy();
    expect(result.engine.script).toContain(result.engine.version);
    expect(result.layout.pages).toHaveLength(EXPECTED_PAGES);
    expect(result.layout.pages[0].blocks.length).toBeGreaterThan(0);
    expect(Array.isArray(result.lint.findings)).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
    expect(pdfPageCount(out)).toBe(EXPECTED_PAGES);
  });

  test('a deliberately broken fixture produces layout findings', async () => {
    const dir = tmpDir();
    const brokenPath = path.join(dir, 'broken.md');
    fs.writeFileSync(brokenPath, BROKEN_FIXTURE);

    const out = path.join(dir, 'broken.pdf');
    const result = await renderPdf({ input: brokenPath, out, timeout: 120000 });
    const codes = result.lint.findings.map((finding) => finding.code);

    /* A block wider than the content box is clipped by the page. */
    expect(codes).toContain('OVERFLOW');
    const overflow = result.lint.findings.find((f) => f.code === 'OVERFLOW');
    expect(overflow.severity).toBe('error');
    expect(overflow.page).toBeGreaterThan(0);
    expect(overflow.fix).toBeTruthy();

    /* A paragraph cut across a page boundary. */
    expect(codes).toContain('SPLIT_PARAGRAPH');

    /* A table that runs over a page boundary without its header row
       (Paged.js does not repeat thead; Vivliostyle does). */
    expect(codes).toContain('TABLE_HEADER_NOT_REPEATED');

    /* Every finding carries the machine-readable fields an agent needs. */
    for (const finding of result.lint.findings) {
      expect(finding.code).toMatch(/^[A-Z_]+$/);
      expect(['error', 'warning', 'info']).toContain(finding.severity);
      expect(finding.page).toBeGreaterThan(0);
      expect(finding.message).toBeTruthy();
      expect(finding.fix).toBeTruthy();
    }

    /* The broken document must produce strictly more findings than the
       well-formed one. */
    const good = await renderPdf({ input: FIXTURE, out: path.join(dir, 'good.pdf'), timeout: 120000 });
    expect(result.lint.findings.length).toBeGreaterThan(good.lint.findings.length);
    expect(result.lint.ok).toBe(false);
  });
});