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

// core/meter.js
'use strict';

/**
 * The meter: what a FlatWrite project costs.
 *
 * Design rules, in order of importance:
 *
 *   1. The meter is a PURE FUNCTION of its input. Same input, same output,
 *      on any machine, at any load, at any time of day. No clocks, no
 *      randomness, no I/O, no dependencies. An agent must be able to
 *      predict the price before it commits to a task — so the price cannot
 *      depend on anything the agent cannot see.
 *
 *   2. We meter the COMPLEXITY OF THE TASK, not wall-clock time and not
 *      document count. A 40-page report with 300 table rows is a different
 *      job from a 2-page memo, and it is priced differently because it
 *      costs us differently to render, paginate and verify.
 *
 *   3. BROWSER SECONDS MUST NEVER ENTER A BILL. The weights below were
 *      calibrated offline, against measured browser time, over a fixture
 *      corpus — that is how the constants were chosen. The measurement is
 *      an input to calibration and nothing more. If we billed measured
 *      render time, our cold starts, our queue wait and our own machine
 *      load would land on the customer's invoice, and the same document
 *      would cost different amounts on different days. That is not
 *      metering, it is gambling with someone else's money.
 *
 * Money model:
 *   - The billed amount is integer MICRO-USD on the caller's shared
 *     creds.im prepaid wallet (<https://billing.creds.im>). No floats in
 *     the money path: `quoteMicros` returns the integer that gets billed,
 *     priced by the creds-billing rate card (`floor(units*rate + 0.5)`).
 *   - `units` is a float, because weights are fractional (0.25, 0.5).
 *     It is rounded to 6 decimal places at every step, so the breakdown
 *     always sums exactly to the total.
 *   - The legacy minor-unit helpers (`quote`, `formatMinorAmount`,
 *     `MIN_BILLABLE_MINOR_UNITS`) remain for the meter's own tests; the
 *     delivery path bills micros only.
 */

/**
 * Complexity weights.
 *
 * CALIBRATED OFFLINE against measured browser time over a fixture corpus.
 * Browser seconds are the calibration input and are deliberately NOT
 * part of the price — see rule 3 above.
 *
 * These are tunable without redesign (see PLAN-agent-pdf.md §8).
 */
const WEIGHTS = Object.freeze({
  /** One page of laid-out content. The unit of "a document of some size". */
  PAGE: 1,
  /** One table body row. Rows are where pagination actually hurts. */
  TABLE_ROW: 0.5,
  /** One math expression. KaTeX layout and font substitution are expensive. */
  MATH: 0.25,
  /** One image. Decode, scale and embed. */
  IMAGE: 1,
  /** One fenced code block. Monospace layout and long lines. */
  CODE_BLOCK: 0.5,
  /** One style-only iteration pass. Cheap: the text did not change. */
  STYLE_PASS: 0.25,
  /** One content iteration pass. Expensive: the text changed, so the
   *  document must be re-laid-out and re-paginated from scratch. */
  CONTENT_PASS: 1,
});

/**
 * The metered terms, in the order they are summed. Order is part of the
 * contract: `breakdown` is built in this order, and the total is the sum
 * of the breakdown in this order, so the breakdown always reconciles
 * exactly with the total.
 */
const TERMS = Object.freeze([
  Object.freeze({ key: 'pages', weight: 'PAGE' }),
  Object.freeze({ key: 'tableRows', weight: 'TABLE_ROW' }),
  Object.freeze({ key: 'mathExpressions', weight: 'MATH' }),
  Object.freeze({ key: 'images', weight: 'IMAGE' }),
  Object.freeze({ key: 'codeBlocks', weight: 'CODE_BLOCK' }),
  Object.freeze({ key: 'stylePasses', weight: 'STYLE_PASS' }),
  Object.freeze({ key: 'contentPasses', weight: 'CONTENT_PASS' }),
]);

/** Currency defaults. Amounts are always integer minor units. */
const DEFAULT_CURRENCY = 'USD';

/**
 * Micro-USD, the creds.im wallet's unit: 1 USD = 1,000,000 micros and
 * 1 minor unit (cent) = 10,000 micros. The wallet ledger is integer
 * micros; these helpers keep the money path float-free there too.
 */
