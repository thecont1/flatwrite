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
 *   GET  /health            — liveness (legacy host)
 *   GET  /v1/assist/health  — liveness (creds.im host)
 *
 * Auth — every caller is metered or operator-held; there is no
 * anonymous/free path:
 *   creds_live_  — creds.im key (Bearer or X-Api-Key), metered via the
 *                  BILLING service binding on the /v1/* surface
 *   X-Api-Key    — long-lived operator key, rejected when Origin is present
 */

import { constantTimeEqual } from '../../../public/webmcp-shared.js';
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

const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_PER_IP = 10;
const assistRequestLog = new Map();

const TRUSTED_ORIGINS = new Set([
  'https://flatwrite.md',
  'https://www.flatwrite.md',
]);

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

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

function isTrustedOrigin(origin, devOrigins) {
  if (!origin) return false;
  if (TRUSTED_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.flatwrite\.md$/i.test(origin)) return true;
  if (devOrigins && devOrigins.includes(origin)) return true;
  return false;
}

function corsFor(req, devOrigins) {
  const origin = req.headers.get('Origin');
  if (!origin) return {};
  if (!isTrustedOrigin(origin, devOrigins)) return {};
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
 * Authenticate. Two paths on the creds.im surface, one on the legacy
 * flatwrite.md surface:
 *   - creds_live_ key (Bearer or X-Api-Key) — metered via BILLING;
 *     Origin is not policed for it (no ACAO is emitted anyway)
 *   - X-Api-Key — operator key, rejected when Origin is present
 * `opts.creds` enables the creds_live_ path (the /v1/* surface).
 */
async function authenticateRequest(req, env, opts = {}) {
  // Creds.im key first — metered and fully independent of the operator
  // key: the creds surface must not fail closed when a deployment
  // rotates API_KEY away, because it never uses it.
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
          message: 'X-Api-Key cannot be used from a browser.',
          retryable: false,
        },
      },
    };
  }
  // Both sides must be non-empty before comparing: an absent env key
  // means the operator credential does not exist on this deployment,
  // and constantTimeEqual must never see two empty strings.
  const apiKey = req.headers.get('X-Api-Key');
  if (apiKey && env.API_KEY && constantTimeEqual(apiKey, env.API_KEY)) return { ok: true, kind: 'key' };
  return {
    ok: false,
    status: 401,
    body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', retryable: false } },
  };
}

function preflightHeaders(cors, requested) {
  const allowed = ['Content-Type', 'Accept'];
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

async function handleAssist(req, env, devOrigins, opts = {}) {
  // CORS is offered only to non-creds callers — creds keys get no ACAO.
  const credsAttempt = Boolean(presentedCredsKey(req));
  const cors = credsAttempt ? {} : corsFor(req, devOrigins);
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

  /* The per-IP budget applies only to unmetered traffic. A creds call
   * pays for itself through the wallet — throttling it by connecting IP
   * is not just unnecessary, it is wrong behind the site's own proxy:
   * every proxied human shares the proxy's egress address, so one fixed
   * per-IP budget would silently become the whole site's budget. The
   * per-client ceiling for human traffic lives at the proxy instead
   * (api/agent-assist.js), keyed on the real client IP. Operator-key
   * traffic is unmetered, so it keeps the brake as defence in depth. */
  const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'unknown';
  if (auth.kind !== 'creds' && isRateLimited(assistRequestLog, ip, RATE_LIMIT_MAX_PER_IP)) {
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
    const devOrigins = parseDevOrigins(env.ALLOWED_DEV_ORIGINS);
    const surface = surfaceFor(url);

    if (method === 'OPTIONS') {
      const cors = corsFor(req, devOrigins);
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
      if (url.pathname === '/v1/assist/health' && method === 'GET') {
        return health();
      }
      if (url.pathname === '/v1/assist' && method === 'POST') {
        return handleAssist(req, env, devOrigins, { creds: true });
      }
      return notFound();
    }

    if (surface === 'legacy') {
      if (url.pathname === '/health' && method === 'GET') {
        return health();
      }
      if ((url.pathname === '/assist' || url.pathname === '/' || url.pathname === '') && method === 'POST') {
        return handleAssist(req, env, devOrigins);
      }
      if (method !== 'POST' && (url.pathname === '/assist' || url.pathname === '/')) {
        return methodNotAllowed();
      }
      return notFound();
    }

    // Dev surface: both path families.
    if ((url.pathname === '/health' || url.pathname === '/v1/assist/health') && method === 'GET') {
      return health();
    }
    if (url.pathname === '/v1/assist' && method === 'POST') {
      return handleAssist(req, env, devOrigins, { creds: true });
    }
    if ((url.pathname === '/assist' || url.pathname === '/' || url.pathname === '') && method === 'POST') {
      return handleAssist(req, env, devOrigins);
    }
    if (method !== 'POST' && (url.pathname === '/assist' || url.pathname === '/v1/assist' || url.pathname === '/')) {
      return methodNotAllowed();
    }
    return notFound();
  },
};
