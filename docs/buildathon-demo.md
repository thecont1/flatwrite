# Make it Count demo — runbook and one-pager

> **Superseded (creds.unification):** the Stripe sandbox + Metronome setup below describes the pre-unification rails. Billing now runs on the shared creds.im wallet (`flatwrite-deliver` + creds-billing); see `AGENT-PDF-CONTRACT.md` for the current contract. Kept as the historical demo record.

FlatWrite metered agent PDF. Localhost demo: Playwright render service +
billing service on the presenter's machine, MCP over stdio, Stripe
sandbox + Metronome workspace as the only remote dependencies.
Built 12 Dec 2026; live activation needs the two accounts in section A.

---

## One-pager (submission text — edit the customer line, keep the numbers)

**Track:** Micro-Transactions. Built on Stripe
Billing (Checkout credit packs); Metronome meters the usage.

**Problem.** AI agents can write and iterate a document without per-call
billing, but
the moment they need a finished, print-verified PDF — correct fonts,
repeated table headers, page numbers, a clean text layer — there is
no programmatic, pay-per-delivery way to get one. Per-call API pricing
punishes exactly the iteration that makes the output good.

**Idea.** Delightful software stays free for humans. Machines pay for
volume and the convenience of automated execution. FlatWrite's free
markdown editor stays free; an agent drives the same renderer through
MCP tools (`open_project`, `check_pdf_layout`, `render_pdf`,
`abandon_project`), iterates against a layout report (passes add small
weights, bounded by the budget), and is
charged **once, at delivery**, metered by the complexity of the
finished document — never per attempt, and never if the
project is abandoned.

**Customer (draft — winged, replace with your real segment):**
small SaaS, research and consulting teams outside India whose agents
produce client-facing PDFs — reports, proposals, invoices. The human
stays on the free editor; when their agent needs the finished PDF
delivered programmatically, it pays from prepaid credits. Why they
pay: a verified, paginated PDF with a searchable text layer is the
deliverable clients actually archive, and producing it reliably
through an agent is the job they automate first.

**Price.** 2 US cents per complexity unit (pages + weighted tables,
math, images, code blocks, passes). A short report is ~13 cents; a
long table-heavy report is tens of cents. Prepaid packs by card at
Checkout: $5 = 250 units, $20 = 1000, $50 = 2500. A per-project budget
(default $5) is a hard work limit — a pass past it is refused like a
cab when the card declines, so an agent loop can never run up a bill.

**Stripe depth.** Checkout sells the credit packs by card; the
`checkout.session.completed` webhook (HMAC-verified, idempotent on
the session id) funds the customer's ledger, visibly moving the
balance; each delivery ingests exactly one Metronome usage event
(summing complexity units, dimensional by project/engine/renderer),
which meters and rates the usage for reporting and invoicing. The
Stripe-funded credits ledger above is the one wallet that gates and
pays for work — the Metronome contract therefore carries **no**
prepaid commit (see §A step 4), or the customer would be charged
twice for one delivery. The live test-card charge is exercised at
rehearsal; until then the checkout/webhook loop is proven in
dry-run with a fixture webhook, and the webhook does visible work
in our service on the way either way.

**Why it is original.** Nobody prices agent iteration at zero and
delivery by measured complexity with a budget-as-work-limit. The
meter is a pure function of the input — same document, same price,
every machine — and the layout report, not guesswork, drives the
agent's fixes (fallback fonts, unrepeated table headers, orphaned
headings, overflow all come back as machine-readable findings).
Measured in CI (`docs/skill-eval.md`): following the skill takes
four flawed drafts from defect scores 8/32/8 to 0/0/0 at a delivery
cost within one pass weight ($0.02) of delivering them broken, and
an already-clean draft costs exactly the same either way ($0.06).

---

## A. Create the accounts (once, ~15 minutes)

### Stripe sandbox

1. Create an account at stripe.com, switch on **test mode**.
2. Copy the test secret key (`sk_test_...`) -> `STRIPE_SECRET_KEY`.
   No Product/Price objects are needed: Checkout sessions use inline
   `price_data`.
3. Install the Stripe CLI (Stripe Dashboard -> Developers -> install
   instructions; on macOS: `brew install stripe/tap/stripe`). The demo
   needs `stripe listen` to forward webhooks to localhost.

### Metronome workspace

Create a workspace, then (full API walkthrough in
`workers/flatwrite-billing/README.md`, "Metronome setup"):

1. Billable metric: SUM over `units`, event type filter
   `flatwrite_pdf_delivery` -> `METRONOME_BILLABLE_METRIC_ID`.
