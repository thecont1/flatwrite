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
 * Project ledger unit tests — core/project.js, plus a smoke test of the
 * delivery Worker (workers/flatwrite-deliver/) against a fake BILLING
 * service binding.
 *
 * What is pinned here is a set of commercial promises:
 *   - pending usage is not billable until delivery;
 *   - delivery produces exactly one billable event;
 *   - the same project can never produce two bills;
 *   - abandonment and expiry produce no billable event at all;
 *   - the bill never exceeds the ceiling the agent agreed to;
 *   - the wallet is charged once, at delivery, in micro-USD.
 */

import { describe, test, expect } from "bun:test";
import crypto from "node:crypto";
import { PDFDocument } from "pdf-lib";

import projectCore from "../core/project.js";
import meter from "../core/meter.js";

const {
  STATES,
  openProject,
  recordPass,
  raiseBudget,
  deliverProject,
  abandonProject,
  expireProject,
  isExpired,
  pendingUsage,
  billableEventId,
  getBillableEvent,
  sha256Hex,
  ProjectError,
  DEFAULT_TTL_MS,
  DEFAULT_BUDGET_MINOR_UNITS,
  DEFAULT_BUDGET_MICROS,
  MICROS_PER_MINOR,
} = { ...projectCore, MICROS_PER_MINOR: meter.MICROS_PER_MINOR };

const { quoteMicros, computeComplexity, formatMicrosAmount } = meter;

const NOW = 1_700_000_000_000;

/** The creds-billing card rate for flatwrite.pdf_delivery: 20000µs/unit. */
const MICROS_PER_UNIT = 20000;

/** A small, deterministic quote: 4 complexity units at the card rate. */
function makeQuote(units = 4, microsPerUnit = MICROS_PER_UNIT) {
  return quoteMicros(units, microsPerUnit, { currency: "USD" });
}

function open(overrides = {}) {
  return openProject({
    id: "proj_1",
    markdown: "# Doc\n\nBody.",
    quote: makeQuote(),
    now: NOW,
    ttlMs: 60_000,
    accountId: "acct_1",
    ...overrides,
  });
}