const MICROS_PER_USD = 1_000_000;
const MICROS_PER_MINOR = 10_000;

/**
 * Minimum billable amount, in minor units (legacy `quote` path only —
 * the wallet bills integer micro-USD via `quoteMicros`, which has no
 * floor: a nonzero charge is simply `floor(units*rate + 0.5)` micros).
 * A zero-complexity project is free.
 */
const MIN_BILLABLE_MINOR_UNITS = 1;

/** Decimal places kept on `units`. Keeps breakdowns exactly reconcilable. */
const UNIT_PRECISION = 6;

/** Heuristic for the pre-pagination page estimate (see estimatePages). */
const WORDS_PER_PAGE = 500;
const LINES_PER_PAGE = 45;

const CURRENCY_SYMBOLS = Object.freeze({
  USD: '$',
  EUR: '€',
  GBP: '£',
  INR: '₹',
});

/** Coerce to a non-negative integer count. Anything else counts as zero. */
function toCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/** Coerce to a finite non-negative number. */
function toNonNegative(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/** Round to the unit precision. Keeps the breakdown reconcilable. */
function roundUnits(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, UNIT_PRECISION);
  return Math.round(n * factor) / factor;
}

/** Group thousands with commas, without depending on Intl (determinism). */
function groupThousands(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format an integer minor-unit amount as a human-readable string.
 * Deterministic: no Intl, no locale, no ICU differences between machines.
 */
function formatMinorAmount(amount, currency) {
  const minor = Math.round(toNonNegative(amount));
  const units = Math.floor(minor / 100);
  const cents = minor % 100;
  const symbol = CURRENCY_SYMBOLS[currency] || `${currency} `;
  return `${symbol}${groupThousands(units)}.${String(cents).padStart(2, '0')}`;
}

/**
 * Compute the complexity units of a task, and the breakdown that explains
 * them. Pure: the same input always produces the same output.
 *
 * @param {object} input
 * @param {number} [input.pages]            - pages in the laid-out document
 * @param {number} [input.tableRows]        - table body rows
 * @param {number} [input.mathExpressions]  - math expressions
 * @param {number} [input.images]           - images
 * @param {number} [input.codeBlocks]       - fenced code blocks
 * @param {number} [input.stylePasses]      - style-only iteration passes
 * @param {number} [input.contentPasses]    - content iteration passes
 * @param {object} [weights]                - weight overrides, merged over WEIGHTS
 * @returns {{ units: number, breakdown: object, formula: string }}
 */
function computeComplexity(input, weights) {
  const src = input && typeof input === 'object' ? input : {};
  const merged = Object.assign({}, WEIGHTS, weights && typeof weights === 'object' ? weights : {});

  const breakdown = {};
  for (const term of TERMS) {
    const count = toCount(src[term.key]);
    const rawWeight = Number(merged[term.weight]);
    // A weight is a price, and a price is never negative. A bad override
    // contributes nothing rather than paying the agent money.
    const weight = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 0;
    breakdown[term.key] = {
      count,
      weight,
      units: roundUnits(count * weight),
    };
  }

  // Sum the breakdown in TERMS order so the total is exactly the sum a
  // reader (or a test) gets from the breakdown itself.
  const entries = TERMS.map((term) => breakdown[term.key]);
  const units = entries.reduce((acc, entry) => acc + entry.units, 0);

  const formula = entries
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.count}×${entry.weight}`)
    .join(' + ') || '0';

  return { units, breakdown, formula };
}

/**
 * Format an integer micro-USD amount as a human-readable string.
 * Deterministic like formatMinorAmount: six decimal places of a
 * dollar, trailing zeros trimmed but never below two places, so a
 * cent-aligned charge still reads "$0.02" while a fractional-unit
 * charge keeps its precision ("$0.012345").
 */
function formatMicrosAmount(micros, currency) {
  const m = Math.round(toNonNegative(micros));
  const dollars = Math.floor(m / MICROS_PER_USD);
  const frac = m % MICROS_PER_USD;
  const symbol = CURRENCY_SYMBOLS[currency] || `${currency} `;
  if (frac === 0) return `${symbol}${groupThousands(dollars)}.00`;
  let digits = String(frac).padStart(6, '0').replace(/0+$/, '');
  if (digits.length < 2) digits = digits.padEnd(2, '0');
  return `${symbol}${groupThousands(dollars)}.${digits}`;
}

/**
 * Price a number of complexity units in integer micro-USD.
 *
 * Mirrors creds-billing's priceFor exactly — `floor(units * rate + 0.5)`
 * — so the estimate a project shows is the charge the wallet commits.
 *
 * @param {number} units            - complexity units
 * @param {number} microsPerUnit    - MICROS per complexity unit
 * @param {object} [options]
 * @param {string} [options.currency='USD']
 * @returns {{ units: number, microsPerUnit: number, micros: number, currency: string, formatted: string }}
 */
function quoteMicros(units, microsPerUnit, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const currency = typeof opts.currency === 'string' && opts.currency
    ? opts.currency
    : DEFAULT_CURRENCY;

  const unitCount = toNonNegative(units);
  const rate = toNonNegative(microsPerUnit);

  const raw = unitCount * rate;
  const micros = raw > 0 ? Math.floor(raw + 0.5) : 0;

  return {
    units: unitCount,
    microsPerUnit: rate,
    micros,
    currency,
    formatted: formatMicrosAmount(micros, currency),
  };
}

/**
 * Price a number of complexity units.
 *
 * @param {number} units          - complexity units
 * @param {number} ratePerUnit     - MINOR UNITS per complexity unit
 * @param {object} [options]
 * @param {string} [options.currency='USD']
 * @returns {{ units: number, ratePerUnit: number, amount: number, currency: string, formatted: string }}
 *          `amount` is an integer number of minor units.
 */
function quote(units, ratePerUnit, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const currency = typeof opts.currency === 'string' && opts.currency
    ? opts.currency
    : DEFAULT_CURRENCY;

  const unitCount = toNonNegative(units);
  const rate = toNonNegative(ratePerUnit);

  const raw = unitCount * rate;
  const amount = raw > 0
    ? Math.max(MIN_BILLABLE_MINOR_UNITS, Math.round(raw))
    : 0;

  return {
    units: unitCount,
    ratePerUnit: rate,
    amount,
    currency,
    formatted: formatMinorAmount(amount, currency),
  };
}

/**
 * Pre-pagination page estimate.
 *
 * This is a HEURISTIC for the opening quote, computed from the raw
 * markdown before anything is laid out. The authoritative page count comes
 * from pagination, at delivery. It is deliberately rough — its only job is
 * to give the agent a number to reason about at open time.
 *
 * Pure: same markdown, same estimate.
 *
 * @param {string} markdown
 * @returns {number} estimated pages (0 for empty input)
 */
function estimatePages(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  if (!text.trim()) return 0;

  const words = (text.match(/\S+/g) || []).length;
  const lines = text.split('\n').filter((line) => line.trim().length > 0).length;

  const byWords = Math.ceil(words / WORDS_PER_PAGE);
  const byLines = Math.ceil(lines / LINES_PER_PAGE);

  return Math.max(1, byWords, byLines);
}

/**
 * Count the metered features of a markdown document.
 *
 * This is how the opening quote gets its input: the agent hands us
 * markdown, we count what is in it, and the count is deterministic. The
 * agent can run the same count itself and predict the price.
 *
 * Pure and dependency-free — no markdown parser, so it cannot drift with
 * a parser upgrade.
 *
 * @param {string} markdown
 * @returns {{ pages: number, tableRows: number, mathExpressions: number,
 *            images: number, codeBlocks: number, stylePasses: number,
 *            contentPasses: number }}
 */
function countDocumentComplexity(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  const counts = {
    pages: estimatePages(text),
    tableRows: 0,
    mathExpressions: 0,
    images: 0,
    codeBlocks: 0,
    stylePasses: 0,
    contentPasses: 0,
  };
  if (!text.trim()) return counts;

  const lines = text.split('\n');

  let inFence = false;
  let fenceMarker = '';

  // Table state machine. A markdown table is a header row, a separator
  // row, then body rows. We count BODY rows only — the header is
  // structure, not content, and the separator is syntax.
  let pendingHeader = false; // previous line was a candidate header row
  let inTable = false;       // we are inside a table body

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);

    if (inFence) {
      if (fenceMatch && fenceMatch[1][0] === fenceMarker[0] && fenceMatch[1].length >= fenceMarker.length) {
        inFence = false;
        fenceMarker = '';
      }
      continue;
    }

    if (fenceMatch) {
      inFence = true;
      fenceMarker = fenceMatch[1];
      counts.codeBlocks += 1;
      continue;
    }

    counts.images += countImages(line);

    if (isTableRow(line)) {
      if (pendingHeader) {
        if (isTableSeparator(line)) {
          // Header + separator: the table body starts after this.
          pendingHeader = false;
          inTable = true;
        } else {
          // A lone pipe row is not a table. Count nothing.
          pendingHeader = false;
          inTable = false;
        }
        continue;
      }
      if (inTable) {
        counts.tableRows += 1;
        continue;
      }
      pendingHeader = true;
      continue;
    }

    // Any non-row line ends the table.
    pendingHeader = false;
    inTable = false;
  }

  // Math is counted on the whole document with code fences blanked out,
  // because an inline `$...$` can straddle a fence boundary line.
  counts.mathExpressions = countMath(text);

  return counts;
}

/** True when a line looks like a markdown table row. */
function isTableRow(line) {
  if (typeof line !== 'string') return false;
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  // A table row must contain a cell separator that is not escaped.
  return /(^|[^\\])\|/.test(trimmed);
}

/** True when a line is a markdown table separator (`|---|---|`). */
function isTableSeparator(line) {
  if (typeof line !== 'string') return false;
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('|');
}

/** Count markdown images in a line. */
function countImages(line) {
  const matches = String(line || '').match(/!\[[^\]]*\]\([^)]*\)/g);
  return matches ? matches.length : 0;
}

/**
 * Count math expressions in markdown, ignoring fenced code blocks.
 * Handles `$...$`, `$$...$$`, `\(...\)` and `\[...\]`.
 */
function countMath(text) {
  let count = 0;

  // Blank out fenced code blocks (keeping line count intact).
  const lines = text.split('\n');
  const stripped = [];
  let inFence = false;
  let fenceMarker = '';
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (inFence) {
      if (fenceMatch && fenceMatch[1][0] === fenceMarker[0] && fenceMatch[1].length >= fenceMarker.length) {
        inFence = false;
        fenceMarker = '';
      }
      stripped.push('');
      continue;
    }
    if (fenceMatch) {
      inFence = true;
      fenceMarker = fenceMatch[1];
      stripped.push('');
      continue;
    }
    stripped.push(line);
  }
  let body = stripped.join('\n');

  // Inline code spans are not math either: `$x$` in backticks is code.
  // Match complete delimiter runs (same-length opener/closer), so a
  // shorter run inside a longer-delimited span stays part of the span.
  body = body.replace(/(`+)[\s\S]*?\1/g, '');

  // Display math first, so `$$` is not counted as two inline `$`.
  const display = body.match(/\$\$[\s\S]*?\$\$/g);
  if (display) count += display.length;
  body = body.replace(/\$\$[\s\S]*?\$\$/g, '');

  // Inline math, Pandoc-style: the opening $ is followed by a non-space,
  // the closing $ is preceded by a non-space and not followed by a
  // digit. Without those rules, "Costs $5 and $10 total" counts the
  // span `$5 and $` as a math expression — and target documents are
  // invoices, which are full of currency amounts.
  const inline = body.match(/\$([^\s$](?:[^$\n]*[^\s$])?)\$(?!\d)/g);
  if (inline) count += inline.length;

  const paren = body.match(/\\\([^)]*\\\)/g);
  if (paren) count += paren.length;

  const bracket = body.match(/\\\[[\s\S]*?\\\]/g);
  if (bracket) count += bracket.length;

  return count;
}

module.exports = {
  WEIGHTS,
  TERMS,
  DEFAULT_CURRENCY,
  MIN_BILLABLE_MINOR_UNITS,
  MICROS_PER_USD,
  MICROS_PER_MINOR,
  UNIT_PRECISION,
  WORDS_PER_PAGE,
  LINES_PER_PAGE,
  computeComplexity,
  quote,
  quoteMicros,
  formatMinorAmount,
  formatMicrosAmount,
  estimatePages,
  countDocumentComplexity,
  roundUnits,
};
