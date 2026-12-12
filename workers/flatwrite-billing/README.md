# flatwrite-billing Worker

The metered, server-side PDF service for agents: a Durable Object per
project, one billable event per delivered project, and two payment rails
(Metronome for accounts, Stripe x402 for anonymous agents) landing in one
ledger at the same unit price.

This is the Phase 4 skeleton of `PLAN-agent-pdf.md`. The pricing rules
live in `core/meter.js` and `core/project.js` — pure functions, shared
with the client, so an agent can compute the price of its own document
before it opens anything. This Worker is the storage, the single writer,
and the two rails.

---

## The model, in one page

**Meter the complexity of the task, never the wall clock.**

```
complexity_units = pages
  + 0.5  × table_rows
  + 0.25 × math_expressions
  + 1    × images
  + 0.5  × code_blocks
  + 0.25 × style_passes
  + 1    × content_passes

price = complexity_units × rate_per_unit      (rate in MINOR UNITS)
```

The weights were calibrated offline against measured browser time over a
fixture corpus. Browser seconds are the calibration *input* and nothing
more: they must never enter a bill, because our cold starts and queue
wait would end up on the customer's invoice, and the same document would
cost different amounts on different days.

**One rate, metered from open, deterministic.** The agent hands over
markdown, we count what is in it, and the *rate* follows: the same
document always costs the same per complexity unit, on any machine.
The total is not quoted — it depends on how much work the user asks
for once iteration starts, and nobody can know that in advance. Open
returns the rate, a non-binding estimate for the document alone, and
the budget.

**Iteration is free until delivery.** Passes add to a *pending* ledger.
Nothing is billable until the PDF is delivered. The budget bounds the
work: a pass that would take the running total past it is refused, and
the caller raises the budget or delivers what it has. The bill at
delivery is the metered total, and it can never exceed the budget.

**The billable event is the PDF leaving the building.** Exactly one per
delivered project. The event id is derived from the project id and the
renderer version, so a replayed delivery cannot produce a second bill.

**Abandonment charges nothing.** Explicit abandon, or TTL expiry, voids
the pending ledger. A voided project leaves *no trace* in the billable
ledger — not a negative event, not an adjustment, nothing.

### The state machine

```
OPEN ──────────► DELIVERED    the only billable transition
  │
  ├────────────► ABANDONED    the agent gave up — nothing charged
  │
  └────────────► EXPIRED      the TTL ran out — treated as abandonment
```

Illegal transitions throw. The Durable Object is the storage and the
single writer; `core/project.js` is the rules and nothing else.

### Money model

- All amounts are **integer minor units** (cents for USD). No floats in
  the money path.
- `RATE_PER_UNIT_MINOR` is minor units per complexity unit. The same
  rate on both rails.
- A non-zero bill has a one-cent floor (`MIN_BILLABLE_MINOR_UNITS`),
  which is the same floor x402 imposes at 0.01 USDC.

---

## The flow

```
POST /projects                →  rate + estimate + budget     (free)
  POST /projects/:id/passes   →  running total (refused past budget) (free)
  POST /projects/:id/budget   →  raise the budget             (free)
  POST /projects/:id/deliver  →  the ONE billable event       (billed)
  POST /projects/:id/abandon  →  nothing                      (free)
POST /checkout/credit-pack    →  Stripe Checkout session      (credits)
```

1. **Open.** The Worker counts the document's complexity, prices the
   estimate, and opens a project in the Durable Object named after the
   project id. It sets the TTL alarm. The agent gets the rate, the
   estimate (the document's own price today, not a promise about the
   total) and the budget — the work limit for this project.
2. **Iterate.** Each pass adds its weighted units to the running total
   and to the pending ledger. A pass that would take the total past
   the budget is refused with `BUDGET_EXCEEDED`; the caller raises the
   budget on the next pass or delivers what it has. There is no
   mid-ride renegotiation and no re-quote.
3. **Deliver.** The only billable transition. On the x402 rail the
   delivery first returns a **402** carrying the price and the Stripe
   deposit address; the agent pays USDC on Base and retries with the
   payment proof; the facilitator settles on-chain and we record the
   transaction as a Stripe PaymentIntent. Then the bytes go to R2, the
   billable event is created, and exactly one usage event is ingested.
