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

// api/fetch-webpage.js — canonical /api/fetch-webpage handler
//
// Fetches a public webpage or Markdown/plain-text URL and returns the raw
// bytes to the browser. HTML/Markdown conversion intentionally happens in the
// browser (public/webpage-import.js); this endpoint only performs the bounded,
// SSRF-guarded fetch and content admission.
'use strict';

const { readBody } = require('../core/io');
const { createRateLimiter } = require('../core/rate-limit');
const {
  fetchPublicUrl,
  getClientIp,
  httpError,
  readBodyWithAdmission,
  validatePublicUrl,
} = require('../core/public-url-fetch');

const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_TARGET_URL_LENGTH = 4096;
const MAX_WEBPAGE_BYTES = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;
const WEBPAGE_ACCEPT = 'text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, text/plain;q=0.4, */*;q=0.1';
const WEBPAGE_USER_AGENT = 'FlatWrite/1.0 (webpage importer)';

// Endpoint-independent bucket: webpage import failures/abuse must not starve
// document imports, and vice versa.
const limiter = createRateLimiter({ windowMs: 60_000, max: 20 });

const HTML_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'application/html']);
const MARKDOWN_CONTENT_TYPES = new Set(['text/markdown', 'text/x-markdown']);
const GENERIC_CONTENT_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);
const TEXT_EXTENSIONS = /\.(?:md|markdown|txt)$/i;

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function sendError(res, status, code, error, extra) {
  json(res, status, Object.assign({ ok: false, code, error }, extra || {}));
}

function webpageImportDisabled() {
  const value = String(process.env.WEBPAGE_IMPORT_ENABLED || '').trim().toLowerCase();
  return value === '0' || value === 'false' || value === 'off';
}

function normalizedMime(contentType) {
  return String(contentType || '').split(';', 1)[0].trim().toLowerCase();
}

function finalPathHasTextExtension(parsedUrl) {
  const rawSegment = parsedUrl.pathname.split('/').pop() || '';
  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // Keep the undecoded form; the regex simply will not match encoded dots.
  }
  return TEXT_EXTENSIONS.test(decoded);
}

function declaredWebpageKind(contentType, parsedUrl) {
  const mime = normalizedMime(contentType);
  if (HTML_CONTENT_TYPES.has(mime)) return 'html';
  if (MARKDOWN_CONTENT_TYPES.has(mime)) return 'markdown';
  // text/plain is ambiguous: docs hosts content-negotiate Markdown as
  // text/plain, plain-text pages are valid Markdown, and some servers
  // mislabel HTML as text/plain — defer to the body sniff.
  if (mime === 'text/plain') return null;
  if (GENERIC_CONTENT_TYPES.has(mime)) return null;
  return 'unsupported';
}

function looksLikeHtmlPrefix(prefix) {
  const text = prefix.toString('utf8').replace(/^\uFEFF/, '');
  return /^\s*(?:<!doctype\s+html|<html(?:\s|>))/i.test(text);
}

function classifyWebpagePrefix(prefix, ctx) {
  if (prefix.length === 0 && ctx.final) {
    throw httpError(502, 'The URL returned an empty body.', 'UPSTREAM_ERROR');
  }
  const declared = declaredWebpageKind(ctx.contentType, ctx.finalParsedUrl);
  if (declared === 'html' || declared === 'markdown') return { kind: declared };
  if (declared === 'unsupported') {
    throw httpError(415, 'Unsupported content type', 'UNSUPPORTED_CONTENT');
  }
  if (looksLikeHtmlPrefix(prefix)) return { kind: 'html' };
  const mime = normalizedMime(ctx.contentType);
  // Non-HTML text/plain is Markdown-safe (prose is valid Markdown), and a
  // .md/.markdown/.txt URL served as octet-stream is likewise Markdown.
  if (mime === 'text/plain' || finalPathHasTextExtension(ctx.finalParsedUrl)) {
    return { kind: 'markdown' };
  }
  throw httpError(415, 'Unsupported content type', 'UNSUPPORTED_CONTENT');
}

function normalizeHostname(host) {
  let value = String(host || '').trim().toLowerCase();
  if (!value) return '';
  if (value.charAt(0) === '[') {
    const end = value.indexOf(']');
    value = end === -1 ? value.slice(1) : value.slice(1, end);
  } else {
    value = value.split(':', 1)[0];
  }
  return value.replace(/\.$/, '');
}

function requestHost(req) {
  if (req && typeof req.host === 'string' && req.host) return req.host;
  const headers = req && req.headers;
  if (headers && typeof headers.host === 'string' && headers.host) return headers.host;
  return '';
}

