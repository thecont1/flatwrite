/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md under the GNU AGPL v3.0.
 *
 * Cloudflare Worker: assist.flatwrite.md / flatwrite.creds.im/v1/assist
 *
 * AI document assist (single OpenRouter chat completion):
 *   POST /assist            — JSON assist pipeline (legacy host)
 *   POST /v1/assist         — same, creds.im host (creds_live_ metered)
 *   POST /mcp-token         — short-lived browser token (scope: assist)
 *   POST /v1/assist/token   — same, creds.im host
 *   GET  /health            — liveness (legacy host)
 *   GET  /v1/assist/health  — liveness (creds.im host)
 *
 * Auth:
 *   X-Mcp-Token  — short-lived HMAC (browser-safe, free)
 *   X-Api-Key    — long-lived operator key, rejected when Origin is present
 *   creds_live_  — creds.im key (Bearer or X-Api-Key), metered via the
 *                  BILLING service binding on the /v1/* surface
 */

import {
  mintToken,
  verifyToken,
  constantTimeEqual,
} from '../../../public/webmcp-shared.js';
import {
  presentedCredsKey,
  authorizeOp,
  settleOp,
  releaseHold,
  toBillingError,
  BillingError,
} from '../../creds-billing.js';
import { parseAssistRequest } from './schema.js';
import { createChatClient } from './llm.js';
import { runAssistPipeline } from './pipeline.js';

const TOKEN_TTL_SECONDS = 60;
const TOKEN_SCOPE = 'assist';
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_PER_IP = 10;
const tokenRequestLog = new Map();
const assistRequestLog = new Map();