4. **Abandon.** The pending ledger is voided and the R2 object is
   deleted. Nothing is billed.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | boot check (open) |
| `GET` | `/pricing` | the machine-readable price (open) |
| `GET` | `/checkout/packs` | the credit-pack catalogue (open) |
| `POST` | `/projects` | open a project → rate + estimate + budget |
| `GET` | `/projects/:id` | status, pending usage, event, outbox |
| `POST` | `/projects/:id/passes` | record a pass → running total |
| `POST` | `/projects/:id/budget` | raise the project's budget |
| `POST` | `/projects/:id/deliver` | deliver → the billable event |
| `POST` | `/projects/:id/abandon` | abandon → nothing is charged |
| `POST` | `/projects/:id/estimate` | price a document without opening (id segment accepted for symmetry, ignored) |
| `POST` | `/checkout/credit-pack` | Stripe Checkout session for a credit pack |
| `POST` | `/webhooks/stripe` | `checkout.session.completed` → fund credits (signature-verified) |
| `GET` | `/customers/:id/credits` | prepaid balance, grants and spends |

Auth is `X-Api-Key` (server-to-server). `/health`, `/pricing` and
`/checkout/packs` are open, because an agent needs the price before it
has a credential. The webhook carries no API key: its HMAC signature
is the auth (see Stripe Checkout below).

### The billable event

```json
{
  "eventId": "evt_2f1c…",     // sha256(projectId + rendererVersion), stable
  "customerId": "acct_42",
  "units": 6.25,
  "amount": 13,                // integer minor units
  "projectId": "proj_1",
  "occurredAt": 1700000000000
}
```

`eventId` is the idempotency key on both rails: it is Metronome's
`transaction_id` and the anchor for the x402 PaymentIntent.

---

## DRY_RUN vs live

**DRY_RUN is the default, and it fails safe.** With `DRY_RUN` unset, the
Worker is still a dry run. A billing endpoint that is misconfigured
should not move money.

| | DRY_RUN | live |
|---|---|---|
| Rates, estimates, budgets                       | yes | yes |
| Whole project lifecycle                         | yes | yes |
| Checkout sessions for credit packs              | yes (request captured) | `POST /v1/checkout/sessions` |
| Webhook funding of credits                      | signature-checked if a secret is set; no network either way | signature required |
| 402 challenge with the price | yes (address `null`) | yes (real deposit address) |
| Facilitator verify/settle | **no network call** | CDP facilitator |
| Stripe PaymentIntent | **no network call** (the request is built and returned) | `POST /v1/payment_intents` |
| Metronome usage event | **no network call** (the payload is built and returned) | `POST /v1/ingest` |
| R2 bytes | stored in the real bucket | stored in the real bucket |

In a dry run the artefacts that would have been sent are returned in the
response (`outbox[].request`), so the shape of the calls is testable
without credentials. No network call is made at all.

Turn it on only when the credentials below are in place:

```bash
wrangler deploy --config wrangler.toml --var DRY_RUN:false
```

---

## Environment

### Vars (in `wrangler.toml`)

