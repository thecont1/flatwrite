/**
 * Regression tests for the CodeRabbit review on PR #48 (billing core):
 * delivery side-effect ordering, crash-safe outbox replay, paid-bytes
 * checkpointing, the credits funding gate, serialized mutations,
 * retention/cleanup, signed download tokens, and fail-closed auth.
 * All dry-run or stubbed — no network money movement.
 */

import { describe, test, expect, afterEach } from "bun:test";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const projectCore = require("../core/project.js");

const PDF_B64 = btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF");
const PDF_B64_2 = btoa("%PDF-1.7\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\n3 0 obj\n<< /Note (second revision) >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF");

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
    async put(key, value) { objects.set(key, value); },
    async get(key) { return objects.get(key); },
    async delete(key) { objects.delete(key); },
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

async function httpHarness(envOverrides = {}, opts = {}) {
  const { ProjectDO, CustomerDO } = await import("../workers/flatwrite-billing/src/project-do.js");
  const worker = (await import("../workers/flatwrite-billing/src/index.js")).default;
  const env = { DRY_RUN: "true", PDF_BUCKET: fakeBucket(), ...envOverrides };
  env.PROJECT_DO = fakeNamespace(env, ProjectDO);
  env.CUSTOMER_DO = opts.customerNamespace
    ? opts.customerNamespace(env, CustomerDO)
    : fakeNamespace(env, CustomerDO);
  const call = (path, options = {}) => worker.fetch(new Request(`https://billing.test${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: options.rawBody !== undefined
      ? options.rawBody
      : options.body === undefined ? undefined : JSON.stringify(options.body),
  }), env, {});
  return { env, call, worker };
}

async function projectInstance(harness, id) {
  return harness.env.PROJECT_DO.instances.get(id);
}

async function sign(raw, secret, t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${t},v1=${hex}`;
}

function checkoutEventRaw({ customerId = "acct_demo", amountTotal = 500, sessionId = "cs_test_x", paymentStatus } = {}) {
  const session = {
    id: sessionId, object: "checkout.session", status: "complete",
    amount_total: amountTotal, currency: "usd",
    client_reference_id: customerId, customer: "cus_x", payment_intent: "pi_x",
    metadata: { customer_id: customerId, pack_id: "starter" },
  };
  if (paymentStatus !== undefined) session.payment_status = paymentStatus;
  return JSON.stringify({
    id: "evt_x", type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000), data: { object: session },
  });
}

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe("delivery ordering and validation", () => {
  test("a second delivery cannot settle or overwrite the stored bytes", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "ord_1", markdown: "# Hi" } });
    const first = await call("/projects/ord_1/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } });
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    const again = await call("/projects/ord_1/deliver", { method: "POST", body: { bytesBase64: PDF_B64_2 } });
    expect(again.status).toBe(409);
    const stored = env.PDF_BUCKET.objects.get("projects/ord_1/document.pdf");
    expect(new TextDecoder().decode(stored)).toContain("%%EOF");
    const status = await (await call("/projects/ord_1")).json();
    expect(status.event.eventId).toBe(firstBody.event.eventId);
  });

  test("delivery to an abandoned project stores nothing", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "ord_2", markdown: "# Hi" } });
    await call("/projects/ord_2/abandon", { method: "POST", body: {} });
    const res = await call("/projects/ord_2/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } });
    expect(res.status).toBe(409);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });

  test("delivery without valid PDF bytes is refused and the project stays open", async () => {
    const { call } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "ord_3", markdown: "# Hi" } });

    const missing = await call("/projects/ord_3/deliver", { method: "POST", body: {} });
    expect(missing.status).toBe(400);
    const garbage = await call("/projects/ord_3/deliver", {
      method: "POST", body: { bytesBase64: btoa("not a pdf at all") },
    });
    expect(garbage.status).toBe(400);

    const status = await (await call("/projects/ord_3")).json();
    expect(status.project.state).toBe("OPEN");
    expect(status.event).toBe(null);

    const ok = await call("/projects/ord_3/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } });
    expect(ok.status).toBe(200);
  });

  test("replacement markdown at delivery is metered before pricing", async () => {
    const { call } = await httpHarness();
    const opened = await (await call("/projects", {
      method: "POST", body: { id: "ord_4", markdown: "# Small" },
    })).json();

    const big = "# Big\n\n" + "word ".repeat(2000);
    const delivered = await call("/projects/ord_4/deliver", {
      // A readable 40-page artifact: the measured count (not the
      // declared pages) prices the replacement.
      method: "POST", body: { bytesBase64: multiPagePdfB64(40), markdown: big, pages: 40 },
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    // 40 pages + 1 content pass, at 2c/unit.
    expect(body.receipt.amount).toBe(82);
    expect(body.receipt.amount).toBeGreaterThan(opened.estimate.amount);
    const status = await (await call("/projects/ord_4")).json();
    expect(status.project.passes).toBe(1);
    expect(status.project.baseUnits).toBe(40);
  });

  test("identical markdown at delivery adds no pass", async () => {
    const { call } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "ord_5", markdown: "# Same" } });
    const delivered = await call("/projects/ord_5/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, markdown: "# Same" },
    });
    expect(delivered.status).toBe(200);
    const status = await (await call("/projects/ord_5")).json();
    expect(status.project.passes).toBe(0);
  });

  test("serialized mutations: deliver vs abandon cannot interleave", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "ord_6", markdown: "# Race" } });
    const [delivered, abandoned] = await Promise.all([
      call("/projects/ord_6/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } }),
      call("/projects/ord_6/abandon", { method: "POST", body: {} }),
    ]);
    expect(delivered.status).toBe(200);
    expect(abandoned.status).toBe(409);
    const status = await (await call("/projects/ord_6")).json();
    expect(status.project.state).toBe("DELIVERED");
    expect(env.PDF_BUCKET.objects.size).toBe(1);
  });
});

