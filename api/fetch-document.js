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

// api/fetch-document.js — canonical /api/fetch-document handler
//
// Fetches a public document URL and returns the raw bytes to the browser.
// Conversion intentionally does not happen here: the browser runs the shared
// extract-core/WASM pipeline after downloading this response. The only network
// call made by this handler is the fetch of the user-supplied URL itself.
//
// Uses only standard Node.js http.ServerResponse methods so it works both
// in Vercel's runtime and the custom server (index.js) — mirrors api/render.js.
'use strict';
const { readBody } = require('../core/io');
const { createRateLimiter } = require('../core/rate-limit');
const {
  fetchPublicUrl,
  getClientIp,
  httpError,
  validatePublicUrl,
} = require('../core/public-url-fetch');
// extract-core.js is an ES module while this canonical handler is CommonJS.
// The require is DEFERRED to first use rather than module evaluation:
// require(esm) needs Node >= 20.19 / 22.12 (declared in package.json
// engines), and loading it lazily means server.js/index.js can always load
// this handler and serve their other routes even on a runtime where the
// ESM require itself would fail. Wrangler/esbuild still statically resolves
// the require for the workerd bundle. Keeping the import (rather than
// copying the table) preserves one source of truth for allowed extensions.
let extractCoreCache = null;
function loadExtractCore() {
  if (!extractCoreCache) {
    extractCoreCache = require('../public/extract-core.js');
  }
  return extractCoreCache;
}

const MAX_REQUEST_BYTES = 8 * 1024; // request body is just { url }
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // same cap as browser conversion
const UPSTREAM_TIMEOUT_MS = 60_000;

// 20 requests per minute per caller IP — import is heavier than a render call.
const limiter = createRateLimiter({ windowMs: 60_000, max: 20 });

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

// Map common MIME types to a browser-conversion-friendly filename extension.
// If we can't pick one, the URL path should carry the extension; otherwise we reject.
const MIME_TO_EXTENSION = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.presentationml.slideshow': '.ppsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel': '.xls',
  'text/csv': '.csv',
  'application/rtf': '.rtf',
  'text/rtf': '.rtf',
  'application/epub+zip': '.epub',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.presentation': '.odp',
};

function guessFilename(parsedUrl, contentType) {
  const { EXTENSIONS } = loadExtractCore();
  const rawSegment = parsedUrl.pathname.split('/').pop() || '';
  // Decode ONCE before any dot/extension inspection: percent-encoding can
  // hide the dot itself (e.g. report%2Epdf), so checking the raw segment
  // misclassifies encoded filenames as extensionless.
  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // Keep the undecoded form.
  }
  const hasDot = decoded.includes('.');
  if (decoded && hasDot) {
    // Prefer the path filename only when its extension is one the browser
    // converter can actually handle. An unsupported or misleading extension
    // (e.g. /download.exe serving a PDF) falls through to the Content-Type
    // mapping first, exactly like a path with no extension at all.
    const pathExt = filenameExtension(decoded);
    if (pathExt && Object.prototype.hasOwnProperty.call(EXTENSIONS, pathExt)) {
      return decoded;
    }
  }
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXTENSION[mime];
  if (ext) {
    return 'document' + ext;
  }
  // Neither the path nor the Content-Type yields a supported type. If the
  // path at least named a file, return it anyway so the allowlist check
  // below produces the informative 415 unsupported-extension response —
  // same outcome whether or not the request was redirected.
  if (decoded && hasDot) {
    return decoded;
  }
  return null;
}

const HTML_PAGE_ERROR = 'This URL points to an HTML page. Only document files (PDF, DOCX, PPTX, XLSX, etc.) can be imported locally with AnyDoc.';

function htmlContentType(contentType) {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  return mime === 'text/html' || mime === 'application/xhtml+xml' || mime === 'application/html';
}

function filenameExtension(filename) {
  const base = String(filename || '').split('/').pop().split('\\').pop();
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  return base.slice(dot).toLowerCase();
}

