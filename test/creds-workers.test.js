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
 * Per-worker creds.im metering tests (SPEC-3 E7).
 *
 * Each metered worker binds creds-billing as BILLING and follows the
 * same lifecycle: authorize before the work, commit on success, release
 * on failure. The operator-key path must never touch the wallet, and a
 * forged X-Mcp-Token must not authenticate at all — the anonymous token
 * path was removed. These tests drive the real worker fetch()
 * handlers against an in-memory BillingRPC stand-in that mirrors the
 * creds-billing rate card.
 *
 *   render  — POST /v1/render, op 'render', 500 micros/call
 *   assist  — POST /v1/assist, op 'assist', estimate 4000, commit = tokens
 *   extract — POST /v1/extract, op 'extract', 2000 micros/document
 */

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { readFile } from "node:fs/promises";

const KEY = "test-api-key";
const OPENROUTER = "test-openrouter-key";
const CREDS_KEY = "creds_live_testkey";
const CREDS_HEADERS = { Authorization: `Bearer ${CREDS_KEY}` };
const CREDS_HOST = "https://flatwrite.creds.im";

/* ── Rate card mirror (creds-billing src/pricing.js, service 'flatwrite') ── */

const RATES = {
  render: { unit: "call", microsPerUnit: 500 },
  assist: { unit: "token", microsPerUnit: 2, minMicros: 1000, estimateMicros: 4000 },
  extract: { unit: "document", microsPerUnit: 2000 },
};

function priceFor(op, quantity = 1) {
  const rate = RATES[op];
  if (!rate) return null;
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  let micros = qty * rate.microsPerUnit;
  if (rate.minMicros != null) micros = Math.max(micros, rate.minMicros);
  return Math.floor(micros + 0.5);
}

function estimateFor(op, quantity = 1) {
  const rate = RATES[op];
  if (rate && rate.estimateMicros != null) return rate.estimateMicros;
  return priceFor(op, quantity);
}

/**
 * In-memory BillingRPC stand-in: identify/quote/authorize/commit/release
 * at the flatwrite card rates, with per-test overrides and a call log.
 */
function fakeBilling(overrides = {}) {
  let balanceMicros = overrides.balanceMicros ?? 1_000_000_000;
  const calls = { identify: [], quote: [], authorize: [], commit: [], release: [] };
  const reservations = new Map();
  let seq = 0;
  const fail = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
  const ok = (extra = {}) => ({ ok: true, ...extra });
  const accountFor = (key) => (overrides.accounts && overrides.accounts[key]) || "acct_wallet";

  return {
    calls,
    _balance: () => balanceMicros,
    async identify(key) {
      calls.identify.push(key);
      if (overrides.identify) return overrides.identify(key);
      if (typeof key !== "string" || !key.startsWith("creds_live_")) return fail(401, "unauthorized");
      return ok({ accountId: accountFor(key), keyId: "key_1" });
    },
    async quote(service, op, quantity = 1) {
      calls.quote.push({ service, op, quantity });
      if (overrides.quote) return overrides.quote(service, op, quantity);
      if (service !== "flatwrite" || !RATES[op]) return fail(400, "unknown_op");
      const micros = estimateFor(op, quantity);
      if (micros === null) return fail(400, "invalid_quantity");
      return ok({ micros });
    },
    async authorize(key, request) {
      calls.authorize.push({ key, request });
      if (overrides.authorize) return overrides.authorize(key, request);
      if (typeof key !== "string" || !key.startsWith("creds_live_")) return fail(401, "unauthorized");
      const { service, op, quantity = 1 } = request || {};
      if (service !== "flatwrite" || !RATES[op]) return fail(400, "unknown_op");
      const estimateMicros = estimateFor(op, quantity);
      if (estimateMicros === null) return fail(400, "invalid_quantity");
      if (estimateMicros > balanceMicros) {
        return fail(402, "insufficient_credits", { availableMicros: balanceMicros });
      }
      const reservationId = `res_${++seq}`;
      reservations.set(reservationId, { accountId: accountFor(key), estimateMicros, committed: false });
      return ok({
        accountId: accountFor(key),
        keyId: "key_1",
        reservationId,
        estimateMicros,
      });
    },
    async commit(reservationId, accountId, request) {
      calls.commit.push({ reservationId, accountId, request });
      if (overrides.commit) return overrides.commit(reservationId, accountId, request);
      const hold = reservations.get(reservationId);
      if (!hold || hold.accountId !== accountId) return fail(404, "unknown_reservation");
      if (hold.committed) {
        return ok({ chargedMicros: hold.chargedMicros, availableMicros: balanceMicros, duplicate: true });
      }
      const { service, op, quantity = 1 } = request || {};
      if (service !== "flatwrite" || !RATES[op]) return fail(400, "unknown_op");
      const chargedMicros = priceFor(op, quantity);
      if (chargedMicros === null) return fail(400, "invalid_quantity");
      balanceMicros = Math.max(0, balanceMicros - chargedMicros);
      hold.committed = true;
      hold.chargedMicros = chargedMicros;
      return ok({ chargedMicros, availableMicros: balanceMicros, duplicate: false });
    },
    async release(reservationId, accountId) {
      calls.release.push({ reservationId, accountId });
      if (overrides.release) return overrides.release(reservationId, accountId);
      const hold = reservations.get(reservationId);
      if (hold && hold.accountId === accountId) reservations.delete(reservationId);
      return ok({});
    },
  };
}

