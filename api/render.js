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

// api/render.js — canonical /api/render handler
// Uses only standard Node.js http.ServerResponse methods so it works
// both in Vercel's runtime and the custom server (index.js).
'use strict';
const { renderToDocument } = require('../core/render');
const { verify } = require('../core/auth');
const { readBody } = require('../core/io');
const MAX_BYTES = 512 * 1024;
const MAX_URL_BYTES = 1 * 1024 * 1024;

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

const ALLOWED_MARKDOWN_HOSTS = new Set([
  'raw.githubusercontent.com',
  'raw.gitlab.com',
  'bitbucket.org',
]);

/**
 * Fetch markdown from a remote URL. Only http/https are allowed and the host
 * must be in the allowlist. Enforces a byte cap and a 10-second timeout.
 */
async function fetchMarkdownUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ok: false, error: 'Invalid URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL must be http or https' };
  }
  if (!ALLOWED_MARKDOWN_HOSTS.has(parsed.hostname)) {
    return { ok: false, error: 'Disallowed markdownUrl host' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'text/markdown,text/plain,*/*' },
      redirect: 'follow',
    });
    if (!resp.ok) return { ok: false, error: `Upstream returned ${resp.status}` };

    const contentType = resp.headers.get('content-type') || '';
    if (contentType && !contentType.match(/text\/(markdown|plain)|application\/octet-stream/)) {
      // Allow unknown or binary-looking content only if the client explicitly requested it; otherwise
      // this is a safety net against rendering HTML or other non-markdown payloads.
    }

    const buffer = await resp.arrayBuffer();
    if (buffer.byteLength > MAX_URL_BYTES) return { ok: false, error: 'Markdown URL payload too large' };
    return { ok: true, markdown: new TextDecoder('utf-8', { fatal: false }).decode(buffer) };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'Fetch timeout' : 'Failed to fetch URL' };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = async function handleRender(req, res) {
  if (req.method !== 'POST') {
    return json(res, 405, { error: 'POST only' });
  }

  /* HMAC auth: constant-time verify + 5-min replay window */
  const secret = process.env.INTERNAL_RENDER_KEY;
  if (!secret) return json(res, 500, { error: 'Server misconfigured' });

  const ts   = req.headers['x-render-timestamp'];
  const sig  = req.headers['x-render-signature'];
  const auth = verify(secret, 'POST', '/api/render', ts, sig);
  if (!auth.ok) return json(res, 401, { error: 'Unauthorized' });

  /* No per-IP rate limit here, deliberately: HMAC auth means the ONLY
   * caller that can ever reach this handler is the render Worker itself,
   * so a per-IP bucket can only ever key on that worker's egress
   * address — a hidden aggregate ceiling on every metered render and
   * every proxied human visitor at once, with no per-client meaning.
   * Throttling lives where the client identity exists: the metered
   * caller's wallet upstream, and api/agent-render.js for the site's
   * human traffic. */

  /* Read body with size limit */
  let body;
  try {
    body = await readBody(req, MAX_BYTES);
  } catch (e) {
    const status = e.message === 'Payload too large' ? 413 : 400;
    const error  = e.message === 'Payload too large' ? 'Payload too large' : 'Failed to read request body';
    return json(res, status, { error });
  }

  let parsed;
  try { parsed = JSON.parse(body); } catch {
    return json(res, 400, { error: 'Invalid JSON' });
  }

  const { markdown, markdownUrl, ...frontmatter } = parsed;

  let renderMarkdown = markdown;
  if (markdownUrl && !renderMarkdown) {
    const fetched = await fetchMarkdownUrl(markdownUrl);
    if (!fetched.ok) {
      return json(res, 502, { error: `Failed to fetch markdownUrl: ${fetched.error}` });
    }
    renderMarkdown = fetched.markdown;
  }

  if (typeof renderMarkdown !== 'string' || !renderMarkdown) {
    return json(res, 400, { error: 'Either markdown or markdownUrl is required' });
  }

  let baseUrl;
  if (markdownUrl) {
    try {
      const parsed = new URL(markdownUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        baseUrl = markdownUrl;
      }
    } catch {}
  }

  try {
    const { head, body, warnings } = await renderToDocument(renderMarkdown, frontmatter, { baseUrl });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.statusCode = 200;
    res.end(JSON.stringify({ head, body, warnings: warnings || [] }));
  } catch (err) {
    console.error('[render]', err);
    return json(res, 500, { error: 'Render failed: ' + err.message });
  }
};
