# Agent PDF contract

**Status:** v1, agreed 11 December 2026; billing unified onto the shared
creds.im wallet (creds-unification, December 2026). Implements Phase 0 of
`PLAN-agent-pdf.md`.
This file is the source of truth for tool behaviour. The skill, the MCP surfaces and the deliver worker all conform to it.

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
| **creds.im account** | A prepaid wallet account at <https://billing.creds.im>, identified by a `creds_live_…` API key. One wallet is shared by every creds.im service; top-ups are Stripe Checkout packs bought there. |
| **Wallet** | The shared creds.im prepaid credits ledger (integer micro-USD: grants − spends − holds). Funded by the billing service's Stripe webhook; drawn down once per delivery. |
| **Hold** | The delivery-time reservation the wallet takes just before the PDF is stored, settled by the commit that follows, released on any failure. Nothing is held for the life of a project. |
| **Download token** | Short-lived HMAC (15 min) authorising the delivered-PDF URL in a browser, which carries no API key. |

Two rules everything else follows from:

1. **Nothing is charged until the PDF leaves the building.**
2. **Iteration is not billed per attempt.** Completed passes add their small defined weights to the metered total, and a pass past the budget is refused; delivery bills the metered total once. Abandonment and expiry void the pending total entirely, so walking away costs nothing.

3. **Delivery settles once, against the shared wallet.** The project is owned by the creds.im account its key resolves to (`identify` — no caller-supplied customer id). At delivery the service quotes the rate card fresh, checks the total against the project's budget cap, authorizes the wallet for the metered units, stores the PDF, and commits with that budget as the wallet-side `maxMicros` cap — a rate-card move cannot debit past it. A commit is idempotent on the reservation, so a retried delivery cannot double-charge. A definitive commit rejection releases the hold and deletes the bytes; an unknown commit outcome keeps both for a byte-identical retry, because the wallet may already have settled. The bill itself is **measured from the delivered bytes**: at delivery the service decodes the PDF, counts its pages and hashes its bytes server-side, and re-prices from the measured count. Pages declared at open are an estimate for budgeting; they never set the final price. A PDF whose page structure is not readable is rejected before any pass is recorded or the wallet is touched — the bytes are decoded, measured and hashed before the wallet is authorized, so a rejected payload never creates a hold.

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
  rate: { microsPerUnit: number, currency: "USD" },
  estimate: {
    units: number,               // complexity units
    micros: number,              // micro-USD (1 USD = 1,000,000 micros)
    formatted: string,
    currency: "USD",
    breakdown: { pages, tableRows, mathExpressions, images, codeBlocks, stylePasses, contentPasses },
    formula: string
  },
  budget: {
    micros: number,              // the work cap in micro-USD
    units: number | null,        // the same cap in complexity units (null when the rate is zero)
    formatted: string,
    currency: "USD"
  },
  pageCountSource: "paginated" | "estimated",
  expiresAt: string,             // ISO 8601
  warnings: string[],
  billing: "creds"
}
```

Opens a project and starts the meter. **There is no price to quote.** Nobody can know how much work the user will ask for once the agent starts changing things — the total depends on the route, and the route is not knowable in advance. What is deterministic is the *rate*: the same document always costs the same per unit.

So the response carries three numbers, none of them a promise about the total: the **rate**, an **estimate** of what the document alone costs (a cab shows an estimate too, and it is not binding), and the **budget** — how much work this project may consume before it stops. **Free.** Opening only proves the creds.im key is live (`identify`); the wallet is never touched until delivery. The budget is a customer-side cap, not a reservation — the default is $2.00 of metered work, and a pass that would take the running total past it is refused (`BUDGET_EXCEEDED`) until the caller raises the budget or delivers.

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
  runningTotal: { units, micros, formatted },
  passCount: number,
  budget: { micros, units, formatted, currency },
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
    micros: number,              // charged amount, micro-USD — the wallet's own number
    formatted: string,
    rail: "creds"
  }
}
```

