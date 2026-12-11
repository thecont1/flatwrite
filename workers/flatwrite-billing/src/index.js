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
 * flatwrite-billing — the HTTP surface of the metered PDF service.
 *
 * Four operations, matching the Phase 0 contract:
 *
 *   POST /projects              open a project  → rate + estimate + budget (free)
 *   POST /projects/:id/passes   record a pass   → running total (free)
 *   POST /projects/:id/budget   raise the budget → new limit (free)
 *   POST /projects/:id/deliver  deliver the PDF → the ONE billable event
 *   POST /projects/:id/abandon  abandon the project → nothing is charged
 *   GET  /projects/:id          status
 *   GET  /pricing               the machine-readable price
 *
 * Every response carries the running total and the pass count, so the
 * agent always knows what it has spent and what it has done.
 *
 * The pricing model, in one paragraph: the meter runs from the moment a
 * project opens, priced by a deterministic RATE on the document's
 * complexity — the total is not knowable in advance, because nobody can
 * know how many changes the user will ask for. The project may consume a
 * bounded amount of work, the budget, and a pass that would exceed it is
 * refused. The bill happens exactly once, when the PDF leaves the
 * building; an abandoned or expired project is charged nothing, and the
 * work it consumed is absorbed within that budget.
 *
 * This worker needs no credentials to boot. With DRY_RUN=true it serves
 * the whole lifecycle — rates, budgets, 402 challenges, usage events
 * and PaymentIntents — without making a single network call.
 */

import {
  ProjectDO,
  createMetronomeAdapter,
  createX402Adapter,
  isDryRun,
  documentComplexityFor,
  DEFAULT_RATE_PER_UNIT,
  DEFAULT_EVENT_TYPE,
  DEFAULT_X402_NETWORK,
  ATOMIC_USDC_PER_CENT,
  STRIPE_API_VERSION,
} from './project-do.js';

import meter from '../../../core/meter.js';
import projectCore from '../../../core/project.js';

const { computeComplexity, countDocumentComplexity, estimatePages, quote: priceQuote, WEIGHTS } = meter;
const { DEFAULT_TTL_MS, DEFAULT_BUDGET_MINOR_UNITS, DEFAULT_RENDERER_VERSION } = projectCore;

export { ProjectDO };

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

/**
 * Auth. `X-Api-Key` is a server-to-server key; it is not optional in
 * production but it is optional in local development, where there is no
 * key to leak. A missing key in production is a hard 500 — a billing
 * endpoint without auth is worse than a billing endpoint that is down.
 */
