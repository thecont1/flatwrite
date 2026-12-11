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

'use strict';

/**
 * Single source of truth for FlatWrite's bundled fonts.
 *
 * Each entry describes one font family and one or more weight/style
 * variants. The `file` paths are relative to public/fonts/. The
 * inventory is consumed by:
 *
 *   - core/font-loader.js — embeds the woff2 as a data URI when the
 *     server-rendered output is built (the "render" path used by both
 *     the live editor preview and the public render.flatwrite.md API).
 *
 *   - scripts/build-fonts-css.mjs — writes public/fonts.css with the
 *     matching @font-face declarations, which the static index.html
 *     page loads via <link rel="stylesheet">. The browser preview uses
 *     these so the picker/saved YAML/preview all reference the same
 *     font inventory.
 *
 *   - core/layout-report.js — the PDF font-coverage report reads the
 *     same inventory, so the linter sees exactly what the renderer
 *     will serve.
 *
 * ── Face kinds ──────────────────────────────────────────────────────────
 *
 * Each family carries up to three kinds of face:
 *
 *   1. roman    — `style: 'normal'`, the family's regular cut.
 *   2. italic   — `style: 'italic'`, present only for the families whose
 *                 upstream project ships a true italic (Lora,
 *                 Merriweather, Playfair Display, Inter, Lato and
 *                 JetBrains Mono). Comfortaa and Unbounded have no
 *                 italic upstream, so they ship roman faces only and
 *                 their italic text is synthesised by the browser.
 *   3. currency — `style: 'normal'`, a currency-block subset that
 *                 carries the glyphs the latin subset leaves out
 *                 (U+20A0-20CF, most importantly U+20B9 ₹). Without
 *                 this face a rupee sign silently falls back to a
 *                 system font, which is what produced the broken
 *                 `₹ 1,20,000` text layer in exported PDFs.
 *   4. currency + italic — the same currency subset in the italic cut,
 *                 for the families that ship both an italic and a
 *                 rupee sign. Without it the rupee inside an italic
 *                 run falls back to a system *italic* font.
 *   5. rupee fallback — Lora, Lato and JetBrains Mono have no U+20B9 in
 *                 their upstream fonts at all, and no subsetting can
 *                 add a glyph the source does not have. Those families
 *                 borrow the rupee from a shared one-glyph face:
 *                 `currency-rupee*.woff2` for the sans families and
 *                 `currency-rupee-serif*.woff2` for Lora, so the symbol
 *                 sits with the body text instead of switching to
 *                 whatever system font the rendering machine happens
 *                 to have. The face declares only U+20B9, so it can
 *                 serve nothing else.
 *
 * ── The weight-tie rule ───────────────────────────────────────────────
 *
 * A narrow face is only considered for a character if it TIES with the
 * family's main face: the browser resolves a family to one face per
 * style and weight, then looks up the character in it. A currency face
 * declared at weight "400" ties with the family's "400" face and, being
 * declared later, wins for the codepoints it covers. A currency face
 * declared at "100 900" does NOT tie with a family's static "400" face:
 * the browser picks the "400" face, does not find the character in it,
 * and falls straight out of the family to a system font.
 *
 * So every narrow face must repeat, exactly, the weight and style of a
 * main face in the same family. Static families (Lato: 300/400/700)
 * therefore get one narrow face per weight.
 *
 * ── unicode-range ──────────────────────────────────────────────────────
 *
 * Every face declares its own `unicodeRange` explicitly. The ranges are
 * disjoint per family: the roman/italic faces cover the latin subset,
 * the currency face covers only the currency codepoints that its
 * upstream font actually ships. A face must never claim a codepoint
 * its file does not contain — the browser would then draw a .notdef
 * box instead of falling back to a system font.
 *
 * `UNICODE_RANGE` is the legacy shared default (the latin subset
 * range). It is still exported because scripts/build-fonts-css.mjs and
 * core/layout-report.js import it; it now only acts as a fallback for
 * faces that do not declare a range of their own.
 *
 * Adding a new font = add a woff2 file under public/fonts/ + add an
 * entry here + (optionally) regenerate public/fonts.css. A regression
 * test (test/font-inventory.test.js) cross-checks this module, the
 * generated CSS, the file system, and core/font-loader.js so the
 * inventory can't drift silently.
 */

// Google's standard "latin" subset range. Used by the roman and italic
// faces of every family, and kept as the exported legacy default.
const UNICODE_RANGE =
  'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';

