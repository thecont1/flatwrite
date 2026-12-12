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

/**
 * woff2-cmap — read the codepoints a woff2 file actually contains.
 *
 * A @font-face must never claim a codepoint its file does not ship: the
 * browser then draws a .notdef box instead of falling back to a system
 * font, which is worse than either. The inventory in core/font-inventory.js
 * declares what each face claims; this module reports what the file
 * really holds, so the two can be checked against each other.
 *
 * Exact, and dependency-free: woff2 is a Brotli-compressed sfnt, and
 * node:zlib ships the decompressor. Verified against Python fontTools.
 *
 * Usage:
 *   import { readWoff2Cmap } from './lib/woff2-cmap.mjs';
 *   const codepoints = readWoff2Cmap(readFileSync('public/fonts/lora-latin.woff2'));
 */

import { brotliDecompressSync } from 'node:zlib';

// WOFF2 tag table, indexed by the 6-bit tag index in the table directory
// (WOFF2 spec, "Known Table Tags"). Index 63 means "a 4-byte tag follows".
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
  'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
  'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
  'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
  'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
  'Gloc', 'Feat', 'Sill',
];

function readUIntBase128(buf, pos) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buf[pos++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return { value: value >>> 0, pos };
}

function parseCmapFormat4(table, off, out) {
  if (off + 14 > table.length) return;
  // Bound every read by this subtable's DECLARED length (clamped to
  // the enclosing table), not by the table end: an idRangeOffset that
  // points past the subtable can otherwise read the next subtable's
  // format word as a glyph id and invent coverage that is not there.
  const declaredLength = table.readUInt16BE(off + 2);
  const subEnd = declaredLength > 0
    ? Math.min(off + declaredLength, table.length)
    : table.length;
  const segCountX2 = table.readUInt16BE(off + 6);
  const segCount = segCountX2 / 2;
  const endBase = off + 14;
  const startBase = endBase + segCountX2 + 2;
  const deltaBase = startBase + segCountX2;
  const rangeBase = deltaBase + segCountX2;
  if (segCountX2 === 0 || rangeBase + segCountX2 > subEnd) return;
  for (let s = 0; s < segCount; s++) {
    const end = table.readUInt16BE(endBase + s * 2);
    const start = table.readUInt16BE(startBase + s * 2);
    if (start > end || start === 0xffff) continue;
    const idDelta = table.readInt16BE(deltaBase + s * 2);
    const idRangeOffset = table.readUInt16BE(rangeBase + s * 2);
    for (let c = start; c <= end; c++) {
      let gid;
      if (idRangeOffset === 0) {
        gid = (c + idDelta) & 0xffff;
      } else {
        const gidOffset = rangeBase + s * 2 + idRangeOffset + (c - start) * 2;
        if (gidOffset + 1 >= subEnd) continue;
        gid = table.readUInt16BE(gidOffset);
        if (gid !== 0) gid = (gid + idDelta) & 0xffff;
      }
      if (gid !== 0) out.add(c);
    }
  }
}

function parseCmapFormat12(table, off, out) {
  const nGroups = table.readUInt32BE(off + 12);
  for (let g = 0; g < nGroups; g++) {
    const p = off + 16 + g * 12;
    if (p + 12 > table.length) break;
    const start = table.readUInt32BE(p);
    const end = table.readUInt32BE(p + 4);
    const startGlyph = table.readUInt32BE(p + 8);
    if (end < start || end > 0x10ffff) continue;
    for (let c = start; c <= end; c++) {
      if ((startGlyph + (c - start)) >>> 0) out.add(c);
    }
  }
}

function parseCmapFormat6(table, off, out) {
  const first = table.readUInt16BE(off + 6);
  const count = table.readUInt16BE(off + 8);
  for (let i = 0; i < count; i++) {
    if (table.readUInt16BE(off + 10 + i * 2) !== 0) out.add(first + i);
  }
}

function parseCmapFormat0(table, off, out) {
  for (let c = 0; c < 256; c++) {
    if (table[off + 6 + c] !== 0) out.add(c);
  }
}

