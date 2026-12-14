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
 * flatwrite-deliver — the HTTP surface of the metered PDF service.
 *
 * Every route lives under /v1/projects* on flatwrite.creds.im and
 * requires a creds.im key (`Authorization: Bearer creds_live_…` or
 * `X-Api-Key: creds_live_…`):
 *
 *   POST /v1/projects              open a project  → rate + estimate + budget (free)
 *   POST /v1/projects/:id/passes   record a pass   → running total (free)
 *   POST /v1/projects/:id/budget   raise the budget → new limit (free)
 *   POST /v1/projects/:id/deliver  deliver the PDF → the ONE billable event
 *   POST /v1/projects/:id/abandon  abandon the project → nothing is charged
 *   POST /v1/projects/:id/estimate price a document → non-binding quote (free)
 *   GET  /v1/projects/:id          status
 *   GET  /v1/projects/:id/document.pdf  the delivered artifact (signed URL)
 *
 * The wallet is the shared creds.im prepaid balance: identify() binds
 * each project to the key's account, the rate card prices every quote,
 * and delivery authorizes → stores → commits against it. There is no
 * Stripe, no Metronome, no x402 and no per-service balance — billing
 * lives in creds-billing and money moves only through the BILLING
 * service binding.
 *
 * The pricing model, in one paragraph: the meter runs from the moment a
 * project opens, priced by a deterministic RATE on the document's
 * complexity — the total is not knowable in advance, because nobody can
 * know how many changes the user will ask for. The project may consume a
 * bounded amount of work, the budget, and a pass that would exceed it is
 * refused. The bill happens exactly once, when the PDF leaves the
 * building; an abandoned or expired project is charged nothing, and the
 * work it consumed is absorbed within that budget.
 */

import { ProjectDO, documentComplexityFor } from './project-do.js';

import meter from '../../../core/meter.js';
import projectCore from '../../../core/project.js';
import {
  presentedCredsKey,
  identifyKey,
  quoteOp,
  BillingError,
} from '../../creds-billing.js';

const { quoteMicros } = meter;
const { DEFAULT_TTL_MS, DEFAULT_BUDGET_MINOR_UNITS, DEFAULT_RENDERER_VERSION } = projectCore;

export { ProjectDO };

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

/** Decode a path segment, or null when the percent-encoding is malformed. */
function decodePathParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The secret that signs delivered-PDF download tokens. A dedicated
 * DOWNLOAD_TOKEN_SECRET wins; otherwise the API key itself signs, so
 * a deployment that already has a key needs no new secret to hand
 * buyers a working link.
 */
function downloadSecret(env) {
  return (env && (env.DOWNLOAD_TOKEN_SECRET || env.API_KEY)) || null;
}

