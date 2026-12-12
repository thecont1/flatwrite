/**
 * CodeRabbit round 3 (scripts/lint-pdf.mjs): the text-layer check's
 * source normalizer must keep literal code text as expected text and
 * keep punctuation attached to formatted words.
 */

import { describe, test, expect } from "bun:test";
import { markdownToPlainText, normalizeWords } from "../scripts/lint-pdf.mjs";

describe("lint-pdf text normalization (r3)", () => {
  test("a fenced example containing only <widget> stays expected text", () => {
    const md = "Before\n\n```html\n<widget>\n```\n\nAfter";
    const plain = markdownToPlainText(md);
    expect(normalizeWords(plain)).toContain("<widget");
  });

  test("inline code literals survive HTML stripping", () => {
    const plain = markdownToPlainText("Use the `<div>` element here.");
    expect(plain).toContain("<div>");
  });

  test("punctuation stays attached to a formatted word: **bold**.", () => {
    const plain = markdownToPlainText("Use **bold**.");
    const words = normalizeWords(plain);
    expect(words).toEqual(["Use", "bold."]);
    // The extracted-PDF side normalizes the rendered text the same way.
    expect(normalizeWords("Use bold.")).toEqual(words);
  });

  test("raw HTML outside code is still stripped", () => {
    const plain = markdownToPlainText("Hello <span>wide</span> world");
    expect(plain).not.toContain("<span>");
    expect(normalizeWords(plain)).toEqual(["Hello", "wide", "world"]);
  });
});