| Var | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `"true"` | `"false"` to go live. Unset ⇒ dry run. |
| `RATE_PER_UNIT_MINOR` | `"2"` | minor units (cents) per complexity unit |
| `CURRENCY` | `"USD"` | currency of the minor units |
| `METRONOME_BASE_URL` | `https://api.metronome.com` | Metronome API host |
| `METRONOME_EVENT_TYPE` | `flatwrite_pdf_delivery` | the event type the billable metric filters on |
| `METRONOME_BILLABLE_METRIC_ID` | `""` | the billable metric that sums complexity units |
| `METRONOME_CUSTOMERS` | `"{}"` | JSON map of our customer id → Metronome customer/contract |
| `X402_NETWORK` | `eip155:8453` | CAIP-2 network (USDC on Base) |
| `X402_FACILITATOR_URL` | `https://x402.org/facilitator` | facilitator endpoint |
| `X402_RESOURCE_BASE_URL` | `https://billing.flatwrite.md` | base URL in the challenge's `resource` |
| `X402_DEPOSIT_ADDRESS` | `""` | the Stripe deposit address (`payTo`) |
| `STRIPE_CHECKOUT_SUCCESS_URL` | `""` | buyer redirect after paying; empty builds it from the request with the literal `{CHECKOUT_SESSION_ID}` template |
| `STRIPE_CHECKOUT_CANCEL_URL` | `""` | buyer redirect after cancelling; empty builds it from the request |
| `ALLOW_OPEN_API` | `""` | explicit opt-in (`"true"`) to run the protected routes without an API key; live mode otherwise fails closed with 503 |
| `ALLOW_UNSIGNED_WEBHOOKS` | `""` | explicit opt-in (`"true"`) to accept unsigned webhook fixtures into an isolated local ledger only; otherwise a missing webhook secret is a 503 |
| `PDF_RETENTION_MS` | `86400000` | delivered-PDF (and markdown) retention before the alarm purges both |

### Secrets (`wrangler secret put` — never commit)

| Secret | Used for |
|---|---|
| `API_KEY` | server-to-server key callers send in `X-Api-Key` |
| `METRONOME_API_TOKEN` | Metronome bearer token |
| `STRIPE_SECRET_KEY` | Stripe secret key (machine payments) |
| `STRIPE_WEBHOOK_SECRET` | Checkout webhook signing secret (`whsec_...`) |
| `DOWNLOAD_TOKEN_SECRET` | optional dedicated secret for signed PDF download tokens (defaults to `API_KEY`) |
| `CDP_API_KEY_ID` | Coinbase Developer Platform facilitator key id |
| `CDP_API_KEY_SECRET` | Coinbase Developer Platform facilitator secret |

---

## Metronome setup (account holders)

Metronome separates **metering** (usage events) from **rating** (the
contract and its rate card). We send exactly one usage event per
delivered project and let Metronome aggregate.

These objects must exist in your workspace before you set
`DRY_RUN=false`.

**1. Billable metric — sums complexity units.**

```bash
curl -X POST https://api.metronome.com/v1/billable-metrics/create \
  -H "Authorization: Bearer $METRONOME_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "FlatWrite complexity units",
    "aggregation_type": "SUM",
    "aggregation_key": "units",
    "event_type_filter": { "in_values": ["flatwrite_pdf_delivery"] }
  }'
```

Put the returned id in `METRONOME_BILLABLE_METRIC_ID`. The metric sums
the `units` property, which is the same complexity unit the quote was
made in — one unit price on both rails.

**2. Product — a presentation of that metric.**

```bash
curl -X POST https://api.metronome.com/v1/contract-pricing/products/create \
  -H "Authorization: Bearer $METRONOME_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "FlatWrite PDF delivery",
    "type": "usage",
    "billable_metric_id": "<BILLABLE_METRIC_ID>",
    "presentation_group_key": ["project_id"]
  }'
```

**3. Rate card — the price per complexity unit.** A rate card carries
the product with a per-unit price of `RATE_PER_UNIT_MINOR` minor units
(2 cents by default) and the currency. The rate card is what makes the
two rails agree: the x402 challenge charges the same number.

**4. No prepaid commit — one wallet, charged once.** Do **not**
attach a funded prepaid commit (or auto-recharge) to the contract:
the Stripe-funded credits ledger in this service (CustomerDO) is
the wallet that gates work and draws down at delivery, while
Metronome meters and rates the same usage event for
reporting/invoicing. A funded Metronome prepaid balance would
charge the customer twice for one delivery. Leave committed spend
at zero/unset in the dashboard; the contract exists to carry the
rate card, not a second balance.

**5. Contract per customer.**

```bash
curl -X POST https://api.metronome.com/v1/contracts/create \
  -H "Authorization: Bearer $METRONOME_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "customer_id": "<METRONOME_CUSTOMER_ID>",
    "rate_card_id": "<RATE_CARD_ID>",
    "starting_at": "2026-12-11T00:00:00.000Z"
  }'
```

