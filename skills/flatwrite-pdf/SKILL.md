---
name: flatwrite-pdf
description: Turn markdown into a finished, well-paginated PDF using FlatWrite's render_pdf tool. Use when asked to produce a print-ready PDF, a formal letter, a report, a filing, or any document where page layout, table pagination and typography matter. Covers structure decisions, table chunking, column widths, page breaks, and the check-and-fix loop that keeps paragraphs and tables from being cut across pages.
---

# FlatWrite: markdown to a finished PDF

You are producing a document someone will print, sign, file or read closely. The PDF is the deliverable. A PDF that is technically correct but ugly, or whose paragraphs are split across pages, or whose table headers vanish mid-document, is a failed document.

## The loop

```
open_project  →  check_pdf_layout  →  read findings  →  fix  →  check again  →  render_pdf
    (free)            (free)                                     (free)          (billed)
```

1. **`open_project`** with the markdown and a style. It returns the rate, an estimate of what the document alone costs, and a budget. The estimate is not a price — the total depends on how much you change.
2. **`check_pdf_layout`** after every change. It returns a report, findings, and the running total. Each finding has a `fix` string — apply it literally.
3. **`render_pdf`** once, when the findings are clean. Returns the PDF and a receipt.

**Iteration is not billed per attempt; delivery is billed; abandoning is free.** Completed passes add small weights to the metered total, so iterate until it is right, deliver once, and never deliver something you know is broken. If the user abandons the task, just stop — it costs them nothing.

**The meter runs the whole time.** Every response carries the running total and the budget. If a check comes back `BUDGET_EXCEEDED`, the work has run out of room: either pass a higher `budget` on the next call, or deliver what you have. Do not fight the budget by delivering early — a rushed document is the expensive outcome.

## What the renderer already guarantees

Do not spend passes fixing these. They are enforced:

- Paragraphs and list items keep at least two lines together (`orphans`/`widows`).
- A heading is never left alone at the bottom of a page, and never split.
- Table rows are never split across pages.
- The footer, when enabled, shows a correct "Page N of M".

## What you must decide

### Structure

- **Headings are for sections, not for emphasis.** A numbered section becomes `##`. A lead-in phrase inside a paragraph stays bold text. In the reference letter, the section headings are "1. Purpose", "2. Chronology", and so on, while "Interest of ₹80,718 (computed from…)" is a bold bullet inside section 4, not a heading.
- **Never leave a colon at the end of a heading.** Move it into the body.
- **Real tables, not tab-separated text.** If a row has aligned columns, it is a table. Use a pipe table.
- **Blank lines between blocks.** A paragraph that follows a list without a blank line will be absorbed into the list.

### Tables

Tables are where documents break. Work through this list:

- **Chunk long tables.** A table that runs more than about a page should be split into two or more tables, each with its own header row. This is the only reliable way to get a header on every page — the Paged.js engine does not repeat header rows, and splitting sidesteps it entirely.
- **Set column widths** with a comment immediately above the table:

  ```markdown
  <!-- fw-cols: 14,56,30 -->

  | Date | Event / Filing | Reference / Evidence |
  |---|---|---|
  | 06.01.2022 | Invoice issued | Copy at Annexure 1 |
  ```

  The numbers are percentages and must match the column count. Without it, every column gets an equal share, which leaves narrow columns mostly empty and crushes wide ones.
- **Keep cells short.** A cell longer than two or three lines forces a tall row, and a tall row that will not fit at the bottom of a page moves wholly to the next one, leaving a hole in the previous page.
- **Put the widest content in the middle column.** Equal-width columns plus long text in the last column is the worst case.

### Page breaks and spacing

- **To start a section on a new page**, insert `<fw-pagebreak />` on its own line. This is a hard break and is ignored outside paginated output.
- **To nudge content down by a controlled amount**, insert `<fw-break lines="N" />`, where N is 0–24 line-heights. Use this only as a last resort: it depends on the exact content above it, so a single added word upstream invalidates it. Prefer `<fw-pagebreak />`, a smaller table, or a shorter cell.
- **Turn the footer on** for anything longer than one page. A six-page filing without page numbers is not finished.
- **Choose geometry for the content.** A wide table wants landscape. A long letter wants portrait with normal margins. Narrow margins buy you rows; wide margins buy you calm.

### Typography and engine

- **Default to `docEngine: "vivliostyle"`.** It repeats table header rows on continuation pages and honours the widow, orphan and heading rules exactly. Paged.js is faster but it does not repeat headers, and on a document with headings near a page boundary it can **clip a paragraph** — the layout report will show `OVERFLOW` and the delivered PDF will be missing words. Use Paged.js only for short, table-free notes, and check the findings before you deliver.
- **Pick the family for the document, not for the mood.** Lora for letters and long prose, Merriweather for dense reading, Playfair Display for formal statements, JetBrains Mono for technical material.
- **Set the size and weight once.** Adjusting the size after the fact re-paginates everything and invalidates any spacing you added.

## When the report complains

| Finding | What to do |
|---|---|
| `SPLIT_PARAGRAPH` | The paragraph spans a page. Shorten it, or add a `<fw-pagebreak />` before it, or accept it if it is a long legal recital where a split is normal. |
| `ORPHANED_HEADING` | Add a `<fw-pagebreak />` before the heading. |
| `TABLE_HEADER_NOT_REPEATED` | Switch `docEngine` to `vivliostyle`, or split the table so each chunk has its own header. |
| `OVERFLOW` | The content is too wide or too tall. Reduce the font size, widen the page, or split the block. |
| `EXCESS_WHITESPACE` | A page ended early because the next block would not fit. Usually fine; if it is more than a third of a page, add a `<fw-pagebreak />` before the next block so the break is intentional. |
| `FALLBACK_FONT` | The text needs a bold or italic the bundled fonts do not ship. Set that run to regular weight, or choose a family that has the face. |
| `GLYPH_UNCOVERED` | The document contains a character the bundled fonts do not cover — an Indic script, CJK, an emoji. The rupee is covered for every family, so this is not about currency. **Tell the user.** Do not silently deliver a document whose script has been substituted with a fallback font. |

## Deliver

Call `render_pdf` once the findings are clean. Return the signed URL, the page count, and the sha256 if the user needs to verify the file. If the user asked for a document a person will read on screen rather than print, the free HTML render is enough — no need to spend a delivery.

## Cost discipline

- Deliver once. Every delivery is a billed event.
- Do not deliver a document you know has unresolved errors, and do not "deliver early to check" — checking is not billed per call, delivery is.
- If the user is deciding whether to proceed, give them the estimate from `open_project` and say plainly that the total is metered and depends on how much they change.
- If a check is refused for budget, tell the user before raising it: the budget is their money.
- If a human is present and only wants to look at the document, point them at the free web app. This service is for automated execution.
