# flatwrite-deliver Worker

The metered PDF **delivery** service for the FlatWrite agent API. It owns
the project ledger — open, iterate, deliver, abandon — and settles every
delivery on the **shared creds.im prepaid wallet**. There is no Stripe, no
Metronome, no x402 and no per-service balance here: funding, keys and the
rate card all live in [creds-billing](https://billing.creds.im).

## The model, in one page

A **project** is one document, from the moment an agent opens it until it
takes the PDF (or walks away). Iteration is free; the meter runs the whole
time.

- **Rate** — a deterministic price per *complexity unit*, snapshotted from
  the creds-billing rate card (`flatwrite.pdf_delivery`) when the project
  opens. The same document always costs the same per unit.
- **Estimate** — what the document alone costs today. Not binding: passes
  re-price it and every pass adds to the meter.
- **Budget** — the work limit, a customer-side cap in micro-USD. A pass
  that would exceed it is refused (`BUDGET_EXCEEDED`); the caller raises
  the budget or delivers what it has.
- **Delivery** — the ONLY billable moment. `authorize` reserves the
  estimate on the caller's wallet, the PDF bytes are rendered and stored
  in R2, then `commit` settles the actual quantity. Any failure releases
  the reservation — nothing is charged for undelivered work.
- **Abandon / expire** — the pending ledger is voided, no billable event
  is produced, and nothing is charged. The absorbed work is bounded by
  the budget.

Projects live in one Durable Object per project id (`PROJECT_DO`), so
there is exactly one writer for a project's ledger.

## Endpoints

All routes are on `flatwrite.creds.im` and require a creds.im key —
`Authorization: Bearer creds_live_…` or `X-Api-Key: creds_live_…`.
`identify()` binds each project to the key's account; ownership conflicts
answer `409 PROJECT_OWNERSHIP_CONFLICT`.

| Route | What it does |
| --- | --- |
| `POST /v1/projects` | Open a project → rate + estimate + budget (free) |
| `POST /v1/projects/:id/passes` | Record an iteration pass → running total (free) |
| `POST /v1/projects/:id/budget` | Raise the budget (free) |
| `POST /v1/projects/:id/deliver` | Deliver the PDF → the one billable event |
| `POST /v1/projects/:id/abandon` | Abandon → nothing charged (free) |
| `POST /v1/projects/:id/estimate` | Price a document without opening (free) |
| `GET /v1/projects/:id` | Status; `?include=markdown` returns the document (owner only) |
| `GET /v1/projects/:id/document.pdf` | The delivered artifact — signed download token or owner creds key |

A delivery charges `flatwrite.pdf_delivery` × complexity units, committed
at the same quantity the reservation estimated. Reservations live ~10
minutes on the billing side, so holds are taken and settled inside the
delivery request — never held for the project's 24 h lifetime.

## Money flow

```
caller creds_live_ key
   │  identify()                      → accountId (ownership)
   │  quote('flatwrite','pdf_delivery',units) → micros (estimates)
   ▼
BILLING service binding (creds-billing / BillingRPC)
   authorize(key, {op, quantity: units})  → reservationId   (admit)
   … render + store PDF in R2 …
   commit(reservationId, accountId, {op, quantity: units}) → chargedMicros
   release(reservationId, accountId)      → on any failure (finally)
```

Billing failures map onto the API's error vocabulary: `401
UNAUTHORIZED`, `403 FORBIDDEN`, `402 INSUFFICIENT_CREDITS` (with
`available_micros` and a top-up pointer to https://billing.creds.im),
`503 BILLING_UNAVAILABLE` — fail closed.

## Environment

### Vars (`wrangler.toml`)

| Var | Meaning |
| --- | --- |
| `CURRENCY` | Display currency for quotes (default `USD`) |

### Bindings

| Binding | Kind | Purpose |
| --- | --- | --- |
| `PROJECT_DO` | Durable Object (`ProjectDO`) | One project ledger per id |
| `PDF_BUCKET` | R2 (`flatwrite-pdfs`) | Delivered PDF bytes, short retention |
| `BILLING` | Service (`creds-billing`, entrypoint `BillingRPC`) | The shared wallet |

### Secrets (`wrangler secret put` — never commit)

| Secret | Purpose |
| --- | --- |
| `DOWNLOAD_TOKEN_SECRET` | Optional; signs the expiring token baked into delivered-PDF URLs (falls back to `API_KEY`) |

## Deploy

```sh
# from this directory, with --config wrangler.toml (see NOTE below)
wrangler deploy --config wrangler.toml
```

The route `flatwrite.creds.im/v1/projects*` is declared in `wrangler.toml`;
the `creds.im` zone must already route the hostname (it does — the other
flatwrite workers share it).

Before the first delivery, provision `DOWNLOAD_TOKEN_SECRET`
(`wrangler secret put DOWNLOAD_TOKEN_SECRET`) if buyers should open
delivered PDFs in a browser without a creds key: the delivery response's
`url` then carries a 15-minute signed `token`/`expires` pair. Without it
the artifact URL stays key-gated (the `API_KEY` secret signs instead).

## Tests

`bun run test` at the repo root covers the project state machine, the DO
ledger and the creds-key billing paths. The scripted local integration
(`scripts/creds-integration.mjs`) runs creds-billing + this worker
together under `wrangler dev --local`.

## What this is not

- Not a billing system — pricing lives only in creds-billing's rate card.
- Not the renderer — `/v1/render*` on the same host turns markdown into
  HTML; the PDF bytes arrive in the `deliver` call already rendered.
- Not the human app's backend — `flatwrite.md` keeps its own operator
  surface; this worker is the agent-facing metered path.