The only billable call. The deliver service settles against the caller's creds.im wallet: it re-quotes the metered units from the rate card, refuses with `BUDGET_EXCEEDED` (402) when the total exceeds the project budget, authorizes the wallet (`reserve`), stores the PDF, and commits with the project budget as the wallet-side cap. A definitive rejection releases the hold and deletes the bytes. A 503 `BILLING_UNAVAILABLE` means the commit outcome may be unknown: the hold and bytes are kept, and the caller must retry the byte-identical delivery rather than assume nothing charged. An insufficient balance is 402 `INSUFFICIENT_CREDITS` with `available_micros`; top up at <https://billing.creds.im>. A project that is never delivered charges nothing.

Style supplied at `open_project` and on each pass is stored on the project and merged; check and delivery render with the effective style (stored merged with any per-call overrides), so the billed PDF is the document that was checked. Delivery is bound to its revision: replacement markdown, or a changed style supplied at delivery, is metered as a pass (and budget-checked) before pricing — identical content and style add no pass.

A delivery whose earlier attempt died between authorize and commit reuses the same reservation on retry — commits are idempotent on the reservation id, so settlement is never taken twice. Byte-identical means the original captured bytes, not a fresh render of the same markdown: PDF renderers embed creation metadata, so a rerender usually hashes differently. Once the project is `DELIVERED`, posting the byte-identical PDF again is read-only recovery of the original response: same event and receipt, a fresh signed download URL, `receipt.duplicate: true`, and no new authorize/commit/store. Different bytes remain a second-delivery `409 ILLEGAL_TRANSITION`. After retention has purged the artifact, even an exact replay can no longer be recovered as a delivery.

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
- **One price, one wallet.** Every caller pays the same per-unit rate from the shared creds.im rate card (`pdf_delivery` micros per complexity unit), settled against the caller's own prepaid wallet. There is no second rail and no per-service balance.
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
- Pending usage never reaches the wallet. The project ledger is the source of truth; the wallet sees exactly one commit per delivered project.

---

## 5. Billing — the shared creds.im wallet

There is exactly one ledger that holds money, and this service does not own it: the **creds.im prepaid wallet** at <https://billing.creds.im>, a separate worker (`creds-billing`) shared by every creds.im service. This service reaches it only through the `BILLING` service binding (`BillingRPC`), never over HTTP.

**Identity.** Every `/v1/projects*` call presents a `creds_live_…` key (`Authorization: Bearer` or `X-Api-Key`). The worker calls `identify(key)` — non-charging — which resolves the account the project is owned by; there is no caller-supplied customer id. A key that does not resolve is 401 `UNAUTHORIZED`; a key the wallet refuses for the operation is 403 `FORBIDDEN`.

**Money.** All amounts are integer micro-USD (1 USD = 1,000,000 micros). Prices live only in the creds-billing rate card: `quote('flatwrite', 'pdf_delivery', units)` returns the micros for a complexity-unit count, and the project snapshots that per-unit rate at open. Estimates, budgets, running totals and receipts are all expressed in micros (`formatted` carries the human string). The public `budget`/`budgetAmount` input stays in minor units (cents) — $2.00 default = 2,000,000 micros.

**The lifecycle.** Opening, passes, budget raises, estimates, status and abandonment are all free — they never reserve or spend. The wallet is touched exactly once per project, inside `POST /v1/projects/{id}/deliver`:

