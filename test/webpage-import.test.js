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

  test("code blocks preserve highlighted text, copy-control removal, and blank lines", async () => {
    const html = '<!doctype html><html><head><title>Code fixture</title></head><body><main><article><h1>Code fixture</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p><pre><code class="language-js"><span class="hljs-comment">// keep this comment</span>\nconst a = 1;\n\n\n<span class="highlight-line">const b = 2;</span><span class="copy-button">Copy</span></code></pre></article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/code",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    });
    expect(result.markdown).toContain("// keep this comment");
    expect(result.markdown).toContain("const a = 1;\n\n\nconst b = 2;");
    expect(result.markdown).not.toContain("Copy");
  });

  test("table cells preserve inline markdown, line breaks, and empty-cell positions", async () => {
    const html = '<!doctype html><html><head><title>Table fixture</title></head><body><main><article><h1>Table fixture</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p><table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>one</td><td><a href="/docs">Read docs</a> <em>now</em> <code>a|b</code></td><td></td></tr><tr><td colspan="2">two<br>lines</td><td>three</td></tr></table></article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/table",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    });
    expect(result.markdown).toContain("[Read docs](https://fixture.example/docs) *now* `a\\|b`");
    expect(result.markdown).toContain("| one | [Read docs](https://fixture.example/docs) *now* `a\\|b` |  |");
    expect(result.markdown).toContain("| two<br>lines |  | three |");
  });

  test("hidden challenge markup does not classify a visible article as a challenge", async () => {
    const html = '<!doctype html><html><head><title>Legitimate article</title></head><body><main><article><h1>Legitimate article</h1><p>' + 'Legitimate article prose for extraction. '.repeat(40) + '</p><div style="display:none"><form class="captcha"><input type="password" name="captcha-token"></form></div></article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/legitimate",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    });
    expect(result.markdown).toContain("Legitimate article");
  });

  test("xhtml responses are normalized through the HTML parser path", async () => {
    const seenMimes = [];
    const capturingDomContext = {
      parseHTML(html, mime) {
        seenMimes.push(mime);
        return domContext().parseHTML(html, mime);
      },
    };
    const html = '<!doctype html><html><head><title>XHTML fixture</title></head><body><main><article><h1>XHTML fixture</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p></article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "application/xhtml+xml",
      finalUrl: "https://fixture.example/xhtml",
      kind: "html",
      domContext: capturingDomContext,
      libs: LIBS,
    });
    expect(result.markdown).toContain("Enough coherent prose");
    expect(seenMimes.length).toBeGreaterThan(0);
    expect(seenMimes.every((mime) => mime === "text/html")).toBe(true);
  });

  test("relative base href is normalized to an absolute URL before extraction", async () => {
    const parsedDocs = [];
    const capturingDomContext = {
      parseHTML(html, mime) {
        const doc = domContext().parseHTML(html, mime);
        parsedDocs.push(doc);
        return doc;
      },
    };
    const html = '<!doctype html><html><head><base href="../articles/"><title>Relative base</title></head><body><main><article><h1>Relative base</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p><p><a href="next/page.html">Next</a></p></article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/section/deep/page.html",
      kind: "html",
      domContext: capturingDomContext,
      libs: LIBS,
    });
    expect(result.markdown).toContain("https://fixture.example/section/articles/next/page.html");
    const base = parsedDocs[0] && parsedDocs[0].querySelector("base[href]");
    expect(base && base.getAttribute("href")).toBe("https://fixture.example/section/articles/");
  });

  test("nested tables convert each cell once and preserve cell markdown", async () => {
    let turndownCalls = 0;
    class CountingTurndownService extends TurndownService {
      turndown(input) {
        turndownCalls += 1;
        return super.turndown(input);
      }
    }
    const table = '<table><tr><th>Outer A</th><th>Outer B</th></tr><tr><td>plain</td><td><table><tr><th>Inner H</th></tr><tr><td><a href="/nested">Nested link</a> <em>now</em><br>second</td></tr></table></td></tr></table>';
    const html = '<!doctype html><html><head><title>Nested table</title></head><body><main><article><h1>Nested table fixture</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p>' + table + '</article></main></body></html>';
    const result = await convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/nested-table",
      kind: "html",
      domContext: domContext(),
      libs: { Readability, TurndownService: CountingTurndownService, turndownPluginGfm },
    });
    expect(result.markdown).toContain('| plain | \\| Inner H \\|<br>\\| --- \\|<br>\\| [Nested link](https://fixture.example/nested) *now*<br>second \\| |');
    expect(turndownCalls).toBe(1);
  });

  test("padded table grids are budgeted before matrix construction", async () => {
    const rows = '<tr>' + '<td>x</td>'.repeat(50) + '</tr>'
      + Array.from({ length: 400 }, () => '<tr><td>x</td></tr>').join('');
    const html = '<!doctype html><html><head><title>Padded table</title></head><body><main><article><h1>Padded table</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p><table>' + rows + '</table></article></main></body></html>';
    await expect(convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/padded-table",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    })).rejects.toMatchObject({ code: "TABLE_TOO_LARGE" });
  });

  test("expanded table grids are budgeted", async () => {
    const rows = Array.from({ length: 500 }, () => '<tr><td rowspan="50" colspan="50">x</td></tr>').join('');
    const html = '<!doctype html><html><head><title>Large table</title></head><body><main><article><h1>Large table</h1><p>' + 'Enough coherent prose for extraction. '.repeat(12) + '</p><table><tr><th>A</th></tr>' + rows + '</table></article></main></body></html>';
    await expect(convertWebpageBytes({
      bytes: new TextEncoder().encode(html),
      contentType: "text/html",
      finalUrl: "https://fixture.example/large-table",
      kind: "html",
      domContext: domContext(),
      libs: LIBS,
    })).rejects.toMatchObject({ code: "TABLE_TOO_LARGE" });
  });

});
