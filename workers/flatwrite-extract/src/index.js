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

import {
  constantTimeEqual,
} from '../../../public/webmcp-shared.js';
import { convert, ExtractError } from '../../../public/extract-core.js';
import { enginesReady } from './engines.js';
import {
  presentedCredsKey,
  authorizeOp,
  settleOp,
  releaseHold,
  toBillingError,
  BillingError,
} from '../../creds-billing.js';

/**
 * Cloudflare Worker: extract.flatwrite.md / flatwrite.creds.im/v1/extract
 *
 * Multipart upload endpoint that converts documents to Markdown in-process
 * with WASM engines (@firecrawl/anydoc-wasm + @firecrawl/pdf-inspector-wasm).
 * No upstream service: conversion happens inside this isolate. Auth and CORS
 * mirror flatwrite-render.
 *
 *   - POST /extract          → multipart/form-data with a `file` field;
 *                              converts in-process and returns
 *                              { markdown, metadata } as JSON (legacy host)
 *   - POST /v1/extract       → same, creds.im host (creds_live_ metered)
 *   - OPTIONS                → 204 with CORS headers (only for trusted
 *                              origins).
 *
 * Accepted file types on this API: pdf, word, powerpoint, excel, csv, epub.
 * Images and audio are deliberately rejected with 415 UNSUPPORTED_FILE_TYPE
 * (browser-side extraction handles those locally instead; this public API
 * is document-only).
 *
 * Auth model:
 *   - creds_live_  — creds.im key (Bearer or X-Api-Key) on the /v1/*
 *                    surface; metered via the BILLING service binding
 *                    (authorize → convert → commit/release).
 *   - X-Api-Key    — long-lived operator key, server-to-server only.
 *                    Rejected if the request carries an Origin header.
 *
 * Error wire contract (preserved from the previous Fly-hosted service):
 *   - Worker-level validation errors (method, auth, content-type, boundary,
 *     size pre-check, missing file field) are flat: { error, code }.
 *   - Conversion-stage errors mirror the old FastAPI service's wrapped
 *     shape: { detail: { error, code } } with the ExtractError's
 *     status/code/message (EMPTY_FILE 400, PAYLOAD_TOO_LARGE 413,
 *     UNSUPPORTED_FILE_TYPE 415, ENCRYPTED 422, NEEDS_OCR 422,
 *     CONVERT_FAILED 500).
 *
 * CORS:
 *   - Same trusted-origin allowlist as flatwrite-render.
 *   - X-Api-Key is intentionally absent from the preflight allow-headers
 *     list; long-lived keys are server-to-server only.
 */

// Per-IP rate limiting for /extract itself: conversion costs real
// in-isolate CPU, so the endpoint gets its own per-IP budget —
// generous for interactive and batch use, tight enough to bound
// scripted burn of the Free-plan isolate. Local guard; production
// deploys should back this with KV or Durable Objects.
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_EXTRACT_PER_IP = 30;
const extractRequestLog = new Map(); // ip -> array of timestamps

// Hard cap on distinct tracked IPs to bound memory under an IP-rotation
// attack. This is a stop-gap for a single-isolate in-memory Map; a
// production deploy should back this with Workers KV or a Durable Object
// (with TTL) instead.
const MAX_TRACKED_IPS = 10_000;

const TRUSTED_ORIGINS = new Set([
  'https://flatwrite.md',
]);

// Document types accepted on this API. Images and audio are excluded on
// purpose: OCR/transcription runs browser-side, and this endpoint is
// document-only — extract-core maps excluded types to 415.
const ALLOW_TYPES = ['pdf', 'word', 'powerpoint', 'excel', 'csv', 'epub'];

/**
 * Extra origins trusted for CORS, sourced from the `ALLOWED_DEV_ORIGINS`
 * env var (set via `wrangler secret put` or `[vars]` in wrangler.toml).
 * Production leaves this empty so the strict allowlist above is the
 * only thing that matters. Local dev and CI can opt in to
 * `http://127.0.0.1:8080` etc. Comma-separated.
 */
