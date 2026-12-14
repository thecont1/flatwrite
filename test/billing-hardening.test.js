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
 * Regression tests for the delivery worker's hardening properties:
 * delivery side-effect ordering, measured (never declared) billing,
 * account ownership, serialized mutations, retention/cleanup, signed
 * download tokens, and fail-closed billing.
 *
 * The wallet is the shared creds.im prepaid balance, faked here as an
 * in-memory BillingRPC binding — no network money movement.
 */

import { describe, test, expect } from "bun:test";
import { PDFDocument } from "pdf-lib";
import projectCore from "../core/project.js";

/* Deliveries must carry bytes a real PDF parser can measure — the
 * worker rejects anything pdf-lib cannot load, so the fixtures are
 * genuine generated documents, not %PDF-flavored text. */
async function realPdfB64(pages, pageWidth = 612) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([pageWidth, 792]);
  const bytes = await doc.save();
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

const PDF_B64 = await realPdfB64(1);
const PDF_B64_2 = await realPdfB64(2);
// Same page count (same units) but different bytes — isolates the
// artifact-digest binding from the units binding.
const PDF_B64_ALT = await realPdfB64(1, 613);

const MICROS_PER_UNIT = 20000; // flatwrite.pdf_delivery card rate
const CREDS_HEADERS = { Authorization: "Bearer creds_live_testkey" };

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

function fakeBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options) { objects.set(key, { value, options }); },
    // R2-shaped read: callers use .arrayBuffer(), while `objects`
    // keeps the raw { value, options } entries for inspection.
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      const value = entry.value;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value || []);
      return {
        key,
        size: bytes.byteLength,
        async arrayBuffer() { return bytes.slice().buffer; },
      };
    },
    async delete(key) { objects.delete(key); },
  };
}

/**
 * An in-memory BillingRPC stand-in: identify/quote/authorize/commit/
 * release at the pdf_delivery card rate, with per-test overrides and a
 * call log so tests can prove the wallet was (or was not) touched.
 */
