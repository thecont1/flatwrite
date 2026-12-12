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

// core/render.js
'use strict';
const { marked } = require('marked');
const sanitize = require('sanitize-html');
const {
  absoluteFontSize,
  absoluteFontWeight,
  absoluteLineHeight,
} = require('./scale-map');
const { DOC_ENGINES } = require('./doc-engines');
const { buildDocumentCss, sanitizeFontName } = require('./document-css');
const { buildFontFaces } = require('./font-loader');
const { MATH_EXTENSIONS, katexInlineAssets, parseMarkdown: parseMdWithMath } = require('./math');

/* Allowed tags/attrs match the browser-side DOMPurify config in public/app.js */
const SANITIZE_OPTS = {
  allowedTags: [
    "h1","h2","h3","h4","h5","h6","p","a","img","ul","ol","li",
    "blockquote","pre","code","strong","em","del","s","table",
    "thead","tbody","tr","th","td","br","hr","div","span",
    "details","summary","main","section","article","aside",
    "header","footer","nav","figure","figcaption","dl","dt","dd",
    "sub","sup","small","mark","abbr","cite","q","kbd","input",
  ],
  allowedAttributes: {
    "*": ["class","id","role","aria-label","aria-hidden","tabindex","style","start","type","data-latex","data-latex-fallback"],
    "a": ["href","target","rel","title"],
    "img": ["src","alt","width","height","title"],
    "td": ["colspan","rowspan","align","valign"],
    "th": ["colspan","rowspan","align","valign","scope"],
    "table": ["border","cellpadding","cellspacing"],
    "input": ["type","checked","disabled"],
  },
  allowedSchemes: ["http","https","mailto"],
  allowProtocolRelative: true,
  disallowedTagsMode: "discard",
};