**6. Customer mapping.** Usage events are matched to a customer by
Metronome customer UUID **or by ingest alias**. Set
`METRONOME_CUSTOMERS` to map our ids to theirs:

```toml
METRONOME_CUSTOMERS = '{"acct_42": {"metronomeCustomerId": "uuid-or-alias", "contractId": "uuid"}}'
```

Without a mapping, our customer id is sent as the ingest alias — which
works if you set the alias on the Metronome customer.

### The usage event we send

```json
[
  {
    "transaction_id": "evt_2f1c…",
    "timestamp": "2026-03-09T12:00:00.000Z",
    "customer_id": "acct_42",
    "event_type": "flatwrite_pdf_delivery",
    "properties": {
      "units": "6.25",
      "amount_minor": "13",
      "currency": "USD",
      "project_id": "proj_1",
      "renderer_version": "1",
      "rail": "metronome",
      "contract_id": "…"
    }
  }
]
```

`transaction_id` is the billable event id, which makes ingest idempotent:
a retried delivery cannot double-bill.

---

## Stripe Checkout credit packs (the card rail)

How a customer prepaid balance is born: buy a pack by card at Checkout,
let the webhook fund it, then every delivery draws it down through
Metronome. Packs are sold at the same rate the meter charges — at the
default 2c per complexity unit: **starter $5 = 250 units, growth
$20 = 1000 units, scale $50 = 2500 units** (`GET /checkout/packs`).

**Setup (sandbox, ~5 minutes, no dashboard objects needed):**

1. Create a Stripe account and switch to test mode; copy the test
   secret key (`sk_test_...`) into `STRIPE_SECRET_KEY`. There is no
   Product/Price to create — sessions use inline `price_data`.
2. Start the webhook forwarder and copy its signing secret:
   `stripe listen --forward-to localhost:8789/webhooks/stripe`
   prints a `whsec_...` secret. Put it in `STRIPE_WEBHOOK_SECRET`,
   then (re)start the billing service with `FLATWRITE_DRY_RUN=false`.
   Order matters: the secret exists only while `stripe listen` runs.
   Also set the local redirect targets explicitly in the billing
   service env: `STRIPE_CHECKOUT_SUCCESS_URL=http://127.0.0.1:8789/checkout/success?session_id={CHECKOUT_SESSION_ID}`
   and `STRIPE_CHECKOUT_CANCEL_URL=http://127.0.0.1:8789/checkout/cancel`
   (keep the literal `{CHECKOUT_SESSION_ID}` — Stripe substitutes it).
3. Create a session and pay it:

```bash
curl -s -X POST http://127.0.0.1:8789/checkout/credit-pack \
  -H 'Content-Type: application/json' \
  -H "X-Api-Key: $FLATWRITE_BILLING_API_KEY" \
  -d '{"customerId":"acct_demo","packId":"starter"}'
# -> open session.url in a browser, pay with 4242 4242 4242 4242
curl -s http://127.0.0.1:8789/customers/acct_demo/credits \
  -H "X-Api-Key: $FLATWRITE_BILLING_API_KEY"
# -> balanceMinor: 500, one grant keyed by the checkout session id
```

How it stays honest:

- Our `customerId` rides on the session as `client_reference_id` and
  `metadata[customer_id]`; the webhook credits that account, never
  anything the buyer typed into the page.
- The webhook handler verifies `Stripe-Signature` (HMAC-SHA256 over
  `timestamp.payload`, 5-minute tolerance) before touching the ledger.
  Bad signature → 400. Live mode with no secret configured → 503:
  an unverifiable webhook would be a free-credits endpoint.
- Funding is idempotent on the Checkout session id, because Stripe
  delivers webhooks at least once. A duplicate delivery returns
  `duplicate: true` and the balance does not move.
- Only `checkout.session.completed` with `payment_status=paid`
  funds anything; everything else is acknowledged and ignored.
- A delivery spends from the same ledger, idempotent on the billable
  event id, so the balance a judge reads at
  `GET /customers/:id/credits` is granted − spent − reserved, always,
  with `billedSoFar` (spent) and `heldMinor` (reserved) breaking out
  the two deductions — a held budget reads as held, not as spent.
