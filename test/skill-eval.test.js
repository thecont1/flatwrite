/**
 * Skill eval: naive agent vs the skill's loop, scored on fixtures.
 *
 * The flatwrite-pdf skill's claim is that following SKILL.md produces
 * finished documents (no layout defects) at delivery-bounded cost:
 * iteration is free, the one delivery is metered by measured
 * complexity. This eval turns that claim into a number.
 *
 * Arms (both drive the real MCP tools against real services):
 *  - naive: open the raw draft with defaults, check once, deliver.
 *  - skill: open with the skill's parameter choices, check, apply the
 *    skill's prescribed markdown fixes (deterministic reference
 *    implementation of SKILL.md's rules, below), check again, deliver.
 *
 * Score = 3*lintErrors + lintWarnings + structuralDefects, where
 * structural defects are the prescription violations the skill names:
 * trailing-colon headings, a paragraph absorbed into a list (missing
 * blank line), tab-separated pseudo-tables, unchunked long tables,
 * tables without fw-cols widths, pagedjs on multi-page tables, and a
 * multi-page document delivered without a footer.
 *
 * The skill arm's fixer is a literal, mechanical reading of SKILL.md:
 * an LLM agent with the skill in context makes the same edits less
 * deterministically. This eval measures the pipeline outcome when the
 * guidance is followed exactly, in CI, with no model keys.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createRenderService } from "../scripts/render-service.mjs";
import { createBillingService } from "../scripts/billing-service.mjs";
import { registerPdfProjectTools } from "../mcp/flatwrite-render-server/src/tools/pdfProject.js";

const FIXTURES = join(import.meta.dir, "fixtures");
const read = (name) => readFileSync(join(FIXTURES, name), "utf8");

/* ── SKILL.md prescriptions, as deterministic transforms ── */

function ensureBlankAfterList(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const isItem = /^\s*[-*+] /.test(lines[i]);
    const next = lines[i + 1];
    if (isItem && next && next.trim() !== "" && !/^\s*[-*+] /.test(next) && !next.startsWith("|")) {
      out.push("");
    }
  }
  return out.join("\n");
}

function stripHeadingColons(markdown) {
  return markdown
    .split("\n")
    .map((line) => (/^#{1,6}\s/.test(line) ? line.replace(/\s*:+\s*$/, "") : line))
    .join("\n");
}

function tabTablesToPipe(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].includes("\t")) { out.push(lines[i]); i++; continue; }
    const block = [];
    while (i < lines.length && lines[i].includes("\t")) { block.push(lines[i].split("\t").map((c) => c.trim())); i++; }
    const cols = block[0].length;
    const render = (cells) => `| ${cells.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`;
    out.push(render(block[0]), `|${"---|".repeat(cols)}`);
    for (const row of block.slice(1)) out.push(render(row));
  }
  return out.join("\n");
}

/** Split pipe-table blocks longer than 12 data rows into <=10-row chunks. */
function chunkLongTables(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith("|")) { out.push(lines[i]); i++; continue; }
    const header = lines[i];
    const sep = lines[i + 1] && /^\|[\s:|-]+\|$/.test(lines[i + 1]) ? lines[i + 1] : null;
    if (!sep) { out.push(lines[i]); i++; continue; }
    const rows = [];
    i += 2;
    while (i < lines.length && lines[i].startsWith("|")) { rows.push(lines[i]); i++; }
    if (rows.length <= 12) {
      out.push(header, sep, ...rows);
    } else {
      for (let s = 0; s < rows.length; s += 10) {
        if (s > 0) out.push("");
        out.push(header, sep, ...rows.slice(s, s + 10));
      }
    }
  }
  return out.join("\n");
}

/** `<!-- fw-cols: ... -->` above each table, widths ~ mean cell length. */
function addFwCols(markdown) {
  const lines = markdown.split("\n");
  const isTableRow = (l) => /^\|.*\|$/.test(l.trim());
  const prevIsFwCols = (idx) => {
    for (let j = idx - 1; j >= 0; j--) {
      if (lines[j].trim() === "") continue;
      return /<!--\s*fw-cols:/.test(lines[j]);
    }
    return false;
  };
  const parseRow = (l) => l.trim().slice(1, -1).split("|").map((c) => c.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const startsTable = isTableRow(lines[i]) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim());
    if (startsTable && !prevIsFwCols(i)) {
      const rows = [];
      for (let j = i; j < lines.length && isTableRow(lines[j]); j++) {
        if (/^\|[\s:|-]+\|$/.test(lines[j].trim())) continue;
        rows.push(parseRow(lines[j]));
      }
      const cols = rows[0].length;
      const weights = Array.from({ length: cols }, (_, c) => {
        const mean = rows.reduce((s, r) => s + (r[c] || "").length, 0) / Math.max(rows.length, 1);
        return Math.max(8, mean);
      });
      const total = weights.reduce((a, b) => a + b, 0);
      const widths = weights.map((w) => Math.max(5, Math.round((w / total) * 100)));
      const drift = 100 - widths.reduce((a, b) => a + b, 0);
      widths[widths.length - 1] += drift;
      out.push(`<!-- fw-cols: ${widths.join(",")} -->`, "");
    }
    out.push(lines[i]);
  }
  return out.join("\n");
}

