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
 * flatwrite-billing — one Durable Object per project, plus the two
 * billing rails.
 *
 * Why a Durable Object and not KV or D1:
 *
 *   - ONE WRITER PER PROJECT. The ledger is read-modify-write: a pass
 *     adds to the running total, a delivery converts the pending ledger
 *     into exactly one billable event. With KV that read-modify-write is
 *     a race. With a Durable Object the object IS the project, so the
 *     concurrency is impossible rather than merely unlikely.
 *   - The DO ALARM is the TTL. Cloudflare guarantees a single alarm
 *     fires once; expiry is a state transition, not a cron sweep.
 *   - R2 holds the delivered bytes. The object is deleted when the
 *     project is abandoned, expired, or its retention window closes.
 *
 * The rules of the ledger live in core/project.js as pure functions.
 * This file is the storage, the single writer, and the two rails. It
 * does not decide what a project costs — core/meter.js does, and the
 * agent can run the same calculation itself.
 *
 * DRY RUN: with DRY_RUN=true (or with no credentials configured) the
 * worker boots, serves the whole lifecycle and produces every artefact
 * — rates, budgets, 402 challenges, usage events, PaymentIntents —
 * without making a single network call. The live paths are the same
 * code with the network calls uncommented.
 */

import projectCore from '../../../core/project.js';
import meter from '../../../core/meter.js';

const {
  openProject,
  recordPass,
  raiseBudget,
  deliverProject,
  abandonProject,
  expireProject,
  isExpired,
  pendingUsage,
  getBillableEvent,
  ProjectError,
  STATES,
  DEFAULT_BUDGET_MINOR_UNITS,
} = projectCore;

const {
  computeComplexity,
  countDocumentComplexity,
  estimatePages,
  quote: priceQuote,
  WEIGHTS,
} = meter;

/** Storage keys. */
const KEY_PROJECT = 'project';
const KEY_OUTBOX = 'outbox';
const KEY_PDF = 'pdf';

/** Default price: minor units (cents) per complexity unit. */
const DEFAULT_RATE_PER_UNIT = 2;

/** Default Metronome event type. */
const DEFAULT_EVENT_TYPE = 'flatwrite_pdf_delivery';

/** Metronome's default API host. */
const DEFAULT_METRONOME_BASE_URL = 'https://api.metronome.com';

/** x402 facilitator (Coinbase CDP on mainnet; this host is unauthenticated). */
const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator';

/** Base mainnet, in CAIP-2 form. */
const DEFAULT_X402_NETWORK = 'eip155:8453';

/** USDC on Base has 6 decimals; 1 cent = 0.01 USDC = 10000 atomic units. */
const ATOMIC_USDC_PER_CENT = 10000;

/** Stripe's preview API version — required for crypto PaymentIntents. */
const STRIPE_API_VERSION = '2026-05-27.preview';

/**
 * Is this a dry run? A dry run produces every artefact without touching
 * the network, so the whole lifecycle can be exercised with no
 * credentials, no Metronome workspace and no Stripe account.
 *
 * It FAILS SAFE: unless DRY_RUN is explicitly set to "false", this is a
 * dry run. A billing worker that is misconfigured should not move money.
 */
export function isDryRun(env) {
  const flag = String((env && env.DRY_RUN) ?? '').trim().toLowerCase();
  if (flag === '') return true;
  return flag !== 'false' && flag !== '0' && flag !== 'no';
}

/* ── Stripe Checkout: the card rail for buying credits ──────────────── */

/**
 * Credit packs, sold at the SAME rate the meter charges (2 minor units
 * per complexity unit by default): $5 = 250 units, $20 = 1000, $50 =
 * 2500. The pack is a prepaid balance; the meter still prices every
 * delivery, and a delivery still bills exactly once.
 */
const CREDIT_PACKS = [
  { id: 'starter', label: 'Starter', amountMinor: 500 },
  { id: 'growth', label: 'Growth', amountMinor: 2000 },
  { id: 'scale', label: 'Scale', amountMinor: 5000 },
];

/** Stripe cards have a $0.50 floor; a credit pack below it cannot be bought by card. */
const MIN_CREDIT_PACK_MINOR = 50;

function ratePerUnitMinor(config) {
  const n = Number(config && config.RATE_PER_UNIT_MINOR);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATE_PER_UNIT;
}

/** The packs, priced at this deployment's rate. Public pricing information. */
export function listCreditPacks(env) {
  const config = env || {};
  const rate = ratePerUnitMinor(config);
  const currency = config.CURRENCY || 'USD';
  return CREDIT_PACKS.map((pack) => ({
    ...pack,
    currency,
    ratePerUnitMinor: rate,
    unitsAtRate: rate > 0 ? Math.floor(pack.amountMinor / rate) : null,
  }));
}

/**
 * Resolve a requested pack: a named pack, or a custom amount. A custom
 * amount is still a pack — the caller names the price, the meter keeps
 * the rate.
 */
export function resolveCreditPack(input) {
  const opts = input || {};
  if (opts.packId) {
    const pack = CREDIT_PACKS.find((p) => p.id === String(opts.packId));
    if (!pack) {
      return {
        error: `unknown pack "${opts.packId}" (expected one of: ${CREDIT_PACKS.map((p) => p.id).join(', ')})`,
      };
    }
    return { pack: { ...pack } };
  }
  const amount = Number(opts.amountMinor);
  if (opts.amountMinor === undefined) {
    // No pack named and no amount given: the Starter pack is the default buy.
    return { pack: { ...CREDIT_PACKS[0] } };
  }
  if (!Number.isFinite(amount)) return { error: 'amountMinor must be a number' };
  const amountMinor = Math.round(amount);
  if (amountMinor < MIN_CREDIT_PACK_MINOR) {
    return { error: `amountMinor must be at least ${MIN_CREDIT_PACK_MINOR} (card minimum)` };
  }
  return { pack: { id: 'custom', label: 'Custom', amountMinor } };
}

