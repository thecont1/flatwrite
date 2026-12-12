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
 * Unit tests for the layout report (core/layout-report.js) and the PDF lint
 * (core/pdf-lint.js).
 *
 * No browser here: the report is built from small synthetic HTML fixtures
 * through a minimal DOM stand-in that implements exactly the API the report
 * uses (children, textContent, getAttribute, querySelector, getBoundingClient
 * Rect, getComputedStyle). The browser path is covered by
 * test/e2e/pdf-pipeline.spec.js.
 *
 * The font inventory used here is SYNTHETIC on purpose: the real inventory is
 * being extended in parallel (italic faces, currency coverage), and these
 * tests must not change meaning when it does.
 */

import { describe, test, expect } from "bun:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const { lintLayoutReport } = require("../core/pdf-lint.js");
const layoutReport = require("../core/layout-report.js");
const printSnapshot = require("../core/print-snapshot.js");
const { getPageSizeMm, PAGE_SIZES } = require("../core/doc-engines.js");

const SYNTHETIC_INVENTORY = {
  Lora: [{ file: "lora-latin.woff2", weight: "400 700", style: "normal" }],
  "JetBrains Mono": [{ file: "jb-latin.woff2", weight: "100 800", style: "normal" }],
};
const SYNTHETIC_UNICODE_RANGE = "U+0000-00FF, U+20AC";

/* ── Minimal DOM stand-in ────────────────────────────────────────────────────
 *
 * Implements the narrow surface core/layout-report.js touches. Geometry and
 * typography come from the inline `style` attribute, so a fixture is fully
 * self-describing.
 */

const VOID_TAGS = new Set([
  "img", "br", "hr", "meta", "link", "input", "source", "area", "base", "col", "embed", "param", "track", "wbr",
]);
const RAW_TEXT_TAGS = new Set(["style", "script"]);

class MiniElement {
  constructor(tagName, attrs) {
    this.tagName = String(tagName).toUpperCase();
    this.attrs = attrs || {};
    this.childNodes = [];
    this.parentElement = null;
  }

  get children() {
    return this.childNodes.filter((node) => node instanceof MiniElement);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  get className() {
    return this.attrs.class || "";
  }

  get classList() {
    const list = String(this.attrs.class || "").split(/\s+/).filter(Boolean);
    return { contains: (name) => list.indexOf(name) !== -1 };
  }

  get textContent() {
    return this.childNodes
      .map((node) => (typeof node === "string" ? node : node.textContent))
      .join("");
  }

  matches(selector) {
    const sel = String(selector).trim();
    if (!sel) return false;
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    if (sel.startsWith("#")) return this.getAttribute("id") === sel.slice(1);
    if (sel.startsWith("[")) {
      const m = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(sel);
      if (!m) return false;
      const value = this.getAttribute(m[1]);
      if (value === null) return false;
      return m[2] === undefined ? true : value === m[2];
    }
    return this.tagName === sel.toUpperCase();
  }

  matchesAny(selector) {
    return String(selector)
      .split(",")
      .some((part) => this.matches(part));
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matchesAny(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  getBoundingClientRect() {
    const style = this.attrs.style || "";
    const px = (property) => {
      const m = new RegExp("(?:^|;)\\s*" + property + "\\s*:\\s*(-?[\\d.]+)px").exec(style);
      return m ? parseFloat(m[1]) : 0;
    };
    const top = px("top");
    const left = px("left");
    const width = px("width");
    const height = px("height");
    return { top, left, right: left + width, bottom: top + height, width, height };
  }
}

function parseAttrs(text) {
  const attrs = {};
  const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!m[1]) continue;
    attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
  }
  return attrs;
}

function parseHtml(html) {
  const root = new MiniElement("#root", {});
  const stack = [root];
  let i = 0;
  const source = String(html);
  while (i < source.length) {
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source[i] === "<") {
      const close = source.indexOf(">", i);
      if (close === -1) break;
      const raw = source.slice(i + 1, close);
      i = close + 1;
      if (raw.startsWith("/")) {
        const tag = raw.slice(1).trim().toLowerCase();
        for (let s = stack.length - 1; s > 0; s--) {
          if (stack[s].tagName.toLowerCase() === tag) {
            stack.length = s;
            break;
          }
        }
        continue;
      }
      const trimmed = raw.trim();
      const selfClosing = trimmed.endsWith("/");
      const body = selfClosing ? trimmed.slice(0, -1) : trimmed;
      const spaceIndex = body.search(/[\s/]/);
      const tag = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).toLowerCase();
      const attrText = spaceIndex === -1 ? "" : body.slice(spaceIndex);
      const element = new MiniElement(tag, parseAttrs(attrText));
      stack[stack.length - 1].childNodes.push(element);
      element.parentElement = stack[stack.length - 1];
      if (RAW_TEXT_TAGS.has(tag)) {
        const closeTag = "</" + tag;
        const endIndex = source.toLowerCase().indexOf(closeTag, i);
        const text = endIndex === -1 ? source.slice(i) : source.slice(i, endIndex);
        element.childNodes.push(text);
        i = endIndex === -1 ? source.length : endIndex;
        const gt = source.indexOf(">", i);
        i = gt === -1 ? source.length : gt + 1;
        continue;
      }
      if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(element);
      continue;
    }
    const next = source.indexOf("<", i);
    const text = source.slice(i, next === -1 ? source.length : next);
    if (text.trim()) stack[stack.length - 1].childNodes.push(text);
    i = next === -1 ? source.length : next;
  }
  return root;
}