function skillFixMarkdown(markdown) {
  return stripHeadingColons(
    ensureBlankAfterList(
      addFwCols(chunkLongTables(tabTablesToPipe(markdown)))
    )
  );
}

/** The skill's parameter choices for a draft. */
function skillParams(markdown) {
  const wide = markdown.split("\n").some((l) => {
    if (!/^\|.*\|$/.test(l.trim())) return false;
    return l.trim().slice(1, -1).split("|").length >= 5;
  });
  return {
    docEngine: "vivliostyle",
    footer: true,
    ...(wide ? { orientation: "landscape" } : {}),
  };
}

/* ── Structural-defect audit of a delivered markdown+params ── */

function structuralDefects(markdown, params, deliveredPages) {
  const lines = markdown.split("\n");
  let defects = 0;
  const found = [];
  const add = (what, n = 1) => { defects += n; found.push(`${what}×${n}`); };

  const colonHeadings = lines.filter((l) => /^#{1,6}\s.*:\s*$/.test(l)).length;
  if (colonHeadings) add("heading-colon", colonHeadings);

  let absorbed = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (/^\s*[-*+] /.test(lines[i]) && lines[i + 1].trim() !== "" && !/^\s*[-*+] /.test(lines[i + 1]) && !lines[i + 1].startsWith("|")) absorbed++;
  }
  if (absorbed) add("list-absorbed-paragraph", absorbed);

  const tabLines = lines.filter((l) => l.includes("\t")).length;
  if (tabLines) add("tab-pseudo-table", tabLines);

  let tables = 0;
  let unchunked = 0;
  let missingCols = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\|.*\|$/.test(lines[i].trim()) || i + 1 >= lines.length || !/^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) continue;
    tables++;
    let rows = 0;
    for (let j = i + 2; j < lines.length && /^\|.*\|$/.test(lines[j].trim()); j++) rows++;
    if (rows > 12) unchunked++;
    let hasCols = false;
    for (let j = i - 1; j >= 0; j--) {
      if (lines[j].trim() === "") continue;
      hasCols = /<!--\s*fw-cols:/.test(lines[j]);
      break;
    }
    if (!hasCols) missingCols++;
  }
  if (unchunked) add("unchunked-long-table", unchunked);
  if (missingCols) add("missing-fw-cols", missingCols);
  if (tables > 0 && deliveredPages > 1 && params.docEngine !== "vivliostyle") add("pagedjs-multipage-table");
  if (deliveredPages > 1 && !params.footer) add("multipage-no-footer");

  return { defects, found };
}

/* ── Harness: both arms through the real MCP tools ── */

function fakeServer() {
  const tools = new Map();
  return { tools, registerTool(name, config, handler) { tools.set(name, { config, handler }); } };
}

let renderServer;
let billingServer;
let tools;
const call = async (name, args) => (await tools.get(name).handler(args)).structuredContent;

beforeAll(async () => {
  renderServer = createRenderService();
  // Pin the wallet: the factory also reads the developer's shell env,
  // and an exported BILLING_BALANCE_MICROS must never decide whether a
  // skill evaluation can afford its own deliveries.
  billingServer = createBillingService({ BILLING_BALANCE_MICROS: 1_000_000_000 });
  await new Promise((r) => renderServer.listen(0, r));
  await new Promise((r) => billingServer.listen(0, r));
  const server = fakeServer();
  registerPdfProjectTools(server, {
    renderUrl: `http://127.0.0.1:${renderServer.address().port}`,
    deliverUrl: `http://127.0.0.1:${billingServer.address().port}`,
    credsKey: "creds_live_eval",
  });
  tools = server.tools;
});

afterAll(async () => {
  await Promise.all([
    new Promise((r) => billingServer.close(r)),
    new Promise((r) => renderServer.close(r)),
  ]);
});

function score(run) {
  const errors = run.findings.filter((f) => f.severity === "error").length;
  const warnings = run.findings.filter((f) => f.severity !== "error").length;
  return 3 * errors + warnings + run.structural.defects;
}

