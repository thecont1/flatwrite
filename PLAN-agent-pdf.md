# FlatWrite — metered agent PDF: plan

> **Superseded billing note (creds.unification):** the Stripe Checkout + Metronome + x402 rails described below were replaced by the shared creds.im prepaid wallet — `flatwrite-billing` is now `flatwrite-deliver`, prices come from the creds-billing rate card, and top-ups happen at <https://billing.creds.im>. `AGENT-PDF-CONTRACT.md` is the current source of truth; this plan remains as the historical record.

**Status:** in execution. Phases 0–6 are built. Phase 7 is partly done (the price endpoint, the privacy exception and the skill are in place; the ledger view and the free-app discovery surface are not). **12 Dec update:** the card rail for the showcase is built — Stripe Checkout credit packs, a signature-verified `checkout.session.completed` webhook funding a per-customer credits ledger (idempotent on the session id), and delivery spend against it (`test/stripe-checkout.test.js`, 9 tests). Live activation still needs the Stripe sandbox and Metronome workspace to be created; see `docs/buildathon-demo.md`.
**Started:** 11 December 2026.
**Owner:** Mahesh Shantaram.
**Contract:** `AGENT-PDF-CONTRACT.md` is the source of truth for tool behaviour. Where this plan and the contract disagree, the contract wins.

---

## 1. Objective

Add a server-side `render_pdf` tool to FlatWrite's MCP server so an agent can go from markdown to a finished PDF, and prove a pricing principle with it:

> Delightful software stays free for humans. Machines pay for volume and the convenience of automated execution.

The free web app stays free and becomes the discovery path. People who find the convenience of doing the same job through their preferred agent are the ones likely to pay.

The target event is Stripe × The Product Folks, "Make it count" (final showcase 13 December 2026, Bengaluru). We are **not registered** for this round; the plan assumes no deadline and optimises for correctness. The event's scoring axes still set priorities: originality, depth of Stripe usage, a working demo, real-world applicability. Submission needs a working prototype, an optional 2–3 minute video, a public repo, and a one-page write-up. Tracks that fit: Usage-Based (Metronome, credits, top-ups) and Micro-Transactions (Metronome, Billing).

---

## 2. What exists today (verified in the repo)

- **No programmatic PDF anywhere.** Export builds a static print snapshot and calls `window.print()`; a human picks "Save as PDF". `test/e2e/helpers.js:148` is the one working headless reference: `page.pdf({ printBackground: true, preferCSSPageSize: true })`.
- **Four surfaces, one tool set:** manifests, in-browser WebMCP (12 tools), the stdio MCP server (`mcp/flatwrite-render-server`), and the HTTP API. The Streamable HTTP worker (`workers/flatwrite-mcp/src/index.js`) duplicates tool schemas by hand instead of importing `mcpShared.ts`.
- **The stdio server registers three tools** — `render_markdown`, `render_markdown_from_url`, `assist_document` — while `mcp/MCP.md` says two.
- **Auth:** `X-Api-Key` (server-to-server, rejected from browsers) or a `creds_live_…` key (metered). The `X-Mcp-Token` browser path described here was later removed — its origin check was forgeable; flatwrite.md now uses same-origin `/api/agent-*` proxies holding the site's funded key. `core/rate-limit.js` is an in-memory sliding window, per isolate, lost on cold start.
- **No durable storage.** `wrangler.jsonc` binds only `ASSETS`; the MCP worker has `API_KEY` and `UPSTREAM_RENDER_URL` and builds a fresh server per request. No D1, KV, Durable Objects or R2.
- **Parity is test-enforced, not shared:** `test/export-parity.test.js` and `test/table-model.test.js` pin CSS strings; `test/__snapshots__/manifest-baseline.json` pins the manifests.
- **Engines:** `core/doc-engines.js` loads Paged.js from an **unpinned** unpkg URL; Vivliostyle is pinned at `2.43.3`. `core/render.js:162` defaults `docEngine` to `none`.

---

## 3. Findings that set the priorities

All from the 11 December 2026 reply letter (`FULL & FINAL REPLY TO SCN (FORM GST DRC-01) u-s 73.pdf`), rendered by hand through FlatWrite: 6 pages, A4, tagged, Chrome 158 / Skia PDF.