module.exports = async function handleFetchDocument(req, res) {
  if (req.method !== 'POST') {
    return json(res, 405, { ok: false, error: 'POST only' });
  }

  const ip = getClientIp(req);
  const { allowed, remaining, resetMs } = limiter.check(ip);
  if (!allowed) {
    const retryAfter = Math.ceil(resetMs / 1000);
    res.setHeader('Retry-After', String(retryAfter));
    res.setHeader('X-RateLimit-Limit', '20');
    res.setHeader('X-RateLimit-Remaining', '0');
    return json(res, 429, { ok: false, error: 'Rate limit exceeded', retryAfter });
  }
  res.setHeader('X-RateLimit-Limit', '20');
  res.setHeader('X-RateLimit-Remaining', String(remaining));

  let body;
  try {
    body = await readBody(req, MAX_REQUEST_BYTES);
  } catch (e) {
    const status = e.message === 'Payload too large' ? 413 : 400;
    const error = e.message === 'Payload too large' ? 'Payload too large' : 'Failed to read request body';
    return json(res, status, { ok: false, error });
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(res, 400, { ok: false, error: 'Invalid JSON' });
  }

  const validated = await validatePublicUrl(parsed && parsed.url);
  if (!validated.ok) {
    return json(res, 400, { ok: false, error: validated.error });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let fetched;
  try {
    fetched = await fetchPublicUrl(validated, {
      signal: controller.signal,
      maxBytes: MAX_DOCUMENT_BYTES,
      accept: 'application/pdf, application/msword, application/vnd.openxmlformats-officedocument.*, application/vnd.oasis.opendocument.*, text/csv, application/rtf, application/epub+zip, */*;q=0.1',
      userAgent: 'FlatWrite/1.0 (document importer)',
      tooLargeMessage: 'Document is too large (25 MB max)',
      admission: {
        prepare: async ({ contentType }) => {
          // HTML is never a document — reject before reading the body so an
          // attacker-controlled or endless HTML page cannot consume the byte
          // cap (or the timeout) on a response we were always going to refuse.
          // Responses with missing/unknown Content-Type still get the bounded
          // read: they may be perfectly good documents.
          if (htmlContentType(contentType)) {
            throw httpError(415, HTML_PAGE_ERROR, 'HTML_PAGE');
          }
        },
      },
    });
  } catch (err) {
    const timedOut = err && err.name === 'AbortError';
    const status = err.status || (timedOut ? 504 : 502);
    let error;
    if (timedOut) {
      error = 'Import timed out. The document may be too large or the server too slow.';
    } else if (err.status) {
      // Deliberate httpError messages are authored here and safe to relay.
      error = err.message || 'Could not fetch the URL.';
    } else {
      // Unexpected transport/runtime failures can embed internal detail
      // (resolver chains, socket errors, upstream implementation quirks).
      // Log the real cause server-side; the client gets a stable message.
      console.error('[fetch-document] upstream fetch failure:', err);
      error = 'Could not fetch the URL.';
    }
    const payload = { ok: false, error };
    if (err && err.code === 'HTML_PAGE') payload.code = 'HTML_PAGE';
    return json(res, status, payload);
  } finally {
    clearTimeout(timeout);
  }

  const { body: buffer, contentType, finalUrl, finalParsedUrl } = fetched;
  if (!buffer || buffer.length === 0) {
    return json(res, 502, { ok: false, error: 'The URL returned an empty document.' });
  }

  const filename = guessFilename(finalParsedUrl, contentType);
  if (!filename) {
    return json(res, 400, {
      ok: false,
      error: 'Could not determine a document filename or supported MIME type from the URL.',
    });
  }

  const { EXTENSIONS } = loadExtractCore();
  const ext = filenameExtension(filename);
  if (!ext || !Object.prototype.hasOwnProperty.call(EXTENSIONS, ext)) {
    return json(res, 415, {
      ok: false,
      error: `unsupported extension '${ext || ''}'`,
    });
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Flatwrite-Filename', encodeURIComponent(filename));
  res.setHeader('X-Flatwrite-Source-Url', finalUrl);
  res.setHeader('X-Flatwrite-Source-Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buffer);
};