2. Usage product on that metric + rate card: $0.02 per unit, USD.
3. Customer for the demo (`acct_demo` is our id; set its ingest alias
   or use its UUID as `metronomeCustomerId`), linked to the Stripe
   customer from the Checkout purchase.
4. Contract on the rate card with **no prepaid commit and no
   auto-recharge**. The Stripe-funded credits ledger is the wallet
   that gates work and is drawn down at delivery; Metronome only
   meters and rates the usage for reporting/invoicing. A funded
   prepaid commit here would charge the customer twice for the
   same delivery — leave committed spend at zero/unset.
5. `METRONOME_CUSTOMERS='{"acct_demo":{"metronomeCustomerId":"<id-or-alias>","contractId":"<uuid>"}}'`

Step-by-step API/curl details: billing README, Metronome setup §1–6.

## B. Environment (presenter shell — never commit these)

```bash
export FLATWRITE_DRY_RUN=false
export STRIPE_SECRET_KEY=sk_test_...            # from A
export STRIPE_WEBHOOK_SECRET=whsec_...           # printed by stripe listen (C)
export METRONOME_API_TOKEN=...                   # from A
export METRONOME_BILLABLE_METRIC_ID=...          # from A
export METRONOME_CUSTOMERS='{"acct_demo":{"metronomeCustomerId":"...","contractId":"..."}}'
export FLATWRITE_BILLING_API_KEY=choose-a-local-key
export FLATWRITE_RENDER_API_KEY=choose-a-local-key   # MCP stdio boot requires it set
export FLATWRITE_CUSTOMER_ID=acct_demo
```

## C. Terminals (order matters)

```bash
# Terminal 1 — webhook forwarder FIRST (it prints the whsec_ secret for B)
stripe listen --forward-to localhost:8789/webhooks/stripe

# Terminal 2 — billing service (same env as B; check the banner says LIVE)
node scripts/billing-service.mjs --port 8789

# Terminal 3 — render service
node scripts/render-service.mjs --port 8788
```

The MCP stdio server defaults to render `127.0.0.1:8788` and billing
`127.0.0.1:8789`, so local wiring needs no URL overrides. Point your
agent at it with env `FLATWRITE_RENDER_API_KEY`,
`FLATWRITE_BILLING_API_KEY`, `FLATWRITE_CUSTOMER_ID=acct_demo`, e.g.:

```json
{ "mcpServers": { "flatwrite": {
  "command": "node",
  "args": ["<repo>/mcp/flatwrite-render-server/dist/index.js"],
  "env": { "FLATWRITE_RENDER_API_KEY": "...", "FLATWRITE_BILLING_API_KEY": "...", "FLATWRITE_CUSTOMER_ID": "acct_demo" }
} } }
```

(If `dist/` is stale, rebuild: `cd mcp/flatwrite-render-server && bun run build`.)

## D. Demo flow (what the judges see, in order)

1. **Price is public.** `curl http://127.0.0.1:8789/pricing` and
   `/checkout/packs` — rate, weights, packs, no credential needed.
2. **Buy credits by card.** Create a session and open its URL:
   `curl -s -X POST http://127.0.0.1:8789/checkout/credit-pack -H "X-Api-Key: $FLATWRITE_BILLING_API_KEY" -H 'Content-Type: application/json' -d '{"customerId":"acct_demo","packId":"starter"}'`
   Pay `4242 4242 4242 4242`, any future expiry/CVC.
3. **Webhook funds visibly.** Terminal 2 logs
   `[billing] POST /webhooks/stripe -> 200`; terminal 1 shows the
   event. `curl -H "X-Api-Key: $FLATWRITE_BILLING_API_KEY" http://127.0.0.1:8789/customers/acct_demo/credits`
   shows `balanceMinor: 500`, one grant.
4. **Agent iterates (not billed per call).** Through MCP: `open_project` (rate +
   estimate + budget, nothing billed) -> `check_pdf_layout` returns
   findings (fix them: switch engine, split the table, shorten) ->
   check again until clean. The running total climbs; the $5 is
   *held* (reserved against the open project) and only the spend
   moves at delivery — the credits endpoint shows the split as
   `billedSoFar` and `heldMinor`.
5. **Deliver once.** `render_pdf` bills exactly one Metronome usage
   event and returns a receipt + openable PDF link. Balance drops by
   the delivery amount; open the PDF — headers repeat, ₹ and bold
   survive, text layer is clean.