const TRUSTED_ORIGINS = new Set([
  'https://flatwrite.md',
  'https://www.flatwrite.md',
]);

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function isTrustedOrigin(origin) {
  if (!origin) return false;
  if (TRUSTED_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.flatwrite\.md$/i.test(origin)) return true;
  // Local dev convenience
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

function corsFor(req) {
  const origin = req.headers.get('Origin');
  if (!origin) return {};
  if (!isTrustedOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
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

const MAX_RATE_LIMIT_KEYS = 10000;

function isRateLimited(map, ip, max) {
  if (!ip) return false;
  const now = Date.now();
  const windowMs = RATE_LIMIT_WINDOW_SECONDS * 1000;
  let log = map.get(ip) || [];
  const cutoff = now - windowMs;
  log = log.filter((ts) => ts > cutoff);
  if (log.length >= max) {
    map.set(ip, log);
    return true;
  }
  log.push(now);
  map.set(ip, log);
  /* Evict oldest keys when the Map exceeds a hard cap. Cloudflare
     Worker isolates can live for hours, so per-IP entries from
     scanners/bots can accumulate indefinitely. We delete the
     oldest-inserted keys (Map preserves insertion order) to bound
     memory usage. */
  if (map.size > MAX_RATE_LIMIT_KEYS) {
    const keysToDelete = map.size - MAX_RATE_LIMIT_KEYS;
    let deleted = 0;
    for (const key of map.keys()) {
      if (deleted >= keysToDelete) break;
      map.delete(key);
      deleted++;
    }
  }
  return false;
}

/**
 * Authenticate. Three paths on the creds.im surface, two on the legacy
 * flatwrite.md surface:
 *   - X-Mcp-Token — short-lived HMAC, browser-safe
 *   - creds_live_ key (Bearer or X-Api-Key) — metered via BILLING;
 *     Origin is not policed for it (no ACAO is emitted anyway)
 *   - X-Api-Key — operator key, rejected when Origin is present
 * `opts.creds` enables the creds_live_ path (the /v1/* surface).
 */
async function authenticateRequest(req, env, opts = {}) {
  if (!env.API_KEY) {
    return {
      ok: false,
      status: 500,
      body: { ok: false, error: { code: 'MISCONFIGURED', message: 'Worker misconfigured', retryable: false } },
    };
  }
  const token = req.headers.get('X-Mcp-Token');
  if (token) {
    const v = await verifyToken(env.API_KEY, token, TOKEN_SCOPE);
    if (v.ok) return { ok: true, kind: 'token' };
    return {
      ok: false,
      status: 401,
      body: {
        ok: false,
        error: {
          code: 'INVALID_TOKEN',
          message: 'Invalid or expired token',
          retryable: false,
          detail: v.reason,
        },
      },
    };
  }
  if (opts.creds) {
    const credsKey = presentedCredsKey(req);
    if (credsKey) return { ok: true, kind: 'creds', key: credsKey };
  }
  if (isBrowserRequest(req)) {
    return {
      ok: false,
      status: 401,
      body: {
        ok: false,
        error: {
          code: 'API_KEY_NOT_ALLOWED_FROM_BROWSER',
          message: 'X-Api-Key cannot be used from a browser. Use X-Mcp-Token instead.',
          retryable: false,
        },
      },
    };
  }
  const apiKey = req.headers.get('X-Api-Key');
  if (constantTimeEqual(apiKey || '', env.API_KEY || '')) return { ok: true, kind: 'key' };
  return {
    ok: false,
    status: 401,
    body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', retryable: false } },
  };
}

function preflightHeaders(cors, requested) {
  const allowed = ['Content-Type', 'X-Mcp-Token', 'Accept'];
  let allowHeaders = allowed.join(', ');
  if (requested) {
    const requestedList = requested.split(',').map((h) => h.trim().toLowerCase());
    const filtered = requestedList
      .map((h) => allowed.find((a) => a.toLowerCase() === h))
      .filter(Boolean);
    if (filtered.length > 0) allowHeaders = filtered.join(', ');
  }
  return {
    ...cors,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': allowHeaders,
    'Access-Control-Max-Age': '600',
  };
}

async function handleMintToken(req, env) {
  if (!env.API_KEY) {
    return jsonResponse(500, {
      ok: false,
      error: { code: 'MISCONFIGURED', message: 'Worker misconfigured', retryable: false },
    });
  }
  const cors = corsFor(req);
  const origin = req.headers.get('Origin');
  if (!origin || !isTrustedOrigin(origin)) {
    return jsonResponse(
      403,
      { ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin not allowed', retryable: false } },
      cors,
    );
  }
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (isRateLimited(tokenRequestLog, ip, RATE_LIMIT_MAX_PER_IP)) {
    return jsonResponse(
      429,
      { ok: false, error: { code: 'RATE_LIMIT', message: 'Rate limit exceeded', retryable: true } },
      cors,
    );
  }
  const { token, exp } = await mintToken(env.API_KEY, TOKEN_TTL_SECONDS, TOKEN_SCOPE);
  return jsonResponse(200, { token, expiresAt: exp, scope: TOKEN_SCOPE }, cors);
}

// Map a BillingError onto this worker's { ok:false, error:{...} } shape.
function billingErrorResponse(err, cors = {}) {
  const status = err instanceof BillingError ? err.status : 503;
  const code = err instanceof BillingError ? err.code : 'billing_unavailable';
  const wireCode = {
    unauthorized: 'UNAUTHORIZED',
    forbidden: 'FORBIDDEN',
    insufficient_credits: 'INSUFFICIENT_CREDITS',
    billing_unavailable: 'BILLING_UNAVAILABLE',
  }[code] || 'BILLING_UNAVAILABLE';
  return jsonResponse(status, {
    ok: false,
    error: {
      code: wireCode,
      message: err instanceof BillingError ? err.detail : 'creds.im billing is unavailable — retry shortly.',
      retryable: status === 503,
      ...(err instanceof BillingError && err.extra && err.extra.available_micros !== undefined
        ? { available_micros: err.extra.available_micros }
        : {}),
    },
  }, cors);
}

/**
 * The token quantity an assist call commits: the response's total
 * tokens, else prompt+completion, else the 500-token fallback.
 * Nullish fields must not coerce — Number(null) is 0, which is finite
 * and would silently commit a zero-token charge.
 */
function assistTokenQuantity(body) {
  const usage = body && body.usage;
  if (!usage) return 500;
  const total = usage.totalTokens;
  if (total !== null && total !== undefined && Number.isFinite(Number(total))) {
    return Number(total);
  }
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (
    input !== null && input !== undefined &&
    output !== null && output !== undefined &&
    Number.isFinite(Number(input)) && Number.isFinite(Number(output))
  ) {
    return Number(input) + Number(output);
  }
  return 500;
}

async function handleAssist(req, env, opts = {}) {
  // CORS is offered only to the browser token path — creds keys get no ACAO.
  const credsAttempt = Boolean(presentedCredsKey(req));
  const cors = credsAttempt ? {} : corsFor(req);
  const auth = await authenticateRequest(req, env, opts);
  if (!auth.ok) return jsonResponse(auth.status, auth.body, cors);

  if (!env.OPENROUTER_API_KEY) {
    return jsonResponse(
      500,
      {
        ok: false,
        error: {
          code: 'MISCONFIGURED',
          message: 'OPENROUTER_API_KEY is not configured',
          retryable: false,
        },
      },
      cors,
    );
  }

  const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'unknown';
  if (isRateLimited(assistRequestLog, ip, RATE_LIMIT_MAX_PER_IP)) {
    return jsonResponse(
      429,
      {
        ok: false,
        error: { code: 'RATE_LIMIT', message: 'Rate limit exceeded', retryable: true },
      },
      cors,
      { 'Retry-After': String(RATE_LIMIT_WINDOW_SECONDS) },
    );
  }

  let raw;
  try {
    raw = await req.json();
  } catch (e) {
    return jsonResponse(
      400,
      {
        ok: false,
        error: { code: 'INVALID_JSON', message: 'Invalid JSON body', retryable: false, detail: e.message },
      },
      cors,
    );
  }

  const parsed = parseAssistRequest(raw);
  if (!parsed.ok) return jsonResponse(parsed.status, parsed.body, cors);

  let client;
  try {
    client = createChatClient(env);
  } catch (e) {
    return jsonResponse(
      500,
      {
        ok: false,
        error: { code: 'MISCONFIGURED', message: e.message, retryable: false },
      },
      cors,
    );
  }

  // Metered path: a creds_live_ key reserves its token estimate before
  // the work and settles it after. Token and operator callers never
  // touch BILLING.
  let hold = null;
  if (auth.kind === 'creds') {
    try {
      hold = await authorizeOp(env, auth.key, 'assist');
    } catch (e) {
      return billingErrorResponse(e, cors);
    }
  }

  try {
    const result = await runAssistPipeline(parsed.value, client);
    // Success is a 2xx body; anything else releases the hold.
    if (hold) {
      if (result.status >= 200 && result.status < 300) {
        const quantity = assistTokenQuantity(result.body);
        // settleOp retries an UNKNOWN commit outcome on the same
        // reservation (commits dedup on reservationId). Only a
        // definitive rejection releases the hold: on null the
        // reservation may have settled, and releasing could orphan a
        // real charge — it expires on its own TTL instead.
        const committed = await settleOp(env, hold, 'assist', quantity);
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
    return jsonResponse(result.status, result.body, cors);
  } catch (e) {
    if (hold) await releaseHold(env, hold);
    return jsonResponse(
      502,
      {
        ok: false,
        error: {
          code: 'ASSIST_FAILED',
          message: e.message || 'Assist pipeline failed',
          retryable: true,
        },
      },
      cors,
    );
  }
}

/**
 * Which public surface a request arrived on — same rule as the other
 * flatwrite workers: creds paths on flatwrite.creds.im, legacy paths
 * on *.flatwrite.md, both on dev hosts.
 */
function surfaceFor(url) {
  const host = url.hostname.toLowerCase();
  if (host === 'flatwrite.creds.im') return 'creds';
  if (host === 'assist.flatwrite.md' || host.endsWith('.flatwrite.md')) return 'legacy';
  return 'dev';
}

function methodNotAllowed() {
  return jsonResponse(405, {
    ok: false,
    error: { code: 'METHOD_NOT_ALLOWED', message: 'POST only', retryable: false },
  });
}

function notFound() {
  return jsonResponse(404, {
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Not Found', retryable: false },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const surface = surfaceFor(url);

    if (method === 'OPTIONS') {
      const cors = corsFor(req);
      const requested = req.headers.get('Access-Control-Request-Headers');
      return new Response(null, { status: 204, headers: preflightHeaders(cors, requested) });
    }

    const health = () =>
      jsonResponse(200, {
        ok: true,
        service: 'flatwrite-assist',
        llmConfigured: Boolean(env.OPENROUTER_API_KEY),
      });

    if (surface === 'creds') {
      if (url.pathname === '/v1/assist/token' && method === 'POST') {
        return handleMintToken(req, env);
      }
      if (url.pathname === '/v1/assist/health' && method === 'GET') {
        return health();
      }
      if (url.pathname === '/v1/assist' && method === 'POST') {
        return handleAssist(req, env, { creds: true });
      }
      return notFound();
    }

    if (surface === 'legacy') {
      if (url.pathname === '/health' && method === 'GET') {
        return health();
      }
      if (url.pathname === '/mcp-token' && method === 'POST') {
        return handleMintToken(req, env);
      }
      if ((url.pathname === '/assist' || url.pathname === '/' || url.pathname === '') && method === 'POST') {
        return handleAssist(req, env);
      }
      if (method !== 'POST' && (url.pathname === '/assist' || url.pathname === '/')) {
        return methodNotAllowed();
      }
      return notFound();
    }

    // Dev surface: both path families.
    if ((url.pathname === '/v1/assist/token' || url.pathname === '/mcp-token') && method === 'POST') {
      return handleMintToken(req, env);
    }
    if ((url.pathname === '/health' || url.pathname === '/v1/assist/health') && method === 'GET') {
      return health();
    }
    if (url.pathname === '/v1/assist' && method === 'POST') {
      return handleAssist(req, env, { creds: true });
    }
    if ((url.pathname === '/assist' || url.pathname === '/' || url.pathname === '') && method === 'POST') {
      return handleAssist(req, env);
    }
    if (method !== 'POST' && (url.pathname === '/assist' || url.pathname === '/v1/assist' || url.pathname === '/')) {
      return methodNotAllowed();
    }
    return notFound();
  },
};