/** Escape HTML entities in a string */
function escapeHTML(str) {
  return String(str).replace(/[&<>"']/g, c =>
    ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function sanitizeHTML(raw) {
  return sanitize(raw, SANITIZE_OPTS);
}

/**
 * Resolve relative URLs in rendered HTML against a base URL.
 * Only rewrites src (img/video/source) and href (a) attributes that are not
 * already absolute, protocol-relative, data URIs, fragments, or mailto links.
 */
function resolveRelativeUrls(html, baseUrl) {
  if (!baseUrl) return html;

  let base;
  try {
    base = new URL('.', baseUrl).href;
  } catch (e) {
    return html;
  }

  function resolveUrl(url) {
    if (!url) return url;
    if (/^(?:https?:|data:|mailto:|#)/i.test(url)) return url;
    if (/^\/\//i.test(url)) return url;
    try {
      return new URL(url, base).href;
    } catch (e) {
      return url;
    }
  }

  html = html.replace(
    /(<(?:img|video|source)\s[^>]*?)src=(["'])([^"']+)\2/gi,
    (m, pre, q, src) => {
      const r = resolveUrl(src);
      return r !== src ? `${pre}src=${q}${r}${q}` : m;
    }
  );

  html = html.replace(
    /(<a\s[^>]*?)href=(["'])([^"']+)\2/gi,
    (m, pre, q, href) => {
      const r = resolveUrl(href);
      return r !== href ? `${pre}href=${q}${r}${q}` : m;
    }
  );

  return html;
}

/**
 * Coerce a frontmatter field to a finite number.
 */
function safeNumber(val, fallback, min, max) {
  const n = parseFloat(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Build the final rendering options from raw frontmatter.
 * Scale indices (size/weight/line) are preferred over absolute values.
 */
function resolveRenderOptions(fm) {
  const f = fm || {};
  // Accept both canonical YAML-codename fields (font, appFramework, size,
  // weight, line, width, zoom) and friendly aliases (fontFamily, framework,
  // fontSize, fontWeight, lineHeight, uiZoom). The MCP server and the
  // public HTTP API expose the friendly names; the editor's
  // buildShareYaml() writes the codenames. Both should reach the same
  // place — this is the single source of truth for what the renderer
  // accepts.
  const rawFont = f.fontFamily ?? f.font;
  const font = sanitizeFontName(rawFont || 'Inter');
  // fontSize / lineHeight / fontWeight: when STRING, treat as a scale
  // index (looks up in core/scale-map.js). When NUMBER, treat as an
  // absolute pixel/weight/line-height value. This matches the
  // editor's buildShareYaml() convention: size/weight/line are scale
  // token strings; the friendly JSON/MCP aliases preserve the same
  // semantic by dispatching on type.
  const fontSize = f.size !== undefined ? absoluteFontSize(f.size)
    : f.fontSize !== undefined ? (typeof f.fontSize === 'string'
        ? absoluteFontSize(f.fontSize)
        : Math.round(safeNumber(f.fontSize, 16, 8, 72)))
    : 16;
  const fontWeight = f.weight !== undefined ? absoluteFontWeight(f.weight)
    : f.fontWeight !== undefined ? (typeof f.fontWeight === 'string'
        ? absoluteFontWeight(f.fontWeight)
        : Math.round(safeNumber(f.fontWeight, 400, 100, 900)))
    : 400;
  const lineHeight = f.line !== undefined ? absoluteLineHeight(f.line)
    : f.lineHeight !== undefined ? (typeof f.lineHeight === 'string'
        ? absoluteLineHeight(f.lineHeight)
        : Math.round(safeNumber(f.lineHeight, 1.75, 0.8, 4.0) * 10) / 10)
    : 1.75;

  return {
    title: escapeHTML(String(f.title || '').slice(0, 500)),
    font,
    fontSize,
    fontWeight,
    lineHeight,
    docEngine: String(f.docEngine || 'none'),
    surfaceMode: String(f.surfaceMode || 'doc'),
    pageSize: String(f.pageSize || 'A4'),
    orientation: String(f.orientation || 'portrait'),
    marginsLR: String(f.marginsLR || 'normal'),
    marginsTB: String(f.marginsTB || 'normal'),
    footer: f.footer === true || f.footer === 'true' || f.footer === 'on',
    math: f.math === true || f.math === 'true' || f.math === 'on',
    contentWidth: safeNumber(f.width, 1100, 400, 1400),
    // Theme is a free-form identifier that the document CSS
    // interprets (e.g. via [data-theme="dark"]). We don't validate
    // against an allowlist here because the editor / WebMCP / public
    // HTTP API all just forward the string and the downstream
    // document-css.js consumes it. Coerce to a safe string with a
    // default of "light" so a missing theme still renders predictably.
    theme: String(f.theme || 'light').slice(0, 64).replace(/[^a-zA-Z0-9_-]/g, '-'),
  };
}

/* ── Public API ───────────────────────────────────────────────────────── */

/**
 * marked treats text like "- [ ] 6. Add docs" as a task-list item followed
 * by a nested ordered list. That produces a checkbox plus a separate "6."
 * marker. If the generated <ol> immediately follows the checkbox and has a
 * single item, unwrap it so the text reads as "6. Add docs" inline.
 */
function fixTaskListNumberedItems(html) {
  return html.replace(
    /<li([^>]*)>\s*(?:<p>\s*)?(<input[^>]*type="checkbox"[^>]*>)\s*(?:<\/p>\s*)?<ol(?:\s+start="(\d+)")?>\s*<li>(.*?)<\/li>\s*<\/ol>/gi,
    (m, attrs, inputHtml, num, text) => '<li' + attrs + '>' + inputHtml + ' ' + (num || '1') + '. ' + text
  );
}

/**
 * Add a stable class to task-list <li> items so we can hide the default bullet
 * without relying solely on the :has() selector. This is more robust on older
 * browsers and in some iframe/CSS edge cases. It also copes with marked
 * wrapping an empty checkbox in a <p>.
 */
function classifyTaskListItems(html) {
  return html.replace(
    /<li([^>]*)>\s*(?:<p>\s*)?(<input[^>]*type="checkbox"[^>]*>)/gi,
    (m, attrs, input) => {
      const classMatch = attrs.match(/class="([^"]*)"/);
      if (classMatch) {
        return '<li' + attrs.replace(/class="([^"]*)"/, 'class="$1 task-list-item"') + '>' + input;
      }
      return '<li class="task-list-item"' + attrs + '>' + input;
    }
  );
}

/* ── FlatWrite pagination primitives ──────────────────────────────────────────
 * These mirror the browser-side transforms in public/app.js. The server path
 * used to implement none of them, so a document rendered through /api/render
 * silently lost its spacing, its page breaks and its table column widths
 * while the editor preview kept them.
 *
 *   <fw-break lines="N" />     bounded vertical spacer (paged output only)
 *   <fw-pagebreak />           hard page break (paged output only)
 *   <!-- fw-cols: 14,56,30 -->  per-column widths for the next table
 */

/** Engines that paginate. Plain output ("none") is not a paged surface. */
const PAGED_ENGINES = new Set(['pagedjs', 'vivliostyle']);

/** Upper bound for <fw-break lines="N"> — matches the browser pipeline. */
const FW_PDF_BREAK_MAX = 24;

function isPagedEngine(engineKey) {
  return PAGED_ENGINES.has(String(engineKey || ''));
}

/**
 * Remove `<fw-<tag>` occurrences that never close with a `>` on their
 * OWN line. Bounded and linear: the search for `>` stops at the end
 * of the line, so a malformed directive can never consume prose up
 * to a later tag's bracket, and repeated malformed tags cannot rescan
 * the rest of the document. Well-formed tags pass through untouched
 * for the transform regexes below; a malformed run is dropped to
 * end-of-line.
 */
function stripUnclosedFwTags(text, tagName) {
  const lower = text.toLowerCase();
  const needle = '<' + tagName;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = lower.indexOf(needle, i);
    if (idx === -1) {
      out += text.slice(i);
      break;
    }
    const after = idx + needle.length;
    const nextCh = text[after] || '';
    if (/[a-z0-9-]/i.test(nextCh)) {
      out += text.slice(i, after);
      i = after;
      continue;
    }
    out += text.slice(i, idx);
    let eol = text.indexOf('\n', idx);
    if (eol === -1) eol = text.length;
    let close = -1;
    for (let j = after; j < eol; j++) {
      if (text[j] === '>') { close = j; break; }
    }
    if (close === -1) {
      i = eol;
    } else {
      out += text.slice(idx, after);
      i = after;
    }
  }
  return out;
}

/**
 * Apply `fn` to markdown OUTSIDE code: fenced blocks (closing fence =
 * same marker, at least as long, followed only by spaces/tabs),
 * four-space/tab indented code blocks at a block boundary, and
 * inline code spans (including single-backtick spans that cross
 * lines) pass through verbatim. A `<fw-pagebreak />` shown in a code
 * example is documentation, not a page break.
 */
function mapOutsideCode(markdown, fn) {
  const lines = String(markdown).split('\n');
  const out = [];
  let chunk = [];
  let inFence = false;
  let fenceMarker = '';
  let inIndented = false;
  let prevBlank = true;
  const flush = () => {
    if (!chunk.length) return;
    out.push(
      chunk.join('\n')
        .split(/(``[\s\S]*?``|`[\s\S]*?`)/g)
        .map((part, idx) => (idx % 2 === 1 ? part : fn(part)))
        .join(''),
    );
    chunk = [];
  };
  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    const isClosingFence = inFence
      && fence
      && /^\s*(`{3,}|~{3,})[ \t]*$/.test(line)
      && fence[1][0] === fenceMarker[0]
      && fence[1].length >= fenceMarker.length;
    const isIndented = /^\t|^ {4}/.test(line);
    if (inFence) {
      out.push(line);
      if (isClosingFence) {
        inFence = false;
        fenceMarker = '';
      }
      prevBlank = line.trim() === '';
      continue;
    }
    if (inIndented && (isIndented || line.trim() === '')) {
      out.push(line);
      prevBlank = line.trim() === '';
      continue;
    }
    inIndented = false;
    if (fence) {
      flush();
      inFence = true;
      fenceMarker = fence[1];
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (isIndented && prevBlank) {
      flush();
      inIndented = true;
      out.push(line);
      prevBlank = false;
      continue;
    }
    chunk.push(line);
    prevBlank = line.trim() === '';
  }
  flush();
  return out.join('\n');
}

/**
 * FlatWrite PDF-only vertical spacing.
 * Syntax: <fw-break lines="3"> or <fw-break lines="3" />.
 * The count is an integer line multiple, clamped to keep accidental values
 * from creating unbounded blank space. Plain output strips the tag before
 * Markdown is parsed.
 */
function applyFlatWritePdfBreaks(markdown, engineKey) {
  const isPaged = isPagedEngine(engineKey);
  return mapOutsideCode(String(markdown || ''), (segment) => {
    /* Remove malformed/unclosed FlatWrite break tags as well. They should
       never leak into Plain output or become visible prose. */
    const source = stripUnclosedFwTags(segment, 'fw-break');
    return source.replace(
      /<fw-break\b([^>\r\n]*)\/?\s*>(?:\s*<\/fw-break\s*>)?/gi,
      (match, attrs) => {
        const countMatch = String(attrs || '').match(/\blines\s*=\s*["']?([^\s"'>]+)/i);
        const numeric = countMatch ? Number(countMatch[1]) : 1;
        let lines = Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
        lines = Math.max(0, Math.min(FW_PDF_BREAK_MAX, lines));
        const replacement = lines > 0
          ? '<span class="fw-pdf-break" style="--fw-break-lines:' + lines + '" aria-hidden="true"></span>'
          : '';
        return isPaged ? replacement : '';
      },
    );
  });
}

/**
 * FlatWrite hard page break.
 * Syntax: <fw-pagebreak /> — self-closing, no attributes.
 * Emits a block-level element that carries `break-before: page`, so the next
 * content starts on a fresh page. Plain output strips the tag before Markdown
 * is parsed, exactly like <fw-break>.
 */
function applyFlatWritePageBreaks(markdown, engineKey) {
  const isPaged = isPagedEngine(engineKey);
  return mapOutsideCode(String(markdown || ''), (segment) => {
    /* Drop malformed/unclosed tags so they never become visible prose. */
    const source = stripUnclosedFwTags(segment, 'fw-pagebreak');
    return source.replace(
      /<fw-pagebreak\b([^>\r\n]*)\/?\s*>(?:\s*<\/fw-pagebreak\s*>)?/gi,
      () => (isPaged ? '\n\n<div class="fw-pagebreak" aria-hidden="true"></div>\n\n' : ''),
    );
  });
}

/**
 * Parse a `<!-- fw-cols: ... -->` specification into per-column widths.
 *
 * The values are percentages, interpreted as relative proportions and
 * normalised to sum to exactly 100 (so `1,2,1` means 25/50/25). A
 * malformed specification returns null and is ignored — the table then
 * renders with the default equal-width layout.
 */
function parseColumnWidths(spec) {
  const parts = String(spec == null ? '' : spec).split(',');
  const values = [];
  for (const part of parts) {
    const text = part.trim();
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    const value = Number(text);
    if (!Number.isFinite(value) || value <= 0) return null;
    values.push(value);
  }
  if (!values.length || values.length > 32) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;
  const widths = values.map((v) => Math.round((v / sum) * 100000) / 1000);
  /* Absorb the rounding drift on the last column so the widths sum to 100. */
  const drift = 100 - widths.reduce((a, b) => a + b, 0);
  const last = Math.round((widths[widths.length - 1] + drift) * 1000) / 1000;
  if (last > 0) widths[widths.length - 1] = last;
  return widths;
}

/** Number of cells in the first row of a table body. */
function countFirstRowCells(tableInner) {
  const row = String(tableInner || '').match(/<tr\b[^>]*>[\s\S]*?<\/tr>/i);
  if (!row) return 0;
  const cells = row[0].match(/<(th|td)\b/gi);
  return cells ? cells.length : 0;
}

/** Add `width: N%` to a cell's style attribute, merging with what is there. */
function withWidthStyle(attrs, width) {
  const declaration = 'width:' + width + '%';
  const styleMatch = String(attrs || '').match(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/i);
  if (!styleMatch) return attrs + ' style="' + declaration + '"';
  const quote = styleMatch[1][0];
  const value = styleMatch[2] !== undefined ? styleMatch[2] : styleMatch[3];
  const merged = value && value.trim()
    ? value.replace(/;\s*$/, '') + ';' + declaration
    : declaration;
  return String(attrs).replace(styleMatch[0], ' style=' + quote + merged + quote);
}

/** Apply per-column widths to every cell of every row of a table. */
function applyWidthsToRows(tableInner, widths) {
  return String(tableInner).replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi, (rowMatch, rowInner) => {
    let index = 0;
    return rowMatch.replace(/<(th|td)\b([^>]*)>/gi, (cellMatch, tag, attrs) => {
      const width = widths[Math.min(index, widths.length - 1)];
      index += 1;
      return '<' + tag + withWidthStyle(attrs, width) + '>';
    });
  });
}

/**
 * Apply `<!-- fw-cols: 14,56,30 -->` column widths to the table that follows
 * the comment.
 *
 * The comment is an HTML comment, so it survives Marked but is removed by the
 * sanitiser — this transform runs on the rendered HTML, before sanitising.
 * A malformed specification, or one whose column count does not match the
 * table, is ignored silently: the comment is dropped and the table keeps its
 * default layout.
 */
function applyFlatWriteColumnWidths(html) {
  return String(html == null ? '' : html).replace(
    /<!--\s*fw-cols\s*:\s*([^<]*?)\s*-->\s*(<table\b[^>]*>)([\s\S]*?)(<\/table>)/gi,
    (match, spec, openTag, inner, closeTag) => {
      const widths = parseColumnWidths(spec);
      if (!widths) return openTag + inner + closeTag;
      const columnCount = countFirstRowCells(inner);
      if (!columnCount || columnCount !== widths.length) return openTag + inner + closeTag;
      return openTag + applyWidthsToRows(inner, widths) + closeTag;
    }
  );
}

/**
 * Non-fatal render warnings.
 *
 * Shape: "code: message" — the code is a stable snake_case identifier so a
 * caller can match on it without parsing prose. The same shape is used by the
 * MCP render envelope (`warnings: string[]`).
 */
const RENDER_WARNING_CODES = {
  /* Paged.js does not repeat <thead> on continuation pages; Vivliostyle does.
     public/structured-print.js records the same engine difference. */
  TABLE_HEADER_REPEAT_UNSUPPORTED: 'table_header_repeat_unsupported',
};

/**
 * Collect the warnings a render should surface. Non-fatal, non-blocking.
 */
function collectRenderWarnings(engineKey, html) {
  const warnings = [];
  if (String(engineKey || '') !== 'pagedjs') return warnings;
  if (!/<table\b/i.test(String(html == null ? '' : html))) return warnings;
  warnings.push(
    RENDER_WARNING_CODES.TABLE_HEADER_REPEAT_UNSUPPORTED + ': ' +
    'the pagedjs engine does not repeat table header rows on continuation pages; ' +
    'use the vivliostyle engine (docEngine: vivliostyle) to repeat them.'
  );
  return warnings;
}

/**
 * Parse markdown to HTML. When `math` is true (from frontmatter), the
 * dedicated math-enabled Marked instance is used (isolated — does NOT mutate
 * the global). When false, the global marked singleton is used (zero cost).
 *
 * `parseMarkdown` is imported from ./math to keep the math extension logic
 * in one place.
 */

/**
 * Returns a structured document fragment with separate head and body strings.
 * The head contains inlined style/font declarations (and an optional engine script).
 * The body has the rendered markdown wrapped in <main> and class="fw-render".
 *
 * No external <link> tags, <meta>, <title>, or <base> are emitted.
 */
async function renderToDocument(markdown, frontmatter, options) {
  const { baseUrl } = options || {};
  const opts = resolveRenderOptions(frontmatter);
  /* The pagination primitives are applied to the markdown before it is
     parsed; the column widths are applied to the rendered HTML, because the
     `<!-- fw-cols: ... -->` comment has to survive Marked (it is the
     sanitiser that finally removes it). */
  const source = applyFlatWritePageBreaks(
    applyFlatWritePdfBreaks(String(markdown || ''), opts.docEngine),
    opts.docEngine
  );
  const rawHTML = classifyTaskListItems(fixTaskListNumberedItems(parseMdWithMath(source, opts.math)));
  const body = sanitizeHTML(applyFlatWriteColumnWidths(resolveRelativeUrls(rawHTML, baseUrl)));
  const { css: fontCss, fontName } = await buildFontFaces(opts.font);
  const docCss = buildDocumentCss({
    font: fontName,
    fontSize: opts.fontSize,
    fontWeight: opts.fontWeight,
    lineHeight: opts.lineHeight,
    docEngine: opts.docEngine,
    pageSize: opts.pageSize,
    orientation: opts.orientation,
    marginsLR: opts.marginsLR,
    marginsTB: opts.marginsTB,
    contentWidth: opts.contentWidth,
    // Surface the math flag so CSS can scope .fw-math-display spacing.
    math: opts.math,
  });

  const engine = DOC_ENGINES[opts.docEngine] || DOC_ENGINES.none;
  const engineScript = engine.script && !engine.module
    ? `<script src="${engine.script}" defer></script>`
    : '';

  // When Math Mode is on, inject KaTeX CSS + a self-executing render script
  // so the emitted HTML self-renders on load (used by share previews, MCP,
  // and standalone HTML/PDF export). Zero cost when OFF.
  const mathAssets = opts.math ? katexInlineAssets() : '';

  const head = `<head>
  <style>
${fontCss}
${docCss}
  </style>
${engineScript}
${mathAssets}
</head>`;

  // Theme is exposed as a data-theme attribute on the body element so
  // that the consuming page (flatwrite.md, a downstream export, or
  // a future theme system) can style the document via CSS attribute
  // selectors — e.g. `body[data-theme="dark"] { background: #1a1a1a; }`.
  // opts.theme is always the sanitized result from resolveRenderOptions();
  // escapeHTML() adds defense-in-depth for the attribute.
  const theme = escapeHTML(opts.theme);
  /* The `fw-render` scope is repeated on the content root inside <main>.
     Paged.js paginates `body.innerHTML`, so it never sees the <body>
     element: a rule scoped as `.fw-render h2 { break-after: avoid }`
     matches nothing inside that fragment — and Paged.js strips the
     declaration from the stylesheet anyway, so the break is silently lost.
     Scoping the content root as well keeps the document embeddable (no rule
     leaks into a host page) and keeps every break rule reachable. */
  const bodyTag = `<body class="fw-render" data-theme="${theme}">\n  <main>\n    <div class="fw-render">\n${body}\n    </div>\n  </main>\n</body>`;

  /* Non-fatal warnings about the render (see collectRenderWarnings). */
  const warnings = collectRenderWarnings(opts.docEngine, body);

  return { head, body: bodyTag, warnings };
}

/**
 * Returns only the inner HTML fragment (no document shell).
 * Used by the browser preview — caller applies DOMPurify after injection.
 * When options.math is true, math extensions are applied via the isolated
 * parseMarkdown (no global mutation, zero cost when off).
 *
 * The FlatWrite pagination primitives are applied here so the fragment
 * matches the document output for the same engine. `options.docEngine`
 * selects the surface: 'pagedjs' / 'vivliostyle' keep the primitives,
 * anything else (the default) strips them.
 */
function renderToFragment(markdown, options) {
  const { baseUrl, math, docEngine } = options || {};
  const engineKey = docEngine || 'none';
  const source = applyFlatWritePageBreaks(
    applyFlatWritePdfBreaks(String(markdown || ''), engineKey),
    engineKey
  );
  return applyFlatWriteColumnWidths(resolveRelativeUrls(
    classifyTaskListItems(fixTaskListNumberedItems(parseMdWithMath(source, math))),
    baseUrl
  ));
}

module.exports = {
  renderToDocument,
  renderToFragment,
  sanitizeHTML,
  resolveRenderOptions,
  escapeHTML,
  resolveRelativeUrls,
  /* Pagination primitives — exported so the parity tests can drive the
     server pipeline and the browser pipeline with the same inputs. */
  applyFlatWritePdfBreaks,
  applyFlatWritePageBreaks,
  applyFlatWriteColumnWidths,
  parseColumnWidths,
  collectRenderWarnings,
  RENDER_WARNING_CODES,
  PAGED_ENGINES,
  FW_PDF_BREAK_MAX,
};