function parseCmapTable(table) {
  const out = new Set();
  const numTables = table.readUInt16BE(2);
  for (let i = 0; i < numTables; i++) {
    const rec = 4 + i * 8;
    if (rec + 8 > table.length) break;
    const platformID = table.readUInt16BE(rec);
    const encodingID = table.readUInt16BE(rec + 2);
    const subOffset = table.readUInt32BE(rec + 4);
    const isUnicode =
      platformID === 0 || (platformID === 3 && (encodingID === 1 || encodingID === 10));
    if (!isUnicode || subOffset + 4 > table.length) continue;
    const format = table.readUInt16BE(subOffset);
    if (format === 4) parseCmapFormat4(table, subOffset, out);
    else if (format === 12) parseCmapFormat12(table, subOffset, out);
    else if (format === 6) parseCmapFormat6(table, subOffset, out);
    else if (format === 0) parseCmapFormat0(table, subOffset, out);
  }
  return out;
}

/**
 * The codepoints a woff2 file contains.
 * @param {Buffer|Uint8Array} buf
 * @returns {Set<number>}
 */
export function readWoff2Cmap(buf) {
  if (buf.length < 48 || buf.readUInt32BE(0) !== 0x774f4632) {
    throw new Error('not a woff2 file');
  }
  const numTables = buf.readUInt16BE(12);
  const totalCompressedSize = buf.readUInt32BE(20);
  let pos = 48;
  const entries = [];
  for (let i = 0; i < numTables; i++) {
    const flags = buf[pos++];
    const tagIndex = flags & 0x3f;
    let tag;
    if (tagIndex === 0x3f) {
      tag = buf.toString('latin1', pos, pos + 4);
      pos += 4;
    } else {
      tag = WOFF2_KNOWN_TAGS[tagIndex];
    }
    const origLength = readUIntBase128(buf, pos);
    pos = origLength.pos;
    // transformLength is present only for tables that carry a non-null
    // transform: for glyf/loca that is every version except 3, for every
    // other table every version except 0.
    const transformVersion = flags >> 6;
    const transformed =
      tag === 'glyf' || tag === 'loca' ? transformVersion !== 3 : transformVersion !== 0;
    let transformLength = null;
    if (transformed) {
      const t = readUIntBase128(buf, pos);
      pos = t.pos;
      transformLength = t.value;
    }
    entries.push({ tag, origLength: origLength.value, transformLength });
  }
  const decompressed = brotliDecompressSync(buf.subarray(pos, pos + totalCompressedSize));
  let offset = 0;
  for (const entry of entries) {
    const stored = entry.transformLength !== null ? entry.transformLength : entry.origLength;
    if (entry.tag === 'cmap') {
      return parseCmapTable(decompressed.subarray(offset, offset + entry.origLength));
    }
    offset += stored;
  }
  throw new Error('no cmap table in woff2');
}

/**
 * Does a CSS unicode-range declaration cover a codepoint?
 *
 * @param {string} range  e.g. "U+20A0-20CF, U+20B9"
 * @param {number} cp
 */
export function rangeCoversCodepoint(range, cp) {
  if (!range) return false;
  for (const part of String(range).split(',')) {
    const token = part.trim();
    if (!token) continue;
    const m = /^U\+([0-9A-Fa-f]{1,6})(?:-([0-9A-Fa-f]{1,6}))?$/.exec(token);
    if (!m) continue;
    const from = parseInt(m[1], 16);
    const to = m[2] ? parseInt(m[2], 16) : from;
    if (cp >= from && cp <= to) return true;
  }
  return false;
}

/**
 * Every codepoint a declared unicode-range promises.
 * @param {string} range
 * @returns {number[]}
 */
export function codepointsInRange(range) {
  const out = [];
  for (const part of String(range || '').split(',')) {
    const token = part.trim();
    if (!token) continue;
    const m = /^U\+([0-9A-Fa-f]{1,6})(?:-([0-9A-Fa-f]{1,6}))?$/.exec(token);
    if (!m) continue;
    const from = parseInt(m[1], 16);
    const to = m[2] ? parseInt(m[2], 16) : from;
    // Guard against a pathological range expanding into a huge loop.
    if (to - from > 0x10000) continue;
    for (let cp = from; cp <= to; cp++) out.push(cp);
  }
  return out;
}
