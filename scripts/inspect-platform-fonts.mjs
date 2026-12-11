/**
 * inspect-platform-fonts — ask Chromium which font it actually used.
 *
 * A screenshot cannot tell you whether a glyph came from the bundled
 * family or from whatever the machine had. Chromium can: the DevTools
 * protocol reports the platform font behind every glyph run.
 *
 * This is the check that found the weight-tie rule: a narrow face (a
 * currency face, a rupee fallback) is only considered for a character if
 * its declared weight matches the family's main face, otherwise the
 * character falls out of the family to a system font.
 *
 * Usage:
 *   node scripts/inspect-platform-fonts.mjs [family] [text]
 *   node scripts/inspect-platform-fonts.mjs Lora "₹"
 */
import { chromium } from "@playwright/test";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { renderToDocument } = require(resolve(REPO_ROOT, "core/render.js"));

const family = process.argv[2] || "Lato";
const text = process.argv[3] || "₹";

const { head, body } = await renderToDocument(`<p id="probe">${text}1,20,000</p>`, {
  font: family, fontSize: 16, fontWeight: 400, lineHeight: 1.6, docEngine: "none",
}, {});

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(`<!DOCTYPE html><html><head>${head}</head>${body}</html>`, { waitUntil: "load" });
await page.evaluate(async () => { if (document.fonts?.ready) await document.fonts.ready; });

const cdp = await page.context().newCDPSession(page);
await cdp.send("DOM.enable");
await cdp.send("CSS.enable");
const { root } = await cdp.send("DOM.getDocument");
const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#probe" });
const fonts = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });

console.log(`family: ${family}`);
for (const f of fonts.fonts) {
  console.log(`  ${f.familyName}  (glyphs: ${f.glyphCount})  ${f.isCustomFont ? "[bundled]" : "[SYSTEM]"}`);
}
await browser.close();
