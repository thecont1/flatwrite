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

// core/public-url-fetch.js — shared SSRF-guarded public URL fetch core.
//
// Used by /api/fetch-document (raw document bytes) and /api/fetch-webpage
// (HTML/Markdown webpage bytes). The helpers are deliberately transport- and
// endpoint-agnostic: callers choose byte caps, timeouts, Accept headers,
// validation strictness, and response-admission hooks.
'use strict';

const dns = require('dns');
const dnsPromises = dns.promises;
const net = require('net');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function responseHeader(response, name) {
  if (!response || !response.headers) return null;
  if (typeof response.headers.get === 'function') return response.headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(response.headers)) {
    if (key.toLowerCase() === lower) return response.headers[key];
  }
  return null;
}

function cancelUpstreamBody(upstream) {
  if (upstream && upstream.body && typeof upstream.body.cancel === 'function') {
    try {
      const cancelled = upstream.body.cancel();
      if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
    } catch {
      // Best-effort only.
    }
  }
}

// Only trust X-Forwarded-For when the deployment is genuinely behind a
// proxy: explicit TRUST_PROXY configuration, or the Vercel platform itself
// (which always edge-proxies — there remoteAddress is never the real
// client, so failing closed would collapse every caller into one bucket).
// A direct connection lets clients spoof XFF freely, so it stays off
// everywhere else.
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
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * Best-effort private/reserved IP check. Covers RFC1918, loopback,
 * link-local, and the common IPv6 equivalents. Not exhaustive (e.g. does
 * not special-case every documented/benchmarking range) but blocks the
 * ranges that matter for SSRF defense-in-depth.
 */
function isPrivateIpV4Parts(parts) {
  if (parts.some((p) => !Number.isFinite(p))) return true; // malformed → fail closed
  if (parts[0] === 0) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 127) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT
  if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true; // 192.0.0.0/24 protocol assignments
  if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true; // 192.0.2.0/24 documentation
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true; // 198.18.0.0/15 benchmarking
  if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true; // documentation
  if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true; // documentation
  if (parts[0] >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/**
 * Expand an IPv6 address into its eight 16-bit groups as numbers.
 * Handles :: compression and an embedded dotted-decimal IPv4 tail
 * (e.g. ::ffff:127.0.0.1). Returns null when the shape is invalid.
 */
function ipv6Groups(ip) {
  let input = ip.toLowerCase();
  let tailGroups = [];
  const dotIndex = input.indexOf('.');
  if (dotIndex !== -1) {
    // Embedded IPv4 tail counts as two groups.
    const lastColon = input.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = input.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) return null;
    tailGroups = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    input = input.slice(0, lastColon + 1).replace(/:$/, '');
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = [];
  for (const part of left.concat(right)) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  if (halves.length === 2) {
    // "::" fills however many zero groups are missing.
    const missing = 8 - tailGroups.length - groups.length;
    if (missing < 0) return null;
    return left.map((p) => parseInt(p, 16))
      .concat(new Array(missing).fill(0))
      .concat(right.map((p) => parseInt(p, 16)))
      .concat(tailGroups);
  }
  if (groups.length + tailGroups.length !== 8) return null;
  return groups.concat(tailGroups);
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    return isPrivateIpV4Parts(ip.split('.').map(Number));
  }
  if (net.isIPv6(ip)) {
    const groups = ipv6Groups(ip);
    if (!groups) return true; // malformed → fail closed
    const allZero = groups.every((g) => g === 0);
    if (allZero) return true; // :: unspecified
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1 loopback
    // Link-local fe80::/10 — covers fe80 through febf numerically.
    if (groups[0] >= 0xfe80 && groups[0] <= 0xfebf) return true;
    // Unique local fc00::/7.
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // Deprecated site-local fec0::/10 and multicast ff00::/8 — never
    // legitimate document-fetch targets.
    if (groups[0] >= 0xfec0 && groups[0] <= 0xfeff) return true;
    if ((groups[0] & 0xff00) === 0xff00) return true;
    // IPv4-mapped ::ffff:a.b.c.d — regardless of whether the source
    // spelled the tail dotted or as hex groups, apply the IPv4 rules
    // to the final 32 bits.
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return isPrivateIpV4Parts([
        groups[6] >> 8, groups[6] & 0xff,
        groups[7] >> 8, groups[7] & 0xff,
      ]);
    }
    // IPv4-compatible ::a.b.c.d (::/96): network stacks route these to the
    // embedded IPv4 address — [::7f00:1] is loopback. Unspecified (::) and
    // loopback (::1) are already rejected above; everything else in this
    // space gets the IPv4 treatment.
    if (groups.slice(0, 6).every((g) => g === 0)) {
      return isPrivateIpV4Parts([
        groups[6] >> 8, groups[6] & 0xff,
        groups[7] >> 8, groups[7] & 0xff,
      ]);
    }
    // NAT64 64:ff9b::/96 embeds the IPv4 destination in the final 32 bits.
    if (groups[0] === 0x0064 && groups[1] === 0xff9b &&
        groups.slice(2, 6).every((g) => g === 0)) {
      return isPrivateIpV4Parts([
        groups[6] >> 8, groups[6] & 0xff,
        groups[7] >> 8, groups[7] & 0xff,
      ]);
    }
    // 6to4 2002::/16 embeds the IPv4 destination in groups 1–2.
    if (groups[0] === 0x2002) {
      return isPrivateIpV4Parts([
        groups[1] >> 8, groups[1] & 0xff,
        groups[2] >> 8, groups[2] & 0xff,
      ]);
    }
    return false;
  }
  return true; // unrecognized shape → fail closed
}