function parseDevOrigins(raw) {
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function hitRateLimit(log2, ip, maxPerWindow) {
  if (!ip) return false;
  const now = Date.now();
  const windowMs = RATE_LIMIT_WINDOW_SECONDS * 1000;
  let log = log2.get(ip);
  if (!log) {
    if (log2.size >= MAX_TRACKED_IPS) {
      // Maps preserve insertion order — evict the oldest tracked IP to
      // make room, rather than letting the Map grow without bound.
      const oldestKey = log2.keys().next().value;
      log2.delete(oldestKey);
    }
    log = [];
    log2.set(ip, log);
  }
  const cutoff = now - windowMs;
  const withinWindow = log.filter((ts) => ts > cutoff);
  if (withinWindow.length >= maxPerWindow) {
    return true;
  }
  withinWindow.push(now);
  log2.set(ip, withinWindow);
  return false;
}

function isExtractRateLimited(ip) {
  return hitRateLimit(extractRequestLog, ip, RATE_LIMIT_MAX_EXTRACT_PER_IP);
}

function isTrustedOrigin(origin, devOrigins) {
  if (!origin) return false;
  if (TRUSTED_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.flatwrite\.md$/i.test(origin)) return true;
  if (devOrigins && devOrigins.includes(origin)) return true;
  return false;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function corsFor(req, devOrigins) {
  const origin = req.headers.get('Origin');
  if (!origin) return {};
  if (!isTrustedOrigin(origin, devOrigins)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  };
}

function jsonResponse(status, payload, cors = {}, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...cors, ...extraHeaders },
  });
}

function isBrowserRequest(req) {
  return Boolean(req.headers.get('Origin'));
}