describe("the funding gate", () => {
  test("an unfunded identified account cannot open; a funded one can", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });

    const refused = await call("/projects", {
      method: "POST", body: { id: "gate_1", markdown: "# Hi", customerId: "acct_unfunded" },
    });
    expect(refused.status).toBe(402);
    expect((await refused.json()).code).toBe("INSUFFICIENT_CREDITS");
    expect((await call("/projects/gate_1")).status).toBe(404);

    const raw = checkoutEventRaw({ customerId: "acct_demo", paymentStatus: "paid" });
    const webhook = await call("/webhooks/stripe", { method: "POST", rawBody: raw });
    expect(webhook.status).toBe(200);

    const opened = await call("/projects", {
      method: "POST",
      body: { id: "gate_2", markdown: "# Hi", customerId: "acct_demo", budgetAmount: 500 },
    });
    expect(opened.status).toBe(201);

    const raised = await call("/projects/gate_2/budget", {
      method: "POST", body: { budgetAmount: 600 },
    });
    expect(raised.status).toBe(402);
    const status = await (await call("/projects/gate_2")).json();
    expect(status.project.budget.amount).toBe(500);
  });

  test("budgetAmount validation: garbage and Infinity are rejected, not coerced", () => {
    const quote = { units: 1, amount: 2, ratePerUnit: 2, currency: "USD", formatted: "$0.02" };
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
      id: "v4", markdown: "# Hi", quote, now: 1000, rail: "X402",
    })).toThrow(projectCore.ProjectError);
  });

  test("fractional page counts are estimates, not authoritative", async () => {
    const { documentComplexityFor } = await import("../workers/flatwrite-billing/src/project-do.js");
    const fractional = documentComplexityFor("# Hi", 0.5);
    expect(fractional.pageCountSource).toBe("estimated");
    const whole = documentComplexityFor("# Hi", 3);
    expect(whole.pageCountSource).toBe("paginated");
    expect(whole.counts.pages).toBe(3);
  });
});

describe("crash-safe outbox replay", () => {
  test("a failed Metronome ingest is persisted first and replayed unchanged by the alarm", async () => {
    const received = [];
    const stub = createServer((req, res) => {
      let buf = "";
      req.on("data", (c) => { buf += c; });
      req.on("end", () => {
        received.push(JSON.parse(buf));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    const stubPort = stub.address().port;

    try {
      const harness = await httpHarness({
        DRY_RUN: "false",
        // Local fixture: explicit opt-in to the open-API live mode.
        ALLOW_OPEN_API: "true",
        METRONOME_API_TOKEN: "test-token",
        METRONOME_BASE_URL: "http://127.0.0.1:1",
      });
      const { call, env } = harness;
      // Seed the prepaid balance so the funding gate admits the open.
      await env.CUSTOMER_DO.get(env.CUSTOMER_DO.idFromName("acct_42")).fetch(
        new Request("https://do.internal/fund", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ customerId: "acct_42", creditId: "cs_seed", amountMinor: 500 }),
        }),
      );
      await call("/projects", {
        method: "POST", body: { id: "retry_1", markdown: "# Hi", customerId: "acct_42" },
      });
      const delivered = await call("/projects/retry_1/deliver", {
        method: "POST", body: { bytesBase64: PDF_B64 },
      });
      expect(delivered.status).toBe(200);
      const deliveredBody = await delivered.json();

      let status = await (await call("/projects/retry_1")).json();
      const entry = status.outbox.find((e) => e.rail === "metronome");
      expect(entry.recorded).toBe(false);
      expect(entry.rail).toBe("metronome");
      expect(entry.failed).toBe(false);
      const instance = await projectInstance(harness, "retry_1");
      expect(instance.state.storage.getAlarm()).not.toBe(null);

      env.METRONOME_BASE_URL = `http://127.0.0.1:${stubPort}`;
      await instance.alarm();

      expect(received).toHaveLength(1);
      const event = received[0][0];
      expect(event.transaction_id).toBe(deliveredBody.event.eventId);
      expect(event.customer_id).toBe("acct_42");
      expect(event.properties.project_id).toBe("retry_1");

      status = await (await call("/projects/retry_1")).json();
      expect(status.outbox.find((e) => e.rail === "metronome").recorded).toBe(true);
    } finally {
      await new Promise((r) => stub.close(r));
    }
  });

  test("a failed credits spend is replayed by the retry flush", async () => {
    let spendFails = true;
    const { call, env } = await httpHarness(
      { ALLOW_UNSIGNED_WEBHOOKS: "true" },
      {
        customerNamespace: (nsEnv, CustomerDO) => {
          const real = fakeNamespace(nsEnv, CustomerDO);
          return {
            instances: real.instances,
            idFromName: real.idFromName,
            get(id) {
              const stub = real.get(id);
              return {
                fetch: async (request) => {
                  if (spendFails && new URL(request.url).pathname.includes("spend")) {
                    return new Response(JSON.stringify({ error: "ledger unavailable" }), { status: 500 });
                  }
                  return stub.fetch(request);
                },
              };
            },
          };
        },
      },
    );

    const raw = checkoutEventRaw({ customerId: "acct_demo", paymentStatus: "paid" });
    expect((await call("/webhooks/stripe", { method: "POST", rawBody: raw })).status).toBe(200);

    await call("/projects", {
      method: "POST", body: { id: "spend_retry", markdown: "# Hi", customerId: "acct_demo" },
    });
    const delivered = await call("/projects/spend_retry/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(delivered.status).toBe(200);
    const deliveredBody = await delivered.json();

    let credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.spentMinor).toBe(0);

    spendFails = false;
    const customerNs = env.CUSTOMER_DO;
    // Drive the retry through the project alarm (also flushes outbox).
    const instances = env.PROJECT_DO.instances;
    await instances.get("spend_retry").alarm();

    credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.spentMinor).toBe(deliveredBody.event.amount);
    expect(customerNs.instances.size).toBeGreaterThan(0);
  });
});