/**
 * Validate the URL the user wants fetched. Rejects non-http(s) protocols,
 * localhost, and private/reserved network targets (including a DNS-rebinding
 * guard that resolves hostnames before allowing them through). Every redirect
 * hop goes through this same validation before it is fetched.
 *
 * Options:
 *   rejectUserinfo  — reject URLs carrying username/password (webpage import).
 *   stripFragment   — remove the fragment before validation/fetch (webpage).
 *   dnsFailureReason— stable reason token for callers that map DNS failures.
 */
async function validatePublicUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'URL is required', reason: 'invalid_url' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL', reason: 'invalid_url' };
  }
  if (options.stripFragment) parsed.hash = '';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL must be http or https', reason: 'invalid_url' };
  }
  if (options.rejectUserinfo && (parsed.username || parsed.password)) {
    return { ok: false, error: 'URL credentials are not allowed', reason: 'invalid_url' };
  }

  // WHATWG URL keeps IPv6 literals bracketed; net.isIP expects the bare form.
  const hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '0.0.0.0') {
    return { ok: false, error: 'Localhost URLs are not allowed', reason: 'private_target' };
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      return { ok: false, error: 'Private network addresses are not allowed', reason: 'private_target' };
    }
    return { ok: true, url: parsed };
  }

  // DNS-rebinding guard: resolve the hostname and reject if *any* resolved
  // address (IPv4 or IPv6) is private/reserved. The resolved set is returned
  // so the pre-fetch recheck can compare against it.
  let addresses;
  try {
    addresses = await resolveHostAddresses(hostname);
  } catch {
    return {
      ok: false,
      error: 'Could not resolve host',
      reason: options.dnsFailureReason || 'dns_failure',
    };
  }
  if (!addresses.length) {
    return {
      ok: false,
      error: 'Could not resolve host',
      reason: options.dnsFailureReason || 'dns_failure',
    };
  }
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      return { ok: false, error: 'URL resolves to a private network address', reason: 'private_target' };
    }
  }

  return { ok: true, url: parsed, addresses: addresses.map((entry) => entry.address) };
}

/**
 * Resolve a hostname with the best mechanism the runtime offers:
 *   1. dns.lookup(hostname, { all: true }) — Node.js (Vercel, index.js,
 *      the dev server). Follows the OS resolver, IPv4+IPv6 in one call.
 *   2. dns.promises.resolve4/resolve6 — Cloudflare Workers, where
 *      node:dns.lookup is not implemented (throws "Not implemented") but
 *      resolve4/resolve6 work and each query counts as a subrequest.
 */
async function resolveHostAddresses(hostname) {
  try {
    return await dnsPromises.lookup(hostname, { all: true });
  } catch (lookupErr) {
    if (typeof lookupErr === 'object' && lookupErr !== null &&
        (lookupErr.code === 'ERR_NOT_IMPLEMENTED' /* Node semver */ ||
         /not implemented/i.test(String(lookupErr.message || lookupErr)))) {
      const [v4, v6] = await Promise.all([
        dnsPromises.resolve4(hostname).catch(() => []),
        dnsPromises.resolve6(hostname).catch(() => []),
      ]);
      return [
        ...v4.map((address) => ({ address, family: 4 })),
        ...v6.map((address) => ({ address, family: 6 })),
      ];
    }
    throw lookupErr;
  }
}

/**
 * Cheap DNS-TOCTOU mitigation. Validation resolves the hostname; fetch()
 * resolves it again independently, so a TTL-0 alternating-DNS attacker can
 * in principle land the connection on a private address after a public
 * verdict. Re-resolving immediately before connect and requiring (a) no
 * private results and (b) overlap with the validated set shrinks the window
 * to subresolver cache behavior without rejecting legitimate CDN rotation,
 * which normally keeps some records stable across seconds. It does not
 * close the window — see TECH-SPEC §5 — and literal-IP URLs skip it because
 * there is nothing to rebind.
 */
