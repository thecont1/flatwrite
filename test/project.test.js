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
 * Project ledger unit tests — core/project.js, plus a DRY_RUN smoke test
 * of the billing Worker (workers/flatwrite-billing/).
 *
 * What is pinned here is a set of commercial promises:
 *   - pending usage is not billable until delivery;
 *   - delivery produces exactly one billable event;
 *   - the same project can never produce two bills;
 *   - abandonment and expiry produce no billable event at all;
 *   - the bill never exceeds the ceiling the agent agreed to.
 */

import { describe, test, expect } from "bun:test";
import crypto from "node:crypto";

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
} = projectCore;

const { quote: priceQuote, computeComplexity } = meter;

const NOW = 1_700_000_000_000;

/** A small, deterministic quote: 4 complexity units at 2 cents = 8 cents. */
function makeQuote(units = 4, ratePerUnit = 2) {
  return priceQuote(units, ratePerUnit, { currency: "USD" });
}

function open(overrides = {}) {
  return openProject({
    id: "proj_1",
    markdown: "# Doc\n\nBody.",
    quote: makeQuote(),
    now: NOW,
    ttlMs: 60_000,
    customerId: "acct_1",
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
    expect(p.estimate.amount).toBe(8);
    // The budget is the work limit, not a prediction.
    expect(p.budget.amount).toBe(DEFAULT_BUDGET_MINOR_UNITS);
    expect(p.budget.units).toBe(DEFAULT_BUDGET_MINOR_UNITS / 2);
    expect(p.rate.perUnit).toBe(2);
  });

  test("a document that alone exceeds the budget cannot be opened", () => {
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

  test("rejects a quote whose amount is not an integer number of minor units", () => {
    expect(() => open({ quote: { units: 4, amount: 8.5, ratePerUnit: 2 } })).toThrow(ProjectError);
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
    const p = open({ budgetAmount: 8 }); // 4 units of work
    // The document alone costs 8 minor units; a content pass would take
    // the total to 10.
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
    expect(raised.budget.amount).toBe(100);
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
      "amount",
      "customerId",
      "eventId",
      "occurredAt",
      "projectId",
      "units",
    ]);
    expect(event.projectId).toBe("proj_1");
    expect(event.customerId).toBe("acct_1");
    expect(event.units).toBe(4);
    expect(event.amount).toBe(8);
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
    // replayed delivery is idempotent at the rail.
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
    expect(event.amount).toBeLessThanOrEqual(metered.budget.amount);
    // The metered total is what is billed — not the estimate.
    expect(event.amount).toBeGreaterThan(metered.estimate.amount);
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
    expect(usage.amount).toBe(9);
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
  test("open → three passes → deliver prints one billable event and the final amount", () => {
    let p = open();
    p = recordPass(p, { kind: "style", now: NOW + 1 }).project;
    p = recordPass(p, { kind: "content", now: NOW + 2 }).project;
    p = recordPass(p, { kind: "content", now: NOW + 3 }).project;

    const { project, event } = deliverProject(p, { now: NOW + 4 });

    expect(project.state).toBe(STATES.DELIVERED);
    expect(project.passes).toBe(3);
    expect(event.units).toBe(4 + 0.25 + 1 + 1);
    expect(event.amount).toBe(priceQuote(6.25, 2).amount);
    expect(event.amount).toBe(13);
    expect(event.eventId).toBe(billableEventId("proj_1", "1"));
  });

  test("a project that does not iterate is billed the estimate", () => {
    const p = open();
    const { event } = deliverProject(p, { now: NOW + 1 });
    expect(event.amount).toBe(p.estimate.amount);
    expect(event.amount).toBeLessThanOrEqual(p.budget.amount);
  });

  test("complexity units and the quote agree end to end", () => {
    const complexity = computeComplexity({ pages: 6, tableRows: 14, images: 2 });
    const priced = priceQuote(complexity.units, 2);
    const p = open({ quote: priced });
    const { event } = deliverProject(p, { now: NOW + 1 });
    expect(event.units).toBe(complexity.units);
    expect(event.amount).toBe(priced.amount);
  });
});

describe("billing worker — DRY_RUN, no credentials", () => {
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
      async put(key, value, options) { objects.set(key, { value, options }); },
      async get(key) { return objects.get(key); },
      async delete(key) { objects.delete(key); },
    };
  }

  function dryRunEnv() {
    return {
      DRY_RUN: "true",
      RATE_PER_UNIT_MINOR: "2",
      CURRENCY: "USD",
      PDF_BUCKET: fakeBucket(),
    };
  }

  test("the worker module boots without credentials", async () => {
    const worker = await import("../workers/flatwrite-billing/src/index.js");
    expect(typeof worker.default.fetch).toBe("function");
    expect(typeof worker.ProjectDO).toBe("function");
  });

  test("GET /pricing answers without a key and without a binding", async () => {
    const worker = await import("../workers/flatwrite-billing/src/index.js");
    const response = await worker.default.fetch(
      new Request("https://billing.test/pricing"),
      {},
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.currency).toBe("USD");
    expect(body.ratePerUnit).toBe(2);
    expect(body.weights.PAGE).toBe(1);
    expect(body.dryRun).toBe(true);
  });

  test("open → pass → deliver produces one event and stores the bytes", async () => {
    const { ProjectDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const env = dryRunEnv();
    const stub = new ProjectDO({ storage: fakeStorage() }, env);

    const post = (path, body) => stub.fetch(new Request(`https://do.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }));

    const opened = await post("/open", { id: "w_1", markdown: "# Hi\n\ntext", customerId: "acct_9" });
    expect(opened.status).toBe(201);
    const openedBody = await opened.json();
    expect(openedBody.project.state).toBe("OPEN");
    expect(openedBody.project.estimate.amount).toBeGreaterThan(0);
    expect(openedBody.budget.amount).toBeGreaterThan(openedBody.project.estimate.amount);

    const passed = await post("/pass", { kind: "style" });
    expect(passed.status).toBe(200);
    const passedBody = await passed.json();
    expect(passedBody.billed).toBe(false);
    expect(passedBody.project.billableLedger).toBeUndefined();

    const delivered = await post("/deliver", { bytesBase64: btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF"), pageCount: 2 });
    expect(delivered.status).toBe(200);
    const deliveredBody = await delivered.json();
    expect(deliveredBody.event.eventId).toMatch(/^evt_/);
    expect(deliveredBody.event.projectId).toBe("w_1");
    expect(deliveredBody.project.state).toBe("DELIVERED");
    expect(env.PDF_BUCKET.objects.has("projects/w_1/document.pdf")).toBe(true);
  });

  test("abandoning deletes the bytes and bills nothing", async () => {
    const { ProjectDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const env = dryRunEnv();
    const stub = new ProjectDO({ storage: fakeStorage() }, env);

    const post = (path, body) => stub.fetch(new Request(`https://do.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }));

    await post("/open", { id: "w_2", markdown: "# Hi" });
    const abandoned = await post("/abandon", {});
    expect(abandoned.status).toBe(200);
    const body = await abandoned.json();
    expect(body.event).toBe(null);
    expect(body.billed).toBe(false);
    expect(body.project.state).toBe("ABANDONED");
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });

  test("the alarm expires the project and produces no bill", async () => {
    const { ProjectDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const env = dryRunEnv();
    const storage = fakeStorage();
    const stub = new ProjectDO({ storage }, env);

    const post = (path, body) => stub.fetch(new Request(`https://do.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }));

    // Opened already overdue (now=0 + default TTL is in 1970): the
    // alarm only expires a project whose deadline has actually
    // passed, because retry wake-ups fire the same alarm early.
    await post("/open", { id: "w_3", markdown: "# Hi", now: 0 });
    expect(storage.getAlarm()).not.toBe(null);

    await stub.alarm();

    const status = await stub.fetch(new Request("https://do.internal/status"));
    const body = await status.json();
    expect(body.project.state).toBe("EXPIRED");
    expect(body.event).toBe(null);
    expect(body.pending.billable).toBe(false);
  });

  test("the x402 rail answers 402 with the price and delivers nothing", async () => {
    const { ProjectDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const env = dryRunEnv();
    const stub = new ProjectDO({ storage: fakeStorage() }, env);

    const post = (path, body) => stub.fetch(new Request(`https://do.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }));

    await post("/open", { id: "w_4", markdown: "# Hi", rail: "x402" });
    const challenged = await post("/deliver", { bytesBase64: btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF") });
    expect(challenged.status).toBe(402);
    const body = await challenged.json();
    expect(body.code).toBe("PAYMENT_REQUIRED");
    expect(body.x402.accepts[0].scheme).toBe("exact");
    expect(body.x402.accepts[0].network).toBe("eip155:8453");
    expect(body.x402.accepts[0].extra.eventId).toMatch(/^evt_/);
    expect(body.price.amount).toBeGreaterThan(0);
    // Nothing was delivered and nothing was billed.
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });
});

describe("a content pass re-prices the document", () => {
  test("a content pass that grows the document raises the units by the document delta", () => {
    const project = open();
    const grown = computeComplexity({ pages: 40 }).units;

    const { project: next } = recordPass(project, {
      kind: "content",
      now: NOW + 1000,
      document: { units: grown },
    });

    // 40 document units + 1 for the content pass itself.
    expect(next.units).toBe(41);
    expect(next.baseUnits).toBe(40);
    expect(next.units).toBeGreaterThan(project.units);
  });

  test("a style pass never re-prices the document", () => {
    const project = open();
    const { project: next } = recordPass(project, { kind: "style", now: NOW + 1000 });

    expect(next.baseUnits).toBe(project.baseUnits);
    expect(next.units).toBe(project.baseUnits + meter.WEIGHTS.STYLE_PASS);
  });

  test("a content pass that grows the document past the budget is refused", () => {
    const project = open({ budgetAmount: 100 }); // 50 units of work
    const grown = computeComplexity({ pages: 200 }).units;

    expect(() => recordPass(project, {
      kind: "content",
      now: NOW + 1000,
      document: { units: grown },
    })).toThrow(ProjectError);
  });

  test("the running total is derived, never accumulated in place", () => {
    // Two content passes, the second re-pricing to a smaller document:
    // the total must fall back rather than keep a stale residue.
    const project = open();
    const first = recordPass(project, {
      kind: "content",
      now: NOW + 1000,
      document: { units: 30 },
    }).project;
    const second = recordPass(first, {
      kind: "content",
      now: NOW + 2000,
      document: { units: 5 },
    }).project;

    expect(second.units).toBe(7); // 5 document units + two content passes
    expect(second.baseUnits).toBe(5);
  });

  test("the paginated page count wins over the word-count estimate", async () => {
    const { documentComplexityFor } = await import("../workers/flatwrite-billing/src/project-do.js");
    const markdown = "# Doc\n\n" + "word ".repeat(2000);

    const estimate = documentComplexityFor(markdown);
    const paginated = documentComplexityFor(markdown, 12);

    expect(estimate.pageCountSource).toBe("estimated");
    expect(paginated.pageCountSource).toBe("paginated");
    expect(paginated.counts.pages).toBe(12);
    expect(paginated.complexity.units).toBeGreaterThan(estimate.complexity.units);
  });
});

describe("the billing worker over HTTP", () => {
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

  /** A Durable Object namespace stand-in: one instance per name. */
  function fakeNamespace(env, ProjectDO) {
    const instances = new Map();
    return {
      instances,
      idFromName(name) { return String(name); },
      get(id) {
        if (!instances.has(id)) {
          instances.set(id, new ProjectDO({ storage: fakeStorage() }, env));
        }
        const instance = instances.get(id);
        return { fetch: (request) => instance.fetch(request) };
      },
    };
  }

  async function harness() {
    const { ProjectDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const worker = (await import("../workers/flatwrite-billing/src/index.js")).default;
    const env = { DRY_RUN: "true", PDF_BUCKET: fakeBucket() };
    env.PROJECT_DO = fakeNamespace(env, ProjectDO);
    const call = (path, options = {}) => worker.fetch(new Request(`https://billing.test${path}`, {
      method: options.method || "GET",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }), env, {});
    return { worker, env, call };
  }

  test("the price is machine-readable and needs no credential", async () => {
    const { call } = await harness();
    const response = await call("/pricing");
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.unit).toBe("complexity_unit");
    expect(body.ratePerUnit).toBeGreaterThan(0);
    expect(body.weights.PAGE).toBe(1);
    expect(body.rails.x402.network).toBe("eip155:8453");
    expect(body.rails.metronome.eventType).toBeTruthy();
    expect(body.notes.join(" ")).toContain("charged once");
  });

  test("open → pass → deliver over HTTP produces exactly one billable event", async () => {
    const { call } = await harness();

    const opened = await call("/projects", { method: "POST", body: { id: "http_1", markdown: "# Doc\n\nBody." } });
    expect(opened.status).toBe(201);
    const openedBody = await opened.json();
    expect(openedBody.created).toBe(true);
    expect(openedBody.budget.amount).toBeGreaterThanOrEqual(openedBody.estimate.amount);

    const passed = await call("/projects/http_1/passes", { method: "POST", body: { kind: "style" } });
    expect(passed.status).toBe(200);
    const passedBody = await passed.json();
    expect(passedBody.billed).toBe(false);
    expect(passedBody.event).toBeUndefined();

    const delivered = await call("/projects/http_1/deliver", {
      method: "POST",
      body: { bytesBase64: btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF"), sha256: "abc" },
    });
    expect(delivered.status).toBe(200);
    const deliveredBody = await delivered.json();
    expect(deliveredBody.event.eventId).toMatch(/^evt_/);
    expect(deliveredBody.event.amount).toBeGreaterThan(0);
    expect(deliveredBody.pdf.stored).toBe(true);

    // A second delivery of the same project cannot bill again.
    const again = await call("/projects/http_1/deliver", { method: "POST", body: {} });
    expect(again.status).toBe(409);
  });

  test("the x402 rail answers 402 with the price in the header and delivers nothing", async () => {
    const { call, env } = await harness();

    await call("/projects", { method: "POST", body: { id: "http_x", markdown: "# Doc", rail: "x402" } });
    const response = await call("/projects/http_x/deliver", {
      method: "POST",
      body: { bytesBase64: btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF") },
    });

    expect(response.status).toBe(402);
    const challenge = response.headers.get("PAYMENT-REQUIRED");
    expect(challenge).toBeTruthy();
    const decoded = JSON.parse(Buffer.from(challenge, "base64").toString("utf8"));
    expect(decoded.accepts[0].scheme).toBe("exact");
    expect(decoded.accepts[0].extra.eventId).toMatch(/^evt_/);

    const body = await response.json();
    expect(body.code).toBe("PAYMENT_REQUIRED");
    expect(body.price.amount).toBeGreaterThan(0);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });

  test("a content pass that grows the document moves the running total", async () => {
    const { call } = await harness();

    await call("/projects", { method: "POST", body: { id: "http_grow", markdown: "# Small" } });
    const before = await (await call("/projects/http_grow")).json();

    await call("/projects/http_grow/passes", {
      method: "POST",
      body: { kind: "content", markdown: "# Big\n\n" + "word ".repeat(2000), pages: 40 },
    });
    const after = await (await call("/projects/http_grow")).json();

    expect(after.project.units).toBeGreaterThan(before.project.units);
    expect(after.project.baseUnits).toBe(40);
  });

  test("an unknown path is a 404, not a crash", async () => {
    const { call } = await harness();
    const response = await call("/nope");
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("NOT_FOUND");
  });
});
