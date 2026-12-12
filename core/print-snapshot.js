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

// core/print-snapshot.js
// Shared print-snapshot builder.
//
// The browser export path (public/app.js → buildEnginePrintSnapshot) and the
// server-side PDF path (scripts/render-pdf.mjs) must not drift: both print
// the *already paginated* DOM, and both need the same surgery on it —
//
//   1. phantom-page culling      (a page box with no content area is not a page)
//   2. @page size with margin 0  (each .pagedjs_page is already the full page)
//   3. container neutralisation  (drop the preview's zoom/transform/geometry)
//   4. static counter(pages)     (native print does not run a pagination engine)
//   5. footer pinning            (native print ignores @page margin boxes)
//   6. margin-box at-rule strip  (native print does not support @bottom-*)
//
// This module is dependency-free (no require() at module scope) and is
// published as a UMD-ish global so the exact same code can run
//
//   * in Node   — require('core/print-snapshot.js')
//   * in a page — <script src="core/print-snapshot.js"></script> then
//                 globalThis.FlatWritePrintSnapshot.buildPrintSnapshot(doc, opts)
//
// The functions take a `document` as an argument; nothing here touches a
// browser global at import time.
//
// FOLLOW-UP WIRING (not done here, public/app.js is owned elsewhere):
//   public/app.js currently keeps its own inline copy of this logic in
//   buildEnginePrintSnapshot(). Once that file is free to change, replace the
//   body of that function with a call into this module so the browser export
//   and the server export cannot drift. Two behavioural differences to keep in
//   mind when wiring:
//     * this module PRESERVES the existing <body> class list and appends
//       "fw-print-snapshot engine-<key>"; the inline app.js copy REPLACES it.
//       The server render path (core/render.js) emits <body class="fw-render">
//       and every rule in core/document-css.js is scoped under ".fw-render",
//       so replacing the class would strip all document styling from the PDF.
//       Pass replaceBodyClass: true to reproduce the app's exact behaviour.
//     * this module never calls window.print() unless options.autoPrint is
//       left true; the server path prints through page.pdf() instead.

