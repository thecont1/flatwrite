/**
 * Stripe Checkout credit packs + webhook funding — DRY_RUN, no network.
 *
 * The card rail the showcase runs on: a customer buys a credit pack at
 * Checkout, Stripe fires checkout.session.completed, the webhook
 * (signature-verified) funds the customer's credits ledger, and a
 * delivery spends from it. Live mode is the same code with
 * STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET set; here the Stripe calls
 * are captured, never made.
 */

import { describe, test, expect } from "bun:test";

const SECRET = "whsec_testsecret";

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

async function harness(envOverrides = {}) {
  const { ProjectDO, CustomerDO } = await import(
    "../workers/flatwrite-billing/src/project-do.js"
  );
  const worker = (await import("../workers/flatwrite-billing/src/index.js")).default;
  const env = {
    DRY_RUN: "true",
    STRIPE_WEBHOOK_SECRET: SECRET,
    PDF_BUCKET: fakeBucket(),
    ...envOverrides,
  };
  env.PROJECT_DO = fakeNamespace(env, ProjectDO);
  env.CUSTOMER_DO = fakeNamespace(env, CustomerDO);

  const call = (path, options = {}) => worker.fetch(new Request(`https://billing.test${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: options.rawBody !== undefined
      ? options.rawBody
      : options.body === undefined ? undefined : JSON.stringify(options.body),
  }), env, {});

  return { worker, env, call };
}

async function sign(raw, secret, t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${t}.${raw}`),
  );
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${t},v1=${hex}`;
}

function checkoutEvent({
  customerId = "acct_demo",
  amountTotal = 500,
  sessionId = "cs_test_123",
  paymentStatus = "paid",
} = {}) {
  return JSON.stringify({
    id: "evt_test_1",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        status: "complete",
        payment_status: paymentStatus,
        amount_total: amountTotal,
        currency: "usd",
        client_reference_id: customerId,
        customer: "cus_test_1",
        payment_intent: "pi_test_1",
        metadata: {
          customer_id: customerId,
          pack_id: "starter",
          amount_minor: String(amountTotal),
        },
      },
    },
  });
}

async function postWebhook(call, raw, secret = SECRET, t) {
  const signature = await sign(raw, secret, t);
  return call("/webhooks/stripe", {
    method: "POST",
    rawBody: raw,
    headers: { "Stripe-Signature": signature },
  });
}

describe("credit packs and checkout sessions", () => {
  test("the pack catalogue is open pricing information", async () => {
    const { call } = await harness();

    const packsRes = await call("/checkout/packs");
    expect(packsRes.status).toBe(200);
    const packs = (await packsRes.json()).packs;
    expect(packs.map((p) => p.id)).toEqual(["starter", "growth", "scale"]);
    expect(packs[0].amountMinor).toBe(500);
    // Same rate as the meter: 500c at 2c/unit is 250 complexity units.
    expect(packs[0].unitsAtRate).toBe(250);
    expect(packs[1].unitsAtRate).toBe(1000);

    const pricing = await (await call("/pricing")).json();
    expect(pricing.rails.stripeCheckout.packs).toHaveLength(3);
    expect(pricing.rails.stripeCheckout.webhookEvent).toBe("checkout.session.completed");
  });

  test("a checkout session is created (dry-run captures the request)", async () => {
    const { call } = await harness();

    const res = await call("/checkout/credit-pack", {
      method: "POST",
      body: { customerId: "acct_demo" },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.dryRun).toBe(true);
    expect(body.pack.id).toBe("starter");
    expect(body.pack.amountMinor).toBe(500);
    expect(body.session.id).toMatch(/^cs_test_dryrun_/);
    expect(body.session.url).toContain(body.session.id);

    const form = new URLSearchParams(body.request.body);
    expect(form.get("mode")).toBe("payment");
    expect(form.get("payment_method_types[]")).toBe("card");
    expect(form.get("client_reference_id")).toBe("acct_demo");
    expect(form.get("metadata[customer_id]")).toBe("acct_demo");
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("500");
    expect(form.get("success_url")).toContain("{CHECKOUT_SESSION_ID}");
  });

  test("validation: customer, pack and the card floor are enforced", async () => {
    const { call } = await harness();

    const noCustomer = await call("/checkout/credit-pack", { method: "POST", body: {} });
    expect(noCustomer.status).toBe(400);

    const badPack = await call("/checkout/credit-pack", {
      method: "POST",
      body: { customerId: "acct_demo", packId: "mega" },
    });
    expect(badPack.status).toBe(400);
    expect((await badPack.json()).error).toContain("unknown pack");

    const tooSmall = await call("/checkout/credit-pack", {
      method: "POST",
      body: { customerId: "acct_demo", amountMinor: 10 },
    });
    expect(tooSmall.status).toBe(400);
    expect((await tooSmall.json()).error).toContain("card minimum");
  });

  test("the success page echoes the session id, escaped", async () => {
    const { call } = await harness();
    const res = await call(`/checkout/success?session_id=${encodeURIComponent("<script>alert(1)</script>")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });
});