function randomId() {
  try {
    return crypto.randomUUID().replace(/-/g, '');
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * The Stripe Checkout adapter — how a customer buys credits with a card.
 *
 * Inline `price_data` on purpose: no dashboard Product/Price objects are
 * needed to take the first payment, which is what a sandbox demo needs.
 * `client_reference_id` and `metadata.customer_id` carry OUR customer
 * id onto the session, so the webhook can credit the right account
 * without trusting anything the buyer typed into the page.
 */
export function createStripeCheckoutAdapter(env) {
  const config = env || {};

  return {
    name: 'stripe-checkout',

    available() {
      return isDryRun(config) || Boolean(config.STRIPE_SECRET_KEY);
    },

    packs() {
      return listCreditPacks(config);
    },

    buildSessionForm(options) {
      const opts = options || {};
      const pack = opts.pack;
      const currency = String(opts.currency || config.CURRENCY || 'USD').toLowerCase();
      const rate = ratePerUnitMinor(config);
      const units = rate > 0 ? Math.floor(pack.amountMinor / rate) : 0;

      const form = new URLSearchParams();
      form.set('mode', 'payment');
      // Cards only: this is the rail the showcase runs on, and a card
      // needs no non-card payment method configuration.
      form.set('payment_method_types[]', 'card');
      form.set('success_url', opts.successUrl);
      form.set('cancel_url', opts.cancelUrl);
      form.set('client_reference_id', String(opts.customerId));
      form.set('line_items[0][quantity]', '1');
      form.set('line_items[0][price_data][currency]', currency);
      form.set('line_items[0][price_data][unit_amount]', String(pack.amountMinor));
      form.set(
        'line_items[0][price_data][product_data][name]',
        `FlatWrite credits — ${pack.label} pack`,
      );
      form.set(
        'line_items[0][price_data][product_data][description]',
        `${units} complexity units at ${rate}c per unit. Iterate freely; you are charged once, when the PDF is delivered.`,
      );
      form.set('metadata[customer_id]', String(opts.customerId));
      form.set('metadata[pack_id]', String(pack.id));
      form.set('metadata[amount_minor]', String(pack.amountMinor));
      form.set('metadata[currency]', currency.toUpperCase());
      if (opts.stripeCustomerId) form.set('customer', String(opts.stripeCustomerId));
      else if (opts.customerEmail) form.set('customer_email', String(opts.customerEmail));
      return form;
    },

    /**
     * Create a Checkout session for a credit pack.
     * @returns {Promise<{ok:boolean, dryRun?:boolean, status?:number, pack?:object,
     *   customerId?:string, session?:object, request?:object, error?:string}>}
     */
    async createSession(options) {
      const opts = options || {};
      const customerId = String(opts.customerId || '').trim();
      if (!customerId) return { ok: false, error: 'customerId is required' };

      const resolved = resolveCreditPack(opts);
      if (resolved.error) return { ok: false, error: resolved.error };
      const pack = resolved.pack;

      const currency = opts.currency || config.CURRENCY || 'USD';
      const rate = ratePerUnitMinor(config);
      const packInfo = {
        ...pack,
        currency,
        ratePerUnitMinor: rate,
        unitsAtRate: rate > 0 ? Math.floor(pack.amountMinor / rate) : null,
      };

      const base = String(opts.baseUrl || config.PUBLIC_BASE_URL || 'http://127.0.0.1:8789')
        .replace(/\/+$/, '');
      const successUrl = opts.successUrl
        || config.STRIPE_CHECKOUT_SUCCESS_URL
        || `${base}/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = opts.cancelUrl
        || config.STRIPE_CHECKOUT_CANCEL_URL
        || `${base}/checkout/cancel`;

      const form = this.buildSessionForm({
        customerId,
        pack,
        currency,
        successUrl,
        cancelUrl,
        customerEmail: opts.customerEmail,
        stripeCustomerId: opts.stripeCustomerId,
      });

      const request = {
        url: 'https://api.stripe.com/v1/checkout/sessions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': opts.idempotencyKey || `fw_checkout_${randomId()}`,
        },
        body: form.toString(),
      };

      if (isDryRun(config)) {
        const id = `cs_test_dryrun_${randomId()}`;
        return {
          ok: true,
          dryRun: true,
          pack: packInfo,
          customerId,
          session: {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: 'open',
            paymentStatus: 'unpaid',
          },
          request,
        };
      }

      if (!config.STRIPE_SECRET_KEY) {
        return { ok: false, error: 'STRIPE_SECRET_KEY is not configured' };
      }

      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: {
            ...request.headers,
            Authorization: `Bearer ${config.STRIPE_SECRET_KEY}`,
          },
          body: request.body,
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            error: (payload && payload.error && payload.error.message) || 'stripe error',
            request,
          };
        }
        return {
          ok: true,
          pack: packInfo,
          customerId,
          session: {
            id: payload.id,
            url: payload.url,
            status: payload.status,
            paymentStatus: payload.payment_status,
          },
        };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
  };
}

/**
 * Verify a Stripe webhook signature (HMAC-SHA256 over
 * `${timestamp}.${rawBody}`, the `Stripe-Signature` header scheme).
 * WebCrypto, so this runs unchanged in Workers and in Bun/Node tests.
 * Any matching `v1` signature passes; timestamps outside the tolerance
 * window are rejected so a captured payload cannot be replayed later.
 */
export async function verifyStripeSignature(rawBody, signatureHeader, secret, options) {
  const opts = options || {};
  const tolerance = Number.isFinite(Number(opts.toleranceSeconds))
    ? Number(opts.toleranceSeconds) : 300;
  const now = Number.isFinite(Number(opts.nowSeconds))
    ? Number(opts.nowSeconds) : Math.floor(Date.now() / 1000);

  if (!secret) return { ok: false, error: 'webhook secret is not configured' };

  let timestamp = '';
  const signatures = [];
  for (const part of String(signatureHeader || '').split(',')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = value;
    if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !signatures.length) {
    return { ok: false, error: 'missing stripe signature' };
  }

  const t = Number(timestamp);
  if (!Number.isFinite(t)) return { ok: false, error: 'invalid stripe signature timestamp' };
  if (Math.abs(now - t) > tolerance) {
    return { ok: false, error: 'stripe signature timestamp outside tolerance' };
  }
  if (!globalThis.crypto || !crypto.subtle) {
    return { ok: false, error: 'WebCrypto is not available' };
  }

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
    new TextEncoder().encode(`${timestamp}.${rawBody}`),
  );
  const expected = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const ok = signatures.some((s) => timingSafeEqualHex(s.toLowerCase(), expected));
  return ok ? { ok: true, timestamp: t } : { ok: false, error: 'stripe signature mismatch' };
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ── rail adapters ────────────────────────────────────────────────────── */

/**
 * The Metronome adapter — account holders.
 *
 * Metronome separates metering (usage events) from rating (the contract
 * and its rate card). We send exactly ONE usage event per delivered
 * project; the aggregation is Metronome's job. We never send per-pass
 * events and try to void them later — the pending ledger here is the
 * source of truth.
 *
 * The event's `transaction_id` is the billable event id, which makes
 * ingest idempotent: a retried delivery cannot double-bill.
 */
export function createMetronomeAdapter(env) {
  const config = env || {};

  return {
    name: 'metronome',

    /** Is this rail usable? */
    available() {
      return isDryRun(config) || Boolean(config.METRONOME_API_TOKEN);
    },

    /** The billable metric that sums complexity units. */
    billableMetricId() {
      return config.METRONOME_BILLABLE_METRIC_ID || null;
    },

    /** The event type the billable metric filters on. */
    eventType() {
      return config.METRONOME_EVENT_TYPE || DEFAULT_EVENT_TYPE;
    },

    /**
     * Resolve our customer id to the ids Metronome needs: the customer
     * (a Metronome UUID or an ingest alias) and, for reporting, the
     * contract the usage lands on.
     *
     * `METRONOME_CUSTOMERS` is a JSON map, for example:
     *   {"acct_42": {"metronomeCustomerId":"uuid-or-alias",
     *                 "contractId":"uuid"}}
     */
    resolveCustomer(customerId) {
      let mapping = {};
      try {
        mapping = JSON.parse(config.METRONOME_CUSTOMERS || '{}');
      } catch {
        mapping = {};
      }
      const entry = mapping && mapping[customerId] ? mapping[customerId] : {};
      return {
        metronomeCustomerId: entry.metronomeCustomerId || customerId,
        contractId: entry.contractId || null,
      };
    },

    /** The usage-event payload for a billable event. */
    buildUsageEvent(event, context) {
      const resolved = this.resolveCustomer(event.customerId);
      return {
        transaction_id: event.eventId,
        timestamp: new Date(event.occurredAt).toISOString(),
        customer_id: resolved.metronomeCustomerId,
        event_type: this.eventType(),
        properties: {
          // The billable metric sums this property. It is the SAME
          // complexity unit the quote was made in — one unit price on
          // both rails.
          units: String(event.units),
          amount_minor: String(event.amount),
          currency: context && context.currency ? context.currency : 'USD',
          project_id: event.projectId,
          renderer_version: (context && context.rendererVersion) || '',
          rail: 'metronome',
          contract_id: resolved.contractId || '',
        },
      };
    },

    /**
     * Ingest one usage event. Idempotent on `transaction_id`.
     * @returns {Promise<{ok: boolean, dryRun?: boolean, status?: number, request?: object, error?: string}>}
     */
    async ingestUsageEvent(event, context) {
      const usage = [this.buildUsageEvent(event, context || {})];
      const url = `${config.METRONOME_BASE_URL || DEFAULT_METRONOME_BASE_URL}/v1/ingest`;

      if (isDryRun(config)) {
        return {
          ok: true,
          dryRun: true,
          request: {
            url,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: usage,
          },
        };
      }

      if (!config.METRONOME_API_TOKEN) {
        return { ok: false, error: 'METRONOME_API_TOKEN is not configured' };
      }

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.METRONOME_API_TOKEN}`,
          },
          body: JSON.stringify(usage),
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          return { ok: false, status: response.status, error: detail.slice(0, 500) };
        }
        return { ok: true, status: response.status };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
  };
}

/**
 * The Stripe x402 adapter — anonymous agents.
 *
 * The agent asks for the PDF, gets a 402 with the price and a Stripe
 * deposit address, pays USDC on Base, and retries with the payment
 * proof. The facilitator settles on-chain; we then record the
 * transaction as a Stripe PaymentIntent in `transaction_verification`
 * mode, idempotent on the transaction hash.
 *
 * No x402 SDK is vendored here on purpose — this Worker ships with no
 * runtime dependencies. The wire format is plain JSON over HTTP; see
 * the README for the SDK path that replaces these two calls in
 * production.
 */
export function createX402Adapter(env) {
  const config = env || {};

  return {
    name: 'x402',

    available() {
      return isDryRun(config) || Boolean(config.X402_DEPOSIT_ADDRESS);
    },

    /** CAIP-2 network id. */
    network() {
      return config.X402_NETWORK || DEFAULT_X402_NETWORK;
    },

    /**
     * Build the 402 challenge. The price travels with the challenge, so
     * the agent always knows what it is paying for before it pays.
     */
    buildChallenge(event, context) {
      const ctx = context || {};
      const atomic = Math.round(event.amount) * ATOMIC_USDC_PER_CENT;
      const baseUrl = (config.X402_RESOURCE_BASE_URL || 'https://billing.flatwrite.md')
        .replace(/\/+$/, '');

      return {
        x402Version: 1,
        error: 'payment required',
        accepts: [{
          scheme: 'exact',
          network: this.network(),
          // Atomic USDC (6 decimals). 1 cent = 0.01 USDC = 10000 atomic.
          maxAmountRequired: String(atomic),
          resource: `${baseUrl}/projects/${encodeURIComponent(event.projectId)}/document.pdf`,
          description: 'FlatWrite PDF delivery',
          mimeType: 'application/pdf',
          payTo: config.X402_DEPOSIT_ADDRESS || null,
          maxTimeoutSeconds: 60,
          extra: {
            name: 'USDC',
            version: '2',
            // The billable event id — the same id the ledger uses, so a
            // payment can be tied back to exactly one project.
            eventId: event.eventId,
            amountMinor: event.amount,
            currency: ctx.currency || 'USD',
            units: event.units,
          },
        }],
      };
    },

    /**
     * Verify and settle a payment with the facilitator.
     * @param {object} options
     * @param {string} options.paymentHeader - the raw x402 payment header
     * @param {object} options.requirements    - the challenge we issued
     */
    async settle(options) {
      const opts = options || {};
      const facilitator = config.X402_FACILITATOR_URL || DEFAULT_FACILITATOR_URL;

      if (isDryRun(config)) {
        return {
          ok: true,
          dryRun: true,
          transaction: `dryrun_${opts.paymentHeader ? 'tx' : 'tx'}`,
          facilitator: `${facilitator}/settle`,
        };
      }

      if (!opts.paymentHeader) {
        return { ok: false, error: 'missing payment proof' };
      }

      let payload;
      try {
        payload = JSON.parse(atobSafe(opts.paymentHeader));
      } catch {
        return { ok: false, error: 'payment proof is not valid base64 JSON' };
      }

      const body = {
        x402Version: 1,
        paymentPayload: payload,
        paymentRequirements: opts.requirements,
      };

      try {
        const response = await fetch(`${facilitator}/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(config.CDP_API_KEY_ID && config.CDP_API_KEY_SECRET
              ? { 'CDP-API-Key-Id': config.CDP_API_KEY_ID }
              : {}),
          },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          return { ok: false, status: response.status, error: detail.slice(0, 500) };
        }
        const result = await response.json().catch(() => ({}));
        if (result && result.success === false) {
          return { ok: false, error: 'facilitator reported settlement failure', result };
        }
        // Affirmative settlement only: a 2xx with an unparseable or
        // transaction-less body is NOT a payment. Without a transaction
        // id there is nothing to record and nothing to trust — fail
        // here rather than delivering against a shrug.
        const transaction = result && (result.transaction || result.txHash);
        if (!transaction) {
          return {
            ok: false,
            error: 'facilitator did not confirm settlement with a transaction id',
            result,
          };
        }
        return {
          ok: true,
          transaction,
          result,
        };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },

    /**
     * Record a settled on-chain transaction as a Stripe PaymentIntent in
     * `transaction_verification` mode. The transaction hash is the
     * idempotency key, so a retried settle cannot double-record.
     */
    async recordPaymentIntent(options) {
      const opts = options || {};
      const amount = Math.round(opts.amount || 0);
      const transactionHash = opts.transactionHash || null;

      // Under $0.01 there is nothing to record — Stripe's own sample
      // skips sub-cent amounts, and x402's floor is 0.01 USDC anyway.
      if (amount < 1 || !transactionHash) {
        return { ok: false, error: 'nothing to record (amount < 1 cent or no transaction hash)' };
      }

      const form = new URLSearchParams();
      form.set('amount', String(amount));
      form.set('currency', (opts.currency || 'USD').toLowerCase());
      form.set('confirm', 'true');
      form.set('payment_method_data[type]', 'crypto');
      form.set('allowed_payment_method_types[]', 'crypto');
      form.set('payment_method_options[crypto][mode]', 'transaction_verification');
      form.set('payment_method_options[crypto][transaction_verification_options][network]', 'base');
      form.set('payment_method_options[crypto][transaction_verification_options][transaction_hash]', transactionHash);

      const request = {
        url: 'https://api.stripe.com/v1/payment_intents',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Stripe-Version': STRIPE_API_VERSION,
          'Idempotency-Key': transactionHash,
        },
        body: form.toString(),
      };

      if (isDryRun(config)) {
        return { ok: true, dryRun: true, request };
      }

      if (!config.STRIPE_SECRET_KEY) {
        return { ok: false, error: 'STRIPE_SECRET_KEY is not configured' };
      }

      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: {
            ...request.headers,
            Authorization: `Bearer ${config.STRIPE_SECRET_KEY}`,
          },
          body: request.body,
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            error: (payload && payload.error && payload.error.message) || 'stripe error',
          };
        }
        return { ok: true, paymentIntentId: payload.id, status: response.status };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
  };
}

/** base64 that never throws on bad input. */
function atobSafe(value) {
  const raw = String(value || '');
  if (typeof atob === 'function') {
    try {
      return atob(raw);
    } catch {
      return '';
    }
  }
  // Node/Bun fallback.
  try {
    return Buffer.from(raw, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/* ── the Durable Object ───────────────────────────────────────────────── */

/**
 * The complexity of a document, and where its page count came from.
 *
 * The page count MUST be the paginated count when the caller has one — a
 * word-count estimate is a fallback for a preview, and the source is
 * reported so a quote never quietly guesses. A quote that guesses the
 * page count cannot price a lengthy document honestly.
 *
 * @param {string} markdown
 * @param {number} [pages] the authoritative, paginated page count
 */
function documentComplexityFor(markdown, pages) {
  const counts = countDocumentComplexity(markdown);
  const authoritative = Number(pages);
  // Only a positive INTEGER is an authoritative page count. A fraction
  // like 0.5 used to floor to a reported-as-paginated 0; invalid counts
  // fall back to the estimate and say so.
  const pageCountSource = Number.isInteger(authoritative) && authoritative > 0
    ? 'paginated'
    : 'estimated';
  if (pageCountSource === 'paginated') {
    counts.pages = authoritative;
  }
  return { counts, complexity: computeComplexity(counts), pageCountSource };
}

/**
 * One Durable Object per project. The object id is the project id, so
 * there is exactly one writer for a project's ledger.
 */
export class ProjectDO {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    // Mutations are serialized through this queue. Cloudflare's input
    // gates do not serialize awaits on external I/O (settlement, R2,
    // Metronome), so without this an in-flight delivery can overwrite
    // a concurrent abandonment (and vice versa) with a stale snapshot.
    // In the local stand-in there are no gates at all. One instance
    // serves one project, so an in-object queue is the whole lock.
    this._queue = Promise.resolve();
  }

  /** Run `fn` after every previously queued mutation has settled. */
  _serialized(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Delivered-PDF retention: purge bytes (and markdown) after this long. */
  retentionMs() {
    const n = Number(this.env.PDF_RETENTION_MS);
    return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
  }

  /** Backoff before the next outbox retry, from the entry's attempt count. */
  retryDelayMs(entry) {
    const attempts = Math.max(0, Number(entry && entry.attempts) || 0);
    return Math.min(60000 * (2 ** attempts), 15 * 60 * 1000);
  }

  /** Earliest time a pending outbox entry should be retried, or null. */
  pendingRetryAt(outbox) {
    let earliest = null;
    for (const entry of outbox || []) {
      if (entry.recorded) continue;
      if (entry.rail !== 'metronome' && entry.rail !== 'credits') continue;
      const at = Date.now() + this.retryDelayMs(entry);
      earliest = earliest === null ? at : Math.min(earliest, at);
    }
    return earliest;
  }

  /**
   * Arm the single DO alarm at the earliest moment anything is due:
   * project expiry (OPEN), delivered-PDF retention (DELIVERED), a
   * pending outbox retry, or a failed PDF cleanup on a terminal
   * project. One alarm slot, several deadlines — always the minimum.
   */
  async scheduleNextAlarm(project) {
    const candidates = [];
    const now = Date.now();
    if (project.state === STATES.OPEN) {
      candidates.push(Number(project.expiresAt));
    }
    if (project.state === STATES.DELIVERED && project.deliveredAt) {
      // Only arm retention while there is something to purge; after
      // the purge the deadline is in the past and would loop forever.
      if (project.markdown || (await this.state.storage.get(KEY_PDF))) {
        candidates.push(Number(project.deliveredAt) + this.retentionMs());
      }
    }
    const retryAt = this.pendingRetryAt(await this.loadOutbox());
    if (retryAt !== null) candidates.push(retryAt);
    if (
      (project.state === STATES.ABANDONED || project.state === STATES.EXPIRED)
      && (await this.state.storage.get(KEY_PDF))
    ) {
      candidates.push(now + 60000);
    }
    if (candidates.length) {
      await this.state.storage.setAlarm(Math.min(...candidates));
    }
  }

  /**
   * The prepaid balance of a customer, or null when no gate applies
   * (no ledger configured, or an anonymous project). The gate in
   * handleOpen/handleBudget compares this against the budget: an
   * identified account may only consume work it has funded.
   */
  async creditBalanceMinor(customerId) {
    if (!customerId || customerId === 'anonymous' || !this.env.CUSTOMER_DO) return null;
    try {
      const stub = this.env.CUSTOMER_DO.get(
        this.env.CUSTOMER_DO.idFromName(String(customerId)),
      );
      const response = await stub.fetch(
        new Request(`https://do.internal/status?customerId=${encodeURIComponent(customerId)}`),
      );
      if (!response.ok) return null;
      const payload = await response.json().catch(() => ({}));
      const balance = payload && payload.customer && payload.customer.balanceMinor;
      return Number.isFinite(Number(balance)) ? Number(balance) : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve the budget a gate check should compare against. Invalid
   * amounts return null and let the core validator produce the typed
   * INVALID_INPUT error where it belongs.
   */
  gateBudgetAmount(body) {
    if (!body || body.budgetAmount == null) return DEFAULT_BUDGET_MINOR_UNITS;
    const amount = Math.floor(Number(body.budgetAmount));
    return Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  /**
   * Validate and decode the PDF bytes a delivery must carry. Returns
   * the decoded bytes, or a ready-to-return error Response. A delivery
   * must never commit a billable event for bytes nobody can open, and
   * must never settle payment before the bytes are known to be good.
   */
  decodePdfBody(body) {
    if (!this.env.PDF_BUCKET) {
      return jsonResponse(503, {
        error: 'PDF_BUCKET is not configured',
        code: 'NOT_CONFIGURED',
      });
    }
    if (typeof (body && body.bytesBase64) !== 'string' || !body.bytesBase64.length) {
      return jsonResponse(400, {
        error: 'deliver requires PDF bytes (bytesBase64)',
        code: 'INVALID_INPUT',
      });
    }
    let bytes;
    try {
      bytes = base64ToBytes(body.bytesBase64);
    } catch {
      return jsonResponse(400, {
        error: 'bytesBase64 is not valid base64',
        code: 'INVALID_INPUT',
      });
    }
    if (
      !bytes
      || bytes.byteLength < 4
      || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '%PDF'
    ) {
      return jsonResponse(400, {
        error: 'deliver requires a nonempty PDF (%PDF header)',
        code: 'INVALID_INPUT',
      });
    }
    return bytes;
  }

  /* ── storage helpers ─────────────────────────────────────────────── */

  async load() {
    return (await this.state.storage.get(KEY_PROJECT)) || null;
  }

  async save(project) {
    await this.state.storage.put(KEY_PROJECT, project);
  }

  async loadOutbox() {
    return (await this.state.storage.get(KEY_OUTBOX)) || [];
  }

  async saveOutbox(outbox) {
    await this.state.storage.put(KEY_OUTBOX, outbox);
  }

  /** The R2 key of a project's delivered bytes. */
  r2Key(projectId) {
    return `projects/${projectId}/document.pdf`;
  }

  /* ── HTTP surface (called by the worker, and by tests) ───────────── */

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.replace(/^\/+|\/+$/g, '') || 'status';

    // Every action runs inside the mutation queue: reads included,
    // because a read that races a delivery (status during abandon)
    // is exactly the stale-snapshot class this lock exists to kill.
    return this._serialized(async () => {
      try {
        switch (action) {
          case 'open':
            return await this.handleOpen(request);
          case 'pass':
            return await this.handlePass(request);
          case 'budget':
            return await this.handleBudget(request);
          case 'deliver':
            return await this.handleDeliver(request);
          case 'abandon':
            return await this.handleAbandon(request);
          case 'status':
            return await this.handleStatus(request);
          case 'document':
            return await this.handleDocument();
          default:
            return jsonResponse(404, { error: 'unknown action', code: 'NOT_FOUND' });
        }
      } catch (err) {
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        return jsonResponse(500, {
          error: String((err && err.message) || err),
          code: 'INTERNAL_ERROR',
        });
      }
    });
  }

  /* ── actions ─────────────────────────────────────────────────────── */

  async handleOpen(request) {
    const body = await readJson(request);
    const projectId = String(body.id || '').trim();
    if (!projectId) {
      return jsonResponse(400, { error: 'id is required', code: 'INVALID_INPUT' });
    }

    const existing = await this.load();
    if (existing) {
      if (existing.state === STATES.OPEN) {
        // Idempotent open: the same project id returns the same quote.
        // Repair a missing expiry alarm first: if the original alarm
        // write failed after the save, this retry is the only chance
        // to re-arm it before the project outlives its TTL forever.
        try {
          await this.state.storage.setAlarm(existing.expiresAt);
        } catch {
          // Best-effort repair: the project is still readable, and the
          // next idempotent open tries again.
        }
        return jsonResponse(200, { project: summarise(existing), created: false });
      }
      return jsonResponse(409, {
        error: `project ${projectId} is ${existing.state}`,
        code: 'ILLEGAL_TRANSITION',
      });
    }

    const markdown = typeof body.markdown === 'string' ? body.markdown : '';
    const ratePerUnit = Number.isFinite(Number(this.env.RATE_PER_UNIT_MINOR))
      ? Number(this.env.RATE_PER_UNIT_MINOR)
      : DEFAULT_RATE_PER_UNIT;
    const currency = this.env.CURRENCY || 'USD';

    const { counts, complexity, pageCountSource } = documentComplexityFor(markdown, body.pages);
    const priced = priceQuote(complexity.units, ratePerUnit, { currency });

    // The funding gate (contract §2): an identified account must cover
    // the budget with its prepaid balance before work starts. Anonymous
    // and x402 projects are admitted without a local balance — x402
    // settles at delivery, anonymous callers are rate-capped upstream.
    const gateBudget = this.gateBudgetAmount(body);
    if (body.rail !== 'x402' && gateBudget !== null) {
      const balance = await this.creditBalanceMinor(body.customerId);
      if (balance !== null && balance < gateBudget) {
        return jsonResponse(402, {
          error: `insufficient credits: balance ${balance} minor units does not cover the ${gateBudget} budget`,
          code: 'INSUFFICIENT_CREDITS',
          balanceMinor: balance,
          budgetAmount: gateBudget,
        });
      }
    }

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const ttlMs = Number.isFinite(Number(body.ttlMs)) ? Number(body.ttlMs) : undefined;

    const project = {
      ...openProject({
        id: projectId,
        markdown,
        quote: priced,
        now,
        ttlMs,
        customerId: body.customerId,
        rail: body.rail,
        rendererVersion: body.rendererVersion,
        budgetAmount: body.budgetAmount,
        style: body.style,
      }),
      pageCountSource,
    };

    // Arm the TTL before saving: the alarm IS the TTL, and an alarm
    // for a project that failed to save is a harmless no-op on load,
    // while a saved OPEN project with no alarm never expires.
    await this.state.storage.setAlarm(project.expiresAt);
    await this.save(project);

    return jsonResponse(201, {
      project: summarise(project),
      created: true,
      rate: project.rate,
      estimate: project.estimate,
      budget: project.budget,
      complexity: {
        units: complexity.units,
        breakdown: complexity.breakdown,
        formula: complexity.formula,
        counts,
        pageCountSource,
      },
    });
  }

  async handlePass(request) {
    const body = await readJson(request);
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const markdown = typeof body.markdown === 'string' ? body.markdown : project.markdown;

    // A CONTENT pass re-prices the document from its new complexity, so a
    // document that grows during iteration costs what it now is rather
    // than what it was when the project opened.
    const { complexity } = documentComplexityFor(markdown, body.pages);
    const result = recordPass(project, {
      kind: body.kind,
      now,
      document: { units: complexity.units },
      style: body.style,
    });
    const next = { ...result.project, markdown };
    await this.save(next);

    return jsonResponse(200, {
      project: summarise(next),
      pending: pendingUsage(next),
      budget: result.project.budget,
      // A pass is never a bill. This is here so the invariant is visible
      // in the response, not just in the rules.
      billed: false,
    });
  }

  async handleBudget(request) {
    const body = await readJson(request);
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    // Server clock fallback, as the pass and delivery routes do: a
    // budget request that omits `now` must still not revive an
    // overdue-but-unswept project.
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    // Raising the budget is opening more work: the same funding gate
    // as open applies to the new limit.
    const gateBudget = body.budgetAmount == null ? null : this.gateBudgetAmount(body);
    if (project.rail !== 'x402' && gateBudget !== null) {
      const balance = await this.creditBalanceMinor(project.customerId);
      if (balance !== null && balance < gateBudget) {
        return jsonResponse(402, {
          error: `insufficient credits: balance ${balance} minor units does not cover the ${gateBudget} budget`,
          code: 'INSUFFICIENT_CREDITS',
          balanceMinor: balance,
          budgetAmount: gateBudget,
        });
      }
    }
    const next = raiseBudget(project, { budgetAmount: body.budgetAmount, now });
    await this.save(next);
    return jsonResponse(200, { project: summarise(next), budget: next.budget });
  }

  async handleDeliver(request) {
    const body = await readJson(request);
    let project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }

    // State guard BEFORE any side effect. deliverProject() rejects a
    // non-OPEN project, but it used to run only after settlement and
    // the R2 write: a second x402 delivery could settle a second
    // payment and then 409, and delivery-with-bytes to an abandoned
    // project orphaned an R2 object nothing would ever delete.
    // Serialized through _serialized(), this check cannot race a
    // concurrent abandonment either.
    if (project.state !== STATES.OPEN) {
      return jsonResponse(409, {
        error: `project is ${project.state}`,
        code: 'ILLEGAL_TRANSITION',
      });
    }

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    if (isExpired(project, now)) {
      return jsonResponse(410, { error: 'project has expired', code: 'PROJECT_EXPIRED' });
    }

    // Replacement markdown is metered HERE, at the billing boundary,
    // whatever the caller did: delivering different (e.g. larger)
    // content than the last checked revision records a content pass
    // and re-prices from the new document before any price, challenge
    // or payment is computed. Identical markdown adds no pass.
    if (typeof body.markdown === 'string' && body.markdown !== project.markdown) {
      const { complexity } = documentComplexityFor(body.markdown, body.pages);
      let passed;
      try {
        passed = recordPass(project, {
          kind: 'content',
          now,
          document: { units: complexity.units },
          style: body.style,
        });
      } catch (err) {
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        throw err;
      }
      project = { ...passed.project, markdown: body.markdown };
      await this.save(project);
    } else if (
      body.style
      && typeof body.style === 'object'
      && !Array.isArray(body.style)
      && Object.entries(body.style).some(
        ([key, value]) => value !== undefined && (!project.style || project.style[key] !== value),
      )
    ) {
      // A style override at delivery with unchanged content: record a
      // style pass re-priced from THIS layout (its authoritative page
      // count), so the billed style is the delivered style. Repeating
      // the already-effective style adds no pass.
      const { complexity } = documentComplexityFor(project.markdown, body.pages);
      try {
        const passed = recordPass(project, {
          kind: 'style',
          now,
          document: { units: complexity.units },
          style: body.style,
        });
        project = passed.project;
        await this.save(project);
      } catch (err) {
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        throw err;
      }
    }
    const priced = priceQuote(project.units, project.rate.perUnit, {
      currency: project.rate.currency,
    });

    // ── the x402 rail: payment first, bytes second ───────────────────
    const outbox = await this.loadOutbox();
    let validatedBytes = null;
    if (project.rail === 'x402') {
      // x402 settles in USDC at a 1:1 cent mapping. Labelling a EUR
      // amount as USDC cents would simply charge the wrong money.
      if (project.rate.currency !== 'USD') {
        return jsonResponse(400, {
          error: `x402 settlement is USD-only (project currency is ${project.rate.currency})`,
          code: 'INVALID_INPUT',
        });
      }
      const x402 = createX402Adapter(this.env);
      const requirements = x402.buildChallenge(
        {
          eventId: projectCore.billableEventId(project.id, project.rendererVersion),
          customerId: project.customerId,
          units: project.units,
          amount: priced.amount,
          projectId: project.id,
          occurredAt: now,
        },
        { currency: project.rate.currency, rendererVersion: project.rendererVersion },
      );

      if (!body.payment) {
        // No proof yet: answer 402 with the price. Nothing is delivered,
        // nothing is billed, the project stays OPEN.
        return jsonResponse(402, {
          error: 'payment required',
          code: 'PAYMENT_REQUIRED',
          x402: requirements,
          price: {
            amount: priced.amount,
            currency: priced.currency,
            formatted: priced.formatted,
            units: project.units,
          },
        });
      }

      // A previous attempt may already have settled this exact
      // revision at this exact amount (its PaymentIntent entry is
      // persisted before the R2 write). Reuse that checkpoint and
      // finish the delivery — asking the facilitator to settle a
      // second time for one delivery would charge the buyer twice.
      const eventId = projectCore.billableEventId(project.id, project.rendererVersion);
      const checkpoint = outbox.find((e) => (
        e.rail === 'x402'
        && e.kind === 'payment_intent'
        && e.eventId === eventId
        && e.amount === priced.amount
        && e.transactionHash
      ));

      if (!checkpoint) {
        // Bytes are validated before money moves: an invalid payload
        // must never be settled against, and the project stays OPEN
        // so the caller can resend good bytes.
        const validated = this.decodePdfBody(body);
        if (validated instanceof Response) return validated;
        validatedBytes = validated;

        const settlement = await x402.settle({
          paymentHeader: body.payment,
          requirements,
        });
        if (!settlement.ok) {
          return jsonResponse(402, {
            error: settlement.error || 'payment could not be settled',
            code: 'PAYMENT_FAILED',
            x402: requirements,
          });
        }

        const recorded = await x402.recordPaymentIntent({
          amount: priced.amount,
          currency: priced.currency,
          transactionHash: settlement.transaction,
        });
        outbox.push({
          rail: 'x402',
          kind: 'payment_intent',
          eventId,
          amount: priced.amount,
          currency: priced.currency,
          transactionHash: settlement.transaction || null,
          recorded: recorded.ok,
          detail: recorded.ok ? (recorded.paymentIntentId || null) : (recorded.error || 'not recorded'),
          at: now,
        });
        await this.saveOutbox(outbox);
      } else if (!checkpoint.recorded) {
        // Settled last time, but the PaymentIntent record failed.
        // Retry the record against the stored transaction hash —
        // never settle the buyer a second time.
        const recorded = await x402.recordPaymentIntent({
          amount: priced.amount,
          currency: priced.currency,
          transactionHash: checkpoint.transactionHash,
        });
        checkpoint.recorded = recorded.ok;
        checkpoint.detail = recorded.ok
          ? (recorded.paymentIntentId || null)
          : (recorded.error || 'not recorded');
        await this.saveOutbox(outbox);
      }
    }

    // ── the bytes ────────────────────────────────────────────────────
    // Validated before settlement above on the x402 rail; on every
    // rail, no valid PDF bytes means no billable commit.
    if (!validatedBytes) {
      const validated = this.decodePdfBody(body);
      if (validated instanceof Response) return validated;
      validatedBytes = validated;
    }
    const key = this.r2Key(project.id);
    const bytes = validatedBytes;
    await this.env.PDF_BUCKET.put(key, bytes, {
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: {
        projectId: project.id,
        eventId: projectCore.billableEventId(project.id, project.rendererVersion),
        units: String(project.units),
      },
    });
    const pdfMeta = {
      key,
      stored: true,
      size: bytes.byteLength,
      sha256: body.sha256 || null,
      pageCount: Number.isFinite(Number(body.pageCount)) ? Number(body.pageCount) : null,
    };
    await this.state.storage.put(KEY_PDF, pdfMeta);

    // ── the billable event ───────────────────────────────────────────
    const result = deliverProject(project, {
      now,
      renderedAt: Number.isFinite(Number(body.renderedAt)) ? Number(body.renderedAt) : undefined,
    });
    await this.save(result.project);

    // One usage event per delivered project. The pending ledger here is
    // the source of truth — Metronome is told once, at delivery.
    //
    // The outbox entry is persisted with recorded:false BEFORE the
    // ingest call. If this isolate dies mid-call, the retry has the
    // full original event to replay; it no longer depends on the
    // delivery request surviving. Same eventId on every attempt, so
    // Metronome ingest stays idempotent.
    const metronome = createMetronomeAdapter(this.env);
    if (project.rail !== 'x402') {
      const entry = {
        rail: 'metronome',
        kind: 'usage_event',
        eventId: result.event.eventId,
        customerId: result.event.customerId,
        projectId: result.event.projectId,
        amount: result.event.amount,
        units: result.event.units,
        currency: project.rate.currency,
        rendererVersion: project.rendererVersion,
        recorded: false,
        detail: 'pending',
        request: null,
        at: now,
        attempts: 0,
      };
      outbox.push(entry);
      await this.saveOutbox(outbox);

      const ingest = await metronome.ingestUsageEvent(result.event, {
        currency: project.rate.currency,
        rendererVersion: project.rendererVersion,
      });
      entry.recorded = ingest.ok;
      entry.detail = ingest.dryRun ? 'dry-run' : (ingest.error || 'ingested');
      entry.request = ingest.request || null;
      if (!ingest.ok) entry.attempts = (entry.attempts || 0) + 1;
      await this.saveOutbox(outbox);
    }

    // The local credits mirror. A Checkout webhook funds this balance;
    // a delivery spends from it. Metronome remains the rating source of
    // truth — this record exists so a funder, an agent and a judge can
    // SEE the balance move. A failure here does not unwind a delivery
    // that Metronome has already ingested; it is queued in the outbox.
    if (project.rail !== 'x402' && project.customerId && this.env.CUSTOMER_DO) {
      try {
        const stub = this.env.CUSTOMER_DO.get(
          this.env.CUSTOMER_DO.idFromName(String(project.customerId)),
        );
        const spendResponse = await stub.fetch(new Request('https://do.internal/spend', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customerId: project.customerId,
            eventId: result.event.eventId,
            amountMinor: result.event.amount,
            currency: project.rate.currency,
            projectId: project.id,
            at: now,
          }),
        }));
        const spendPayload = await spendResponse.json().catch(() => ({}));
        if (!spendResponse.ok) {
          outbox.push({
            rail: 'credits',
            kind: 'spend',
            eventId: result.event.eventId,
            customerId: project.customerId,
            projectId: project.id,
            amount: result.event.amount,
            currency: project.rate.currency,
            recorded: false,
            detail: (spendPayload && spendPayload.error) || 'spend was not recorded',
            at: now,
            attempts: 0,
          });
          await this.saveOutbox(outbox);
        }
      } catch (err) {
        outbox.push({
          rail: 'credits',
          kind: 'spend',
          eventId: result.event.eventId,
          customerId: project.customerId,
          projectId: project.id,
          amount: result.event.amount,
          currency: project.rate.currency,
          recorded: false,
          detail: String((err && err.message) || err),
          at: now,
          attempts: 0,
        });
        await this.saveOutbox(outbox);
      }
    }

    await this.flushOutbox();

    // Arm the alarm for whatever is due next: pending outbox retries
    // (with backoff) or the delivered-PDF retention purge — whichever
    // is sooner. Retries must not depend on a second delivery, a
    // status read, or an alarm that skips DELIVERED projects.
    await this.scheduleNextAlarm(result.project);

    return jsonResponse(200, {
      project: summarise(result.project),
      event: result.event,
      receipt: {
        eventId: result.event.eventId,
        amount: result.event.amount,
        currency: project.rate.currency,
        formatted: priceQuote(result.event.units, project.rate.perUnit, {
          currency: project.rate.currency,
        }).formatted,
      },
      pdf: pdfMeta,
      // The artifact URL, when the deployment publishes one. The MCP
      // tool hands this to the agent, which is what makes the delivered
      // PDF openable rather than a hash in a receipt.
      url: this.env.PUBLIC_BASE_URL
        ? `${String(this.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/projects/${encodeURIComponent(project.id)}/document.pdf`
        : null,
      rail: project.rail,
    });
  }

  async handleAbandon(request) {
    const body = await readJson(request).catch(() => ({}));
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const result = abandonProject(project, { now });
    await this.save(result.project);
    const cleaned = await this.deletePdf();
    if (!cleaned) {
      // Bytes cleanup failed: the record is kept, and the alarm
      // retries the delete. The abandonment itself still stands.
      await this.state.storage.setAlarm(now + 60000);
    }
    return jsonResponse(200, {
      project: summarise(result.project),
      event: null,
      billed: false,
    });
  }

  /** The delivered bytes, for the artifact URL. Delivered projects only:
   * an abandoned/expired project whose cleanup is still pending must
   * not keep serving its bytes. */
  async handleDocument() {
    const project = await this.load();
    const pdf = await this.state.storage.get(KEY_PDF);
    if (!project || project.state !== STATES.DELIVERED || !pdf || !this.env.PDF_BUCKET) {
      return jsonResponse(404, { error: 'no document', code: 'NOT_FOUND' });
    }
    const object = await this.env.PDF_BUCKET.get(pdf.key);
    if (!object) {
      return jsonResponse(404, { error: 'the document has been deleted', code: 'NOT_FOUND' });
    }
    const bytes = typeof object?.arrayBuffer === 'function' ? await object.arrayBuffer() : object;
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${project.id}.pdf"`,
        'Cache-Control': 'private, max-age=300',
      },
    });
  }

  async handleStatus(request) {
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    const outbox = await this.loadOutbox();
    /* The document itself is not part of the public shape — but the caller
     * that owns the project may need it back to render a delivery, and the
     * same credential guards both. Ask for it explicitly. */
    const include = request
      ? new URL(request.url).searchParams.get('include')
      : null;
    const payload = {
      project: summarise(project),
      pending: pendingUsage(project),
      event: getBillableEvent(project),
      outbox,
    };
    if (include === 'markdown') payload.markdown = project.markdown;
    return jsonResponse(200, payload);
  }

  /* ── the alarm: TTL expiry ───────────────────────────────────────── */

  /**
   * The alarm is the single scheduled deadline. It fires for whichever
   * is due first — project expiry, delivered-PDF retention, an outbox
   * retry (with backoff), or a failed PDF cleanup — flushes the outbox,
   * then re-arms itself for the next deadline. Serialized with fetch
   * mutations so an alarm can never race a delivery.
   *
   * Expiry is treated as abandonment: the pending ledger is voided, no
   * billable event is produced, and the delivered bytes are deleted.
   * Delivery retention is the same purge, later: bytes and markdown go,
   * the billing record (event, ledgers) stays.
   */
  async alarm() {
    return this._serialized(async () => {
      let project = await this.load();
      if (!project) return;

      await this.flushOutbox();
      project = await this.load();
      if (!project) return;

      const now = Date.now();

      if (project.state === STATES.OPEN) {
        if (isExpired(project, now)) {
          const result = expireProject(project, { now });
          await this.save(result.project);
          const cleaned = await this.deletePdf();
          if (!cleaned) {
            await this.state.storage.setAlarm(now + 60000);
            return;
          }
          await this.scheduleNextAlarm(result.project);
          return;
        }
        // Fired early (an outbox retry): re-arm expiry and retries.
        await this.scheduleNextAlarm(project);
        return;
      }

      if (project.state === STATES.DELIVERED) {
        const due = Number(project.deliveredAt) + this.retentionMs();
        if (now >= due) {
          const cleaned = await this.deletePdf();
          if (project.markdown) {
            project = { ...project, markdown: '' };
            await this.save(project);
          }
          if (!cleaned) {
            await this.state.storage.setAlarm(now + 60000);
            return;
          }
        }
        await this.scheduleNextAlarm(project);
        return;
      }

      // ABANDONED / EXPIRED: retry a failed bytes cleanup, if any.
      if (await this.state.storage.get(KEY_PDF)) {
        const cleaned = await this.deletePdf();
        if (!cleaned) {
          await this.state.storage.setAlarm(now + 60000);
          return;
        }
      }
      await this.scheduleNextAlarm(project);
    });
  }

  /**
   * Delete the delivered bytes from R2. The KEY_PDF cleanup record is
   * removed ONLY after the bucket delete succeeds: on failure the
   * record stays (and the alarm retries), so a rejected delete can
   * never orphan an object nobody remembers. Returns true when there
   * is nothing left to clean.
   */
  async deletePdf() {
    const pdf = await this.state.storage.get(KEY_PDF);
    if (!pdf) return true;
    if (!this.env.PDF_BUCKET) {
      await this.state.storage.delete(KEY_PDF);
      return true;
    }
    try {
      await this.env.PDF_BUCKET.delete(pdf.key);
    } catch {
      return false;
    }
    await this.state.storage.delete(KEY_PDF);
    return true;
  }

  /**
   * Try to deliver anything still sitting in the outbox. Every entry
   * carries the full original inputs, so a retry replays the ORIGINAL
   * event — same customer, project, currency, renderer version and
   * transaction id — never a reconstruction with placeholder fields.
   * Metronome ingest and the credits spend are both idempotent at the
   * receiver (transaction id / event id), so replaying is safe.
   */
  async flushOutbox() {
    const outbox = await this.loadOutbox();
    if (!outbox.length) return;

    const metronome = createMetronomeAdapter(this.env);
    let changed = false;

    for (const entry of outbox) {
      if (entry.recorded) continue;

      if (entry.rail === 'metronome') {
        const ingest = await metronome.ingestUsageEvent(
          {
            eventId: entry.eventId,
            customerId: entry.customerId || 'retry',
            units: entry.units,
            amount: entry.amount,
            projectId: entry.projectId || '',
            occurredAt: entry.at,
          },
          {
            currency: entry.currency || 'USD',
            rendererVersion: entry.rendererVersion || '',
          },
        );
        if (ingest.ok) {
          entry.recorded = true;
          entry.detail = ingest.dryRun ? 'dry-run' : 'ingested';
        } else {
          entry.detail = ingest.error || entry.detail;
          entry.attempts = (entry.attempts || 0) + 1;
        }
        changed = true;
        continue;
      }

      if (entry.rail === 'credits') {
        if (!this.env.CUSTOMER_DO || !entry.customerId) continue;
        try {
          const stub = this.env.CUSTOMER_DO.get(
            this.env.CUSTOMER_DO.idFromName(String(entry.customerId)),
          );
          const response = await stub.fetch(new Request('https://do.internal/spend', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              customerId: entry.customerId,
              eventId: entry.eventId,
              amountMinor: entry.amount,
              currency: entry.currency || 'USD',
              projectId: entry.projectId || null,
              at: entry.at,
            }),
          }));
          if (response.ok) {
            entry.recorded = true;
            entry.detail = 'spent';
          } else {
            const payload = await response.json().catch(() => ({}));
            entry.detail = (payload && payload.error) || 'spend was not recorded';
            entry.attempts = (entry.attempts || 0) + 1;
          }
        } catch (err) {
          entry.detail = String((err && err.message) || err);
          entry.attempts = (entry.attempts || 0) + 1;
        }
        changed = true;
      }
    }

    if (changed) await this.saveOutbox(outbox);
  }
}