function isFlatwriteHost(hostname) {
  const host = normalizeHostname(hostname);
  return host === 'flatwrite.md' || host.endsWith('.flatwrite.md');
}

function isSelfTargetUrl(parsedUrl, req) {
  const target = normalizeHostname(parsedUrl.hostname);
  if (!target) return false;
  if (isFlatwriteHost(target)) return true;

  const configured = normalizeHostname(process.env.FLATWRITE_PUBLIC_HOST || '');
  if (configured && target === configured) return true;

  const current = normalizeHostname(requestHost(req));
  return Boolean(current && target === current);
}

function safeHeaderValue(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/[^\x20-\x7E]/g, '');
  return cleaned.trim() ? cleaned : null;
}

function validationErrorForWebpage(validated) {
  if (validated.reason === 'invalid_url') {
    return httpError(400, validated.error, 'INVALID_URL');
  }
  if (validated.reason === 'private_target') {
    return httpError(400, validated.error, 'PRIVATE_TARGET');
  }
  if (validated.reason === 'self_target') {
    return httpError(400, validated.error, 'SELF_TARGET');
  }
  return httpError(502, validated.error || 'Could not fetch the URL.', 'UPSTREAM_ERROR');
}

function sendValidationError(res, validated) {
  const err = validationErrorForWebpage(validated);
  sendError(res, err.status, err.code, err.message);
}

function createCancellationScope(req, res) {
  const controller = new AbortController();
  let timeout = null;
  let cleanedUp = false;

  const responseUnfinished = () => !res || (res.writableFinished !== true && res.writableEnded !== true);
  const onClientClose = () => {
    if (responseUnfinished()) controller.abort();
  };
  const addCloseListener = (emitter, event) => {
    if (emitter && typeof emitter.on === 'function') emitter.on(event, onClientClose);
  };
  const removeCloseListener = (emitter, event) => {
    if (!emitter) return;
    if (typeof emitter.off === 'function') emitter.off(event, onClientClose);
    else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, onClientClose);
  };

  addCloseListener(res, 'close');

  const scope = {
    controller,
    deadline: null,
    addCloseListener,
    armDeadline() {
      if (scope.deadline !== null) return;
      scope.deadline = Date.now() + UPSTREAM_TIMEOUT_MS;
      timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    },
    cleanup() {
      if (cleanedUp) return;
      cleanedUp = true;
      if (timeout) clearTimeout(timeout);
      removeCloseListener(req, 'close');
      removeCloseListener(req, 'aborted');
      removeCloseListener(res, 'close');
    },
  };
  return scope;
}