describe("openProject", () => {
  test("starts OPEN, with a rate, an estimate and a budget", () => {
    const p = open();
    expect(p.state).toBe(STATES.OPEN);
    expect(p.expiresAt).toBe(NOW + 60_000);
    expect(p.units).toBe(4);
    expect(p.baseUnits).toBe(4);
    // The estimate prices the document; it is not a promise about the total.
    expect(p.estimate.units).toBe(4);
    expect(p.estimate.micros).toBe(80000);
    // The budget is the work limit, not a prediction.
    expect(p.budget.micros).toBe(DEFAULT_BUDGET_MICROS);
    expect(p.budget.units).toBe(DEFAULT_BUDGET_MICROS / MICROS_PER_UNIT);
    expect(p.rate.microsPerUnit).toBe(MICROS_PER_UNIT);
    expect(p.accountId).toBe("acct_1");
    expect(p.rail).toBe("creds");
  });

  test("a document that alone exceeds the budget cannot be opened", () => {
    // 80000 micros = 8 minor units; a 4-cent budget cannot hold it.
    expect(() => open({ budgetAmount: 4 })).toThrow(ProjectError);
    try {
      open({ budgetAmount: 4 });
    } catch (err) {
      expect(err.code).toBe("BUDGET_EXCEEDED");
    }
  });

  test("the default TTL is 24 hours", () => {
    const p = open({ ttlMs: undefined });
    expect(p.expiresAt).toBe(NOW + DEFAULT_TTL_MS);
    expect(DEFAULT_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });

  test("the default budget is $2.00 of work", () => {
    expect(DEFAULT_BUDGET_MINOR_UNITS).toBe(200);
    expect(DEFAULT_BUDGET_MICROS).toBe(200 * MICROS_PER_MINOR);
  });

  test("the pending ledger holds the quoted usage and the billable ledger is empty", () => {
    const p = open();
    expect(p.pendingLedger.length).toBe(1);
    expect(p.billableLedger.length).toBe(0);
    expect(getBillableEvent(p)).toBe(null);
  });

  test("rejects a missing id, a missing quote and a bad timestamp", () => {
    expect(() => openProject({ markdown: "x", quote: makeQuote(), now: NOW })).toThrow(ProjectError);
    expect(() => openProject({ id: "p", now: NOW })).toThrow(ProjectError);
    expect(() => openProject({ id: "p", quote: makeQuote(), now: "nope" })).toThrow(ProjectError);
  });

  test("rejects a quote whose micros is not a non-negative integer", () => {
    expect(() => open({ quote: { units: 4, micros: 80000.5, microsPerUnit: MICROS_PER_UNIT } })).toThrow(ProjectError);
    expect(() => open({ quote: { units: 4, micros: -1, microsPerUnit: MICROS_PER_UNIT } })).toThrow(ProjectError);
  });

  test("rejects a rail that is not the shared wallet", () => {
    expect(() => open({ rail: "stripe" })).toThrow(ProjectError);
    expect(() => open({ rail: "x402" })).toThrow(ProjectError);
    // Absent or 'creds' both land on the wallet.
    expect(open({ rail: undefined }).rail).toBe("creds");
    expect(open({ rail: "creds" }).rail).toBe("creds");
  });

  test("is deterministic — the same inputs give the same project", () => {
    expect(open()).toEqual(open());
  });
});

describe("recordPass", () => {
  test("increments the counters and the running total", () => {
    const p = open();
    const first = recordPass(p, { kind: "style", now: NOW + 1 });
    expect(first.project.counters.stylePasses).toBe(1);
    expect(first.project.counters.contentPasses).toBe(0);
    expect(first.project.passes).toBe(1);
    expect(first.project.units).toBe(4 + 0.25);

    const second = recordPass(first.project, { kind: "content", now: NOW + 2 });
    expect(second.project.counters.contentPasses).toBe(1);
    expect(second.project.units).toBe(4 + 0.25 + 1);
  });

  test("never bills — the pending ledger grows, the billable ledger stays empty", () => {
    let p = open();
    p = recordPass(p, { kind: "style", now: NOW + 1 }).project;
    p = recordPass(p, { kind: "content", now: NOW + 2 }).project;

    expect(p.billableLedger.length).toBe(0);
    expect(getBillableEvent(p)).toBe(null);
    expect(p.pendingLedger.length).toBe(3); // the open entry + two passes
    expect(pendingUsage(p).billable).toBe(false);
  });

  test("the meter runs while the budget lasts", () => {
    const p = open({ budgetAmount: 40 });
    const result = recordPass(p, { kind: "content", now: NOW + 1 });
    expect(result.project.units).toBe(5);
    expect(result.project.billableLedger.length).toBe(0);
  });

  test("a pass that would exceed the budget is refused, like a declined card", () => {
    const p = open({ budgetAmount: 8 }); // 80000 micros = exactly the document's price
    // The document alone fills the budget; a content pass would take
    // the total to 5 units = 100000 micros.
    expect(() => recordPass(p, { kind: "content", now: NOW + 1 })).toThrow(ProjectError);
    try {
      recordPass(p, { kind: "content", now: NOW + 1 });
    } catch (err) {
      expect(err.code).toBe("BUDGET_EXCEEDED");
      expect(err.message).toContain("budget");
    }
    // Nothing was recorded: the refused pass did not happen.
    expect(p.units).toBe(4);
    expect(p.passes).toBe(0);
  });

  test("raising the budget lets the meter continue", () => {
    const p = open({ budgetAmount: 8 });
    expect(() => recordPass(p, { kind: "content", now: NOW + 1 })).toThrow(ProjectError);

    const raised = raiseBudget(p, { budgetAmount: 100, now: NOW + 2 });
    expect(raised.budget.micros).toBe(100 * MICROS_PER_MINOR);
    const next = recordPass(raised, { kind: "content", now: NOW + 3 });
    expect(next.project.units).toBe(5);
  });

  test("the budget can only be raised, never lowered", () => {
    const p = open({ budgetAmount: 100 });
    expect(() => raiseBudget(p, { budgetAmount: 10, now: NOW + 1 })).toThrow(ProjectError);
  });

  test("rejects an unknown pass kind and a pass on a closed project", () => {
    const p = open();
    expect(() => recordPass(p, { kind: "layout" })).toThrow(ProjectError);

    const abandoned = abandonProject(p, { now: NOW + 1 }).project;
    expect(() => recordPass(abandoned, { kind: "style" })).toThrow(ProjectError);
  });

  test("rejects a pass on an expired project", () => {
    const p = open({ ttlMs: 1000 });
    try {
      recordPass(p, { kind: "style", now: NOW + 5000 });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err.code).toBe("PROJECT_EXPIRED");
    }
  });
});