async function recheckDnsStability(parsedUrl, validatedAddresses, options = {}) {
  if (!Array.isArray(validatedAddresses) || validatedAddresses.length === 0) return;
  const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (net.isIP(hostname)) return;
  let fresh;
  try {
    fresh = await resolveHostAddresses(hostname);
  } catch {
    throw httpError(502, 'Could not resolve host', options.codes && options.codes.dnsFailure);
  }
  const freshAddresses = fresh.map((entry) => entry.address);
  for (const address of freshAddresses) {
    if (isPrivateIp(address)) {
      throw httpError(400, 'URL resolves to a private network address', options.codes && options.codes.privateTarget);
    }
  }
  if (!freshAddresses.some((address) => validatedAddresses.includes(address))) {
    throw httpError(502, 'DNS answers changed during validation; refusing to fetch', options.codes && options.codes.changed);
  }
}

async function readBodyWithCap(upstream, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 25 * 1024 * 1024;
  const tooLargeStatus = options.tooLargeStatus || 413;
  const tooLargeMessage = options.tooLargeMessage || 'Document is too large (25 MB max)';
  const tooLargeCode = options.tooLargeCode || 'TOO_LARGE';
  if (!upstream.body || typeof upstream.body.getReader !== 'function') {
    throw httpError(502, 'Upstream response body could not be read.', 'UPSTREAM_ERROR');
  }

  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        const cancelled = reader.cancel();
        if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
      } catch {
        // Cancellation is best-effort; the 413 is the meaningful result.
      }
      throw httpError(tooLargeStatus, tooLargeMessage, tooLargeCode);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Bounded body reader that can classify a bounded prefix without consuming the
 * stream twice. `onPrefix` is called once with at most `prefixBytes` bytes —
 * either when the prefix fills or when the body ends — and may return a
 * caller-owned `kind` token. The whole stream is still capped by maxBytes.
 */
async function readBodyWithAdmission(upstream, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 25 * 1024 * 1024;
  const prefixBytes = Number.isFinite(options.prefixBytes) ? options.prefixBytes : 4096;
  const tooLargeStatus = options.tooLargeStatus || 413;
  const tooLargeMessage = options.tooLargeMessage || 'Response is too large';
  const tooLargeCode = options.tooLargeCode || 'TOO_LARGE';
  if (!upstream.body || typeof upstream.body.getReader !== 'function') {
    throw httpError(502, 'Upstream response body could not be read.', 'UPSTREAM_ERROR');
  }
  if (typeof options.onPrefix !== 'function') {
    throw new Error('readBodyWithAdmission requires onPrefix');
  }

  const reader = upstream.body.getReader();
  const chunks = [];
  const prefixChunks = [];
  let total = 0;
  let prefixTotal = 0;
  let classified = false;
  let kind;

  const cancelReader = () => {
    try {
      const cancelled = reader.cancel();
      if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
    } catch {
      // Best-effort only.
    }
  };

  const classify = async (final) => {
    if (classified) return;
    classified = true;
    const prefix = Buffer.concat(prefixChunks).subarray(0, prefixBytes);
    const result = await options.onPrefix(prefix, { final, total });
    if (result && typeof result === 'object' && 'kind' in result) kind = result.kind;
    else if (result !== undefined) kind = result;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        cancelReader();
        throw httpError(tooLargeStatus, tooLargeMessage, tooLargeCode);
      }
      chunks.push(Buffer.from(value));
      if (!classified) {
        prefixChunks.push(Buffer.from(value));
        prefixTotal += value.byteLength;
        if (prefixTotal >= prefixBytes) await classify(false);
      }
    }
    await classify(true);
  } catch (err) {
    cancelReader();
    throw err;
  }

  return { body: Buffer.concat(chunks), kind };
}

/**
 * Fetch a public URL with manual redirect handling. Unlike a convenience
 * fetch(), every redirect target is resolved against the current URL and
 * passed through the caller's validator before the next request. This closes
 * the public-URL → redirect → private-address bypass.
 *
 * Options:
 *   signal, accept, userAgent, maxBytes, redirectLimit, redirectStatuses,
 *   validateUrl(urlString) -> {ok,url,addresses,error,reason},
 *   validationError(validated) -> Error,
 *   dnsStability { codes: { privateTarget, dnsFailure, changed } },
 *   admission { prepare(ctx) },
 *   readBody(upstream, ctx) -> Buffer | { body, kind },
 *   tooLargeMessage / tooLargeCode.
 */