describe("x402 settlement integrity", () => {
  test("non-USD projects are refused before any x402 challenge", async () => {
    const { call } = await httpHarness({ CURRENCY: "EUR" });
    await call("/projects", {
      method: "POST", body: { id: "xcur_1", markdown: "# Hi", rail: "x402" },
    });
    const res = await call("/projects/xcur_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("USD-only");
  });

  test("a facilitator response without a transaction id is not a settlement", async () => {
    const { createX402Adapter } = await import("../workers/flatwrite-billing/src/project-do.js");
    globalThis.fetch = async () => new Response("not json", { status: 200 });
    const adapter = createX402Adapter({
      DRY_RUN: "false", X402_FACILITATOR_URL: "http://facilitator.test",
    });
    const settled = await adapter.settle({ paymentHeader: btoa(JSON.stringify({})), requirements: {} });
    expect(settled.ok).toBe(false);

    globalThis.fetch = async () => new Response(JSON.stringify({ success: true, transaction: "tx_1" }), { status: 200 });
    const ok = await adapter.settle({ paymentHeader: btoa(JSON.stringify({})), requirements: {} });
    expect(ok.ok).toBe(true);
    expect(ok.transaction).toBe("tx_1");
  });

  test("a paid delivery resumes from its checkpoint without settling twice", async () => {
    let settleCalls = 0;
    let piCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("facilitator.test/settle")) {
        settleCalls++;
        return new Response(JSON.stringify({ success: true, transaction: "tx_abc" }), { status: 200 });
      }
      if (u.includes("api.stripe.com/v1/payment_intents")) {
        piCalls++;
        return new Response(JSON.stringify({ id: "pi_abc" }), { status: 200 });
      }
      return realFetch(url);
    };

    const bucket = fakeBucket();
    let putFails = true;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      if (putFails) throw new Error("r2 unavailable");
      return realPut(key, value, opts);
    };

    const { call } = await httpHarness({
      DRY_RUN: "false",
      // Local fixture: explicit opt-in to the open-API live mode.
      ALLOW_OPEN_API: "true",
      X402_DEPOSIT_ADDRESS: "0xdeposit",
      X402_FACILITATOR_URL: "http://facilitator.test",
      STRIPE_SECRET_KEY: "sk_test_fake",
      PDF_BUCKET: bucket,
    });
    await call("/projects", {
      method: "POST", body: { id: "xres_1", markdown: "# Hi", rail: "x402" },
    });

    const proof = btoa(JSON.stringify({ proof: 1 }));
    const first = await call("/projects/xres_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof },
    });
    expect(first.status).toBe(500);
    expect(settleCalls).toBe(1);

    putFails = false;
    const second = await call("/projects/xres_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof },
    });
    expect(second.status).toBe(200);
    expect(settleCalls).toBe(1);
    expect(piCalls).toBe(1);
  });
});

describe("retention and cleanup", () => {
  test("delivered projects purge bytes and markdown at retention; the event stays", async () => {
    const harness = await httpHarness({ PDF_RETENTION_MS: "1000" });
    const { call, env } = harness;
    await call("/projects", {
      method: "POST", body: { id: "ret_1", markdown: "# Secret draft" },
    });
    await call("/projects/ret_1/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } });
    expect(env.PDF_BUCKET.objects.size).toBe(1);

    const instance = env.PROJECT_DO.instances.get("ret_1");
    const project = await instance.load();
    await instance.save({ ...project, deliveredAt: Date.now() - 100000 });
    await instance.alarm();

    expect(env.PDF_BUCKET.objects.size).toBe(0);
    const status = await (await call("/projects/ret_1?include=markdown")).json();
    expect(status.markdown).toBe("");
    expect(status.event).not.toBe(null);
    const doc = await call("/projects/ret_1/document.pdf");
    expect(doc.status).toBe(404);
  });

  test("a failed bucket delete keeps the cleanup record and retries", async () => {
    const harness = await httpHarness({ PDF_RETENTION_MS: "1000" });
    const { call, env } = harness;
    await call("/projects", {
      method: "POST", body: { id: "ret_2", markdown: "# Draft" },
    });
    await call("/projects/ret_2/deliver", { method: "POST", body: { bytesBase64: PDF_B64 } });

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
    // Record retained, alarm re-armed, bytes not served for a purged doc.
    expect(instance.state.storage.map.has("pdf")).toBe(true);
    expect(instance.state.storage.getAlarm()).not.toBe(null);

    deleteFails = false;
    await instance.alarm();
    expect(instance.state.storage.map.has("pdf")).toBe(false);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });
});

describe("customer ledger serialization", () => {
  test("parallel funds for one customer both land", async () => {
    const { CustomerDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const env = {};
    const stub = new CustomerDO({ storage: fakeStorage() }, env);
    const fund = (creditId, amountMinor) => stub.fetch(new Request("https://do.internal/fund", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: "acct_par", creditId, amountMinor }),
    }));
    const [a, b] = await Promise.all([fund("cs_1", 500), fund("cs_2", 200)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const status = await (await stub.fetch(
      new Request("https://do.internal/status?customerId=acct_par"),
    )).json();
    expect(status.customer.grantedMinor).toBe(700);
    expect(status.customer.grants).toHaveLength(2);
  });
});

describe("auth hardening", () => {
  test("live mode without an API key fails closed on protected routes", async () => {
    const { call } = await httpHarness({ DRY_RUN: "false", API_KEY: undefined });
    expect((await call("/health")).status).toBe(200);
    expect((await call("/pricing")).status).toBe(200);
    const res = await call("/projects", { method: "POST", body: { id: "x1", markdown: "# Hi" } });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("NOT_CONFIGURED");
  });

  test("unsigned webhooks need the explicit opt-in", async () => {
    const raw = checkoutEventRaw({ paymentStatus: "paid" });
    const closed = await httpHarness({ STRIPE_WEBHOOK_SECRET: undefined });
    const refused = await closed.call("/webhooks/stripe", { method: "POST", rawBody: raw });
    expect(refused.status).toBe(503);

    const open = await httpHarness({ STRIPE_WEBHOOK_SECRET: undefined, ALLOW_UNSIGNED_WEBHOOKS: "true" });
    const accepted = await open.call("/webhooks/stripe", { method: "POST", rawBody: raw });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).verified).toBe(false);
  });

  test("a session with no payment_status funds nothing", async () => {
    const { call } = await httpHarness({
      STRIPE_WEBHOOK_SECRET: "whsec_testsecret", ALLOW_UNSIGNED_WEBHOOKS: "true",
    });
    const raw = checkoutEventRaw({}); // no payment_status at all
    const signature = await sign(raw, "whsec_testsecret");
    const res = await call("/webhooks/stripe", {
      method: "POST", rawBody: raw, headers: { "Stripe-Signature": signature },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.handled).toBe(false);
    expect(body.reason).toBe("payment_not_paid");
    const credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.balanceMinor).toBe(0);
  });

  test("the delivered URL carries a working expiring download token", async () => {
    const { call } = await httpHarness({
      API_KEY: "secret-key", PUBLIC_BASE_URL: "https://billing.test",
    });
    const key = { "X-Api-Key": "secret-key" };
    await call("/projects", { method: "POST", body: { id: "tok_1", markdown: "# Hi" }, headers: key });
    const delivered = await call("/projects/tok_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 }, headers: key,
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    expect(body.url).toContain("token=");

    const noKey = await call("/projects/tok_1/document.pdf");
    expect(noKey.status).toBe(401);

    const viaWorker = await call(new URL(body.url).pathname + new URL(body.url).search);
    expect(viaWorker.status).toBe(200);
    expect(viaWorker.headers.get("content-type")).toBe("application/pdf");

    const tampered = await call(
      new URL(body.url).pathname + new URL(body.url).search.replace(/token=[0-9a-f]+/, `token=${"0".repeat(64)}`),
    );
    expect(tampered.status).toBe(401);
  });
});

