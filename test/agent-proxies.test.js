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
 * Same-origin agent proxies (api/agent-render.js, api/agent-assist.js).
 *
 * The rate-limit key derivation is deployment-sensitive: on Vercel the
 * socket address is never the real client, so X-Forwarded-For must be
 * trusted there (the platform overwrites it, which prevents spoofing);
 * off a proxy the socket address wins because clients can spoof XFF
 * freely. These tests drive the CommonJS handlers directly with
 * doctored socket values, varying the environment per fresh module load.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
const { EventEmitter } = require("events");

const originalFetch = globalThis.fetch;

function mockReq({ headers = {}, body = "{}", ip = "10.0.0.1", cfWorker = false } = {}) {
  const req = new EventEmitter();
  req.method = "POST";
  req.headers = Object.assign({}, headers);
  req.socket = { remoteAddress: ip };
  if (cfWorker) req.cfWorker = true; // the shim's server-side attestation
  req.destroy = () => {};
  process.nextTick(() => {
    if (body) req.emit("data", body);
    req.emit("end");
  });
  return req;
}

function mockRes() {
  const res = { _status: 200, _headers: {}, _body: null };
  res.setHeader = (k, v) => { res._headers[k] = v; };
  res.end = (d) => {
    try { res._body = JSON.parse(d); } catch { res._body = d; }
    return res;
  };
  Object.defineProperty(res, "statusCode", {
    set(v) { res._status = v; },
    get() { return res._status; },
  });
  return res;
}

/** Require a fresh copy of a proxy module under the given environment.
 * Only TRUST_PROXY/VERCEL are load-time reads; FLATWRITE_CREDS_KEY is
 * read per-request and therefore stays set for the whole test. */
function loadProxy(path, env) {
  const saved = {};
  for (const key of ["TRUST_PROXY", "VERCEL"]) {
    saved[key] = process.env[key];
    if (key in env) process.env[key] = env[key];
    else delete process.env[key];
  }
  const resolved = require.resolve(path);
  delete require.cache[resolved];
  const mod = require(path);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return mod;
}

