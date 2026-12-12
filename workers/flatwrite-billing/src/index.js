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
 *   GET  /checkout/packs        the credit packs (open, like pricing)
 *   POST /checkout/credit-pack  a Stripe Checkout session for a pack
 *   POST /webhooks/stripe       Stripe webhook -> funds the credits
 *   GET  /customers/:id/credits the prepaid balance, grants and spends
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
  CustomerDO,
  createMetronomeAdapter,
  createX402Adapter,
  createStripeCheckoutAdapter,
  verifyStripeSignature,
  listCreditPacks,
  isDryRun,
  documentComplexityFor,
  DEFAULT_RATE_PER_UNIT,
  DEFAULT_X402_NETWORK,
  ATOMIC_USDC_PER_CENT,
  STRIPE_API_VERSION,
} from './project-do.js';

import meter from '../../../core/meter.js';
import projectCore from '../../../core/project.js';

const { computeComplexity, countDocumentComplexity, estimatePages, quote: priceQuote, WEIGHTS } = meter;
const { DEFAULT_TTL_MS, DEFAULT_BUDGET_MINOR_UNITS, DEFAULT_RENDERER_VERSION } = projectCore;

export { ProjectDO, CustomerDO };

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

/**
 * Auth. `X-Api-Key` is a server-to-server key. It is optional only in
 * dry-run (local development, where there is no key to leak) or when
 * the deployment explicitly opts in with ALLOW_OPEN_API=true. In live
 * mode with no key configured the protected routes fail closed with
 * 503: a billing endpoint without auth is worse than one that is down.
 * Public discovery (health, pricing, packs, webhook, landing pages)
 * is handled before this gate and stays available.
 */