1. **Italic and bold are not the chosen family.** `pdffonts` shows only `Lora-Regular` subsets, plus `Helvetica-Bold`, `.SFNS-Regular`, `.SFNS-RegularItalic` and `PingFangSC-Light` — system fallbacks from the author's Mac. Cause: `core/font-inventory.js` ships **no italic face for any of the eight families** (every entry is `style: 'normal'`).
2. **₹ is not covered.** The declared `UNICODE_RANGE` includes `U+20AC` (€) but not `U+20B9` (₹). On a Linux render box the fallback will not be PingFang.
3. **The text layer is broken for exactly those runs.** `pdftotext -layout` detaches ₹ onto its own line and extracts bold dates as `06 . 08 . 2026`. For a filing that will be copied and searched, that is a defect in the deliverable.
4. **Table headers do not repeat.** The chronology table runs pages 2–4 with no header row on 3 and 4. `core/document-css.js:98` sets `thead { display: table-header-group }`; `public/structured-print.js:36` records that Vivliostyle repeats `thead` and Paged.js does not. Engine choice is the lever and nothing tells an agent.
5. **Row avoidance trades splits for holes.** `tr { break-inside: avoid }` (`document-css.js:100`) pushes a tall row whole onto the next page, leaving page 3 about a third empty.
6. **Columns are equal width.** `table-layout: fixed; width: 100%` leaves the Date column mostly empty and crushes the Event column. Neither markdown nor the API exposes column widths.
7. **No page numbers** on a six-page filing, though `footer` exists as an option.
8. **Pagination primitives are thin.** No widow/orphan control, no `break-after: avoid` on headings, and no hard page break — only `<fw-break lines="N">`, a spacer clamped to 0–24 line-heights.

**Conclusion:** the skill should teach judgment; the renderer must guarantee invariants. If the skill has to say "check whether ₹ renders", we are shipping a known defect to paying agents.

---

## 4. Decisions locked

| Decision | Choice |
|---|---|
| Order of work | Renderer fixes (fonts, pagination) before the paid path opens |
| Timeline | No deadline; build properly |
| Meter | Complexity of the task, via Metronome — not flat per document, not browser seconds |
| Price | No quote. The rate is deterministic; the total is metered, because nobody can know how much the user will ask for |
| Bound | The budget is a work limit, not a price: a pass past it is refused, like a cab when the card declines |
| Iteration | Free until delivery. No tail billing on abandonment |
| Billable event | PDF bytes leave the building. One event per delivered project |
| Abandonment | Explicit `abandon_project` or TTL expiry voids the pending ledger; nothing charged |
| Rails | Metronome credits for accounts; Stripe x402 for anonymous agents, paying at the delivery call |
| Price | Same unit price on both rails; credits sold in packs at the same rate |
| Content passes | Re-price the document from its new complexity; a style pass never does |
| Page count | The paginated count, never a word-count estimate; the estimate is a preview fallback and says so |
| Layout check | Returns a report, never pixels or any PDF substitute |
| Free HTML render | Stays free — we sell the finished, verified PDF, not bytes |

---

## 5. Phases

### Phase 0 — Contract

Four operations: `open_project` (quote, free, gated on ability to pay), `check_pdf_layout` (report, free, rate-capped), `render_pdf` (the billable delivery), `abandon_project` (void). Every response carries the running total and pass count. Exceeding the pass allowance **re-quotes** rather than bills; the agent accepts the new ceiling or stops.

**Done when:** the four operations, their schemas, error codes and the quote formula are written down, and the billable event is defined as exactly one per delivered project.

### Phase 1 — Fonts and the text layer

Add italic faces (priority: Lora, Merriweather, Playfair Display, Inter, Lato). Extend coverage to the currency block; decide explicitly whether to bundle an Indic fallback or refuse and warn — silent fallback is ruled out. Investigate the bold fallback rather than assume: reproduce headlessly, find out whether the variable weight axis survives the print snapshot, ship static 400/700 instances if it does not. Investigate Type 3 embedding and ToUnicode.

`core/font-loader.js` already supports per-face `style` and `unicodeRange`, so this is files plus inventory entries plus regenerated `public/fonts.css`.

**Done when:** a CI gate renders fixtures and asserts that `pdffonts` shows only bundled families and that extracted text round-trips against the source, ₹ and bold runs included.

**Done.** 31 → 37 faces across the eight families; italic cuts for the six families that have one upstream; per-face `unicode-range`; `public/fonts.css` regenerated; the shared rupee fallback added for the three families with no upstream rupee. Three findings changed the design:

- **The rupee does not exist upstream in Lora, Lato or JetBrains Mono.** No subsetting can add it, so those families borrow it from a shared one-glyph face — serif for Lora, sans for the others. Verified with Chromium's own `CSS.getPlatformFontsForNode`, not by eyeballing screenshots.
- **Google's `text=` unicode-range is the requested range, not the actual coverage.** Declaring it verbatim would have made Chrome draw `.notdef` boxes instead of falling back. Every face declares its exact cmap coverage instead.
- **A narrow face must tie with the family's main face.** The browser resolves a family to one face per style and weight, then looks the character up in it. A currency face at weight `400` ties with a family's `400` face and wins for the codepoints it covers; a currency face at `100 900` does not tie with a static `400` face, so the character falls straight out of the family to a system font. Static families therefore need one narrow face per weight.

