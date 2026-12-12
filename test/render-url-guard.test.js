/**
 * Security audit F4: the server renderer must not read local files
 * (or other non-http(s) schemes) on a caller's behalf. `file:` loads
 * are aborted by route interception; http(s)/data/blob/about pass.
 */

import { describe, test, expect } from "bun:test";
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A noisy RGB PNG: incompressible, so embedding it would cost ~its size. */
function noisyPng(size = 240) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const raw = Buffer.alloc(size * (1 + size * 3));
  let seed = 123456789;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (seed >>> 8) & 0xff;
  }
  for (let y = 0; y < size; y++) raw[y * (1 + size * 3)] = 0; // filter byte
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("render URL guard (F4)", () => {
  test("predicate: file/ftp/ws blocked, http/https/data/blob/about allowed", async () => {
    const { isBlockedRenderUrl } = await import("../scripts/render-pdf.mjs");
    expect(isBlockedRenderUrl("file:///etc/passwd")).toBe(true);
    expect(isBlockedRenderUrl("file:///tmp/sentinel.png")).toBe(true);
    expect(isBlockedRenderUrl("ftp://example.com/x")).toBe(true);
    expect(isBlockedRenderUrl("ws://127.0.0.1:9/")).toBe(true);
    expect(isBlockedRenderUrl("not a url")).toBe(true);
    expect(isBlockedRenderUrl("http://127.0.0.1:8793/x.png")).toBe(false);
    expect(isBlockedRenderUrl("https://unpkg.com/@vivliostyle/core@2/index.js")).toBe(false);
    expect(isBlockedRenderUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
    expect(isBlockedRenderUrl("blob:http://127.0.0.1/abc")).toBe(false);
    expect(isBlockedRenderUrl("about:blank")).toBe(false);
  });

  test("integration: a file:// image is not read into the delivered PDF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-render-guard-"));
    const pngPath = join(dir, "sentinel.png");
    const png = noisyPng();
    writeFileSync(pngPath, png);
    const { renderPdf } = await import("../scripts/render-pdf.mjs");
    const withFile = await renderPdf({
      markdown: `# Guard\n\n<img src="file://${pngPath}" width="240">\n`,
      engine: "pagedjs",
      timeout: 30000,
    });
    // The pipeline PDF (inlined fonts) is ~100 KB; embedding the
    // ~170 KB noisy PNG would push it well past 250 KB. A blocked
    // load leaves a broken-image rendering near the no-image size.
    expect(withFile.buffer.length).toBeLessThan(250_000);
  }, 60000);
});