describe("settled-payment pinning (round 2)", () => {
  function stubFacilitator() {
    const state = { settleCalls: 0, piCalls: 0, piFails: false };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("facilitator.test/settle")) {
        state.settleCalls++;
        return new Response(JSON.stringify({ success: true, transaction: "tx_pin" }), { status: 200 });
      }
      if (u.includes("api.stripe.com/v1/payment_intents")) {
        state.piCalls++;
        if (state.piFails) return new Response(JSON.stringify({ error: { message: "stripe down" } }), { status: 500 });
        return new Response(JSON.stringify({ id: "pi_pin" }), { status: 200 });
      }
      return realFetch(url);
    };
    return state;
  }

  const x402Env = {
    DRY_RUN: "false",
    ALLOW_OPEN_API: "true",
    X402_DEPOSIT_ADDRESS: "0xdeposit",
    X402_FACILITATOR_URL: "http://facilitator.test",
    STRIPE_SECRET_KEY: "sk_test_fake",
  };

  test("a settled payment blocks abandonment, repricing and expiry; the pinned revision still completes", async () => {
    const state = stubFacilitator();
    const bucket = fakeBucket();
    let putFails = true;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      if (putFails) throw new Error("r2 unavailable");
      return realPut(key, value, opts);
    };
    const harness = await httpHarness({ ...x402Env, PDF_BUCKET: bucket });
    const { call, env } = harness;
    const proof = btoa(JSON.stringify({ proof: 1 }));
    await call("/projects", { method: "POST", body: { id: "pin_1", markdown: "# Pinned", rail: "x402" } });

    const first = await call("/projects/pin_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof },
    });
    expect(first.status).toBe(500);
    expect(state.settleCalls).toBe(1);
    const instance = env.PROJECT_DO.instances.get("pin_1");
    // Cleanup intent was recorded before the failed bucket write.
    expect(instance.state.storage.map.get("pdf")?.stored).toBe(false);

    const abandoned = await call("/projects/pin_1/abandon", { method: "POST", body: {} });
    expect(abandoned.status).toBe(409);
    expect((await abandoned.json()).code).toBe("PAYMENT_UNRESOLVED");

    const repriced = await call("/projects/pin_1/deliver", {
      method: "POST",
      body: { bytesBase64: PDF_B64, payment: proof, markdown: "# Different revision" },
    });
    expect(repriced.status).toBe(409);
    expect(state.settleCalls).toBe(1);

    const project = await instance.load();
    await instance.save({ ...project, expiresAt: Date.now() - 1000 });
    await instance.alarm();
    expect((await instance.load()).state).toBe("OPEN");

    putFails = false;
    const done = await call("/projects/pin_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof },
    });
    expect(done.status).toBe(200);
    expect(state.settleCalls).toBe(1);
  });

  test("PaymentIntent recording retries from the flush after delivery, without re-settling", async () => {
    const state = stubFacilitator();
    state.piFails = true;
    const harness = await httpHarness({ ...x402Env });
    const { call, env } = harness;
    const proof = btoa(JSON.stringify({ proof: 1 }));
    await call("/projects", { method: "POST", body: { id: "pin_2", markdown: "# Pi", rail: "x402" } });
    const delivered = await call("/projects/pin_2/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof },
    });
    expect(delivered.status).toBe(200);
    let status = await (await call("/projects/pin_2")).json();
    const piEntry = status.outbox.find((e) => e.kind === "payment_intent");
    expect(piEntry.recorded).toBe(false);

    state.piFails = false;
    await env.PROJECT_DO.instances.get("pin_2").alarm();
    status = await (await call("/projects/pin_2")).json();
    expect(status.outbox.find((e) => e.kind === "payment_intent").recorded).toBe(true);
    expect(state.settleCalls).toBe(1);
  });

  test("renderedAt:-1 is refused before settlement or storage", async () => {
    const state = stubFacilitator();
    const { call, env } = await httpHarness({ ...x402Env });
    const proof = btoa(JSON.stringify({ proof: 1 }));
    await call("/projects", { method: "POST", body: { id: "pin_3", markdown: "# T", rail: "x402" } });
    const res = await call("/projects/pin_3/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof, renderedAt: -1 },
    });
    expect(res.status).toBe(400);
    expect(state.settleCalls).toBe(0);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
    const status = await (await call("/projects/pin_3")).json();
    expect(status.project.state).toBe("OPEN");
  });

  test("a truncated PDF (header only, no end markers) is refused", async () => {
    const { call } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "pin_4", markdown: "# T" } });
    const res = await call("/projects/pin_4/deliver", {
      method: "POST", body: { bytesBase64: btoa("%PDF-1.4\ntruncated stream") },
    });
    expect(res.status).toBe(400);
    const status = await (await call("/projects/pin_4")).json();
    expect(status.project.state).toBe("OPEN");
  });

  test("terminal cleanup deletes the deterministic key even without PDF metadata", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "pin_5", markdown: "# T" } });
    await env.PDF_BUCKET.put("projects/pin_5/document.pdf", new TextEncoder().encode(PDF_B64));
    const abandoned = await call("/projects/pin_5/abandon", { method: "POST", body: {} });
    expect(abandoned.status).toBe(200);
    expect(env.PDF_BUCKET.objects.size).toBe(0);
  });
});

