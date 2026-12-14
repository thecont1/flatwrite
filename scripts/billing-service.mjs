#!/usr/bin/env node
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
 * deliver-service — the flatwrite-deliver Worker as a local HTTP service.
 *
 * The Worker is written for the Cloudflare runtime: a Durable Object per
 * project, an R2 bucket for the bytes, and a BILLING service binding to
 * creds-billing. This adapter serves the same fetch handler over plain
 * HTTP with stand-ins for all three, so the whole metered stack runs on
 * a laptop:
 *
 *   node scripts/billing-service.mjs [--port 8789]
 *
 * The BILLING stand-in is an in-memory wallet implementing the
 * BillingRPC contract (identify/quote/authorize/commit/release) with a
 * fixed balance — the real wallet is creds-billing, and the scripted
 * integration test (scripts/creds-integration.mjs) runs both workers
 * under `wrangler dev` for the authoritative check. Prices here mirror
 * the creds-billing rate card for `flatwrite.pdf_delivery` only; they
 * exist so the flow tests can run without the sibling repo.
 */

import { createServer } from 'node:http';
import { ProjectDO } from '../workers/flatwrite-deliver/src/project-do.js';
import worker from '../workers/flatwrite-deliver/src/index.js';

const DEFAULT_PORT = 8789;

/* Mirror of creds-billing src/pricing.js → flatwrite.pdf_delivery.
 * Local stand-in only: production prices live exclusively in
 * creds-billing. */
const PDF_DELIVERY_MICROS_PER_UNIT = 20000;
const DEFAULT_BALANCE_MICROS = 1_000_000_000; // $1,000 of test credit

function pricePdfDelivery(units) {
  const qty = Number(units);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  return Math.floor(qty * PDF_DELIVERY_MICROS_PER_UNIT + 0.5);
}

/**
 * BILLING_BALANCE_MICROS accepts any non-negative integer — including
 * 0, which must mean "broke", not "unset". Only an absent value falls
 * back to the default; anything else that is not a valid amount is a
 * configuration error, not a silent reset.
 */