- An identified account must cover its budget with that balance:
  open and budget-raise are refused with `INSUFFICIENT_CREDITS`
  (402) when the balance is below the budget (gate active whenever
  `CUSTOMER_DO` is configured; anonymous and x402 projects exempt).
  The budget is **reserved** against the balance at open and on
  every raise, settled by the delivery spend, and released on
  abandonment or expiry — the same funds cannot back two projects,
  and a spend can never take the balance negative. If the balance
  cannot be verified (the ledger lookup fails or returns garbage),
  admission is refused with a retryable 503 `CREDITS_LOOKUP_FAILED`
  — never waved through on an unverified balance.

Project ids are **owned**: restricted at open to 1–128 chars of
`[A-Za-z0-9._-]` and bound to the opening `customerId`. Re-opening
an id as a different customer, mutating it under another customer's
name, or reading its markdown without naming the owner is refused
with `409 PROJECT_OWNERSHIP_CONFLICT`. The bill is **measured at
delivery**: the service counts the delivered PDF's pages and hashes
its bytes itself and re-prices from the measured count, so pages
declared at open never set the final price; PDFs without readable
(uncompressed) page structure are rejected with 400 before any
pass, settlement or spend. A Checkout session is never created for
a wallet denominated in a different currency (`409
CURRENCY_MISMATCH` — the ledger is single-currency, so such a
session would take money the balance cannot use; sessions already
paid in a mismatched currency are recorded for audit but credit
nothing spendable and need an operator refund/manual correction).
JSON request bodies are capped at 16 MB while streaming. A crashed
open (funds reserved, project never saved) is reconciled from a
pending-open record by the alarm or the next open attempt, so the
hold cannot leak.

In `DRY_RUN` the whole loop still runs — session request captured,
webhook signature-checked whenever a secret is set (unsigned
notifications are refused unless `ALLOW_UNSIGNED_WEBHOOKS=true`
opts an isolated local fixture ledger in explicitly) — with no
network call and no money moved. Tests: `test/stripe-checkout.test.js`.

---

## Stripe x402 setup (anonymous agents)

**1. Request access and configure machine payments.** In the Stripe
Dashboard, request **Stablecoins and Crypto**, and create a **separate
payment method configuration dedicated to machine payments** (do not reuse
your card configuration).

**2. Create the deposit address.** This is the `payTo` — the address on
Base that the agent pays. Create a Stripe crypto deposit address in live
mode and keep it out of the request path. Store it in
`X402_DEPOSIT_ADDRESS`.

- Network: Base, `eip155:8453`
- USDC on Base: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`

**3. Choose a facilitator.** Mainnet settlement goes through the
Coinbase Developer Platform (CDP) facilitator — `CDP_API_KEY_ID` and
`CDP_API_KEY_SECRET`. The Worker posts the signed payment to
`{X402_FACILITATOR_URL}/settle`.

**4. The PaymentIntent is recorded in `transaction_verification` mode.**
After the facilitator settles on-chain, the transaction hash is recorded
as a Stripe PaymentIntent:

```bash
curl -X POST https://api.stripe.com/v1/payment_intents \
  -H "Authorization: Bearer $STRIPE_SECRET_KEY" \
  -H "Stripe-Version: 2026-05-27.preview" \
  -H "Idempotency-Key: <transaction_hash>" \
  -d amount=13 \
  -d currency=usd \
  -d confirm=true \
  -d "payment_method_data[type]=crypto" \
  -d "allowed_payment_method_types[]=crypto" \
  -d "payment_method_options[crypto][mode]=transaction_verification" \
  -d "payment_method_options[crypto][transaction_verification_options][network]=base" \
  -d "payment_method_options[crypto][transaction_verification_options][transaction_hash]=<transaction_hash>"
