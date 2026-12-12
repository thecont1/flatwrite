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

// core/pdf-lint.js
// Turn a layout report (core/layout-report.js) into machine-readable
// findings.
//
// The codes are stable API: an agent can branch on them, and the CI gate
// (scripts/lint-pdf.mjs) and the MCP tool read the same shape.
//
// Severity policy
//   error    FALLBACK_FONT, GLYPH_UNCOVERED, OVERFLOW
//            — the PDF itself is wrong (a system fallback font is embedded,
//              a glyph is missing, content is clipped).
//   warning  SPLIT_PARAGRAPH, ORPHANED_HEADING, TABLE_HEADER_NOT_REPEATED,
//            WEIGHT_NOT_COVERED, FONT_COVERAGE_UNVERIFIED
//            — the PDF renders, but the reading order / navigation is
//              degraded, a bundled face is being substituted for the
//              requested weight, or coverage could not be verified.
//   info     EXCESS_WHITESPACE
//            — a hint that the layout can be tightened.
//
// This module is pure data in / data out: no DOM, no filesystem.

'use strict';

const FINDING_CODES = {
  FALLBACK_FONT: {
    severity: 'error',
    summary: 'A run is rendered with a face that is not bundled, so a system font is embedded in the PDF.',
  },
  GLYPH_UNCOVERED: {
    severity: 'error',
    summary: 'A character falls outside the unicode coverage of the bundled faces.',
  },
  OVERFLOW: {
    severity: 'error',
    summary: 'Content extends beyond the page content box and is clipped in the PDF.',
  },
  SPLIT_PARAGRAPH: {
    severity: 'warning',
    summary: 'A block is cut across a page boundary.',
  },
  ORPHANED_HEADING: {
    severity: 'warning',
    summary: 'A heading is the last block on a page, stranded away from its content.',
  },
  TABLE_HEADER_NOT_REPEATED: {
    severity: 'warning',
    summary: 'A table continues onto the next page without repeating its header row.',
  },
  EXCESS_WHITESPACE: {
    severity: 'info',
    summary: 'A page leaves a large part of its content box unused.',
  },
  WEIGHT_NOT_COVERED: {
    severity: 'warning',
    summary: 'No bundled face covers the requested weight; the closest bundled face is substituted. A weight mismatch is not evidence of a system-font fallback.',
  },
  FONT_COVERAGE_UNVERIFIED: {
    severity: 'warning',
    summary: 'Font coverage could not be verified for this run (the engine renames fonts in its viewer DOM). Neither a pass nor a failure.',
  },
};

const DEFAULT_WHITESPACE_THRESHOLD = 0.25;

