/**
 * GST-letter fixture (plan phase 2 criterion): the letter re-renders
 * with a repeated header row and no empty trailing page.
 *
 * Observable pins, per engine:
 *  - every rendered page carries blocks (no phantom/empty page,
 *    in particular no empty page at the end);
 *  - vivliostyle (native <thead> repetition): no
 *    TABLE_HEADER_NOT_REPEATED finding — the header row repeats;
 *  - pagedjs (documented limitation): the
 *    TABLE_HEADER_NOT_REPEATED warning IS present, so the known
 *    gap stays visible instead of silently regressing.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const letter = readFileSync(join(here, "fixtures", "gst-letter.md"), "utf8");

async function renderLayout(engine) {
  const { renderPdf } = await import("../scripts/render-pdf.mjs");
  return renderPdf({ markdown: letter, engine, layoutOnly: true, timeout: 30000 });
}

describe("GST letter fixture", () => {
  test("vivliostyle: multi-page, no empty page, header row repeats (no warning)", async () => {
    const r = await renderLayout("vivliostyle");
    const pages = r.layout.pages;
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(r.layout.pageCount).toBe(pages.length);
    for (const page of pages) {
      expect(page.blocks.length).toBeGreaterThan(0);
    }
    const codes = (r.lint?.findings || []).map((f) => f.code);
    expect(codes).not.toContain("TABLE_HEADER_NOT_REPEATED");
  }, 60000);

  test("pagedjs: multi-page with no empty trailing page; header-repeat gap is surfaced", async () => {
    const r = await renderLayout("pagedjs");
    const pages = r.layout.pages;
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(r.layout.pageCount).toBe(pages.length);
    for (const page of pages) {
      expect(page.blocks.length).toBeGreaterThan(0);
    }
    const codes = (r.lint?.findings || []).map((f) => f.code);
    expect(codes).toContain("TABLE_HEADER_NOT_REPEATED");
  }, 60000);
});