describe("deliverProject", () => {
  test("produces exactly one billable event", () => {
    const p = open();
    const result = deliverProject(p, { now: NOW + 10, renderedAt: NOW + 9 });

    expect(result.project.state).toBe(STATES.DELIVERED);
    expect(result.project.billableLedger.length).toBe(1);
    expect(result.event).toEqual(result.project.billableLedger[0]);
    expect(result.project.pendingLedger.length).toBe(0);
  });

  test("the event has exactly the agreed shape", () => {
    const p = open();
    const { event } = deliverProject(p, { now: NOW + 10 });
    expect(Object.keys(event).sort()).toEqual([
      "accountId",
      "eventId",
      "micros",
      "occurredAt",
      "projectId",
      "units",
    ]);
    expect(event.projectId).toBe("proj_1");
    expect(event.accountId).toBe("acct_1");
    expect(event.units).toBe(4);
    expect(event.micros).toBe(80000);
    expect(event.occurredAt).toBe(NOW + 10);
  });

  test("the event id is derived from the project id and the renderer version", () => {
    const p = open();
    const { event } = deliverProject(p, { now: NOW + 10 });
    expect(event.eventId).toBe(billableEventId("proj_1", "1"));
    expect(event.eventId.startsWith("evt_")).toBe(true);
  });

  test("re-delivering the same project cannot produce a second bill", () => {
    const p = open();
    const first = deliverProject(p, { now: NOW + 10 });

    // The same project, the same renderer version, the same id — so a
    // replayed delivery is idempotent at the wallet.
    expect(billableEventId(p.id, p.rendererVersion)).toBe(first.event.eventId);

    // And the state machine refuses the transition outright.
    expect(() => deliverProject(first.project, { now: NOW + 20 })).toThrow(ProjectError);
    expect(first.project.billableLedger.length).toBe(1);
  });

  test("a different renderer version is a different billable thing", () => {
    const a = billableEventId("proj_1", "1");
    const b = billableEventId("proj_1", "2");
    expect(a).not.toBe(b);
  });

  test("different projects get different event ids", () => {
    expect(billableEventId("proj_1", "1")).not.toBe(billableEventId("proj_2", "1"));
  });

  test("the bill never exceeds the budget", () => {
    const p = open({ budgetAmount: 100 });
    const metered = recordPass(p, { kind: "content", now: NOW + 1 }).project;

    const { event } = deliverProject(metered, { now: NOW + 3 });
    expect(event.micros).toBeLessThanOrEqual(metered.budget.micros);
    // The metered total is what is billed — not the estimate.
    expect(event.micros).toBeGreaterThan(metered.estimate.micros);
  });

  test("expired-then-delivered is rejected", () => {
    const p = open({ ttlMs: 1000 });
    expect(isExpired(p, NOW + 999)).toBe(false);
    expect(isExpired(p, NOW + 1000)).toBe(true);

    try {
      deliverProject(p, { now: NOW + 5000 });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err.code).toBe("PROJECT_EXPIRED");
    }
  });

  test("delivering a closed project throws", () => {
    const p = open();
    const abandoned = abandonProject(p, { now: NOW + 1 }).project;
    expect(() => deliverProject(abandoned, { now: NOW + 2 })).toThrow(ProjectError);
  });
});

describe("abandonProject and expireProject", () => {
  test("abandonment produces no billable event and voids the pending ledger", () => {
    const p = open();
    const passed = recordPass(p, { kind: "content", now: NOW + 1 }).project;
    const result = abandonProject(passed, { now: NOW + 2 });

    expect(result.event).toBe(null);
    expect(result.project.state).toBe(STATES.ABANDONED);
    expect(result.project.pendingLedger.length).toBe(0);
    expect(result.project.billableLedger.length).toBe(0);
    expect(getBillableEvent(result.project)).toBe(null);
  });

  test("expiry produces no billable event and voids the pending ledger", () => {
    const p = open();
    const passed = recordPass(p, { kind: "content", now: NOW + 1 }).project;
    const result = expireProject(passed, { now: NOW + 2 });

    expect(result.event).toBe(null);
    expect(result.project.state).toBe(STATES.EXPIRED);
    expect(result.project.pendingLedger.length).toBe(0);
    expect(result.project.billableLedger.length).toBe(0);
  });

  test("a voided project leaves no trace — it is not a negative bill", () => {
    const p = open();
    const passed = recordPass(p, { kind: "content", now: NOW + 1 }).project;
    const abandoned = abandonProject(passed, { now: NOW + 2 }).project;

    // The abandoned project never reaches a billable ledger at all.
    expect(abandoned.billableLedger).toEqual([]);
    expect(abandoned.units).toBeGreaterThan(0); // the work happened...
    expect(abandoned.billableLedger.length).toBe(0); // ...and is not billed
  });

  test("a delivered project cannot be abandoned or expired", () => {
    const p = open();
    const delivered = deliverProject(p, { now: NOW + 1 }).project;
    expect(() => abandonProject(delivered, { now: NOW + 2 })).toThrow(ProjectError);
    expect(() => expireProject(delivered, { now: NOW + 2 })).toThrow(ProjectError);
  });

  test("abandoning twice throws", () => {
    const p = open();
    const abandoned = abandonProject(p, { now: NOW + 1 }).project;
    expect(() => abandonProject(abandoned, { now: NOW + 2 })).toThrow(ProjectError);
  });
});