function computedStyleFor(element) {
  const style = element.attrs.style || "";
  const pick = (property, fallback) => {
    const m = new RegExp("(?:^|;)\\s*" + property + "\\s*:\\s*([^;]+)").exec(style);
    return m ? m[1].trim() : fallback;
  };
  const inherited = element.parentElement
    ? computedStyleFor(element.parentElement)
    : {
        fontFamily: "",
        fontWeight: "400",
        fontStyle: "normal",
        fontSize: "16px",
        lineHeight: "normal",
        display: "block",
        paddingTop: "0px",
        paddingBottom: "0px",
        paddingLeft: "0px",
        paddingRight: "0px",
      };
  return {
    fontFamily: pick("font-family", inherited.fontFamily),
    fontWeight: pick("font-weight", inherited.fontWeight),
    fontStyle: pick("font-style", inherited.fontStyle),
    fontSize: pick("font-size", inherited.fontSize),
    lineHeight: pick("line-height", inherited.lineHeight),
    display: pick("display", inherited.display),
    paddingTop: pick("padding-top", inherited.paddingTop),
    paddingBottom: pick("padding-bottom", inherited.paddingBottom),
    paddingLeft: pick("padding-left", inherited.paddingLeft),
    paddingRight: pick("padding-right", inherited.paddingRight),
  };
}

function makeDocument(html) {
  const root = parseHtml(html);
  return {
    documentElement: root,
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    defaultView: { getComputedStyle: (element) => computedStyleFor(element) },
  };
}

/* ── Fixture helpers ─────────────────────────────────────────────────────── */

const FONT_FACE_CSS = [
  "@font-face { font-family: 'Lora'; font-style: normal; font-weight: 400 700; src: url(data:font/woff2;base64,AA) format('woff2'); }",
  "@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 100 800; src: url(data:font/woff2;base64,BB) format('woff2'); }",
].join("\n");

/** A Paged.js-shaped page: .pagedjs_pages > .pagedjs_page > .pagedjs_area. */
function page(innerHtml, areaStyle) {
  return [
    '<div class="pagedjs_page">',
    '<div class="pagedjs_area" style="' + (areaStyle || "top:0px;left:0px;width:600px;height:800px") + '">',
    '<div class="pagedjs_page_content">',
    '<div><main>',
    innerHtml,
    "</main></div></div></div></div>",
  ].join("");
}

function documentHtml(pagesHtml) {
  return [
    "<html><head><style>" + FONT_FACE_CSS + "</style></head><body>",
    '<div class="pagedjs_pages">',
    pagesHtml,
    "</div></body></html>",
  ].join("");
}

function buildReport(html, options) {
  const doc = makeDocument(html);
  return layoutReport.buildLayoutReport(doc, Object.assign({
    engine: "pagedjs",
    fontInventory: SYNTHETIC_INVENTORY,
    unicodeRange: SYNTHETIC_UNICODE_RANGE,
    embeddedFamilies: ["Lora", "JetBrains Mono"],
  }, options || {}));
}

function codesOf(result) {
  return result.findings.map((finding) => finding.code);
}

/* ── Tests ───────────────────────────────────────────────────────────────── */