function clampText(value, max) {
  const text = String(value == null ? '' : value);
  const limit = max || 120;
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function percent(ratio) {
  return Math.round(Number(ratio || 0) * 1000) / 10;
}

const BUNDLED_FAMILY_HINT = 'Inter, Lora, Merriweather, Playfair Display, Lato, Comfortaa, Unbounded, JetBrains Mono';

function fontReasonMessage(issue) {
  const family = issue.family || 'the document font';
  switch (issue.reason) {
    case 'family-not-bundled':
      return `${family} is not a bundled font family, so the browser fell back to a system font`;
    case 'no-bundled-italic-face':
      // No italic face was declared for the family. That establishes
      // unverified coverage, not a proven system-font fallback: the
      // browser may synthesize oblique from the bundled roman face.
      return `no bundled ${family} face is italic, so italic coverage is unverified`;
    case 'no-bundled-oblique-face':
      return `no bundled ${family} face is oblique, so oblique coverage is unverified`;
    case 'weight-not-covered':
      return `no bundled ${family} face covers weight ${issue.weight}; the browser substitutes the closest bundled face — a weight mismatch, not a verified system-font fallback`;
    case 'face-not-embedded':
      return `${family} is a bundled family but its face is not embedded in this document, so the run fell back to a system font`;
    case 'no-font-family':
      return 'the block has no resolved font family, so it fell back to a system font';
    default:
      return `${family} is not covered by a bundled face`;
  }
}

function fontReasonFix(issue) {
  const family = issue.family || 'the document font';
  switch (issue.reason) {
    case 'family-not-bundled':
      return `Pick a bundled family (${BUNDLED_FAMILY_HINT}) or add ${family} to core/font-inventory.js.`;
    case 'no-bundled-italic-face':
    case 'no-bundled-oblique-face':
      return `Add an ${issue.style} face for ${family} to core/font-inventory.js, or remove the ${issue.style} run.`;
    case 'weight-not-covered':
      return `Add a ${family} face covering weight ${issue.weight}, or lower the run's weight to the bundled range.`;
    case 'face-not-embedded':
      return `Embed the ${family} face in the rendered document (inline it with the document font), or use a family the document already embeds.`;
    case 'no-font-family':
      return 'Give the block an explicit font-family that resolves to a bundled face.';
    default:
      return `Use a bundled ${family} face for this run.`;
  }
}

function codePointList(chars) {
  if (!chars || !chars.length) return '';
  return chars
    .map((entry) => `${entry.char} (U+${entry.codePoint.toString(16).toUpperCase().padStart(4, '0')})`)
    .join(', ');
}

/**
 * Convert a layout report into findings.
 *
 * @param {object} report the object produced by core/layout-report.js
 * @param {object} [options] { whitespaceThreshold }
 * @returns {{ok: boolean, summary: object, findings: object[]}}
 */
function lintLayoutReport(report, options) {
  const opts = options || {};
  const threshold = typeof opts.whitespaceThreshold === 'number'
    ? opts.whitespaceThreshold
    : (report && typeof report.whitespaceThreshold === 'number'
      ? report.whitespaceThreshold
      : DEFAULT_WHITESPACE_THRESHOLD);

  const findings = [];
  const pages = (report && report.pages) || [];

  /* ── Font issues ─────────────────────────────────────────────────────── */
  const fontIssues = (report && report.fontIssues) || [];
  for (const issue of fontIssues) {
    const isGlyph = issue.reason === 'glyph-outside-coverage';
    if (isGlyph) {
      findings.push({
        code: 'GLYPH_UNCOVERED',
        severity: FINDING_CODES.GLYPH_UNCOVERED.severity,
        page: issue.page,
        blockIndex: issue.blockIndex,
        message: `Characters outside the bundled coverage in "${clampText(issue.text, 60)}": ${codePointList(issue.uncoveredChars)}.`,
        fix: 'Extend the bundled unicode-range to cover the listed code points, or replace the characters with ones the bundled faces cover.',
      });
      if (issue.weightMismatch) {
        findings.push({
          code: 'WEIGHT_NOT_COVERED',
          severity: FINDING_CODES.WEIGHT_NOT_COVERED.severity,
          page: issue.page,
          blockIndex: issue.blockIndex,
          message: `Weight mismatch in "${clampText(issue.text, 60)}": ${fontReasonMessage({ ...issue, reason: 'weight-not-covered' })}.`,
          fix: fontReasonFix({ ...issue, reason: 'weight-not-covered' }),
        });
      }
      continue;
    }
    if (issue.reason === 'weight-not-covered') {
      findings.push({
        code: 'WEIGHT_NOT_COVERED',
        severity: FINDING_CODES.WEIGHT_NOT_COVERED.severity,
        page: issue.page,
        blockIndex: issue.blockIndex,
        message: `Weight mismatch in "${clampText(issue.text, 60)}": ${fontReasonMessage(issue)}.`,
        fix: fontReasonFix(issue),
      });
      continue;
    }
    findings.push({
      code: 'FALLBACK_FONT',
      severity: FINDING_CODES.FALLBACK_FONT.severity,
      page: issue.page,
      blockIndex: issue.blockIndex,
      message: `Fallback font in "${clampText(issue.text, 60)}": ${fontReasonMessage(issue)}.`,
      fix: fontReasonFix(issue),
    });
  }

  /* ── Unresolved font checks ──────────────────────────────────────────── */
  const unresolvedFontChecks = (report && report.unresolvedFontChecks) || [];
  for (const item of unresolvedFontChecks) {
    findings.push({
      code: 'FONT_COVERAGE_UNVERIFIED',
      severity: FINDING_CODES.FONT_COVERAGE_UNVERIFIED.severity,
      page: item.page,
      blockIndex: item.blockIndex,
      message: `Font coverage could not be verified for "${clampText(item.text, 60)}" (${item.family || 'viewer font alias'}).`,
      fix: 'Treat coverage as unverified for this engine: rely on the embedded-fonts gate (pdffonts over the finished PDF), or render with an engine that preserves real family names.',
    });
  }

  /* ── Overflow ────────────────────────────────────────────────────────── */
  const overflow = (report && report.overflow) || [];
  for (const item of overflow) {
    findings.push({
      code: 'OVERFLOW',
      severity: FINDING_CODES.OVERFLOW.severity,
      page: item.page,
      blockIndex: item.blockIndex,
      message: `${item.type} "${clampText(item.text, 60)}" overflows the page content box by ${item.overflowPx}px (${item.direction}).`,
      fix: 'Shorten the block, reduce its type size, or start it on a fresh page so it fits inside the content box.',
    });
  }

  /* ── Split blocks ────────────────────────────────────────────────────── */
  const splitBlocks = (report && report.splitBlocks) || [];
  for (const item of splitBlocks) {
    if (item.type === 'table') continue; // reported as a table continuation
    const blockPages = item.pages || [];
    const from = blockPages[0];
    const to = blockPages[blockPages.length - 1];
    findings.push({
      code: 'SPLIT_PARAGRAPH',
      severity: FINDING_CODES.SPLIT_PARAGRAPH.severity,
      page: from,
      blockIndex: item.occurrences && item.occurrences.length ? item.occurrences[0].blockIndex : null,
      message: `${item.type} "${clampText(item.text, 60)}" is cut across page${from === to ? '' : 's'} ${from}–${to}.`,
      fix: 'Break the block at a sentence boundary or add a page break before it, so it is not cut across a page boundary.',
    });
  }

  /* ── Orphaned headings ───────────────────────────────────────────────── */
  const orphanedHeadings = (report && report.orphanedHeadings) || [];
  for (const item of orphanedHeadings) {
    findings.push({
      code: 'ORPHANED_HEADING',
      severity: FINDING_CODES.ORPHANED_HEADING.severity,
      page: item.page,
      blockIndex: item.blockIndex,
      message: `Heading "${clampText(item.text, 60)}" is the last block on page ${item.page}.`,
      fix: 'Keep the heading with its first following block (break-after: avoid on headings), or move the heading to the next page.',
    });
  }

  /* ── Table continuations ─────────────────────────────────────────────── */
  const tableContinuations = (report && report.tableContinuations) || [];
  for (const item of tableContinuations) {
    if (item.headerRepeated) continue;
    findings.push({
      code: 'TABLE_HEADER_NOT_REPEATED',
      severity: FINDING_CODES.TABLE_HEADER_NOT_REPEATED.severity,
      page: item.page,
      blockIndex: item.blockIndex,
      message: `The table continuing onto page ${item.page} has no repeated header row.`,
      fix: 'Split the table into per-page chunks that each carry their own header row, or render with the Vivliostyle engine, which repeats thead.',
    });
  }

  /* ── Whitespace ──────────────────────────────────────────────────────── */
  const whitespace = (report && report.whitespace) || [];
  for (const item of whitespace) {
    if (!(item.ratio > threshold)) continue;
    findings.push({
      code: 'EXCESS_WHITESPACE',
      severity: FINDING_CODES.EXCESS_WHITESPACE.severity,
      page: item.page,
      blockIndex: null,
      message: `Page ${item.page} leaves ${percent(item.ratio)}% of its content box unused.`,
      fix: 'Rebalance the content across pages (add or remove a page break) so the page is not mostly empty.',
    });
  }

  /* Stable order: page, then block, then code. */
  findings.sort((a, b) => {
    if (a.page !== b.page) return (a.page || 0) - (b.page || 0);
    const ai = a.blockIndex === null || a.blockIndex === undefined ? -1 : a.blockIndex;
    const bi = b.blockIndex === null || b.blockIndex === undefined ? -1 : b.blockIndex;
    if (ai !== bi) return ai - bi;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    return 0;
  });

  const summary = { total: findings.length, error: 0, warning: 0, info: 0 };
  for (const finding of findings) {
    if (finding.severity === 'error') summary.error++;
    else if (finding.severity === 'warning') summary.warning++;
    else summary.info++;
  }

  return {
    ok: summary.error === 0,
    summary: summary,
    findings: findings,
  };
}

module.exports = {
  FINDING_CODES,
  DEFAULT_WHITESPACE_THRESHOLD,
  lintLayoutReport,
};
