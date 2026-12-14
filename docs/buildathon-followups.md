# Buildathon follow-ups — consolidated plan

> **Superseded billing note (creds.unification):** items touching Stripe packs, the CustomerDO credits ledger, Metronome ingest or x402 describe rails that no longer exist — billing is the shared creds.im wallet (`flatwrite-deliver` + creds-billing). `AGENT-PDF-CONTRACT.md` is the current contract; this file remains as the historical follow-up record.

**Status:** §1–§4 implemented 12 December 2026 (F6 key rotation is the presenter's action; F5 softened until the rehearsal makes it true). The independent security audit of the same day (measured billing, project ownership, id charset, renderer scheme guard, hosted-MCP config, test-timeout flag) is also implemented. §5: CI workflow and the GST-letter fixture landed; eval harness, `public/app.js` snapshot wiring, calibration corpus and live x402 remain open per §6 sequencing.
**Sources:** my own verification against the running service, plus an independent read-only audit of the money paths, the plan and the runbook. Findings carry the audit's original ids (`S1`, `M4`, …) so either source can be cited.
**How to use:** §1 must be done before the rehearsal. §2 before going live with money. §3 before the panel reads the repo. §4 and §5 can follow the demo.

The invariants that were supposed to stop double-spending all hold: one billable event per delivery, grants idempotent on the Checkout session id, spends on the billable event id, the balance provably cannot go negative, reservations release on abandonment *and* expiry, settled x402 payments are pinned to a revision, and the webhook fails closed. The problems below are around the edges of that, not inside it.

---

## 1. Demo blockers

### F1 · The default budget equals the cheapest pack, so a paying customer can never open a second project — **confirmed**

`core/project.js:93` — `DEFAULT_BUDGET_MINOR_UNITS = 500`. The starter pack is also 500 minor units, and admission reserves the **whole budget**, not what has been spent. Observed against the running service:

```
fund $5 starter pack     → granted 500, balance 500
open project 1           → reserved 500, balance 0
deliver (2¢)             → spent 2, balance 498
open project 2           → 402 "available 498 does not cover the 500 reservation"
```

Runbook step 7 ("open another project, abandon it") fails, and the product story dies after one document.

**Fix (today).** Lower the default budget below the smallest pack — 200 minor units ($2.00) — and have the MCP tool clamp the budget to the caller's available balance when the caller does not set one. The tool currently passes only `args.budget`; it has `config.customerId` and can read `GET /customers/:id/credits`.
**Also.** `AGENT-PDF-CONTRACT.md:76` mandates "credit balance at or above `budget.amount`", so the contract needs the same edit.
**Test.** Fund 500 → open → deliver → open again → 200, not 402.

### F2 · The balance reads 0 while a project is open, and the narration says it does not move

`workers/flatwrite-billing/src/project-do.js:2067` — `balanceMinor = grantedMinor - spentMinor - reservedMinor`. The runbook (`docs/buildathon-demo.md:151-152`) says *"The running total climbs; the balance does not move"*, and the billing README (`:379`) says the balance is *"granted − delivered, always"*. The presenter runs the same curl from step 3 and sees `balanceMinor: 0` — it reads as "the whole $5 is gone", in front of judges.

**Fix.** Keep the arithmetic (granted − spent − reserved is the correct *spendable* balance) and fix the narration. Add `billedSoFar` (spent) and `heldMinor` (reserved) to the customer summary, and change the runbook to: *"the $5 is held while the project is open; only the spend moves at delivery"*. The billing README line needs the same correction.

### F3 · One delivery can charge on both rails

For an identified customer the delivery emits a Metronome usage event **and** draws down the Stripe-funded credits ledger (`project-do.js:1578-1677`). Whether the customer pays twice depends on whether the Metronome prepaid commit is backed by the same payment — the runbook has both rails live and does not say.

**Fix (today).** Pick one account rail and write it down:
- **Recommended:** the Stripe-funded credits ledger is the wallet that gates work; Metronome meters and rates the usage for reporting. Then **the Metronome contract must not carry a funded prepaid commit** — drop the "$5 prepaid commit" from runbook §A step 4, or set it to zero, or the customer is charged twice.
- State it in contract §5 and in the one-pager.

### F4 · Live mode without a Metronome token returns a receipt that says "Charged" and never bills

`project-do.js:519` returns `{ok: false, error: 'METRONOME_API_TOKEN is not configured'}` — but the delivery still returns 200 with `receipt.formatted: "$0.02"` (`:1687-1706`), and the outbox retries forever with no attempt cap and no dead-letter. The runbook says the Metronome workspace **is not set up yet**; start live mode without a token and the agent shows "Charged $0.02", the customer got the PDF free, and the Metronome dashboard is empty.

**Fix.** Refuse to start live without `METRONOME_API_TOKEN` (the adapter already does this for the API key), distinguish permanent configuration errors from transient ones in the outbox, and mark the receipt `billingPending: true` rather than "Charged" when the event has not been ingested.

### F5 · The one-pager claims a test-card charge that has not happened

`docs/buildathon-demo.md` says *"Test card charged end to end in the sandbox"*. No card has been charged: the smoke was a dry-run Checkout plus a fixture webhook. This is the sentence a Stripe judge will check.

**Fix.** Make it true during the rehearsal, or soften it until it is.

### F6 · Rotate the Stripe test key

The `sk_test_…` key pasted into this conversation is in the transcript. It is **not** in the repo (checked). Rotate it and keep it in the shell only.

---

## 2. Money-path hardening

### F7 · A failed credits spend leaks the reservation and the balance permanently

The intent is kept and retried (`:1907-2006`) with a 15-minute-capped backoff **forever**, no attempt cap, no dead-letter. Observed with the spend forced to fail: the delivery returns 200 and is billed on Metronome, while the credits ledger stays `spent: 0, reserved: 500, balance: 0` and the retry loop never ends.

Needs a CustomerDO outage to reach — with a healthy ledger the spend cannot fail — but the failure mode is permanent, silent and unbounded.

**Fix.** Cap the attempts, then mark the entry `failed` and release the hold explicitly, surfacing the debt in the ledger status.

### F8 · The x402 rail issues an unpayable challenge when the deposit address is unset

`project-do.js:198` defines `available()` and it is **never called** (no call site in `workers/`, `scripts/` or `test/`), while `:593` sets `payTo: config.X402_DEPOSIT_ADDRESS || null`. Observed live with no address: `402 … payTo: null`. `/pricing` advertises the x402 rail unconditionally (`index.js:190-194`).

**Fix.** Gate the challenge on `x402.available()` and return a typed `503 NOT_CONFIGURED`; advertise only the rails that are configured.

### F9 · A deploy as-is is an open fake-billing endpoint

The committed `wrangler.toml` ships `DRY_RUN = "true"` and no `API_KEY`, and `index.js:93-110` treats *no key + dry run* as an open API. No money moves, but it is a public endpoint returning fabricated receipts.

**Fix.** Make the committed `wrangler.toml` fail closed: require `API_KEY` (and `METRONOME_API_TOKEN`) in live mode, and refuse to serve if they are unset rather than opening up.

---

## 3. The contract — the source of truth

### F10 · The Stripe Checkout rail is not in the contract at all

"Checkout" appears **zero times** in `AGENT-PDF-CONTRACT.md`, and neither do "credit pack" or "grants". Undescribed: the pack catalogue (500/2000/5000 minor units), `GET /checkout/packs`, `POST /checkout/credit-pack`, the `checkout.session.completed` webhook, the rule that a validly signed session for an unknown pack or a mismatched amount funds nothing, the `customerId` concept that is separate from the Metronome customer id, the grants/spends ledger with its `granted − spent − reserved` definition, the download-token scheme (HMAC over `projectId.expires`, 15-minute TTL, constant-time compare), and the landing pages.

Worse, §5 still says a Metronome prepaid commit funds the balance and entitlement is driven by webhook. That is no longer where the balance lives.

**Fix.** Rewrite §5 around the two ledgers and say which one charges the customer (see F3). Add the missing routes, the download token, the reservation arithmetic and the packs.

### F11 · The contract promises caps and codes that exist nowhere

`TOO_MANY_PAGES`/413, `RATE_LIMITED`/429, `UNSUPPORTED_ENGINE`, `INVALID_MARKDOWN`, `GLYPH_UNSUPPORTED`, `receipt.remainingCredits`, `artifact.pageSize`, the 200-page cap, the 30/6 checks-per-minute, the 5/2 open-project cap and the global concurrency ceiling. §9 calls the caps "the only protection between the service and an agent looping previews forever" — today only the TTL and the budget are real.

**Fix.** Either implement the cheap ones (the per-caller rate limit and the open-project cap are worth having) or move them out of the contract into a "not implemented" note. Do not leave the contract asserting behaviour the service does not have.

### F12 · Undeclared error codes

The code returns `INVALID_SIGNATURE`, `MISSING_CUSTOMER_ID`, `WEBHOOK_NOT_CONFIGURED`, `CUSTOMER_DO_NOT_CONFIGURED`, `NOT_CONFIGURED`, `PAYMENT_FAILED`, `UNAUTHORIZED`, `ACCOUNT_REQUIRED`, `SERVICE_UNAVAILABLE`, `PROJECT_OPEN_FAILED`, `PASS_FAILED`, `BUDGET_FAILED`, `DELIVERY_FAILED`, `ABANDON_FAILED`. An agent parsing contract §7 mis-handles every one of them.

**Fix.** Add them to §7 with their statuses and retryability.

---

## 4. Small things

| Id | Finding | Fix |
|---|---|---|
| M3 | Stale "quote" language in the stdio tool headers — `pdfProject.ts:34` still says "quote, ceiling, allowance", and `mcpShared.ts:1218` says "minor units of the quote currency" | Delete the words the model retired |
| M4 | The two MCP surfaces return different summaries from one shared definition (hosted: "Nothing billed"; stdio: adds the budget and the finding count) | One summary builder, or accept the difference deliberately |
| M5 | `/health` says `rail: "metronome+x402"` (`index.js:473`) though the showcase is cards; `/pricing` lists three rails | Report the configured rails |
| M7 | The runbook contradicts itself on terminals: §C puts `stripe listen` in terminal 1 (`:113`), §E says terminal 2 (`:167`) | Pick one |
| M8 | The runbook's "71 pass" claim is timing-dependent — under parallel load one test hits bun's 5 s default because it performs two real Playwright layouts | Raise that test's timeout or qualify the claim. **Correction (security audit, 12 Dec):** `bunfig.toml`'s `[test] timeout` is NOT honoured by bun 1.4.4 (verified twice: 5000ms timeouts with the file present). The timeout now lives in the `--timeout 30000` flag in the package.json test scripts and CI, and the runbook says so. |
| M9 | The credits ledger sums `amountMinor` across grants regardless of currency (`project-do.js:2049`) | Guard the currency, or document the single-currency assumption |
| M10 | A zero-amount delivery is free and legal (`markdown: ""` → `$0.00` receipt); the MCP tool blocks it, the HTTP API does not | Require non-empty markdown on the API path too |
| M11 | `GET /projects/:id` returns the whole outbox — customer id, every amount, attempt counts — behind the API key | Trim to the contract's status shape |

---

## 5. Plan gaps — not demo-blocking, but the plan's own "done when" is unmet

| Phase | Criterion | Gap |
|---|---|---|
| 1, 3 | "a CI gate renders fixtures and asserts …" | The gate works locally, but **the repo has no CI** — `.github/` holds only Copilot instructions |
| 2 | "the letter re-renders with a repeated header row, no third-empty page …" | No GST-letter fixture in `test/fixtures/`, so "no third-empty page" is pinned by nothing |
| 3 | "the letter renders server-side to bytes matching the browser path" | `public/app.js` is still not wired to the shared snapshot module, so the two exports can drift; the queue and the 429 were never built |
| 4 | "an account **and an anonymous agent** each complete open → iterate → deliver" | x402 is only exercised against a stubbed facilitator; the caps table is unimplemented |
| 4 | "Weights … calibrated offline against measured browser time over a fixture corpus" | The corpus and the numbers are not in the repo |
| 6 | "the skill beats no-skill on the fixture set by a number we can quote, and the eval runs in CI" | No fixture set, no eval harness, no CI. **The number does not exist yet** |

---

## 6. Suggested order

**Today, before anything else**

1. F1 — the default budget and the clamp. ~20 minutes, one test.
2. F2 — the narration and `billedSoFar`. ~15 minutes.
3. F3 — choose the account rail; drop the Metronome prepaid commit from the runbook. ~10 minutes.
4. F4 — refuse live without the Metronome token; mark unsettled receipts. ~30 minutes.
5. F5 — soften the one-pager's test-card sentence. ~2 minutes.
6. F6 — rotate the key. ~2 minutes.

**Before the rehearsal**

7. F7, F8, F9 — outbox attempt cap, x402 availability gate, fail-closed deploy config. ~1 hour.
8. F10, F11, F12 — the contract rewrite: the Checkout rail, the real caps, the error codes. ~1 hour. This is the document a judge reads.
9. M1–M11 — the small things. ~40 minutes.
10. Rehearse once live and record it. That recording is both the video and the fallback.

**After the demo**

11. The Phase 6 eval: a fixture set, a scoring run with and without the skill, and the number to quote.
12. CI: run the font/text-layer gate and the eval on every push.
13. The letter fixture, the `public/app.js` wiring, the queue and the 429, and the x402 path end to end against a real facilitator.
14. The calibration artefact for the meter weights, so the contract's claim is true.

---

## Appendix A — reproducing F1 and F2

```bash
FLATWRITE_DRY_RUN=true FLATWRITE_ALLOW_UNSIGNED_WEBHOOKS=true \
FLATWRITE_ALLOW_OPEN_API=true node scripts/billing-service.mjs --port 8793 &

B=http://127.0.0.1:8793
curl -s -X POST $B/webhooks/stripe -H 'Content-Type: application/json' -d '{
  "id":"evt_1","type":"checkout.session.completed","data":{"object":{
    "id":"cs_test_demo1","payment_status":"paid","amount_total":500,"currency":"usd",
    "client_reference_id":"acct_demo","metadata":{"pack_id":"starter","customer_id":"acct_demo"}}}}'

curl -s -X POST $B/projects -H 'Content-Type: application/json' \
  -d '{"id":"p_demo1","markdown":"# Hi","customerId":"acct_demo","pages":1}'
curl -s $B/customers/acct_demo/credits        # balance 0, reserved 500  (F2)

# deliver, then try a second project
curl -s -X POST $B/projects/p_demo1/deliver -H 'Content-Type: application/json' \
  -d '{"bytesBase64":"<base64 of a %PDF-1.4 blob ending in %%EOF and startxref>","pageCount":1}'
curl -s -X POST $B/projects -H 'Content-Type: application/json' \
  -d '{"id":"p_demo2","markdown":"# Hi again","customerId":"acct_demo","pages":1}'
                                          # → 402 INSUFFICIENT_CREDITS  (F1)
```