6. **Dashboards.** Stripe: the payment and customer. Metronome: the
   usage event on the contract. Invoice follows from the rating.
7. **Abandonment is free.** Open another project, abandon it, show
   the balance unchanged and no usage event.

## E. If the live rails fail on the day

Two funding paths keep the demo fundable without live checkout:

**Signature-checked live path (the real one).** Terminal 1 runs
`stripe listen --forward-to http://127.0.0.1:8789/webhooks/stripe`
first, and only while it runs prints the `whsec_...` secret. With
that secret in `STRIPE_WEBHOOK_SECRET`, `FLATWRITE_BILLING_API_KEY`
set, `FLATWRITE_DRY_RUN=false`, and the redirect URLs from section B,
restart the billing service: `/health` must show
`"checkout":"live"`, and a paid session funds only when its
`metadata.pack_id` is a configured pack whose price equals
`amount_total`. Missing-secret live mode refuses webhooks with 503;
unsigned notifications are refused in every mode unless
`FLATWRITE_ALLOW_UNSIGNED_WEBHOOKS=true` explicitly opts the local
fixture ledger in.

**No-live-checkout path (same loop, no Stripe account).** Restart
terminal 2 with `FLATWRITE_DRY_RUN=true` and
`FLATWRITE_ALLOW_UNSIGNED_WEBHOOKS=true` (isolated local ledger
only — never a persistent one). Dry-run checkout sessions are
captured, not payable, so fund `acct_demo` with one fixture webhook
instead of a browser payment:

```
curl -s -X POST http://127.0.0.1:8789/webhooks/stripe \
  -H 'Content-Type: application/json' \
  -d '{"id":"evt_demo","type":"checkout.session.completed","created":1760000000,"data":{"object":{"id":"cs_demo_1","payment_status":"paid","amount_total":500,"currency":"usd","client_reference_id":"acct_demo","payment_intent":"pi_demo","customer":"cus_demo","metadata":{"customer_id":"acct_demo","pack_id":"starter"}}}}'
```

That credits 500 (the starter pack price the webhook validates
against). Narrate step 2 from the recorded live run / screenshots
taken during rehearsal — record one full live run the day before;
it is the fallback and the video.

Steps 4–5 are identical on both paths **only once `acct_demo` is
funded**: they require a verified balance at or above the project
budget ($2.00 by default; the MCP tools clamp an unset budget down
to the available balance). Check with
`curl -H "X-Api-Key: $FLATWRITE_BILLING_API_KEY" http://127.0.0.1:8789/customers/acct_demo/credits`
before step 4 — an unfunded account's `open_project` is refused
with 402 `INSUFFICIENT_CREDITS`, and delivery spends against the
reservation taken at open.

## F. Verified state (12 Dec 2026)

- `bun run test` (i.e. `bun test --timeout 30000 ./test/*.test.js`)
  -> 726 pass, 0 fail (dry-run; no network money movement).
  Render-heavy tests drive real Playwright layouts. Bun 1.4.4
  ignores the `[test]` timeout in `bunfig.toml` (verified — tests
  still timed out at 5s with it present), so the 30s budget lives in
  the `--timeout` flag in the test scripts and CI, and per-test
  timeouts in the render-heavy files (`agent-pdf-flow`, `skill-eval`):
  the bare `bun test ./test/*.test.js` also passes (726, verified).
- Skill eval (`docs/skill-eval.md`, `test/skill-eval.test.js`):
  naive vs skill-loop scores 8/32/8/1 -> 0/0/0/1 in CI.
- `bunx playwright test test/e2e/pdf-pipeline.spec.js` -> 6 passed
  (pagination fixture, embedded-font gate, lint CI gate both ways).
- CI (`.github/workflows/ci.yml`) runs the unit suite and the e2e
  pipeline spec on every push/PR — first green run on GitHub is the
  proof; locally both are green as above.
- Real-HTTP smoke of `scripts/billing-service.mjs`: health, packs,
  dry-run checkout, webhook funding (balance 500), credits read-back
  with `billedSoFar`/`heldMinor`, second project opens after the
  first delivers (follow-ups F1/F2 repro), `[billing]` log lines —
  all 200. Live mode without `METRONOME_API_TOKEN` refuses to start.
- Live mode (sandbox + Metronome) not yet exercised: accounts in
  section A are the remaining setup, and the pasted `sk_test_…` key
  should be rotated before any of it (it lives in a chat transcript,
  not in this repo). First live check after A+B+C:
  `curl http://127.0.0.1:8789/health` must show `"checkout":"live"`.