describe("pendingUsage", () => {
  test("reports the running total and that it is not yet billable", () => {
    const p = open();
    const passed = recordPass(p, { kind: "style", now: NOW + 1 }).project;
    const usage = pendingUsage(passed);

    expect(usage.units).toBe(4.25);
    expect(usage.micros).toBe(85000);
    expect(usage.formatted).toBe(formatMicrosAmount(85000, "USD"));
    expect(usage.passes).toBe(1);
    expect(usage.counters.stylePasses).toBe(1);
    expect(usage.billable).toBe(false);
  });

  test("is billable only after delivery", () => {
    const delivered = deliverProject(open(), { now: NOW + 1 }).project;
    expect(pendingUsage(delivered).billable).toBe(true);
  });
});

describe("billableEventId", () => {
  test("is deterministic", () => {
    expect(billableEventId("proj_1", "1")).toBe(billableEventId("proj_1", "1"));
  });

  test("cannot be made to collide by concatenation", () => {
    // "a" + "b:c" must not collide with "a:b" + "c".
    expect(billableEventId("a", "b:c")).not.toBe(billableEventId("a:b", "c"));
  });
});

describe("sha256Hex", () => {
  test("matches node:crypto, so the event id is identical everywhere", () => {
    const cases = ["", "abc", "hello world", "x".repeat(55), "x".repeat(56), "x".repeat(64), "ünïcødé"];
    for (const value of cases) {
      expect(sha256Hex(value)).toBe(crypto.createHash("sha256").update(value).digest("hex"));
    }
  });
});

describe("the full walk", () => {
  test("open → three passes → deliver prints one billable event and the final micros", () => {
    let p = open();
    p = recordPass(p, { kind: "style", now: NOW + 1 }).project;
    p = recordPass(p, { kind: "content", now: NOW + 2 }).project;
    p = recordPass(p, { kind: "content", now: NOW + 3 }).project;

    const { project, event } = deliverProject(p, { now: NOW + 4 });

    expect(project.state).toBe(STATES.DELIVERED);
    expect(project.passes).toBe(3);
    expect(event.units).toBe(4 + 0.25 + 1 + 1);
    expect(event.micros).toBe(quoteMicros(6.25, MICROS_PER_UNIT).micros);
    expect(event.micros).toBe(125000);
    expect(event.eventId).toBe(billableEventId("proj_1", "1"));
  });

  test("a project that does not iterate is billed the estimate", () => {
    const p = open();
    const { event } = deliverProject(p, { now: NOW + 1 });
    expect(event.micros).toBe(p.estimate.micros);
    expect(event.micros).toBeLessThanOrEqual(p.budget.micros);
  });

  test("complexity units and the quote agree end to end", () => {
    const complexity = computeComplexity({ pages: 6, tableRows: 14, images: 2 });
    const priced = quoteMicros(complexity.units, MICROS_PER_UNIT);
    const p = open({ quote: priced });
    const { event } = deliverProject(p, { now: NOW + 1 });
    expect(event.units).toBe(complexity.units);
    expect(event.micros).toBe(priced.micros);
  });
});

/* ── the delivery worker, against a fake BILLING binding ────────────── */

/* Deliveries must carry bytes a real PDF parser can measure — the
 * worker rejects anything pdf-lib cannot load, so the fixture is a
 * genuine generated document, not %PDF-flavored text. */
async function realPdfB64(pages) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]);
  const bytes = await doc.save();
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

const PDF_B64 = await realPdfB64(1);
const PDF_B64_2 = await realPdfB64(2);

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
 * An in-memory BillingRPC stand-in implementing the contract
 * workers/creds-billing.js calls: identify/quote/authorize/commit/
 * release, priced at the pdf_delivery card rate.
 */
