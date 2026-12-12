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

Two rules everything else follows from:

1. **Nothing is charged until the PDF leaves the building.**
2. **Iteration is not billed per attempt.** Completed passes add their small defined weights to the metered total, and a pass past the budget is refused; delivery bills the metered total once. Abandonment and expiry void the pending total entirely, so walking away costs nothing.

3. **A settled payment pins its revision.** Once an x402 payment has settled, the project can only complete that revision: abandonment and expiry are refused or deferred while it is unresolved, and repricing at delivery is refused. The budget of an identified account is reserved against its prepaid balance at open and on every raise, settled by the delivery spend, and released on abandonment or expiry.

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

So the response carries three numbers, none of them a promise about the total: the **rate**, an **estimate** of what the document alone costs (a cab shows an estimate too, and it is not binding), and the **budget** — how much work this project may consume before it stops. **Free.** Gated: an account caller must be able to cover the budget (credit balance at or above `budget.amount`, or a payment method on file). The budget is reserved against that balance at open and on every raise, settled by the delivery spend, and released on abandonment or expiry — the same funds cannot back two projects. If the balance cannot be verified (the credits lookup fails), admission is refused with a retryable 503 `CREDITS_LOOKUP_FAILED`, never waved through. An anonymous caller is admitted without a balance but at a tighter rate cap.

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
  filename?: string              // suggested name; sanitised
}
```

**Output**

```ts
{
  ok: true,
  projectId: string,
  artifact: {
    url: string,                 // signed URL, short TTL
    sha256: string,
    bytes: number,
    pages: number,
    pageSize: string
  },
  report: LayoutReport,
  findings: LintFinding[],
  receipt: {
    eventId: string,             // projectId + renderer version
    units: number,
    amount: number,
    currency: "usd",
    remainingCredits?: number,   // accounts only
    rail: "meter" | "x402"
  }
}
```

The only billable call. For account callers: one Metronome usage event, one drawdown from the prepaid balance. For anonymous callers: the first response is HTTP 402 carrying the price; the caller pays USDC on Base and retries with the payment authorisation, and receives the PDF on the retry. A project that is never delivered charges nothing on either rail.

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
- **One unit price on both rails.** Account holders and anonymous agents pay the same per unit. Credits are sold in packs at the same unit rate; the value of an account is auto-recharge, receipts and invoicing, not a discount.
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

## 5. Billing

**Metronome (account holders).** One billable metric whose unit is a complexity unit, with dimensional properties (pages, blocks, passes, engine, renderer version). Rate card prices the unit. A prepaid commit funds the balance, draws down in real time, and auto-recharges below a threshold. Entitlement is driven by webhook; the service cuts off at zero balance.

**Stripe x402 (anonymous agents).** The delivery call returns HTTP 402 with a challenge carrying the exact price. The agent pays USDC on Base, the facilitator settles, Stripe records a PaymentIntent in `transaction_verification` mode, and the retry delivers the PDF. Requires the Stablecoins payment method configuration dedicated to machine payments.

**Both rails land in one Stripe ledger.** x402's 0.01 USDC floor suits per-unit pricing; the card rail (MPP) has a 0.50 floor and is therefore for credit top-ups only, not for individual deliveries.

**The showcase runs on cards.** The x402 rail stays in the code and works, but it is not the demonstration path: the card rail is the one an ordinary account holder uses, it is what the prepaid wallet is topped up with, and it is the only rail that needs no non-card payment method configuration. Everything about the pricing — the wallet, the drawdown, the budget, the abandonment — is identical on both rails, so the card rail demonstrates the whole model.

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
| `INVALID_INPUT` | 400 | no | A required argument is missing or empty. |
| `INVALID_MARKDOWN` | 400 | no | The markdown cannot be parsed. |
| `UNSUPPORTED_ENGINE` | 400 | no | The requested document engine is not available. |
| `PROJECT_NOT_FOUND` | 404 | no | Unknown project ID. |
| `ILLEGAL_TRANSITION` | 409 | no | The action does not apply to the project's current state (for example delivering a delivered or abandoned project). |
| `PROJECT_EXPIRED` | 410 | no | The project has expired. |
| `BUDGET_EXCEEDED` | 402 | yes | A pass would take the running total past the budget. Raise the budget or deliver. |
| `INSUFFICIENT_CREDITS` | 402 | yes | The balance cannot cover the budget. |
| `PAYMENT_UNRESOLVED` | 409 | no | A settled x402 payment pins the project to its revision; deliver that revision instead of abandoning or repricing. |
| `CREDITS_LOOKUP_FAILED` | 503 | yes | The prepaid balance could not be verified; admission was refused rather than waved through. Retry. |
| `PAYMENT_REQUIRED` | 402 | yes | An x402 challenge is attached. |
| `TOO_MANY_PAGES` | 413 | no | The document exceeds the page cap. |
| `RATE_LIMITED` | 429 | yes | The caller's cap was hit. |
| `RENDER_FAILED` | 500 | maybe | The renderer could not produce a PDF. Not billed. |
| `GLYPH_UNSUPPORTED` | 422 | no | The document needs a script or symbol the bundled fonts do not cover, and no fallback was authorised. |

---

## 8. Auth matrix

| Surface | `render_pdf` | `check_pdf_layout` | `open_project` |
|---|---|---|---|
| Account API key (bound to a Metronome customer) | allowed | allowed | allowed |
| x402 payment authorisation | allowed on the delivery call | allowed | allowed |
| `X-Mcp-Token` (60-second, origin-minted) | **not allowed** | not allowed | not allowed |
| Browser session via WebMCP | not allowed | not allowed | not allowed |

The browser tier stays free, and the free HTML render stays free. The paid product is the finished, verified PDF.

---

## 9. Caps

| Limit | Account | Anonymous |
|---|---:|---:|
| Default budget per project (minor units) | 500 | 500 |
| Budget overridable per project | yes | yes |
| Layout checks per minute | 30 | 6 |
| Open projects per caller | 5 | 2 |
| Project TTL | 24 h | 24 h |
| Pages per document | 200 | 200 |

These are the only protection between the service and an agent looping previews forever. The exposure is concurrency, not browser hours: browsers cost $2 each per month after the ten included, and a session held by a looping agent is a session not serving a paying one.

---

## 10. Determinism and versioning

- The renderer version string is part of `eventId` and part of every report. Changing the renderer changes the version, which changes the identity of a delivery.
- Identical input, style and renderer version must produce identical PDF bytes. This is what makes the idempotency guarantee real, and it is why the engines are version-pinned.
- Delivered bytes are held in object storage with a short TTL and served from a signed URL. The PDF is never returned inline in a tool result.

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
