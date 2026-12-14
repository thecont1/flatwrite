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

import yaml from 'js-yaml';
import { constantTimeEqual } from '../../../public/webmcp-shared.js';
import {
  presentedCredsKey,
  authorizeOp,
  settleOp,
  releaseHold,
  toBillingError,
  BillingError,
} from '../../creds-billing.js';

/**
 * Cloudflare Worker: render.flatwrite.md / flatwrite.creds.im/v1/render
 *
 * JSON-first façade in front of the canonical /api/render handler on
 * flatwrite.md. Optional YAML mode preserved for backward compatibility.
 *
 *   - POST application/json  → forwards body to /api/render, returns { head, body }
 *   - POST text/yaml         → parses YAML, fetches `url`, builds JSON, forwards
 *   - OPTIONS                → 204 with CORS headers (only when Origin
 *                               is on the trusted-origin allowlist)
 *
 * Auth model — every caller is metered or operator-held; there is no
 * anonymous/free path:
 *   - creds_live_ key (Bearer or X-Api-Key) — creds.im surface only;
 *     metered through the BILLING service binding (authorize → work →
 *     commit on success / release on failure).
 *   - X-Api-Key  — long-lived operator key, server-to-server only.
 *                   Rejected if the request carries an Origin header.
 *                   Used by the README curl examples, the MCP stdio
 *                   server, the MCP Streamable HTTP server, and the
 *                   WebMCP Worker when called via the MCP tools. Set
 *                   via `wrangler secret put API_KEY`.
 *
 * CORS:
 *   - Allowlisted origins get a single-value Access-Control-Allow-Origin
 *     echoing the request's Origin.
 *   - Untrusted origins get NO Access-Control-Allow-Origin. The browser
 *     blocks the response from being read by JS.
 *   - The preflight allow-headers list is restricted to
 *     `Content-Type, Accept, Mcp-Session-Id, Last-Event-Id`.
 *     It does NOT include `X-Api-Key` — the long-lived key path is
 *     server-to-server only.
 */

const TRUSTED_ORIGINS = new Set([
  'https://flatwrite.md',
]);

/**
 * True if the request's Origin is in the trusted-origin allowlist
 * (exact match or suffix match for `*.flatwrite.md` subdomains).
 * Mirrors the MCP Worker's isTrustedOrigin() implementation.
 */
