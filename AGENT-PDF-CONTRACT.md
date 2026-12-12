# Agent PDF contract

**Status:** v1, agreed 11 December 2026. Implements Phase 0 of `PLAN-agent-pdf.md`.
This file is the source of truth for tool behaviour. The skill, the MCP surfaces and the billing worker all conform to it.

---

## 1. Terminology

| Term | Meaning |
|---|---|
| **Project** | One document being worked on. Owns the markdown, the style, the pass history, the running total and the budget. |
| **Pass** | One layout attempt: a content pass (markdown or content changed) or a style pass (typography or geometry changed). |
| **Estimate** | What the document alone costs today. Not binding — a content pass re-prices it, and every pass adds to the meter. |
| **Budget** | How much work a project may consume before it stops. The work limit, not a price. |
| **Delivery** | The moment PDF bytes are handed to the caller. The only billable event. |
| **Report** | The layout report describing where blocks landed. Free. |
| **Abandonment** | Explicit abandon, or TTL expiry. Voids the project. Charges nothing. |
| **Credit pack** | A prepaid top-up sold by card (Stripe Checkout): starter $5.00 / 500, growth $20.00 / 2000, scale $50.00 / 5000 minor units, or a custom amount at or above the $0.50 card floor. Packs are sold at the same unit rate the meter charges. |
| **Wallet** | The per-customer prepaid credits ledger (grants − spends − reservations). Funded only by the Checkout webhook; drawn down once per delivery. |
| **Reservation** | The budget held against the wallet at open/raise, settled by the delivery spend, released on abandonment/expiry. |
| **Download token** | Short-lived HMAC (15 min) authorising the delivered-PDF URL in a browser, which carries no API key. |

Two rules everything else follows from:

1. **Nothing is charged until the PDF leaves the building.**
2. **Iteration is not billed per attempt.** Completed passes add their small defined weights to the metered total, and a pass past the budget is refused; delivery bills the metered total once. Abandonment and expiry void the pending total entirely, so walking away costs nothing.

3. **A settled payment pins its revision.** Once an x402 payment has settled, the project can only complete that revision: abandonment and expiry are refused or deferred while it is unresolved, and repricing at delivery is refused. The budget of an identified account is reserved against its prepaid balance at open and on every raise, settled by the delivery spend, and released on abandonment or expiry. The bill itself is **measured from the delivered bytes**: at delivery the service decodes the PDF, counts its pages and hashes its bytes server-side, and re-prices from the measured count. Pages declared at open are an estimate for budgeting; they never set the final price. A PDF whose page structure is not readable is rejected before any pass is recorded or payment settles — supported deliveries expose their page dicts uncompressed, as every pipeline-rendered PDF does.

---

## 2. Tools

Four operations. Free operations return a report and never any part of the PDF.

### `open_project`

**Input**

```ts
{
  markdown: string,              // required, non-empty
  budget?: number,               // the work limit, in minor units
  style?: {                      // optional; same fields as render_markdown
    fontFamily?, fontSize?, fontWeight?, lineHeight?,
    docEngine?, pageSize?, orientation?, marginsLR?, marginsTB?, footer?
  }
}
```

**Output**

```ts
{
  ok: true,
  projectId: string,
  rate: { perUnit: number, currency: "usd" },
  estimate: {
    units: number,               // complexity units
    amount: number,              // minor units (cents)
    currency: "usd",
    breakdown: { pages, tableRows, mathExpressions, images, codeBlocks, stylePasses, contentPasses },
    formula: string
  },
  budget: {
    units: number | null,        // null when the rate is zero
    amount: number,              // minor units
    currency: "usd",
    formatted: string
  },
  pageCountSource: "paginated" | "estimated",
  expiresAt: string,             // ISO 8601
  warnings: string[]
}
```

Opens a project and starts the meter. **There is no price to quote.** Nobody can know how much work the user will ask for once the agent starts changing things — the total depends on the route, and the route is not knowable in advance. What is deterministic is the *rate*: the same document always costs the same per unit.