/* ── fetch mocking ────────────────────────────────────────────────────── */

const originalFetch = globalThis.fetch;
let fetchCalls = [];
let fetchHandler = null;

beforeEach(() => {
  fetchCalls = [];
  fetchHandler = null;
  globalThis.fetch = mock(async (url, opts) => {
    const u = String(url);
    fetchCalls.push({ url: u, opts });
    if (fetchHandler) {
      const result = await fetchHandler(u, opts);
      if (result !== undefined) return result;
    }
    // Default: upstream render returns a minimal success payload.
    if (u === "https://flatwrite.md/api/render") {
      return new Response(JSON.stringify({ head: "<style/>", body: "<main>ok</main>" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function chatOkHandler(usage) {
  return async (url) => {
    const u = String(url);
    if (u.includes("/chat/completions")) {
      return new Response(
        JSON.stringify({
          model: "test-model",
          choices: [{ message: { content: "rewritten markdown" } }],
          usage: usage === undefined
            ? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            : usage,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: "unexpected " + u }), { status: 404 });
  };
}

async function corpusBytes(name) {
  return readFile(`test/fixtures/extract-corpus/${name}`);
}

/* ══════════════════════════════════════════════════════════════════════
 * flatwrite-render — POST /v1/render
 * ══════════════════════════════════════════════════════════════════════ */

describe("render worker — creds.im metering", () => {
  async function loadWorker() {
    return (await import("../workers/flatwrite-render/src/index.js")).default;
  }

  function renderReq(headers = {}, body = { markdown: "# hi" }) {
    return new Request(`${CREDS_HOST}/v1/render`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  function env(billing, extra = {}) {
    return { API_KEY: KEY, INTERNAL_RENDER_KEY: "internal-secret", BILLING: billing, ...extra };
  }

  test("creds key → authorize then commit on success (500 micros)", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.authorize[0].key).toBe(CREDS_KEY);
    expect(billing.calls.authorize[0].request).toEqual({ service: "flatwrite", op: "render", quantity: 1 });
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.commit[0].request).toEqual({ service: "flatwrite", op: "render", quantity: 1 });
    expect(billing.calls.release).toHaveLength(0);
    // The upstream saw only the HMAC-signed internal request, never the creds key.
    const upstream = fetchCalls.find((c) => c.url === "https://flatwrite.md/api/render");
    expect(upstream).toBeTruthy();
    expect(upstream.opts.headers["X-Api-Key"]).toBeUndefined();
    expect(upstream.opts.headers["Authorization"]).toBeUndefined();
  });

  test("creds key accepted via X-Api-Key header too", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      renderReq({ "X-Api-Key": CREDS_KEY }),
      env(billing),
    );
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(1);
  });

  test("upstream failure → release, no commit", async () => {
    fetchHandler = async (url) => {
      if (url === "https://flatwrite.md/api/render") {
        return new Response(JSON.stringify({ error: "boom", code: "RENDER_FAILED" }), { status: 500 });
      }
    };
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(500);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
    expect(billing.calls.release[0].reservationId).toBe(billing.calls.authorize[0] && "res_1");
  });

  test("upstream unreachable → release, no commit", async () => {
    globalThis.fetch = mock(async () => { throw new Error("ECONNREFUSED"); });
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(502);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("upstream 200 with a dropped body → release, no commit — nobody pays for a render they never got", async () => {
    fetchHandler = async (url) => {
      if (url === "https://flatwrite.md/api/render") {
        // Headers arrive fine; the body read fails mid-stream — exactly
        // the truncated-response case. Committing on the status alone
        // would charge for a render the caller never receives.
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"head":'));
            controller.error(new Error("socket closed mid-body"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    };
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(502);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("upstream 200 with an unparseable body → release, no commit", async () => {
    fetchHandler = async (url) => {
      if (url === "https://flatwrite.md/api/render") {
        return new Response("<html>not json at all</html>", { status: 200 });
      }
    };
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("upstream 200 with a deliverable body still commits exactly once", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("definitive commit rejection → release + billing error, rendered result not delivered", async () => {
    const billing = fakeBilling({
      commit: async () => ({ ok: false, status: 404, code: "unknown_reservation" }),
    });
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.code).toBe("BILLING_UNAVAILABLE");
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("ambiguous commit outcome → retried on the same reservation, hold kept, billing error", async () => {
    const billing = fakeBilling({
      commit: async () => { throw new Error("rpc down"); },
    });
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.code).toBe("BILLING_UNAVAILABLE");
    // settleOp retries the SAME reservation — commits dedup on
    // reservationId — and a still-unknown outcome must NOT release:
    // the reservation may have settled, and releasing could orphan a
    // real charge. It expires on its own TTL instead.
    expect(billing.calls.commit.length).toBe(3);
    const reservationIds = new Set(billing.calls.commit.map((c) => c.reservationId));
    expect(reservationIds.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("structured billing_unavailable after a debit retries the same reservation and succeeds", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    let obscureOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (obscureOnce) {
        obscureOnce = false;
        return { ok: false, status: 503, code: "billing_unavailable" };
      }
      return result;
    };
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    expect(billing.calls.commit).toHaveLength(2);
    expect(new Set(billing.calls.commit.map((c) => c.reservationId)).size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
    // Exactly one render charge landed despite the first obscured reply.
    expect(billing._balance()).toBe(1_000_000_000 - 500);
  });

  test("persistent structured billing_unavailable stays ambiguous — no blind release", async () => {
    const billing = fakeBilling({
      commit: async () => ({ ok: false, status: 503, code: "billing_unavailable" }),
    });
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(503);
    expect(billing.calls.commit).toHaveLength(3);
    expect(new Set(billing.calls.commit.map((c) => c.reservationId)).size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("invalid JSON body → hold released, no upstream call", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      new Request(`${CREDS_HOST}/v1/render`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CREDS_HEADERS },
        body: "{not json",
      }),
      env(billing),
    );
    expect(resp.status).toBe(400);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
    expect(fetchCalls.filter((c) => c.url === "https://flatwrite.md/api/render")).toHaveLength(0);
  });

  test("402 insufficient_credits maps through with available_micros", async () => {
    const billing = fakeBilling({ balanceMicros: 100 }); // < 500 estimate
    const worker = await loadWorker();
    const resp = await worker.fetch(renderReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(402);
    const body = await resp.json();
    expect(body.code).toBe("INSUFFICIENT_CREDITS");
    expect(body.available_micros).toBe(100);
    expect(billing.calls.commit).toHaveLength(0);
    // No upstream call was made — the hold never opened the door.
    expect(fetchCalls.filter((c) => c.url === "https://flatwrite.md/api/render")).toHaveLength(0);
  });

  test("401 unauthorized for a bogus creds key", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      renderReq({ Authorization: "Bearer creds_live_bogus" }),
      env(billing, { BILLING: fakeBilling({ authorize: async () => ({ ok: false, status: 401, code: "unauthorized" }) }) }),
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.code).toBe("UNAUTHORIZED");
  });

  test("a bogus creds key is rejected before the YAML markdown fetch", async () => {
    const billing = fakeBilling({
      authorize: async () => ({ ok: false, status: 401, code: "unauthorized" }),
    });
    const worker = await loadWorker();
    const resp = await worker.fetch(
      new Request(`${CREDS_HOST}/v1/render`, {
        method: "POST",
        headers: { "Content-Type": "text/yaml", Authorization: "Bearer creds_live_bogus" },
        body: "url: https://example.com/secret-feed.md\n",
      }),
      env(billing),
    );
    expect(resp.status).toBe(401);
    expect(fetchCalls.filter((c) => c.url === "https://example.com/secret-feed.md")).toHaveLength(0);
    expect(fetchCalls.filter((c) => c.url === "https://flatwrite.md/api/render")).toHaveLength(0);
  });

  test("503 billing_unavailable when BILLING binding is absent", async () => {
    const worker = await loadWorker();
    const resp = await worker.fetch(
      renderReq(CREDS_HEADERS),
      { API_KEY: KEY, INTERNAL_RENDER_KEY: "internal-secret" }, // no BILLING
    );
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.code).toBe("BILLING_UNAVAILABLE");
  });

  test("forged X-Mcp-Token is rejected and never calls BILLING", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      renderReq({ "X-Mcp-Token": "forged.token", Origin: "https://flatwrite.md" }),
      env(billing),
    );
    expect(resp.status).toBe(401);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(0);
    expect(billing.calls.identify).toHaveLength(0);
  });

  test("operator X-Api-Key path never calls BILLING", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      renderReq({ "X-Api-Key": KEY }),
      env(billing),
    );
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("legacy /render surface rejects creds keys (creds path is /v1/* only)", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      new Request("https://render.flatwrite.md/render", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CREDS_HEADERS },
        body: JSON.stringify({ markdown: "# hi" }),
      }),
      env(billing),
    );
    expect(resp.status).toBe(401);
    expect(billing.calls.authorize).toHaveLength(0);
  });

  test("/v1/render/token is gone — the forgeable mint path was removed", async () => {
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      new Request(`${CREDS_HOST}/v1/render/token`, {
        method: "POST",
        headers: { Origin: "https://flatwrite.md" },
      }),
      env(billing),
    );
    expect(resp.status).toBe(404);
    expect(billing.calls.authorize).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════════════
 * flatwrite-assist — POST /v1/assist
 * ══════════════════════════════════════════════════════════════════════ */

describe("assist worker — creds.im metering", () => {
  async function loadWorker() {
    return (await import(`../workers/flatwrite-assist/src/index.js?t=${Date.now()}`)).default;
  }

  function assistReq(headers = {}, body = { mode: "rewrite", markdown: "# A" }) {
    return new Request(`${CREDS_HOST}/v1/assist`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  function env(billing, extra = {}) {
    return { API_KEY: KEY, OPENROUTER_API_KEY: OPENROUTER, BILLING: billing, ...extra };
  }

  test("creds key → authorize (flat estimate) then commit actual tokens", async () => {
    fetchHandler = chatOkHandler({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(billing.calls.authorize).toHaveLength(1);
    // Assist reserves its flat card estimate — no quantity on authorize.
    expect(billing.calls.authorize[0].request).toEqual({ service: "flatwrite", op: "assist" });
    expect(billing.calls.commit).toHaveLength(1);
    // Commit settles the real token count: 150 tokens * 2 micros = 300,
    // floored at the 1000-micros minimum.
    expect(billing.calls.commit[0].request).toEqual({ service: "flatwrite", op: "assist", quantity: 150 });
    expect(billing.calls.release).toHaveLength(0);
  });

  test("metered traffic is not throttled per-IP — the wallet is the brake", async () => {
    // Behind the site's proxy every human shares the proxy egress IP.
    // A per-IP ceiling on PAID calls would silently become the whole
    // site's budget, so creds traffic bypasses it: 12 calls from one
    // CF-Connecting-IP (limit is 10) all settle normally.
    fetchHandler = chatOkHandler();
    const billing = fakeBilling();
    const worker = await loadWorker();
    const headers = { ...CREDS_HEADERS, "CF-Connecting-IP": "203.0.113.7" };
    for (let i = 0; i < 12; i += 1) {
      const resp = await worker.fetch(assistReq(headers), env(billing));
      expect(resp.status).toBe(200);
    }
    expect(billing.calls.commit).toHaveLength(12);
  });

  test("unmetered operator traffic keeps the per-IP brake", async () => {
    fetchHandler = chatOkHandler();
    const billing = fakeBilling();
    const worker = await loadWorker();
    const headers = { "X-Api-Key": KEY, "CF-Connecting-IP": "203.0.113.8" };
    let last;
    for (let i = 0; i < 11; i += 1) {
      last = await worker.fetch(assistReq(headers), env(billing));
    }
    // The 11th unmetered call inside the window is 429 (limit is 10) —
    // and the wallet was never involved.
    expect(last.status).toBe(429);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
  });

  test("commit quantity falls back to 500 when usage is absent", async () => {
    fetchHandler = chatOkHandler({}); // no usage at all
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.commit[0].request.quantity).toBe(500);
  });

  test("commit quantity sums input+output when total_tokens is absent", async () => {
    fetchHandler = chatOkHandler({ prompt_tokens: 40, completion_tokens: 10 });
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(200);
    expect(billing.calls.commit[0].request.quantity).toBe(50);
  });

  test("pipeline failure → release, no commit", async () => {
    fetchHandler = async () => {
      return new Response(
        JSON.stringify({ error: { message: "content filter" } }),
        { status: 400 },
      );
    };
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    // Upstream 4xx surfaces as a pipeline error — hold released.
    expect(resp.status).toBeGreaterThanOrEqual(400);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("LLM upstream throws → release, no commit, 502", async () => {
    fetchHandler = async () => { throw new Error("llm down"); };
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(502);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("definitive commit rejection → release + billing error, assist result not delivered", async () => {
    fetchHandler = chatOkHandler();
    const billing = fakeBilling({
      commit: async () => ({ ok: false, status: 404, code: "unknown_reservation" }),
    });
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.error.code).toBe("BILLING_UNAVAILABLE");
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.release).toHaveLength(1);
  });

  test("402 insufficient_credits maps through", async () => {
    const billing = fakeBilling({ balanceMicros: 100 }); // < 4000 estimate
    const worker = await loadWorker();
    const resp = await worker.fetch(assistReq(CREDS_HEADERS), env(billing));
    expect(resp.status).toBe(402);
    const body = await resp.json();
    expect(body.error.code).toBe("INSUFFICIENT_CREDITS");
    expect(body.error.available_micros).toBe(100);
    expect(billing.calls.commit).toHaveLength(0);
  });

  test("401 for a bogus creds key", async () => {
    const worker = await loadWorker();
    const resp = await worker.fetch(
      assistReq({ Authorization: "Bearer creds_live_bogus" }),
      env(fakeBilling({
        authorize: async () => ({ ok: false, status: 401, code: "unauthorized" }),
      })),
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  test("503 billing_unavailable when BILLING binding is absent", async () => {
    const worker = await loadWorker();
    const resp = await worker.fetch(
      assistReq(CREDS_HEADERS),
      { API_KEY: KEY, OPENROUTER_API_KEY: OPENROUTER }, // no BILLING
    );
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.error.code).toBe("BILLING_UNAVAILABLE");
  });

  test("forged X-Mcp-Token is rejected and never calls BILLING", async () => {
    fetchHandler = chatOkHandler();
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      assistReq({ "X-Mcp-Token": "forged.token", Origin: "https://flatwrite.md" }),
      env(billing),
    );
    expect(resp.status).toBe(401);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("operator X-Api-Key path never calls BILLING", async () => {
    fetchHandler = chatOkHandler();
    const billing = fakeBilling();
    const worker = await loadWorker();
    const resp = await worker.fetch(
      assistReq({ "X-Api-Key": KEY }),
      env(billing),
    );
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
  });
});

/* ══════════════════════════════════════════════════════════════════════
 * flatwrite-extract — POST /v1/extract
 * ══════════════════════════════════════════════════════════════════════ */

describe("extract worker — creds.im metering", () => {
  async function loadWorker() {
    return import("../workers/flatwrite-extract/src/index.js");
  }

  function env(billing, extra = {}) {
    return { API_KEY: KEY, BILLING: billing, ...extra };
  }

  async function fileReq(filename, bytes, headers = {}, url = `${CREDS_HOST}/v1/extract`) {
    const form = new FormData();
    form.append("file", new File([bytes], filename));
    return new Request(url, {
      method: "POST",
      headers,
      body: form,
    });
  }

  test("creds key → authorize then commit on successful conversion", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), CREDS_HEADERS),
      env(billing),
    );
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.authorize[0].key).toBe(CREDS_KEY);
    expect(billing.calls.authorize[0].request).toEqual({ service: "flatwrite", op: "extract", quantity: 1 });
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.commit[0].request).toEqual({ service: "flatwrite", op: "extract", quantity: 1 });
    expect(billing.calls.release).toHaveLength(0);
  }, 30000);

  test("conversion failure → release, no commit", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    // corrupt.docx converts to a 500 CONVERT_FAILED — the hold must release.
    const resp = await worker.fetch(
      await fileReq("corrupt.docx", await corpusBytes("corrupt.docx"), CREDS_HEADERS),
      env(billing),
    );
    expect(resp.status).toBe(500);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
  }, 30000);

  test("metered creds traffic is exempt from the per-IP conversion budget", async () => {
    // The wallet bounds paying callers; throttling them per-IP only
    // collapses shared-egress populations into one budget. corrupt.docx
    // fails fast, so 31 failures prove the 31st still reached conversion
    // rather than a 429. (The limiter is per test-file process and shared
    // across tests in this file — the exemption must hold regardless of
    // what earlier tests consumed.)
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    const bytes = await corpusBytes("corrupt.docx");
    const headers = { ...CREDS_HEADERS, "CF-Connecting-IP": "203.0.113.200" };
    let last;
    for (let i = 0; i < 31; i += 1) {
      last = await worker.fetch(await fileReq("corrupt.docx", bytes, headers), env(billing));
    }
    expect(last.status).toBe(500); // CONVERT_FAILED, never 429
    expect(billing.calls.authorize.length).toBeGreaterThan(0);
  }, 60000);

  test("unmetered operator traffic keeps the per-IP brake", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    const bytes = await corpusBytes("corrupt.docx");
    const headers = { "X-Api-Key": KEY, "CF-Connecting-IP": "203.0.113.201" };
    let last;
    for (let i = 0; i < 31; i += 1) {
      last = await worker.fetch(await fileReq("corrupt.docx", bytes, headers), env(billing));
      if (last.status === 429) break;
    }
    expect(last.status).toBe(429);
  }, 60000);

  test("definitive commit rejection → release + billing error, document not delivered", async () => {
    const billing = fakeBilling({
      commit: async () => ({ ok: false, status: 404, code: "unknown_reservation" }),
    });
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), CREDS_HEADERS),
      env(billing),
    );
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.code).toBe("BILLING_UNAVAILABLE");
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.release).toHaveLength(1);
  }, 30000);

  test("validation failure before authorize → wallet untouched", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    // Wrong content type — rejected before the metering gate.
    const resp = await worker.fetch(
      new Request(`${CREDS_HOST}/v1/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CREDS_HEADERS },
        body: "{}",
      }),
      env(billing),
    );
    expect(resp.status).toBe(415);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
  });

  test("402 insufficient_credits maps through", async () => {
    const billing = fakeBilling({ balanceMicros: 100 }); // < 2000 estimate
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), CREDS_HEADERS),
      env(billing),
    );
    expect(resp.status).toBe(402);
    const body = await resp.json();
    expect(body.code).toBe("INSUFFICIENT_CREDITS");
    expect(body.available_micros).toBe(100);
    expect(billing.calls.commit).toHaveLength(0);
  }, 30000);

  test("401 for a bogus creds key", async () => {
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), {
        Authorization: "Bearer creds_live_bogus",
      }),
      env(fakeBilling({
        authorize: async () => ({ ok: false, status: 401, code: "unauthorized" }),
      })),
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.code).toBe("UNAUTHORIZED");
  }, 30000);

  test("503 billing_unavailable when BILLING binding is absent", async () => {
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), CREDS_HEADERS),
      { API_KEY: KEY }, // no BILLING
    );
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.code).toBe("BILLING_UNAVAILABLE");
  }, 30000);

  test("forged X-Mcp-Token is rejected and never calls BILLING", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), {
        "X-Mcp-Token": "forged.token",
        Origin: "https://flatwrite.md",
      }),
      env(billing),
    );
    expect(resp.status).toBe(401);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(0);
  }, 30000);

  test("operator X-Api-Key path never calls BILLING", async () => {
    const billing = fakeBilling();
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      await fileReq("sample.pptx", await corpusBytes("sample.pptx"), { "X-Api-Key": KEY }),
      env(billing),
    );
    expect(resp.status).toBe(200);
    expect(billing.calls.authorize).toHaveLength(0);
    expect(billing.calls.commit).toHaveLength(0);
  }, 30000);
});