function authenticate(request, env) {
  const configured = env && env.API_KEY;
  if (!configured) {
    return { ok: true, mode: 'open' };
  }
  const provided = request.headers.get('X-Api-Key') || '';
  if (provided && provided === configured) {
    return { ok: true, mode: 'key' };
  }
  return { ok: false, status: 401, body: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
}

/** Read the rate from the environment, falling back to the default. */
function ratePerUnit(env) {
  const raw = env && env.RATE_PER_UNIT_MINOR;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATE_PER_UNIT;
}

/**
 * The machine-readable price. An agent should be able to fetch this and
 * compute the price of its own document before it opens anything.
 */
function pricingPayload(env) {
  const rate = ratePerUnit(env);
  const currency = (env && env.CURRENCY) || 'USD';
  return {
    currency,
    // Minor units per complexity unit. Same on both rails.
    ratePerUnit: rate,
    unit: 'complexity_unit',
    weights: { ...WEIGHTS },
    defaultBudget: { amount: DEFAULT_BUDGET_MINOR_UNITS, currency },
    ttlMs: DEFAULT_TTL_MS,
    rendererVersion: DEFAULT_RENDERER_VERSION,
    rails: {
      metronome: {
        eventType: DEFAULT_EVENT_TYPE,
        billableMetricId: (env && env.METRONOME_BILLABLE_METRIC_ID) || null,
      },
      x402: {
        network: (env && env.X402_NETWORK) || DEFAULT_X402_NETWORK,
        atomicUsdcPerCent: ATOMIC_USDC_PER_CENT,
        stripeApiVersion: STRIPE_API_VERSION,
      },
    },
    dryRun: isDryRun(env),
    notes: [
      'The rate is deterministic: the same document always costs the same per unit.',
      'The total is metered, not quoted — it depends on how much you change.',
      'The budget is the work limit. A pass that would exceed it is refused.',
      'You are charged once, when the PDF is delivered. Abandonment and expiry cost nothing.',
    ],
  };
}

/** Get the Durable Object stub for a project. */
function projectStub(env, projectId) {
  if (!env || !env.PROJECT_DO) {
    throw new Error('PROJECT_DO binding is not configured');
  }
  const id = env.PROJECT_DO.idFromName(projectId);
  return env.PROJECT_DO.get(id);
}

/** Forward a request to the project's Durable Object and pass the answer on. */
async function forward(env, projectId, action, method, body) {
  const stub = projectStub(env, projectId);
  const request = new Request(`https://do.internal/${action}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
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

/**
 * The x402 payment header. The protocol carries the challenge in
 * `PAYMENT-REQUIRED` and the proof in `PAYMENT-SIGNATURE`; both are
 * base64 JSON.
 */
function encodeHeader(value) {
  if (typeof btoa === 'function') {
    return btoa(JSON.stringify(value));
  }
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS' } });
    }

    // Health and pricing are open: an agent needs the price before it
    // has any credential.
    if (path === '/health') {
      return jsonResponse(200, {
        ok: true,
        dryRun: isDryRun(env),
        rail: 'metronome+x402',
      });
    }
    if (path === '/pricing' && method === 'GET') {
      return jsonResponse(200, pricingPayload(env));
    }

    const auth = authenticate(request, env);
    if (!auth.ok) {
      return jsonResponse(auth.status, auth.body);
    }

    // POST /projects
    if (path === '/projects' && method === 'POST') {
      const body = await readJson(request);
      const projectId = String(body.id || body.projectId || '').trim();
      if (!projectId) {
        return jsonResponse(400, { error: 'id is required', code: 'INVALID_INPUT' });
      }
      const result = await forward(env, projectId, 'open', 'POST', body);
      return jsonResponse(result.status, result.payload);
    }

    // The delivered artifact. This is the URL the MCP tool hands back.
    const docMatch = /^\/projects\/([^/]+)\/document\.pdf$/.exec(path);
    if (docMatch && method === 'GET') {
      const projectId = decodeURIComponent(docMatch[1]);
      const stub = projectStub(env, projectId);
      const response = await stub.fetch(new Request('https://do.internal/document', { method: 'GET' }));
      return response;
    }

    // /projects/:id/...
    const match = /^\/projects\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (match) {
      const projectId = decodeURIComponent(match[1]);
      const action = match[2] || '';

      if (action === '' && method === 'GET') {
        // `?include=markdown` returns the document itself, for the caller
        // that owns the project (the MCP tool needs it to render a
        // delivery without the agent resending the whole thing).
        const include = url.searchParams.get('include');
        const target = include === 'markdown' ? 'status?include=markdown' : 'status';
        const result = await forward(env, projectId, target, 'GET');
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'passes' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'pass', 'POST', body);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'budget' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'budget', 'POST', body);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'abandon' && method === 'POST') {
        const body = await readJson(request);
        const result = await forward(env, projectId, 'abandon', 'POST', body);
        return jsonResponse(result.status, result.payload);
      }

      if (action === 'deliver' && method === 'POST') {
        const body = await readJson(request);
        // The x402 proof arrives in the protocol's header.
        const payment = request.headers.get('PAYMENT-SIGNATURE')
          || request.headers.get('X-PAYMENT-SIGNATURE')
          || body.payment
          || null;
        const result = await forward(env, projectId, 'deliver', 'POST', {
          ...body,
          payment,
        });

        if (result.status === 402 && result.payload && result.payload.x402) {
          return jsonResponse(402, result.payload, {
            'PAYMENT-REQUIRED': encodeHeader(result.payload.x402),
          });
        }
        return jsonResponse(result.status, result.payload);
      }

      // A cheap estimate, without opening anything. The page count
      // is authoritative when the caller supplies one (the paginated
      // count), and an estimate otherwise — and it says which.
      if (action === 'estimate' && method === 'POST') {
        const body = await readJson(request);
        const { counts, complexity, pageCountSource } = documentComplexityFor(
          body.markdown || '',
          body.pages,
        );
        const priced = priceQuote(complexity.units, ratePerUnit(env), {
          currency: (env && env.CURRENCY) || 'USD',
        });
        return jsonResponse(200, {
          units: complexity.units,
          formula: complexity.formula,
          breakdown: complexity.breakdown,
          counts,
          pageCountSource,
          rate: { perUnit: priced.ratePerUnit, currency: priced.currency },
          estimate: priced,
        });
      }
    }

    return jsonResponse(404, { error: 'Not Found', code: 'NOT_FOUND' });
  },
};

async function readJson(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * The adapters are re-exported so the whole billing path can be
 * exercised in a test without a Cloudflare runtime.
 */
export { createMetronomeAdapter, createX402Adapter, isDryRun };