function configuredBalanceMicros(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_BALANCE_MICROS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`BILLING_BALANCE_MICROS must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * An in-memory BillingRPC stand-in. Same method names and result
 * shapes as the creds-billing WorkerEntrypoint; state is per-service
 * instance so each test run starts funded and empty.
 *
 * availableMicros is spendable-now: balance minus open holds minus
 * settled spends. A hold deducts at authorize, restores at release,
 * and converts to the actual charge at commit — so two concurrent
 * authorizes can never spend the same micros, and a commit settles
 * exactly once.
 */
function fakeBilling(env) {
  const balanceMicros = configuredBalanceMicros(env.BILLING_BALANCE_MICROS);
  let availableMicros = balanceMicros;
  const reservations = new Map(); // reservationId -> {accountId, estimateMicros, committed}
  let seq = 0;

  const ok = (extra = {}) => ({ ok: true, ...extra });
  const fail = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });

  return {
    /** Test hook: current spendable balance. */
    _balance: () => availableMicros,

    async identify(presentedKey) {
      if (typeof presentedKey !== 'string' || !presentedKey.startsWith('creds_live_')) {
        return fail(401, 'unauthorized');
      }
      return ok({ accountId: 'acct_local_dev', keyId: 'key_local_dev' });
    },

    async quote(service, op, quantity = 1) {
      if (service !== 'flatwrite' || op !== 'pdf_delivery') {
        return fail(400, 'unknown_op');
      }
      const micros = pricePdfDelivery(quantity);
      if (micros === null) return fail(400, 'invalid_quantity');
      return ok({ micros });
    },

    async authorize(presentedKey, request) {
      if (typeof presentedKey !== 'string' || !presentedKey.startsWith('creds_live_')) {
        return fail(401, 'unauthorized');
      }
      const { service, op, quantity = 1 } = request || {};
      if (service !== 'flatwrite' || op !== 'pdf_delivery') {
        return fail(400, 'unknown_op');
      }
      const estimateMicros = pricePdfDelivery(quantity);
      if (estimateMicros === null) return fail(400, 'invalid_quantity');
      if (estimateMicros > availableMicros) {
        return fail(402, 'insufficient_credits', { availableMicros });
      }
      const reservationId = `res_local_${++seq}`;
      // The hold deducts immediately: concurrent authorizes cannot
      // both spend the same micros.
      availableMicros -= estimateMicros;
      reservations.set(reservationId, {
        accountId: 'acct_local_dev',
        estimateMicros,
        committed: false,
      });
      return ok({
        accountId: 'acct_local_dev',
        keyId: 'key_local_dev',
        reservationId,
        estimateMicros,
      });
    },

    async commit(reservationId, accountId, request) {
      const hold = reservations.get(reservationId);
      if (!hold || hold.accountId !== accountId) {
        return fail(404, 'unknown_reservation');
      }
      if (hold.committed) {
        return ok({ chargedMicros: hold.chargedMicros, availableMicros, duplicate: true });
      }
      const { service, op, quantity = 1 } = request || {};
      if (service !== 'flatwrite' || op !== 'pdf_delivery') {
        return fail(400, 'unknown_op');
      }
      // The caller's hard cap, enforced exactly like the real wallet:
      // a rate move between quote and commit cannot debit past it.
      if (request && request.maxMicros !== undefined && request.maxMicros !== null) {
        const cap = Number(request.maxMicros);
        if (!Number.isSafeInteger(cap) || cap < 0) return fail(400, 'invalid_request');
        const priced = pricePdfDelivery(quantity);
        if (priced !== null && priced > cap) {
          return fail(402, 'budget_exceeded', { amountMicros: priced, maxMicros: cap });
        }
      }
      const chargedMicros = pricePdfDelivery(quantity);
      if (chargedMicros === null) return fail(400, 'invalid_quantity');
      // The hold converts to the actual charge: the estimate returns
      // to available and the priced amount leaves. An overrun may take
      // available negative — the next authorize is what fails.
      availableMicros += hold.estimateMicros - chargedMicros;
      hold.committed = true;
      hold.chargedMicros = chargedMicros;
      return ok({ chargedMicros, availableMicros, duplicate: false });
    },

    async release(reservationId, accountId) {
      const hold = reservations.get(reservationId);
      if (!hold || hold.accountId !== accountId) return ok({});
      if (!hold.committed) availableMicros += hold.estimateMicros;
      reservations.delete(reservationId);
      return ok({});
    },
  };
}

/** A Durable Object storage stand-in. Alarms are real timers: one
 * replaceable timer per storage (setAlarm replaces, deleteAlarm
 * cancels), dispatched to the owning instance's alarm() — without
 * this the local adapter never expires projects or purges retained
 * PDFs. */
function fakeStorage(alarmTimers) {
  const map = new Map();
  let alarm = null;
  let timer = null;
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      if (alarmTimers) alarmTimers.delete(timer);
      timer = null;
    }
  };
  const storage = {
    map,
    getAlarm: () => alarm,
    _onAlarm: null,
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
    async setAlarm(at) {
      alarm = at;
      clearTimer();
      const delay = Math.max(0, Number(at) - Date.now());
      timer = setTimeout(() => {
        if (alarmTimers) alarmTimers.delete(timer);
        timer = null;
        alarm = null;
        if (storage._onAlarm) {
          Promise.resolve()
            .then(() => storage._onAlarm())
            .catch((err) => {
              process.stderr.write(`[deliver] alarm failed: ${err && err.message ? err.message : err}\n`);
            });
        }
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      if (alarmTimers) alarmTimers.add(timer);
    },
    async deleteAlarm() { alarm = null; clearTimer(); },
  };
  return storage;
}

/** An R2 bucket stand-in. */
function fakeBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value) { objects.set(key, value); },
    async get(key) { return objects.get(key); },
    async delete(key) { objects.delete(key); },
  };
}

export function createBillingService(env = {}) {
  const bucket = fakeBucket();
  const alarmTimers = new Set();

  /** A Durable Object namespace stand-in. */
  function fakeNamespace(DOClass) {
    const instances = new Map();
    return {
      idFromName(name) { return String(name); },
      get(id) {
        if (!instances.has(id)) {
          const storage = fakeStorage(alarmTimers);
          const instance = new DOClass({ storage }, runtimeEnv);
          storage._onAlarm = () => instance.alarm();
          instances.set(id, instance);
        }
        const instance = instances.get(id);
        return { fetch: (request) => instance.fetch(request) };
      },
    };
  }

  const binding = fakeNamespace(ProjectDO);
  const billing = fakeBilling({
    // Explicit factory override first, then either environment spelling
    // — the harness's own name unprefixed, or the documented prefixed
    // one. `??` keeps an explicit 0 distinct from "unset".
    BILLING_BALANCE_MICROS: env.BILLING_BALANCE_MICROS
      ?? process.env.BILLING_BALANCE_MICROS
      ?? process.env.FLATWRITE_BILLING_BALANCE_MICROS,
  });

  /* Local configuration comes from the environment; the BILLING
   * stand-in is always present so the metered path runs without the
   * sibling creds-billing repo. `env` may still override BILLING with
   * a different fake. */
  const runtimeEnv = {
    CURRENCY: process.env.CURRENCY,
    DOWNLOAD_TOKEN_SECRET: process.env.FLATWRITE_DOWNLOAD_TOKEN_SECRET,
    API_KEY: process.env.FLATWRITE_API_KEY,
    PDF_RETENTION_MS: process.env.PDF_RETENTION_MS,
    PDF_BUCKET: bucket,
    PROJECT_DO: binding,
    BILLING: billing,
    ...env,
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const url = new URL(req.url, `http://127.0.0.1:${server.address()?.port || DEFAULT_PORT}`);
    const request = new Request(url.toString(), {
      method: req.method,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")]),
      ),
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });

    try {
      const response = await worker.fetch(request, runtimeEnv, {});
      const payload = Buffer.from(await response.arrayBuffer());
      // The money paths log here so a presenter can SEE the charge
      // land, not just trust that it did.
      if (url.pathname.includes('/deliver')) {
        process.stdout.write(`[deliver] ${req.method} ${url.pathname} -> ${response.status}\n`);
      }
      const headers = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      res.writeHead(response.status, headers);
      res.end(payload);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err && err.message ? err.message : err), code: 'INTERNAL_ERROR' }));
    }
  });
  server.on('close', () => {
    for (const timer of alarmTimers) clearTimeout(timer);
    alarmTimers.clear();
  });
  server.runtimeEnv = runtimeEnv;
  return server;
}

const invokedDirectly = process.argv[1] &&
  (await import('node:url')).pathToFileURL((await import('node:path')).resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg !== -1 ? Number(process.argv[portArg + 1]) : DEFAULT_PORT;
  const server = createBillingService();
  // Loopback only: the MCP tools and the presenter are on this machine.
  server.listen(port, '127.0.0.1', () => {
    // The artifact URL the MCP tool hands back points here unless the
    // deployment publishes one of its own.
    server.runtimeEnv.PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`;
    process.stdout.write(
      `flatwrite deliver service listening on http://127.0.0.1:${port} (local wallet stand-in)\n`,
    );
  });
}