async function authenticateRequest(req, env, opts = {}) {
  // Creds.im key — metered via BILLING on the /v1/* surface, independent
  // of the operator key entirely: the creds surface must not fail closed
  // when a deployment rotates API_KEY away — it never uses it. Origin is
  // not policed for it and no ACAO is emitted, so browsers cannot read
  // creds-keyed responses.
  if (opts.creds) {
    const credsKey = presentedCredsKey(req);
    if (credsKey) return { ok: true, kind: 'creds', key: credsKey };
  }
  // Long-lived key — server-to-server only.
  if (isBrowserRequest(req)) {
    return {
      ok: false,
      status: 401,
      body: {
        error: 'X-Api-Key cannot be used from a browser.',
        code: 'API_KEY_NOT_ALLOWED_FROM_BROWSER',
      },
    };
  }
  // Both sides must be non-empty before comparing: an absent env key
  // means the operator credential simply does not exist on this
  // deployment, and constantTimeEqual must never see two empty strings.
  const apiKey = req.headers.get('X-Api-Key');
  if (apiKey && env.API_KEY && constantTimeEqual(apiKey, env.API_KEY)) return { ok: true, kind: 'key' };
  return { ok: false, status: 401, body: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
}

function preflightHeaders(cors, requested) {
  // Note: Content-Type is needed for multipart/form-data requests from
  // the browser. X-Api-Key is intentionally absent — long-lived keys are
  // server-to-server only.
  const allowed = ['Content-Type', 'Accept'];
  let allowHeaders = allowed.join(', ');
  if (requested) {
    const requestedList = requested.split(',').map((h) => h.trim().toLowerCase());
    const filtered = requestedList
      .map((h) => allowed.find((a) => a.toLowerCase() === h))
      .filter((h) => Boolean(h));
    if (filtered.length > 0) allowHeaders = filtered.join(', ');
  }
  return {
    ...cors,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': allowHeaders,
    'Access-Control-Max-Age': '600',
  };
}

// Map a BillingError onto this worker's flat { error, code } shape.
function billingErrorResponse(err, cors = {}) {
  const status = err instanceof BillingError ? err.status : 503;
  const code = err instanceof BillingError ? err.code : 'billing_unavailable';
  const body = {
    error: err instanceof BillingError ? err.detail : 'creds.im billing is unavailable — retry shortly.',
    code: code === 'unauthorized' ? 'UNAUTHORIZED' : code === 'forbidden' ? 'FORBIDDEN' : code === 'insufficient_credits' ? 'INSUFFICIENT_CREDITS' : 'BILLING_UNAVAILABLE',
  };
  if (err instanceof BillingError && err.extra && err.extra.available_micros !== undefined && err.extra.available_micros !== null) {
    body.available_micros = err.extra.available_micros;
  }
  return jsonResponse(status, body, cors);
}

async function handleExtract(req, env, devOrigins, opts = {}) {
  // CORS is offered only to non-creds callers — creds keys get no ACAO.
  const credsAttempt = Boolean(presentedCredsKey(req));
  const cors = credsAttempt ? {} : corsFor(req, devOrigins);
  if (req.method.toUpperCase() !== 'POST') {
    return jsonResponse(405, { error: 'POST only', code: 'METHOD_NOT_ALLOWED' }, cors);
  }

  const auth = await authenticateRequest(req, env, opts);
  if (!auth.ok) return jsonResponse(auth.status, auth.body, cors);

  // Per-IP conversion budget, for UNMETERED traffic only. Metered creds
  // callers are bounded by their wallet — throttling them per-IP is both
  // pointless and harmful behind shared egress (the whole output of a
  // proxy or platform collapses into one budget). Counted after auth so
  // unauthenticated noise does not consume a legitimate caller's window,
  // and keyed on CF-Connecting-IP with no XFF fallback: XFF is
  // caller-controlled wherever it is not edge-overwritten, so trusting
  // it here would hand every caller a rotating bypass. Where
  // CF-Connecting-IP is absent (local development) all operator traffic
  // shares the one 'unknown' bucket — acceptable where it happens.
  const callerIp = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (auth.kind !== 'creds' && isExtractRateLimited(callerIp)) {
    return jsonResponse(429, { error: 'Rate limit exceeded', code: 'RATE_LIMIT' }, cors);
  }

  const contentType = req.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return jsonResponse(415, {
      error: 'Content-Type must be multipart/form-data',
      code: 'UNSUPPORTED_MEDIA_TYPE',
    }, cors);
  }

  // A multipart body without a usable boundary is malformed — reject at
  // the edge before paying for body parsing.
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch || !(boundaryMatch[1] || boundaryMatch[2])) {
    return jsonResponse(400, {
      error: 'multipart/form-data boundary missing',
      code: 'BAD_REQUEST',
    }, cors);
  }

  // Reject oversized uploads at the Worker edge before buffering the body.
  // 25 MB hard cap, matches extract-core's MAX_BYTES.
  const contentLength = parseInt(req.headers.get('Content-Length') || '0', 10);
  if (Number.isFinite(contentLength) && contentLength > 25 * 1024 * 1024) {
    return jsonResponse(413, {
      error: 'Payload too large (25 MB max)',
      code: 'PAYLOAD_TOO_LARGE',
    }, cors);
  }

  // Content-Length can be absent or inaccurate, so bound the actual body
  // bytes before parsing: read the stream with a hard cap (25 MB plus a
  // small multipart-framing allowance), then re-parse the bounded copy.
  const MULTIPART_OVERHEAD_ALLOWANCE = 64 * 1024;
  const BODY_CAP = 25 * 1024 * 1024 + MULTIPART_OVERHEAD_ALLOWANCE;
  let bodyBytes = null;
  if (req.body) {
    try {
      const reader = req.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > BODY_CAP) {
          try {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
          } catch {
            // Best-effort only.
          }
          return jsonResponse(413, {
            error: 'Payload too large (25 MB max)',
            code: 'PAYLOAD_TOO_LARGE',
          }, cors);
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      bodyBytes = merged;
    } catch {
      return jsonResponse(400, {
        error: 'malformed multipart body',
        code: 'BAD_REQUEST',
      }, cors);
    }
  }

  let formData;
  try {
    const bounded = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: bodyBytes,
    });
    formData = await bounded.formData();
  } catch {
    return jsonResponse(400, {
      error: 'malformed multipart body',
      code: 'BAD_REQUEST',
    }, cors);
  }

  const file = formData.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse(400, {
      error: 'multipart file field is required',
      code: 'BAD_REQUEST',
    }, cors);
  }
  // The old FastAPI service rejected an empty filename with a wrapped
  // detail error — preserve that exact wire shape here.
  if (!file.name) {
    return jsonResponse(400, {
      detail: { error: 'filename is empty', code: 'BAD_REQUEST' },
    }, cors);
  }

  const engines = await enginesReady;
  if (!engines) {
    // initEngines already logged the cause server-side. Never crash the
    // isolate; fail the conversion cleanly instead.
    return jsonResponse(500, {
      detail: { error: 'Conversion failed', code: 'CONVERT_FAILED' },
    }, cors);
  }

  // formData() buffering means a truthful Content-Length already gated the
  // upload, but a chunked/inaccurate upload can still slip an oversized file
  // field through — check the parsed size before paying for the copy.
  if (typeof file.size === 'number' && file.size > 25 * 1024 * 1024) {
    return jsonResponse(413, {
      error: 'Payload too large (25 MB max)',
      code: 'PAYLOAD_TOO_LARGE',
    }, cors);
  }

  // Metered path: a creds_live_ key reserves its per-document estimate
  // only once the upload has passed every validation gate, converts,
  // then settles. Token and operator callers never touch BILLING.
  let hold = null;
  if (auth.kind === 'creds') {
    try {
      hold = await authorizeOp(env, auth.key, 'extract', 1);
    } catch (e) {
      return billingErrorResponse(e, cors);
    }
  }

  try {
    // The read is inside the try: an allocation or blob-backend failure
    // here must release the reservation like any other conversion
    // failure, not escape with the hold dangling until its TTL.
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await convert({
      bytes,
      filename: file.name,
      engines,
      allowTypes: ALLOW_TYPES,
    });
    if (hold) {
      // settleOp retries an UNKNOWN commit outcome on the same
      // reservation (commits dedup on reservationId); only a
      // definitive rejection releases the hold — a null outcome may
      // have settled, so the converted document is never returned
      // unbilled and the hold is never orphaned by a blind release.
      const committed = await settleOp(env, hold, 'extract', 1);
      if (committed === null) {
        return billingErrorResponse(toBillingError(committed), cors);
      }
      if (committed.ok !== true) {
        await releaseHold(env, hold);
        return billingErrorResponse(toBillingError(committed), cors);
      }
    }
    return jsonResponse(200, {
      markdown: result.markdown,
      metadata: result.metadata,
    }, cors);
  } catch (error) {
    if (hold) await releaseHold(env, hold);
    if (error instanceof ExtractError) {
      // Conversion-stage errors keep the FastAPI-style wrapped shape the
      // frontend and API clients parse.
      return jsonResponse(error.status, {
        detail: { error: error.message, code: error.code },
      }, cors);
    }
    // Unexpected engine/runtime failure: log server-side, never leak
    // internals to the caller.
    console.error('flatwrite-extract: unexpected conversion error:', error);
    return jsonResponse(500, {
      detail: { error: 'Conversion failed', code: 'CONVERT_FAILED' },
    }, cors);
  }
}