1. `authorize(key, { service: 'flatwrite', op: 'pdf_delivery', quantity: units })` — a short-lived hold (minutes, not the project's 24 h lifetime), refused with 402 `INSUFFICIENT_CREDITS` (+`available_micros`) when the wallet cannot cover it, or 503 `billing_unavailable` when billing itself is down (fail closed — nothing proceeds unbilled).
2. The PDF bytes are validated, priced from the measured page count, and stored.
3. `commit(reservationId, accountId, { …, quantity: units, maxMicros: budget })` settles the hold at the actual units — idempotent on the reservation, so a retried delivery settles once, while the wallet-side cap stops a moved rate card from debiting past the project budget. The receipt's `micros` is the wallet's own committed number, not a local estimate.

Failures before the commit, and definitive commit rejections, release the hold (`release`) and leave the project OPEN. An unknown commit outcome is different: transport failure or billing-side 5xx may mean the wallet settled but the response was lost, so the stored bytes and hold are kept and the same reservation is retried. There is no anonymous rail, no checkout in this service, and no metronome/x402 — top-ups happen at <https://billing.creds.im>.

**Download tokens.** The delivered PDF is served from `GET /v1/projects/{id}/document.pdf` behind either the caller's creds key (ownership-checked) or a signed token (`?token=…&expires=…`): HMAC-SHA256 over `${projectId}.${expires}`, 15-minute TTL, constant-time compare, signed with `DOWNLOAD_TOKEN_SECRET` (falling back to the API key). A browser opening the receipt link sends no key, so the token is what makes the purchased artifact openable. The stored artifact metadata — SHA-256 and page count — is measured over the delivered bytes at delivery time, never copied from the delivery request. Project ids are restricted at open to 1–128 chars of `[A-Za-z0-9._-]` and are **owned**: bound to the account `identify` resolved, re-openable only by that account (`409 PROJECT_OWNERSHIP_CONFLICT`), and their markdown is served only to a caller naming the owner. The document route emits the filename as RFC 5987 (`filename` ASCII fallback + `filename*`), so even a legacy id outside the charset cannot break the header.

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

The MCP surfaces preserve `{ ok: false, error: { code, message, retryable } }`; the HTTP deliver surface uses the flat `{ error, code }` envelope with the same codes (plus `available_micros` on 402s).

| Code | Status | Retryable | Meaning |
|---|---:|---|---|
| `INVALID_INPUT` | 400 | no | A required argument is missing or empty (including empty markdown, missing `bytesBase64`). |
| `UNAUTHORIZED` | 401 | no | Missing, unknown or revoked creds.im key. Fix the credential; do not retry as-is. |
| `FORBIDDEN` | 403 | no | The creds.im key is not authorized for this operation. |
| `NOT_FOUND` | 404 | no | Unknown project or account. |
| `ILLEGAL_TRANSITION` | 409 | no | The action does not apply to the project's current state (for example delivering a delivered or abandoned project). |
| `PROJECT_OWNERSHIP_CONFLICT` | 409 | no | The project id is already bound to a different account (re-open, mutation or markdown read naming another owner). |
| `PROJECT_EXPIRED` | 410 | no | The project has expired. |
| `BUDGET_EXCEEDED` | 402 | yes | A pass — or the delivery total — would take the running total past the budget. Raise the budget or deliver. |
| `INSUFFICIENT_CREDITS` | 402 | yes | The wallet cannot cover the delivery (`available_micros` carries the balance). Top up at <https://billing.creds.im> — or reduce the metered work before retrying. Lowering the budget does NOT help: the budget is a cap, not the price, a lower cap does not add funds, and budgets only raise. |
| `BILLING_UNAVAILABLE` | 503 | yes | The commit outcome is UNKNOWN — the wallet may already have settled, so nothing is released or deleted. Do not assume failure and do not re-render: retry `render_pdf` later. The project resolves the settlement on its own schedule; once resolved, the call either returns the settled artifact without rendering or charging again (recovery — see §tools) or finds the hold released and delivers normally. The reservation cannot be charged twice. |
| `BILLING_ERROR` | 500 | no | A definitive billing rejection (the billing layer answered a client/business error, mapped to 500). The hold is released and the staged PDF deleted — the delivery did not happen and will not settle later. Correct the cause and retry the whole delivery. |
| `NOT_CONFIGURED` | 503 | yes | A required configuration is absent (PDF bucket, signing secret, …). |
| `SERVICE_UNAVAILABLE` | 503 | yes | An upstream service (render/deliver) could not be reached (MCP surfaces). |
| `INTERNAL_ERROR` | 500 | maybe | Unexpected server error. |
| `RENDER_FAILED` | 500 | maybe | The renderer could not produce the layout/PDF (MCP surfaces). Not billed. |
| `ACCOUNT_REQUIRED` | — | no | The MCP caller authenticated with a browser token or operator key; the metered PDF tools need the caller's own `creds_live_…` key (MCP surfaces). |
| `PROJECT_OPEN_FAILED` / `PASS_FAILED` / `BUDGET_FAILED` / `DELIVERY_FAILED` / `ABANDON_FAILED` | mirrors billing | mirrors billing | MCP wrapper codes: the status and retryability are those of the underlying billing response, whose code is preserved in the structured error when present. |

Codes that used to appear here but are **not emitted** by any surface today (`INVALID_SIGNATURE`, `MISSING_CUSTOMER_ID`, `CURRENCY_MISMATCH`, `PAYMENT_UNRESOLVED`, `PAYMENT_REQUIRED`, `PAYMENT_FAILED`, `WEBHOOK_NOT_CONFIGURED`, `CUSTOMER_DO_NOT_CONFIGURED`, `CREDITS_LOOKUP_FAILED`, `TOO_MANY_PAGES`, `RATE_LIMITED`, `UNSUPPORTED_ENGINE`, `INVALID_MARKDOWN`, `GLYPH_UNSUPPORTED`) have been removed with the Stripe/x402/Metronome rails; see §9 for the caps that do not exist yet. Glyph problems surface as lint findings (`GLYPH_UNCOVERED`), not error codes.

---

## 8. Auth matrix

| Surface | `render_pdf` | `check_pdf_layout` | `open_project` |
|---|---|---|---|
| creds.im account key (`creds_live_…`, Bearer or X-Api-Key) | allowed — delivery settles on that wallet | allowed | allowed |
| Operator `X-Api-Key` | not allowed (`ACCOUNT_REQUIRED`) | not allowed | not allowed |
| Browser session via WebMCP | not allowed | not allowed | not allowed |

The browser tier stays free, and the free HTML render stays free — on flatwrite.md through the site's same-origin `/api/agent-*` proxies, which hold the site's funded `creds_live_…` key server-side. The paid product is the finished, verified PDF — and it is paid for by a real prepaid wallet, so the metered tools require the caller's own creds.im key: the MCP worker forwards it to the deliver service, which authorizes and commits against it. There is no anonymous agent credential: the former `X-Mcp-Token` mint path was removed because its `Origin`-only check was forgeable by any HTTP client.

---

## 9. Caps — what is actually enforced

| Limit | Value | Enforced |
|---|---:|---|
| Default budget per project | $2.00 (2,000,000 micros) | yes — a work cap checked at every pass and at delivery |
| Budget overridable per project | yes | yes — caller-set, in minor units, can only be raised |
| Project TTL | 24 h | yes — alarm-driven expiry |
| Wallet hold TTL | minutes (billing-side) | yes — holds live only inside the delivery request; expiry releases them |
| Delivered-PDF retention | 24 h (configurable) | yes — alarm purge of bytes and markdown; the billing record remains |
| Download-token TTL | 15 min | yes |
| Wallet admission | balance ≥ delivery charge | yes — 402 shortfall / 503 billing unavailable, fail closed |

**Not implemented (do not rely on these).** There is currently **no** per-caller rate limiting (no checks-per-minute cap, no open-projects-per-caller cap, no global concurrency ceiling) and **no** page-count cap. They are planned — the exposure is an agent looping previews or opening projects without bound — but until they exist, the only protections between the service and that behaviour are the budget, the TTL, the wallet gate, and per-project serialized mutations above. Callers must self-limit; operators must watch concurrency by hand.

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
