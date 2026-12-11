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
 * render-service — the PDF renderer as an HTTP service.
 *
 * Two operations, both stateless:
 *
 *   POST /layout   markdown + style → the layout report and the lint
 *                  findings, without the PDF bytes. This is what the
 *                  agent's iteration loop calls: it is the cheap half.
 *   POST /render   markdown + style → the PDF bytes, the report and the
 *                  findings. This is the delivery half.
 *
 * The MCP tools call this service; it never talks to the billing
 * worker. Keeping rendering and metering apart means the meter can be
 * checked and re-priced independently of the bytes.
 *
 * In production this service is a Cloudflare Worker using the Browser
 * Rendering binding. Locally it runs the same pipeline under Playwright,
 * which is why the two behave identically.
 *
 * Usage:
 *   node scripts/render-service.mjs [--port 8788]
 */

import { createServer } from 'node:http';
import { renderPdf } from './render-pdf.mjs';

const DEFAULT_PORT = 8788;
const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;

function parseArgs(argv) {
  const options = { port: DEFAULT_PORT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') options.port = Number(argv[++i]);
  }
  return options;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_MARKDOWN_BYTES) throw new Error('markdown too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('body is not valid JSON');
  }
}

/**
 * Turn a render result into the wire shape the MCP tools expect.
 */
function toResult(result) {
  return {
    pageCount: result.pdf.pageCount,
    bytes: result.pdf.bytes,
    sha256: result.pdf.sha256,
    engine: result.engine.key,
    engineVersion: result.engine.version,
    layout: result.layout,
    lint: result.lint,
  };
}

export function createRenderService() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (path === '/health' || path === '/')) {
      return json(res, 200, { ok: true, service: 'flatwrite-render', operations: ['/layout', '/render'] });
    }

    if (req.method !== 'POST' || (path !== '/layout' && path !== '/render')) {
      return json(res, 404, { error: 'not found', code: 'NOT_FOUND' });
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: String(err.message || err), code: 'INVALID_INPUT' });
    }

    const markdown = typeof body.markdown === 'string' ? body.markdown : '';
    if (!markdown.trim()) {
      return json(res, 400, { error: 'markdown is required', code: 'INVALID_INPUT' });
    }

    try {
      const result = await renderPdf({
        markdown,
        engine: body.engine || 'pagedjs',
        font: body.font,
        pageSize: body.pageSize,
        orientation: body.orientation,
        footer: body.footer,
        timeout: body.timeout || 30000,
        write: false,
      });

      const payload = toResult(result);
      if (path === '/layout') {
        return json(res, 200, { ok: true, ...payload });
      }

      return json(res, 200, {
        ok: true,
        ...payload,
        pdfBase64: result.buffer.toString('base64'),
      });
    } catch (err) {
      return json(res, 500, {
        error: String((err && err.message) || err),
        code: 'RENDER_FAILED',
      });
    }
  });
}

const invokedDirectly = process.argv[1] &&
  (await import('node:url')).pathToFileURL((await import('node:path')).resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const options = parseArgs(process.argv.slice(2));
  const server = createRenderService();
  server.listen(options.port, () => {
    process.stdout.write(`flatwrite render service listening on http://127.0.0.1:${options.port}\n`);
    process.stdout.write('  POST /layout   markdown → report + findings\n');
    process.stdout.write('  POST /render   markdown → pdf bytes + report + findings\n');
  });
}