function isTrustedOrigin(origin) {
  if (!origin) return false;
  if (TRUSTED_ORIGINS.has(origin)) return true;
  // Suffix match: https://anything.flatwrite.md
  if (/^https:\/\/[a-z0-9-]+\.flatwrite\.md$/i.test(origin)) return true;
  return false;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

/**
 * HMAC-SHA256 hex signature for the internal render channel. Local to
 * this worker — it signs requests to flatwrite.md/api/render with
 * INTERNAL_RENDER_KEY; it is not part of the shared manifest module.
 */
async function sign(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Headers we forward verbatim from the upstream /api/render response.
const FORWARDED_RATE_LIMIT_HEADERS = [
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'retry-after',
];

/**
 * Compute CORS headers for a request. Returns the CORS object to merge
 * in if the request's Origin is in the trusted-origin allowlist, or
 * `{}` (no CORS headers) otherwise. The browser blocks untrusted
 * responses from being read by JS when ACAO is absent.
 */
function corsFor(req) {
  const origin = req.headers.get('Origin');
  if (!origin) return {}; // no Origin = non-browser = no CORS needed
  if (!isTrustedOrigin(origin)) return {};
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

function pickForwardedHeaders(upstream) {
  const out = {};
  for (const name of FORWARDED_RATE_LIMIT_HEADERS) {
    const v = upstream.headers.get(name);
    if (v) out[name] = v;
  }
  return out;
}

function isJsonContentType(ct) {
  if (!ct) return false;
  return ct.split(';')[0].trim().toLowerCase() === 'application/json';
}

function isYamlContentType(ct) {
  if (!ct) return false;
  const base = ct.split(';')[0].trim().toLowerCase();
  return base === 'text/yaml' || base === 'application/x-yaml' || base === 'application/yaml';
}

function isBrowserRequest(req) {
  return Boolean(req.headers.get('Origin'));
}

/**
 * Authenticate a request. Two paths on the creds.im surface, one on
 * the legacy flatwrite.md surface:
 *   - creds_live_ key — `Authorization: Bearer` or `X-Api-Key`,
 *     metered through the BILLING service binding. Origin is not
 *     policed for it (no ACAO is emitted, so browsers cannot read
 *     the response anyway).
 *   - X-Api-Key — the operator's long-lived key, accepted only from
 *     non-browser callers (no Origin header). Server-to-server only.
 * `opts.creds` enables the creds_live_ path (the /v1/* surface).
 */
async function authenticateRequest(req, env, opts = {}) {
  // Creds.im key — metered through creds-billing. Checked before the
  // browser-Origin gate and independent of the operator key entirely:
  // the creds surface must not fail closed when a deployment rotates
  // API_KEY away — it never uses it.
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
  // deployment (401, not a misconfiguration), and constantTimeEqual
  // must never see two empty strings.
  const apiKey = req.headers.get('X-Api-Key');
  if (apiKey && env.API_KEY && constantTimeEqual(apiKey, env.API_KEY)) return { ok: true, kind: 'key' };
  return { ok: false, status: 401, body: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
}

function preflightHeaders(cors, requested) {
  // Browser-safe allow-headers. Note: X-Api-Key is intentionally
  // absent — long-lived keys are server-to-server only.
  const allowed = ['Content-Type', 'Accept', 'Mcp-Session-Id', 'Last-Event-Id'];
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
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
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
  if (err instanceof BillingError && err.extra && err.extra.available_micros !== undefined) {
    body.available_micros = err.extra.available_micros;
  }
  return jsonResponse(status, body, cors);
}

async function handleRender(req, env, opts = {}) {
  const method = req.method.toUpperCase();
  if (method !== 'POST') {
    return jsonResponse(405, { error: 'POST only', code: 'METHOD_NOT_ALLOWED' });
  }

  // CORS is offered only to non-creds callers. Creds keys are
  // server-side credentials: no ACAO is emitted for them, so a browser
  // cannot read a creds-keyed response even from a trusted origin.
  const credsAttempt = Boolean(presentedCredsKey(req));
  const cors = credsAttempt ? {} : corsFor(req);
  const auth = await authenticateRequest(req, env, opts);
  if (!auth.ok) return jsonResponse(auth.status, auth.body, cors);

  if (!env.INTERNAL_RENDER_KEY) {
    return jsonResponse(500, { error: 'Worker misconfigured', code: 'MISCONFIGURED' }, cors);
  }

  // Metered path: a creds_live_ key reserves its estimate before any
  // body work — including the YAML path's upstream markdown fetch —
  // and every failure exit below releases the hold. Operator callers
  // never touch BILLING.
  let hold = null;
  if (auth.kind === 'creds') {
    try {
      hold = await authorizeOp(env, auth.key, 'render', 1);
    } catch (e) {
      return billingErrorResponse(e, cors);
    }
  }
  const fail = async (status, payload, extraHeaders) => {
    if (hold) await releaseHold(env, hold);
    return jsonResponse(status, payload, cors, extraHeaders);
  };

  const contentType = req.headers.get('Content-Type') || '';

  // Build the JSON body we will forward to /api/render
  let forwardBody;
  try {
    if (isJsonContentType(contentType)) {
      let parsed;
      try {
        parsed = await req.json();
      } catch (e) {
        return fail(400, {
          error: 'Invalid JSON',
          code: 'INVALID_JSON',
          detail: e.message,
        });
      }

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (parsed.markdown == null && parsed.markdownUrl == null)
      ) {
        return fail(400, {
          error: 'Either markdown or markdownUrl is required',
          code: 'MISSING_CONTENT',
        });
      }

      forwardBody = parsed;
    } else if (isYamlContentType(contentType)) {
      let doc;
      try {
        doc = yaml.load(await req.text());
      } catch (e) {
        return fail(400, {
          error: 'Invalid YAML',
          code: 'INVALID_YAML',
          detail: e.message,
        });
      }

      if (!doc || typeof doc !== 'object') {
        return fail(400, {
          error: 'YAML must be an object with a `url` field',
          code: 'INVALID_YAML',
        });
      }

      const { url: markdownUrl, ...designParams } = doc;
      if (!markdownUrl || typeof markdownUrl !== 'string') {
        return fail(400, {
          error: 'YAML must include a `url` field',
          code: 'MISSING_CONTENT',
        });
      }

      // Fetch markdown ourselves so the YAML path remains useful on its own
      let markdown;
      try {
        const mdResp = await fetch(markdownUrl);
        if (!mdResp.ok) throw new Error(`HTTP ${mdResp.status}`);
        markdown = await mdResp.text();
      } catch (e) {
        return fail(502, {
          error: 'Failed to fetch markdown source',
          code: 'UPSTREAM_FETCH_FAILED',
          detail: e.message,
        });
      }

      forwardBody = { markdown, markdownUrl, ...designParams };
    } else {
      return fail(415, {
        error: 'Content-Type must be application/json or text/yaml',
        code: 'UNSUPPORTED_MEDIA_TYPE',
      });
    }
  } catch (e) {
    return fail(400, {
      error: 'Failed to read request body',
      code: 'BAD_REQUEST',
      detail: e.message,
    });
  }

  // Sign request with HMAC and delegate to /api/render. The Worker is
  // the single auth gate — we always sign with the internal HMAC key,
  // and the upstream never sees the caller's credentials.
  // UPSTREAM_RENDER_URL exists for local integration runs; production
  // leaves it unset and always reaches the canonical flatwrite.md host.
  const upstreamUrl = env.UPSTREAM_RENDER_URL || 'https://flatwrite.md/api/render';
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await sign(env.INTERNAL_RENDER_KEY, timestamp + '.POST./api/render');

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Render-Timestamp': String(timestamp),
        'X-Render-Signature': signature,
      },
      body: JSON.stringify(forwardBody),
    });
  } catch (e) {
    if (hold) await releaseHold(env, hold);
    return jsonResponse(502, {
      error: 'Failed to reach upstream render service',
      code: 'UPSTREAM_UNREACHABLE',
      detail: e.message,
    }, cors);
  }

  // Read the body BEFORE any settlement decision: the render is only
  // deliverable once its bytes are fully in hand. A connection that
  // dies after the headers — or a success status carrying an unreadable
  // or unparseable body — means the caller receives nothing, so the
  // hold must be RELEASED, never committed: nobody pays for a render
  // they did not get. (The upstream work itself is not metered to the
  // caller; only a delivered result is.)
  let rawText;
  try {
    rawText = await upstream.text();
  } catch (e) {
    if (hold) await releaseHold(env, hold);
    return jsonResponse(502, {
      error: 'Upstream render service dropped the response body',
      code: 'UPSTREAM_UNREACHABLE',
      detail: e.message,
    }, cors);
  }

  const forwardedHeaders = pickForwardedHeaders(upstream);

  // Try to parse upstream as JSON (success body or structured error)
  let parsed;
  let parseFailed = false;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parseFailed = true;
  }

  // Settle the hold: commit only on a successful AND deliverable render,
  // release on any failure. settleOp retries an UNKNOWN commit outcome
  // on the same reservation (commits dedup on reservationId); only a
  // definitive rejection releases the hold — a null outcome may have
  // settled, and the rendered result is never delivered unbilled either
  // way.
  if (hold) {
    if (upstream.ok && !parseFailed) {
      const committed = await settleOp(env, hold, 'render', 1);
      if (committed === null) {
        return billingErrorResponse(toBillingError(committed), cors);
      }
      if (committed.ok !== true) {
        await releaseHold(env, hold);
        return billingErrorResponse(toBillingError(committed), cors);
      }
    } else {
      await releaseHold(env, hold);
    }
  }

  if (parseFailed) {
    return jsonResponse(
      upstream.status || 500,
      {
        error: 'Render failed',
        code: 'RENDER_FAILED',
        detail: rawText.slice(0, 500),
      },
      cors,
      forwardedHeaders,
    );
  }

  if (parsed && typeof parsed === 'object' && 'error' in parsed && !('code' in parsed)) {
    parsed.code = inferCodeFromStatus(upstream.status);
  }

  return jsonResponse(upstream.status, parsed, cors, forwardedHeaders);
}