describe("layout report + PDF lint", () => {
  test("reports the block inventory of every page", () => {
    const html = documentHtml(
      page(
        '<h2 style="font-family: Lora; font-weight: 700; top:0px;left:0px;width:500px;height:30px">Chapter</h2>' +
        '<p style="font-family: Lora; font-weight: 400; top:40px;left:0px;width:500px;height:60px">Body copy.</p>' +
        '<ul style="top:110px;left:0px;width:500px;height:40px"><li>One</li></ul>' +
        '<table style="top:160px;left:0px;width:500px;height:60px"><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>' +
        '<pre style="font-family: \'JetBrains Mono\'; top:230px;left:0px;width:500px;height:40px">code</pre>'
      ) +
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Second page.</p>')
    );

    const report = buildReport(html);
    expect(report.pageCount).toBe(2);
    expect(report.pages[0].blocks.map((b) => b.type)).toEqual([
      "heading", "paragraph", "list", "table", "code",
    ]);
    expect(report.pages[0].blocks[0].text).toBe("Chapter");
    expect(report.pages[1].blocks[0].text).toBe("Second page.");
  });

  test("FALLBACK_FONT: a family that is not bundled falls back to a system font", () => {
    const html = documentHtml(
      page('<p style="font-family: Helvetica, sans-serif; font-weight: 400; top:0px;left:0px;width:500px;height:20px">System text</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    expect(codesOf(result)).toContain("FALLBACK_FONT");
    const finding = result.findings.find((f) => f.code === "FALLBACK_FONT");
    expect(finding.severity).toBe("error");
    expect(finding.page).toBe(1);
    expect(finding.blockIndex).toBe(0);
    expect(finding.message).toContain("Helvetica");
    expect(finding.fix.length).toBeGreaterThan(10);
    expect(result.ok).toBe(false);
  });

  test("FALLBACK_FONT: an italic run with no bundled italic face", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-style: italic; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Italic text</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const finding = result.findings.find((f) => f.code === "FALLBACK_FONT");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("error");
    expect(finding.message).toContain("italic");
    // Missing italic face = unverified coverage, not proven fallback:
    // the browser may synthesize oblique from the bundled roman face.
    expect(finding.message).toContain("unverified");
    expect(finding.message).not.toContain("fell back to a system font");
  });

  test("WEIGHT_NOT_COVERED: a weight no bundled face covers is a mismatch, not a fallback", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 900; top:0px;left:0px;width:500px;height:20px">Heavy text</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const finding = result.findings.find((f) => f.code === "WEIGHT_NOT_COVERED");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("warning");
    expect(finding.message).toContain("900");
    expect(codesOf(result)).not.toContain("FALLBACK_FONT");
  });

  test("weight mismatch + uncovered glyph: warning AND glyph error", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 900; top:0px;left:0px;width:500px;height:20px">Total \u20B9 500</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const glyph = result.findings.find((f) => f.code === "GLYPH_UNCOVERED");
    const weight = result.findings.find((f) => f.code === "WEIGHT_NOT_COVERED");
    expect(glyph).toBeDefined();
    expect(glyph.severity).toBe("error");
    expect(weight).toBeDefined();
    expect(weight.severity).toBe("warning");
    expect(result.ok).toBe(false);
  });

  test("a display:none span is excluded from font checks", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Visible <span style="display: none; font-family: Helvetica">hidden</span> text</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    expect(codesOf(result)).not.toContain("FALLBACK_FONT");
  });

  test("a display:none top-level block is excluded entirely (runs and fullText fallback)", () => {
    const html = documentHtml(
      page(
        '<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Visible</p>' +
        '<p style="display: none; font-family: Helvetica; font-weight: 400; top:30px;left:0px;width:500px;height:20px">Hidden system text</p>'
      )
    );

    const report = buildReport(html);
    expect(report.pages[0].blocks).toHaveLength(1);
    expect(report.pages[0].blocks[0].text).toBe("Visible");
    const result = lintLayoutReport(report);
    expect(codesOf(result)).not.toContain("FALLBACK_FONT");
  });

  test("FALLBACK_FONT: a non-bundled span inside a bundled paragraph is caught per run", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Fine <span style="font-family: Helvetica">system</span> text</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const finding = result.findings.find((f) => f.code === "FALLBACK_FONT");
    expect(finding).toBeDefined();
    expect(finding.blockIndex).toBe(0);
    expect(finding.message).toContain("Helvetica");
  });

  test("FONT_COVERAGE_UNVERIFIED: a viewer font alias is neither pass nor failure", () => {
    const html = documentHtml(
      page('<p style="font-family: Fnt_1; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Aliased</p>')
    );

    const report = buildReport(html);
    expect(report.unresolvedFontChecks).toHaveLength(1);
    expect(report.fontIssues).toHaveLength(0);

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "FONT_COVERAGE_UNVERIFIED");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("warning");
    expect(result.ok).toBe(true);
  });

  test("FALLBACK_FONT: a bundled family that is not embedded in this document", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Text</p>')
    );

    const report = buildReport(html, { embeddedFamilies: ["JetBrains Mono"] });
    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "FALLBACK_FONT");
    expect(finding).toBeDefined();
    expect(finding.message).toContain("not embedded");
  });

  test("GLYPH_UNCOVERED: a character outside the bundled unicode coverage", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Total \u20B9 500</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const finding = result.findings.find((f) => f.code === "GLYPH_UNCOVERED");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("error");
    expect(finding.message).toContain("U+20B9");
    expect(finding.fix.toLowerCase()).toContain("unicode");
  });

  test("SPLIT_PARAGRAPH: a block cut across a page boundary", () => {
    const html = documentHtml(
      page('<p data-ref="abc" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px">Long paragraph</p>') +
      page('<p data-ref="abc" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px">Long paragraph</p>')
    );

    const report = buildReport(html);
    expect(report.splitBlocks).toHaveLength(1);
    expect(report.splitBlocks[0].pages).toEqual([1, 2]);

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "SPLIT_PARAGRAPH");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("warning");
    expect(finding.page).toBe(1);
    expect(finding.message).toContain("1");
  });

  test("ORPHANED_HEADING: a heading stranded as the last block on a page", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Body</p>' +
        '<h2 style="font-family: Lora; font-weight: 700; top:30px;left:0px;width:500px;height:30px">Stranded</h2>')
    );

    const report = buildReport(html);
    expect(report.orphanedHeadings).toHaveLength(1);
    expect(report.orphanedHeadings[0].text).toBe("Stranded");

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "ORPHANED_HEADING");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("warning");
    expect(finding.page).toBe(1);
  });

  test("ORPHANED_HEADING: a heading followed by content is not orphaned", () => {
    const html = documentHtml(
      page('<h2 style="font-family: Lora; font-weight: 700; top:0px;left:0px;width:500px;height:30px">Kept</h2>' +
        '<p style="font-family: Lora; font-weight: 400; top:40px;left:0px;width:500px;height:20px">Body</p>')
    );

    const report = buildReport(html);
    expect(report.orphanedHeadings).toHaveLength(0);
    expect(codesOf(lintLayoutReport(report))).not.toContain("ORPHANED_HEADING");
  });

  test("TABLE_HEADER_NOT_REPEATED: a table continuing without its header row", () => {
    const html = documentHtml(
      page('<table data-ref="t1" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px"><thead><tr><th>Date</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>') +
      page('<table data-ref="t1" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px"><tbody><tr><td>2</td></tr></tbody></table>')
    );

    const report = buildReport(html);
    expect(report.tableContinuations).toHaveLength(1);
    expect(report.tableContinuations[0].page).toBe(2);
    expect(report.tableContinuations[0].headerRepeated).toBe(false);

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "TABLE_HEADER_NOT_REPEATED");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("warning");
    expect(finding.page).toBe(2);
  });

  test("TABLE_HEADER_NOT_REPEATED: a table that repeats its header is not reported", () => {
    const html = documentHtml(
      page('<table data-ref="t1" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px"><thead><tr><th>Date</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>') +
      page('<table data-ref="t1" style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:200px"><thead><tr><th>Date</th></tr></thead><tbody><tr><td>2</td></tr></tbody></table>')
    );

    const report = buildReport(html);
    expect(report.tableContinuations).toHaveLength(1);
    expect(report.tableContinuations[0].headerRepeated).toBe(true);
    expect(codesOf(lintLayoutReport(report))).not.toContain("TABLE_HEADER_NOT_REPEATED");
  });

  test("OVERFLOW: content that extends beyond the page content box", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:900px;height:20px">Too wide</p>')
    );

    const report = buildReport(html);
    expect(report.overflow).toHaveLength(1);
    expect(report.overflow[0].page).toBe(1);
    expect(report.overflow[0].direction).toBe("horizontal");
    expect(report.overflow[0].overflowPx).toBe(300);

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "OVERFLOW");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("error");
    expect(finding.message).toContain("300px");
  });

  test("OVERFLOW: a line of content pushed past the bottom of the content box", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; line-height: 28px; top:790px;left:0px;width:500px;height:60px">Clipped line</p>')
    );

    const report = buildReport(html);
    expect(report.overflow).toHaveLength(1);
    expect(report.overflow[0].direction).toBe("vertical");
    expect(report.overflow[0].overflowPx).toBe(50);
    expect(codesOf(lintLayoutReport(report))).toContain("OVERFLOW");
  });

  test("OVERFLOW: a few pixels of leading past the content box is not a defect", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; line-height: 28px; top:780px;left:0px;width:500px;height:25px">Last line</p>')
    );

    const report = buildReport(html);
    expect(report.overflow).toHaveLength(0);
    expect(codesOf(lintLayoutReport(report))).not.toContain("OVERFLOW");
  });

  test("EXCESS_WHITESPACE: a page that leaves most of its content box empty", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">Short</p>')
    );

    const report = buildReport(html);
    expect(report.whitespace[0].ratio).toBeGreaterThan(0.9);

    const result = lintLayoutReport(report);
    const finding = result.findings.find((f) => f.code === "EXCESS_WHITESPACE");
    expect(finding).toBeDefined();
    expect(finding.severity).toBe("info");
    expect(finding.message).toContain("%");
  });

  test("EXCESS_WHITESPACE: a full page is not reported", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:800px">Full</p>')
    );

    const report = buildReport(html);
    expect(report.whitespace[0].ratio).toBe(0);
    expect(codesOf(lintLayoutReport(report))).not.toContain("EXCESS_WHITESPACE");
  });

  test("the lint summary counts every severity", () => {
    const html = documentHtml(
      page('<h2 style="font-family: Helvetica; font-weight: 700; top:0px;left:0px;width:900px;height:20px">Stranded</h2>')
    );

    const result = lintLayoutReport(buildReport(html));
    expect(result.summary.total).toBe(result.findings.length);
    expect(result.summary.error).toBeGreaterThan(0);
    expect(result.summary.warning).toBeGreaterThan(0);
    expect(result.summary.info).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
  });

  test("findings are ordered by page then block", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:20px">A</p>' +
        '<p style="font-family: Lora; font-weight: 400; top:30px;left:0px;width:900px;height:20px">B</p>') +
      page('<p style="font-family: Helvetica; font-weight: 400; top:0px;left:0px;width:500px;height:20px">C</p>')
    );

    const result = lintLayoutReport(buildReport(html));
    const pages = result.findings.map((f) => f.page);
    expect(pages).toEqual(pages.slice().sort((a, b) => a - b));
  });

  test("the whitespace threshold is configurable", () => {
    const html = documentHtml(
      page('<p style="font-family: Lora; font-weight: 400; top:0px;left:0px;width:500px;height:400px">Half</p>')
    );

    expect(codesOf(lintLayoutReport(buildReport(html)))).toContain("EXCESS_WHITESPACE");
    const relaxed = lintLayoutReport(buildReport(html), { whitespaceThreshold: 0.9 });
    expect(codesOf(relaxed)).not.toContain("EXCESS_WHITESPACE");
  });
});

