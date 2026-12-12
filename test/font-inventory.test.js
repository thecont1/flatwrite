/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md.
 * flatwrite.md is free software: you can redistribute it or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * For commercial, closed-source embedding, and SaaS deployment exemptions,
 * a valid Commercial License Agreement is required. Contact: sales@flatwrite.md
 */

/**
 * Regression test: every font in the canonical inventory must have a
 * corresponding woff2 file on disk, the file must start with the wOF2
 * magic, and the auto-generated public/fonts.css must declare it.
 *
 * The single source of truth is core/font-inventory.js. Both
 * core/font-loader.js (server-side render, embeds as data URI) and
 * scripts/build-fonts-css.mjs (browser-side CSS, links woff2 files)
 * consume from there. This test pins down the invariants so the
 * picker, preview, and rendered output can't drift out of sync.
 *
 * Beyond the file-system bookkeeping it pins the glyph-coverage
 * contract that came out of the "rupee sign rendered as a system font"
 * PDF defect:
 *
 *   - every family ships a roman face;
 *   - every family whose upstream project has a true italic ships one;
 *   - every family ships a currency-range face, and the face only claims
 *     the currency codepoints that its upstream font actually has;
 *   - every face declares its own unicode-range.
 *
 * The truth about which codepoints a bundled file contains lives in the
 * font binaries; scripts/inspect-font-coverage.mjs reports it.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { readWoff2Cmap, codepointsInRange } from "../scripts/lib/woff2-cmap.mjs";

const REPO_ROOT = resolve(import.meta.dir, "..");
const INVENTORY = resolve(REPO_ROOT, "core/font-inventory.js");
const FONT_DIR = resolve(REPO_ROOT, "public/fonts");
const FONTS_CSS = resolve(REPO_ROOT, "public/fonts.css");
const FONT_LOADER = resolve(REPO_ROOT, "core/font-loader.js");
const INDEX_HTML = resolve(REPO_ROOT, "public/index.html");
const APP_JS = resolve(REPO_ROOT, "public/app.js");

const require = createRequire(import.meta.url);
const inventoryModule = require(INVENTORY);

/**
 * Families whose upstream project ships a true italic. Verified against
 * the Google Fonts css2 API: `family=<Name>:ital,wght@1,<weight>` returns
 * a latin subset for these and nothing for the others.
 */
const UPSTREAM_ITALIC_FAMILIES = [
  "Inter",
  "JetBrains Mono",
  "Lato",
  "Lora",
  "Merriweather",
  "Playfair Display",
];

/** Families with no italic upstream — bundling one would be a fabrication. */
const UPSTREAM_ROMAN_ONLY_FAMILIES = ["Comfortaa", "Unbounded"];

/**
 * Families whose upstream font actually contains U+20B9 (₹). Verified by
 * reading the upstream cmap (latin-ext subset of the full font).
 */
const RUPEE_CAPABLE_FAMILIES = [
  "Comfortaa",
  "Inter",
  "Merriweather",
  "Playfair Display",
  "Unbounded",
];

/**
 * Families whose upstream font has no U+20B9 at all. No subset can add
 * the glyph, so these families must not claim it — a face that promises a
 * codepoint its file does not contain renders a .notdef box instead of
 * falling back to a system font.
 */
const NO_RUPEE_FAMILIES = ["JetBrains Mono", "Lato", "Lora"];

/**
 * Families that ship both a true upstream italic and an upstream rupee
 * sign. These need the currency subset in the italic cut as well — an
 * italic run whose rupee is only in the roman face falls back to a
 * system *italic* font.
 */
const ITALIC_RUPEE_FAMILIES = ["Inter", "Merriweather", "Playfair Display"];

const RUPEE = 0x20b9;
const EURO = 0x20ac;
const CURRENCY_FROM = 0x20a0;
const CURRENCY_TO = 0x20cf;

/** The legacy shared range, kept exported for backwards compatibility. */
const LEGACY_UNICODE_RANGE =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";

function extractInventory(src) {
  const re = /(?:const|let|var)\s+FONT_INVENTORY\s*=\s*\{/;
  const m = src.match(re);
  if (!m) throw new Error("FONT_INVENTORY not found");
  const openIdx = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        const objSrc = src.slice(openIdx, i + 1);
        // The object may reference module-level string constants, so collect
        // them from the source and pass them into the evaluation scope.
        const consts = {};
        for (const cm of src.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*'([^']*)'/g)) {
          consts[cm[1]] = cm[2];
        }
        const names = Object.keys(consts);
        const fn = new Function(...names, "return (" + objSrc + ");");
        return fn(...names.map((n) => consts[n]));
      }
    }
  }
  throw new Error("Unbalanced braces for FONT_INVENTORY");
}