async function handleFetchWebpageRequest(req, res, cancellation) {
  if (req.method !== 'POST') {
    return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'POST only');
  }

  if (webpageImportDisabled()) {
    return sendError(res, 503, 'DISABLED', 'Webpage import is temporarily unavailable.');
  }

  const ip = getClientIp(req);
  const { allowed, remaining, resetMs } = limiter.check(ip);
  if (!allowed) {
    const retryAfter = Math.ceil(resetMs / 1000);
    res.setHeader('Retry-After', String(retryAfter));
    res.setHeader('X-RateLimit-Limit', '20');
    res.setHeader('X-RateLimit-Remaining', '0');
    return sendError(res, 429, 'RATE_LIMITED', 'Rate limit exceeded', { retryAfter });
  }
  res.setHeader('X-RateLimit-Limit', '20');
  res.setHeader('X-RateLimit-Remaining', String(remaining));

  let body;
  try {
    body = await readBody(req, MAX_REQUEST_BYTES);
  } catch (e) {
    if (e && e.message === 'Payload too large') {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Payload too large');
    }
    return sendError(res, 400, 'INVALID_REQUEST', 'Failed to read request body');
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return sendError(res, 400, 'INVALID_REQUEST', 'Invalid JSON');
  }

  if (!parsed || typeof parsed.url !== 'string' || !parsed.url.trim()) {
    return sendError(res, 400, 'INVALID_REQUEST', 'URL is required');
  }

  const withoutFragment = parsed.url.split('#', 1)[0];
  if (withoutFragment.length > MAX_TARGET_URL_LENGTH) {
    return sendError(res, 400, 'INVALID_URL', 'URL is too long');
  }

  const validateOptions = {
    rejectUserinfo: true,
    stripFragment: true,
    dnsFailureReason: 'upstream_error',
  };
  const validateTarget = async (urlString) => {
    const validated = await validatePublicUrl(urlString, validateOptions);
    if (!validated.ok) return validated;
    if (isSelfTargetUrl(validated.url, req)) {
      return {
        ok: false,
        error: 'This URL points back to FlatWrite and cannot be imported.',
        reason: 'self_target',
      };
    }
    return validated;
  };

  const { controller, addCloseListener } = cancellation;
  cancellation.armDeadline();

  let validated;
  try {
    validated = await validateTarget(withoutFragment);
    if (Date.now() > cancellation.deadline) {
      throw httpError(504, 'Webpage import timed out. Try again or check the URL.', 'TIMEOUT');
    }
  } catch (err) {
    if (err && err.code === 'TIMEOUT') {
      return sendError(res, err.status, err.code, err.message);
    }
    console.error('[fetch-webpage] initial validation failure:', err && (err.name || err.code || 'Error'));
    return sendError(res, 502, 'UPSTREAM_ERROR', 'Could not fetch the URL.');
  }
  if (!validated.ok) {
    return sendValidationError(res, validated);
  }
  addCloseListener(req, 'close');
  addCloseListener(req, 'aborted');

  let fetched;
  try {
    fetched = await fetchPublicUrl(validated, {
      signal: controller.signal,
      deadline: cancellation.deadline,
      maxBytes: MAX_WEBPAGE_BYTES,
      accept: WEBPAGE_ACCEPT,
      userAgent: WEBPAGE_USER_AGENT,
      tooLargeMessage: 'Fetched webpage is too large (4 MiB max)',
      tooLargeCode: 'TOO_LARGE',
      validateUrl: validateTarget,
      validationError: validationErrorForWebpage,
      dnsStability: {
        codes: {
          privateTarget: 'PRIVATE_TARGET',
          dnsFailure: 'UPSTREAM_ERROR',
          changed: 'UPSTREAM_ERROR',
        },
      },
      admission: {
        prepare: async ({ contentType, finalParsedUrl }) => {
          const declared = declaredWebpageKind(contentType, finalParsedUrl);
          if (declared === 'unsupported') {
            throw httpError(415, 'Unsupported content type', 'UNSUPPORTED_CONTENT');
          }
          return { kind: declared, sniff: declared === null };
        },
      },
      readBody: (upstream, ctx) => readBodyWithAdmission(upstream, {
        maxBytes: MAX_WEBPAGE_BYTES,
        prefixBytes: 4096,
        tooLargeStatus: 413,
        tooLargeMessage: 'Fetched webpage is too large (4 MiB max)',
        tooLargeCode: 'TOO_LARGE',
        onPrefix: async (prefix, info) => classifyWebpagePrefix(prefix, {
          contentType: ctx.contentType,
          finalParsedUrl: ctx.finalParsedUrl,
          final: info.final,
        }),
      }),
    });
  } catch (err) {
    const timedOut = err && (err.name === 'AbortError' || err.code === 'TIMEOUT');
    if (timedOut) {
      return sendError(res, 504, 'TIMEOUT', 'Webpage import timed out. Try again or check the URL.');
    }
    if (err && err.status && err.code) {
      return sendError(res, err.status, err.code, err.message || 'Could not fetch the URL.');
    }
    if (err && err.status) {
      return sendError(res, err.status, 'UPSTREAM_ERROR', err.message || 'Could not fetch the URL.');
    }
    // Transport/runtime failures can embed resolver or socket detail. Log the
    // hostname plus error class only — never the full URL or query string.
    console.error('[fetch-webpage] upstream fetch failure:', validated.url.hostname, err && (err.name || err.code || 'Error'));
    return sendError(res, 502, 'UPSTREAM_ERROR', 'Could not fetch the URL.');
  }

  const responseBody = fetched && fetched.body;
  if (!responseBody || responseBody.length === 0) {
    return sendError(res, 502, 'UPSTREAM_ERROR', 'The URL returned an empty body.');
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  const sourceUrl = safeHeaderValue(fetched.finalUrl);
  if (sourceUrl) res.setHeader('X-Flatwrite-Source-Url', sourceUrl);
  const sourceType = safeHeaderValue(fetched.contentType);
  if (sourceType) res.setHeader('X-Flatwrite-Source-Content-Type', sourceType);
  res.setHeader('X-Flatwrite-Upstream-Status', String(fetched.status));
  res.setHeader('X-Flatwrite-Webpage-Kind', fetched.kind || 'html');
  res.setHeader('X-Flatwrite-Redirect-Count', String(fetched.redirectCount || 0));
  res.setHeader('Cache-Control', 'no-store');
  res.end(responseBody);
}


module.exports = async function handleFetchWebpage(req, res) {
  const cancellation = createCancellationScope(req, res);
  try {
    return await handleFetchWebpageRequest(req, res, cancellation);
  } finally {
    cancellation.cleanup();
  }
};