// Exposed for tests only — lets test suites assert the rate-limit Map
// stays bounded without needing to issue MAX_TRACKED_IPS+ real requests
// through the full Worker fetch() handler.
export const __testing = { extractRequestLog, MAX_TRACKED_IPS, isExtractRateLimited };

/**
 * Which public surface a request arrived on — same rule as the other
 * flatwrite workers: creds paths on flatwrite.creds.im, legacy paths
 * on *.flatwrite.md, both on dev hosts.
 */
function surfaceFor(url) {
  const host = url.hostname.toLowerCase();
  if (host === 'flatwrite.creds.im') return 'creds';
  if (host === 'extract.flatwrite.md' || host.endsWith('.flatwrite.md')) return 'legacy';
  return 'dev';
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const devOrigins = parseDevOrigins(env.ALLOWED_DEV_ORIGINS);
    const surface = surfaceFor(url);

    if (method === 'OPTIONS') {
      const cors = corsFor(req, devOrigins);
      const requested = req.headers.get('Access-Control-Request-Headers');
      return new Response(null, { status: 204, headers: preflightHeaders(cors, requested) });
    }

    if (surface === 'creds') {
      if (url.pathname === '/v1/extract') {
        return handleExtract(req, env, devOrigins, { creds: true });
      }
      return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
    }

    if (surface === 'legacy') {
      if (url.pathname === '/extract' || url.pathname === '/' || url.pathname === '') {
        return handleExtract(req, env, devOrigins);
      }
      return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
    }

    // Dev surface: both path families.
    if (url.pathname === '/v1/extract') {
      return handleExtract(req, env, devOrigins, { creds: true });
    }
    if (url.pathname === '/extract' || url.pathname === '/' || url.pathname === '') {
      return handleExtract(req, env, devOrigins);
    }

    return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
  },
};
