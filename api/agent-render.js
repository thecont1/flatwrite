// api/agent-render.js — same-origin proxy for the metered render API.
//
// Companion to api/agent-assist.js: the site's WebMCP tools call this
// instead of minting an anonymous token. The site's own funded
// creds_live_ key rides server-side, so human usage on flatwrite.md
// stays free while every call is metered to FlatWrite's wallet.
// Agents calling flatwrite.creds.im/v1/render directly need their own
// creds_live_ key — there is no anonymous path.
//
// Env: FLATWRITE_CREDS_KEY (required), FLATWRITE_API_BASE (optional
// override, default https://flatwrite.creds.im), TRUST_PROXY (optional —
// X-Forwarded-For is also trusted automatically on Vercel, where the
// socket address is never the real client).
'use strict';

const { readBody } = require('../core/io');
const { createRateLimiter } = require('../core/rate-limit');

const MAX_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;

// 60 renders per minute per caller IP — matches /api/render's budget.
const limiter = createRateLimiter({ windowMs: 60_000, max: 60 });

// Only trust X-Forwarded-For when the deployment is genuinely behind a
// proxy: explicit TRUST_PROXY configuration, or the Vercel platform itself
// (which always edge-proxies — there remoteAddress is never the real
// client, so failing closed would collapse every caller into one bucket).
// Matches api/fetch-document.js.
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true'
  || process.env.VERCEL === '1';

// The client-IP precedence is platform-aware because no header is
// trustworthy everywhere:
//
//   - CF-Connecting-IP is overwritten by Cloudflare's edge, so it is the
//     one unspoofable client identifier — but ONLY where Cloudflare is
//     verifiably the ingress. The Worker shim attests that with a
//     server-side `cfWorker` property no client can influence. There the
//     header is always the real client and outranks everything, including
//     a TRUST_PROXY flag set in error (an operator copying config between
//     platforms). Everywhere else — Vercel passthrough, direct origin —
//     the header is caller-controlled and must never be consulted, or a
//     caller rotating spoofed values would never hit the limit.
//   - X-Forwarded-For is trusted only where the platform or a declared
//     proxy overwrites/appends it correctly: Vercel's edge overwrites it
//     (anti-spoofing, per Vercel docs), or the operator opts in with
//     TRUST_PROXY behind their own proxy.
//   - Otherwise the socket wins: on the Worker the shim mirrors
//     cf-connecting-ip into it; off a proxy it is the direct peer.
function getClientIp(req) {
  if (req.cfWorker === true) {
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return String(cf).split(',')[0].trim();
  }
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
  }
  return req.socket && req.socket.remoteAddress || 'unknown';
}

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

// A foreign web page can POST here with Content-Type: text/plain — a
// "simple" request no CORS preflight ever blocks — and the response
// being unreadable to it does not matter: the site's wallet is already
// spent. Reject anything that is verifiably a cross-site browser call
// BEFORE it costs rate-limit budget or money. Non-browser clients (the
// Bruno collection, scripts) send neither Sec-Fetch-Site nor Origin and
// pass, as documented; the site's own pages are same-origin and pass.
function isCrossSiteBrowserRequest(req) {
  const sfs = req.headers['sec-fetch-site'];
  if (sfs) return String(sfs).trim().toLowerCase() === 'cross-site';
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(String(origin)).host !== String(req.headers.host || '');
    } catch {
      return true;
    }
  }
  return false;
}

module.exports = async function handleAgentRender(req, res) {
  if (req.method !== 'POST') {
    return json(res, 405, { error: 'POST only' });
  }

  const credsKey = process.env.FLATWRITE_CREDS_KEY;
  if (!credsKey) return json(res, 500, { error: 'Server misconfigured' });

  if (isCrossSiteBrowserRequest(req)) {
    return json(res, 403, { error: 'Cross-site browser requests are not accepted' });
  }

  const ip = getClientIp(req);
  const { allowed, remaining, resetMs } = limiter.check(ip);
  if (!allowed) {
    const retryAfter = Math.ceil(resetMs / 1000);
    res.setHeader('Retry-After', String(retryAfter));
    res.setHeader('X-RateLimit-Limit', '60');
    res.setHeader('X-RateLimit-Remaining', '0');
    return json(res, 429, { error: 'Rate limit exceeded', retryAfter });
  }
  res.setHeader('X-RateLimit-Limit', '60');
  res.setHeader('X-RateLimit-Remaining', String(remaining));

  let body;
  try {
    body = await readBody(req, MAX_BYTES);
  } catch (e) {
    const status = e.message === 'Payload too large' ? 413 : 400;
    const error = e.message === 'Payload too large' ? 'Payload too large' : 'Failed to read request body';
    return json(res, status, { error });
  }

  const base = (process.env.FLATWRITE_API_BASE || 'https://flatwrite.creds.im').replace(/\/+$/, '');
  let upstream;
  try {
    upstream = await fetch(`${base}/v1/render`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${credsKey}`,
      },
      body,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    return json(res, 502, { error: 'Render service unreachable', code: 'UPSTREAM_UNREACHABLE' });
  }

  const text = await upstream.text();
  res.statusCode = upstream.status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(text);
};