async function sha256HexText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function authenticate(request, env) {
  const configured = env && env.API_KEY;
  if (!configured) {
    if (!isDryRun(env) && !(env && env.ALLOW_OPEN_API === 'true')) {
      return {
        ok: false,
        status: 503,
        body: { error: 'API_KEY is not configured', code: 'NOT_CONFIGURED' },
      };
    }
    return { ok: true, mode: 'open' };
  }
  const provided = request.headers.get('X-Api-Key') || '';
  if (provided && globalThis.crypto && crypto.subtle) {
    // Timing-safe: hash both sides, then compare digests in constant
    // time. `===` on the raw key leaks length and prefix timing.
    const [providedHash, configuredHash] = await Promise.all([
      sha256HexText(provided),
      sha256HexText(configured),
    ]);
    let diff = 0;
    for (let i = 0; i < providedHash.length; i++) {
      diff |= providedHash.charCodeAt(i) ^ configuredHash.charCodeAt(i);
    }
    if (diff === 0) {
      return { ok: true, mode: 'key' };
    }
  }
  return { ok: false, status: 401, body: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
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
    // Only configured rails are advertised: an unconfigured rail
    // (live x402 without a deposit address, live Metronome without a
    // token, live Checkout without a secret key) is not offered.
    rails: {
      ...(createMetronomeAdapter(env).available() ? {
        metronome: {
          eventType: createMetronomeAdapter(env).eventType(),
          billableMetricId: (env && env.METRONOME_BILLABLE_METRIC_ID) || null,
        },
      } : {}),
      ...(createX402Adapter(env).available() ? {
        x402: {
          network: (env && env.X402_NETWORK) || DEFAULT_X402_NETWORK,
          atomicUsdcPerCent: ATOMIC_USDC_PER_CENT,
          stripeApiVersion: STRIPE_API_VERSION,
        },
      } : {}),
      ...(createStripeCheckoutAdapter(env).available() ? {
        stripeCheckout: {
          product: 'checkout',
          packs: listCreditPacks(env),
          creditPackEndpoint: 'POST /checkout/credit-pack',
          webhookPath: '/webhooks/stripe',
          webhookEvent: 'checkout.session.completed',
          dryRun: isDryRun(env),
        },
      } : {}),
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

/** Get the Durable Object stub for a customer credits ledger. */
function customerStub(env, customerId) {
  if (!env || !env.CUSTOMER_DO) {
    throw new Error('CUSTOMER_DO binding is not configured');
  }
  const id = env.CUSTOMER_DO.idFromName(String(customerId));
  return env.CUSTOMER_DO.get(id);
}

/** Forward a request to a customer's credits DO and pass the answer on. */
async function forwardCustomer(env, customerId, action, method, body) {
  const stub = customerStub(env, customerId);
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

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The page Stripe redirects the buyer to after paying (or not). Landing
 * is navigation, not fulfilment: until the webhook confirms payment and
 * funds the ledger, this page claims nothing. */
function checkoutLandingResponse(kind, url) {
  const sessionId = escapeHtml(url.searchParams.get('session_id') || '');
  const confirming = 'We are confirming your payment with Stripe — your credits '
    + 'appear as soon as confirmation lands, usually within a second or two. '
    + 'There is nothing else to do here.';
  const body = kind === 'success'
    ? `<h1>Checkout complete</h1>${sessionId ? `<p>Checkout session <code>${sessionId}</code>.</p>` : ''}`
      + `<p>${confirming}</p>`
    : '<h1>Checkout cancelled</h1><p>No payment was taken and no credits were granted. '
      + 'You can start again whenever you are ready.</p>';
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">`
      + `<title>FlatWrite credits</title></head><body>${body}</body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

/**
 * The Stripe webhook. Stripe does not send our API key, so the
 * signature IS the auth — verify it over the raw body, then fund the
 * credits. Verification rules:
 * secret configured -> always verify, in both modes;
 * no secret -> refuse with 503, UNLESS the deployment explicitly opts
 * in with ALLOW_UNSIGNED_WEBHOOKS=true (an isolated local fixture
 * ledger only — never a persistent one, because credits granted by
 * unsigned notifications would otherwise survive into live mode).
 */
async function handleStripeWebhook(request, env) {
  const rawBody = await request.text();
  const secret = env && env.STRIPE_WEBHOOK_SECRET;
  let verified = false;

  if (secret) {
    const verdict = await verifyStripeSignature(
      rawBody,
      request.headers.get('Stripe-Signature'),
      secret,
    );
    if (!verdict.ok) {
      return jsonResponse(400, { error: verdict.error, code: 'INVALID_SIGNATURE' });
    }
    verified = true;
  } else if (!(env && env.ALLOW_UNSIGNED_WEBHOOKS === 'true')) {
    return jsonResponse(503, {
      error: 'STRIPE_WEBHOOK_SECRET is not configured',
      code: 'WEBHOOK_NOT_CONFIGURED',
    });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { error: 'webhook body is not JSON', code: 'INVALID_INPUT' });
  }

  if (!event || event.type !== 'checkout.session.completed') {
    return jsonResponse(200, {
      received: true,
      handled: false,
      reason: 'unhandled_event',
      eventType: (event && event.type) || null,
      verified,
    });
  }

  const session = (event.data && event.data.object) || {};
  // Funding requires an explicit `paid`. An absent status funds
  // nothing: a completed-session fixture that omits payment_status
  // must not mint credits.
  if (session.payment_status !== 'paid') {
    return jsonResponse(200, {
      received: true,
      handled: false,
      reason: 'payment_not_paid',
      paymentStatus: session.payment_status || null,
      verified,
    });
  }

  const customerId = String(
    session.client_reference_id
      || (session.metadata && session.metadata.customer_id)
      || '',
  ).trim();
  if (!customerId) {
    return jsonResponse(422, {
      error: 'checkout session carries no customer_id',
      code: 'MISSING_CUSTOMER_ID',
    });
  }

  const amountMinor = Math.round(Number(session.amount_total));
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    return jsonResponse(422, {
      error: 'checkout session carries no positive amount_total',
      code: 'INVALID_INPUT',
    });
  }

  // The paid amount must match a pack we actually sell. A validly
  // signed session for an unknown pack, or one whose amount_total
  // disagrees with that pack's price, funds nothing — signature
  // validity alone never mints credits at an arbitrary amount.
  // Custom-amount sessions ('custom') carry no catalogue price, so
  // for them the card-minimum/positive checks above are the catalogue.
  const packId = (session.metadata && session.metadata.pack_id) || null;
  const pack = listCreditPacks(env).find((p) => p.id === packId);
  if (!pack && packId !== 'custom') {
    return jsonResponse(200, {
      received: true,
      handled: false,
      reason: 'unknown_pack',
      packId,
      verified,
    });
  }
  if (pack && amountMinor !== pack.amountMinor) {
    return jsonResponse(200, {
      received: true,
      handled: false,
      reason: 'pack_amount_mismatch',
      packId,
      amountTotal: amountMinor,
      expectedAmountMinor: pack.amountMinor,
      verified,
    });
  }

  if (!env || !env.CUSTOMER_DO) {
    return jsonResponse(503, {
      error: 'CUSTOMER_DO binding is not configured',
      code: 'CUSTOMER_DO_NOT_CONFIGURED',
    });
  }

  const result = await forwardCustomer(env, customerId, 'fund', 'POST', {
    customerId,
    creditId: session.id,
    sessionId: session.id,
    paymentIntentId: session.payment_intent || null,
    stripeCustomerId: session.customer || null,
    packId: (session.metadata && session.metadata.pack_id) || null,
    amountMinor,
    currency: ((session.currency || (env && env.CURRENCY) || 'USD') + '').toUpperCase(),
    at: Number.isFinite(Number(event.created)) ? Number(event.created) * 1000 : undefined,
  });

  if (result.status !== 200) {
    return jsonResponse(result.status, result.payload);
  }

  return jsonResponse(200, {
    received: true,
    handled: true,
    verified,
    credited: Boolean(result.payload.credited),
    duplicate: Boolean(result.payload.duplicate),
    customer: result.payload.customer,
    sessionId: session.id || null,
  });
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
      const rails = [];
      if (createMetronomeAdapter(env).available()) rails.push('metronome');
      if (createX402Adapter(env).available()) rails.push('x402');
      if (createStripeCheckoutAdapter(env).available()) rails.push('stripe-checkout');
      return jsonResponse(200, {
        ok: true,
        dryRun: isDryRun(env),
        rails,
        rail: rails.join('+') || 'none',
        checkout: isDryRun(env)
          ? 'dry-run'
          : ((env && env.STRIPE_SECRET_KEY) ? 'live' : 'unconfigured'),
      });
    }
    if (path === '/pricing' && method === 'GET') {
      return jsonResponse(200, pricingPayload(env));
    }

    // The pack catalogue is pricing information, so it is open like
    // /pricing. Creating a session (below) is not.
    if (path === '/checkout/packs' && method === 'GET') {
      return jsonResponse(200, {
        packs: listCreditPacks(env),
        dryRun: isDryRun(env),
      });
    }

    // Where Stripe sends the buyer back. A browser redirect carries no
    // API key, so these pages are open and disclose nothing.
    if (path === '/checkout/success' && method === 'GET') {
      return checkoutLandingResponse('success', url);
    }
    if (path === '/checkout/cancel' && method === 'GET') {
      return checkoutLandingResponse('cancel', url);
    }

    // Stripe's webhook. The signature is the auth; see
    // handleStripeWebhook for the verification rules.
    if (path === '/webhooks/stripe' && method === 'POST') {
      return handleStripeWebhook(request, env);
    }

    // The delivered artifact. This is the URL the MCP tool hands back,
    // and a buyer opens it in a browser — no X-Api-Key there. So this
    // route sits before the key gate and authorizes by either the API
    // key OR the expiring download token baked into the delivery URL
    // (signed with DOWNLOAD_TOKEN_SECRET or the API key itself).
    const docMatch = /^\/projects\/([^/]+)\/document\.pdf$/.exec(path);
    if (docMatch && method === 'GET') {
      const projectId = decodePathParam(docMatch[1]);
      if (projectId === null) {
        return jsonResponse(400, { error: 'invalid project id encoding', code: 'INVALID_INPUT' });
      }
      const configuredKey = env && env.API_KEY;
      const keyOk = configuredKey
        ? request.headers.get('X-Api-Key') === configuredKey
        : (isDryRun(env) || (env && env.ALLOW_OPEN_API === 'true'));
      const tokenOk = await verifyDownloadToken(
        projectId,
        url.searchParams.get('expires'),
        url.searchParams.get('token'),
        downloadSecret(env),
      );
      if (!keyOk && !tokenOk) {
        return jsonResponse(
          configuredKey ? 401 : 503,
          configuredKey
            ? { error: 'Unauthorized', code: 'UNAUTHORIZED' }
            : { error: 'API_KEY is not configured', code: 'NOT_CONFIGURED' },
        );
      }
      const stub = projectStub(env, projectId);
      const response = await stub.fetch(new Request('https://do.internal/document', { method: 'GET' }));
      return response;
    }

    const auth = await authenticate(request, env);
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
      const result = await forward(env, projectId, 'open', 'POST', { ...body, id: projectId });
      return jsonResponse(result.status, result.payload);
    }

    // POST /checkout/credit-pack — a Stripe Checkout session for credits.
    if (path === '/checkout/credit-pack' && method === 'POST') {
      const body = await readJson(request);
      // Currency gate, before any session exists: a wallet already
      // denominated in another currency would record a paid session
      // in that currency yet credit nothing spendable (the ledger is
      // single-currency). Refuse the session instead of taking money
      // the balance cannot use. A configured binding whose status
      // cannot be read fails closed (503, retryable), matching the
      // funding-gate philosophy.
      const gateCustomerId = typeof body.customerId === 'string' ? body.customerId.trim() : '';
      if (gateCustomerId && env && env.CUSTOMER_DO) {
        const wallet = await forwardCustomer(
          env,
          gateCustomerId,
          `status?customerId=${encodeURIComponent(gateCustomerId)}`,
          'GET',
        );
        const walletCurrency = wallet.payload
          && wallet.payload.customer
          && wallet.payload.customer.currency;
        const configuredCurrency = String(env.CURRENCY || 'USD').toUpperCase();
        if (!walletCurrency) {
          return jsonResponse(503, {
            ok: false,
            error: 'wallet currency could not be verified; retry shortly',
            code: 'CREDITS_LOOKUP_FAILED',
          });
        }
        if (String(walletCurrency).toUpperCase() !== configuredCurrency) {
          return jsonResponse(409, {
            ok: false,
            error: `wallet for this customer is denominated in ${walletCurrency}, not ${configuredCurrency}; top up the ${configuredCurrency} wallet instead`,
            code: 'CURRENCY_MISMATCH',
          });
        }
      }
      const checkout = createStripeCheckoutAdapter(env);
      const result = await checkout.createSession({
        customerId: body.customerId,
        packId: body.packId,
        amountMinor: body.amountMinor,
        customerEmail: body.customerEmail,
        stripeCustomerId: body.stripeCustomerId,
        successUrl: body.successUrl,
        cancelUrl: body.cancelUrl,
        baseUrl: (env && env.PUBLIC_BASE_URL) || url.origin,
        idempotencyKey: body.idempotencyKey,
      });
      if (!result.ok) {
        const status = result.status
          || (result.error === 'STRIPE_SECRET_KEY is not configured' ? 503 : 400);
        return jsonResponse(status, {
          ok: false,
          error: result.error,
          code: status === 503 ? 'NOT_CONFIGURED' : 'INVALID_INPUT',
          ...(result.dryRun ? { request: result.request } : {}),
        });
      }
      return jsonResponse(200, {
        ok: true,
        dryRun: Boolean(result.dryRun),
        customerId: result.customerId,
        pack: result.pack,
        session: result.session,
        ...(result.dryRun ? { request: result.request } : {}),
      });
    }

    // GET /customers/:id/credits — the prepaid balance and its history.
    const creditsMatch = /^\/customers\/([^/]+)\/credits$/.exec(path);
    if (creditsMatch && method === 'GET') {
      const customerId = decodePathParam(creditsMatch[1]);
      if (customerId === null) {
        return jsonResponse(400, { error: 'invalid customer id encoding', code: 'INVALID_INPUT' });
      }
      if (!env || !env.CUSTOMER_DO) {
        return jsonResponse(503, {
          error: 'CUSTOMER_DO binding is not configured',
          code: 'CUSTOMER_DO_NOT_CONFIGURED',
        });
      }
      const result = await forwardCustomer(
        env,
        customerId,
        `status?customerId=${encodeURIComponent(customerId)}`,
        'GET',
      );
      return jsonResponse(result.status, result.payload);
    }

    // /projects/:id/...
    const match = /^\/projects\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (match) {
      const projectId = decodePathParam(match[1]);
      if (projectId === null) {
        return jsonResponse(400, { error: 'invalid project id encoding', code: 'INVALID_INPUT' });
      }
      const action = match[2] || '';

      if (action === '' && method === 'GET') {
        // `?include=markdown` returns the document itself, for the caller
        // that owns the project (the MCP tool needs it to render a
        // delivery without the agent resending the whole thing).
        const include = url.searchParams.get('include');
        const cid = url.searchParams.get('customerId');
        const target = include === 'markdown'
          ? `status?include=markdown${cid ? `&customerId=${encodeURIComponent(cid)}` : ''}`
          : 'status';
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
        // Bake a short-lived download token into the artifact URL so
        // the buyer can open it in a browser (see the document route
        // above). Without a signing secret the URL stays key-gated.
        if (result.status === 200 && result.payload && result.payload.url) {
          const secret = downloadSecret(env);
          if (secret) {
            const expires = Date.now() + 15 * 60 * 1000;
            const token = await signDownloadToken(projectId, expires, secret);
            const separator = result.payload.url.includes('?') ? '&' : '?';
            result.payload.url = `${result.payload.url}${separator}expires=${expires}&token=${token}`;
          }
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

/**
 * The adapters are re-exported so the whole billing path can be
 * exercised in a test without a Cloudflare runtime.
 */
export {
  createMetronomeAdapter,
  createX402Adapter,
  createStripeCheckoutAdapter,
  verifyStripeSignature,
  isDryRun,
};
