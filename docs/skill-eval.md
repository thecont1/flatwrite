# Skill eval: does following SKILL.md finish the document?

The flatwrite-pdf skill claims: follow the loop (open → check → fix →
check → deliver once) and the delivered PDF carries no layout
defects, while iteration itself stays unbilled — only the delivery
is charged, by measured complexity. `test/skill-eval.test.js` measures
that claim on fixtures, in CI, with no model keys.

## Method

Both arms drive the real MCP tools (`open_project`,
`check_pdf_layout`, `render_pdf`) against the real render and billing
services.

- **Naive arm:** open the raw draft with defaults (paged.js, no
  footer), check once, deliver as-is.
- **Skill arm:** open with the skill's parameter choices (vivliostyle,
  footer on, landscape for wide tables), check, apply the skill's
  prescribed markdown fixes, check again, deliver.

The skill arm's fixer is a deterministic reference implementation of
SKILL.md's rules: strip trailing colons from headings; blank-line
isolation after lists; tab-separated tables become pipe tables; pipe
tables over 12 rows chunk to ≤10-row tables; every table gets an
`fw-cols` width comment (~ mean cell length). An LLM agent carrying
the skill makes the same edits non-deterministically; this eval
measures the outcome when the guidance is followed exactly.

Score = 3·(lint errors) + (lint warnings) + (structural defects),
where structural defects are the prescription violations the skill
names, audited on the markdown+parameters actually delivered:
trailing-colon headings, paragraphs absorbed into lists,
tab pseudo-tables, unchunked long tables, tables without `fw-cols`,
paged.js on multi-page tables, multi-page delivery without a footer.

## Results (12 Dec 2026, `bun test ./test/skill-eval.test.js`)

| Fixture | Naive score | Skill score | Naive $ | Skill $ | Notes |
|---|---:|---:|---:|---:|---|
| Letter (colon heading, absorbed paragraph, no footer) | 8 | **0** | $0.05 | $0.07 | Naive: 1 lint error (OVERFLOW), 2 warnings, 3 structural. Skill pass weight: +2 minor units. |
| Ledger (tab pseudo-table, 30 rows) | 32 | **0** | $0.03 | $0.37 | Naive "table" is 31 lines of tabbed prose on one page. The skill arm pays for a real 30-row table (measured complexity), not for iteration. |
| Wide table (5 cols, portrait) | 8 | **0** | $0.10 | $0.12 | Naive: OVERFLOW + unrepeated header. Skill: landscape + fw-cols. |
| Control (already clean) | 1 | **1** | $0.06 | $0.06 | Identical: one EXCESS_WHITESPACE warning either way, same price, no extra pass recorded. |

Read: the skill arm reaches zero defects on every flawed fixture for
a delivery-price difference of at most one pass weight (2 minor
units = $0.02), except where the naive draft was not the document it
claimed to be (the ledger). On an already-clean draft the two arms
are indistinguishable in score and price — the loop costs nothing
when there is nothing to fix.

Reproduce: `bun test ./test/skill-eval.test.js` (prints the same
table). The tests assert the skill arm's lint errors are zero and its
score is strictly below the naive arm's on flawed fixtures, and that
the control arm's score and price match.