### Phase 2 — Pagination invariants

Widow and orphan control; `break-after: avoid` on headings; table header repeat made engine-independent or Vivliostyle made the default when tables are present; a real page-break primitive; table column width control; pinned engines.

Land every change in both pipelines and update the pin tests.

**Done when:** the letter re-renders with a repeated header row, no third-empty page, no stranded headings, and page numbers.

**Done**, with one correction to the plan's assumption. Paged.js silently destroys ancestor-scoped break rules: it paginates `body.innerHTML`, so a `.fw-render h2 { break-after: avoid }` rule never matches inside the fragment — and Paged.js strips the declaration from the stylesheet anyway, so the break is lost without a trace. The server scope is now repeated on the content root. Verified headlessly against both real engines: the hard page break lands at the top of a new page in both, and an A/B test showed zero stranded headings with `break-after: avoid` against two without it.

The engine caveat became a warning rather than a silent default: a document with a table under Paged.js returns `table_header_repeat_unsupported`.

### Phase 3 — Server-side PDF pipeline

A Cloudflare Browser Rendering worker that takes `core/render.js` output (fonts already inlined as data URIs), paginates, and prints with backgrounds on, CSS page size preferred, tagged output. Port the print-snapshot logic — phantom-page culling, static page count, footer pinning — into one shared module so browser export and server export cannot drift. Check whether current Chromium honours `@page` margin boxes in `printToPDF`; if so, the footer becomes CSS-owned and the DOM-pinning workaround can go.

Build the layout report once and use it twice: as the tool's return value and as the CI lint. Per page: block inventory, split blocks, stranded headings, table continuations without a header, fallback glyphs, overflow, whitespace ratio.

Bytes go to R2 with a short TTL; the tool returns a signed URL, sha256, size, page count, geometry, report and receipt — never base64. Add a queue with backpressure and a machine-readable 429; concurrency, not browser hours, is the scarce resource.

**Done when:** the letter renders server-side to bytes matching the browser path, with a report that names every remaining layout defect.

**Done.** `core/print-snapshot.js`, `core/layout-report.js` and `core/pdf-lint.js` are the shared implementation; `scripts/render-pdf.mjs` is the CLI and `scripts/render-service.mjs` the service the MCP tools call. The lint caught four real defects during the build — code blocks falling back to Courier, a Vivliostyle footer in Times-Roman, a table header losing its background, and a paragraph clipped by the new pagination CSS. Chromium's `printToPDF` still ignores `@page` margin boxes, so the DOM-pinning workaround stays.

**Not done:** `public/app.js` is not wired to the shared snapshot module, so the browser export and the server export can still drift. The two behaviours to reconcile are the body class (the app replaces it, the server preserves it) and the Vivliostyle shell.

### Phase 4 — Ledger, meter and rails

**Meter.** A pure function of the input:

```
complexity_units = pages
  + w_table  × table_rows
  + w_math   × math_expressions
  + w_image  × images
  + w_code   × code_blocks
  + w_style  × style_passes
  + w_content × content_passes
price = complexity_units × rate_per_unit
```

Weights are calibrated offline against measured browser time over a fixture corpus. Browser seconds never appear in a bill — they would put our cold starts and queue wait on the customer's invoice and make the same document cost different amounts on different days.

**Ledger.** A Durable Object per project: single writer, natural state machine, TTL via alarm. R2 for bytes. Not KV — eventual consistency and no atomic updates are wrong for a ledger. D1 only if reporting queries are wanted later. The pending ledger is the source of truth; Metronome sees one usage event per delivered project, keyed by project ID plus renderer version, on a billable metric that sums complexity units with dimensional properties. Do not ingest per-pass events and try to void them later.

**Rails.** Metronome for accounts: billable metric, product, rate card, entitlement by webhook — usage reporting and rating only, with NO prepaid commit and NO auto-recharge (the Stripe-funded credits wallet is the only balance that gates work; funding Metronome too would charge the same pack twice). Stripe x402 for anonymous agents: the delivery call returns a 402 carrying the final price; the agent pays USDC on Base, the facilitator settles, Stripe records a PaymentIntent in `transaction_verification` mode. Dependencies: `@x402/core`, `@x402/evm`, `@coinbase/x402`, `stripe@private-preview`, plus a payment method configuration dedicated to machine payments. x402's 0.01 USDC floor fits per-document pricing; MPP's $0.50 floor means cards only make sense for credit top-ups. Both rails land in one Stripe ledger.