function fakeBilling(overrides = {}) {
  let balanceMicros = overrides.balanceMicros ?? 1_000_000_000;
  const calls = { identify: [], authorize: [], commit: [], release: [], quote: [] };
  const reservations = new Map();
  let seq = 0;
  const fail = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
  const ok = (extra = {}) => ({ ok: true, ...extra });
  const configuredRate = (key) => {
    const configured = overrides[key];
    if (typeof configured === "function") return configured();
    return configured ?? MICROS_PER_UNIT;
  };
  const price = (units, microsPerUnit = MICROS_PER_UNIT) => {
    const qty = Number(units);
    if (!Number.isFinite(qty) || qty <= 0) return null;
    return Math.floor(qty * microsPerUnit + 0.5);
  };
  const accountFor = (key) => {
    if (overrides.accounts && overrides.accounts[key]) return overrides.accounts[key];
    return "acct_wallet";
  };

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
      if (service !== "flatwrite" || op !== "pdf_delivery") return fail(400, "unknown_op");
      const micros = price(quantity, configuredRate("quoteMicrosPerUnit"));
      if (micros === null) return fail(400, "invalid_quantity");
      return ok({ micros });
    },
    async authorize(key, request) {
      calls.authorize.push({ key, request });
      if (overrides.authorize) return overrides.authorize(key, request);
      if (typeof key !== "string" || !key.startsWith("creds_live_")) return fail(401, "unauthorized");
      const { service, op, quantity = 1 } = request || {};
      if (service !== "flatwrite" || op !== "pdf_delivery") return fail(400, "unknown_op");
      const estimateMicros = price(quantity, configuredRate("quoteMicrosPerUnit"));
      if (estimateMicros === null) return fail(400, "invalid_quantity");
      if (estimateMicros > balanceMicros) {
        return fail(402, "insufficient_credits", { availableMicros: balanceMicros });
      }
      const reservationId = `res_${++seq}`;
      reservations.set(reservationId, { accountId: accountFor(key), estimateMicros, committed: false });
      return ok({ accountId: accountFor(key), keyId: "key_1", reservationId, estimateMicros });
    },
    async commit(reservationId, accountId, request) {
      calls.commit.push({ reservationId, accountId, request });
      if (overrides.commit) return overrides.commit(reservationId, accountId, request);
      const hold = reservations.get(reservationId);
      if (!hold || hold.accountId !== accountId) return fail(404, "unknown_reservation");
      if (hold.committed) {
        return ok({ chargedMicros: hold.chargedMicros, availableMicros: balanceMicros, duplicate: true });
      }
      const req = request || {};
      const chargedMicros = price(req.quantity, configuredRate("commitMicrosPerUnit"));
      if (chargedMicros === null) return fail(400, "invalid_quantity");
      // The caller's hard cap, enforced like the real wallet before
      // any debit: a rate move between quote and commit cannot
      // charge past it.
      if (req.maxMicros !== undefined && req.maxMicros !== null) {
        const cap = Number(req.maxMicros);
        if (!Number.isSafeInteger(cap) || cap < 0) return fail(400, "invalid_request");
        if (chargedMicros > cap) {
          return fail(402, "budget_exceeded", { amountMicros: chargedMicros, maxMicros: cap });
        }
      }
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

function fakeNamespace(env, DOClass) {
  const instances = new Map();
  return {
    instances,
    idFromName(name) { return String(name); },
    get(id) {
      if (!instances.has(id)) {
        instances.set(id, new DOClass({ storage: fakeStorage() }, env));
      }
      const instance = instances.get(id);
      return { fetch: (request) => instance.fetch(request) };
    },
  };
}

async function httpHarness(envOverrides = {}) {
  const { ProjectDO } = await import("../workers/flatwrite-deliver/src/project-do.js");
  const worker = (await import("../workers/flatwrite-deliver/src/index.js")).default;
  const env = {
    CURRENCY: "USD",
    PDF_BUCKET: fakeBucket(),
    BILLING: fakeBilling(),
    ...envOverrides,
  };
  env.PROJECT_DO = envOverrides.PROJECT_DO || fakeNamespace(env, ProjectDO);
  const call = (path, options = {}) => worker.fetch(new Request(`https://flatwrite.creds.im${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: options.rawBody !== undefined
      ? options.rawBody
      : options.body === undefined ? undefined : JSON.stringify(options.body),
  }), env, {});
  return { env, call, worker };
}

async function openProject(call, id, body = {}) {
  const res = await call("/v1/projects", {
    method: "POST", headers: CREDS_HEADERS,
    body: { id, markdown: "# Hi\n\nsome text", ...body },
  });
  return res;
}

async function deliver(call, id, body = {}) {
  return call(`/v1/projects/${id}/deliver`, {
    method: "POST", headers: CREDS_HEADERS,
    body: { bytesBase64: PDF_B64, ...body },
  });
}

async function multiPagePdfB64(pages) {
  return realPdfB64(pages);
}

async function sha256HexOf(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("delivery ordering and validation", () => {
  test("a second delivery cannot settle or overwrite the stored bytes", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "ord_1");
    const first = await deliver(call, "ord_1");
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    const again = await deliver(call, "ord_1", { bytesBase64: PDF_B64_2 });
    expect(again.status).toBe(409);
    // The stored object is still the FIRST upload's bytes — compare
    // against the decoded payload, not just an EOF marker.
    const stored = env.PDF_BUCKET.objects.get("projects/ord_1/document.pdf");
    const storedBytes = stored.value instanceof Uint8Array
      ? stored.value
      : new Uint8Array(stored.value ?? stored);
    const firstBytes = Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));
    expect(storedBytes.length).toBe(firstBytes.length);
    expect(Buffer.from(storedBytes).equals(Buffer.from(firstBytes))).toBe(true);
    const status = await (await call("/v1/projects/ord_1", { headers: CREDS_HEADERS })).json();
    expect(status.event.eventId).toBe(firstBody.event.eventId);
  });

  test("an identical successful delivery replay returns the settled receipt without billing again", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({
      BILLING: billing,
      DOWNLOAD_TOKEN_SECRET: "replay-secret",
      PUBLIC_BASE_URL: "https://flatwrite.creds.im",
    });
    await openProject(call, "replay_1");

    const first = await deliver(call, "replay_1");
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(1);
    const balanceAfterFirst = billing._balance();

    // The success response may be lost after the project reached
    // DELIVERED. Replaying the exact artifact must be a read-only
    // idempotent recovery of that response — no wallet mutation and no
    // rewrite — not a fresh delivery attempt.
    const replay = await deliver(call, "replay_1");
    expect(replay.status).toBe(200);
    const replayBody = await replay.json();
    expect(replayBody.event.eventId).toBe(firstBody.event.eventId);
    expect(replayBody.event).toEqual(firstBody.event);
    expect(replayBody.receipt.micros).toBe(firstBody.receipt.micros);
    expect(replayBody.receipt.formatted).toBe(firstBody.receipt.formatted);
    expect(replayBody.receipt.duplicate).toBe(true);
    expect(replayBody.pdf).toEqual(firstBody.pdf);
    expect(replayBody.retentionArmed).toBe(firstBody.retentionArmed);
    // The public worker re-signs a fresh short-lived download token on
    // the recovery response too — exact replay must not degrade the URL
    // to the bare creds-key-gated form.
    expect(replayBody.url).toContain("token=");
    expect(replayBody.url).toContain("expires=");
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing._balance()).toBe(balanceAfterFirst);

    // A different artifact is still a second delivery and is refused.
    const changed = await deliver(call, "replay_1", { bytesBase64: PDF_B64_2 });
    expect(changed.status).toBe(409);
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(1);
  });

  test("the status of a DELIVERED project carries its artifact for recovery, signed like a delivery", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({
      BILLING: billing,
      DOWNLOAD_TOKEN_SECRET: "status-secret",
      PUBLIC_BASE_URL: "https://flatwrite.creds.im",
    });
    await openProject(call, "rec_status");
    expect((await deliver(call, "rec_status")).status).toBe(200);

    const status = await call("/v1/projects/rec_status", { headers: CREDS_HEADERS });
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body.artifact).toBeTruthy();
    expect(body.artifact.pageCount).toBe(1);
    expect(typeof body.artifact.sha256).toBe("string");
    // The recovery URL is openable, not degraded to the key-gated form —
    // the same fresh download token a delivery response bakes in.
    expect(body.artifact.url).toContain("/document.pdf");
    expect(body.artifact.url).toContain("token=");
    expect(body.artifact.url).toContain("expires=");
    expect(body.event).toBeTruthy();
    expect(body.settlementPending).toBeUndefined();
  });

  test("the status flags a pending settlement so the caller waits instead of rerendering", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    billing.commit = async (...args) => {
      await realCommit(...args);
      throw new Error("rpc down");
    };
    const { call } = await httpHarness({ BILLING: billing });
    await openProject(call, "rec_pending");
    expect((await deliver(call, "rec_pending")).status).toBe(503);

    const status = await call("/v1/projects/rec_pending", { headers: CREDS_HEADERS });
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body.settlementPending).toBe(true);
    expect(body.artifact).toBeUndefined();
    expect(body.event).toBe(null);
  });

  test("public project mutations ignore caller-supplied clock controls", async () => {
    const { call } = await httpHarness();
    const before = Date.now();
    const opened = await openProject(call, "clock_1", { now: 1, ttlMs: 1 });
    expect(opened.status).toBe(201);
    const openedBody = await opened.json();
    expect(openedBody.project.openedAt).toBeGreaterThanOrEqual(before);
    expect(openedBody.project.expiresAt - openedBody.project.openedAt).toBe(24 * 60 * 60 * 1000);

    // `now` is a direct-DO test hook, not public input: it cannot make
    // a live project appear expired or extend its lifetime over HTTP.
    const passed = await call("/v1/projects/clock_1/passes", {
      method: "POST", headers: CREDS_HEADERS,
      body: { kind: "style", now: openedBody.project.expiresAt + 1000 },
    });
    expect(passed.status).toBe(200);
  });

  test("delivery to an abandoned project stores nothing and spends nothing", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "ord_2");
    await call("/v1/projects/ord_2/abandon", { method: "POST", headers: CREDS_HEADERS, body: {} });
    const res = await deliver(call, "ord_2");
    expect(res.status).toBe(409);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
    expect(env.BILLING.calls.authorize.length).toBe(0);
    expect(env.BILLING.calls.commit.length).toBe(0);
  });

  test("delivery without valid PDF bytes is refused and the project stays open", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "ord_3");

    const missing = await call("/v1/projects/ord_3/deliver", { method: "POST", headers: CREDS_HEADERS, body: {} });
    expect(missing.status).toBe(400);
    const garbage = await call("/v1/projects/ord_3/deliver", {
      method: "POST", headers: CREDS_HEADERS,
      body: { bytesBase64: btoa("not a pdf at all") },
    });
    expect(garbage.status).toBe(400);

    const status = await (await call("/v1/projects/ord_3", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("OPEN");
    expect(status.event).toBe(null);
    // Validation precedes admission: the wallet was never asked.
    expect(env.BILLING.calls.authorize.length).toBe(0);

    const ok = await deliver(call, "ord_3");
    expect(ok.status).toBe(200);
  });

  test("replacement markdown at delivery is metered before pricing", async () => {
    const { call } = await httpHarness();
    const opened = await (await openProject(call, "ord_4", { markdown: "# Small" })).json();

    const big = "# Big\n\n" + "word ".repeat(2000);
    const delivered = await deliver(call, "ord_4", {
      // A readable 40-page artifact: the measured count (not the
      // declared pages) prices the replacement.
      bytesBase64: await multiPagePdfB64(40), markdown: big, pages: 40,
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    // 40 pages + 1 content pass at 20000 micros/unit.
    expect(body.receipt.micros).toBe(Math.floor((40 + 1) * MICROS_PER_UNIT + 0.5));
    expect(body.receipt.micros).toBeGreaterThan(opened.estimate.micros);
    const status = await (await call("/v1/projects/ord_4", { headers: CREDS_HEADERS })).json();
    expect(status.project.passes).toBe(1);
    expect(status.project.baseUnits).toBe(40);
  });

  test("identical markdown at delivery adds no pass", async () => {
    const { call } = await httpHarness();
    await openProject(call, "ord_5", { markdown: "# Same" });
    const delivered = await deliver(call, "ord_5", { markdown: "# Same" });
    expect(delivered.status).toBe(200);
    const status = await (await call("/v1/projects/ord_5", { headers: CREDS_HEADERS })).json();
    expect(status.project.passes).toBe(0);
  });

  test("serialized mutations: deliver vs abandon cannot interleave", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "ord_6", { markdown: "# Race" });
    const [delivered, abandoned] = await Promise.all([
      deliver(call, "ord_6"),
      call("/v1/projects/ord_6/abandon", { method: "POST", headers: CREDS_HEADERS, body: {} }),
    ]);
    // Exactly one transition wins; the loser gets the typed conflict.
    const statuses = [delivered.status, abandoned.status].sort();
    expect(statuses).toEqual([200, 409]);
    const status = await (await call("/v1/projects/ord_6", { headers: CREDS_HEADERS })).json();
    if (delivered.status === 200) {
      expect(status.project.state).toBe("DELIVERED");
      expect(env.PDF_BUCKET.objects.size).toBe(1);
      expect(env.BILLING.calls.commit.length).toBe(1);
    } else {
      expect(status.project.state).toBe("ABANDONED");
      expect(env.PDF_BUCKET.objects.size).toBe(0);
      expect(env.BILLING.calls.commit.length).toBe(0);
    }
  });
});

describe("the wallet gate", () => {
  test("an empty wallet opens free but cannot deliver", async () => {
    const billing = fakeBilling({ balanceMicros: 0 });
    const { call } = await httpHarness({ BILLING: billing });

    // Opening, passing and estimating never touch the wallet.
    const opened = await openProject(call, "gate_1");
    expect(opened.status).toBe(201);
    await call("/v1/projects/gate_1/passes", {
      method: "POST", headers: CREDS_HEADERS, body: { kind: "style" },
    });
    const estimate = await call("/v1/projects/gate_1/estimate", {
      method: "POST", headers: CREDS_HEADERS, body: { markdown: "# Hi" },
    });
    expect(estimate.status).toBe(200);
    expect(billing.calls.authorize.length).toBe(0);
    expect(billing.calls.commit.length).toBe(0);

    const res = await deliver(call, "gate_1");
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("INSUFFICIENT_CREDITS");
    expect(body.available_micros).toBe(0);
    expect(body.error).toContain("billing.creds.im");

    const status = await (await call("/v1/projects/gate_1", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("OPEN");
  });

  test("budgetAmount validation: garbage and Infinity are rejected, not coerced", () => {
    const quote = quoteMicrosFor(4);
    expect(() => projectCore.openProject({
      id: "v1", markdown: "# Hi", quote, now: 1000, budgetAmount: "abc",
    })).toThrow(projectCore.ProjectError);
    expect(() => projectCore.openProject({
      id: "v2", markdown: "# Hi", quote, now: 1000, budgetAmount: Infinity,
    })).toThrow(projectCore.ProjectError);
    expect(() => projectCore.openProject({
      id: "v3", markdown: "# Hi", quote, now: 1000, budgetAmount: -5,
    })).toThrow(projectCore.ProjectError);
    expect(() => projectCore.openProject({
      id: "v4", markdown: "# Hi", quote, now: 1000, rail: "STRIPE",
    })).toThrow(projectCore.ProjectError);
  });

  test("fractional page counts are estimates, not authoritative", async () => {
    const { documentComplexityFor } = await import("../workers/flatwrite-deliver/src/project-do.js");
    const fractional = documentComplexityFor("# Hi", 0.5);
    expect(fractional.pageCountSource).toBe("estimated");
    const whole = documentComplexityFor("# Hi", 3);
    expect(whole.pageCountSource).toBe("paginated");
    expect(whole.counts.pages).toBe(3);
  });
});

function quoteMicrosFor(units) {
  return {
    units,
    micros: Math.floor(units * MICROS_PER_UNIT + 0.5),
    microsPerUnit: MICROS_PER_UNIT,
    currency: "USD",
    formatted: "$0.08",
  };
}

describe("iteration never touches the wallet", () => {
  test("open, pass, budget and estimate make zero billing mutations", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({ BILLING: billing });
    const balanceBefore = billing._balance();

    const opened = await openProject(call, "free_1", { markdown: "# Iterate\n\ntext" });
    expect(opened.status).toBe(201);
    const passed = await call("/v1/projects/free_1/passes", {
      method: "POST", headers: CREDS_HEADERS, body: { kind: "content", markdown: "# Iterate\n\nmore text" },
    });
    expect(passed.status).toBe(200);
    const budgeted = await call("/v1/projects/free_1/budget", {
      method: "POST", headers: CREDS_HEADERS, body: { budgetAmount: 500 },
    });
    expect(budgeted.status).toBe(200);
    const estimated = await call("/v1/projects/free_1/estimate", {
      method: "POST", headers: CREDS_HEADERS, body: { markdown: "# Iterate" },
    });
    expect(estimated.status).toBe(200);

    expect(billing.calls.authorize.length).toBe(0);
    expect(billing.calls.commit.length).toBe(0);
    expect(billing.calls.release.length).toBe(0);
    expect(billing._balance()).toBe(balanceBefore);
    // quote() is read-only pricing — allowed, and it is all that ran.
    expect(billing.calls.quote.length).toBeGreaterThan(0);
  });

  test("raising the budget is a customer-side cap change, not a wallet hold", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({ BILLING: billing });
    await openProject(call, "free_2", { budgetAmount: 8 });

    const raised = await call("/v1/projects/free_2/budget", {
      method: "POST", headers: CREDS_HEADERS, body: { budgetAmount: 500 },
    });
    expect(raised.status).toBe(200);
    const body = await raised.json();
    expect(body.budget.micros).toBe(500 * 10000);
    expect(billing.calls.authorize.length).toBe(0);
    expect(billing._balance()).toBe(1_000_000_000);
  });
});

describe("crash-safe settlement", () => {
  test("a definitive commit rejection releases the hold, deletes the bytes and stays OPEN", async () => {
    let commitAttempts = 0;
    const billing = fakeBilling({
      commit: async () => {
        commitAttempts += 1;
        return { ok: false, status: 404, code: "unknown_reservation" };
      },
    });
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "crash_1");

    const res = await deliver(call, "crash_1");
    expect(res.status).toBe(503);
    expect(commitAttempts).toBe(1);
    expect(billing.calls.release.length).toBe(1);
    expect(env.PDF_BUCKET.objects.size).toBe(0);

    const status = await (await call("/v1/projects/crash_1", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("OPEN");
    expect(status.event).toBe(null);
  });

  test("a delivery interrupted after authorize reuses the same reservation on retry", async () => {
    const billing = fakeBilling();
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "crash_2");

    // Kill the R2 write once: the hold is saved before the bytes, so the
    // project records deliveryHold and the delivery 500s mid-flight.
    const bucket = env.PDF_BUCKET;
    const realPut = bucket.put.bind(bucket);
    let putFails = true;
    bucket.put = async (key, value, options) => {
      if (putFails) { putFails = false; throw new Error("r2 unavailable"); }
      return realPut(key, value, options);
    };

    const first = await deliver(call, "crash_2");
    expect(first.status).toBe(500);
    expect(billing.calls.authorize.length).toBe(1);
    expect(billing.calls.commit.length).toBe(0);

    const instance = env.PROJECT_DO.instances.get("crash_2");
    const held = await instance.load();
    expect(held.deliveryHold).toBeTruthy();
    const reservationId = held.deliveryHold.reservationId;

    // The retry commits the SAME reservation — creds commits are
    // idempotent on reservationId, which is what makes a lost response
    // safe. No second authorize.
    const second = await deliver(call, "crash_2");
    expect(second.status).toBe(200);
    expect(billing.calls.authorize.length).toBe(1);
    expect(billing.calls.commit.length).toBe(1);
    expect(billing.calls.commit[0].reservationId).toBe(reservationId);
  });

  test("abandoning a project with a stranded hold releases it", async () => {
    const billing = fakeBilling();
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "crash_3");

    const bucket = env.PDF_BUCKET;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async () => { throw new Error("r2 unavailable"); };
    const first = await deliver(call, "crash_3");
    expect(first.status).toBe(500);
    expect(billing.calls.authorize.length).toBe(1);

    bucket.put = realPut;
    const abandoned = await call("/v1/projects/crash_3/abandon", {
      method: "POST", headers: CREDS_HEADERS, body: {},
    });
    expect(abandoned.status).toBe(200);
    expect(billing.calls.release.length).toBe(1);
    expect(billing.calls.release[0].reservationId).toBe("res_1");
    expect(billing.calls.commit.length).toBe(0);
  });

  test("the alarm releases a stranded hold on a terminal project", async () => {
    const billing = fakeBilling();
    const { env } = await httpHarness({ BILLING: billing });
    const { ProjectDO } = await import("../workers/flatwrite-deliver/src/project-do.js");
    const storage = fakeStorage();
    const stub = new ProjectDO({ storage }, env);

    // Seed a terminal project carrying a delivery hold, the way a crash
    // between authorize and commit leaves it.
    await storage.put("project", {
      id: "crash_4",
      state: projectCore.STATES.ABANDONED,
      accountId: "acct_wallet",
      rail: "creds",
      markdown: "",
      rate: { microsPerUnit: MICROS_PER_UNIT, currency: "USD" },
      estimate: { units: 1, micros: MICROS_PER_UNIT, currency: "USD", formatted: "$0.02" },
      budget: { micros: 2000000, units: 100, currency: "USD", formatted: "$2.00" },
      baseUnits: 1,
      units: 1,
      counters: { stylePasses: 0, contentPasses: 0 },
      passes: 0,
      pendingLedger: [],
      billableLedger: [],
      style: {},
      rendererVersion: "1",
      deliveryHold: { reservationId: "res_stranded", accountId: "acct_wallet", units: 1, at: 1 },
      openedAt: 1,
      expiresAt: 2,
      deliveredAt: null,
      renderedAt: null,
      endedAt: 3,
    });
    await stub.alarm();
    expect(billing.calls.release.length).toBe(1);
    expect(billing.calls.release[0].reservationId).toBe("res_stranded");
    expect(billing.calls.release[0].accountId).toBe("acct_wallet");
  });

  test("an ambiguous commit keeps hold and bytes; the identical retry settles once", async () => {
    const billing = fakeBilling();
    // Route the FIRST commit through the stateful wallet — the debit
    // lands, then the transport fails, which is the true ambiguous
    // case: the wallet settled but the caller never learned it. The
    // retry must hit the fake's own dedup, not a stubbed success.
    const realCommit = billing.commit.bind(billing);
    let failOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failOnce) { failOnce = false; throw new Error("rpc down"); }
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_1");

    const balanceBefore = billing._balance();
    const first = await deliver(call, "amb_1");
    expect(first.status).toBe(503);
    expect((await first.json()).code).toBe("BILLING_UNAVAILABLE");
    // The wallet DID debit — the response was what got lost.
    expect(billing._balance()).toBe(balanceBefore - MICROS_PER_UNIT);
    // Hold and stored bytes survive — nothing was released or deleted.
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
    const held = await env.PROJECT_DO.instances.get("amb_1").load();
    expect(held.deliveryHold).toBeTruthy();
    expect(held.deliveryHold.commitAttempted).toBe(true);
    expect(held.state).toBe("OPEN");
    // Recovery was armed BEFORE the commit went out: even if this request
    // never returns, the DO has a near-term replay rather than waiting
    // for the 24h project expiry.
    const recoveryAlarm = env.PROJECT_DO.instances.get("amb_1").state.storage.getAlarm();
    expect(recoveryAlarm).not.toBe(null);
    expect(recoveryAlarm).toBeLessThan(held.expiresAt);

    const second = await deliver(call, "amb_1");
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.receipt.micros).toBe(MICROS_PER_UNIT);
    expect(body.receipt.duplicate).toBe(true);
    // No second authorization and NO second debit — the retry deduped.
    expect(billing.calls.authorize).toHaveLength(1);
    expect(billing.calls.commit).toHaveLength(2);
    expect(billing.calls.commit[1].reservationId).toBe(billing.calls.commit[0].reservationId);
    expect(billing._balance()).toBe(balanceBefore - MICROS_PER_UNIT);
    expect(billing.calls.release).toHaveLength(0);
    const status = await (await call("/v1/projects/amb_1", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("DELIVERED");
  });

  test("a structured 503 commit outcome is ambiguous, not a rejection", async () => {
    const billing = fakeBilling();
    // The wallet debit really lands, then the RPC layer reports its
    // generic infrastructure failure. A 503 is not proof that no charge
    // exists, so the delivery must keep the hold and bytes rather than
    // releasing and deleting them.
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
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_503");

    const first = await deliver(call, "amb_503");
    expect(first.status).toBe(503);
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
    const held = await env.PROJECT_DO.instances.get("amb_503").load();
    expect(held.deliveryHold).toBeTruthy();
    expect(held.deliveryHold.commitAttempted).toBe(true);

    const retry = await deliver(call, "amb_503");
    expect(retry.status).toBe(200);
    expect((await retry.json()).receipt.duplicate).toBe(true);
    expect(billing.calls.commit).toHaveLength(2);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("a commit success without chargedMicros is unknown, never a fabricated receipt", async () => {
    // The wallet contract always carries chargedMicros on success, so a
    // bare { ok: true } is a malformed response — ambiguous by the same
    // rule as a 5xx. Treating it as definitive would record the LOCAL
    // estimate as the receipt, fabricating a charge the wallet never
    // confirmed. The delivery must hold and retry the same reservation;
    // when the substantiated duplicate arrives it settles exactly once.
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    let obscureOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (obscureOnce) {
        obscureOnce = false;
        return { ok: true };
      }
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_phantom");

    const first = await deliver(call, "amb_phantom");
    expect(first.status).toBe(503);
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
    const held = await env.PROJECT_DO.instances.get("amb_phantom").load();
    expect(held.deliveryHold).toBeTruthy();
    expect(held.state).toBe("OPEN");

    const retry = await deliver(call, "amb_phantom");
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.receipt.micros).toBe(MICROS_PER_UNIT);
    expect(body.receipt.duplicate).toBe(true);
    expect(billing.calls.commit).toHaveLength(2);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("a non-integer or negative chargedMicros is likewise not a substantiated charge", async () => {
    for (const bad of [399.5, -1, "500", null]) {
      const billing = fakeBilling();
      const realCommit = billing.commit.bind(billing);
      let obscureOnce = true;
      billing.commit = async (reservationId, accountId, request) => {
        const result = await realCommit(reservationId, accountId, request);
        if (obscureOnce) {
          obscureOnce = false;
          return { ok: true, chargedMicros: bad };
        }
        return result;
      };
      const { call } = await httpHarness({ BILLING: billing });
      await openProject(call, `amb_bad_${String(bad)}`.replace(/[^a-zA-Z0-9_]/g, ""));

      const first = await deliver(call, `amb_bad_${String(bad)}`.replace(/[^a-zA-Z0-9_]/g, ""));
      expect(first.status).toBe(503);
      expect(billing.calls.release).toHaveLength(0);

      const retry = await deliver(call, `amb_bad_${String(bad)}`.replace(/[^a-zA-Z0-9_]/g, ""));
      expect(retry.status).toBe(200);
      expect((await retry.json()).receipt.micros).toBe(MICROS_PER_UNIT);
    }
  });

  test("a committed retry survives a post-commit rate-card move", async () => {
    let quoteRate = MICROS_PER_UNIT;
    let commitRate = MICROS_PER_UNIT;
    const billing = fakeBilling({
      quoteMicrosPerUnit: () => quoteRate,
      commitMicrosPerUnit: () => commitRate,
    });
    const realCommit = billing.commit.bind(billing);
    let failOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failOnce) { failOnce = false; throw new Error("rpc down"); }
      return result;
    };
    const { call } = await httpHarness({ BILLING: billing });
    // $0.03 fits the original one-unit price ($0.02) but not the
    // quadrupled card ($0.08) that arrives after the first commit has
    // already landed and its response been lost.
    await openProject(call, "amb_rate", { budgetAmount: 3 });

    const balanceBefore = billing._balance();
    expect((await deliver(call, "amb_rate")).status).toBe(503);
    expect(billing._balance()).toBe(balanceBefore - MICROS_PER_UNIT);

    quoteRate = MICROS_PER_UNIT * 4;
    commitRate = MICROS_PER_UNIT * 4;
    const retry = await deliver(call, "amb_rate");
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.receipt.micros).toBe(MICROS_PER_UNIT);
    expect(body.receipt.duplicate).toBe(true);
    expect(billing.calls.commit).toHaveLength(2);
    expect(billing._balance()).toBe(balanceBefore - MICROS_PER_UNIT);
  });

  test("a hold replay keeps the originally held renderedAt", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    let failOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failOnce) { failOnce = false; throw new Error("rpc down"); }
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_ts");

    expect((await deliver(call, "amb_ts", { renderedAt: 1111 })).status).toBe(503);
    // The retry is not allowed to rewrite the timestamp the original
    // reservation settled: recovery belongs to the first render.
    const retry = await deliver(call, "amb_ts", { renderedAt: 2222 });
    expect(retry.status).toBe(200);
    const project = await env.PROJECT_DO.instances.get("amb_ts").load();
    expect(project.renderedAt).toBe(1111);
  });

  test("an absent held renderedAt recovers as null, not epoch zero", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    let failOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failOnce) { failOnce = false; throw new Error("rpc down"); }
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_ts_null");

    expect((await deliver(call, "amb_ts_null")).status).toBe(503);
    const retry = await deliver(call, "amb_ts_null", { renderedAt: 2222 });
    expect(retry.status).toBe(200);
    const project = await env.PROJECT_DO.instances.get("amb_ts_null").load();
    expect(project.renderedAt).toBe(null);
  });

  test("abandon during an unresolved commit refuses, then reports the settled delivery", async () => {
    const billing = fakeBilling();
    // Every commit while the "outage" lasts debits wallet-side and then
    // loses the response — the reservation really did settle.
    const realCommit = billing.commit.bind(billing);
    let failCommits = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failCommits) throw new Error("rpc down");
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "amb_2");
    expect((await deliver(call, "amb_2")).status).toBe(503);

    // The commit outcome is unknown: the abandon must not release the
    // hold or delete the bytes — it answers retryable instead.
    const pending = await call("/v1/projects/amb_2/abandon", {
      method: "POST", headers: CREDS_HEADERS, body: {},
    });
    expect(pending.status).toBe(503);
    expect((await pending.json()).code).toBe("BILLING_UNAVAILABLE");
    expect(billing.calls.release).toHaveLength(0);
    expect(env.PDF_BUCKET.objects.size).toBe(1);

    // Once the commit resolves ok the charge has landed: the project
    // is DELIVERED and can no longer be abandoned.
    failCommits = false;
    const settled = await call("/v1/projects/amb_2/abandon", {
      method: "POST", headers: CREDS_HEADERS, body: {},
    });
    expect(settled.status).toBe(409);
    expect((await settled.json()).code).toBe("ILLEGAL_TRANSITION");
    expect(billing.calls.release).toHaveLength(0);
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    const status = await (await call("/v1/projects/amb_2", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("DELIVERED");
    expect(status.event.micros).toBe(MICROS_PER_UNIT);
  });

  test("the alarm resolves a pending commit into DELIVERED", async () => {
    const billing = fakeBilling({
      commit: async (reservationId) => (reservationId === "res_pending"
        ? { ok: true, chargedMicros: MICROS_PER_UNIT, availableMicros: 999_980_000, duplicate: true }
        : { ok: false, status: 404, code: "unknown_reservation" }),
    });
    const { env } = await httpHarness({ BILLING: billing });
    const { ProjectDO } = await import("../workers/flatwrite-deliver/src/project-do.js");
    const storage = fakeStorage();
    const stub = new ProjectDO({ storage }, env);
    const key = "projects/alarm_settle/document.pdf";
    await storage.put("project", {
      id: "alarm_settle",
      state: projectCore.STATES.OPEN,
      accountId: "acct_wallet",
      rail: "creds",
      markdown: "# Hi",
      rate: { microsPerUnit: MICROS_PER_UNIT, currency: "USD" },
      estimate: { units: 1, micros: MICROS_PER_UNIT, currency: "USD", formatted: "$0.02" },
      budget: { micros: 2000000, units: 100, currency: "USD", formatted: "$2.00" },
      baseUnits: 1,
      units: 1,
      counters: { stylePasses: 0, contentPasses: 0 },
      passes: 0,
      pendingLedger: [],
      billableLedger: [],
      style: {},
      rendererVersion: "1",
      deliveryHold: {
        reservationId: "res_pending", accountId: "acct_wallet", units: 1, at: 1,
        commitAttempted: true,
      },
      openedAt: 1,
      expiresAt: Date.now() + 3_600_000,
      deliveredAt: null,
      renderedAt: null,
      endedAt: null,
    });
    await storage.put("pdf", { key, stored: true, size: 4, sha256: "x", pageCount: 1 });
    env.PDF_BUCKET.objects.set(key, { value: new Uint8Array([1, 2, 3, 4]) });

    await stub.alarm();
    const settled = await storage.get("project");
    expect(settled.state).toBe("DELIVERED");
    expect(settled.deliveryHold).toBe(null);
    expect(settled.billableLedger[0].micros).toBe(MICROS_PER_UNIT);
    // The artifact stays — it is the delivered PDF, not orphaned bytes.
    expect(env.PDF_BUCKET.objects.has(key)).toBe(true);
    expect(billing.calls.commit).toHaveLength(1);
    expect(billing.calls.commit[0].reservationId).toBe("res_pending");
    expect(billing.calls.release).toHaveLength(0);
  });

  test("a pass cannot mutate units under an outstanding delivery hold", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    billing.commit = async (...args) => {
      await realCommit(...args);
      throw new Error("rpc down");
    };
    const { call } = await httpHarness({ BILLING: billing });
    await openProject(call, "hold_pass");
    expect((await deliver(call, "hold_pass")).status).toBe(503);

    const pass = await call("/v1/projects/hold_pass/passes", {
      method: "POST", headers: CREDS_HEADERS,
      body: { kind: "content", markdown: "# Much longer replacement document\n\nwith more words to reprice" },
    });
    expect(pass.status).toBe(409);
    expect((await pass.json()).code).toBe("DELIVERY_IN_PROGRESS");
    // The project is untouched — units still match the hold.
    const status = await (await call("/v1/projects/hold_pass", { headers: CREDS_HEADERS })).json();
    expect(status.project.units).toBe(1);
  });

  test("a retry carrying different PDF bytes is refused while the hold stands", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    billing.commit = async (...args) => {
      await realCommit(...args);
      throw new Error("rpc down");
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "hold_bytes");
    expect((await deliver(call, "hold_bytes")).status).toBe(503);

    // Same revision, same page count — different artifact bytes.
    const swapped = await call("/v1/projects/hold_bytes/deliver", {
      method: "POST", headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64_ALT },
    });
    expect(swapped.status).toBe(409);
    expect((await swapped.json()).code).toBe("DELIVERY_IN_PROGRESS");
    // The stored artifact is still the FIRST upload's bytes — compare
    // the payload, not just the object count.
    const key = "projects/hold_bytes/document.pdf";
    const storedEntry = env.PDF_BUCKET.objects.get(key);
    const storedBytes = storedEntry.value instanceof Uint8Array
      ? storedEntry.value
      : new Uint8Array(storedEntry.value ?? storedEntry);
    const firstBytes = Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));
    expect(Buffer.from(storedBytes).equals(Buffer.from(firstBytes))).toBe(true);
    // And the identical retry still works once the commit recovers —
    // replaying the commit must not rewrite the stored bytes.
    billing.commit = realCommit;
    const retry = await deliver(call, "hold_bytes");
    expect(retry.status).toBe(200);
    expect(env.PDF_BUCKET.objects.get(key)).toBe(storedEntry);
  });

  test("expiry releases a hold whose commit was never submitted", async () => {
    const billing = fakeBilling();
    const { env } = await httpHarness({ BILLING: billing });
    const { ProjectDO } = await import("../workers/flatwrite-deliver/src/project-do.js");
    const storage = fakeStorage();
    const stub = new ProjectDO({ storage }, env);
    const key = "projects/alarm_unsubmitted/document.pdf";
    await storage.put("project", {
      id: "alarm_unsubmitted",
      state: projectCore.STATES.OPEN,
      accountId: "acct_wallet",
      rail: "creds",
      markdown: "# Hi",
      rate: { microsPerUnit: MICROS_PER_UNIT, currency: "USD" },
      estimate: { units: 1, micros: MICROS_PER_UNIT, currency: "USD", formatted: "$0.02" },
      budget: { micros: 2000000, units: 100, currency: "USD", formatted: "$2.00" },
      baseUnits: 1,
      units: 1,
      counters: { stylePasses: 0, contentPasses: 0 },
      passes: 0,
      pendingLedger: [],
      billableLedger: [],
      style: {},
      rendererVersion: "1",
      // Bytes stored but NO commitAttempted — the isolate died between
      // the bucket write and the commit RPC. No charge can exist.
      deliveryHold: { reservationId: "res_unsubmitted", accountId: "acct_wallet", units: 1, at: 1 },
      openedAt: 1,
      expiresAt: Date.now() - 1000,
      deliveredAt: null,
      renderedAt: null,
      endedAt: null,
    });
    await storage.put("pdf", { key, stored: true, size: 4, sha256: "x", pageCount: 1 });
    env.PDF_BUCKET.objects.set(key, { value: new Uint8Array([1, 2, 3, 4]) });

    await stub.alarm();
    const expired = await storage.get("project");
    expect(expired.state).toBe("EXPIRED");
    expect(expired.deliveryHold).toBe(null);
    expect(billing.calls.commit).toHaveLength(0);
    expect(billing.calls.release).toHaveLength(1);
    expect(billing.calls.release[0].reservationId).toBe("res_unsubmitted");
    expect(env.PDF_BUCKET.objects.has(key)).toBe(false);
  });

  test("an expired retry RESOLVES the held commit instead of answering 410 for a paid delivery", async () => {
    // The commit debits wallet-side and the response is lost, then the
    // project outlives its TTL before the client retries. A blanket 410
    // would tell the caller their paid delivery died while the expiry
    // alarm was still going to settle it — so the delivery path must
    // resolve the hold first: the settled charge completes the delivery
    // and the exact replay recovers its receipt.
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    let failCommits = true;
    billing.commit = async (reservationId, accountId, request) => {
      const result = await realCommit(reservationId, accountId, request);
      if (failCommits) throw new Error("rpc down");
      return result;
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "exp_held");
    expect((await deliver(call, "exp_held")).status).toBe(503);

    // Outlive the TTL with the hold still outstanding.
    const instance = env.PROJECT_DO.instances.get("exp_held");
    const stored = await instance.state.storage.get("project");
    await instance.state.storage.put("project", { ...stored, expiresAt: Date.now() - 1000 });

    // The outage ends; the resolution replay dedups the settled charge.
    failCommits = false;
    const retry = await deliver(call, "exp_held");
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.receipt.duplicate).toBe(true);
    expect(body.receipt.micros).toBe(MICROS_PER_UNIT);
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
  });

  test("an expired retry with a still-unknown outcome stays retryable, never 410", async () => {
    const billing = fakeBilling();
    const realCommit = billing.commit.bind(billing);
    billing.commit = async (...args) => {
      await realCommit(...args);
      throw new Error("rpc down");
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "exp_pending");
    expect((await deliver(call, "exp_pending")).status).toBe(503);

    const instance = env.PROJECT_DO.instances.get("exp_pending");
    const stored = await instance.state.storage.get("project");
    await instance.state.storage.put("project", { ...stored, expiresAt: Date.now() - 1000 });

    const retry = await deliver(call, "exp_pending");
    expect(retry.status).toBe(503);
    expect((await retry.json()).code).toBe("BILLING_UNAVAILABLE");
    // Everything is kept: the bytes, the reservation, the hold.
    expect(env.PDF_BUCKET.objects.size).toBe(1);
    expect(billing.calls.release).toHaveLength(0);
    const held = await instance.load();
    expect(held.deliveryHold).toBeTruthy();
    expect(held.state).toBe("OPEN");
  });

  test("an expired retry answers an honest 410 once the hold clears unsettled", async () => {
    // Nothing landed wallet-side (transport died before the RPC), and
    // the replay is definitively rejected — only THEN is expiry the
    // truth: no charge exists, the reservation is released, the bytes
    // are purged.
    const billing = fakeBilling();
    let first = true;
    billing.commit = async () => {
      if (first) { first = false; throw new Error("rpc down"); }
      return { ok: false, status: 402, code: "budget_exceeded" };
    };
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "exp_cleared");
    expect((await deliver(call, "exp_cleared")).status).toBe(503);

    const instance = env.PROJECT_DO.instances.get("exp_cleared");
    const stored = await instance.state.storage.get("project");
    await instance.state.storage.put("project", { ...stored, expiresAt: Date.now() - 1000 });

    const retry = await deliver(call, "exp_cleared");
    expect(retry.status).toBe(410);
    expect((await retry.json()).code).toBe("PROJECT_EXPIRED");
    expect(billing.calls.release).toHaveLength(1);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });
});

describe("retention and cleanup", () => {
  test("delivered projects purge bytes and markdown at retention; the event stays", async () => {
    const { call, env } = await httpHarness({
      PDF_RETENTION_MS: "1000",
      DOWNLOAD_TOKEN_SECRET: "retention-secret",
      PUBLIC_BASE_URL: "https://flatwrite.creds.im",
    });
    await openProject(call, "ret_1", { markdown: "# Secret draft" });
    const delivered = await deliver(call, "ret_1");
    expect(delivered.status).toBe(200);
    expect(env.PDF_BUCKET.objects.size).toBe(1);

    // The signed artifact URL the delivery returned opens the PDF
    // with no credentials — prove it works BEFORE retention so the
    // post-purge 404 below is about the missing bytes, not a bad URL.
    const deliveredBody = await delivered.json();
    expect(deliveredBody.url).toContain("token=");
    const artifactPath = new URL(deliveredBody.url).pathname + new URL(deliveredBody.url).search;
    const before = await call(artifactPath);
    expect(before.status).toBe(200);
    expect(before.headers.get("content-type")).toContain("application/pdf");

    const instance = env.PROJECT_DO.instances.get("ret_1");
    const project = await instance.load();
    await instance.save({ ...project, deliveredAt: Date.now() - 100000 });
    await instance.alarm();

    expect(env.PDF_BUCKET.objects.size).toBe(0);
    const status = await (await call("/v1/projects/ret_1?include=markdown", { headers: CREDS_HEADERS })).json();
    expect(status.markdown).toBe("");
    expect(status.event).not.toBe(null);
    const doc = await call("/v1/projects/ret_1/document.pdf");
    expect(doc.status).toBe(401); // no token, no key
    // The still-valid token now reaches a project whose bytes are
    // gone: the missing-document response, not a auth failure.
    const after = await call(artifactPath);
    expect(after.status).toBe(404);
    expect((await after.json()).code).toBe("NOT_FOUND");
  });

  test("a failed bucket delete keeps the cleanup record and retries", async () => {
    const { call, env } = await httpHarness({ PDF_RETENTION_MS: "1000" });
    await openProject(call, "ret_2", { markdown: "# Draft" });
    await deliver(call, "ret_2");

    const instance = env.PROJECT_DO.instances.get("ret_2");
    const project = await instance.load();
    await instance.save({ ...project, deliveredAt: Date.now() - 100000 });

    let deleteFails = true;
    const bucket = env.PDF_BUCKET;
    const realDelete = bucket.delete.bind(bucket);
    bucket.delete = async (key) => {
      if (deleteFails) throw new Error("r2 delete failed");
      return realDelete(key);
    };

    await instance.alarm();
    // Record retained, alarm re-armed.
    expect(instance.state.storage.map.has("pdf")).toBe(true);
    expect(instance.state.storage.getAlarm()).not.toBe(null);

    deleteFails = false;
    await instance.alarm();
    expect(instance.state.storage.map.has("pdf")).toBe(false);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });

  test("an interrupted bucket delete cannot leave a reusable stored marker", async () => {
    const { call, env } = await httpHarness({ PDF_RETENTION_MS: "1000" });
    await openProject(call, "ret_crash", { markdown: "# Draft" });
    await deliver(call, "ret_crash");

    const instance = env.PROJECT_DO.instances.get("ret_crash");
    const key = "projects/ret_crash/document.pdf";
    const realMetaDelete = instance.state.storage.delete.bind(instance.state.storage);
    let failMetaDelete = true;
    instance.state.storage.delete = async (storageKey) => {
      // The isolate dies after the object delete but before the metadata
      // delete. The object is gone; the record must already say so.
      if (failMetaDelete && storageKey === "pdf") throw new Error("isolate died");
      return realMetaDelete(storageKey);
    };

    const cleaned = await instance.deletePdf();
    expect(cleaned).toBe(false);
    expect(env.PDF_BUCKET.objects.has(key)).toBe(false);
    expect(instance.state.storage.map.get("pdf").stored).toBe(false);

    // Cleanup is retryable: the next alarm removes the retained metadata
    // even though the object itself is already gone.
    failMetaDelete = false;
    expect(await instance.deletePdf()).toBe(true);
    expect(instance.state.storage.map.has("pdf")).toBe(false);
  });
});

describe("auth hardening", () => {
  test("the retired billing surface is gone: no pricing, checkout, webhook or unversioned projects", async () => {
    const { call } = await httpHarness();
    for (const path of ["/pricing", "/checkout/credit-pack", "/webhooks/stripe", "/projects", "/customers/acct_x/credits"]) {
      const res = await call(path, { method: "POST", body: {} });
      expect(res.status).toBe(404);
    }
    // /health stays open and says what is bound.
    const health = await call("/health");
    expect(health.status).toBe(200);
    expect((await health.json()).service).toBe("flatwrite-deliver");
  });

  test("live mode without a BILLING binding fails closed on protected routes", async () => {
    const { call } = await httpHarness({ BILLING: undefined });
    expect((await call("/health")).status).toBe(200);
    const res = await call("/v1/projects", {
      method: "POST", headers: CREDS_HEADERS, body: { id: "x1", markdown: "# Hi" },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("BILLING_UNAVAILABLE");
  });

  test("the delivered URL carries a working expiring download token", async () => {
    const { call } = await httpHarness({
      DOWNLOAD_TOKEN_SECRET: "secret-key",
      PUBLIC_BASE_URL: "https://flatwrite.creds.im",
    });
    await openProject(call, "tok_1", { markdown: "# Hi" });
    const delivered = await deliver(call, "tok_1");
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    expect(body.url).toContain("token=");

    const noKey = await call("/v1/projects/tok_1/document.pdf");
    expect(noKey.status).toBe(401);

    const viaWorker = await call(new URL(body.url).pathname + new URL(body.url).search);
    expect(viaWorker.status).toBe(200);
    expect(viaWorker.headers.get("content-type")).toBe("application/pdf");
    // The body is the uploaded artifact byte-for-byte, not a stub.
    const served = new Uint8Array(await viaWorker.arrayBuffer());
    const uploaded = Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));
    expect(Buffer.from(served).equals(Buffer.from(uploaded))).toBe(true);

    const tampered = await call(
      new URL(body.url).pathname + new URL(body.url).search.replace(/token=[0-9a-f]+/, `token=${"0".repeat(64)}`),
    );
    expect(tampered.status).toBe(401);
  });
});

describe("security audit: the bill is measured from the artifact", () => {
  test("declared 1 page but delivered 3: billed for 3, sha measured not asserted", async () => {
    const billing = fakeBilling();
    const { call, env } = await httpHarness({ BILLING: billing });
    await openProject(call, "sec_meas", { pages: 1 });

    const threePages = await multiPagePdfB64(3);
    const delivered = await deliver(call, "sec_meas", {
      bytesBase64: threePages, sha256: "aaaa", pageCount: 1,
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    // The measured 3 pages price the document — the declared 1 does not.
    expect(body.project.pageCountSource).toBe("measured");
    expect(body.receipt.micros).toBe(3 * MICROS_PER_UNIT);
    expect(body.pdf.pageCount).toBe(3);
    expect(body.pdf.sha256).toBe(await sha256HexOf(Uint8Array.from(atob(threePages), (c) => c.charCodeAt(0))));
    expect(body.pdf.sha256).not.toBe("aaaa");

    // The wallet committed the measured units, not the declared ones.
    expect(billing.calls.commit[0].request.quantity).toBe(3);
  });

  test("measured pages past the budget refuse delivery and spend nothing", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({ BILLING: billing });
    // 4 minor units = 40000 micros = a 2-unit budget at 20000/unit.
    await openProject(call, "sec_over", { pages: 1, budgetAmount: 4 });

    const res = await deliver(call, "sec_over", { bytesBase64: await multiPagePdfB64(3) });
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("BUDGET_EXCEEDED");
    expect(billing.calls.authorize.length).toBe(0);
    expect(billing.calls.commit.length).toBe(0);
    expect(billing._balance()).toBe(1_000_000_000);
    const status = await (await call("/v1/projects/sec_over", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("OPEN");
  });
});

describe("security audit: project ids are owned", () => {
  test("an owned mutation with an unparseable body fails closed without caller identity", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "own_malformed", { markdown: "# Mine" });
    const instance = env.PROJECT_DO.instances.get("own_malformed");

    const anonymous = await instance.fetch(new Request("https://do.internal/abandon", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    }));
    expect(anonymous.status).toBe(409);
    const stillOpen = await instance.load();
    expect(stillOpen.state).toBe("OPEN");
    expect(stillOpen.markdown).toBe("# Mine");

    // The public worker also forwards the identified account as a query
    // parameter precisely so this malformed-body case remains authenticated.
    const identified = await instance.fetch(new Request("https://do.internal/abandon?accountId=acct_wallet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    }));
    expect(identified.status).toBe(200);
    expect((await instance.load()).state).toBe("ABANDONED");
  });

  test("a second account cannot adopt, read-markdown, deliver or abandon the project", async () => {
    const billing = fakeBilling({
      accounts: { creds_live_owner: "acct_owner", creds_live_other: "acct_other" },
    });
    const { call, env } = await httpHarness({
      BILLING: billing,
      DOWNLOAD_TOKEN_SECRET: "ownership-secret",
      PUBLIC_BASE_URL: "https://flatwrite.creds.im",
    });
    const owner = { Authorization: "Bearer creds_live_owner" };
    const other = { Authorization: "Bearer creds_live_other" };

    const opened = await call("/v1/projects", {
      method: "POST", headers: owner, body: { id: "own_1", markdown: "# Mine" },
    });
    expect(opened.status).toBe(201);

    // Re-opening the id under another account is a conflict, not an adoption.
    const adopt = await call("/v1/projects", {
      method: "POST", headers: other, body: { id: "own_1", markdown: "# Theirs" },
    });
    expect(adopt.status).toBe(409);
    expect((await adopt.json()).code).toBe("PROJECT_OWNERSHIP_CONFLICT");

    // The markdown read is ownership-gated.
    const readMarkdown = await call("/v1/projects/own_1?include=markdown", { headers: other });
    expect(readMarkdown.status).toBe(409);

    // Mutations carry the identified account and conflict the same way.
    const pass = await call("/v1/projects/own_1/passes", {
      method: "POST", headers: other, body: { kind: "style" },
    });
    expect(pass.status).toBe(409);
    const deliverRes = await call("/v1/projects/own_1/deliver", {
      method: "POST", headers: other, body: { bytesBase64: PDF_B64 },
    });
    expect(deliverRes.status).toBe(409);
    const abandon = await call("/v1/projects/own_1/abandon", {
      method: "POST", headers: other, body: {},
    });
    expect(abandon.status).toBe(409);

    // Nothing was spent and nothing was stored by the foreign calls.
    expect(billing.calls.authorize.length).toBe(0);
    expect(env.PDF_BUCKET.objects.size).toBe(0);

    // The owner delivers normally — and the wallet charges the owner's key.
    const ok = await call("/v1/projects/own_1/deliver", {
      method: "POST", headers: owner, body: { bytesBase64: PDF_B64 },
    });
    expect(ok.status).toBe(200);
    const delivered = await ok.json();
    expect(billing.calls.authorize[0].key).toBe("creds_live_owner");
    expect(billing.calls.authorize[0].request.service).toBe("flatwrite");
    expect(billing.calls.authorize[0].request.op).toBe("pdf_delivery");

    // Ownership is not just a markdown flag: the bare status, the
    // include selector, exact replay, and the document route all reject
    // the other account without exposing whether the artifact exists.
    expect((await call("/v1/projects/own_1", { headers: other })).status).toBe(409);
    expect((await call("/v1/projects/own_1?include=markdown", { headers: other })).status).toBe(409);
    const foreignReplay = await call("/v1/projects/own_1/deliver", {
      method: "POST", headers: other, body: { bytesBase64: PDF_B64 },
    });
    expect(foreignReplay.status).toBe(409);
    const foreignDocument = await call("/v1/projects/own_1/document.pdf", { headers: other });
    expect(foreignDocument.status).toBe(404);
    expect(billing.calls.authorize.length).toBe(1);
    expect(billing.calls.commit.length).toBe(1);

    // The owner can read it with the key; the signed URL remains the
    // browser-openable path and carries no credential at all.
    const ownerDocument = await call("/v1/projects/own_1/document.pdf", { headers: owner });
    expect(ownerDocument.status).toBe(200);
    expect(delivered.url).toContain("token=");
    const signedPath = new URL(delivered.url).pathname + new URL(delivered.url).search;
    expect((await call(signedPath)).status).toBe(200);
    expect((await call("/v1/projects/own_1/document.pdf")).status).toBe(401);
  });
});

describe("security audit: project id charset", () => {
  test("non-ASCII and CR/LF ids are refused at open", async () => {
    const { call } = await httpHarness();
    for (const bad of ["bäd", "a\nb", "a\rb", "-lead", ".dot", "x".repeat(200)]) {
      const res = await call("/v1/projects", {
        method: "POST", headers: CREDS_HEADERS, body: { id: bad, markdown: "# Hi" },
      });
      expect(res.status).toBe(400);
    }
  });

  test("a legacy non-ASCII id still serves the document with an RFC 5987 header", async () => {
    const { env } = await httpHarness();
    const { ProjectDO } = await import("../workers/flatwrite-deliver/src/project-do.js");
    const storage = fakeStorage();
    const bucket = env.PDF_BUCKET;
    await bucket.put("projects/bäd/document.pdf", new TextEncoder().encode("%PDF-1.4 fake"));
    await storage.put("project", {
      id: "bäd", state: "DELIVERED", accountId: "anonymous", markdown: "",
      rate: { microsPerUnit: MICROS_PER_UNIT, currency: "USD" },
      estimate: {}, budget: { micros: 1, units: 1 }, baseUnits: 1, units: 1,
      counters: {}, passes: 0, pendingLedger: [], billableLedger: [],
      style: {}, rendererVersion: "1",
      openedAt: 1, expiresAt: 2, deliveredAt: 3, renderedAt: null, endedAt: null,
    });
    await storage.put("pdf", { key: "projects/bäd/document.pdf", stored: true });
    const stub = new ProjectDO({ storage }, env);
    const res = await stub.fetch(new Request("https://do.internal/document"));
    expect(res.status).toBe(200);
    const cd = res.headers.get("content-disposition") || "";
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).toContain(encodeURIComponent("bäd.pdf"));
  });
});

describe("coderabbit r3: unreadable PDFs never bill", () => {
  test("EOF markers without readable page structure are rejected 400, project stays OPEN", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({ BILLING: billing });
    await openProject(call, "np_1");

    // End markers present, but no page dicts and no /Count — nothing a
    // reader could open, and nothing to measure a bill against.
    const hollow = btoa("%PDF-1.4\ntrailer\n<<>>\nstartxref\n0\n%%EOF");
    const res = await deliver(call, "np_1", { bytesBase64: hollow });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_INPUT");

    expect(billing.calls.authorize.length).toBe(0);
    expect(billing.calls.commit.length).toBe(0);
    const status = await (await call("/v1/projects/np_1", { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe("OPEN");
  });
});

describe("coderabbit r3: PDF validation precedes delivery-time passes", () => {
  test("rejected delivery persists no replacement markdown and no pass", async () => {
    const { call } = await httpHarness();
    await openProject(call, "pv_1", { markdown: "# Original" });

    const res = await deliver(call, "pv_1", {
      bytesBase64: btoa("garbage"), markdown: "# Replacement\n\n" + "x".repeat(5000),
    });
    expect(res.status).toBe(400);

    const status = await (await call("/v1/projects/pv_1?include=markdown", { headers: CREDS_HEADERS })).json();
    expect(status.project.passes).toBe(0);
    expect(status.markdown).toBe("# Original");
  });

  test("replacement fits the budget when the MEASURED artifact is small, despite declared 40 pages", async () => {
    const billing = fakeBilling();
    const { call } = await httpHarness({ BILLING: billing });
    await openProject(call, "pv_2", { markdown: "# Small", budgetAmount: 100 });

    // Declared pages lie high; the artifact measures 1 page. The bill
    // follows the bytes.
    const delivered = await deliver(call, "pv_2", {
      bytesBase64: PDF_B64, markdown: "# Small\n\n" + "word ".repeat(2000), pages: 40,
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    // The bill follows the measured 1-page artifact plus one content
    // pass — nowhere near what 40 declared pages would have cost.
    expect(body.pdf.pageCount).toBe(1);
    expect(body.receipt.micros).toBeLessThan(10 * MICROS_PER_UNIT);
  });
});

describe("markdown privacy", () => {
  test("abandoned and expired projects retain no markdown", async () => {
    const { call, env } = await httpHarness();
    await openProject(call, "priv_ab", { markdown: "# Secret draft" });
    await call("/v1/projects/priv_ab/abandon", { method: "POST", headers: CREDS_HEADERS, body: {} });
    const abandoned = await (await call("/v1/projects/priv_ab?include=markdown", { headers: CREDS_HEADERS })).json();
    expect(abandoned.markdown).toBe("");

    await openProject(call, "priv_ex", { markdown: "# Secret draft 2" });
    const instance = env.PROJECT_DO.instances.get("priv_ex");
    const project = await instance.load();
    await instance.save({ ...project, expiresAt: Date.now() - 1 });
    await instance.alarm();
    const expired = await (await call("/v1/projects/priv_ex?include=markdown", { headers: CREDS_HEADERS })).json();
    expect(expired.markdown).toBe("");
    expect(expired.project.state).toBe("EXPIRED");
  });
});