describe("budget reservations (round 2)", () => {
  test("one balance cannot back two projects; abandonment releases the hold", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    const raw = checkoutEventRaw({ customerId: "acct_demo", paymentStatus: "paid" });
    expect((await call("/webhooks/stripe", { method: "POST", rawBody: raw })).status).toBe(200);

    const a = await call("/projects", {
      method: "POST", body: { id: "res_a", markdown: "# A", customerId: "acct_demo", budgetAmount: 500 },
    });
    expect(a.status).toBe(201);
    const b = await call("/projects", {
      method: "POST", body: { id: "res_b", markdown: "# B", customerId: "acct_demo", budgetAmount: 100 },
    });
    expect(b.status).toBe(402);

    await call("/projects/res_a/abandon", { method: "POST", body: {} });
    const credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.reservedMinor).toBe(0);
    expect(credits.customer.balanceMinor).toBe(500);

    const b2 = await call("/projects", {
      method: "POST", body: { id: "res_b", markdown: "# B", customerId: "acct_demo", budgetAmount: 500 },
    });
    expect(b2.status).toBe(201);
  });

  test("a failed credits lookup refuses admission with retryable 503, creating nothing", async () => {
    const { call } = await httpHarness(
      {},
      {
        customerNamespace: (nsEnv, CustomerDO) => {
          const real = fakeNamespace(nsEnv, CustomerDO);
          return {
            instances: real.instances,
            idFromName: real.idFromName,
            get(id) {
              const stub = real.get(id);
              return {
                fetch: async (request) => {
                  if (new URL(request.url).pathname.includes("reserve")) {
                    return new Response(JSON.stringify({ error: "ledger down" }), { status: 500 });
                  }
                  return stub.fetch(request);
                },
              };
            },
          };
        },
      },
    );
    const res = await call("/projects", {
      method: "POST", body: { id: "res_x", markdown: "# X", customerId: "acct_demo" },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("CREDITS_LOOKUP_FAILED");
    expect((await call("/projects/res_x")).status).toBe(404);
  });

  test("webhook pack validation: unknown pack and amount mismatch fund nothing", async () => {
    const { call } = await httpHarness({
      STRIPE_WEBHOOK_SECRET: "whsec_testsecret",
    });
    const post = async (raw) => {
      const signature = await sign(raw, "whsec_testsecret");
      return call("/webhooks/stripe", {
        method: "POST", rawBody: raw, headers: { "Stripe-Signature": signature },
      });
    };

    const wrongAmount = await post(checkoutEventRaw({ amountTotal: 999, paymentStatus: "paid" }));
    expect((await wrongAmount.json()).reason).toBe("pack_amount_mismatch");

    const unknownRaw = JSON.parse(checkoutEventRaw({ paymentStatus: "paid" }));
    unknownRaw.data.object.metadata.pack_id = "nope";
    const unknown = await post(JSON.stringify(unknownRaw));
    expect((await unknown.json()).reason).toBe("unknown_pack");

    const credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.balanceMinor).toBe(0);
  });
});