const FONT_INVENTORY = {
  Inter: [
    { file: 'inter-latin.woff2', weight: '100 900', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'inter-latin-italic.woff2', weight: '100 900', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'inter-currency.woff2', weight: '100 900', style: 'normal', unicodeRange: 'U+20A0-20AF, U+20B1-20B5, U+20B8-20BA, U+20BC-20BF' },
    { file: 'inter-currency-italic.woff2', weight: '100 900', style: 'italic', unicodeRange: 'U+20A0-20AF, U+20B1-20B5, U+20B8-20BA, U+20BC-20BF' },
  ],
  'JetBrains Mono': [
    { file: 'jetbrains-mono-latin.woff2', weight: '100 800', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'jetbrains-mono-latin-italic.woff2', weight: '100 800', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'jetbrains-mono-currency.woff2', weight: '100 800', style: 'normal', unicodeRange: 'U+20AB-20AC, U+20AE, U+20BD, U+20BF' },
    // No upstream rupee: U+20B9 comes from the shared fallback face.
    { file: 'currency-rupee.woff2', weight: '100 800', style: 'normal', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee-italic.woff2', weight: '100 800', style: 'italic', unicodeRange: 'U+20B9' },
  ],
  Lato: [
    { file: 'lato-latin-300.woff2', weight: '300', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'lato-latin-400.woff2', weight: '400', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'lato-latin-700.woff2', weight: '700', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'lato-latin-300-italic.woff2', weight: '300', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'lato-latin-400-italic.woff2', weight: '400', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'lato-latin-700-italic.woff2', weight: '700', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'lato-currency-300.woff2', weight: '300', style: 'normal', unicodeRange: 'U+20AC' },
    { file: 'lato-currency-400.woff2', weight: '400', style: 'normal', unicodeRange: 'U+20AC' },
    { file: 'lato-currency-700.woff2', weight: '700', style: 'normal', unicodeRange: 'U+20AC' },
    // No upstream rupee: U+20B9 comes from the shared fallback face.
    // Lato ships static cuts, so the fallback repeats every weight — a
    // narrow face whose declared weight differs from the family's face
    // is never considered for that character.
    { file: 'currency-rupee.woff2', weight: '300', style: 'normal', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee.woff2', weight: '400', style: 'normal', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee.woff2', weight: '700', style: 'normal', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee-italic.woff2', weight: '300', style: 'italic', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee-italic.woff2', weight: '400', style: 'italic', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee-italic.woff2', weight: '700', style: 'italic', unicodeRange: 'U+20B9' },
  ],
  Lora: [
    { file: 'lora-latin.woff2', weight: '400 700', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'lora-latin-italic.woff2', weight: '400 700', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'lora-currency.woff2', weight: '400 700', style: 'normal', unicodeRange: 'U+20AC, U+20AE, U+20B4, U+20B8, U+20BA, U+20BD' },
    // No upstream rupee: U+20B9 comes from a shared SERIF fallback, so the
    // symbol sits with the serif body text instead of switching to a
    // sans-serif glyph in the middle of a sentence.
    { file: 'currency-rupee-serif.woff2', weight: '400 700', style: 'normal', unicodeRange: 'U+20B9' },
    { file: 'currency-rupee-serif-italic.woff2', weight: '400 700', style: 'italic', unicodeRange: 'U+20B9' },
  ],
  Merriweather: [
    { file: 'merriweather-latin.woff2', weight: '300 900', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'merriweather-latin-italic.woff2', weight: '300 900', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'merriweather-currency.woff2', weight: '300 900', style: 'normal', unicodeRange: 'U+20A1-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BF' },
    { file: 'merriweather-currency-italic.woff2', weight: '300 900', style: 'italic', unicodeRange: 'U+20A1-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BF' },
  ],
  'Playfair Display': [
    { file: 'playfair-display-latin.woff2', weight: '400 900', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'playfair-display-latin-italic.woff2', weight: '400 900', style: 'italic', unicodeRange: UNICODE_RANGE },
    { file: 'playfair-display-currency.woff2', weight: '400 900', style: 'normal', unicodeRange: 'U+20AC, U+20B9' },
    { file: 'playfair-display-currency-italic.woff2', weight: '400 900', style: 'italic', unicodeRange: 'U+20AC, U+20B9' },
  ],
  Comfortaa: [
    { file: 'comfortaa-latin.woff2', weight: '300 700', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'comfortaa-currency.woff2', weight: '300 700', style: 'normal', unicodeRange: 'U+20A1, U+20A3-20A4, U+20A6-20A7, U+20A9, U+20AB-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BD' },
  ],
  Unbounded: [
    { file: 'unbounded-latin.woff2', weight: '200 900', style: 'normal', unicodeRange: UNICODE_RANGE },
    { file: 'unbounded-currency.woff2', weight: '200 900', style: 'normal', unicodeRange: 'U+20A1, U+20A3-20A4, U+20A6, U+20A9, U+20AB-20AD, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BD' },
  ],
};

module.exports = { FONT_INVENTORY, UNICODE_RANGE };
