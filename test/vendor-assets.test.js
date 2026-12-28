import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const PUBLIC = path.join(ROOT, "public");
const VENDOR = path.join(PUBLIC, "vendor");
const INDEX = readFileSync(path.join(PUBLIC, "index.html"), "utf8");
const MANIFEST = JSON.parse(readFileSync(path.join(VENDOR, "extract-manifest.json"), "utf8"));

function vendorFile(relative) {
  const file = path.join(PUBLIC, relative);
  expect(existsSync(file)).toBe(true);
  return file;
}

describe("vendored webpage-import assets", () => {
  test("conversion scripts and licenses are present", () => {
    for (const relative of [
      "vendor/readability-0.6.0/Readability.js",
      "vendor/readability-0.6.0/LICENSE.md",
      "vendor/turndown-7.2.5/turndown.js",
      "vendor/turndown-7.2.5/LICENSE",
      "vendor/turndown-plugin-gfm-1.0.2/turndown-plugin-gfm.js",
      "vendor/turndown-plugin-gfm-1.0.2/LICENSE",
    ]) vendorFile(relative);
  });

  test("manifest exposes versioned webpage-import script paths", () => {
    expect(MANIFEST.versions.readability).toBe("0.6.0");
    expect(MANIFEST.versions.turndown).toBe("7.2.5");
    expect(MANIFEST.versions.turndownPluginGfm).toBe("1.0.2");
    expect(MANIFEST.webpageImport.readability.script).toBe("vendor/readability-0.6.0/Readability.js");
    expect(MANIFEST.webpageImport.turndown.script).toBe("vendor/turndown-7.2.5/turndown.js");
    expect(MANIFEST.webpageImport.turndownPluginGfm.script).toBe("vendor/turndown-plugin-gfm-1.0.2/turndown-plugin-gfm.js");
    for (const section of Object.values(MANIFEST.webpageImport)) {
      vendorFile(section.script);
    }
  });

  test("index.html does not eagerly load webpage conversion scripts", () => {
    expect(INDEX).not.toContain("readability-0.6.0/Readability.js");
    expect(INDEX).not.toContain("turndown-7.2.5/turndown.js");
    expect(INDEX).not.toContain("turndown-plugin-gfm-1.0.2/turndown-plugin-gfm.js");
  });

  test("index.html references the regenerated DOMPurify version", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "node_modules", "dompurify", "package.json"), "utf8"));
    expect(INDEX).toContain(`/vendor/dompurify-${packageJson.version}/purify.min.js`);
  });
});