describe("follow-ups: default budget, dead-letter, rail gating, ledger guards", () => {
  test("F1: a $5 starter balance opens project after project at the default budget", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    const raw = checkoutEventRaw({ customerId: "acct_demo", paymentStatus: "paid" });
    expect((await call("/webhooks/stripe", { method: "POST", rawBody: raw })).status).toBe(200);

    const first = await call("/projects", {
      method: "POST", body: { id: "fb_1", markdown: "# One", customerId: "acct_demo" },
    });
    expect(first.status).toBe(201);
    expect((await first.json()).budget.amount).toBe(200);

    const delivered = await call("/projects/fb_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    expect(body.receipt.billingPending).toBe(false);

    const second = await call("/projects", {
      method: "POST", body: { id: "fb_2", markdown: "# Two", customerId: "acct_demo" },
    });
    expect(second.status).toBe(201);
    const credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.billedSoFar).toBe(body.event.amount);
    expect(credits.customer.heldMinor).toBe(200);
  });

  test("F7: an exhausted credits spend dead-letters and releases the hold", async () => {
    const spendFails = { on: true };
    const { call, env } = await httpHarness(
      { ALLOW_UNSIGNED_WEBHOOKS: "true" },
      {
        customerNamespace: (nsEnv, CustomerDO) => {
          const real = fakeNamespace(nsEnv, CustomerDO);
          return {
            instances: real.instances,
            idFromName: real.idFromName,
            get(id) {
              const stub = real.get(id);
              return {
                fetch: async (request) => {
                  if (spendFails.on && new URL(request.url).pathname.includes("spend")) {
                    return new Response(JSON.stringify({ error: "ledger unavailable" }), { status: 500 });
                  }
                  return stub.fetch(request);
                },
              };
            },
          };
        },
      },
    );
    const raw = checkoutEventRaw({ customerId: "acct_demo", paymentStatus: "paid" });
    expect((await call("/webhooks/stripe", { method: "POST", rawBody: raw })).status).toBe(200);
    await call("/projects", {
      method: "POST", body: { id: "fb_dl", markdown: "# Dl", customerId: "acct_demo" },
    });
    expect((await call("/projects/fb_dl/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    })).status).toBe(200);

    const instance = env.PROJECT_DO.instances.get("fb_dl");
    const outbox = await instance.loadOutbox();
    const entry = outbox.find((e) => e.rail === "credits");
    expect(entry.recorded).toBe(false);
    entry.attempts = 12;
    await instance.saveOutbox(outbox);
    await instance.alarm();

    const status = await (await call("/projects/fb_dl")).json();
    const dead = status.outbox.find((e) => e.rail === "credits");
    expect(dead.failed).toBe(true);
    expect(dead.detail).toContain("dead-lettered");
    const credits = await (await call("/customers/acct_demo/credits")).json();
    expect(credits.customer.reservedMinor).toBe(0);
  });

  test("F8: live x402 without a deposit address refuses 503 and is not advertised", async () => {
    const { call } = await httpHarness({ DRY_RUN: "false", ALLOW_OPEN_API: "true" });
    const pricing = await (await call("/pricing")).json();
    expect(pricing.rails.x402).toBeUndefined();
    expect(pricing.rails.metronome).toBeUndefined();

    await call("/projects", {
      method: "POST", body: { id: "fb_x", markdown: "# X", rail: "x402" },
    });
    const res = await call("/projects/fb_x/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("NOT_CONFIGURED");
  });

  test("F4: live delivery without a Metronome token is billingPending and dead-letters, not 'Charged'", async () => {
    const { call } = await httpHarness({ DRY_RUN: "false", ALLOW_OPEN_API: "true" });
    await call("/projects", { method: "POST", body: { id: "fb_live", markdown: "# Live" } });
    const delivered = await call("/projects/fb_live/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(delivered.status).toBe(200);
    expect((await delivered.json()).receipt.billingPending).toBe(true);
    const status = await (await call("/projects/fb_live")).json();
    const entry = status.outbox.find((e) => e.rail === "metronome");
    expect(entry.failed).toBe(true);
    expect(entry.detail).toContain("not configured");
  });

  test("M10: empty markdown cannot be opened over HTTP", async () => {
    const { call } = await httpHarness();
    const res = await call("/projects", { method: "POST", body: { id: "fb_empty", markdown: "  " } });
    expect(res.status).toBe(400);
    expect((await call("/projects/fb_empty")).status).toBe(404);
  });

  test("M9: foreign-currency grants do not enter the USD balance", async () => {
    const { CustomerDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const stub = new CustomerDO({ storage: fakeStorage() }, {});
    const fund = (creditId, amountMinor, currency) => stub.fetch(new Request("https://do.internal/fund", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: "acct_fx", creditId, amountMinor, currency }),
    }));
    await fund("cs_usd", 500, "USD");
    await fund("cs_eur", 700, "EUR");
    const status = await (await stub.fetch(
      new Request("https://do.internal/status?customerId=acct_fx"),
    )).json();
    expect(status.customer.grantedMinor).toBe(500);
    expect(status.customer.balanceMinor).toBe(500);
  });
});

/* ── security audit (PR #48): measured billing, ownership, id shape ── */

function multiPagePdfB64(pages) {
  const objs = [];
  for (let i = 1; i <= pages; i++) {
    objs.push(`${i} 0 obj\n<< /Type /Page /Parent 99 0 R >>\nendobj`);
  }
  const text = `%PDF-1.4\n${objs.join("\n")}\n99 0 obj\n<< /Type /Pages /Count ${pages} >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF`;
  return btoa(text);
}

async function sha256HexOf(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fundViaWebhook(call, customerId, sessionId) {
  const raw = checkoutEventRaw({ customerId, amountTotal: 500, sessionId, paymentStatus: "paid" });
  const res = await call("/webhooks/stripe", { method: "POST", rawBody: raw });
  expect(res.status).toBe(200);
}

describe("security audit: the bill is measured from the artifact (F1)", () => {
  test("declared 1 page but delivered 3: billed for 3, sha measured not asserted", async () => {
    const { call, env } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    await fundViaWebhook(call, "acct_sec", "cs_sec1");
    const opened = await call("/projects", {
      method: "POST",
      body: { id: "sec_meas", markdown: "# Hi", customerId: "acct_sec", pages: 1 },
    });
    expect(opened.status).toBe(201);
    expect((await opened.json()).project.estimate.amount).toBe(2);

    const threePages = multiPagePdfB64(3);
    const delivered = await call("/projects/sec_meas/deliver", {
      method: "POST",
      body: { bytesBase64: threePages, sha256: "aaaa", pageCount: 1 },
    });
    expect(delivered.status).toBe(200);
    const body = await delivered.json();
    // 3 measured pages price at 3 units x 2 minor = 6, not the declared 2.
    expect(body.receipt.amount).toBe(6);
    expect(body.project.pageCountSource).toBe("measured");

    const instance = env.PROJECT_DO.instances.get("sec_meas");
    const pdfMeta = await instance.state.storage.get("pdf");
    expect(pdfMeta.pageCount).toBe(3);
    expect(pdfMeta.sha256).toBe(await sha256HexOf(atob(threePages)));
    expect(pdfMeta.sha256).not.toBe("aaaa");

    const credits = await (await call("/customers/acct_sec/credits")).json();
    expect(credits.customer.billedSoFar).toBe(6);
  });

  test("measured pages past the budget refuse delivery and spend nothing", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    await fundViaWebhook(call, "acct_sec2", "cs_sec2");
    await call("/projects", {
      method: "POST",
      body: { id: "sec_over", markdown: "# Hi", customerId: "acct_sec2", pages: 1, budgetAmount: 4 },
    });
    const res = await call("/projects/sec_over/deliver", {
      method: "POST",
      body: { bytesBase64: multiPagePdfB64(3) },
    });
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("BUDGET_EXCEEDED");
    const credits = await (await call("/customers/acct_sec2/credits")).json();
    expect(credits.customer.billedSoFar).toBe(0);
    const status = await (await call("/projects/sec_over")).json();
    expect(status.project.state).toBe("OPEN");
  });
});

describe("security audit: project ids are owned (F2)", () => {
  test("a second customer cannot adopt, read, deliver or abandon the project", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    await fundViaWebhook(call, "acct_A", "cs_A");
    await fundViaWebhook(call, "acct_B", "cs_B");
    const opened = await call("/projects", {
      method: "POST",
      body: { id: "p_shared", markdown: "# A SECRET DOCUMENT", customerId: "acct_A", pages: 1 },
    });
    expect(opened.status).toBe(201);

    const adopt = await call("/projects", {
      method: "POST",
      body: { id: "p_shared", markdown: "# B overwrite", customerId: "acct_B", pages: 1 },
    });
    expect(adopt.status).toBe(409);
    const adoptBody = await adopt.json();
    expect(adoptBody.code).toBe("PROJECT_OWNERSHIP_CONFLICT");
    expect(JSON.stringify(adoptBody)).not.toContain("SECRET");

    const anonRead = await call("/projects/p_shared?include=markdown");
    expect(anonRead.status).toBe(409);
    const wrongRead = await call("/projects/p_shared?include=markdown&customerId=acct_B");
    expect(wrongRead.status).toBe(409);
    const ownerRead = await call("/projects/p_shared?include=markdown&customerId=acct_A");
    expect(ownerRead.status).toBe(200);
    expect((await ownerRead.json()).markdown).toBe("# A SECRET DOCUMENT");

    const foreignDeliver = await call("/projects/p_shared/deliver", {
      method: "POST",
      body: { bytesBase64: PDF_B64, customerId: "acct_B" },
    });
    expect(foreignDeliver.status).toBe(409);
    const foreignAbandon = await call("/projects/p_shared/abandon", {
      method: "POST", body: { customerId: "acct_B" },
    });
    expect(foreignAbandon.status).toBe(409);
    const foreignPass = await call("/projects/p_shared/passes", {
      method: "POST", body: { kind: "content", customerId: "acct_B" },
    });
    expect(foreignPass.status).toBe(409);

    const creditsA = await (await call("/customers/acct_A/credits")).json();
    expect(creditsA.customer.billedSoFar).toBe(0);
    const status = await (await call("/projects/p_shared")).json();
    expect(status.project.state).toBe("OPEN");

    // The owner path still works end to end.
    const ownerDeliver = await call("/projects/p_shared/deliver", {
      method: "POST",
      body: { bytesBase64: PDF_B64, customerId: "acct_A" },
    });
    expect(ownerDeliver.status).toBe(200);
  });
});

describe("security audit: project id charset and document header (F3)", () => {
  test("non-ASCII and CR/LF ids are refused at open", async () => {
    const { call } = await httpHarness();
    for (const id of ["p_rupee₹", "p_emoji😀", "p_bad\nx", "p_bad\rx", "p/bad", "..dots", "x".repeat(129)]) {
      const res = await call("/projects", { method: "POST", body: { id, markdown: "# Hi" } });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("INVALID_INPUT");
    }
    const ok = await call("/projects", { method: "POST", body: { id: "p_good-1.2_x", markdown: "# Hi" } });
    expect(ok.status).toBe(201);
  });

  test("a legacy non-ASCII id still serves the document with an RFC 5987 header", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "plegacy", markdown: "# Legacy" } });
    const delivered = await call("/projects/plegacy/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64 },
    });
    expect(delivered.status).toBe(200);
    const instance = env.PROJECT_DO.instances.get("plegacy");
    const project = await instance.load();
    await instance.save({ ...project, id: "plegacy😀" });
    env.PROJECT_DO.instances.set("plegacy😀", instance);

    const doc = await call(`/projects/${encodeURIComponent("plegacy😀")}/document.pdf`);
    expect(doc.status).toBe(200);
    const disposition = doc.headers.get("Content-Disposition");
    expect(disposition).toContain('filename="plegacy_.pdf"');
    expect(disposition).toContain("filename*=UTF-8''plegacy%F0%9F%98%80.pdf");
    expect(disposition).not.toContain("😀");
  });
});