```

The transaction hash is the idempotency key, so a retried settle cannot
record the payment twice. The Worker sends exactly this request (the
`Stripe-Version` is pinned to `2026-05-27.preview`).

**5. Floors.** x402's floor is 0.01 USDC per payment, which is why
`MIN_BILLABLE_MINOR_UNITS` is one cent. Card payments are not useful at
this size — a card's floor is $0.50 — so the card rail belongs on credit
top-ups, not on per-document pricing.

### The 402 challenge

The delivery call answers `402` with the price and the payment
requirements, in the `PAYMENT-REQUIRED` header (base64 JSON) and in the
body:

```json
{
  "x402Version": 1,
  "error": "payment required",
  "accepts": [{
    "scheme": "exact",
    "network": "eip155:8453",
    "maxAmountRequired": "130000",
    "resource": "https://billing.flatwrite.md/projects/proj_1/document.pdf",
    "description": "FlatWrite PDF delivery",
    "mimeType": "application/pdf",
    "payTo": "0x…",
    "maxTimeoutSeconds": 60,
    "extra": { "name": "USDC", "version": "2", "eventId": "evt_…", "amountMinor": 13, "currency": "USD", "units": 6.25 }
  }]
}
```

`maxAmountRequired` is atomic USDC (6 decimals): 13 cents = 130000.
The agent pays, then retries the delivery with the proof in the
`PAYMENT-SIGNATURE` header. Until the payment settles, nothing is
delivered and nothing is billed.

### No SDKs, on purpose

This Worker ships with **no runtime dependencies**. The facilitator call
and the PaymentIntent call are plain HTTP. The intended production path
is the official SDKs — `@x402/core`, `@x402/evm`, `@coinbase/x402` and
`stripe@private-preview` — which give you the exact-scheme signing and
the typed PaymentIntent surface. Swap the two adapter methods for the
SDK equivalents when you add them; the surrounding flow does not change.

---

## Deploy

```bash
cd workers/flatwrite-billing

# secrets (once)
wrangler secret put API_KEY --config wrangler.toml
wrangler secret put METRONOME_API_TOKEN --config wrangler.toml
wrangler secret put STRIPE_SECRET_KEY --config wrangler.toml
wrangler secret put STRIPE_WEBHOOK_SECRET --config wrangler.toml
wrangler secret put CDP_API_KEY_ID --config wrangler.toml
wrangler secret put CDP_API_KEY_SECRET --config wrangler.toml

# create the bucket (once)
wrangler r2 bucket create flatwrite-pdfs

# deploy
wrangler deploy --config wrangler.toml
```

**Deploy from this directory, with `--config wrangler.toml`.** The repo
root has a `wrangler.jsonc` for a different Worker (the static site) that
declares `assets.directory = "public"`. When wrangler walks up and finds
a parent config it merges it, and that would try to upload the whole
`public/` tree with this Worker. The local `--config` keeps the deploy
isolated. (The extract Worker solves the same problem with a `deploy.sh`
that stashes `public/_redirects`; this Worker has no static assets, so
the `--config` flag is enough.)

Local development:

```bash
wrangler dev --config wrangler.toml
# DRY_RUN is on by default — no credentials needed, nothing is sent.
```

---

## Tests

The pure logic is tested in the repo suite:

```bash
bun test ./test/meter.test.js ./test/project.test.js
```

`test/project.test.js` also boots the Worker in DRY_RUN with a stand-in
Durable Object storage and a stand-in R2 bucket, and drives the whole
lifecycle — open, pass, deliver, abandon, alarm-expiry, and the x402
402 challenge — with no credentials and no network.

---

## What this is not

- **Not the render pipeline.** Phase 3 owns producing the PDF bytes; this
  Worker takes them (base64) and puts them in R2.
- **Not the MCP surface.** Phase 5 projects the tool schemas; this
  Worker is the HTTP surface underneath them.
- **Not a reporting store.** The Durable Object is the ledger of record.
  D1 is only worth adding if reporting queries are wanted later.
- **Not the concurrency guard.** The caps (5 open projects per caller,
  30 checks/min for accounts, 6/min for anonymous callers, a global
  concurrency ceiling returning 429) live in the Worker that fronts this
  one. The free-iteration exposure is browser concurrency, not ledger
  correctness, and the ledger cannot close it.