async function signDownloadToken(projectId, expires, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${projectId}.${expires}`),
  );
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Bake a short-lived download token into an artifact URL, so the
 * buyer can open it in a browser. Without a signing secret the URL
 * stays key-gated. Returns the input unchanged when there is nothing
 * to sign with. */
async function signArtifactUrl(env, projectId, rawUrl) {
  if (!rawUrl) return rawUrl;
  const secret = downloadSecret(env);
  if (!secret) return rawUrl;
  const expires = Date.now() + 15 * 60 * 1000;
  const token = await signDownloadToken(projectId, expires, secret);
  const separator = rawUrl.includes('?') ? '&' : '?';
  return `${rawUrl}${separator}expires=${expires}&token=${token}`;
}

async function verifyDownloadToken(projectId, expires, token, secret) {
  if (!secret || !token || !expires) return false;
  const exp = Number(expires);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  if (!globalThis.crypto || !crypto.subtle) return false;
  const expected = await signDownloadToken(projectId, expires, secret);
  const provided = String(token).toLowerCase();
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Map a BillingError onto this worker's flat { error, code } shape —
 * the same vocabulary the Durable Object emits, so a caller cannot
 * tell which layer refused.
 */
function billingErrorResponse(err) {
  const status = err instanceof BillingError ? err.status : 503;
  const code = err instanceof BillingError ? err.code : 'billing_unavailable';
  const body = {
    error: err instanceof BillingError ? err.detail : 'creds.im billing is unavailable — retry shortly.',
    code: code === 'unauthorized' ? 'UNAUTHORIZED'
      : code === 'forbidden' ? 'FORBIDDEN'
      : code === 'insufficient_credits' ? 'INSUFFICIENT_CREDITS'
      : code === 'billing_unavailable' ? 'BILLING_UNAVAILABLE'
      : 'BILLING_ERROR',
  };
  if (err instanceof BillingError && err.extra && err.extra.available_micros !== undefined && err.extra.available_micros !== null) {
    body.available_micros = err.extra.available_micros;
  }
  return jsonResponse(status, body);
}

/**
 * Authenticate a /v1/projects* call. Every route on this worker
 * requires a creds.im key: identify() resolves the account the project
 * will be owned by (and proves the key is live) without charging.
 * Throws BillingError; returns { ok:false } only for a missing key.
 */
async function authenticateCreds(request, env) {
  const key = presentedCredsKey(request);
  if (!key) {
    return {
      ok: false,
      status: 401,
      body: {
        error: 'Unauthorized — a creds.im API key (creds_live_…) is required; get one at https://billing.creds.im',
        code: 'UNAUTHORIZED',
      },
    };
  }
  const identity = await identifyKey(env, key);
  return { ok: true, accountId: identity.accountId, key };
}

/** Get the Durable Object stub for a project. */
function projectStub(env, projectId) {
  if (!env || !env.PROJECT_DO) {
    throw new Error('PROJECT_DO binding is not configured');
  }
  const id = env.PROJECT_DO.idFromName(projectId);
  return env.PROJECT_DO.get(id);
}

/**
 * Forward a request to the project's Durable Object and pass the
 * answer on. `auth` carries the identified account and the caller's
 * raw creds key: the account binds ownership — forwarded BOTH in the
 * body and as a query parameter, so it survives an unparseable body —
 * and the key is what the delivery settles against.
 */
async function forward(env, projectId, action, method, body, auth) {
  const stub = projectStub(env, projectId);
  const sep = action.includes('?') ? '&' : '?';
  const query = auth && auth.accountId
    ? `${sep}accountId=${encodeURIComponent(auth.accountId)}`
    : '';
  // `now` and `ttlMs` exist only so tests can drive the DO directly.
  // They are not API inputs: the public boundary strips them rather
  // than letting a caller freeze, extend, or backdate project time.
  const publicBody = body === undefined ? undefined : { ...body };
  if (publicBody) {
    delete publicBody.now;
    delete publicBody.ttlMs;
  }
  // The forwarding fields ride the query string and a header, NOT the
  // JSON body: the DO applies the same 16 MiB cap the public edge does,
  // and inflating the body with trusted fields would make a payload
  // that passed the public cap fail the DO's. The client bytes cross
  // both hops unchanged. (The DO still accepts them in the body — tests
  // drive it directly — but the worker never sends them there.)
  const headers = { 'Content-Type': 'application/json' };
  if (auth && auth.key) headers['X-Billing-Key'] = auth.key;
  const request = new Request(`https://do.internal/${action}${query}`, {
    method,
    headers,
    body: publicBody === undefined ? undefined : JSON.stringify(publicBody),
  });
  const response = await stub.fetch(request);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { error: text };
  }
  return { status: response.status, payload };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS' } });
    }

    // Health is open: it discloses configuration, never data.
    if (path === '/health' && method === 'GET') {
      return jsonResponse(200, {
        ok: true,
        service: 'flatwrite-deliver',
        billing: env && env.BILLING ? 'bound' : 'unbound',
        pdfBucket: Boolean(env && env.PDF_BUCKET),
      });
    }

    // The delivered artifact. This is the URL the MCP tool hands back,
    // and a buyer opens it in a browser — no creds key there. So this
    // route sits before the key gate and authorizes by either a creds
    // key (ownership-checked) OR the expiring download token baked
    // into the delivery URL (signed with DOWNLOAD_TOKEN_SECRET or the
    // API key itself).
    const docMatch = /^\/v1\/projects\/([^/]+)\/document\.pdf$/.exec(path);
    if (docMatch && method === 'GET') {
      const projectId = decodePathParam(docMatch[1]);
      if (projectId === null) {
        return jsonResponse(400, { error: 'invalid project id encoding', code: 'INVALID_INPUT' });
      }
      const tokenOk = await verifyDownloadToken(
        projectId,
        url.searchParams.get('expires'),
        url.searchParams.get('token'),
        downloadSecret(env),
      );
      if (tokenOk) {
        const stub = projectStub(env, projectId);
        return stub.fetch(new Request('https://do.internal/document', { method: 'GET' }));
      }
      let auth;
      try {
        auth = await authenticateCreds(request, env);
      } catch (err) {
        if (err instanceof BillingError) return billingErrorResponse(err);
        throw err;
      }
      if (!auth.ok) {
        return jsonResponse(auth.status, auth.body);
      }
      const stub = projectStub(env, projectId);
      const response = await stub.fetch(new Request(
        `https://do.internal/document?accountId=${encodeURIComponent(auth.accountId)}`,
        { method: 'GET' },
      ));
      return response;
    }

    // Everything else under /v1/projects* requires a creds.im key.
    if (!path.startsWith('/v1/projects')) {
      return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
    }

    let auth;
    try {
      auth = await authenticateCreds(request, env);
    } catch (err) {
      if (err instanceof BillingError) return billingErrorResponse(err);
      throw err;
    }
    if (!auth.ok) {
      return jsonResponse(auth.status, auth.body);
    }

    // POST /v1/projects
    if (path === '/v1/projects' && method === 'POST') {
      const body = await readJson(request);
      const projectId = String(body.id || body.projectId || '').trim();
      if (!projectId) {
        return jsonResponse(400, { error: 'id is required', code: 'INVALID_INPUT' });
      }
      const result = await forward(env, projectId, 'open', 'POST', { ...body, id: projectId }, auth);
      return jsonResponse(result.status, result.payload);
    }

    // /v1/projects/:id/...
    const match = /^\/v1\/projects\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (match) {
      const projectId = decodePathParam(match[1]);
      if (projectId === null) {
        return jsonResponse(400, { error: 'invalid project id encoding', code: 'INVALID_INPUT' });
      }
      const action = match[2] || '';

      if (action === '' && method === 'GET') {
        // `?include=markdown` returns the document itself, for the caller
        // that owns the project (the MCP tool needs it to render a
        // delivery without the agent resending the whole thing). The
        // identified account rides along on every status read — the DO
        // enforces ownership on both variants; include only selects
        // the markdown field.
        const include = url.searchParams.get('include');
        const target = include === 'markdown' ? 'status?include=markdown' : 'status';
        const result = await forward(env, projectId, target, 'GET', undefined, auth);
        // A delivered project carries its settled artifact for recovery;
        // the URL gets the same short-lived download token a delivery
        // response would, so a caller whose delivery reply was lost can
        // still hand the buyer an openable link.
        if (result.status === 200 && result.payload && result.payload.artifact && result.payload.artifact.url) {
          result.payload.artifact.url = await signArtifactUrl(env, projectId, result.payload.artifact.url);
        }
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'passes' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'pass', 'POST', body, auth);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'budget' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'budget', 'POST', body, auth);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'abandon' && method === 'POST') {
        // Abandon takes no input, so an EMPTY body is valid — but a body
        // that fails to parse is not the same request. Silently treating
        // a truncated upload as the empty one would discard the markdown
        // and pending ledger behind a request the client never finished
        // sending; malformed JSON is a typed rejection instead.
        const raw = await readCappedText(request).catch(() => null);
        let body = {};
        if (raw === null) {
          return jsonResponse(400, { error: 'request body could not be read', code: 'INVALID_INPUT' });
        }
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
          } catch {
            return jsonResponse(400, { error: 'request body is not valid JSON', code: 'INVALID_INPUT' });
          }
        }
        const result = await forward(env, projectId, 'abandon', 'POST', body, auth);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'deliver' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'deliver', 'POST', body, auth);

        // Bake a short-lived download token into the artifact URL so
        // the buyer can open it in a browser (see the document route
        // above). Without a signing secret the URL stays key-gated.
        if (result.status === 200 && result.payload && result.payload.url) {
          result.payload.url = await signArtifactUrl(env, projectId, result.payload.url);
        }
        return jsonResponse(result.status, result.payload);
      }

      // A cheap estimate, without opening anything. The page count
      // is authoritative when the caller supplies one (the paginated
      // count), and an estimate otherwise — and it says which. The
      // price comes from the creds-billing rate card, never local math.
      if (action === 'estimate' && method === 'POST') {
        const body = await readJson(request);
        const { counts, complexity, pageCountSource } = documentComplexityFor(
          body.markdown || '',
          body.pages,
        );
        let microsPerUnit;
        try {
          microsPerUnit = await quoteOp(env, 'pdf_delivery', 1);
        } catch (err) {
          if (err instanceof BillingError) return billingErrorResponse(err);
          throw err;
        }
        const priced = quoteMicros(complexity.units, microsPerUnit, {
          currency: (env && env.CURRENCY) || 'USD',
        });
        return jsonResponse(200, {
          units: complexity.units,
          formula: complexity.formula,
          breakdown: complexity.breakdown,
          counts,
          pageCountSource,
          rate: { microsPerUnit: priced.microsPerUnit, currency: priced.currency },
          estimate: priced,
        });
      }
    }

    return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
  },
};

/* Bodies are capped while streaming (16 MB covers a base64 PDF with
 * room to spare); an over-cap body reads as empty so handlers answer
 * their typed 400s instead of buffering unbounded input. */
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

async function readCappedText(request) {
  if (!request || !request.body || typeof request.body.getReader !== 'function') {
    const text = await request.text();
    return text.length > MAX_JSON_BODY_BYTES ? null : text;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      try { await reader.cancel(); } catch { /* already closed */ }
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function readJson(request) {
  try {
    const text = await readCappedText(request);
    if (!text) return {};
    const parsed = JSON.parse(text);
    // JSON null/arrays/primitives parse fine and then throw on
    // property reads in dispatch. Treat them as an empty body so the
    // handlers return their typed 400s instead of a 500.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}