**Caps** (starting numbers, all tunable): 20 passes per project before re-quote; 24-hour project TTL; 5 open projects per caller; 30 checks/min for accounts and 6/min for anonymous callers; a global concurrency ceiling returning 429.

**Done when:** an account and an anonymous agent each complete open → iterate → deliver, with one billable event each, and an abandoned project leaves nothing behind.

**Revised after review.** The first build quoted a deterministic price with a ceiling and a re-quote when the ceiling was crossed. That was a prediction dressed as a promise: the total is not knowable in advance, and a cab does not stop mid-ride to renegotiate. The meter now runs from open, the budget bounds the work (a pass that would exceed it is refused), and `open_project` returns a rate, a non-binding estimate and the budget — no quote. The re-quote machinery is gone. Abandonment still voids, so the absorbed work is bounded by the budget.

### Phase 5 — MCP surface

Author each tool once in `mcpShared.ts` and project it to all four surfaces; generate the HTTP worker's schemas or add a parity test. Paid tools need a new auth path — an account key bound to a Metronome customer, or an x402 payment header — and the 60-second origin-minted token must not unlock them. Update the manifests, the manifest snapshot baseline, and `mcp/MCP.md`.

**Done when:** one tool definition reaches all four surfaces with no hand-duplicated schema.

**Done, for the two server surfaces.** The four tool definitions live once in `mcpShared.ts` as plain data (`PDF_PROJECT_TOOLS`), and both the stdio server and the hosted Worker build their schemas from it — the parity test asserts the two surfaces register the same names, the same fields and the same descriptions. The browser WebMCP manifest deliberately does **not** advertise them: the browser cannot run a server-side, metered PDF, and advertising a tool that cannot work is worse than not advertising it. The published manifest is therefore unchanged and its snapshot still matches.

The tools are `open_project`, `check_pdf_layout`, `render_pdf` and `abandon_project`. The paid ones are the only calls that bill, and the 402 challenge carries the price for accountless agents. `public/webmcp-shared.js` is regenerated by the MCP build.

**Not done:** the auth matrix in the contract says the 60-second origin-minted token must not unlock the paid tools. The billing service enforces this by its own credential, but the MCP surfaces still accept the token to reach the free tools; the separation has to be enforced at the tool level when the hosted services are deployed.

### Phase 6 — The skill and its eval

Write the skill against the invariants from Phase 2, so it teaches structure and judgment: heading hierarchy, real tables instead of tab-separated text, chunking long tables so each chunk carries its own header, keeping a heading with its first paragraph, choosing geometry and type size, turning on the footer, where spacing is safe, when to stop iterating — and when to hand a human the free app instead of spending their money. Add the rule this pricing model makes possible: iterate freely, deliver once.

Then measure it: render a fixture set, with the GST letter as the golden case, with and without the skill, and score both with the layout linter.

**Done when:** the skill beats no-skill on the fixture set by a number we can quote, and the eval runs in CI.

**Partly done.** The skill itself is written (`skills/flatwrite-pdf/SKILL.md`) against the Phase 2 invariants and the contract's lint codes. The eval harness is not: it needs a fixture set and a scoring run with and without the skill.

### Phase 7 — Discovery, trust, proof

The free app shows the agent path — an MCP config snippet — without degrading anything about the free path. A machine-readable pricing endpoint; the price and the promise ("iterate freely, pay when you take the PDF") in the tool descriptions, the 402 body and the skill, because an agent that assumes pay-per-call will under-iterate and produce worse documents. Document the server-side PDF as a second exception to "bytes never leave your device", with a stated retention TTL; Share is already the first. Build the ledger view: documents delivered, credits drawn, x402 settlements, browser seconds, margin — plus absorbed exploration, which we report rather than hide.

**Done when:** a stranger can find the price, pay it, and receive a PDF without a human in the loop.

**Partly done.** The price is discoverable: `GET /pricing` on the billing service, the same rate and weights the meter uses, with the promise in the notes. The promise is in the tool descriptions, the 402 body and the skill. The privacy exception is in the README.

**Not done:** the free-app discovery surface (an MCP config snippet in the app), and the ledger view.

---

## Demo deployment

The buildathon demo does **not** need Cloudflare. That is the decision that settles most of the deployment question: the PDF renders on the presenter's machine under Playwright, and the only remote dependency is Stripe. A hosted render farm would add an account, a binding and a cold-start risk on the day, in exchange for nothing a judge can see.

**Topology**