/** Parse a CSS unicode-range value into [lo, hi] codepoint pairs. */
function parseUnicodeRange(spec) {
  const out = [];
  for (const part of String(spec).split(",")) {
    const m = /^\s*U\+([0-9A-Fa-f]{1,6})(?:-([0-9A-Fa-f]{1,6}))?\s*$/.exec(part);
    if (!m) continue;
    const lo = parseInt(m[1], 16);
    const hi = m[2] ? parseInt(m[2], 16) : lo;
    out.push([lo, hi]);
  }
  return out;
}

function rangeCovers(spec, cp) {
  return parseUnicodeRange(spec).some(([lo, hi]) => cp >= lo && cp <= hi);
}

function rangeIntersectsCurrency(spec) {
  return parseUnicodeRange(spec).some(
    ([lo, hi]) => lo <= CURRENCY_TO && hi >= CURRENCY_FROM
  );
}

/** Every @font-face block in a stylesheet. */
function fontFaceBlocks(css) {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => {
    const body = m[1];
    return {
      family: /font-family:\s*'([^']+)'/.exec(body)?.[1],
      style: /font-style:\s*([^;]+);/.exec(body)?.[1]?.trim(),
      weight: /font-weight:\s*([^;]+);/.exec(body)?.[1]?.trim(),
      src: /src:\s*url\('([^']+)'\)/.exec(body)?.[1],
      unicodeRange: /unicode-range:\s*([^;]+);/.exec(body)?.[1]?.trim(),
    };
  });
}

function familiesFromCss(css) {
  const families = new Set();
  for (const m of css.matchAll(/@font-face\s*\{[^}]*font-family:\s*'([^']+)'/g)) {
    families.add(m[1]);
  }
  return [...families];
}

function pickerFamilyNames(appSrc) {
  // Extract the COMFORT_FONTS picker allowlist. It's an array of
  // `{ value: "<Family Name>", label: "<Family Name>" }` entries; the
  // exposed name is the `value` field.
  const m = appSrc.match(/var\s+COMFORT_FONTS\s*=\s*\[([\s\S]*?)\];/);
  if (!m) throw new Error("COMFORT_FONTS not found");
  return [...m[1].matchAll(/value:\s*"([^"]+)"/g)].map((mm) => mm[1]);
}