describe("the stripe webhook", () => {
  test("a valid paid checkout funds the credits, exactly once", async () => {
    const { call } = await harness();
    const raw = checkoutEvent();

    const signature = await sign(raw, SECRET);
    const first = await call("/webhooks/stripe", {
      method: "POST",
      rawBody: raw,
      headers: { "Stripe-Signature": signature },
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.handled).toBe(true);
    expect(firstBody.verified).toBe(true);
    expect(firstBody.credited).toBe(true);
    expect(firstBody.customer.balanceMinor).toBe(500);

    // Stripe delivers at least once: the same delivery again must not
    // double-credit.
    const again = await call("/webhooks/stripe", {
      method: "POST",
      rawBody: raw,
      headers: { "Stripe-Signature": signature },
    });
    const againBody = await again.json();
    expect(again.status).toBe(200);
    expect(againBody.duplicate).toBe(true);
    expect(againBody.customer.balanceMinor).toBe(500);
    expect(againBody.customer.grants).toHaveLength(1);
  });

  test("a bad signature and a stale timestamp are both rejected", async () => {
    const { call } = await harness();
    const raw = checkoutEvent({ sessionId: "cs_test_bad" });

    const wrongSecret = await postWebhook(call, raw, "whsec_wrong");
    expect(wrongSecret.status).toBe(400);
    expect((await wrongSecret.json()).code).toBe("INVALID_SIGNATURE");

    const stale = await postWebhook(
      call,
      raw,
      SECRET,
      Math.floor(Date.now() / 1000) - 3600,
    );
    expect(stale.status).toBe(400);
    expect((await stale.json()).error).toContain("tolerance");
  });

  test("unpaid sessions and other event types are acknowledged, not credited", async () => {
    const { call } = await harness();

    const unpaid = await postWebhook(
      call,
      checkoutEvent({ sessionId: "cs_test_unpaid", paymentStatus: "unpaid" }),
    );
    expect(unpaid.status).toBe(200);
    const unpaidBody = await unpaid.json();
    expect(unpaidBody.handled).toBe(false);
    expect(unpaidBody.reason).toBe("payment_not_paid");

    const other = await postWebhook(
      call,
      JSON.stringify({ id: "evt_2", type: "payment_intent.succeeded", data: { object: {} } }),
    );
    expect(other.status).toBe(200);
    expect((await other.json()).reason).toBe("unhandled_event");
  });

  test("live mode without a webhook secret refuses instead of trusting", async () => {
    const { call } = await harness({ DRY_RUN: "false", STRIPE_WEBHOOK_SECRET: undefined });
    const res = await call("/webhooks/stripe", {
      method: "POST",
      rawBody: checkoutEvent(),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("WEBHOOK_NOT_CONFIGURED");
  });
});

describe("credits meet the meter", () => {
  test("a delivery spends from the funded balance, once", async () => {
    const { call } = await harness();

    const funded = await postWebhook(call, checkoutEvent());
    expect(funded.status).toBe(200);

    const opened = await call("/projects", {
      method: "POST",
      body: { id: "spend_1", markdown: "# Doc\n\nBody.", customerId: "acct_demo" },
    });
    expect(opened.status).toBe(201);

    const delivered = await call("/projects/spend_1/deliver", {
      method: "POST",
      body: { bytesBase64: btoa("%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [1 0 R] >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF"), sha256: "abc" },
    });
    expect(delivered.status).toBe(200);
    const deliveredBody = await delivered.json();

    const credits = await (await call("/customers/acct_demo/credits")).json();
    const customer = credits.customer;
    expect(customer.grantedMinor).toBe(500);
    expect(customer.spentMinor).toBe(deliveredBody.event.amount);
    expect(customer.balanceMinor).toBe(500 - deliveredBody.event.amount);
    expect(customer.spends).toHaveLength(1);
    expect(customer.spends[0].eventId).toBe(deliveredBody.event.eventId);

    // A refused second delivery spends nothing more.
    const again = await call("/projects/spend_1/deliver", { method: "POST", body: {} });
    expect(again.status).toBe(409);
    const after = await (await call("/customers/acct_demo/credits")).json();
    expect(after.customer.spends).toHaveLength(1);
    expect(after.customer.balanceMinor).toBe(customer.balanceMinor);
  });
});