function fakeBilling(overrides = {}) {
  let balanceMicros = overrides.balanceMicros ?? 1_000_000_000;
  const calls = { authorize: [], commit: [], release: [], quote: [] };
  const reservations = new Map();
  let seq = 0;
  const fail = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
  const ok = (extra = {}) => ({ ok: true, ...extra });

  const price = (units, microsPerUnit = MICROS_PER_UNIT) => {
    const qty = Number(units);
    if (!Number.isFinite(qty) || qty <= 0) return null;
    return Math.floor(qty * microsPerUnit + 0.5);
  };

  return {
    calls,
    _balance: () => balanceMicros,
    async identify(key) {
      if (overrides.identify) return overrides.identify(key);
      if (typeof key !== 'string' || !key.startsWith('creds_live_')) return fail(401, 'unauthorized');
      return ok({ accountId: 'acct_wallet', keyId: 'key_1' });
    },
    async quote(service, op, quantity = 1) {
      calls.quote.push({ service, op, quantity });
      if (overrides.quote) return overrides.quote(service, op, quantity);
      if (service !== 'flatwrite' || op !== 'pdf_delivery') return fail(400, 'unknown_op');
      const micros = price(quantity);
      if (micros === null) return fail(400, 'invalid_quantity');
      return ok({ micros });
    },
    async authorize(key, request) {
      calls.authorize.push({ key, request });
      if (overrides.authorize) return overrides.authorize(key, request);
      if (typeof key !== 'string' || !key.startsWith('creds_live_')) return fail(401, 'unauthorized');
      const { service, op, quantity = 1 } = request || {};
      if (service !== 'flatwrite' || op !== 'pdf_delivery') return fail(400, 'unknown_op');
      const estimateMicros = price(quantity);
      if (estimateMicros === null) return fail(400, 'invalid_quantity');
      if (estimateMicros > balanceMicros) {
        return fail(402, 'insufficient_credits', { availableMicros: balanceMicros });
      }
      const reservationId = `res_${++seq}`;
      reservations.set(reservationId, { accountId: 'acct_wallet', estimateMicros, committed: false });
      return ok({ accountId: 'acct_wallet', keyId: 'key_1', reservationId, estimateMicros });
    },
    async commit(reservationId, accountId, request) {
      calls.commit.push({ reservationId, accountId, request });
      if (overrides.commit) return overrides.commit(reservationId, accountId, request);
      const hold = reservations.get(reservationId);
      if (!hold || hold.accountId !== accountId) return fail(404, 'unknown_reservation');
      if (hold.committed) {
        return ok({ chargedMicros: hold.chargedMicros, availableMicros: balanceMicros, duplicate: true });
      }
      const req = request || {};
      // commitMicrosPerUnit simulates a rate-card move between the
      // quote and the commit; the maxMicros cap is enforced exactly
      // like the real wallet, before any debit.
      const chargedMicros = price(req.quantity, overrides.commitMicrosPerUnit ?? MICROS_PER_UNIT);
      if (chargedMicros === null) return fail(400, 'invalid_quantity');
      if (req.maxMicros !== undefined && req.maxMicros !== null) {
        const cap = Number(req.maxMicros);
        if (!Number.isSafeInteger(cap) || cap < 0) return fail(400, 'invalid_request');
        if (chargedMicros > cap) {
          return fail(402, 'budget_exceeded', { amountMicros: chargedMicros, maxMicros: cap });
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

const CREDS_HEADERS = { Authorization: 'Bearer creds_live_testkey' };

async function httpHarness(envOverrides = {}) {
  const { ProjectDO } = await import('../workers/flatwrite-deliver/src/project-do.js');
  const worker = (await import('../workers/flatwrite-deliver/src/index.js')).default;
  const env = {
    CURRENCY: 'USD',
    PDF_BUCKET: fakeBucket(),
    BILLING: fakeBilling(),
    ...envOverrides,
  };
  env.PROJECT_DO = envOverrides.PROJECT_DO || fakeNamespace(env, ProjectDO);
  const call = (path, options = {}) => worker.fetch(new Request(`https://flatwrite.creds.im${path}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.rawBody !== undefined
      ? options.rawBody
      : options.body === undefined ? undefined : JSON.stringify(options.body),
  }), env, {});
  return { env, call, worker };
}

describe('delivery worker — the shared wallet', () => {
  test('the worker module boots and answers /health without a key', async () => {
    const worker = await import('../workers/flatwrite-deliver/src/index.js');
    expect(typeof worker.default.fetch).toBe('function');
    expect(typeof worker.ProjectDO).toBe('function');

    const { call } = await httpHarness();
    const health = await call('/health');
    expect(health.status).toBe(200);
    const body = await health.json();
    expect(body.service).toBe('flatwrite-deliver');
    expect(body.billing).toBe('bound');
  });

  test('every /v1/projects route requires a creds key', async () => {
    const { call } = await httpHarness();
    const anon = await call('/v1/projects', { method: 'POST', body: { id: 'k1', markdown: '# Hi' } });
    expect(anon.status).toBe(401);
    expect((await anon.json()).code).toBe('UNAUTHORIZED');

    // A non-creds bearer is not a creds key at all.
    const notCreds = await call('/v1/projects', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-whatever' },
      body: { id: 'k1', markdown: '# Hi' },
    });
    expect(notCreds.status).toBe(401);
  });

  test('a key the wallet does not know is a 401, not a 402', async () => {
    const billing = fakeBilling({
      identify: async () => ({ ok: false, status: 401, code: 'unauthorized' }),
    });
    const { call } = await httpHarness({ BILLING: billing });
    const res = await call('/v1/projects', {
      method: 'POST',
      headers: { Authorization: 'Bearer creds_live_bogus' },
      body: { id: 'k2', markdown: '# Hi' },
    });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe('UNAUTHORIZED');
  });

  test('a missing BILLING binding fails closed with 503', async () => {
    const { call } = await httpHarness({ BILLING: undefined });
    const res = await call('/v1/projects', {
      method: 'POST', headers: CREDS_HEADERS, body: { id: 'k3', markdown: '# Hi' },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('BILLING_UNAVAILABLE');
  });

  test('open → pass → deliver produces one event and stores the bytes', async () => {
    const { call, env } = await httpHarness();
    const opened = await call('/v1/projects', {
      method: 'POST', headers: CREDS_HEADERS,
      body: { id: 'w_1', markdown: '# Hi\n\nsome text' },
    });
    expect(opened.status).toBe(201);
    const openedBody = await opened.json();
    expect(openedBody.project.state).toBe('OPEN');
    expect(openedBody.project.accountId).toBe('acct_wallet');
    expect(openedBody.estimate.micros).toBeGreaterThan(0);
    expect(openedBody.budget.micros).toBeGreaterThan(openedBody.estimate.micros);
    expect(openedBody.rate.microsPerUnit).toBe(MICROS_PER_UNIT);

    const passed = await call('/v1/projects/w_1/passes', {
      method: 'POST', headers: CREDS_HEADERS, body: { kind: 'style' },
    });
    expect(passed.status).toBe(200);
    const passedBody = await passed.json();
    expect(passedBody.billed).toBe(false);
    expect(passedBody.pending.billable).toBe(false);

    const delivered = await call('/v1/projects/w_1/deliver', {
      method: 'POST', headers: CREDS_HEADERS,
      body: { bytesBase64: PDF_B64, pageCount: 2 },
    });
    expect(delivered.status).toBe(200);
    const deliveredBody = await delivered.json();
    expect(deliveredBody.event.eventId).toMatch(/^evt_/);
    expect(deliveredBody.event.projectId).toBe('w_1');
    expect(deliveredBody.event.accountId).toBe('acct_wallet');
    expect(deliveredBody.event.micros).toBeGreaterThan(0);
    expect(deliveredBody.project.state).toBe('DELIVERED');
    expect(deliveredBody.receipt.micros).toBe(deliveredBody.event.micros);
    expect(env.PDF_BUCKET.objects.has('projects/w_1/document.pdf')).toBe(true);

    // The wallet saw exactly one authorize and one commit.
    expect(env.BILLING.calls.authorize.length).toBe(1);
    expect(env.BILLING.calls.commit.length).toBe(1);
    expect(env.BILLING.calls.commit[0].request.quantity).toBe(deliveredBody.event.units);
    expect(env.BILLING._balance()).toBeLessThan(1_000_000_000);
  });

  test('a rate change between quote and commit stays inside the budget', async () => {
    // The card doubles after the quote: quote/authorize still price at
    // MICROS_PER_UNIT, the commit prices at 2x. The project budget
    // rides the commit as maxMicros, so the wallet itself refuses an
    // over-budget debit instead of trusting the stale estimate.
    const billing = fakeBilling({ commitMicrosPerUnit: MICROS_PER_UNIT * 2 });
    const { call } = await httpHarness({ BILLING: billing });

    // Fits: the doubled charge (40000 micros for 1 unit) is still
    // under the $0.05 budget, so delivery succeeds at the wallet's
    // own price — never above the cap sent with the commit.
    await call('/v1/projects', {
      method: 'POST', headers: CREDS_HEADERS,
      body: { id: 'w_rate_ok', markdown: '# Hi\n\nsome text', budgetAmount: 5 },
    });
    const ok = await call('/v1/projects/w_rate_ok/deliver', {
      method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 },
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json();
    expect(okBody.receipt.micros).toBe(2 * MICROS_PER_UNIT);
    expect(okBody.receipt.micros).toBeLessThanOrEqual(50000);
    expect(billing.calls.commit.at(-1).request.maxMicros).toBe(50000);

    // Does not fit: the same moved rate against a $0.03 budget is
    // refused by the wallet — nothing is debited, the hold is
    // released and the project stays OPEN for a retry or top-up.
    await call('/v1/projects', {
      method: 'POST', headers: CREDS_HEADERS,
      body: { id: 'w_rate_no', markdown: '# Hi\n\nsome text', budgetAmount: 3 },
    });
    const no = await call('/v1/projects/w_rate_no/deliver', {
      method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 },
    });
    expect(no.status).toBe(402);
    expect((await no.json()).code).toBe('BUDGET_EXCEEDED');
    expect(billing._balance()).toBe(1_000_000_000 - 2 * MICROS_PER_UNIT);
    expect(billing.calls.release.length).toBeGreaterThan(0);
    const status = await (await call('/v1/projects/w_rate_no', { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe('OPEN');
  });

  test('a second delivery with different bytes is refused and cannot double-charge', async () => {
    const { call, env } = await httpHarness();
    await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'w_2', markdown: '# Hi' } });
    const first = await call('/v1/projects/w_2/deliver', { method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 } });
    expect(first.status).toBe(200);
    const commitsAfterFirst = env.BILLING.calls.commit.length;

    const again = await call('/v1/projects/w_2/deliver', { method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64_2 } });
    expect(again.status).toBe(409);
    expect(env.BILLING.calls.commit.length).toBe(commitsAfterFirst);
  });

  test('an empty wallet gets a 402 with available_micros and a top-up pointer', async () => {
    const { call } = await httpHarness({ BILLING: fakeBilling({ balanceMicros: 0 }) });
    await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'w_3', markdown: '# Hi' } });
    const delivered = await call('/v1/projects/w_3/deliver', { method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 } });
    expect(delivered.status).toBe(402);
    const body = await delivered.json();
    expect(body.code).toBe('INSUFFICIENT_CREDITS');
    expect(body.available_micros).toBe(0);
    expect(body.error).toContain('billing.creds.im');
    // The project stays OPEN — the agent can top up and retry.
    const status = await (await call('/v1/projects/w_3', { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe('OPEN');
  });

  test('a definitive commit rejection releases the hold, deletes the bytes and stays OPEN', async () => {
    let commitCalls = 0;
    const billing = fakeBilling({
      commit: async () => {
        commitCalls += 1;
        return { ok: false, status: 404, code: 'unknown_reservation' };
      },
    });
    const { call, env } = await httpHarness({ BILLING: billing });
    await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'w_4', markdown: '# Hi' } });
    const delivered = await call('/v1/projects/w_4/deliver', { method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 } });
    expect(delivered.status).toBe(503);
    expect(commitCalls).toBe(1);
    expect(billing.calls.release.length).toBe(1);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
    const status = await (await call('/v1/projects/w_4', { headers: CREDS_HEADERS })).json();
    expect(status.project.state).toBe('OPEN');
    expect(status.event).toBe(null);
  });

  test('abandoning deletes the bytes and bills nothing', async () => {
    const { call, env } = await httpHarness();
    await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'w_5', markdown: '# Hi' } });
    const abandoned = await call('/v1/projects/w_5/abandon', { method: 'POST', headers: CREDS_HEADERS, body: {} });
    expect(abandoned.status).toBe(200);
    const body = await abandoned.json();
    expect(body.event).toBe(null);
    expect(body.billed).toBe(false);
    expect(body.project.state).toBe('ABANDONED');
    expect(env.PDF_BUCKET.objects.size).toBe(0);
    expect(env.BILLING.calls.authorize.length).toBe(0);
  });

  test('the alarm expires the project and produces no bill', async () => {
    const { ProjectDO } = await import('../workers/flatwrite-deliver/src/project-do.js');
    const { env } = await httpHarness();
    // Open with a TTL already in the past so the alarm expiry is
    // deterministic (no wall-clock race).
    const storage = fakeStorage();
    const stub = new ProjectDO({ storage }, env);
    const post = (path, body) => stub.fetch(new Request(`https://do.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }));
    await post('/open', {
      id: 'w_6', markdown: '# Hi', accountId: 'acct_wallet',
      now: Date.now() - 60_000, ttlMs: 1,
    });
    // Fire the alarm directly — the fake storage's setAlarm just records it.
    await stub.alarm();
    const status = await stub.fetch(new Request('https://do.internal/status?accountId=acct_wallet'));
    const body = await status.json();
    expect(body.project.state).toBe('EXPIRED');
    expect(body.event).toBe(null);
  });

  test('a project id belongs to the account that opened it', async () => {
    const billing = fakeBilling();
    billing.identify = async (key) => {
      if (key === 'creds_live_owner') return { ok: true, accountId: 'acct_owner', keyId: 'k1' };
      if (key === 'creds_live_other') return { ok: true, accountId: 'acct_other', keyId: 'k2' };
      return { ok: false, status: 401, code: 'unauthorized' };
    };
    const { call } = await httpHarness({ BILLING: billing });

    await call('/v1/projects', {
      method: 'POST',
      headers: { Authorization: 'Bearer creds_live_owner' },
      body: { id: 'owned_1', markdown: '# Mine' },
    });

    // Another account cannot read the markdown, pass, or deliver.
    const foreign = { Authorization: 'Bearer creds_live_other' };
    const read = await call('/v1/projects/owned_1?include=markdown', { headers: foreign });
    expect(read.status).toBe(409);
    const pass = await call('/v1/projects/owned_1/passes', { method: 'POST', headers: foreign, body: { kind: 'style' } });
    expect(pass.status).toBe(409);
    const deliver = await call('/v1/projects/owned_1/deliver', { method: 'POST', headers: foreign, body: { bytesBase64: PDF_B64 } });
    expect(deliver.status).toBe(409);
    const reopen = await call('/v1/projects', {
      method: 'POST', headers: foreign, body: { id: 'owned_1', markdown: '# Theirs' },
    });
    expect(reopen.status).toBe(409);

    // The owner still can.
    const own = await call('/v1/projects/owned_1?include=markdown', {
      headers: { Authorization: 'Bearer creds_live_owner' },
    });
    expect(own.status).toBe(200);
    const ownBody = await own.json();
    expect(ownBody.markdown).toBe('# Mine');
  });

  test('the estimate endpoint prices from the rate card without opening', async () => {
    const { call } = await httpHarness();
    const res = await call('/v1/projects/p_nope/estimate', {
      method: 'POST', headers: CREDS_HEADERS, body: { markdown: '# Hi\n\ntext' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rate.microsPerUnit).toBe(MICROS_PER_UNIT);
    expect(body.estimate.micros).toBeGreaterThan(0);
    expect(body.units).toBeGreaterThan(0);
  });

  test('a delivery URL carries a working expiring download token', async () => {
    const { call } = await httpHarness({
      DOWNLOAD_TOKEN_SECRET: 'test-download-secret',
      PUBLIC_BASE_URL: 'https://flatwrite.creds.im',
    });
    await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'dl_1', markdown: '# Doc' } });
    const delivered = await call('/v1/projects/dl_1/deliver', { method: 'POST', headers: CREDS_HEADERS, body: { bytesBase64: PDF_B64 } });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    expect(body.url).toContain('document.pdf');
    expect(body.url).toContain('expires=');
    expect(body.url).toContain('token=');

    // The signed URL opens the PDF with no credentials.
    const fetched = await call(new URL(body.url).pathname + new URL(body.url).search);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-type')).toContain('application/pdf');
    // The body is the uploaded artifact byte-for-byte, not a stub.
    const served = new Uint8Array(await fetched.arrayBuffer());
    const uploaded = Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));
    expect(Buffer.from(served).equals(Buffer.from(uploaded))).toBe(true);

    // A tampered token does not.
    const bad = await call(`/v1/projects/dl_1/document.pdf?expires=${Date.now() + 60000}&token=deadbeef`);
    expect(bad.status).toBe(401);
  });

  test('empty markdown cannot be opened over HTTP', async () => {
    const { call } = await httpHarness();
    const res = await call('/v1/projects', { method: 'POST', headers: CREDS_HEADERS, body: { id: 'empty_1', markdown: '   ' } });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_INPUT');
  });
});