/**
 * One Durable Object per customer: the prepaid credits ledger.
 *
 * The Stripe webhook funds it (idempotent on the Checkout session id —
 * Stripe delivers webhooks at least once, so a duplicate delivery must
 * not double-credit), and a delivery spends from it (idempotent on the
 * billable event id). Metronome's prepaid commit is the rating truth in
 * production; this is the local, inspectable mirror of that balance,
 * and it is what the demo shows moving.
 */
export class CustomerDO {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    // Same serialization as ProjectDO: fund/spend are read-modify-write
    // on one record, and the grant/spend deduplication checks are only
    // meaningful inside the lock. Two Checkout notifications for a new
    // customer racing here must not each read an empty ledger and
    // overwrite one another's grant.
    this._queue = Promise.resolve();
  }

  _serialized(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async load() {
    return (await this.state.storage.get('credits')) || null;
  }

  async save(record) {
    await this.state.storage.put('credits', record);
  }

  summarise(record, fallbackCustomerId) {
    const grants = (record && record.grants) || [];
    const spends = (record && record.spends) || [];
    const grantedMinor = grants.reduce((sum, g) => sum + Number(g.amountMinor || 0), 0);
    const spentMinor = spends.reduce((sum, s) => sum + Number(s.amountMinor || 0), 0);
    return {
      customerId: (record && record.customerId) || fallbackCustomerId || null,
      currency: (record && record.currency) || this.env.CURRENCY || 'USD',
      grantedMinor,
      spentMinor,
      balanceMinor: grantedMinor - spentMinor,
      grants,
      spends,
      createdAt: (record && record.createdAt) || null,
      updatedAt: (record && record.updatedAt) || null,
    };
  }

  async emptyRecord(customerId, currency, now) {
    return {
      customerId,
      currency: currency || this.env.CURRENCY || 'USD',
      grants: [],
      spends: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.replace(/^\/+|\/+$/g, '') || 'status';

    return this._serialized(async () => {
      try {
        switch (action) {
          case 'fund':
            return await this.handleFund(request);
          case 'spend':
            return await this.handleSpend(request);
          case 'status':
            return await this.handleStatus(request);
          default:
            return jsonResponse(404, { error: 'unknown action', code: 'NOT_FOUND' });
        }
      } catch (err) {
        return jsonResponse(500, {
          error: String((err && err.message) || err),
          code: 'INTERNAL_ERROR',
        });
      }
    });
  }

  async handleFund(request) {
    const body = await readJson(request);
    const customerId = String(body.customerId || '').trim();
    const creditId = String(body.creditId || body.sessionId || '').trim();
    const amountMinor = Math.round(Number(body.amountMinor));
    if (!customerId) {
      return jsonResponse(400, { error: 'customerId is required', code: 'INVALID_INPUT' });
    }
    if (!creditId) {
      return jsonResponse(400, { error: 'creditId (checkout session id) is required', code: 'INVALID_INPUT' });
    }
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      return jsonResponse(400, { error: 'amountMinor must be a positive integer', code: 'INVALID_INPUT' });
    }

    const now = Number.isFinite(Number(body.at)) ? Number(body.at) : Date.now();
    const record = (await this.load()) || (await this.emptyRecord(customerId, body.currency, now));

    if (record.grants.some((g) => g.creditId === creditId)) {
      return jsonResponse(200, {
        customer: this.summarise(record),
        credited: false,
        duplicate: true,
      });
    }

    record.grants.push({
      creditId,
      sessionId: body.sessionId || creditId,
      paymentIntentId: body.paymentIntentId || null,
      stripeCustomerId: body.stripeCustomerId || null,
      packId: body.packId || null,
      amountMinor,
      currency: body.currency || record.currency,
      at: now,
    });
    record.updatedAt = now;
    await this.save(record);

    return jsonResponse(200, {
      customer: this.summarise(record),
      credited: true,
      duplicate: false,
    });
  }

  async handleSpend(request) {
    const body = await readJson(request);
    const customerId = String(body.customerId || '').trim();
    const eventId = String(body.eventId || '').trim();
    const amountMinor = Math.round(Number(body.amountMinor));
    if (!customerId) {
      return jsonResponse(400, { error: 'customerId is required', code: 'INVALID_INPUT' });
    }
    if (!eventId) {
      return jsonResponse(400, { error: 'eventId is required', code: 'INVALID_INPUT' });
    }
    if (!Number.isFinite(amountMinor) || amountMinor < 0) {
      return jsonResponse(400, { error: 'amountMinor must be a non-negative integer', code: 'INVALID_INPUT' });
    }

    const now = Number.isFinite(Number(body.at)) ? Number(body.at) : Date.now();
    const record = (await this.load()) || (await this.emptyRecord(customerId, body.currency, now));

    if (record.spends.some((s) => s.eventId === eventId)) {
      return jsonResponse(200, {
        customer: this.summarise(record),
        spent: false,
        duplicate: true,
      });
    }

    record.spends.push({
      eventId,
      projectId: body.projectId || null,
      amountMinor,
      currency: body.currency || record.currency,
      at: now,
    });
    record.updatedAt = now;
    await this.save(record);

    return jsonResponse(200, {
      customer: this.summarise(record),
      spent: true,
      duplicate: false,
    });
  }

  async handleStatus(request) {
    const customerId = request
      ? new URL(request.url).searchParams.get('customerId')
      : null;
    const record = await this.load();
    return jsonResponse(200, { customer: this.summarise(record, customerId) });
  }
}