async function fetchPublicUrl(validatedInitial, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 25 * 1024 * 1024;
  const redirectLimit = Number.isFinite(options.redirectLimit) ? options.redirectLimit : 5;
  const redirectStatuses = options.redirectStatuses || REDIRECT_STATUSES;
  const accept = options.accept || '*/*';
  const userAgent = options.userAgent || 'FlatWrite/1.0';
  const tooLargeMessage = options.tooLargeMessage || 'Response is too large';
  const tooLargeCode = options.tooLargeCode || 'TOO_LARGE';
  const validateUrl = options.validateUrl || ((urlString) => validatePublicUrl(urlString, options.validateOptions || {}));
  const validationError = options.validationError || ((validated) => httpError(400, validated.error, validated.reason));

  let currentUrl = validatedInitial.url;
  let currentAddresses = validatedInitial.addresses;
  let redirectHops = 0;
  const deadline = Number.isFinite(options.deadline) ? options.deadline : null;
  const assertDeadline = () => {
    if (deadline !== null && Date.now() > deadline) {
      throw httpError(504, 'Request timed out', 'TIMEOUT');
    }
  };

  for (;;) {
    assertDeadline();
    await recheckDnsStability(currentUrl, currentAddresses, options.dnsStability || {});
    assertDeadline();
    const upstream = await fetch(currentUrl.toString(), {
      signal: options.signal,
      redirect: 'manual',
      headers: {
        'Accept': accept,
        'User-Agent': userAgent,
      },
    });
    try {
      assertDeadline();
    } catch (err) {
      cancelUpstreamBody(upstream);
      throw err;
    }

    if (redirectStatuses.has(upstream.status)) {
      const location = responseHeader(upstream, 'location');
      if (!location) {
        cancelUpstreamBody(upstream);
        throw httpError(502, 'Source URL returned a redirect without a Location header', 'UPSTREAM_ERROR');
      }
      if (redirectHops >= redirectLimit) {
        cancelUpstreamBody(upstream);
        throw httpError(502, 'Source URL returned too many redirects', 'UPSTREAM_ERROR');
      }
      redirectHops += 1;

      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        cancelUpstreamBody(upstream);
        throw httpError(502, 'Source URL returned an invalid redirect', 'UPSTREAM_ERROR');
      }
      let validated;
      try {
        validated = await validateUrl(nextUrl);
        assertDeadline();
      } catch (err) {
        cancelUpstreamBody(upstream);
        throw err;
      }
      if (!validated.ok) {
        cancelUpstreamBody(upstream);
        throw validationError(validated);
      }
      currentUrl = validated.url;
      currentAddresses = validated.addresses;

      // Redirect responses normally have no meaningful body, but cancelling is
      // important for unusual upstreams and keeps the socket reusable in Node.
      cancelUpstreamBody(upstream);
      continue;
    }

    if (!upstream.ok) {
      cancelUpstreamBody(upstream);
      throw httpError(
        upstream.status === 404 ? 404 : 502,
        `Source URL returned ${upstream.status}`,
        'UPSTREAM_ERROR',
      );
    }

    const contentLength = parseInt(responseHeader(upstream, 'content-length') || '', 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      cancelUpstreamBody(upstream);
      throw httpError(413, tooLargeMessage, tooLargeCode);
    }

    const ctx = {
      upstream,
      response: upstream,
      contentType: responseHeader(upstream, 'content-type') || '',
      finalUrl: currentUrl.toString(),
      finalParsedUrl: currentUrl,
      redirectCount: redirectHops,
      maxBytes,
      signal: options.signal,
    };

    let admissionResult;
    let bodyResult;
    try {
      if (options.admission && typeof options.admission.prepare === 'function') {
        admissionResult = await options.admission.prepare(ctx);
      }
      assertDeadline();

      if (typeof options.readBody === 'function') {
        bodyResult = await options.readBody(upstream, ctx);
      } else {
        bodyResult = {
          body: await readBodyWithCap(upstream, {
            maxBytes,
            tooLargeStatus: 413,
            tooLargeMessage,
            tooLargeCode,
          }),
        };
      }
      assertDeadline();
    } catch (err) {
      cancelUpstreamBody(upstream);
      throw err;
    }

    const body = Buffer.isBuffer(bodyResult) ? bodyResult : bodyResult.body;
    return {
      body,
      buffer: body,
      contentType: ctx.contentType,
      finalUrl: ctx.finalUrl,
      finalParsedUrl: ctx.finalParsedUrl,
      redirectCount: redirectHops,
      status: upstream.status,
      kind: (bodyResult && bodyResult.kind) || (admissionResult && admissionResult.kind) || null,
      admission: admissionResult || null,
    };
  }
}

module.exports = {
  REDIRECT_STATUSES,
  cancelUpstreamBody,
  fetchPublicUrl,
  getClientIp,
  httpError,
  isPrivateIp,
  readBodyWithAdmission,
  readBodyWithCap,
  recheckDnsStability,
  resolveHostAddresses,
  responseHeader,
  validatePublicUrl,
};
