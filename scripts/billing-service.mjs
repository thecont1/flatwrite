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
 * billing-service — the billing Worker as a local HTTP service.
 *
 * The Worker is written for the Cloudflare runtime: a Durable Object per
 * project, an R2 bucket for the bytes. This adapter serves the same
 * fetch handler over plain HTTP with stand-ins for both bindings, so the
 * whole metered stack runs on a laptop:
 *
 *   node scripts/billing-service.mjs [--port 8789]
 *
 * In production this is `wrangler deploy` in workers/flatwrite-billing;
 * the request and response shapes are identical.
 */

import { createServer } from 'node:http';
import { ProjectDO, CustomerDO, isDryRun } from '../workers/flatwrite-billing/src/project-do.js';
import worker from '../workers/flatwrite-billing/src/index.js';

const DEFAULT_PORT = 8789;

/** A Durable Object storage stand-in. Alarms are real timers: one
 * replaceable timer per storage (setAlarm replaces, deleteAlarm
 * cancels), dispatched to the owning instance's alarm() — without
 * this the local adapter never expires projects, retries the
 * outbox, or purges retained PDFs. */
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
              process.stderr.write(`[billing] alarm failed: ${err && err.message ? err.message : err}\n`);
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

  /** A Durable Object namespace stand-in for either DO class. */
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
  const customerBinding = fakeNamespace(CustomerDO);

  /* Live configuration comes from the environment, so the same adapter
   * runs the demo against a real Stripe sandbox and the tests against
   * nothing. DRY_RUN defaults to true: a misconfigured start must not
   * move money. */
  const runtimeEnv = {
    DRY_RUN: process.env.FLATWRITE_DRY_RUN ?? "true",
    METRONOME_API_TOKEN: process.env.METRONOME_API_TOKEN,
    METRONOME_BASE_URL: process.env.METRONOME_BASE_URL,
    METRONOME_BILLABLE_METRIC_ID: process.env.METRONOME_BILLABLE_METRIC_ID,
    METRONOME_EVENT_TYPE: process.env.METRONOME_EVENT_TYPE,
    METRONOME_CUSTOMERS: process.env.METRONOME_CUSTOMERS,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_CHECKOUT_SUCCESS_URL: process.env.STRIPE_CHECKOUT_SUCCESS_URL,
    STRIPE_CHECKOUT_CANCEL_URL: process.env.STRIPE_CHECKOUT_CANCEL_URL,
    ALLOW_OPEN_API: process.env.FLATWRITE_ALLOW_OPEN_API,
    ALLOW_UNSIGNED_WEBHOOKS: process.env.FLATWRITE_ALLOW_UNSIGNED_WEBHOOKS,
    DOWNLOAD_TOKEN_SECRET: process.env.FLATWRITE_DOWNLOAD_TOKEN_SECRET,
    X402_DEPOSIT_ADDRESS: process.env.X402_DEPOSIT_ADDRESS,
    RATE_PER_UNIT_MINOR: process.env.RATE_PER_UNIT_MINOR,
    CURRENCY: process.env.CURRENCY,
    API_KEY: process.env.FLATWRITE_BILLING_API_KEY,
    PDF_BUCKET: bucket,
    PROJECT_DO: binding,
    CUSTOMER_DO: customerBinding,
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
      // The money paths log here so the presenter (and a judge reading
      // over their shoulder) can SEE the webhook land and the balance
      // move, not just trust that it did.
      if (
        url.pathname.startsWith('/webhooks/')
        || url.pathname.startsWith('/checkout')
        || url.pathname.startsWith('/customers/')
      ) {
        process.stdout.write(`[billing] ${req.method} ${url.pathname} -> ${response.status}\n`);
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
  // Fail closed at startup, not per request: a live local service with
  // no API key is an unauthenticated billing endpoint on whatever
  // network this machine is on (conference Wi-Fi, say). Dry-run or an
  // explicit FLATWRITE_ALLOW_OPEN_API=true opt-in may start open.
  const live = !isDryRun(server.runtimeEnv);
  if (live && !server.runtimeEnv.API_KEY && server.runtimeEnv.ALLOW_OPEN_API !== 'true') {
    process.stderr.write(
      'refusing to start live without FLATWRITE_BILLING_API_KEY '
      + '(set it, or set FLATWRITE_ALLOW_OPEN_API=true for an explicitly open local run)\n',
    );
    process.exit(1);
  }
  // Live without a Metronome token would deliver PDFs whose usage
  // events can never be ingested: receipts would read "Charged" while
  // nothing is billed. Refuse to start instead.
  if (live && !server.runtimeEnv.METRONOME_API_TOKEN) {
    process.stderr.write(
      'refusing to start live without METRONOME_API_TOKEN '
      + '(the account rail meters every delivery; set it, or run DRY_RUN for the local demo)\n',
    );
    process.exit(1);
  }
  // Loopback only: the MCP tools and the presenter are on this machine.
  server.listen(port, '127.0.0.1', () => {
    // The artifact URL the MCP tool hands back points here unless the
    // deployment publishes one of its own.
    server.runtimeEnv.PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`;
    process.stdout.write(
      `flatwrite billing service listening on http://127.0.0.1:${port} (${live ? 'LIVE — Stripe/Metronome' : 'DRY_RUN'})\n`,
    );
  });
}