describe("security audit: API key comparison still gates (non-blocking 7)", () => {
  test("wrong key 401, right key passes", async () => {
    const { call } = await httpHarness({ API_KEY: "sekret-key", DRY_RUN: "false" });
    expect((await call("/customers/acct_x/credits")).status).toBe(401);
    expect((await call("/customers/acct_x/credits", {
      headers: { "X-Api-Key": "wrong-key" },
    })).status).toBe(401);
    expect((await call("/customers/acct_x/credits", {
      headers: { "X-Api-Key": "sekret-key" },
    })).status).toBe(200);
  });
});

/* ── CodeRabbit round 3 (PR #48): readable artifacts, checkpoint
   durability, pending-open recovery, currency gate, privacy ── */

describe("coderabbit r3: unreadable PDFs never bill (449/486)", () => {
  test("EOF markers without readable page structure are rejected 400, project stays OPEN", async () => {
    const { call } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "unread_1", markdown: "# Hi" } });
    const unreadable = btoa("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF");
    const res = await call("/projects/unread_1/deliver", {
      method: "POST", body: { bytesBase64: unreadable },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("INVALID_INPUT");
    expect(body.error).toContain("readable");
    const status = await (await call("/projects/unread_1")).json();
    expect(status.project.state).toBe("OPEN");
    expect(status.event).toBe(null);
  });
});

describe("coderabbit r3: PDF validation precedes delivery-time passes (495/8137)", () => {
  test("rejected delivery persists no replacement markdown and no pass", async () => {
    const { call } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "vv_1", markdown: "# Small" } });
    const rejected = await call("/projects/vv_1/deliver", {
      method: "POST", body: { markdown: "# Replacement", pages: 40 },
    });
    expect(rejected.status).toBe(400);
    const status = await (await call("/projects/vv_1?include=markdown")).json();
    expect(status.markdown).toBe("# Small");
    expect(status.project.passes).toBe(0);

    const accepted = await call("/projects/vv_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, markdown: "# Replacement" },
    });
    expect(accepted.status).toBe(200);
    const after = await (await call("/projects/vv_1?include=markdown")).json();
    expect(after.markdown).toBe("# Replacement");
    expect(after.project.passes).toBe(1);
  });

  test("replacement fits the budget when the MEASURED artifact is small, despite declared 40 pages", async () => {
    const { call } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    await fundViaWebhook(call, "acct_fit", "cs_fit");
    await call("/projects", {
      method: "POST",
      body: { id: "fit_1", markdown: "# Small", customerId: "acct_fit" },
    });
    const res = await call("/projects/fit_1/deliver", {
      method: "POST",
      body: { bytesBase64: PDF_B64, markdown: "# Bigger replacement", pages: 40 },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.receipt.amount).toBeLessThan(40);
  });
});