| Piece | Where it runs | Why |
|---|---|---|
| Render service (`scripts/render-service.mjs`) | localhost, Chromium via Playwright | Deterministic, no deployment, and the PDF is really produced |
| Billing service (`scripts/billing-service.mjs`) | localhost, the Worker behind a small adapter | Same code as production, with stand-ins for the Durable Object and R2 |
| MCP server | stdio, on the same machine | The agent calls the tools over the local services |
| Metering and money | Stripe **sandbox** + a Metronome workspace | The live rails the brief asks for |

**Stripe, in test mode** — create a customer, add the test card `4242 4242 4242 4242`, and run one Checkout session for a credit pack so there is a real payment to show. That is the "charge the card once" moment.

**Metronome** — a billable metric summing `units` filtered on `event_type = flatwrite_pdf_delivery`; a usage product and a rate card at the unit price; a customer linked to the Stripe customer; a contract against the rate card for usage reporting — deliberately NO prepaid commit and no auto-recharge: the Stripe-funded wallet is the only balance, and a funded Metronome commit would charge the same pack twice.

**The service** — `FLATWRITE_DRY_RUN=false` with `METRONOME_API_TOKEN`, `METRONOME_BILLABLE_METRIC_ID` and `METRONOME_CUSTOMERS`, then `node scripts/billing-service.mjs` and `node scripts/render-service.mjs`. The adapter publishes its own artifact URL, so a delivered document is a link the presenter can click.

**What the demo shows, in order:** the agent opens a project and gets the rate, the estimate and the budget → it checks the layout, reads the findings, fixes them and checks again while the meter climbs → it delivers once and gets a receipt and a link → the PDF opens → the Stripe dashboard shows the payment and the metered usage on the invoice.

**Engine for the demo:** Vivliostyle. The layout report and the text-layer gate both show Paged.js losing words on a document with headings near a page boundary, where Vivliostyle loses none.

**Out of the demo:** the x402 rail (it works, but it is not the card path the brief asks for), production deployment, and the ledger view.

## 6. Risks and unknowns

- **Bold fallback — resolved.** It was never the weight axis: Chromium instances the variable fonts. The system fallback was the rupee glyph, which three families have no upstream source for.
- **Type 3 embedding and ToUnicode.** The PDFs still embed Type 3 faces, and the text layer of the rupee and of bold runs was broken before the font work. The new CI gate asserts that every embedded family is a bundled one and that the extracted text round-trips; whether Type 3 can be avoided altogether is still open.
- **Chromium `@page` margin boxes in `printToPDF`.** Verified: Chromium ignores them, so the DOM-pinning workaround stays.
- **Engine page-count parity.** Phantom-page culling and footer denominators differ between Paged.js and Vivliostyle; the server path reproduces the browser path today, but the two are not yet sharing one implementation.
- **Complexity price on long documents.** A flat unit price across a 2-page memo and a 200-page report needs a page cap and an overage rule, decided after measuring.
- **Metronome adjustments.** Do not design around voiding ingested events. Keep the project ledger authoritative.
- **x402 and India.** USDC receipts raise GST and FEMA questions. A business decision, not an implementation detail.
- **Free-iteration abuse.** With no price guardrail, caps are the only protection, and the exposure is concurrency: browsers are $2 each per month after the ten included.
- **Deployment.** Settled for the demo in the section above: localhost services plus a Stripe sandbox and a Metronome workspace. Production still needs a Cloudflare account with a Durable Object namespace, R2 and Browser Rendering, and the Metronome objects.
- **Paged.js loses text.** With the pagination invariants in place, Paged.js clips a paragraph that follows a heading near a page boundary — 8.6% of the words missing in the demo fixture, where Vivliostyle loses none. The lint catches it; the skill now tells the agent to default to Vivliostyle. The underlying Paged.js behaviour is not yet fixed.

---

## 7. Out of scope

Agent detection on the free path — a losing game that contradicts the principle. Per-token or per-byte pricing — unpredictable for the caller. A second renderer. PDF editing. Long-term document storage.

---

## 8. Tunables

Block weights; page cap and overage rule; pass allowance, TTL and rate numbers; anonymous-versus-account rate split; whether a style-only pass gets its own weight. All changeable without redesign.

---

## Appendix A — re-checking the PDF claims

```bash
pdfinfo  letter.pdf          # pages, page size, Tagged, producer
pdffonts letter.pdf          # embedded families; look for system fallbacks
pdftotext -layout letter.pdf - | head -40   # ₹ detaches; bold dates gain spaces
pdftoppm -r 110 -png -f 1 -l 4 letter.pdf p # look for missing header rows and empty page bottoms
```