beforeEach(() => {
  process.env.FLATWRITE_CREDS_KEY = "creds_live_site";
  globalThis.fetch = async () => new Response(JSON.stringify({ head: "", body: "ok" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

afterEach(() => {
  delete process.env.FLATWRITE_CREDS_KEY;
  globalThis.fetch = originalFetch;
});

for (const [name, path, limit] of [
  ["agent-render", "../api/agent-render.js", 60],
  ["agent-assist", "../api/agent-assist.js", 30],
]) {
  describe(`api/${name} rate-limit key`, () => {
    test(`on Vercel, distinct X-Forwarded-For clients get independent buckets`, async () => {
      const handler = loadProxy(path, { VERCEL: "1" });
      // One shared socket address — what the lambda sees for every
      // inbound request — with a distinct client XFF each time. If the
      // key were the socket, the bucket would exhaust after `limit`.
      for (let i = 0; i < limit + 5; i += 1) {
        const res = mockRes();
        await handler(mockReq({
          headers: { "x-forwarded-for": `203.0.113.${i % 250}` },
          ip: "10.0.0.1",
        }), res);
        expect(res._status).toBe(200);
      }
    });

    test(`on Vercel, one client IP is still limited`, async () => {
      const handler = loadProxy(path, { VERCEL: "1" });
      let last;
      for (let i = 0; i < limit + 1; i += 1) {
        last = mockRes();
        await handler(mockReq({
          headers: { "x-forwarded-for": "203.0.113.99" },
          ip: "10.0.0.1",
        }), last);
      }
      expect(last._status).toBe(429);
    });

    test(`off a proxy, XFF is not trusted — the socket key is fail-closed`, async () => {
      const handler = loadProxy(path, {});
      // Direct connection: clients can spoof XFF freely, so the socket
      // address must key the bucket even when XFF varies.
      let last;
      for (let i = 0; i < limit + 1; i += 1) {
        last = mockRes();
        await handler(mockReq({
          headers: { "x-forwarded-for": `203.0.113.${i % 250}` },
          ip: "10.0.0.1",
        }), last);
      }
      expect(last._status).toBe(429);
    });

    test(`on Cloudflare, cf-connecting-ip outranks even a misset TRUST_PROXY`, async () => {
      // The operator-error scenario: TRUST_PROXY=1 copied onto the Worker
      // deployment. XFF is caller-controlled there, but the edge-attested
      // cf-connecting-ip must win anyway — rotating XFF must not rotate
      // the bucket.
      const handler = loadProxy(path, { TRUST_PROXY: "1" });
      let last;
      for (let i = 0; i < limit + 1; i += 1) {
        last = mockRes();
        await handler(mockReq({
          headers: {
            "cf-connecting-ip": "198.51.100.7",
            "x-forwarded-for": `203.0.113.${i % 250}`,
          },
          ip: "198.51.100.7", // the shim mirrors cf-connecting-ip here
          cfWorker: true,
        }), last);
      }
      expect(last._status).toBe(429);
    });

    test(`cf-connecting-ip is trusted only with the shim's attestation`, async () => {
      // Positive control: on the Worker, distinct cf-connecting-ip clients
      // really do get independent buckets…
      const cfHandler = loadProxy(path, {});
      for (let i = 0; i < limit + 5; i += 1) {
        const res = mockRes();
        await cfHandler(mockReq({
          headers: { "cf-connecting-ip": `198.51.100.${i % 250}` },
          ip: `198.51.100.${i % 250}`,
          cfWorker: true,
        }), res);
        expect(res._status).toBe(200);
      }
      // …and negative control: WITHOUT the attestation — Vercel passthrough,
      // a direct origin, anywhere the header is caller-controlled — the
      // same rotation must achieve nothing. The socket keys the bucket.
      const bareHandler = loadProxy(path, {});
      let last;
      for (let i = 0; i < limit + 1; i += 1) {
        last = mockRes();
        await bareHandler(mockReq({
          headers: { "cf-connecting-ip": `198.51.100.${i % 250}` },
          ip: "10.0.0.1",
          // no cfWorker — as on Vercel or a direct connection
        }), last);
      }
      expect(last._status).toBe(429);
    });

    test(`on Vercel, a spoofed cf-connecting-ip rotation never thins the bucket`, async () => {
      // The mirror-image bypass: trusting cf-connecting-ip unconditionally
      // would let a Vercel caller rotate the header and never throttle —
      // Vercel passes it through untouched. The platform-managed XFF must
      // key the bucket instead.
      const handler = loadProxy(path, { VERCEL: "1" });
      let last;
      for (let i = 0; i < limit + 1; i += 1) {
        last = mockRes();
        await handler(mockReq({
          headers: {
            "cf-connecting-ip": `192.0.2.${i % 250}`, // spoofed, rotating
            "x-forwarded-for": "203.0.113.55",
          },
          ip: "10.0.0.1",
        }), last);
      }
      expect(last._status).toBe(429);
    });
  });
}

for (const [name, path] of [
  ["agent-render", "../api/agent-render.js"],
  ["agent-assist", "../api/agent-assist.js"],
]) {
  describe(`api/${name} cross-site browser rejection`, () => {
    // A foreign page can POST valid JSON as text/plain without any CORS
    // preflight; the spend lands even though the page cannot read the
    // response. Cross-site browser requests must die before the wallet
    // is touched, while same-origin pages and non-browser clients (the
    // Bruno collection, scripts — neither header present) pass.
    async function upstreamCalls() {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      return () => calls;
    }

    test("Sec-Fetch-Site: cross-site is 403 and never reaches upstream", async () => {
      const handler = loadProxy(path, {});
      const getCalls = await upstreamCalls();
      const res = mockRes();
      await handler(mockReq({ headers: { "sec-fetch-site": "cross-site" } }), res);
      expect(res._status).toBe(403);
      expect(getCalls()).toBe(0);
    });

    test("a foreign Origin without fetch metadata is 403 and never reaches upstream", async () => {
      const handler = loadProxy(path, {});
      const getCalls = await upstreamCalls();
      const res = mockRes();
      await handler(mockReq({
        headers: { origin: "https://evil.example", host: "flatwrite.md" },
      }), res);
      expect(res._status).toBe(403);
      expect(getCalls()).toBe(0);
    });

    test("same-origin pages pass", async () => {
      const handler = loadProxy(path, {});
      const res = mockRes();
      await handler(mockReq({
        headers: {
          origin: "https://flatwrite.md",
          host: "flatwrite.md",
          "sec-fetch-site": "same-origin",
        },
      }), res);
      expect(res._status).toBe(200);
    });

    test("same-site sibling origin passes the fetch-metadata gate", async () => {
      const handler = loadProxy(path, {});
      const res = mockRes();
      await handler(mockReq({
        headers: {
          origin: "https://www.flatwrite.md",
          host: "flatwrite.md",
          "sec-fetch-site": "same-site",
        },
      }), res);
      expect(res._status).toBe(200);
    });

    test("non-browser clients sending neither header pass", async () => {
      const handler = loadProxy(path, {});
      const res = mockRes();
      await handler(mockReq({ headers: { host: "flatwrite.md" } }), res);
      expect(res._status).toBe(200);
    });
  });
}
