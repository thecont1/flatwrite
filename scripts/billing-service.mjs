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
import { ProjectDO } from '../workers/flatwrite-billing/src/project-do.js';
import worker from '../workers/flatwrite-billing/src/index.js';

const DEFAULT_PORT = 8789;

/** A Durable Object storage stand-in. */
function fakeStorage() {
  const map = new Map();
  let alarm = null;
  return {
    map,
    getAlarm: () => alarm,
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
    async setAlarm(at) { alarm = at; },
    async deleteAlarm() { alarm = null; },
  };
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
  const instances = new Map();

  const binding = {
    idFromName(name) { return String(name); },
    get(id) {
      if (!instances.has(id)) {
        instances.set(id, new ProjectDO({ storage: fakeStorage() }, runtimeEnv));
      }
      const instance = instances.get(id);
      return { fetch: (request) => instance.fetch(request) };
    },
  };

  const runtimeEnv = {
    DRY_RUN: "true",
    PDF_BUCKET: bucket,
    PROJECT_DO: binding,
    ...env,
  };

  return createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const url = new URL(req.url, 'http://localhost');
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
      const headers = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      res.writeHead(response.status, headers);
      res.end(payload);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err && err.message ? err.message : err), code: 'INTERNAL_ERROR' }));
    }
  });
}

const invokedDirectly = process.argv[1] &&
  (await import('node:url')).pathToFileURL((await import('node:path')).resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg !== -1 ? Number(process.argv[portArg + 1]) : DEFAULT_PORT;
  const server = createBillingService();
  server.listen(port, () => {
    process.stdout.write(`flatwrite billing service listening on http://127.0.0.1:${port} (DRY_RUN)\n`);
  });
}