/**
 * Which public surface a request arrived on. The worker answers its
 * legacy paths on *.flatwrite.md hosts and the creds.im paths on
 * flatwrite.creds.im; dev hosts (localhost, workers.dev, previews)
 * serve both so local tooling can exercise either.
 */
function surfaceFor(url) {
  const host = url.hostname.toLowerCase();
  if (host === 'flatwrite.creds.im') return 'creds';
  if (host === 'render.flatwrite.md' || host.endsWith('.flatwrite.md')) return 'legacy';
  return 'dev';
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const surface = surfaceFor(url);

    // CORS preflight — only emit headers for trusted origins, and
    // never advertise X-Api-Key to browsers.
    if (method === 'OPTIONS') {
      const cors = corsFor(req);
      const requested = req.headers.get('Access-Control-Request-Headers');
      return new Response(null, { status: 204, headers: preflightHeaders(cors, requested) });
    }

    if (surface === 'creds') {
      if (url.pathname === '/v1/render') {
        return handleRender(req, env, { creds: true });
      }
      return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
    }

    if (surface === 'legacy') {
      if (url.pathname === '/render' || url.pathname === '/' || url.pathname === '') {
        return handleRender(req, env);
      }
      return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
    }

    // Dev surface: both path families, so wrangler dev and the local
    // integration harness can reach the creds paths on localhost.
    if (url.pathname === '/v1/render') {
      return handleRender(req, env, { creds: true });
    }
    if (url.pathname === '/render' || url.pathname === '/' || url.pathname === '') {
      return handleRender(req, env);
    }

    return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
  },
};

function inferCodeFromStatus(status) {
  if (status === 400) return 'BAD_REQUEST';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 405) return 'METHOD_NOT_ALLOWED';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'RATE_LIMIT';
  if (status === 502) return 'UPSTREAM_FETCH_FAILED';
  return 'RENDER_FAILED';
}