So the response carries three numbers, none of them a promise about the total: the **rate**, an **estimate** of what the document alone costs (a cab shows an estimate too, and it is not binding), and the **budget** — how much work this project may consume before it stops. **Free.** Gated: an account caller must have a verified available balance covering the budget (or a payment method on file); the default budget is $2.00 — below the smallest $5 credit pack, so a funded account can open project after project as holds settle and release (the MCP tools also clamp an unset budget down to the caller's available balance). The budget is reserved against that balance at open and on every raise, settled by the delivery spend, and released on abandonment or expiry — the same funds cannot back two projects. If the balance cannot be verified (the credits lookup fails), admission is refused with a retryable 503 `CREDITS_LOOKUP_FAILED`, never waved through. An anonymous caller is admitted without a wallet balance; on the x402 rail it settles in USDC at delivery instead.

### `check_pdf_layout`

**Input**

```ts
{
  projectId: string,             // required
  markdown?: string,             // content pass
  budget?: number,               // raise the work limit to this many minor units
  style?: { ... }                // style pass
}
```

**Output**

```ts
{
  ok: true,
  projectId: string,
  report: LayoutReport,
  findings: LintFinding[],
  runningTotal: { units, amount, currency },
  passCount: number,
  budget: { units, amount, currency, formatted },
  billed: false
}
```

Lays the document out and reports. **Free.** Never returns page images, HTML, or anything a human could use in place of the PDF.

The meter keeps running. If a pass would take the running total past the budget, the pass is **refused** with `BUDGET_EXCEEDED` — the way a cab stops when the card declines. There is no mid-ride renegotiation: the caller raises the budget (by passing a higher `budget` on this call) or delivers what it has.

### `render_pdf`

**Input**

```ts
{
  projectId: string,
  markdown?: string,             // optional final content pass
  style?: { ... },
  filename?: string              // suggested name; ignored by billing — the artifact is always <projectId>.pdf
}
```

**Output**

```ts
{
  ok: true,
  projectId: string,
  artifact: {
    url: string,                 // signed download-token URL, 15-minute TTL
    sha256: string,
    bytes: number,
    pages: number
  },
  report: LayoutReport,
  findings: LintFinding[],
  receipt: {
    eventId: string,             // projectId + renderer version
    amount: number,
    currency: "usd",
    formatted: string,
    billingPending: boolean,     // true when the Metronome usage event is not yet ingested
    rail: "meter" | "x402"
  }
}
```

The only billable call. For account callers: one Metronome usage event (metering/rating for reporting) and one drawdown from the wallet — the credits ledger is the money (see §5); Metronome carries no prepaid commit. When the usage event has not been ingested yet the receipt says so (`billingPending: true`) rather than presenting the amount as charged. For anonymous callers: the first response is HTTP 402 carrying the price; the caller pays USDC on Base and retries with the payment authorisation, and receives the PDF on the retry. A project that is never delivered charges nothing on either rail.

Style supplied at `open_project` and on each pass is stored on the project and merged; check and delivery render with the effective style (stored merged with any per-call overrides), so the billed PDF is the document that was checked. Delivery is bound to its revision: replacement markdown, or a changed style supplied at delivery, is metered as a pass (and budget-checked) before pricing — identical content and style add no pass.

If an attempt settles an x402 payment and then fails before the PDF is stored, the payment pins the project to that revision and amount: abandoning it is refused (409 `PAYMENT_UNRESOLVED`), expiry is deferred, and a retry must deliver the same revision to complete — settlement is reused from the checkpoint, never taken twice. Compensation for a pinned payment, if ever wanted, is an operator action outside this state machine.

### `abandon_project`

**Input:** `{ projectId: string }`
**Output:** `{ ok: true, projectId, voided: true, charged: false }`

Free. Explicit abandonment. TTL expiry is treated identically and happens without a call.

---

## 3. The meter

```
units = pages
      + TABLE_ROW     × tableRows
      + MATH          × mathExpressions
      + IMAGE         × images
      + CODE_BLOCK    × codeBlocks
      + STYLE_PASS    × stylePasses
      + CONTENT_PASS  × contentPasses

amount = round(units × ratePerUnit)     // minor units
```

- **Deterministic.** Same input, same units, same amount. No wall-clock, no browser time, no machine-dependent input ever enters the computation.
- **The rate is deterministic; the total is not.** The same document always costs the same per unit, so the price of any given piece of work is predictable. The total depends on how much the user asks for, which nobody can know in advance — so it is metered, not quoted. An estimate is shown at open and is not binding.
- **The page count is the paginated count.** The `pages` term in the estimate must be the number of pages the document actually lays out to, measured by pagination. A heuristic word-count estimate is a fallback for a pre-pagination preview only, and any estimate computed from one must say so with `pageCountSource: "estimated"`.
- **The budget is a work limit, not a price.** It bounds how much work a project may consume; the bill is the metered total at delivery, which can never exceed it. A pass that would take the running total past the budget is refused, and the caller raises the budget or delivers what it has.
- **A content pass re-prices the document.** If a content pass changes the markdown, the document's complexity is measured again from the new text and the running total moves with it — so a document that grows from six pages to sixty during iteration costs what it now is, not what it was when the project opened. A style pass changes the typography, not the content, so it never re-prices the content — but its layout is authoritative for the page term: a style pass measured at a new paginated page count updates that term, or delivery would bill for pages nobody laid out. The running total is always derived from the current document plus the passes taken, never accumulated in place, so a re-price cannot leave a stale residue behind.
- **Explainable.** `breakdown` must sum to `units` and is returned in every response, so an agent can always answer "why does this cost what it costs".
- **Weights live in one place** (`core/meter.js`) and are calibrated offline against measured browser time over a fixture corpus. Browser seconds are an input to calibration, never to a bill.
- **One unit price on both rails.** Account holders and anonymous agents pay the same per unit. Credits are sold in packs at the same unit rate the meter charges (see §5); there is no auto-recharge in this model, and the Metronome contract carries no prepaid commit — the wallet is the only balance.
- **Rate per unit** is set per deployment. The default until calibrated is expressed in minor units per unit.

---

## 4. Project lifecycle

```
            openProject
                 │
                 ▼
               OPEN ──────────────────────────────┐
                 │                                │
   recordPass ───┤  (free; refused past budget) │
                 │                                │
   deliverProject│                                │ abandonProject / expireProject
                 ▼                                ▼
            DELIVERED                          ABANDONED / EXPIRED
            (billable)                         (void, not billable)
```

- `expiresAt` is set at open (default 24 hours). Expiry is abandonment: the pending ledger is voided, no billable event is produced, and any stored bytes are deleted.
- Illegal transitions throw. A delivered or abandoned project cannot be reopened; further work means a new project.
- `eventId` is derived from `projectId` plus the renderer version, so re-delivering the same project cannot double-bill.
- Pending usage is never sent to Metronome. The project ledger is the source of truth; Metronome sees exactly one usage event per delivered project.

---

## 5. Billing — two ledgers, one wallet

There are two ledgers and **one** of them holds money. Keeping them straight is the whole design:

**The wallet (the money).** A per-customer prepaid credits ledger owned by this service, keyed by *our* customer id (`customerId`, e.g. `acct_demo`). It is funded only by the Stripe Checkout webhook and drawn down exactly once per delivery. In a deployment with a Metronome customer mapping, our id is translated to the Metronome customer id for ingest; the wallet is always keyed by ours.

- **Packs.** Starter $5.00 (500 minor units = 250 complexity units at the default rate), growth $20.00 (2000), scale $50.00 (5000), or a custom amount of at least $0.50 (the card floor). Packs sell at the same unit rate the meter charges — $5 buys exactly $5 of metered work.
- **Checkout.** `GET /checkout/packs` (open pricing information) lists the catalogue. `POST /checkout/credit-pack` (authenticated) creates a Checkout Session with inline `price_data`, `client_reference_id` and `metadata.customer_id`/`pack_id` stamped server-side — the webhook never trusts buyer-typed identity. Buyers land on `/checkout/success?session_id=…` (neutral "confirming" copy; it asserts no payment) or `/checkout/cancel`.
- **Webhook.** `POST /webhooks/stripe` verifies the Stripe HMAC signature over `${timestamp}.${rawBody}` (5-minute tolerance, timing-safe compare; live mode without a secret is a 503, unsigned posts fund only under the explicit isolated-fixture opt-in). Only `checkout.session.completed` with `payment_status: "paid"` funds, idempotently on the Checkout session id. A validly signed session **funds nothing** when its `metadata.pack_id` is not a configured pack, or when `amount_total` does not equal that pack's price (custom-amount sessions are bounded by the card floor instead). Anything else is acknowledged and ignored.
- **Arithmetic.** `balanceMinor = grantedMinor − spentMinor − reservedMinor`, single-currency (foreign-currency entries are recorded for audit but never summed into the balance). The spend is idempotent on the billable event id. `GET /customers/:id/credits` (authenticated) returns the grants, spends, active reservations, and the narration split `billedSoFar` / `heldMinor`.
- **Reservations.** A project's budget is reserved at open and adjusted on raise, settled by the delivery spend, and released on abandonment or expiry. Admission requires a *verified* balance covering the reservation: shortfall is `INSUFFICIENT_CREDITS` (402), an unverifiable lookup is retryable `CREDITS_LOOKUP_FAILED` (503). A spend can never take the balance negative.

**Metronome (metering and rating, not money).** One billable metric whose unit is a complexity unit, with dimensional properties (pages, blocks, passes, engine, renderer version). The rate card prices the unit; the service ingests exactly one usage event per delivered project (idempotent on the event id, replayed from the outbox with a 12-attempt dead-letter cap). **The contract carries no prepaid commit and no auto-recharge**: a funded Metronome balance would charge the customer twice for one delivery, because the wallet above is already the payment. Metronome's job is the rating/reporting record of work done. When an event cannot be ingested (e.g. live mode without a token — which the local service now refuses to start in), delivery still completes but the receipt is marked `billingPending: true`, and permanent configuration errors dead-letter immediately instead of retrying forever.

**Stripe x402 (anonymous agents).** The delivery call returns HTTP 402 with a challenge carrying the exact price. The agent pays USDC on Base, the facilitator settles, Stripe records a PaymentIntent in `transaction_verification` mode, and the retry delivers the PDF. Requires the Stablecoins payment method configuration dedicated to machine payments. When the rail is unconfigured (no deposit address in live mode) the delivery is refused with a typed 503 `NOT_CONFIGURED` rather than an unpayable challenge, and `/pricing`/`/health` simply do not advertise the rail.

**Both rails settle to the same price.** x402's 0.01 USDC floor suits per-unit pricing; the card rail has a 0.50 floor and is therefore for credit top-ups only, not for individual deliveries.

**Download tokens.** The delivered PDF is served from `GET /projects/:id/document.pdf` behind either the API key or a signed token (`?token=…&expires=…`): HMAC-SHA256 over `${projectId}.${expires}`, 15-minute TTL, constant-time compare, signed with `DOWNLOAD_TOKEN_SECRET` (falling back to the API key). A browser opening the receipt link sends no API key, so the token is what makes the purchased artifact openable. The stored artifact metadata — SHA-256 and page count — is measured over the delivered bytes at delivery time, never copied from the delivery request. Project ids are restricted at open to 1–128 chars of `[A-Za-z0-9._-]` and are **owned**: bound to the opening `customerId`, re-openable only by that customer (`409 PROJECT_OWNERSHIP_CONFLICT`), and their markdown is served only to a caller naming the owner. The document route emits the filename as RFC 5987 (`filename` ASCII fallback + `filename*`), so even a legacy id outside the charset cannot break the header. The one shared API key remains the trust domain (see §8): `customerId` is tenancy binding, not authentication.

**The showcase runs on cards.** The x402 rail stays in the code and works, but it is not the demonstration path: the card rail is the one an ordinary account holder uses, it is what the wallet is topped up with, and it is the only rail that needs no non-card payment method configuration. Everything about the pricing — the wallet, the drawdown, the budget, the abandonment — is identical on both rails, so the card rail demonstrates the whole model.

---

## 6. Layout report and lint codes

The report is the product of the layout pass, and it is what lets an agent fix pagination instead of guessing.

```ts
interface LayoutReport {
  pages: Array<{
    index: number,
    blocks: Array<{ type, text, headingLevel?, fontIssues?: string[] }>,
    whitespaceRatio: number,
    overflow: boolean
  }>,
  splitBlocks: number[],
  orphanedHeadings: number[],
  tableContinuations: Array<{ tableIndex: number, page: number, headerRepeated: boolean }>
}

interface LintFinding {
  code: string,       // one of the codes below
  severity: "error" | "warning" | "info",
  page?: number,
  blockIndex?: number,
  message: string,
  fix?: string        // an actionable instruction for the agent
}
```

| Code | Severity | Meaning |
|---|---|---|
| `FALLBACK_FONT` | error | Text is set in a face outside the bundled family — a bold or italic the inventory does not ship. |
| `WEIGHT_NOT_COVERED` | warning | No bundled face covers the requested weight, so the closest bundled face is substituted. A mismatch, not evidence of a system fallback. |
| `FONT_COVERAGE_UNVERIFIED` | warning | Coverage could not be verified for this run (the engine renames fonts in its viewer DOM). Neither a pass nor a failure; the embedded-fonts gate is the backstop. |
| `GLYPH_UNCOVERED` | error | A character (typically ₹) is outside the bundled unicode coverage, so the browser substitutes another font. |
| `SPLIT_PARAGRAPH` | warning | A paragraph spans a page boundary. |
| `ORPHANED_HEADING` | warning | A heading is the last block on a page. |
| `TABLE_HEADER_NOT_REPEATED` | warning | A table continues onto a new page without its header row repeating. |
| `OVERFLOW` | error | Content extends beyond the page content box. |
| `EXCESS_WHITESPACE` | info | A page ends early because the next block would not fit. |

`FALLBACK_FONT` and `GLYPH_UNCOVERED` are errors because they mean the delivered document is not the document that was designed. The rest are advisory and actionable.

---

## 7. Errors

The existing envelope is preserved: `{ ok: false, error: { code, message, retryable } }`.

| Code | Status | Retryable | Meaning |
|---|---:|---|---|
| `INVALID_INPUT` | 400 | no | A required argument is missing or empty (including empty markdown). |
| `INVALID_SIGNATURE` | 400 | no | The webhook signature did not verify (or is stale). |
| `UNAUTHORIZED` | 401 | no | Missing or wrong API key. Fix the credential; do not retry as-is. |
| `MISSING_CUSTOMER_ID` | 422 | no | A paid Checkout session carried no customer id. |
| `NOT_FOUND` | 404 | no | Unknown project or customer. |
| `ILLEGAL_TRANSITION` | 409 | no | The action does not apply to the project's current state (for example delivering a delivered or abandoned project). |
| `PROJECT_OWNERSHIP_CONFLICT` | 409 | no | The project id is already bound to a different customer (re-open, mutation or markdown read naming another owner). |
| `PAYMENT_UNRESOLVED` | 409 | no | A settled x402 payment pins the project to its revision; deliver that revision instead of abandoning or repricing. |
| `PROJECT_EXPIRED` | 410 | no | The project has expired. |
| `BUDGET_EXCEEDED` | 402 | yes | A pass would take the running total past the budget. Raise the budget or deliver. |
| `INSUFFICIENT_CREDITS` | 402 | yes | The verified available balance cannot cover the budget/reservation. Fund the wallet (`POST /checkout/credit-pack`) or lower the budget. |
| `CURRENCY_MISMATCH` | 409 | no | The customer's existing wallet is denominated in a different currency than this deployment; a new Checkout session in the deployment currency would credit nothing spendable, so none is created. |
| `PAYMENT_REQUIRED` | 402 | yes | An x402 challenge is attached. Pay it and retry delivery with the authorisation. |
| `PAYMENT_FAILED` | 402 | yes | x402 settlement was refused by the facilitator (or carried no transaction id). |
| `NOT_CONFIGURED` | 503 | yes | A required configuration is absent (PDF bucket, x402 deposit address, …). |
| `WEBHOOK_NOT_CONFIGURED` | 503 | yes | Live mode without `STRIPE_WEBHOOK_SECRET`: webhooks are refused, never trusted unsigned. |
| `CUSTOMER_DO_NOT_CONFIGURED` | 503 | yes | The credits ledger binding is absent. |
| `CREDITS_LOOKUP_FAILED` | 503 | yes | The prepaid balance could not be verified; admission was refused rather than waved through. Retry. |
| `SERVICE_UNAVAILABLE` | 503 | yes | An upstream service (render/billing) could not be reached (MCP surfaces). |
| `INTERNAL_ERROR` | 500 | maybe | Unexpected server error. |
| `RENDER_FAILED` | 500 | maybe | The renderer could not produce the layout/PDF (MCP surfaces). Not billed. |
| `ACCOUNT_REQUIRED` | — | no | The hosted MCP caller authenticated with a browser token, which may not reach the metered tools (MCP surfaces). |
| `PROJECT_OPEN_FAILED` / `PASS_FAILED` / `BUDGET_FAILED` / `DELIVERY_FAILED` / `ABANDON_FAILED` | mirrors billing | mirrors billing | MCP wrapper codes: the status and retryability are those of the underlying billing response, whose code is preserved in the structured error when present. |

Codes that used to appear here but are **not emitted** by any surface today (`TOO_MANY_PAGES`, `RATE_LIMITED`, `UNSUPPORTED_ENGINE`, `INVALID_MARKDOWN`, `GLYPH_UNSUPPORTED`) have been removed; see §9 for the caps that do not exist yet. Glyph problems surface as lint findings (`GLYPH_UNCOVERED`), not error codes.

---

## 8. Auth matrix

| Surface | `render_pdf` | `check_pdf_layout` | `open_project` |
|---|---|---|---|
| Account API key (wallet account) | allowed | allowed | allowed |
| x402 payment authorisation | allowed on the delivery call | allowed | allowed |
| `X-Mcp-Token` (60-second, origin-minted) | **not allowed** | not allowed | not allowed |
| Browser session via WebMCP | not allowed | not allowed | not allowed |

The browser tier stays free, and the free HTML render stays free. The paid product is the finished, verified PDF.

---

## 9. Caps — what is actually enforced

| Limit | Value | Enforced |
|---|---:|---|
| Default budget per project (minor units) | 200 | yes — below the smallest $5 pack, so funded accounts can always open again |
| Budget overridable per project | yes | yes — caller-set, MCP-clamped to the available balance when unset |
| Project TTL | 24 h | yes — alarm-driven expiry (deferred only while an x402 payment is pinned) |
| Delivered-PDF retention | 24 h (configurable) | yes — alarm purge of bytes and markdown; the billing record remains |
| Download-token TTL | 15 min | yes |
| Outbox retries per entry | 12 attempts, backoff ≤ 15 min | yes — then dead-lettered (`failed`), permanent config errors immediately |
| Wallet admission | verified balance ≥ reservation | yes — 402 shortfall / 503 unverifiable |

**Not implemented (do not rely on these).** There is currently **no** per-caller rate limiting (no checks-per-minute cap, no open-projects-per-caller cap, no global concurrency ceiling) and **no** page-count cap. They are planned — the exposure is an agent looping previews or opening projects without bound — but until they exist, the only protections between the service and that behaviour are the budget, the TTL, the reservation gate, and per-project serialized mutations above. Callers must self-limit; operators must watch concurrency by hand.

---

## 10. Determinism and versioning

- The renderer version string is part of `eventId` and part of every report. Changing the renderer changes the version, which changes the identity of a delivery.
- Identical input, style and renderer version must produce identical PDF bytes. This is what makes the idempotency guarantee real, and it is why the engines are version-pinned.
- Delivered bytes are held in object storage with a short TTL and served from a signed download-token URL (§5). The PDF is never returned inline in a tool result.
- **Renderer network policy.** The server renderer fetches public `http(s)` resources a document references (that is how remote images embed), and nothing else: `file:` and every other scheme are aborted at the browser layer, as are loopback/private/link-local IP-literal destinations (including `localhost` and cloud metadata addresses), so a document can never read host files or call the render host's own internal endpoints into its PDF. **Residual:** DNS names resolving to private addresses and redirects are NOT pinned by the in-process check — strict deployments must enforce egress filtering outside the renderer (block private destinations on every hop) and expose nothing sensitive on its loopback.

---

## 11. The markdown vocabulary

Three pagination primitives exist in the markdown source. They are the agent's only layout controls, and all three are ignored outside paginated output.

| Syntax | Meaning |
|---|---|
| `<fw-break lines="N" />` | Insert N line-heights of space. N is clamped to 0–24. Depends on the exact content above it, so a single added word invalidates it — use it only as a last resort. |
| `<fw-pagebreak />` | Hard break: the next content starts on a new page. Self-closing, no attributes. |
| `<!-- fw-cols: 14,56,30 -->` | Column widths for the table immediately below, as percentages. Values are relative and normalised to 100. A malformed value, a non-positive number, or a count that does not match the table's columns is ignored silently and the table keeps its default layout. |

**The engine caveat that matters.** The Paged.js engine does not repeat table header rows on continuation pages; Vivliostyle does. When a document contains a table and the active engine is `pagedjs`, the render returns a `table_header_repeat_unsupported` warning. The agent's options are to switch to `vivliostyle` or to split the table so that each chunk carries its own header row.

## 12. Glyph coverage

Eight families are bundled, each with a roman face, an italic face where the upstream project has one, and currency faces for the codepoints the family actually carries.

The rupee sign (U+20B9) is covered for **every** family. Three families — Lora, Lato and JetBrains Mono — have no rupee upstream, and no subsetting can add a glyph the source does not have, so they borrow it from a shared one-glyph face (a serif cut for Lora, a sans cut for the others). The result is that a rupee renders identically on every machine, which is the property that matters.

Scripts outside the bundled coverage — Indic languages, most CJK, most emoji — are **not** covered. A document that needs them is reported with a `GLYPH_UNCOVERED` finding rather than silently rendered with a substituted font. The agent's response is to tell the user, not to deliver the document.

## 13. What the skill may rely on

- The free operations return a report good enough to act on; a second guess is never needed.
- The report's findings carry a `fix` string, so the loop is "read finding, apply fix, check again".
- Iteration is not billed per attempt — passes add small weights to the metered total, bounded by the budget — so the correct behaviour is to iterate until the findings are clean, then deliver once.
- Abandoning is free, so a caller that decides not to proceed simply stops; there is no cost to walk away.
- The meter runs and the budget bounds it. A response always carries the running total and the budget, so the caller can see where it stands.
- Walking away is free, and the work an abandoned project consumed is absorbed within its budget.