(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.FlatWritePrintSnapshot = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  /* ── Pinned pagination engines ──────────────────────────────────────────
   *
   * core/doc-engines.js loads Paged.js from an UNPINNED unpkg URL
   * ("https://unpkg.com/pagedjs/dist/paged.polyfill.js"), so the build can
   * change under us. The server pipeline must not depend on a moving target,
   * so the pinned URLs live here and are passed in by the caller. The
   * doc-engines.js table is intentionally NOT edited by this change.
   */
  var PINNED_ENGINES = {
    pagedjs: {
      key: 'pagedjs',
      label: 'Paged.js',
      version: '0.4.3',
      script: 'https://unpkg.com/pagedjs@0.4.3/dist/paged.polyfill.js',
      module: false
    },
    vivliostyle: {
      key: 'vivliostyle',
      label: 'Vivliostyle',
      version: '2.43.3',
      script: 'https://esm.unpkg.com/@vivliostyle/core@2.43.3',
      module: true
    }
  };

  /* Fallback page geometry in millimetres. core/doc-engines.js is the
     canonical table (PAGE_SIZES); this copy keeps the module dependency-free
     so it can be evaluated inside a browser page context. Callers that can
     reach doc-engines.js should pass pageSizeMm explicitly — the server
     pipeline does. */
  var PAGE_SIZES_MM = {
    A4: [210, 297],
    Letter: [215.9, 279.4],
    Legal: [215.9, 355.6],
    A5: [148, 210]
  };

  var PRINT_CSS_ID = '_fw_print_snapshot';

  function pageSizeMm(pageSize, orientation) {
    var size = PAGE_SIZES_MM[pageSize] || PAGE_SIZES_MM.A4;
    return orientation === 'landscape'
      ? { width: size[1], height: size[0] }
      : { width: size[0], height: size[1] };
  }

  function normalizeOptions(options) {
    var opts = options || {};
    var orientation = opts.orientation === 'landscape' ? 'landscape' : 'portrait';
    var size;
    if (opts.pageSizeMm && Number(opts.pageSizeMm.width) > 0 && Number(opts.pageSizeMm.height) > 0) {
      size = { width: Number(opts.pageSizeMm.width), height: Number(opts.pageSizeMm.height) };
    } else {
      size = pageSizeMm(opts.pageSize || 'A4', orientation);
    }
    return {
      engine: opts.engine === 'vivliostyle' ? 'vivliostyle' : 'pagedjs',
      // Carry the resolved size forward: buildPrintCss re-normalizes its
      // input, and without pageSizeMm here it would look for pageSize,
      // find none, and silently fall back to A4 geometry.
      pageSizeMm: { width: size.width, height: size.height },
      pageWidthMm: size.width,
      pageHeightMm: size.height,
      orientation: orientation,
      showFooter: opts.showFooter === true,
      chapterTitle: typeof opts.chapterTitle === 'string' ? opts.chapterTitle : '',
      fontFamily: typeof opts.fontFamily === 'string' && opts.fontFamily ? opts.fontFamily : '',
      autoPrint: opts.autoPrint !== false,
      replaceBodyClass: opts.replaceBodyClass === true
    };
  }

  function hasClass(el, name) {
    return !!(el && el.classList && el.classList.contains(name));
  }

  function toArray(list) {
    return Array.prototype.slice.call(list || []);
  }

  /* ── Phantom page detection ────────────────────────────────────────────
   *
   * A Paged.js page that holds no content renders only the margin grid: the
   * .pagedjs_area is absent. Those are phantom pages and must not count
   * towards the printed page count (they are the "n x n blank page" artefact
   * when wide content overflows into an intermediate box).
   *
   * The candidate set is scoped to the ENGINE-owned containers
   * (.pagedjs_pages / [data-vivliostyle-spread-container]) and to their
   * DIRECT children. The sanitizer allows class="pagedjs_page" and
   * data-vivliostyle-page-container on arbitrary user-authored elements, so a
   * clone-wide descendant search would let user markup inflate the page
   * count and drive the culling decisions.
   */
  function isPrintablePage(box) {
    if (!box) return false;
    if (hasClass(box, 'pagedjs_page')) {
      var sheet = box.querySelector(':scope > .pagedjs_sheet');
      var pagebox = sheet ? sheet.querySelector(':scope > .pagedjs_pagebox') : null;
      if (!sheet || !pagebox) return false;
      if (!pagebox.querySelector(':scope > .pagedjs_area')) return false;
      return true;
    }
    if (box.getAttribute && box.getAttribute('data-vivliostyle-page-container') !== null) {
      if (!box.querySelector('[data-vivliostyle-page-margin-box], main, .pagedjs_area')) return false;
      return true;
    }
    return false;
  }

  /**
   * Collect the page boxes of a paginated document.
   * @returns {{pages: Element[], all: Element[], phantomCount: number}}
   */
  function collectPrintablePages(sourceDocument) {
    if (!sourceDocument) return { pages: [], all: [], phantomCount: 0 };
    var pagesFlow = sourceDocument.querySelector('.pagedjs_pages');
    var pagedPages = pagesFlow
      ? toArray(pagesFlow.querySelectorAll(':scope > .pagedjs_page'))
      : [];
    var spread = sourceDocument.querySelector('[data-vivliostyle-spread-container]');
    var vivliostylePages = spread
      ? toArray(spread.querySelectorAll(':scope > [data-vivliostyle-page-container]'))
      : [];
    var all = pagedPages.concat(vivliostylePages);
    var printable = all.filter(isPrintablePage);
    return { pages: printable, all: all, phantomCount: all.length - printable.length };
  }

  /* ── CSS builders ─────────────────────────────────────────────────────── */

  /**
   * Escape a string for safe interpolation into a CSS `content: "..."` value.
   * `<` and `&` are neutralised with CSS numeric escapes so an authored
   * chapter title can never terminate the style element or inject markup.
   */
  function escapeCssString(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/</g, '\\3C ')
      .replace(/&/g, '\\26 ')
      .replace(/\r?\n/g, ' ');
  }

  /**
   * The @page margin-box CSS for engines whose footer is CSS-owned
   * (Vivliostyle). Paged.js owns its footer through the DOM instead
   * (applyFooterContent) because counter(page)/counter(pages) only resolve
   * while an engine is actively paginating.
   *
   * The footer must name the document font explicitly: the margin boxes are
   * generated by the engine OUTSIDE the document's CSS scope, so without a
   * font-family they fall back to the viewer default (Times) and a system
   * font gets embedded in the PDF.
   */
  function buildFooterCss(options) {
    var opts = normalizeOptions(options);
    var fontFamily = opts.fontFamily ? ' font-family: \'' + escapeCssString(opts.fontFamily) + '\';' : '';
    if (!opts.showFooter) {
      return '@page { @bottom-left { content: none; } @bottom-right { content: none; } }';
    }
    var safeChapter = escapeCssString(opts.chapterTitle);
    return '@page {'
      + ' @bottom-left { content: "' + safeChapter + '"; font-size: 8px; color: #666; vertical-align: middle;' + fontFamily + ' }'
      + ' @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 8px; color: #666; vertical-align: middle;' + fontFamily + ' }'
      + ' }';
  }

  /**
   * The print stylesheet injected into the snapshot. The @page margin is 0
   * because every .pagedjs_page in the body is already sized to the FULL
   * physical page (the engine's own content margins live inside the
   * .pagedjs_pagebox). Adding a margin here shrinks Chrome's printable area
   * below the full page height, so each page spills onto a second PDF page.
   */
  function buildPrintCss(options) {
    var opts = normalizeOptions(options);
    var pageGeometry = 'width: ' + opts.pageWidthMm + 'mm !important; height: ' + opts.pageHeightMm + 'mm !important;';
    var css =
      '@page { size: ' + opts.pageWidthMm + 'mm ' + opts.pageHeightMm + 'mm; margin: 0; }' +
      'html, body { margin: 0 !important; padding: 0 !important; width: auto !important; height: auto !important; overflow: visible !important; background: #fff !important; }' +
      '.pagedjs_pages, [data-vivliostyle-spread-container], [data-vivliostyle-outer-zoom-box] { display: block !important; width: auto !important; height: auto !important; min-width: 0 !important; transform: none !important; zoom: 1 !important; }' +
      '.pagedjs_page, [data-vivliostyle-page-container] { ' + pageGeometry + ' display: block !important; position: relative !important; margin: 0 !important; border: 0 !important; outline: 0 !important; box-shadow: none !important; overflow: hidden !important; transform: none !important; break-after: page !important; page-break-after: always !important; }' +
      '.pagedjs_page:last-child, [data-vivliostyle-page-container]:last-child { break-after: auto !important; page-break-after: auto !important; }' +
      '#vivl-viewport { width: auto !important; height: auto !important; overflow: visible !important; }' +
      '@media screen { .pagedjs_page, [data-vivliostyle-page-container] { margin: 10px auto !important; } }' +
      '@media print { .pagedjs_page, [data-vivliostyle-page-container] { margin: 0 !important; } }';

    if (opts.showFooter) {
      /* The @page margin-box rules were stripped (native print does not
         support them), so the margin-box elements the engine already
         rendered into the page DOM lose their positioning. Pin them to the
         bottom margin area. The rules defeat any inherited transform and
         stay clear of the page's overflow: hidden. */
      css +=
        '.pagedjs_page .pagedjs_margin-bottom-left, .pagedjs_page .pagedjs_margin-bottom-right {' +
        'position: absolute !important; bottom: 0 !important; left: auto !important; right: auto !important;' +
        'font-size: 8px !important; color: #666 !important; width: auto !important; height: auto !important;' +
        'max-width: 45% !important; overflow: visible !important; transform: none !important; writing-mode: horizontal-tb !important;' +
        'z-index: 1 !important; }' +
        '.pagedjs_page .pagedjs_margin-bottom-left { left: 0 !important; text-align: left !important; }' +
        '.pagedjs_page .pagedjs_margin-bottom-right { right: 0 !important; text-align: right !important; }' +
        '.pagedjs_page .pagedjs_margin-bottom-left .pagedjs_margin-content,' +
        '.pagedjs_page .pagedjs_margin-bottom-right .pagedjs_margin-content {' +
        'display: inline-block !important; max-width: 100% !important; white-space: normal !important;' +
        'word-break: break-word !important; }';
    }
    if (opts.fontFamily) {
      /* The engine generates the page-margin boxes outside the document's
         CSS scope, so they inherit the viewer default (a serif system
         font) unless the document font is named here. A system font
         embedded in the PDF is exactly what the font gate rejects. The
         rule has to reach the descendants too: the margin box carries an
         inline font-family, and its inner spans inherit from it. */
      css +=
        '.pagedjs_page .pagedjs_margin-content, .pagedjs_page .pagedjs_margin-content *, ' +
        '[data-vivliostyle-page-margin-box], [data-vivliostyle-page-margin-box] * {' +
        "font-family: '" + escapeCssString(opts.fontFamily) + "' !important; }";
    }
    return css;
  }

  /* ── DOM-owned footer (Paged.js) ──────────────────────────────────────── */

  function pickChapterTitle(pages) {
    var freq = Object.create(null);
    var order = [];
    for (var i = 0; i < pages.length; i++) {
      var area = pages[i].querySelector('.pagedjs_area');
      if (!area) continue;
      var h1 = area.querySelector('h1');
      if (!h1) continue;
      var text = String(h1.textContent || '').replace(/^\s+|\s+$/g, '');
      if (!text) continue;
      if (!Object.prototype.hasOwnProperty.call(freq, text)) {
        freq[text] = 0;
        order.push(text);
      }
      freq[text]++;
    }
    if (!order.length) return '';
    var best = order[0];
    for (var j = 1; j < order.length; j++) {
      if (freq[order[j]] > freq[best]) best = order[j];
    }
    return best;
  }

  function isTrustedMarginContent(el, side, bottomGrid) {
    if (!el) return false;
    var sideBox = el.parentElement;
    while (sideBox && !hasClass(sideBox, 'pagedjs_margin-bottom-' + side)) {
      sideBox = sideBox.parentElement;
    }
    return !!sideBox && !!bottomGrid && bottomGrid.contains(sideBox);
  }

  /**
   * Write the running footer into the margin-box DOM that Paged.js already
   * rendered. The total is resolved from the committed page list so the
   * footer reads "Page N of M" even though the snapshot is printed by
   * native print (where counter(pages) stays 0).
   */
  function applyFooterContent(sourceDocument, options) {
    var opts = normalizeOptions(options);
    if (!opts.showFooter || !sourceDocument) return { applied: 0, total: 0, chapter: '' };
    var pagesFlow = sourceDocument.querySelector('.pagedjs_pages');
    if (!pagesFlow) return { applied: 0, total: 0, chapter: '' };

    var candidates = toArray(pagesFlow.querySelectorAll(':scope > .pagedjs_page'));
    // The same printable predicate as snapshot culling: a phantom page
    // (sheet + pagebox but no content area) must not increment the
    // footer denominator or receive a number nobody prints.
    var pages = candidates.filter(isPrintablePage);
    var total = pages.length;
    var chapter = opts.chapterTitle || pickChapterTitle(pages);

    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var pgSheet = page.querySelector(':scope > .pagedjs_sheet');
      var pgBox = pgSheet ? pgSheet.querySelector(':scope > .pagedjs_pagebox') : null;
      if (!pgBox) continue;
      var bottomGrid = pgBox.querySelector(':scope > .pagedjs_margin-bottom');
      if (!bottomGrid) continue;
      var leftBox = bottomGrid.querySelector(':scope > .pagedjs_margin-bottom-left');
      var rightBox = bottomGrid.querySelector(':scope > .pagedjs_margin-bottom-right');
      var left = leftBox ? leftBox.querySelector(':scope > .pagedjs_margin-content') : null;
      var right = rightBox ? rightBox.querySelector(':scope > .pagedjs_margin-content') : null;
      if (isTrustedMarginContent(left, 'left', bottomGrid)) left.textContent = chapter;
      if (isTrustedMarginContent(right, 'right', bottomGrid)) right.textContent = 'Page ' + (p + 1) + ' of ' + total;
    }
    return { applied: total, total: total, chapter: chapter };
  }

  /**
   * Write the running footer into the margin-box DOM that Vivliostyle
   * already rendered.
   *
   * Vivliostyle resolves counter(page)/counter(pages) while it paginates,
   * so the rendered footer says "Page 1 of N" with N counted BEFORE the
   * phantom-page culling. The printable page count can be smaller, so the
   * numbers are rewritten here from the committed page list — the same
   * guarantee the Paged.js DOM footer gives.
   */
  function applyVivliostyleFooterContent(sourceDocument, options) {
    var opts = normalizeOptions(options);
    if (!opts.showFooter || !sourceDocument) return { applied: 0, total: 0, chapter: '' };
    var pages = collectPrintablePages(sourceDocument).pages;
    var total = pages.length;
    var chapter = opts.chapterTitle || pickVivliostyleChapterTitle(pages);
    for (var i = 0; i < pages.length; i++) {
      var leftBox = pages[i].querySelector('[data-vivliostyle-page-margin-box="bottom-left"]');
      var rightBox = pages[i].querySelector('[data-vivliostyle-page-margin-box="bottom-right"]');
      if (leftBox) leftBox.textContent = chapter;
      if (rightBox) rightBox.textContent = 'Page ' + (i + 1) + ' of ' + total;
    }
    return { applied: total, total: total, chapter: chapter };
  }

  function pickVivliostyleChapterTitle(pages) {
    for (var i = 0; i < pages.length; i++) {
      var area = pages[i].querySelector('[data-vivliostyle-page-area]');
      if (!area) continue;
      var h1 = area.querySelector('h1');
      if (!h1) continue;
      var text = String(h1.textContent || '').replace(/^\s+|\s+$/g, '');
      if (text) return text;
    }
    return '';
  }

  /* ── The snapshot itself ──────────────────────────────────────────────── */

  /**
   * Build the print-ready snapshot of an ALREADY PAGINATED document.
   *
   * @param {Document} sourceDocument the paginated document
   * @param {object} options { engine, pageSize|pageSizeMm, orientation,
   *                           showFooter, chapterTitle, autoPrint,
   *                           replaceBodyClass }
   * @returns {{html: string, pageCount: number, engine: string,
   *            phantomPagesRemoved: number}}
   */
  function buildPrintSnapshot(sourceDocument, options) {
    var opts = normalizeOptions(options);
    if (!sourceDocument) {
      return { html: '', pageCount: 0, engine: opts.engine, phantomPagesRemoved: 0 };
    }

    var clone = sourceDocument.documentElement.cloneNode(true);
    toArray(clone.querySelectorAll('script, #_fw_stripe, #_fw_kill_borders, link[rel="modulepreload"]'))
      .forEach(function (node) { node.remove(); });

    var body = clone.querySelector('body');
    if (body) {
      body.removeAttribute('style');
      var classes = [];
      var existing = String(body.getAttribute('class') || '').split(/\s+/);
      for (var ci = 0; ci < existing.length; ci++) {
        if (existing[ci]) classes.push(existing[ci]);
      }
      if (opts.replaceBodyClass) {
        classes = [];
      }
      classes.push('fw-print-snapshot');
      classes.push('engine-' + opts.engine);
      body.setAttribute('class', classes.join(' '));
    }
    clone.removeAttribute('style');

    var pagesFlow = clone.querySelector('.pagedjs_pages');
    if (pagesFlow) {
      pagesFlow.removeAttribute('style');
      toArray(pagesFlow.querySelectorAll(':scope > .pagedjs_page')).forEach(function (page) {
        page.removeAttribute('style');
      });
    }
    var spread = clone.querySelector('[data-vivliostyle-spread-container]');
    if (spread) spread.removeAttribute('style');
    var outerZoom = clone.querySelector('[data-vivliostyle-outer-zoom-box]');
    if (outerZoom) outerZoom.removeAttribute('style');
    var viewport = clone.querySelector('#vivl-viewport');
    if (viewport) viewport.removeAttribute('style');

    /* Keep the engine's generated layout stylesheets (their page-box
       selectors are required by the cloned DOM) but drop FlatWrite's
       preview-only shells and Vivliostyle's dynamic scroll/zoom style,
       which carries transform: scale() and would distort the snapshot. */
    if (opts.engine === 'vivliostyle') {
      var vivlShellStyle = clone.querySelector('#_fw_vivl_shell');
      if (vivlShellStyle) vivlShellStyle.remove();
    }
    var vivlScrollStyle = clone.querySelector('#vivl-scroll-style');
    if (vivlScrollStyle) vivlScrollStyle.remove();

    var vivliostylePages = [];
    if (spread) {
      vivliostylePages = toArray(spread.querySelectorAll(':scope > [data-vivliostyle-page-container]'));
      vivliostylePages.forEach(function (page) {
        page.removeAttribute('style');
        /* Strip only the inline layout overrides Vivliostyle injects
           (transform/zoom/width/height/position/top/left/right/bottom) so
           author inline styles survive. Page-margin boxes are the exception:
           they are positioned with exactly those properties, so stripping
           them would stack the footer on top of the chapter title. */
        toArray(page.querySelectorAll('[style]')).forEach(function (child) {
          if (child.closest('[data-vivliostyle-page-margin-box]')) return;
          /* Remove EXACT property names only. A regex over the style
             text also matches inside other properties — `height`
             inside `line-height` used to corrupt the declaration and
             silently drop the author's line spacing. The CSSOM
             removeProperty is exact; the fallback parser splits
             declarations and compares whole property names. */
          var cleaned;
          var cellTag = child.tagName ? String(child.tagName).toUpperCase() : '';
          /* Width survives on table cells (paginator column sizing)
             and on replaced elements such as images (an authored
             width:25% is content, not an engine override — stripping
             it would print the image at intrinsic size). */
          var preserveWidth = cellTag === 'TD' || cellTag === 'TH'
            || cellTag === 'IMG' || cellTag === 'VIDEO' || cellTag === 'CANVAS'
            || cellTag === 'SVG' || cellTag === 'PICTURE' || cellTag === 'EMBED'
            || cellTag === 'OBJECT' || cellTag === 'IFRAME';
          var layoutProps = ['transform', 'zoom', 'width', 'height', 'position', 'top', 'left', 'right', 'bottom']
            .filter(function (prop) { return !(preserveWidth && prop === 'width'); });
          if (child.style && typeof child.style.removeProperty === 'function') {
            layoutProps.forEach(function (prop) { child.style.removeProperty(prop); });
            cleaned = child.getAttribute('style') || child.style.cssText || '';
          } else {
            cleaned = String(child.getAttribute('style') || '')
              .split(';')
              .filter(function (decl) {
                var idx = decl.indexOf(':');
                if (idx < 1) return !!decl.trim();
                return layoutProps.indexOf(decl.slice(0, idx).trim().toLowerCase()) === -1;
              })
              .join(';')
              .replace(/^\s+|\s+$/g, '');
          }
          if (cleaned) {
            child.setAttribute('style', cleaned);
          } else {
            child.removeAttribute('style');
          }
        });
      });
    }

    var pagedPages = pagesFlow
      ? toArray(pagesFlow.querySelectorAll(':scope > .pagedjs_page'))
      : [];
    var allPageBoxes = pagedPages.concat(vivliostylePages);
    var pagesWithContent = allPageBoxes.filter(isPrintablePage);
    allPageBoxes.forEach(function (box) {
      if (pagesWithContent.indexOf(box) === -1) box.remove();
    });
    var pageCount = pagesWithContent.length;
    if (pageCount === 0) {
      throw new Error('The pagination engine produced no printable pages');
    }

    var printCss = sourceDocument.createElement('style');
    printCss.id = PRINT_CSS_ID;
    printCss.textContent = buildPrintCss(opts);
    clone.querySelector('head').appendChild(printCss);

    /* Replace counter(pages) in all cloned styles with the static page count
       (native print does not run a pagination engine, so the counter stays 0
       and the footer would read "Page N of 0"), and strip the CSS Paged
       Media margin-box at-rules (@bottom-left, @top-right, …) which native
       print does not support. The at-rules are removed directly rather than
       by parsing the @page block because @page can contain nested braces. */
    toArray(clone.querySelectorAll('style')).forEach(function (style) {
      if (style.id === PRINT_CSS_ID) return;
      var text = style.textContent;
      if (!text) return;
      if (text.indexOf('counter(pages)') !== -1) {
        style.textContent = text.split('counter(pages)').join(String(pageCount));
      }
      if (text.indexOf('@bottom-') !== -1 || text.indexOf('@top-') !== -1) {
        style.textContent = style.textContent.replace(/@(?:bottom|top)-(?:left|center|right)\s*\{[\s\S]*?\}/g, '');
      }
    });

    if (opts.autoPrint) {
      var printScript = sourceDocument.createElement('script');
      printScript.textContent = "window.addEventListener('load',function(){var f=document.fonts&&document.fonts.ready?document.fonts.ready:Promise.resolve();f.then(function(){setTimeout(function(){window.print();},100);});});";
      clone.querySelector('body').appendChild(printScript);
    }

    return {
      html: '<!DOCTYPE html>\n' + clone.outerHTML,
      pageCount: pageCount,
      engine: opts.engine,
      phantomPagesRemoved: allPageBoxes.length - pagesWithContent.length
    };
  }

  return {
    PINNED_ENGINES: PINNED_ENGINES,
    PRINT_CSS_ID: PRINT_CSS_ID,
    pageSizeMm: pageSizeMm,
    normalizeOptions: normalizeOptions,
    isPrintablePage: isPrintablePage,
    collectPrintablePages: collectPrintablePages,
    buildFooterCss: buildFooterCss,
    buildPrintCss: buildPrintCss,
    applyFooterContent: applyFooterContent,
    applyVivliostyleFooterContent: applyVivliostyleFooterContent,
    buildPrintSnapshot: buildPrintSnapshot,
    escapeCssString: escapeCssString
  };
});