describe("font inventory cross-source invariants", () => {
  test("core/font-inventory.js exists and parses", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    expect(Object.keys(inv).length).toBeGreaterThan(0);
  });

  test("core/font-loader.js imports from the inventory (no FONT_FILES duplication)", () => {
    const loaderSrc = readFileSync(FONT_LOADER, "utf-8");
    expect(/require\(['"]\.\/font-inventory['"]\)/.test(loaderSrc)).toBe(true);
    expect(/(?:const|let|var)\s+FONT_FILES\s*=/.test(loaderSrc)).toBe(false);
  });

  test("the renderer honours a per-face unicodeRange", () => {
    // core/font-loader.js must emit the face's own range, otherwise the
    // currency face would be served with the shared latin range and the
    // rupee sign would fall back to a system font at print time.
    const loaderSrc = readFileSync(FONT_LOADER, "utf-8");
    expect(/face\.unicodeRange/.test(loaderSrc)).toBe(true);
  });

  test("every entry in the inventory has a woff2 file that exists and is valid wOF2", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = [];
    for (const [family, faces] of Object.entries(inv)) {
      for (const face of faces) {
        const path = resolve(FONT_DIR, face.file);
        if (!existsSync(path)) {
          missing.push(`${family} → ${face.file}`);
          continue;
        }
        const buf = readFileSync(path);
        const magic = buf.subarray(0, 4).toString("latin1");
        if (magic !== "wOF2") missing.push(`${family} → ${face.file} (bad magic)`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("fonts.css, index.html, and picker allowlist all agree with the inventory", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const invFamilies = Object.keys(inv);

    // fonts.css must declare exactly the inventory's families (auto-generated)
    const css = readFileSync(FONTS_CSS, "utf-8");
    const cssFamilies = familiesFromCss(css);
    expect(cssFamilies.sort()).toEqual(invFamilies.sort());
    expect(css).toContain("Auto-generated by scripts/build-fonts-css.mjs");

    // index.html must link fonts.css and have zero inline @font-face blocks
    const html = readFileSync(INDEX_HTML, "utf-8");
    const inline = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].flatMap((m) =>
      [...m[1].matchAll(/@font-face\s*\{[^}]*font-family:\s*'([^']+)'/g)].map((fm) => fm[1])
    );
    expect(inline).toEqual([]);
    const links = [...html.matchAll(/<link[^>]*href="([^"]*fonts\.css[^"]*)"/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]).toContain("fonts.css");

    // Picker allowlist (COMFORT_FONTS) must be a subset of the inventory
    const appSrc = readFileSync(APP_JS, "utf-8");
    const pickerNames = pickerFamilyNames(appSrc);
    const missing = pickerNames.filter((n) => !(n in inv));
    expect(missing).toEqual([]);
  });
});

describe("font inventory face coverage", () => {
  test("every family has a roman face", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const withoutRoman = Object.entries(inv)
      .filter(([, faces]) => !faces.some((f) => f.style === "normal"))
      .map(([family]) => family);
    expect(withoutRoman).toEqual([]);
  });

  test("every family with an upstream italic ships an italic face", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = UPSTREAM_ITALIC_FAMILIES.filter(
      (family) => !inv[family]?.some((f) => f.style === "italic")
    );
    expect(missing).toEqual([]);
  });

  test("families without an upstream italic do not ship a synthetic italic", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const unexpected = UPSTREAM_ROMAN_ONLY_FAMILIES.filter((family) =>
      inv[family]?.some((f) => f.style === "italic")
    );
    expect(unexpected).toEqual([]);
  });

  test("every family ships a currency-range face", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = Object.entries(inv)
      .filter(([, faces]) => !faces.some((f) => rangeIntersectsCurrency(f.unicodeRange)))
      .map(([family]) => family);
    expect(missing).toEqual([]);
  });

  test("every narrow face ties with a main face of the same weight and style", () => {
    // The browser resolves a family to one face per style and weight,
    // then looks the character up in it. A narrow (currency) face that
    // declares a different weight than the family's main face is never
    // considered for that character: the main face wins, the character
    // is not in it, and the browser falls out of the family to a system
    // font. So a narrow face must repeat a main face's weight and style
    // exactly, and be declared after it.
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const problems = [];
    for (const [family, faces] of Object.entries(inv)) {
      const isNarrow = (f) => {
        const claimed = codepointsInRange(f.unicodeRange);
        return claimed.length > 0 && claimed.every((cp) => cp >= 0x20a0 && cp <= 0x20cf);
      };
      for (const face of faces) {
        if (!isNarrow(face)) continue;
        const twins = faces.filter(
          (f) => f !== face && f.weight === face.weight && f.style === face.style && !isNarrow(f)
        );
        if (twins.length === 0) {
          problems.push(`${family} → ${face.file} (weight ${face.weight} ${face.style}) has no main face to tie with`);
          continue;
        }
        // It must come after the face it ties with, so it wins the
        // last-declared tie-break.
        const lastTwin = twins[twins.length - 1];
        if (faces.indexOf(face) < faces.indexOf(lastTwin)) {
          problems.push(`${family} → ${face.file} is declared before the main face it ties with`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("every family ships a rupee sign, even when its upstream lacks one", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = Object.entries(inv)
      .filter(([, faces]) => !faces.some((f) => rangeCovers(f.unicodeRange, RUPEE)))
      .map(([family]) => family);
    expect(missing).toEqual([]);
  });

  test("a family with no upstream rupee serves it from a shared fallback face", () => {
    // Lora, Lato and JetBrains Mono have no U+20B9 in their upstream fonts,
    // and no subset can add a glyph the source does not have. They borrow
    // the rupee from a one-glyph face instead — which must actually
    // contain the rupee, or the browser would draw a .notdef box.
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    for (const family of NO_RUPEE_FAMILIES) {
      const rupeeFaces = (inv[family] || []).filter((f) => rangeCovers(f.unicodeRange, RUPEE));
      expect(rupeeFaces.length).toBeGreaterThan(0);
      for (const face of rupeeFaces) {
        expect(face.file.startsWith("currency-rupee")).toBe(true);
      }
    }
  });

  test("no currency face claims a codepoint its file does not contain", () => {
    // The narrow faces must be exact: a face that promises a glyph it
    // does not ship makes the browser draw a .notdef box, which is worse
    // than the system-font fallback we are trying to remove.
    //
    // The latin faces are exempt. Google's latin subset range is a
    // superset of what a subsetted file actually carries (U+206E,
    // U+FEFF and friends are declared but not shipped), and that
    // mismatch is harmless — the browser simply falls through to the
    // next family for a codepoint that is not there.
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const problems = [];
    for (const [family, faces] of Object.entries(inv)) {
      for (const face of faces) {
        const claimed = codepointsInRange(face.unicodeRange);
        const isCurrencyOnly =
          claimed.length > 0 && claimed.every((cp) => cp >= 0x20a0 && cp <= 0x20cf);
        if (!isCurrencyOnly) continue;

        const file = resolve(FONT_DIR, face.file);
        if (!existsSync(file)) continue;
        const actual = readWoff2Cmap(readFileSync(file));
        for (const cp of claimed) {
          if (!actual.has(cp)) {
            problems.push(`${family} → ${face.file} claims U+${cp.toString(16).toUpperCase()}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("every latin face carries the basic latin letters", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const problems = [];
    for (const [family, faces] of Object.entries(inv)) {
      for (const face of faces) {
        const claimed = codepointsInRange(face.unicodeRange);
        const isLatin = claimed.includes(0x41) && claimed.includes(0x7a);
        if (!isLatin) continue;

        const file = resolve(FONT_DIR, face.file);
        if (!existsSync(file)) continue;
        const actual = readWoff2Cmap(readFileSync(file));
        for (const cp of [0x41, 0x5a, 0x61, 0x7a, 0x30]) {
          if (!actual.has(cp)) {
            problems.push(`${family} → ${face.file} misses U+${cp.toString(16).toUpperCase()}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("families with an upstream italic and a rupee ship an italic currency face", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = ITALIC_RUPEE_FAMILIES.filter(
      (family) =>
        !inv[family]?.some(
          (f) =>
            f.style === "italic" &&
            rangeCovers(f.unicodeRange, RUPEE) &&
            rangeIntersectsCurrency(f.unicodeRange)
        )
    );
    expect(missing).toEqual([]);
  });

  test("every family covers the euro sign", () => {    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const missing = Object.entries(inv)
      .filter(([, faces]) => !faces.some((f) => rangeCovers(f.unicodeRange, EURO)))
      .map(([family]) => family);
    expect(missing).toEqual([]);
  });

  test("every face declares its own unicode-range", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const problems = [];
    for (const [family, faces] of Object.entries(inv)) {
      for (const face of faces) {
        if (typeof face.unicodeRange !== "string" || face.unicodeRange.trim() === "") {
          problems.push(`${family} → ${face.file} (no unicodeRange)`);
          continue;
        }
        if (parseUnicodeRange(face.unicodeRange).length === 0) {
          problems.push(`${family} → ${face.file} (unparseable unicodeRange)`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("font inventory ⇄ file system ⇄ generated CSS", () => {
  test("every file in public/fonts/ is referenced by the inventory", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const referenced = new Set(
      Object.values(inv).flat().map((face) => face.file)
    );
    const onDisk = readdirSync(FONT_DIR).filter((f) => f.endsWith(".woff2"));
    const orphans = onDisk.filter((f) => !referenced.has(f));
    expect(orphans).toEqual([]);
  });

  test("fonts.css declares exactly one face per inventory face", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const css = readFileSync(FONTS_CSS, "utf-8");
    const blocks = fontFaceBlocks(css);

    const key = (family, style, weight, file) =>
      `${family}|${style}|${weight}|${String(file).replace(/^fonts\//, "")}`;

    const cssKeys = blocks.map((b) => key(b.family, b.style, b.weight, b.src));
    const invKeys = Object.entries(inv).flatMap(([family, faces]) =>
      faces.map((f) => key(family, f.style, f.weight, f.file))
    );

    expect(cssKeys.slice().sort()).toEqual(invKeys.slice().sort());
  });

  test("fonts.css carries an italic face for every family that has one", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const css = readFileSync(FONTS_CSS, "utf-8");
    const blocks = fontFaceBlocks(css);
    const missing = UPSTREAM_ITALIC_FAMILIES.filter(
      (family) => !blocks.some((b) => b.family === family && b.style === "italic")
    );
    expect(missing).toEqual([]);
  });

  test("fonts.css carries a currency-range face for every family", () => {
    const inv = extractInventory(readFileSync(INVENTORY, "utf-8"));
    const css = readFileSync(FONTS_CSS, "utf-8");
    const blocks = fontFaceBlocks(css);
    const missing = [];
    const wrongRange = [];
    for (const [family, faces] of Object.entries(inv)) {
      const currencyFaces = faces.filter((f) => rangeIntersectsCurrency(f.unicodeRange));
      if (!currencyFaces.length) {
        missing.push(`${family} (no currency face in inventory)`);
        continue;
      }
      for (const face of currencyFaces) {
        const cssFace = blocks.find(
          (b) => b.family === family
            && String(b.src || "").replace(/^fonts\//, "") === face.file,
        );
        if (!cssFace) {
          missing.push(`${family} → ${face.file}`);
        } else if (cssFace.unicodeRange !== face.unicodeRange) {
          // Declaring the legacy range here would silently exclude the
          // rupee even though the file contains it: CSS uses the
          // intersection of the declared range and the font's cmap.
          wrongRange.push(`${family} → ${face.file}`);
        }
      }
    }
    expect(missing).toEqual([]);
    expect(wrongRange).toEqual([]);
  });
});

describe("font inventory exports", () => {
  test("the legacy default range is still exported", () => {
    expect(inventoryModule.UNICODE_RANGE).toBe(LEGACY_UNICODE_RANGE);
  });

  test("FONT_INVENTORY is exported and non-empty", () => {
    expect(Object.keys(inventoryModule.FONT_INVENTORY).length).toBeGreaterThan(0);
  });
});