describe("coderabbit r3: x402 checkpoint durability and digest binding (451/501)", () => {
  function x402Harness({ piFails = false } = {}) {
    const state = { settleCalls: 0, piCalls: 0, putFails: true };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("facilitator.test/settle")) {
        state.settleCalls++;
        return new Response(JSON.stringify({ success: true, transaction: "tx_abc" }), { status: 200 });
      }
      if (u.includes("api.stripe.com/v1/payment_intents")) {
        state.piCalls++;
        if (piFails) return new Response(JSON.stringify({ error: "stripe down" }), { status: 500 });
        return new Response(JSON.stringify({ id: "pi_abc" }), { status: 200 });
      }
      return realFetch(url);
    };
    const bucket = fakeBucket();
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      if (state.putFails) throw new Error("r2 unavailable");
      return realPut(key, value, opts);
    };
    return httpHarness({
      DRY_RUN: "false",
      ALLOW_OPEN_API: "true",
      X402_DEPOSIT_ADDRESS: "0xdeposit",
      X402_FACILITATOR_URL: "http://facilitator.test",
      STRIPE_SECRET_KEY: "sk_test_fake",
      PDF_BUCKET: bucket,
    }).then(({ call, env }) => ({ call, env, bucket, state }));
  }

  const proof = () => btoa(JSON.stringify({ proof: 1 }));

  test("checkpoint (with hash + digest) survives a failed PaymentIntent record; abandon refused; retry does not re-settle", async () => {
    const { call, env, state } = await x402Harness({ piFails: true });
    await call("/projects", { method: "POST", body: { id: "xchk_1", markdown: "# Hi", rail: "x402" } });
    const first = await call("/projects/xchk_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof() },
    });
    expect(first.status).toBe(500); // R2 write fails after settlement+record attempt
    expect(state.settleCalls).toBe(1);

    const instance = env.PROJECT_DO.instances.get("xchk_1");
    const outbox = await instance.loadOutbox();
    const entry = outbox.find((e) => e.rail === "x402" && e.kind === "payment_intent");
    expect(entry.transactionHash).toBe("tx_abc");
    expect(entry.recorded).toBe(false);
    expect(entry.pdfSha256).toBe(await sha256HexOf(atob(PDF_B64)));

    const abandon = await call("/projects/xchk_1/abandon", { method: "POST", body: {} });
    expect(abandon.status).toBe(409);
    expect((await abandon.json()).code).toBe("PAYMENT_UNRESOLVED");

    state.putFails = false;
    const retry = await call("/projects/xchk_1/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof() },
    });
    expect(retry.status).toBe(200);
    expect(state.settleCalls).toBe(1);
  });

  test("replacement bytes cannot reuse a settlement paid for different bytes", async () => {
    const { call, env, bucket, state } = await x402Harness();
    await call("/projects", { method: "POST", body: { id: "xchk_2", markdown: "# Hi", rail: "x402" } });
    const first = await call("/projects/xchk_2/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64, payment: proof() },
    });
    expect(first.status).toBe(500);
    expect(state.settleCalls).toBe(1);
    expect(env).toBeTruthy();

    state.putFails = false;
    const retry = await call("/projects/xchk_2/deliver", {
      method: "POST", body: { bytesBase64: PDF_B64_2, payment: proof() },
    });
    expect(retry.status).toBe(200);
    // Different digest: the old checkpoint did not match, so the
    // facilitator settled this delivery afresh.
    expect(state.settleCalls).toBe(2);
    const stored = bucket.objects.get("projects/xchk_2/document.pdf");
    expect(new TextDecoder().decode(stored)).toContain("second revision");
  });
});

describe("coderabbit r3: pending-open reservation recovery (489)", () => {
  test("failed save + failed release: the alarm releases the stranded hold", async () => {
    const { ProjectDO, CustomerDO } = await import("../workers/flatwrite-billing/src/project-do.js");
    const customer = new CustomerDO({ storage: fakeStorage() }, {});
    await customer.fetch(new Request("https://do.internal/fund", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: "acct_p", creditId: "cs_p", amountMinor: 500, currency: "USD" }),
    }));
    let releaseFails = 1;
    const customerStub = {
      fetch: async (request) => {
        if (new URL(request.url).pathname.includes("release") && releaseFails > 0) {
          releaseFails--;
          return new Response(JSON.stringify({ error: "ledger unavailable" }), { status: 500 });
        }
        return customer.fetch(request);
      },
    };
    const map = new Map();
    let failSave = true;
    const storage = {
      map,
      async get(key) { return map.get(key); },
      async put(key, value) {
        if (key === "project" && failSave) {
          failSave = false;
          throw new Error("storage unavailable");
        }
        map.set(key, value);
      },
      async delete(key) { map.delete(key); },
      async setAlarm() {},
      async deleteAlarm() {},
    };
    const projectDo = new ProjectDO({ storage }, {
      PDF_BUCKET: fakeBucket(),
      CUSTOMER_DO: { idFromName: (n) => String(n), get: () => customerStub },
    });
    const opened = await projectDo.fetch(new Request("https://do.internal/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "pend_1", markdown: "# Hi", customerId: "acct_p" }),
    }));
    expect(opened.status).toBe(500);

    const held = await (await customer.fetch(
      new Request("https://do.internal/status?customerId=acct_p"),
    )).json();
    expect(held.customer.heldMinor).toBe(200);

    await projectDo.alarm();
    const released = await (await customer.fetch(
      new Request("https://do.internal/status?customerId=acct_p"),
    )).json();
    expect(released.customer.heldMinor).toBe(0);
    expect(released.customer.balanceMinor).toBe(500);
    expect(map.has("pending_open")).toBe(false);
  });
});

describe("coderabbit r3: checkout currency gate (8144) and markdown privacy (8133)", () => {
  test("EUR wallet cannot mint a USD Checkout session; USD wallet can", async () => {
    const { call, env } = await httpHarness({ ALLOW_UNSIGNED_WEBHOOKS: "true" });
    const fxStub = env.CUSTOMER_DO.get("acct_fx2");
    await fxStub.fetch(new Request("https://do.internal/fund", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: "acct_fx2", creditId: "cs_eur2", amountMinor: 700, currency: "EUR" }),
    }));
    const blocked = await call("/checkout/credit-pack", {
      method: "POST", body: { customerId: "acct_fx2", packId: "starter" },
    });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).code).toBe("CURRENCY_MISMATCH");

    await fundViaWebhook(call, "acct_usd2", "cs_usd2");
    const allowed = await call("/checkout/credit-pack", {
      method: "POST", body: { customerId: "acct_usd2", packId: "starter" },
    });
    expect(allowed.status).toBe(200);
  });

  test("abandoned and expired projects retain no markdown", async () => {
    const { call, env } = await httpHarness();
    await call("/projects", { method: "POST", body: { id: "priv_ab", markdown: "# Secret draft" } });
    await call("/projects/priv_ab/abandon", { method: "POST", body: {} });
    const abandoned = await (await call("/projects/priv_ab?include=markdown")).json();
    expect(abandoned.markdown).toBe("");

    await call("/projects", { method: "POST", body: { id: "priv_ex", markdown: "# Secret draft 2", ttlMs: 1000 } });
    const instance = env.PROJECT_DO.instances.get("priv_ex");
    const project = await instance.load();
    await instance.save({ ...project, expiresAt: Date.now() - 1 });
    await instance.alarm();
    const expired = await (await call("/projects/priv_ex?include=markdown")).json();
    expect(expired.markdown).toBe("");
    expect(expired.project.state).toBe("EXPIRED");
  });
});
