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
 * Meter unit tests — core/meter.js
 *
 * The meter's contract is that it is a pure function: the same input
 * always produces the same output, and the same document always costs
 * the same. These tests pin that contract, because it is the promise the
 * pricing model makes to the agent.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import meter from "../core/meter.js";

const {
  WEIGHTS,
  TERMS,
  computeComplexity,
  quote,
  formatMinorAmount,
  estimatePages,
  countDocumentComplexity,
  MIN_BILLABLE_MINOR_UNITS,
} = meter;

const here = path.dirname(fileURLToPath(import.meta.url));

describe("meter weights", () => {
  test("are the documented constants", () => {
    expect(WEIGHTS.PAGE).toBe(1);
    expect(WEIGHTS.TABLE_ROW).toBe(0.5);
    expect(WEIGHTS.MATH).toBe(0.25);
    expect(WEIGHTS.IMAGE).toBe(1);
    expect(WEIGHTS.CODE_BLOCK).toBe(0.5);
    expect(WEIGHTS.STYLE_PASS).toBe(0.25);
    expect(WEIGHTS.CONTENT_PASS).toBe(1);
  });

  test("are frozen — nothing can mutate the calibration at runtime", () => {
    expect(Object.isFrozen(WEIGHTS)).toBe(true);
  });

  test("cover exactly the metered terms", () => {
    expect(TERMS.map((t) => t.key)).toEqual([
      "pages",
      "tableRows",
      "mathExpressions",
      "images",
      "codeBlocks",
      "stylePasses",
      "contentPasses",
    ]);
  });

  test("core/meter.js pulls in no dependencies at all", () => {
    const source = readFileSync(path.join(here, "..", "core", "meter.js"), "utf8");
    // The only require allowed is the one in module.exports consumers —
    // meter.js itself must not require anything.
    expect(source).not.toMatch(/require\s*\(/);
  });
});

describe("computeComplexity", () => {
  const input = {
    pages: 6,
    tableRows: 14,
    mathExpressions: 3,
    images: 2,
    codeBlocks: 4,
    stylePasses: 1,
    contentPasses: 2,
  };

  test("is deterministic — same input, same output, every time", () => {
    const a = computeComplexity(input);
    const b = computeComplexity(input);
    const c = computeComplexity({ ...input });
    expect(a).toEqual(b);
    expect(a).toEqual(c);
    expect(a.units).toBe(b.units);
  });

  test("breakdown sums exactly to the total", () => {
    const { units, breakdown } = computeComplexity(input);
    const summed = Object.values(breakdown).reduce((acc, term) => acc + term.units, 0);
    expect(summed).toBe(units);
  });

  test("breakdown explains every term", () => {
    const { breakdown } = computeComplexity(input);
    expect(breakdown.pages).toEqual({ count: 6, weight: 1, units: 6 });
    expect(breakdown.tableRows).toEqual({ count: 14, weight: 0.5, units: 7 });
    expect(breakdown.mathExpressions).toEqual({ count: 3, weight: 0.25, units: 0.75 });
    expect(breakdown.images).toEqual({ count: 2, weight: 1, units: 2 });
    expect(breakdown.codeBlocks).toEqual({ count: 4, weight: 0.5, units: 2 });
    expect(breakdown.stylePasses).toEqual({ count: 1, weight: 0.25, units: 0.25 });
    expect(breakdown.contentPasses).toEqual({ count: 2, weight: 1, units: 2 });
  });

  test("empty input is zero units, not NaN", () => {
    expect(computeComplexity({}).units).toBe(0);
    expect(computeComplexity(null).units).toBe(0);
    expect(computeComplexity(undefined).units).toBe(0);
    expect(computeComplexity({ pages: "nonsense" }).units).toBe(0);
  });

  test("negative and fractional counts are clamped, never negative units", () => {
    const { units, breakdown } = computeComplexity({ pages: -3, tableRows: 2.9 });
    expect(breakdown.pages.count).toBe(0);
    expect(breakdown.tableRows.count).toBe(2);
    expect(units).toBe(1);
    expect(units).toBeGreaterThanOrEqual(0);
  });

  test("weights can be overridden without touching the defaults", () => {
    const custom = computeComplexity({ pages: 4 }, { PAGE: 2 });
    expect(custom.units).toBe(8);
    expect(WEIGHTS.PAGE).toBe(1);
  });

  test("a negative weight override pays nothing instead of paying the agent", () => {
    const custom = computeComplexity({ pages: 4 }, { PAGE: -10 });
    expect(custom.units).toBe(0);
    expect(custom.breakdown.pages.weight).toBe(0);
  });

  test("the formula string names the terms that actually contributed", () => {
    const { formula } = computeComplexity({ pages: 2, images: 1 });
    expect(formula).toBe("2×1 + 1×1");
    expect(computeComplexity({}).formula).toBe("0");
  });
});

describe("computeComplexity monotonicity", () => {
  test("more pages is never cheaper", () => {
    let previous = -1;
    for (let pages = 0; pages <= 50; pages++) {
      const { units } = computeComplexity({ pages });
      expect(units).toBeGreaterThanOrEqual(previous);
      previous = units;
    }
  });

  test("more of any metered feature is never cheaper", () => {
    const keys = TERMS.map((t) => t.key);
    for (const key of keys) {
      let previous = -1;
      for (let count = 0; count <= 10; count++) {
        const { units } = computeComplexity({ [key]: count });
        expect(units).toBeGreaterThanOrEqual(previous);
        previous = units;
      }
    }
  });

  test("adding work never lowers the quoted price", () => {
    const cheap = quote(computeComplexity({ pages: 3 }).units, 2).amount;
    const dearer = quote(computeComplexity({ pages: 3, tableRows: 50 }).units, 2).amount;
    expect(dearer).toBeGreaterThanOrEqual(cheap);
  });
});

describe("quote", () => {
  test("returns an integer number of minor units", () => {
    const q = quote(10.75, 2);
    expect(q.amount).toBe(22);
    expect(Number.isInteger(q.amount)).toBe(true);
    expect(q.formatted).toBe("$0.22");
    expect(q.currency).toBe("USD");
  });

  test("is deterministic", () => {
    expect(quote(12.5, 3)).toEqual(quote(12.5, 3));
  });

  test("rounds to the nearest minor unit", () => {
    expect(quote(1.4, 5).amount).toBe(7);
    expect(quote(1.5, 5).amount).toBe(8);
  });

  test("applies the one-cent floor to a non-zero bill", () => {
    expect(quote(0.1, 1).amount).toBe(MIN_BILLABLE_MINOR_UNITS);
    expect(quote(0, 2).amount).toBe(0);
  });

  test("a zero-unit document is free", () => {
    const q = quote(0, 2);
    expect(q.amount).toBe(0);
    expect(q.formatted).toBe("$0.00");
  });

  test("handles other currencies", () => {
    const q = quote(10, 2, { currency: "EUR" });
    expect(q.currency).toBe("EUR");
    expect(q.formatted).toBe("€0.20");
  });

  test("rejects nonsense without throwing", () => {
    expect(quote(NaN, 2).amount).toBe(0);
    expect(quote(10, NaN).amount).toBe(0);
    expect(quote(-5, 2).amount).toBe(0);
  });

  test("formatting is deterministic and grouped", () => {
    expect(formatMinorAmount(123456, "USD")).toBe("$1,234.56");
    expect(formatMinorAmount(5, "USD")).toBe("$0.05");
    expect(formatMinorAmount(100, "USD")).toBe("$1.00");
  });
});

describe("estimatePages", () => {
  test("is deterministic", () => {
    const md = "# Title\n\nSome words here and there.";
    expect(estimatePages(md)).toBe(estimatePages(md));
  });

  test("an empty document has no pages", () => {
    expect(estimatePages("")).toBe(0);
    expect(estimatePages("   \n\n  ")).toBe(0);
    expect(estimatePages(null)).toBe(0);
  });

  test("a short document is one page", () => {
    expect(estimatePages("# Title\n\nHello.")).toBe(1);
  });

  test("grows with the document", () => {
    const short = estimatePages("word ".repeat(100));
    const long = estimatePages("word ".repeat(5000));
    expect(long).toBeGreaterThan(short);
  });
});

describe("countDocumentComplexity", () => {
  const markdown = [
    "# Report",
    "",
    "Prose with $x^2 + y$ inline math and a display $$z = 3$$.",
    "",
    "| Date | Event |",
    "|------|-------|",
    "| 1 Jan | One |",
    "| 2 Feb | Two |",
    "| 3 Mar | Three |",
    "",
    "```js",
    "const price = 100; // $x$ is not math",
    "```",
    "",
    "![screenshot](https://example.com/a.png)",
    "",
    "More prose.",
  ].join("\n");

  test("counts table body rows, not the header and not the separator", () => {
    expect(countDocumentComplexity(markdown).tableRows).toBe(3);
  });

  test("counts images", () => {
    expect(countDocumentComplexity(markdown).images).toBe(1);
  });

  test("counts fenced code blocks", () => {
    expect(countDocumentComplexity(markdown).codeBlocks).toBe(1);
  });

  test("counts math outside code fences only", () => {
    // One inline + one display; the `$x$` inside the fence is not math.
    expect(countDocumentComplexity(markdown).mathExpressions).toBe(2);
  });

  test("does not count currency amounts or inline code as math", () => {
    expect(countDocumentComplexity("Costs $5 and $10 total.").mathExpressions).toBe(0);
    expect(countDocumentComplexity("The span `$x$` is code, not math.").mathExpressions).toBe(0);
    expect(countDocumentComplexity("Real math $x^2$ still counts.").mathExpressions).toBe(1);
    // Shorter runs inside a longer-delimited span stay inside the span.
    expect(countDocumentComplexity("``code ` $x$ inside`` and real $y$").mathExpressions).toBe(1);
  });

  test("is deterministic", () => {
    expect(countDocumentComplexity(markdown)).toEqual(countDocumentComplexity(markdown));
  });

  test("an empty document counts nothing", () => {
    expect(countDocumentComplexity("")).toEqual({
      pages: 0,
      tableRows: 0,
      mathExpressions: 0,
      images: 0,
      codeBlocks: 0,
      stylePasses: 0,
      contentPasses: 0,
    });
  });

  test("a pipe line that is not a table is not a table row", () => {
    expect(countDocumentComplexity("a | b\nnot a table").tableRows).toBe(0);
  });
});