describe("print snapshot helpers", () => {
  test("the print @page size has no margin", () => {
    const css = printSnapshot.buildPrintCss({ engine: "pagedjs", pageSizeMm: { width: 210, height: 297 } });
    expect(css).toContain("@page { size: 210mm 297mm; margin: 0; }");
  });

  test("the footer pins the Paged.js margin boxes to the page bottom", () => {
    const css = printSnapshot.buildPrintCss({ engine: "pagedjs", showFooter: true });
    expect(css).toContain(".pagedjs_page .pagedjs_margin-bottom-left");
    expect(css).toContain("position: absolute !important; bottom: 0 !important");
  });

  test("the CSS-owned footer uses the page counters", () => {
    const css = printSnapshot.buildFooterCss({ showFooter: true, chapterTitle: 'A "chapter"' });
    expect(css).toContain("counter(pages)");
    expect(css).toContain("@bottom-left");
    expect(css).not.toContain('"chapter"');
  });

  test("the default page sizes match core/doc-engines.js", () => {
    for (const pageSize of Object.keys(PAGE_SIZES)) {
      const canonical = getPageSizeMm(pageSize, "portrait");
      const snapshot = printSnapshot.pageSizeMm(pageSize, "portrait");
      expect(snapshot.width).toBe(canonical.width);
      expect(snapshot.height).toBe(canonical.height);
    }
  });

  test("a normalized Letter size survives re-normalization in buildPrintCss", () => {
    const normalized = printSnapshot.normalizeOptions({ engine: "pagedjs", pageSize: "Letter", orientation: "portrait" });
    const css = printSnapshot.buildPrintCss(normalized);
    expect(css).toContain("@page { size: 215.9mm 279.4mm; margin: 0; }");
  });

  test("the pinned engine URLs carry a version", () => {
    for (const key of Object.keys(printSnapshot.PINNED_ENGINES)) {
      const engine = printSnapshot.PINNED_ENGINES[key];
      expect(engine.version).toBeTruthy();
      expect(engine.script).toContain(engine.version);
    }
  });
});