/* ── helpers ──────────────────────────────────────────────────────────── */

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function readJson(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    // A JSON null/array/string body parses fine and then throws on
    // property reads in the handlers. Treat non-object bodies as an
    // empty body so dispatch returns a typed 400, not a 500.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function statusForCode(code) {
  switch (code) {
    case 'INVALID_INPUT':
      return 400;
    case 'ILLEGAL_TRANSITION':
      return 409;
    case 'PROJECT_EXPIRED':
      return 410;
    case 'BUDGET_EXCEEDED':
      return 402;
    case 'CEILING_EXCEEDED':
      return 500;
    default:
      return 400;
  }
}

/** The public shape of a project — no markdown, no internals. */
function summarise(project) {
  return {
    id: project.id,
    state: project.state,
    customerId: project.customerId,
    rail: project.rail,
    style: project.style || {},
    rendererVersion: project.rendererVersion,
    rate: project.rate,
    estimate: project.estimate,
    budget: project.budget,
    pageCountSource: project.pageCountSource || 'estimated',
    units: project.units,
    baseUnits: project.baseUnits,
    counters: project.counters,
    passes: project.passes,
    pendingReQuote: project.pendingReQuote,
    openedAt: project.openedAt,
    expiresAt: project.expiresAt,
    deliveredAt: project.deliveredAt,
    endedAt: project.endedAt,
  };
}

function base64ToBytes(b64) {
  const raw = String(b64 || '');
  if (typeof atob === 'function') {
    try {
      const binary = atob(raw);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      return new Uint8Array(0);
    }
  }
  try {
    return new Uint8Array(Buffer.from(raw, 'base64'));
  } catch {
    return new Uint8Array(0);
  }
}

export {
  DEFAULT_RATE_PER_UNIT,
  DEFAULT_EVENT_TYPE,
  DEFAULT_METRONOME_BASE_URL,
  DEFAULT_FACILITATOR_URL,
  DEFAULT_X402_NETWORK,
  ATOMIC_USDC_PER_CENT,
  STRIPE_API_VERSION,
  CREDIT_PACKS,
  MIN_CREDIT_PACK_MINOR,
  WEIGHTS,
  estimatePages,
  documentComplexityFor,
};
