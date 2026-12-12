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

// core/layout-report.js
// Machine-readable layout report for a *paginated* document.
//
// The report is the thing that lets an agent fix layout without guessing:
// it names the blocks on every page, the blocks that straddle a page break,
// the headings stranded at the foot of a page, the tables that continue
// without their header row, the content that overflows the content box, the
// slack at the bottom of each page, and the runs whose font or glyphs fall
// outside the bundled faces.
//
// Like core/print-snapshot.js this module is published UMD-ish so the same
// code runs in Node (require) and inside a page (globalThis.FlatWriteLayoutReport).
// Nothing here touches a browser global at import time.
//
// The font inventory is a PARAMETER with a runtime default. The default is
// read from core/font-inventory.js through a guarded require() — the module
// is CommonJS, so a hard import would break the browser build. In a page
// context the caller must pass the inventory in (scripts/render-pdf.mjs does).

(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.FlatWriteLayoutReport = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var REPORT_VERSION = 1;
  var DEFAULT_WHITESPACE_THRESHOLD = 0.25;
  var DEFAULT_OVERFLOW_TOLERANCE = 1;

  /* ── Small DOM helpers (kept deliberately narrow so the module can run
        against a reduced DOM as well as a real browser) ─────────────────── */

  function elementChildren(el) {
    return Array.prototype.slice.call((el && el.children) || []);
  }

  function tagOf(el) {
    return String((el && el.tagName) || '').toUpperCase();
  }

  function attr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    var value = el.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  }

  function hasClass(el, name) {
    return !!(el && el.classList && el.classList.contains(name));
  }

  function classAttr(el) {
    return String(attr(el, 'class') || '');
  }

  function findFirstDescendant(root, predicate) {
    var kids = elementChildren(root);
    for (var i = 0; i < kids.length; i++) {
      if (predicate(kids[i])) return kids[i];
      var deeper = findFirstDescendant(kids[i], predicate);
      if (deeper) return deeper;
    }
    return null;
  }

  function normalizeText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function excerpt(value, max) {
    var limit = max || 120;
    var text = normalizeText(value);
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  }

  function computedStyleFor(el, doc) {
    var win = doc && doc.defaultView;
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        var style = win.getComputedStyle(el);
        if (style) {
          return {
            display: style.display || '',
            fontFamily: style.fontFamily || '',
            fontWeight: style.fontWeight || '400',
            fontStyle: style.fontStyle || 'normal',
            fontSize: style.fontSize || '16px',
            lineHeight: style.lineHeight || 'normal',
            paddingTop: style.paddingTop || '0px',
            paddingBottom: style.paddingBottom || '0px',
            paddingLeft: style.paddingLeft || '0px',
            paddingRight: style.paddingRight || '0px'
          };
        }
      } catch (e) { /* fall through to the inline-style fallback */ }
    }
    var inline = String(attr(el, 'style') || '');
    return {
      display: inlineValue(inline, 'display') || '',
      fontFamily: inlineValue(inline, 'font-family') || '',
      fontWeight: inlineValue(inline, 'font-weight') || '400',
      fontStyle: inlineValue(inline, 'font-style') || 'normal',
      fontSize: inlineValue(inline, 'font-size') || '16px',
      lineHeight: inlineValue(inline, 'line-height') || 'normal',
      paddingTop: inlineValue(inline, 'padding-top') || '0px',
      paddingBottom: inlineValue(inline, 'padding-bottom') || '0px',
      paddingLeft: inlineValue(inline, 'padding-left') || '0px',
      paddingRight: inlineValue(inline, 'padding-right') || '0px'
    };
  }

  function inlineValue(styleText, property) {
    var re = new RegExp('(?:^|;)\\s*' + property.replace(/[-]/g, '\\-') + '\\s*:\\s*([^;]+)', 'i');
    var m = styleText.match(re);
    return m ? m[1].trim() : '';
  }

  function toPx(value) {
    var n = parseFloat(value);
    return Number.isFinite(n) ? n : 0;
  }

  function rectOf(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    var r = el.getBoundingClientRect();
    if (!r) return null;
    return {
      top: Number(r.top) || 0,
      left: Number(r.left) || 0,
      right: Number(r.right) || 0,
      bottom: Number(r.bottom) || 0,
      width: Number(r.width) || 0,
      height: Number(r.height) || 0
    };
  }

  /* ── Block classification ─────────────────────────────────────────────── */

  var BLOCK_TAGS = {
    P: 'paragraph',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    UL: 'list', OL: 'list',
    TABLE: 'table',
    PRE: 'code',
    FIGURE: 'figure',
    IMG: 'image',
    BLOCKQUOTE: 'blockquote',
    HR: 'other',
    DL: 'list'
  };

  function classifyBlock(el) {
    var tag = tagOf(el);
    if (BLOCK_TAGS[tag]) return BLOCK_TAGS[tag];
    if (tag === 'DIV' && classAttr(el)) return 'other';
    return 'other';
  }

  /* Engine chrome that lives inside the page area but is not authored
     content: footnote boxes, margin boxes, the engine's own flow wrapper. */
  function isFlowNoise(el) {
    var cls = classAttr(el);
    if (cls.indexOf('pagedjs_footnote') !== -1) return true;
    if (cls.indexOf('pagedjs_margin') !== -1) return true;
    if (attr(el, 'data-vivliostyle-page-margin-box') !== null) return true;
    if (attr(el, 'data-vivliostyle-page-footer') !== null) return true;
    return false;
  }

  /* Attributes the engines put on their own containers. An element carrying
     one of these is engine structure, never an authored block. */
  var ENGINE_ATTRS = [
    'data-vivliostyle-page-area',
    'data-vivliostyle-page-area-container',
    'data-vivliostyle-page-box',
    'data-vivliostyle-bleed-box',
    'data-vivliostyle-flow-root',
    'data-vivliostyle-original-tag',
    'data-vivliostyle-page-container',
    'data-vivliostyle-spread-container',
    'data-vivliostyle-outer-zoom-box',
    'data-vivliostyle-page-margin-box'
  ];

  /* FlatWrite's own wrappers around the authored content. They are not
     blocks: the blocks live inside them. */
  var WRAPPER_CLASSES = ['fw-render', 'fw-column-flow', 'fw-print-snapshot'];

  function isEngineWrapper(el) {
    var cls = classAttr(el);
    if (cls.indexOf('pagedjs_') !== -1) return true;
    if (cls.indexOf('vivliostyle') !== -1) return true;
    for (var i = 0; i < ENGINE_ATTRS.length; i++) {
      if (attr(el, ENGINE_ATTRS[i]) !== null) return true;
    }
    for (var w = 0; w < WRAPPER_CLASSES.length; w++) {
      if (hasClass(el, WRAPPER_CLASSES[w])) return true;
    }
    return false;
  }

  function isContainerTag(el) {
    var tag = tagOf(el);
    return tag === 'DIV' || tag === 'MAIN' || tag === 'ARTICLE' || tag === 'SECTION';
  }

  function isBlockElement(el) {
    if (isEngineWrapper(el)) return false;
    var tag = tagOf(el);
    if (BLOCK_TAGS[tag]) return true;
    return tag === 'DIV' && !!classAttr(el);
  }

  /**
   * Find the element whose children are the authored blocks of a page.
   *
   * Paged.js wraps the flow in `.pagedjs_area > .pagedjs_page_content > div
   * > main > blocks`; Vivliostyle uses its own page-area wrapper. Rather
   * than hard-coding either shape, descend through generic containers while
   * the current level exposes no authored block element yet.
   */
  function resolveFlowRoot(area) {
    var node = area;
    for (var depth = 0; depth < 6; depth++) {
      var kids = elementChildren(node).filter(function (el) { return !isFlowNoise(el); });
      if (!kids.length) break;
      var exposesBlock = kids.some(isBlockElement);
      if (exposesBlock) break;
      if (kids.length !== 1) break;
      var only = kids[0];
      if (!isContainerTag(only)) break;
      node = only;
    }
    return node;
  }

  function findContentArea(pageEl, engine) {
    if (!pageEl) return null;
    if (engine === 'vivliostyle') {
      return pageEl.querySelector('[data-vivliostyle-page-area]') ||
        pageEl.querySelector('.pagedjs_area');
    }
    return pageEl.querySelector('.pagedjs_area') ||
      pageEl.querySelector('[data-vivliostyle-page-area]');
  }

  function contentBoxOf(area, style) {
    var rect = rectOf(area);
    if (!rect) return null;
    var padTop = toPx(style.paddingTop);
    var padBottom = toPx(style.paddingBottom);
    var padLeft = toPx(style.paddingLeft);
    var padRight = toPx(style.paddingRight);
    return {
      top: rect.top + padTop,
      left: rect.left + padLeft,
      right: rect.right - padRight,
      bottom: rect.bottom - padBottom,
      width: Math.max(0, rect.width - padLeft - padRight),
      height: Math.max(0, rect.height - padTop - padBottom)
    };
  }

  function tableHasHeaderRow(table) {
    if (!table) return false;
    if (findFirstDescendant(table, function (el) { return tagOf(el) === 'THEAD'; })) return true;
    var firstRow = findFirstDescendant(table, function (el) { return tagOf(el) === 'TR'; });
    if (!firstRow) return false;
    var cells = elementChildren(firstRow);
    if (!cells.length) return false;
    return cells.every(function (cell) { return tagOf(cell) === 'TH'; });
  }

  function blockSignature(el, tag, text) {
    var ref = attr(el, 'data-ref');
    if (ref) return 'ref:' + ref;
    var splitFrom = attr(el, 'data-split-from');
    if (splitFrom) return 'ref:' + splitFrom;
    var splitTo = attr(el, 'data-split-to');
    if (splitTo) return 'ref:' + splitTo;
    var id = attr(el, 'id');
    if (id) return 'id:' + id;
    // No stable source identity: return null. A text prefix is NOT an
    // identity — two unrelated paragraphs that start alike would be
    // grouped as one split block, and fragments of one block rarely
    // share a prefix anyway. Marker-less continuation detection is
    // unavailable rather than guessed; callers assign a unique
    // anonymous signature per occurrence.
    return null;
  }

  /* ── Font inventory helpers ───────────────────────────────────────────── */

  function loadDefaultInventory() {
    try {
      /* Guarded so the module stays loadable in a browser page context,
         where `require` does not exist. */
      if (typeof require === 'function' && typeof module === 'object' && module && module.exports) {
        var inv = require('./font-inventory');
        if (inv && inv.FONT_INVENTORY) return inv;
      }
    } catch (e) { /* no inventory available in this context */ }
    return null;
  }

  function firstFamily(fontFamily) {
    var raw = String(fontFamily || '').split(',')[0] || '';
    return raw.replace(/["']/g, '').replace(/^\s+|\s+$/g, '');
  }

  /**
   * Vivliostyle renames every font in the viewer DOM to an alias
   * ("Fnt_1", "Fnt_2", …), so the computed family of a block no longer
   * names a real family. The font coverage check cannot be resolved there;
   * the pdffonts gate (scripts/lint-pdf.mjs) is the backstop.
   */
  function isViewerAliasFamily(family) {
    return /^fnt[_ -]?\d+$/i.test(String(family || '').trim());
  }

  function parseWeight(value) {
    var n = parseInt(String(value == null ? '' : value), 10);
    return Number.isFinite(n) ? n : 400;
  }

  function normalizeStyle(value) {
    var s = String(value == null ? '' : value).trim().toLowerCase();
    if (s === 'italic' || s === 'oblique') return 'italic';
    return 'normal';
  }

  function weightRange(weightSpec) {
    var parts = String(weightSpec == null ? '' : weightSpec).trim().split(/\s+/);
    var lo = parseInt(parts[0], 10);
    var hi = parts.length > 1 ? parseInt(parts[1], 10) : lo;
    if (!Number.isFinite(lo)) return null;
    if (!Number.isFinite(hi)) hi = lo;
    if (hi < lo) { var t = lo; lo = hi; hi = t; }
    return { min: lo, max: hi };
  }

  function coversWeight(range, weight) {
    if (!range) return false;
    return weight >= range.min && weight <= range.max;
  }

  function parseUnicodeRange(spec) {
    var ranges = [];
    var re = /U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?/g;
    var m;
    while ((m = re.exec(String(spec || ''))) !== null) {
      var lo = parseInt(m[1], 16);
      var hi = m[2] ? parseInt(m[2], 16) : lo;
      if (!Number.isFinite(lo)) continue;
      if (!Number.isFinite(hi) || hi < lo) hi = lo;
      ranges.push([lo, hi]);
    }
    return ranges;
  }

  function inRanges(codePoint, ranges) {
    for (var i = 0; i < ranges.length; i++) {
      if (codePoint >= ranges[i][0] && codePoint <= ranges[i][1]) return true;
    }
    return false;
  }

  function uncoveredCharacters(text, ranges) {
    var seen = Object.create(null);
    var out = [];
    var chars = String(text == null ? '' : text);
    for (var i = 0; i < chars.length; i++) {
      var code = chars.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < chars.length) {
        var next = chars.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (code < 0x20) continue;
      if (inRanges(code, ranges)) continue;
      var key = String(code);
      if (seen[key]) continue;
      seen[key] = true;
      out.push({ char: String.fromCodePoint(code), codePoint: code });
    }
    return out;
  }

  /**
   * The families whose @font-face rules are actually present in the
   * document. The editor preview loads public/fonts.css (every bundled
   * family); the server render path inlines only the faces it needs, so a
   * family that is in the inventory but NOT in this document still falls
   * back to a system font at print time.
   */
  function collectEmbeddedFamilies(doc) {
    var families = [];
    if (!doc || typeof doc.querySelectorAll !== 'function') return families;
    var styles = doc.querySelectorAll('style');
    for (var i = 0; i < styles.length; i++) {
      var text = styles[i].textContent || '';
      var faceRe = /@font-face\s*\{([\s\S]*?)\}/g;
      var faceMatch;
      while ((faceMatch = faceRe.exec(text)) !== null) {
        var familyMatch = /font-family\s*:\s*([^;]+);/i.exec(faceMatch[1]);
        if (!familyMatch) continue;
        var name = familyMatch[1].replace(/["']/g, '').trim();
        if (name && families.indexOf(name) === -1) families.push(name);
      }
    }
    return families;
  }

  /**
   * Decide whether a block's computed font is actually covered by a bundled
   * face, and whether any of its characters fall outside the bundled
   * unicode coverage.
   */
  function checkFontCoverage(block, inventory, unicodeRange, embeddedFamilies) {
    var family = firstFamily(block.fontFamily);
    var weight = parseWeight(block.fontWeight);
    var style = normalizeStyle(block.fontStyle);
    var result = {
      family: family,
      weight: weight,
      style: style,
      covered: false,
      reason: null,
      unresolved: false,
      uncoveredChars: []
    };
    if (!family) {
      result.reason = 'no-font-family';
      return result;
    }
    if (isViewerAliasFamily(family)) {
      result.unresolved = true;
      result.covered = null;
      return result;
    }
    var faces = inventory && inventory[family];
    if (!faces || !faces.length) {
      result.reason = 'family-not-bundled';
      return result;
    }
    if (embeddedFamilies && embeddedFamilies.length && embeddedFamilies.indexOf(family) === -1) {
      result.reason = 'face-not-embedded';
      return result;
    }
    var styleFaces = faces.filter(function (face) { return normalizeStyle(face.style) === style; });
    if (!styleFaces.length) {
      result.reason = 'no-bundled-' + style + '-face';
      return result;
    }
    var weightFace = null;
    for (var i = 0; i < styleFaces.length; i++) {
      if (coversWeight(weightRange(styleFaces[i].weight), weight)) { weightFace = styleFaces[i]; break; }
    }
    if (!weightFace) {
      // No exact weight face: the browser substitutes the closest
      // bundled face. That is a weight mismatch (warning) — but the
      // glyphs must still be checked against those substitute faces,
      // and uncovered glyphs are an error on top of the warning.
      let bestDistance = Infinity;
      for (var w = 0; w < styleFaces.length; w++) {
        var wr = weightRange(styleFaces[w].weight);
        if (!wr) continue;
        var dist = weight < wr.min ? wr.min - weight : weight > wr.max ? weight - wr.max : 0;
        if (dist < bestDistance) bestDistance = dist;
      }
      var subRanges = [];
      styleFaces.forEach(function (face) {
        var range = weightRange(face.weight);
        if (!range) return;
        var distance = weight < range.min ? range.min - weight : weight > range.max ? weight - range.max : 0;
        if (distance !== bestDistance) return;
        parseUnicodeRange(face.unicodeRange || unicodeRange).forEach(function (r) { subRanges.push(r); });
      });
      var subUncovered = uncoveredCharacters(block.fullText, subRanges);
      result.weightMismatch = true;
      if (subUncovered.length) {
        result.uncoveredChars = subUncovered;
        result.reason = 'glyph-outside-coverage';
        return result;
      }
      result.reason = 'weight-not-covered';
      return result;
    }
    // Coverage is the union over faces COMPATIBLE with this run — same
    // style and a weight range covering the requested weight — kept as
    // every compatible subset (a glyph-only italic/currency face at
    // this weight still contributes its range). Borrowing ranges from
    // incompatible faces (e.g. a roman-only range for an italic run)
    // would mark glyphs covered that no face that can actually render
    // this run declares.
    var compatibleFaces = styleFaces.filter(function (face) {
      return coversWeight(weightRange(face.weight), weight);
    });
    var rangeFaces = compatibleFaces.length ? compatibleFaces : [weightFace];
    var ranges = [];
    rangeFaces.forEach(function (face) {
      parseUnicodeRange(face.unicodeRange || unicodeRange).forEach(function (r) { ranges.push(r); });
    });
    var uncovered = uncoveredCharacters(block.fullText, ranges);
    result.uncoveredChars = uncovered;
    if (uncovered.length) {
      result.reason = 'glyph-outside-coverage';
      return result;
    }
    result.covered = true;
    return result;
  }

  /* ── Report construction ──────────────────────────────────────────────── */

  function normalizeReportOptions(options) {
    var opts = options || {};
    var defaults = loadDefaultInventory();
    var inventory = opts.fontInventory || (defaults && defaults.FONT_INVENTORY) || null;
    var unicodeRange = opts.unicodeRange ||
      (defaults && defaults.UNICODE_RANGE) ||
      'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
    return {
      engine: opts.engine === 'vivliostyle' ? 'vivliostyle' : 'pagedjs',
      pages: opts.pages || null,
      fontInventory: inventory,
      unicodeRange: unicodeRange,
      fontCheckEnabled: !!inventory,
      embeddedFamilies: Array.isArray(opts.embeddedFamilies) ? opts.embeddedFamilies : null,
      whitespaceThreshold: typeof opts.whitespaceThreshold === 'number'
        ? opts.whitespaceThreshold
        : DEFAULT_WHITESPACE_THRESHOLD,
      overflowTolerance: typeof opts.overflowTolerance === 'number'
        ? opts.overflowTolerance
        : DEFAULT_OVERFLOW_TOLERANCE
    };
  }

  function detectPageElements(doc, engine) {
    var out = [];
    var root = (doc && doc.documentElement) || doc;
    var flow = root.querySelector ? root.querySelector('.pagedjs_pages') : null;
    if (flow) {
      elementChildren(flow).forEach(function (el) {
        if (hasClass(el, 'pagedjs_page')) out.push(el);
      });
    }
    var spread = root.querySelector ? root.querySelector('[data-vivliostyle-spread-container]') : null;
    if (spread) {
      elementChildren(spread).forEach(function (el) {
        if (attr(el, 'data-vivliostyle-page-container') !== null) out.push(el);
      });
    }
    if (!out.length && engine === 'vivliostyle') {
      var vivl = findFirstDescendant(root, function (el) {
        return attr(el, 'data-vivliostyle-page-container') !== null;
      });
      if (vivl) out.push(vivl);
    }
    return out;
  }

  /**
   * The text runs of a block, grouped by computed font. A block's own
   * computed style describes only its first font: a span inside a
   * paragraph can carry a non-bundled font while the paragraph checks
   * clean. Each text node is therefore checked against the computed
   * style of its containing element. Handles real DOM text nodes
   * (nodeType 3) and plain-string child nodes alike.
   */
  function collectTextRuns(el, doc) {
    var runs = [];
    var byKey = {};
    function addRun(ownerEl, rawText) {
      if (!rawText) return;
      var style = computedStyleFor(ownerEl, doc);
      var key = [style.fontFamily || '', style.fontWeight || '', style.fontStyle || ''].join('|');
      var run = byKey[key];
      if (!run) {
        run = {
          fontFamily: style.fontFamily || '',
          fontWeight: style.fontWeight || '',
          fontStyle: style.fontStyle || '',
          fullText: '',
          text: ''
        };
        byKey[key] = run;
        runs.push(run);
      }
      run.fullText += rawText;
    }
    function isHidden(el) {
      try {
        if (computedStyleFor(el, doc).display === 'none') return true;
      } catch (e) { /* fall through to the inline check */ }
      var inline = (el && typeof el.getAttribute === 'function' && el.getAttribute('style')) || '';
      return /(?:^|;)\s*display\s*:\s*none\b/i.test(String(inline));
    }
    function walk(node, ownerEl) {
      if (typeof node === 'string') {
        addRun(ownerEl, node);
        return;
      }
      if (!node) return;
      if (node.nodeType === 3) {
        addRun(ownerEl, node.nodeValue || node.textContent || '');
        return;
      }
      if (node.nodeType && node.nodeType !== 1) return;
      // Unrendered subtrees (display:none) produce no text layer:
      // their fonts must not be checked at all.
      if (ownerEl !== node && isHidden(node)) return;
      var children = node.childNodes || [];
      for (var c = 0; c < children.length; c++) walk(children[c], node);
    }
    walk(el, el);
    runs.forEach(function (run) { run.text = normalizeText(run.fullText); });
    return runs;
  }

  /**
   * Extract the page models (the DOM-derived facts) from a paginated
   * document. Kept separate from the analysis so the analysis stays pure.
   */
  function extractPageModels(sourceDocument, options) {
    var opts = normalizeReportOptions(options);
    if (!sourceDocument) return [];
    var doc = sourceDocument;
    var pageEls = opts.pages && opts.pages.length ? opts.pages : detectPageElements(doc, opts.engine);

    var models = [];
    for (var i = 0; i < pageEls.length; i++) {
      var pageEl = pageEls[i];
      var area = findContentArea(pageEl, opts.engine);
      var areaStyle = area ? computedStyleFor(area, doc) : null;
      var contentBox = area ? contentBoxOf(area, areaStyle) : null;
      var flowRoot = area ? resolveFlowRoot(area) : null;
      var blocks = [];

      if (flowRoot) {
        elementChildren(flowRoot).forEach(function (el) {
          if (isFlowNoise(el)) return;
          var tag = tagOf(el).toLowerCase();
          var text = normalizeText(el.textContent);
          var style = computedStyleFor(el, doc);
          // Hidden blocks never print: excluding them here (not just
          // in the run walker) keeps their text out of block.fullText
          // fallbacks and out of lint entirely.
          if (style && style.display === 'none') return;
          blocks.push({
            index: blocks.length,
            type: classifyBlock(el),
            tag: tag,
            text: excerpt(text),
            fullText: text,
            // Stable identity when the engine preserved one; otherwise
            // a unique anonymous signature, so marker-less fragments
            // are never grouped into a guessed split/continuation.
            signature: blockSignature(el, tag, text) || ('anon:' + i + ':' + blocks.length),
            fontRuns: collectTextRuns(el, doc),
            fontFamily: style.fontFamily,
            fontWeight: style.fontWeight,
            fontStyle: style.fontStyle,
            lineHeight: parseFloat(style.lineHeight) || 0,
            hasHeaderRow: tag === 'table' ? tableHasHeaderRow(el) : false,
            rect: rectOf(el)
          });
        });
      }

      models.push({
        index: i + 1,
        blockCount: blocks.length,
        contentBox: contentBox,
        blocks: blocks
      });
    }
    return models;
  }

  /**
   * Analyse page models into the layout report.
   */
  function analyzePageModels(models, options) {
    var opts = normalizeReportOptions(options);
    var pages = [];
    var splitBlocks = [];
    var orphanedHeadings = [];
    var tableContinuations = [];
    var overflow = [];
    var fontIssues = [];
    var unresolvedFontChecks = [];
    var whitespace = [];

    /* signature → occurrences, for split / continuation detection */
    var occurrences = Object.create(null);

    for (var p = 0; p < models.length; p++) {
      var model = models[p];
      var pageBlocks = [];
      var pageOverflow = [];
      var usedBottom = null;

      for (var b = 0; b < model.blocks.length; b++) {
        var block = model.blocks[b];
        /* Font coverage is per text run: a block can mix a bundled
           paragraph font with a non-bundled span, and the block's own
           computed style only ever described the first of them. The
           block's font field keeps the first run's verdict for shape
           compatibility; every failing run is reported with the
           enclosing block index. Unresolved runs (viewer aliases)
           are reported separately — neither a pass nor a failure. */
        var fontRuns = (block.fontRuns && block.fontRuns.length) ? block.fontRuns : [block];
        fontRuns.forEach(function (run, runIndex) {
          var runBlock = run === block ? block : {
            fontFamily: run.fontFamily,
            fontWeight: run.fontWeight,
            fontStyle: run.fontStyle,
            fullText: run.fullText || run.text || block.fullText || ''
          };
          var font = opts.fontCheckEnabled
            ? checkFontCoverage(runBlock, opts.fontInventory, opts.unicodeRange, opts.embeddedFamilies)
            : { family: firstFamily(runBlock.fontFamily), weight: parseWeight(runBlock.fontWeight), style: normalizeStyle(runBlock.fontStyle), covered: null, reason: null, unresolved: false, uncoveredChars: [] };
          if (runIndex === 0) block.font = font;
          if (font.covered === null && font.unresolved) {
            unresolvedFontChecks.push({
              page: model.index,
              blockIndex: block.index,
              type: block.type,
              text: block.text,
              family: font.family
            });
          } else if (!font.covered && font.reason) {
            fontIssues.push({
              page: model.index,
              blockIndex: block.index,
              type: block.type,
              text: block.text,
              family: font.family,
              weight: font.weight,
              style: font.style,
              reason: font.reason,
              weightMismatch: !!font.weightMismatch,
              uncoveredChars: font.uncoveredChars
            });
          }
        });
        pageBlocks.push(block);

        if (!Object.prototype.hasOwnProperty.call(occurrences, block.signature)) {
          occurrences[block.signature] = [];
        }
        occurrences[block.signature].push({
          page: model.index,
          blockIndex: block.index,
          type: block.type,
          text: block.text,
          fullText: block.fullText
        });

        if (block.rect) {
          if (usedBottom === null || block.rect.bottom > usedBottom) usedBottom = block.rect.bottom;
          if (model.contentBox) {
            var overRight = block.rect.right - model.contentBox.right;
            var overBottom = block.rect.bottom - model.contentBox.bottom;
            var over = Math.max(overRight, overBottom);
            /* Vertical slack: a block whose box ends a few pixels past the
               content box is usually the leading of the last line, not a
               clipped line. Half a line is the threshold below which the
               content is still readable. */
            var verticalTolerance = Math.max(opts.overflowTolerance, (block.lineHeight || 0) * 0.5);
            var horizontalTolerance = opts.overflowTolerance;
            var overVertical = overBottom - verticalTolerance;
            var overHorizontal = overRight - horizontalTolerance;
            if (overVertical > 0 || overHorizontal > 0) {
              var direction = overVertical >= overHorizontal ? 'vertical' : 'horizontal';
              var entry = {
                page: model.index,
                blockIndex: block.index,
                type: block.type,
                text: block.text,
                // The raw distance on the reported axis — not the max
                // of both axes dressed up with the other axis's label.
                overflowPx: Math.round(
                  (direction === 'vertical' ? Math.max(overBottom, 0) : Math.max(overRight, 0)) * 100
                ) / 100,
                direction: direction
              };
              pageOverflow.push(entry);
              overflow.push(entry);
            }
          }
        }

      }

      /* An orphaned heading is the last block on a page. */
      if (pageBlocks.length) {
        var last = pageBlocks[pageBlocks.length - 1];
        if (last.type === 'heading' && last.text) {
          orphanedHeadings.push({
            page: model.index,
            blockIndex: last.index,
            text: last.text
          });
        }
      }

      var ratio = 0;
      if (model.contentBox && model.contentBox.height > 0) {
        var bottom = usedBottom === null ? model.contentBox.top : usedBottom;
        ratio = (model.contentBox.bottom - bottom) / model.contentBox.height;
        if (!Number.isFinite(ratio) || ratio < 0) ratio = 0;
        if (ratio > 1) ratio = 1;
      } else if (!model.blockCount) {
        ratio = 1;
      }
      ratio = Math.round(ratio * 1000) / 1000;
      whitespace.push({ page: model.index, ratio: ratio });

      pages.push({
        index: model.index,
        blockCount: pageBlocks.length,
        contentBox: model.contentBox,
        whitespaceRatio: ratio,
        blocks: pageBlocks,
        overflow: pageOverflow
      });
    }

    /* Split blocks: the same authored element rendered on more than one page. */
    Object.keys(occurrences).forEach(function (signature) {
      var list = occurrences[signature];
      if (list.length < 2) return;
      var distinctPages = list.map(function (o) { return o.page; });
      var uniquePages = distinctPages.filter(function (p, i) { return distinctPages.indexOf(p) === i; });
      if (uniquePages.length < 2) return;
      // Text-prefix signatures are not identities (see blockSignature):
      // two unrelated blocks that merely start alike must not be
      // reported as one block split across pages. Continuation
      // detection for marker-less blocks is unavailable, not guessed.
      if (signature.indexOf('text:') === 0) return;
      splitBlocks.push({
        signature: signature,
        type: list[0].type,
        text: list[0].text,
        pages: uniquePages,
        occurrences: list.map(function (o) {
          return { page: o.page, blockIndex: o.blockIndex, type: o.type, text: o.text };
        })
      });
    });

    /* Table continuations: a table that starts on an earlier page and keeps
       going on this one — plus whether the header row came with it. */
    Object.keys(occurrences).forEach(function (signature) {
      var list = occurrences[signature];
      var tableEntries = list.filter(function (o) { return o.type === 'table'; });
      if (tableEntries.length < 2) return;
      if (signature.indexOf('text:') === 0) return;
      for (var t = 1; t < tableEntries.length; t++) {
        var entry = tableEntries[t];
        var pageModel = models[entry.page - 1];
        var block = pageModel && pageModel.blocks[entry.blockIndex];
        var previous = tableEntries[t - 1];
        tableContinuations.push({
          page: entry.page,
          blockIndex: entry.blockIndex,
          text: entry.text,
          continuedFromPage: previous.page,
          headerRepeated: !!(block && block.hasHeaderRow)
        });
      }
    });

    return {
      version: REPORT_VERSION,
      engine: opts.engine,
      pageCount: models.length,
      whitespaceThreshold: opts.whitespaceThreshold,
      fontCheckEnabled: opts.fontCheckEnabled,
      pages: pages,
      splitBlocks: splitBlocks,
      orphanedHeadings: orphanedHeadings,
      tableContinuations: tableContinuations,
      overflow: overflow,
      fontIssues: fontIssues,
      unresolvedFontChecks: unresolvedFontChecks,
      whitespace: whitespace
    };
  }

  /**
   * Build the full layout report from a paginated document.
   */
  function buildLayoutReport(sourceDocument, options) {
    var opts = normalizeReportOptions(options);
    if (!opts.embeddedFamilies) {
      var detected = collectEmbeddedFamilies(sourceDocument);
      if (detected.length) opts.embeddedFamilies = detected;
    }
    var models = extractPageModels(sourceDocument, opts);
    return analyzePageModels(models, opts);
  }

  return {
    REPORT_VERSION: REPORT_VERSION,
    buildLayoutReport: buildLayoutReport,
    extractPageModels: extractPageModels,
    analyzePageModels: analyzePageModels,
    collectEmbeddedFamilies: collectEmbeddedFamilies,
    classifyBlock: classifyBlock,
    checkFontCoverage: checkFontCoverage,
    parseUnicodeRange: parseUnicodeRange,
    parseWeight: parseWeight,
    normalizeStyle: normalizeStyle,
    firstFamily: firstFamily,
    weightRange: weightRange,
    normalizeText: normalizeText,
    excerpt: excerpt
  };
});
