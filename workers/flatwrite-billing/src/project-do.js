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
/* A project whose creation reserved funds but never saved: the
 * pending record carries enough to release the hold on retry/alarm. */
const KEY_PENDING_OPEN = 'pending_open';

/** Outbox retry cap: entries dead-letter (entry.failed) instead of retrying forever. */
const MAX_OUTBOX_ATTEMPTS = 12;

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
      if (entry.recorded || entry.failed) continue;
      const retryable = entry.rail === 'metronome'
        || entry.rail === 'credits'
        || (entry.rail === 'x402' && entry.kind === 'payment_intent' && entry.transactionHash);
      if (!retryable) continue;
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
   * Reserve a project's budget against the customer's prepaid balance
   * in CustomerDO. Admission is verified-only: a failed or unparseable
   * lookup is a distinct retryable 503 (`CREDITS_LOOKUP_FAILED`),
   * never a silent pass; a verified shortfall is the contract's 402
   * `INSUFFICIENT_CREDITS`. Anonymous and x402 projects are skipped
   * (no local balance to reserve against). Reservations are settled
   * by the delivery spend and released on abandonment/expiry, so the
   * same funds cannot be promised to two projects at once.
   */
  async reserveCredits(target) {
    const customerId = target && target.customerId;
    if (
      !customerId || customerId === 'anonymous' || target.rail === 'x402'
      || !this.env.CUSTOMER_DO || !target.id
    ) {
      return { skipped: true };
    }
    try {
      const stub = this.env.CUSTOMER_DO.get(
        this.env.CUSTOMER_DO.idFromName(String(customerId)),
      );
      const response = await stub.fetch(new Request('https://do.internal/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId,
          projectId: target.id,
          amountMinor: target.budget.amount,
          currency: target.budget.currency,
        }),
      }));
      const payload = await response.json().catch(() => null);
      if (response.ok && payload && payload.ok === true) return { ok: true };
      if (response.status === 402) {
        return {
          ok: false,
          status: 402,
          code: 'INSUFFICIENT_CREDITS',
          error: (payload && payload.error) || 'insufficient credits',
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'CREDITS_LOOKUP_FAILED',
        error: 'credit reservation lookup failed',
      };
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'CREDITS_LOOKUP_FAILED',
        error: 'credit reservation lookup failed',
      };
    }
  }

  /** Release a project's reservation. Best-effort; returns success. */
  async releaseCredits(project) {
    const customerId = project && project.customerId;
    if (
      !customerId || customerId === 'anonymous' || project.rail === 'x402'
      || !this.env.CUSTOMER_DO || !project.id
    ) {
      return true;
    }
    try {
      const stub = this.env.CUSTOMER_DO.get(
        this.env.CUSTOMER_DO.idFromName(String(customerId)),
      );
      const response = await stub.fetch(new Request('https://do.internal/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId, projectId: project.id }),
      }));
      return response.ok;
    } catch {
      return false;
    }
  }

  /** The settled-but-undelivered x402 payment pinning this project, if any. */
  settledPayment(outbox) {
    return (outbox || []).find((e) => (
      e.rail === 'x402' && e.kind === 'payment_intent' && e.transactionHash
    )) || null;
  }

  /** Would this delivery re-price the project (new markdown or changed style)? */
  deliveryRepricing(project, body) {
    if (typeof (body && body.markdown) === 'string' && body.markdown !== project.markdown) {
      return true;
    }
    if (body && body.style && typeof body.style === 'object' && !Array.isArray(body.style)) {
      return Object.entries(body.style).some(
        ([key, value]) => value !== undefined && (!project.style || project.style[key] !== value),
      );
    }
    return false;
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
    // Structure, not just magic: a versioned header plus the end
    // markers in the tail. A truncated stream that merely begins
    // with %PDF must not settle payment or be stored as the artifact.
    const head = bytes && bytes.byteLength >= 8
      ? String.fromCharCode(...bytes.slice(0, 8))
      : '';
    if (!bytes || !/^%PDF-\d\.\d/.test(head)) {
      return jsonResponse(400, {
        error: 'deliver requires a nonempty PDF (%PDF-x.y header)',
        code: 'INVALID_INPUT',
      });
    }
    const tailStart = Math.max(0, bytes.byteLength - 2048);
    const tail = new TextDecoder().decode(bytes.subarray(tailStart));
    if (!tail.includes('%%EOF') || !tail.includes('startxref')) {
      return jsonResponse(400, {
        error: 'deliver requires a complete PDF (missing %%EOF/startxref end marker)',
        code: 'INVALID_INPUT',
      });
    }
    // Structure, not just markers: a readable page tree must be
    // present (/Type/Page dicts or a /Count). End markers alone
    // qualify a file no reader can open, and an unmeasurable page
    // count would force the bill back onto caller-declared pages.
    // Supported PDFs are those exposing page structure uncompressed
    // — every pipeline-rendered PDF does.
    if (countPdfPages(bytes) === 0) {
      return jsonResponse(400, {
        error: 'deliver requires a readable PDF (no readable page structure; page dicts must be present uncompressed)',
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
    // The id becomes a DO name, an R2 key and a Content-Disposition
    // filename. Restricting it to a portable ASCII charset at open
    // keeps every downstream sink safe by construction (a CR/LF or
    // non-ASCII id previously 500'd the paid document route).
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)) {
      return jsonResponse(400, {
        error: 'id must be 1-128 chars of letters, digits, dot, underscore or hyphen, starting with a letter or digit',
        code: 'INVALID_INPUT',
      });
    }
    const callerCustomerId = typeof body.customerId === 'string' && body.customerId.trim()
      ? body.customerId.trim()
      : undefined;

    const existing = await this.load();
    if (existing) {
      // Ownership is bound at open: an id created by one customer can
      // never be adopted by another. Without this check, re-opening
      // an id returned the first customer's project — markdown and
      // all — and its delivery spent the first customer's wallet.
      if (ownershipConflict(existing.customerId, callerCustomerId)) {
        return jsonResponse(409, {
          error: 'project id belongs to a different customer',
          code: 'PROJECT_OWNERSHIP_CONFLICT',
        });
      }
      // A saved project supersedes any pending-open record a crashed
      // retry left behind (creation completed; the hold stays).
      await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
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
    if (!markdown.trim()) {
      // An empty document meters to $0.00: a free, legal delivery is
      // a billing edge agents must not be able to drive. The MCP
      // tools already refuse empty markdown; the HTTP API matches.
      return jsonResponse(400, {
        error: 'markdown is required (empty documents cannot be opened)',
        code: 'INVALID_INPUT',
      });
    }
    const ratePerUnit = Number.isFinite(Number(this.env.RATE_PER_UNIT_MINOR))
      ? Number(this.env.RATE_PER_UNIT_MINOR)
      : DEFAULT_RATE_PER_UNIT;
    const currency = this.env.CURRENCY || 'USD';

    const { counts, complexity, pageCountSource } = documentComplexityFor(markdown, body.pages);
    const priced = priceQuote(complexity.units, ratePerUnit, { currency });

    // One canonical customer id, trimmed once, used for the ledger
    // lookup, the stored project, and every later spend — a raw
    // " acct_x " must not gate against one ledger and spend from another.
    const customerId = typeof body.customerId === 'string' && body.customerId.trim()
      ? body.customerId.trim()
      : undefined;

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const ttlMs = Number.isFinite(Number(body.ttlMs)) ? Number(body.ttlMs) : undefined;

    const project = {
      ...openProject({
        id: projectId,
        markdown,
        quote: priced,
        now,
        ttlMs,
        customerId,
        rail: body.rail,
        rendererVersion: body.rendererVersion,
        budgetAmount: body.budgetAmount,
        style: body.style,
      }),
      pageCountSource,
    };

    // The funding gate (contract §2), enforced as a reservation: the
    // budget is held against the prepaid balance before work starts,
    // so the same funds cannot be promised to a second project.
    // A verified shortfall is 402; a failed lookup is a distinct
    // retryable 503. Anonymous and x402 projects skip the reserve.
    //
    // A crashed earlier attempt may have left a pending-open record
    // (funds reserved, project never saved): reconcile it before
    // reserving again, or the hold leaks forever — no project
    // exists for the alarm to clean up.
    const stalePending = await this.state.storage.get(KEY_PENDING_OPEN).catch(() => null);
    if (stalePending) {
      const released = await this.releaseCredits(stalePending);
      if (!released) {
        return jsonResponse(503, {
          error: 'a previous open attempt for this id is still being reconciled; retry shortly',
          code: 'CREDITS_LOOKUP_FAILED',
        });
      }
      await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
    }
    // Persist the pending-open record BEFORE reserving funds, and arm
    // a near alarm: any crash between reserve and save is recovered
    // by the alarm (or the next open) releasing the hold.
    await this.state.storage.put(KEY_PENDING_OPEN, project);
    await this.state.storage.setAlarm(Date.now() + 60000).catch(() => {});
    const reservation = await this.reserveCredits(project);
    if (reservation.ok === false) {
      await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
      return jsonResponse(reservation.status, {
        error: reservation.error,
        code: reservation.code,
      });
    }

    // Arm the TTL before saving: the alarm IS the TTL, and an alarm
    // for a project that failed to save is a harmless no-op on load,
    // while a saved OPEN project with no alarm never expires.
    try {
      await this.state.storage.setAlarm(project.expiresAt);
      await this.save(project);
    } catch (err) {
      if (reservation.ok) {
        const released = await this.releaseCredits(project);
        // Release failed too: keep the pending-open record so the
        // alarm (or a retry) finishes the release instead of the
        // hold leaking with no project to clean up.
        if (released) await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
      } else {
        await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
      }
      throw err;
    }
    // Creation succeeded: the hold stays, the pending record goes.
    await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});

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
    const ownership = mutationOwnershipResponse(project, body);
    if (ownership) return ownership;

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
    const ownership = mutationOwnershipResponse(project, body);
    if (ownership) return ownership;
    // Raising the budget is opening more work: reserve the increase
    // against the verified balance first. The server clock is sampled
    // AFTER that lookup, immediately before raiseBudget, so the
    // expiry guard judges the moment the change is saved (an explicit
    // body.now is still honoured as supplied).
    const resolvedAmount = body.budgetAmount == null
      ? null
      : Math.floor(Number(body.budgetAmount));
    let reserved = false;
    if (
      project.rail !== 'x402'
      && Number.isFinite(resolvedAmount)
      && resolvedAmount >= project.budget.amount
    ) {
      const reservation = await this.reserveCredits({
        ...project,
        budget: { ...project.budget, amount: resolvedAmount },
      });
      if (reservation.ok === false) {
        return jsonResponse(reservation.status, {
          error: reservation.error,
          code: reservation.code,
        });
      }
      reserved = reservation.ok === true;
    }
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    let next;
    try {
      next = raiseBudget(project, { budgetAmount: body.budgetAmount, now });
    } catch (err) {
      // The raise was refused (expiry, not a raise, invalid amount):
      // restore the previous reservation hold before propagating.
      if (reserved) await this.reserveCredits(project);
      throw err;
    }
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
    const ownership = mutationOwnershipResponse(project, body);
    if (ownership) return ownership;

    // A settled x402 payment pins this project to the revision it paid
    // for. While that checkpoint is unresolved, the delivery may only
    // complete THAT revision: repricing (replacement markdown or a
    // changed style) is refused, and the pinned revision may still
    // deliver after the TTL would otherwise have expired it — expiry
    // and abandonment must not strand a settled payment undelivered.
    const outbox = await this.loadOutbox();
    const pinned = this.settledPayment(outbox);
    if (pinned && this.deliveryRepricing(project, body)) {
      return jsonResponse(409, {
        error: 'a settled x402 payment is pinned to the earlier revision; deliver that revision instead of repricing',
        code: 'PAYMENT_UNRESOLVED',
      });
    }
    // Validate the transition inputs BEFORE any metering, settlement
    // or storage: deliverProject would reject renderedAt=-1, but only
    // after money moved. Same for the budget invariant below.
    if (
      body.renderedAt != null
      && (!Number.isFinite(Number(body.renderedAt)) || Number(body.renderedAt) < 0)
    ) {
      return jsonResponse(400, {
        error: 'renderedAt must be a non-negative epoch millisecond number',
        code: 'INVALID_INPUT',
      });
    }

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    if (isExpired(project, now) && !pinned) {
      return jsonResponse(410, { error: 'project has expired', code: 'PROJECT_EXPIRED' });
    }

    // ── validate and measure the artifact FIRST ──────────────────────
    // Decoding precedes every delivery-time revision save: a rejected
    // payload must not persist replacement markdown or a pass. The
    // measured page count (always readable — decodePdfBody rejects
    // PDFs without readable page structure) is the page term for the
    // passes below and for the final price; declared pages are never
    // the bill's basis.
    const decoded = this.decodePdfBody(body);
    if (decoded instanceof Response) return decoded;
    let validatedBytes = decoded;
    const measuredSha256 = await sha256Hex(decoded);
    const measuredPages = countPdfPages(decoded);

    // Replacement markdown is metered HERE, at the billing boundary,
    // whatever the caller did: delivering different (e.g. larger)
    // content than the last checked revision records a content pass
    // and re-prices from the new document before any price, challenge
    // or payment is computed. Identical markdown adds no pass.
    if (typeof body.markdown === 'string' && body.markdown !== project.markdown) {
      const { complexity } = documentComplexityFor(body.markdown, measuredPages);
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
      const { complexity } = documentComplexityFor(project.markdown, measuredPages);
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
    // ── measured re-price (safety net) ───────────────────────────────
    // The passes above already priced from the measured count; this
    // delta adjustment covers any path that did not (and keeps the
    // base honest if the branches above change). It touches only the
    // document base — passes keep their weights.
    if (measuredPages > 0) {
      const { complexity } = documentComplexityFor(project.markdown, measuredPages);
      if (complexity.units !== project.baseUnits) {
        const ledger = project.pendingLedger.slice();
        if (ledger.length) {
          const last = ledger.length - 1;
          ledger[last] = { ...ledger[last], documentUnits: complexity.units };
        }
        project = {
          ...project,
          baseUnits: complexity.units,
          units: meter.roundUnits(project.units + (complexity.units - project.baseUnits)),
          pages: measuredPages,
          pageCountSource: 'measured',
          pendingLedger: ledger,
        };
      }
    }
    const priced = priceQuote(project.units, project.rate.perUnit, {
      currency: project.rate.currency,
    });
    if (priced.amount > project.budget.amount) {
      return jsonResponse(402, {
        error: 'the metered total exceeds the budget',
        code: 'BUDGET_EXCEEDED',
      });
    }
    if (pinned && pinned.amount !== priced.amount) {
      return jsonResponse(409, {
        error: 'the project was repriced after settlement; the settled payment is pinned to the earlier amount',
        code: 'PAYMENT_UNRESOLVED',
      });
    }

    // ── the x402 rail: payment first, bytes second ───────────────────
    // validatedBytes was decoded and measured above, before pricing.
    if (project.rail === 'x402') {
      const x402 = createX402Adapter(this.env);
      // Never issue an unpayable challenge: without a deposit address
      // the buyer cannot pay, so refuse with a typed 503 instead of
      // a 402 carrying payTo: null.
      if (!x402.available()) {
        return jsonResponse(503, {
          error: 'x402 rail is not configured (set X402_DEPOSIT_ADDRESS)',
          code: 'NOT_CONFIGURED',
        });
      }
      // x402 settles in USDC at a 1:1 cent mapping. Labelling a EUR
      // amount as USDC cents would simply charge the wrong money.
      if (project.rate.currency !== 'USD') {
        return jsonResponse(400, {
          error: `x402 settlement is USD-only (project currency is ${project.rate.currency})`,
          code: 'INVALID_INPUT',
        });
      }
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
      // The checkpoint is bound to the exact bytes settled for: a
      // retry carrying replacement bytes (same count/markdown/style)
      // must not reuse a settlement paid for different bytes.
      const checkpoint = outbox.find((e) => (
        e.rail === 'x402'
        && e.kind === 'payment_intent'
        && e.eventId === eventId
        && e.amount === priced.amount
        && e.pdfSha256 === measuredSha256
        && e.transactionHash
      ));

      if (!checkpoint) {
        // Bytes were validated and measured before pricing; an
        // invalid payload never reaches settlement.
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

        // Persist the settlement checkpoint BEFORE the PaymentIntent
        // request: if this isolate stops during that call, the hash
        // (and the pinned revision it implies) survives, so a retry
        // resumes instead of settling again and abandonment stays
        // refused. The record result is updated in place afterwards.
        const checkpointEntry = {
          rail: 'x402',
          kind: 'payment_intent',
          eventId,
          amount: priced.amount,
          currency: priced.currency,
          transactionHash: settlement.transaction || null,
          pdfSha256: measuredSha256,
          recorded: false,
          detail: 'pending',
          at: now,
        };
        outbox.push(checkpointEntry);
        await this.saveOutbox(outbox);

        const recorded = await x402.recordPaymentIntent({
          amount: priced.amount,
          currency: priced.currency,
          transactionHash: settlement.transaction,
        });
        checkpointEntry.recorded = recorded.ok;
        checkpointEntry.detail = recorded.ok ? (recorded.paymentIntentId || null) : (recorded.error || 'not recorded');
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
    const pdfMeta = {
      key,
      stored: false,
      size: bytes.byteLength,
      // Measured server-side over the stored bytes. A caller-supplied
      // sha256/pageCount is never recorded: assertions are not
      // measurements, and the receipt's determinism claim rests on
      // this being computed here.
      sha256: measuredSha256,
      pageCount: measuredPages > 0
        ? measuredPages
        : (Number.isFinite(Number(body.pageCount)) ? Number(body.pageCount) : null),
    };
    // Cleanup intent BEFORE the bucket write: if this isolate dies
    // between the two writes, the deterministic key is already
    // recorded, so terminal cleanup can always find the object.
    await this.state.storage.put(KEY_PDF, pdfMeta);
    await this.env.PDF_BUCKET.put(key, bytes, {
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: {
        projectId: project.id,
        eventId: projectCore.billableEventId(project.id, project.rendererVersion),
        units: String(project.units),
      },
    });
    pdfMeta.stored = true;
    await this.state.storage.put(KEY_PDF, pdfMeta);

    // ── the billable event ───────────────────────────────────────────
    // The transition is computed (pure) but NOT yet persisted. First
    // the usage/spend INTENTS are made durable with their full
    // original inputs, then the DELIVERED project is saved, then the
    // intents are processed. A crash anywhere after the commit leaves
    // durable intents the alarm can finish; a crash before it leaves
    // intents for a still-OPEN project, which the flush deliberately
    // skips (nothing was delivered, nothing is billed) and a retry
    // reuses instead of duplicating — the event id is deterministic.
    const result = deliverProject(project, {
      // A pinned revision was metered and paid before expiry; its
      // billable event belongs to the settlement instant, and the
      // core expiry guard must not strand that payment at commit.
      now: pinned
        ? Math.min(now, Number(pinned.at) || now, Number(project.expiresAt) - 1)
        : now,
      renderedAt: Number.isFinite(Number(body.renderedAt)) ? Number(body.renderedAt) : undefined,
    });

    const metronome = createMetronomeAdapter(this.env);
    let metronomeEntry = null;
    let creditsEntry = null;
    if (project.rail !== 'x402') {
      metronomeEntry = outbox.find(
        (e) => e.rail === 'metronome' && e.eventId === result.event.eventId,
      ) || null;
      if (!metronomeEntry) {
        metronomeEntry = {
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
          at: result.event.occurredAt,
          attempts: 0,
        };
        outbox.push(metronomeEntry);
      }
      // The local credits mirror intent. A Checkout webhook funds the
      // balance (reserved against this project's budget at open); this
      // delivery spends from it, idempotently on the event id.
      if (project.customerId && project.customerId !== 'anonymous' && this.env.CUSTOMER_DO) {
        creditsEntry = outbox.find(
          (e) => e.rail === 'credits' && e.eventId === result.event.eventId,
        ) || null;
        if (!creditsEntry) {
          creditsEntry = {
            rail: 'credits',
            kind: 'spend',
            eventId: result.event.eventId,
            customerId: project.customerId,
            projectId: project.id,
            amount: result.event.amount,
            currency: project.rate.currency,
            recorded: false,
            detail: 'pending',
            at: result.event.occurredAt,
            attempts: 0,
          };
          outbox.push(creditsEntry);
        }
      }
    }
    await this.saveOutbox(outbox);
    await this.save(result.project);

    // One usage event per delivered project. The pending ledger here is
    // the source of truth — Metronome is told once, at delivery.
    if (metronomeEntry) {
      const ingest = await metronome.ingestUsageEvent(result.event, {
        currency: project.rate.currency,
        rendererVersion: project.rendererVersion,
      });
      metronomeEntry.recorded = ingest.ok;
      metronomeEntry.detail = ingest.dryRun ? 'dry-run' : (ingest.error || 'ingested');
      metronomeEntry.request = ingest.request || null;
      if (!ingest.ok) metronomeEntry.attempts = (metronomeEntry.attempts || 0) + 1;
      await this.saveOutbox(outbox);
    }

    // A spend failure does not unwind a delivery Metronome has already
    // ingested; the intent stays queued for the alarm retry.
    if (creditsEntry) {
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
        if (spendResponse.ok) {
          const idx = outbox.indexOf(creditsEntry);
          if (idx !== -1) outbox.splice(idx, 1);
          await this.saveOutbox(outbox);
        } else {
          creditsEntry.detail = (spendPayload && spendPayload.error) || 'spend was not recorded';
          creditsEntry.attempts = (creditsEntry.attempts || 0) + 1;
          await this.saveOutbox(outbox);
        }
      } catch (err) {
        creditsEntry.detail = String((err && err.message) || err);
        creditsEntry.attempts = (creditsEntry.attempts || 0) + 1;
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
        // True when the usage event has not been ingested yet (e.g.
        // live mode without a Metronome token): the PDF delivered,
        // but do not present the amount as charged. x402 settlement
        // is synchronous, so it is never pending.
        billingPending: project.rail === 'x402'
          ? false
          : !(metronomeEntry && metronomeEntry.recorded),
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
    const ownership = mutationOwnershipResponse(project, body);
    if (ownership) return ownership;
    // A settled x402 payment must never be stranded by abandonment:
    // money moved for this revision, so the only resolution is to
    // deliver that revision (compensation, if ever wanted, is an
    // operator action outside this state machine).
    if (this.settledPayment(await this.loadOutbox())) {
      return jsonResponse(409, {
        error: 'project has a settled x402 payment awaiting delivery; deliver the pinned revision instead of abandoning',
        code: 'PAYMENT_UNRESOLVED',
      });
    }
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const result = abandonProject(project, { now });
    await this.save(result.project);
    await this.releaseCredits(result.project);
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
    // RFC 5987: the ASCII fallback is sanitised even for legacy ids
    // created before the open-time charset rule; filename* carries
    // the exact name. A raw id in the header could otherwise break
    // (or, on lenient runtimes, inject into) the response.
    const safeId = String(project.id).replace(/[^A-Za-z0-9._-]/gu, '_');
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeId}.pdf"; filename*=UTF-8''${encodeURIComponent(`${project.id}.pdf`)}`,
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
    // The markdown is the sensitive read: a project bound to a
    // customer only hands it to a caller naming that customer.
    if (include === 'markdown' && namedCustomerId(project.customerId)) {
      const cid = request ? new URL(request.url).searchParams.get('customerId') : null;
      if (namedCustomerId(cid) !== namedCustomerId(project.customerId)) {
        return jsonResponse(409, {
          error: 'customerId does not own this project',
          code: 'PROJECT_OWNERSHIP_CONFLICT',
        });
      }
    }
    const payload = {
      project: summarise(project),
      pending: pendingUsage(project),
      event: getBillableEvent(project),
      // Trimmed outbox: retry state only. Customer ids, amounts and
      // transaction hashes stay server-side; the full entries are
      // the delivery machinery's internal record.
      outbox: outbox.map((e) => ({
        rail: e.rail,
        kind: e.kind,
        recorded: !!e.recorded,
        failed: !!e.failed,
        ...(e.detail ? { detail: e.detail } : {}),
      })),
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
      // Pending-open reconciliation: funds reserved by an open that
      // never saved, with no project record for the paths below to
      // find. Release the hold (retrying via a fresh near alarm while
      // the ledger is unreachable); a saved project makes the pending
      // record simply stale.
      const pendingOpen = await this.state.storage.get(KEY_PENDING_OPEN).catch(() => null);
      if (pendingOpen && !project) {
        const released = await this.releaseCredits(pendingOpen);
        if (released) {
          await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
        } else {
          await this.state.storage.setAlarm(Date.now() + 60000).catch(() => {});
        }
        return;
      }
      if (pendingOpen && project) {
        await this.state.storage.delete(KEY_PENDING_OPEN).catch(() => {});
      }
      if (!project) return;

      await this.flushOutbox();
      project = await this.load();
      if (!project) return;

      const now = Date.now();

      if (project.state === STATES.OPEN) {
        if (isExpired(project, now)) {
          // Never expire a project with a settled-but-undelivered x402
          // payment: the pinned revision may still deliver (the
          // delivery path exempts it from the TTL), so poll hourly
          // until it resolves instead of stranding the payment.
          if (this.settledPayment(await this.loadOutbox())) {
            await this.state.storage.setAlarm(now + 3600000);
            return;
          }
          const result = expireProject(project, { now });
          await this.save(result.project);
          await this.releaseCredits(result.project);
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

      // ABANDONED / EXPIRED: retry a failed bytes cleanup, if any, and
      // make sure the budget reservation was released.
      await this.releaseCredits(project);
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
   * never orphan an object nobody remembers. If the record itself is
   * missing, the deterministic per-project key is still deleted —
   * the key is derivable from the project id alone. Returns true
   * when there is nothing left to clean.
   */
  async deletePdf() {
    const pdf = await this.state.storage.get(KEY_PDF);
    let key = pdf && pdf.key;
    if (!key) {
      const project = await this.load().catch(() => null);
      if (project) key = this.r2Key(project.id);
    }
    if (!key) return true;
    if (!this.env.PDF_BUCKET) {
      if (pdf) await this.state.storage.delete(KEY_PDF);
      return true;
    }
    try {
      await this.env.PDF_BUCKET.delete(key);
    } catch {
      return false;
    }
    if (pdf) await this.state.storage.delete(KEY_PDF);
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
    const x402 = createX402Adapter(this.env);
    // Usage/spend intents are only executable once their project is
    // DELIVERED: before the commit they describe a delivery that may
    // never complete (crash between intent and commit), and billing
    // for it would be wrong. PaymentIntent recording is different —
    // the money already settled, so recording may proceed any time.
    const project = await this.load().catch(() => null);
    const delivered = !!project && project.state === STATES.DELIVERED;
    let changed = false;

    for (const entry of outbox) {
      if (entry.recorded || entry.failed) continue;

      // Dead-letter cap: retries are not forever. An entry that has
      // exhausted its attempts is marked failed and stops scheduling;
      // a credits spend additionally RELEASES the project's hold so
      // the balance unblocks, with the unrecorded spend left visible
      // on the entry (the debt) for operators instead of looping
      // silently against a permanently vanished ledger.
      if ((entry.attempts || 0) >= MAX_OUTBOX_ATTEMPTS) {
        entry.failed = true;
        entry.detail = `${entry.detail || 'retrying'} — retries exhausted (dead-lettered after ${entry.attempts} attempts)`;
        if (entry.rail === 'credits') {
          await this.releaseCredits({
            customerId: entry.customerId,
            id: entry.projectId,
            rail: 'metronome',
          });
          entry.detail += '; reservation released, spend unrecorded';
        }
        changed = true;
        continue;
      }

      if (entry.rail === 'x402') {
        if (entry.kind !== 'payment_intent' || !entry.transactionHash) continue;
        const recordedPI = await x402.recordPaymentIntent({
          amount: entry.amount,
          currency: entry.currency || 'USD',
          transactionHash: entry.transactionHash,
        });
        if (recordedPI.ok) {
          entry.recorded = true;
          entry.detail = recordedPI.paymentIntentId || null;
        } else {
          entry.detail = recordedPI.error || entry.detail;
          entry.attempts = (entry.attempts || 0) + 1;
        }
        changed = true;
        continue;
      }

      if (!delivered) continue;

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
        } else if (/not configured/i.test(ingest.error || '')) {
          // Permanent configuration error (e.g. no Metronome token):
          // retrying cannot fix it — dead-letter immediately instead
          // of looping forever.
          entry.failed = true;
          entry.detail = `${ingest.error} (permanent configuration error; dead-lettered)`;
          entry.attempts = (entry.attempts || 0) + 1;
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
    const reservations = (record && record.reservations) || {};
    // Single-currency ledger: amounts are summed only in the
    // record's currency. A foreign-currency grant/spend is kept on
    // the record for audit but never silently added into the USD
    // balance (entries with no currency stamp count as the record's).
    const recordCurrency = String((record && record.currency) || this.env.CURRENCY || 'USD').toUpperCase();
    const inRecordCurrency = (e) => !e.currency || String(e.currency).toUpperCase() === recordCurrency;
    const grantedMinor = grants.filter(inRecordCurrency).reduce((sum, g) => sum + Number(g.amountMinor || 0), 0);
    const spentMinor = spends.filter(inRecordCurrency).reduce((sum, s) => sum + Number(s.amountMinor || 0), 0);
    const activeReservations = Object.entries(reservations)
      .filter(([, r]) => r && r.active)
      .map(([projectId, r]) => ({
        projectId,
        amountMinor: Number(r.amountMinor || 0),
        currency: r.currency || null,
      }));
    const reservedMinor = activeReservations.reduce((sum, r) => sum + r.amountMinor, 0);
    return {
      customerId: (record && record.customerId) || fallbackCustomerId || null,
      currency: (record && record.currency) || this.env.CURRENCY || 'USD',
      grantedMinor,
      spentMinor,
      // Narration-friendly aliases: what has actually been billed so
      // far, and what is currently held by open-project reservations.
      billedSoFar: spentMinor,
      heldMinor: reservedMinor,
      reservedMinor,
      reservations: activeReservations,
      // Available to promise: granted − spent − still-reserved budgets.
      balanceMinor: grantedMinor - spentMinor - reservedMinor,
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
      reservations: {},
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
          case 'reserve':
            return await this.handleReserve(request);
          case 'release':
            return await this.handleRelease(request);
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

  /**
   * Reserve a project's budget against the available balance. One
   * active reservation per project; re-reserving adjusts its amount
   * (budget raise) against funds excluding its own current hold.
   * Without this, two projects could each pass a balance>=budget gate
   * against the same funds and spend the balance negative at delivery.
   */
  async handleReserve(request) {
    const body = await readJson(request);
    const customerId = String(body.customerId || '').trim();
    const projectId = String(body.projectId || '').trim();
    const amountMinor = Math.round(Number(body.amountMinor));
    if (!customerId) {
      return jsonResponse(400, { error: 'customerId is required', code: 'INVALID_INPUT' });
    }
    if (!projectId) {
      return jsonResponse(400, { error: 'projectId is required', code: 'INVALID_INPUT' });
    }
    if (!Number.isFinite(amountMinor) || amountMinor < 0) {
      return jsonResponse(400, { error: 'amountMinor must be a non-negative integer', code: 'INVALID_INPUT' });
    }

    const now = Number.isFinite(Number(body.at)) ? Number(body.at) : Date.now();
    const record = (await this.load()) || (await this.emptyRecord(customerId, body.currency, now));
    const summary = this.summarise(record);
    const own = ((record.reservations || {})[projectId] || {});
    const ownActive = own.active ? Number(own.amountMinor || 0) : 0;
    const availableExcludingOwn = summary.balanceMinor + ownActive;
    if (!Number.isFinite(availableExcludingOwn)) {
      return jsonResponse(503, {
        error: 'credit balance could not be verified',
        code: 'CREDITS_LOOKUP_FAILED',
      });
    }
    if (amountMinor > availableExcludingOwn) {
      return jsonResponse(402, {
        error: `insufficient credits: available ${availableExcludingOwn} minor units does not cover the ${amountMinor} reservation`,
        code: 'INSUFFICIENT_CREDITS',
        balanceMinor: availableExcludingOwn,
        reservedMinor: summary.reservedMinor,
      });
    }
    record.reservations = record.reservations || {};
    record.reservations[projectId] = {
      amountMinor,
      currency: body.currency || record.currency,
      active: true,
      at: own.at || now,
    };
    record.updatedAt = now;
    await this.save(record);
    return jsonResponse(200, {
      ok: true,
      customer: this.summarise(record),
      reserved: { projectId, amountMinor },
    });
  }

  /** Release a project's reservation (abandon/expiry). Idempotent. */
  async handleRelease(request) {
    const body = await readJson(request);
    const customerId = String(body.customerId || '').trim();
    const projectId = String(body.projectId || '').trim();
    if (!customerId || !projectId) {
      return jsonResponse(400, { error: 'customerId and projectId are required', code: 'INVALID_INPUT' });
    }
    const record = await this.load();
    if (!record || !record.reservations || !record.reservations[projectId]) {
      return jsonResponse(200, { ok: true, released: false });
    }
    const existing = record.reservations[projectId];
    if (existing.active) {
      record.reservations[projectId] = { ...existing, active: false, releasedAt: Date.now() };
      record.updatedAt = Date.now();
      await this.save(record);
    }
    return jsonResponse(200, { ok: true, released: true, customer: this.summarise(record) });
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

    // Never spend the balance negative: the spend must fit in funds
    // available to this project (its own reservation counts as its).
    const reservations = record.reservations || {};
    const ownReservation = body.projectId && reservations[body.projectId] && reservations[body.projectId].active
      ? Number(reservations[body.projectId].amountMinor || 0)
      : 0;
    const availableForSpend = this.summarise(record).balanceMinor + ownReservation;
    if (!Number.isFinite(availableForSpend)) {
      return jsonResponse(503, {
        error: 'credit balance could not be verified',
        code: 'CREDITS_LOOKUP_FAILED',
      });
    }
    if (amountMinor > availableForSpend) {
      return jsonResponse(402, {
        error: `insufficient credits: available ${availableForSpend} minor units does not cover the ${amountMinor} spend`,
        code: 'INSUFFICIENT_CREDITS',
        balanceMinor: availableForSpend,
      });
    }

    record.spends.push({
      eventId,
      projectId: body.projectId || null,
      amountMinor,
      currency: body.currency || record.currency,
      at: now,
    });
    // Settle this project's reservation: the held budget is now spent.
    if (body.projectId && reservations[body.projectId] && reservations[body.projectId].active) {
      record.reservations = {
        ...reservations,
        [body.projectId]: { ...reservations[body.projectId], active: false, settledAt: now },
      };
    }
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
    const text = await readCappedText(request);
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

/**
 * Project ownership: the customer bound at open. Two present-but-
 * different identities always conflict; a named project also cannot
 * be re-opened anonymously. (The shared API key remains the trust
 * domain — customerId is tenancy binding, not authentication.)
 */
function namedCustomerId(value) {
  return typeof value === 'string' && value.trim() && value.trim() !== 'anonymous'
    ? value.trim()
    : undefined;
}

function ownershipConflict(ownerCustomerId, callerCustomerId) {
  const owner = namedCustomerId(ownerCustomerId);
  const caller = namedCustomerId(callerCustomerId);
  return Boolean(owner || caller) && owner !== caller;
}

/**
 * Mutation guard: when a mutation names a customerId, it must be the
 * project's owner. Mutations that name none keep working (the MCP
 * surfaces' internal calls and anonymous projects), which is the
 * documented residual of the one-key model.
 */
function mutationOwnershipResponse(project, body) {
  const caller = namedCustomerId(body && body.customerId) || null;
  if (caller === null || caller === namedCustomerId(project.customerId)) return null;
  return jsonResponse(409, {
    error: 'customerId does not own this project',
    code: 'PROJECT_OWNERSHIP_CONFLICT',
  });
}

/**
 * Page count measured from the delivered bytes themselves. Page
 * objects are counted first (a crafted /Count cannot lie below the
 * number of page dicts actually present); the root /Count is the
 * fallback. Returns 0 when neither signal is readable (e.g. page
 * dicts inside compressed object streams) — the caller then keeps
 * the declared count and says so.
 */
function countPdfPages(bytes) {
  let text;
  try {
    text = new TextDecoder('latin1').decode(bytes);
  } catch {
    text = '';
    const CHUNK = 8192;
    for (let i = 0; i < bytes.byteLength; i += CHUNK) {
      text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
  }
  const pageObjects = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  if (pageObjects > 0) return pageObjects;
  let max = 0;
  for (const match of text.matchAll(/\/Count\s+(\d+)/g)) {
    const n = Number(match[1]);
    if (n > max) max = n;
  }
  return max;
}

/** SHA-256 hex over the delivered bytes — measured, never caller-supplied. */
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* JSON bodies are capped while streaming: an unbounded read lets a
 * caller exhaust the isolate before any handler validation runs. A
 * body over the cap reads as empty, so handlers answer their typed
 * 400s instead of a 500. 16 MB comfortably covers a base64 PDF. */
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

function statusForCode(code) {
  switch (code) {
    case 'INVALID_INPUT':
      return 400;
    case 'ILLEGAL_TRANSITION':
      return 409;
    case 'PROJECT_OWNERSHIP_CONFLICT':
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