async function runArm({ raw, mode }) {
  const params = mode === "skill" ? skillParams(raw) : {};
  const fixed = mode === "skill" ? skillFixMarkdown(raw) : raw;

  const opened = await call("open_project", { markdown: raw, ...params });
  expect(opened.ok, `open failed: ${JSON.stringify(opened.error)}`).toBe(true);
  const projectId = opened.projectId;

  const first = await call("check_pdf_layout", { projectId });
  expect(first.ok, `check failed: ${JSON.stringify(first.error)}`).toBe(true);
  let lastCheck = first;
  if (mode === "skill" && fixed !== raw) {
    lastCheck = await call("check_pdf_layout", { projectId, markdown: fixed });
    expect(lastCheck.ok, `skill check failed: ${JSON.stringify(lastCheck.error)}`).toBe(true);
  }

  const delivered = await call("render_pdf", { projectId });
  expect(delivered.ok, `render failed: ${JSON.stringify(delivered.error)}`).toBe(true);

  const markdown = mode === "skill" ? fixed : raw;
  return {
    findings: lastCheck.findings || [],
    codes: [...new Set((lastCheck.findings || []).map((f) => f.code))],
    initialCodes: [...new Set((first.findings || []).map((f) => f.code))],
    micros: delivered.receipt.micros,
    pages: delivered.artifact.pages,
    passes: lastCheck.passCount ?? 0,
    params,
    structural: structuralDefects(markdown, { ...params, footer: mode === "skill" ? true : params.footer }, delivered.artifact.pages),
  };
}

const results = [];
function record(name, naive, skill) {
  results.push({ name, naive, skill });
  console.log(
    `[skill-eval] ${name}\n` +
    `  naive: score=${score(naive)} lintErrors=${naive.findings.filter((f) => f.severity === "error").length} ` +
    `warnings=${naive.findings.filter((f) => f.severity !== "error").length} structural=[${naive.structural.found.join(", ")}] ` +
    `pages=${naive.pages} micros=${naive.micros} codes=[${naive.codes.join(",")}] initial=[${naive.initialCodes.join(",")}]\n` +
    `  skill: score=${score(skill)} lintErrors=${skill.findings.filter((f) => f.severity === "error").length} ` +
    `warnings=${skill.findings.filter((f) => f.severity !== "error").length} structural=[${skill.structural.found.join(", ")}] ` +
    `pages=${skill.pages} micros=${skill.micros} passes=${skill.passes} codes=[${skill.codes.join(",")}] initial=[${skill.initialCodes.join(",")}]`
  );
}

/* ── Fixtures ── */

const ledgerRows = Array.from({ length: 30 }, (_, i) => {
  const d = new Date(Date.UTC(2025, i % 12, (i % 27) + 1));
  const iso = d.toISOString().slice(0, 10);
  return `${iso}\t${["Assessment order served", "Return filed", "Inspection memo issued", "Recovery notice", "Appeal disposed"][i % 5]}\tREF-${1000 + i}`;
});
const LEDGER = [
  "# Taluk ledger extract",
  "",
  "Register extract for the quarter, reproduced from the office tabulation.",
  "",
  "Date\tEvent\tReference",
  ...ledgerRows,
  "",
  "Certified copy issued by the records clerk.",
].join("\n");

describe("skill eval: naive vs SKILL.md loop", () => {
  test("letter: colon headings, absorbed paragraph, no footer", async () => {
    const raw = read("eval-letter.md");
    const naive = await runArm({ raw, mode: "naive" });
    const skill = await runArm({ raw, mode: "skill" });
    record("letter", naive, skill);
    expect(skill.structural.defects).toBe(0);
    expect(score(skill)).toBeLessThan(score(naive));
    // Tolerances were 8 minor units under the old rail; the wallet is
    // micros, so the same bound is 80,000 micros.
    expect(skill.micros).toBeLessThanOrEqual(naive.micros + 80000);
  }, 60000);

  test("ledger: tab pseudo-table over two pages", async () => {
    const naive = await runArm({ raw: LEDGER, mode: "naive" });
    const skill = await runArm({ raw: LEDGER, mode: "skill" });
    record("ledger", naive, skill);
    expect(skill.findings.filter((f) => f.severity === "error")).toHaveLength(0);
    expect(skill.structural.defects).toBe(0);
    expect(score(skill)).toBeLessThan(score(naive));
  }, 60000);

  test("wide table: portrait overflow vs skill landscape", async () => {
    const raw = read("eval-wide.md");
    const naive = await runArm({ raw, mode: "naive" });
    const skill = await runArm({ raw, mode: "skill" });
    record("wide-table", naive, skill);
    expect(skill.findings.filter((f) => f.severity === "error")).toHaveLength(0);
    expect(skill.params.orientation).toBe("landscape");
    expect(score(skill)).toBeLessThan(score(naive));
  }, 60000);

  test("control: already-clean draft costs the same either way", async () => {
    const raw = read("eval-control.md");
    const naive = await runArm({ raw, mode: "naive" });
    const skill = await runArm({ raw, mode: "skill" });
    record("control", naive, skill);
    expect(score(naive)).toBe(score(skill));
    expect(Math.abs(skill.micros - naive.micros)).toBeLessThanOrEqual(80000);
  }, 60000);
});
