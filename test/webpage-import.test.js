import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { convertWebpageBytes } from "../public/webpage-import.js";

const { Readability } = require("@mozilla/readability");
const TurndownService = require("turndown");
const turndownPluginGfm = require("turndown-plugin-gfm");

const LIBS = { Readability, TurndownService, turndownPluginGfm };
const FIXTURE_DIR = path.resolve(import.meta.dir, "fixtures", "webpage-import");

function domContext() {
  return {
    parseHTML(html) {
      const looksLikeDocument = /^\s*(<!doctype\s+html|<html[\s>])/i.test(html);
      const wrapped = looksLikeDocument ? html : `<!doctype html><html><head></head><body>${html}</body></html>`;
      return parseHTML(wrapped).document;
    },
  };
}

function fixture(name) {
  return readFileSync(path.join(FIXTURE_DIR, name));
}

function convert(fixtureName, overrides = {}) {
  return convertWebpageBytes({
    bytes: fixture(fixtureName),
    contentType: "text/html; charset=utf-8",
    finalUrl: `https://fixture.example/${fixtureName}`,
    kind: "html",
    domContext: domContext(),
    libs: LIBS,
    ...overrides,
  });
}

describe("webpage-import conversion", () => {
  test("simple article extracts clean markdown with absolute links", async () => {
    const result = await convert("simple-article.html");
    expect(result.extraction.mode).toBe("readability");
    expect(result.markdown).toContain("Local Indexing Notes");
    expect(result.markdown).toContain("https://fixture.example/guides/indexing.html");
    expect(result.markdown).not.toContain("<script");
    expect(result.markdown).not.toContain("javascript:");
    expect(result.metadata.title).toBeTruthy();
  });

  test("technical docs preserve code language, whitespace, and tables", async () => {
    const result = await convert("technical-docs.html");
    expect(result.markdown).toContain("```jsx");
    expect(result.markdown).toContain("const answer = 42;");
    expect(result.markdown).toContain("| API | Result | Notes |");
    expect(result.markdown).not.toContain("Copy");
    expect(result.warnings).toContain("table-spans-flattened");
  });

  test("lazy media normalizes lazy attributes and drops data uri placeholders", async () => {
    const result = await convert("lazy-media.html");
    expect(result.markdown).toContain("https://fixture.example/media/photo-fallback.jpg");
    expect(result.markdown).toContain("https://cdn.fixture.example/protocol-relative.png");
    expect(result.markdown).toContain("https://fixture.example/images/root-relative.png");
    expect(result.markdown).not.toContain("data:image");
    expect(result.warnings).toContain("data-uri-images-dropped");
  });

  test("math article restores TeX delimiters", async () => {
    const result = await convert("math-article.html");
    expect(result.markdown).toContain("\\(E = mc^2\\)");
    expect(result.markdown).toContain("a^2 + b^2 = c^2");
    expect(result.markdown).toContain("x_{display}");
    expect(result.markdown).toContain("y_{inline}");
    expect(result.markdown).not.toContain("FWQZ");
  });

  test("thin shell fails as thin content, not silent success", async () => {
    await expect(convert("thin-shell.html")).rejects.toMatchObject({ code: "THIN_CONTENT" });
  });

  test("captcha page is classified as challenge", async () => {
    await expect(convert("captcha.html")).rejects.toMatchObject({ code: "CHALLENGE_PAGE" });
  });

  test("semantic main content is extracted without navigation chrome", async () => {
    const result = await convert("semantic-main.html");
    expect(["readability", "semantic-main"]).toContain(result.extraction.mode);
    expect(result.markdown).toContain("Meaningful main content");
    expect(result.markdown).not.toContain("Navigation noise");
  });

  test("malformed html does not crash", async () => {
    const result = await convert("malformed.html");
    expect(typeof result.markdown).toBe("string");
  });

  test("hostile html strips scripts and unsafe urls", async () => {
    const result = await convert("hostile.html");
    expect(result.markdown).not.toContain("<script");
    expect(result.markdown).not.toContain("onclick");
    expect(result.markdown).not.toContain("javascript:");
  });

  test("markdown passthrough preserves source frontmatter", async () => {
    const result = await convertWebpageBytes({
      bytes: fixture("markdown-response.md"),
      contentType: "text/markdown; charset=utf-8",
      finalUrl: "https://fixture.example/doc.md",
      kind: "markdown",
      domContext: domContext(),
      libs: LIBS,
    });
    expect(result.extraction.mode).toBe("markdown-passthrough");
    expect(result.markdown).toContain("title: Native Markdown");
  });

  test("base href resolves links against declared base", async () => {
    const result = await convert("base-href.html");
    expect(result.markdown).toContain("https://base.fixture.example/library/guide/index.html");
    expect(result.markdown).toContain("https://base.fixture.example/library/images/base.png");
  });

  test("meta charset declaration decodes legacy windows-1252 bytes", async () => {
    const html = '<!doctype html><html><head><meta charset="windows-1252"><title>Legacy</title></head><body><main><article><h1>Legacy encoding fixture</h1><p>caf\u00e9</p><p>This fixture declares a legacy charset in markup and carries enough coherent prose for extraction heuristics to accept the document body without treating it as an app shell.</p></article></main></body></html>';
    const bytes = Buffer.from(html, "latin1");
    const result = await convertWebpageBytes({
      bytes,
      contentType: "text/html",
      finalUrl: "https://fixture.example/legacy",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    });
    expect(result.markdown).toContain("café");
  });
});
