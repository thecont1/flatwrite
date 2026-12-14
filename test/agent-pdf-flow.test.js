/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md.
 * flatwrite.md is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * For commercial, closed-source embedding, and SaaS deployment exemptions,
 * a valid Commercial License Agreement is required. Contact: sales@flatwrite.md
 */

/**
 * The metered PDF flow, end to end.
 *
 * Both surfaces — the stdio MCP server and the hosted Worker — register
 * the same four tools from the same shared definitions, so this test
 * drives one of them and pins the parity of the other.
 *
 * The stack under test is the real one: the render service produces the
 * pages, the deliver worker owns the ledger and settles each delivery on
 * the caller's creds.im wallet (here an in-memory BillingRPC stand-in).
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";

import { createRenderService } from "../scripts/render-service.mjs";
import { createBillingService } from "../scripts/billing-service.mjs";
import { registerPdfProjectTools } from "../mcp/flatwrite-render-server/src/tools/pdfProject.js";
import { registerPdfProjectTools as registerWorkerTools } from "../workers/flatwrite-mcp/src/pdfProject.js";
import { PDF_PROJECT_TOOLS } from "../public/webmcp-shared.js";

const MARKDOWN = [
  "# Quarterly note",
  "",
  "Payable **₹1,20,000** — due 06.08.2026.",
  "",
  "| Date | Event |",
  "|---|---|",
  "| 06.01.2022 | Invoice issued |",
  "| 20.04.2022 | Return filed |",
].join("\n");

const CREDS_KEY = "creds_live_localtest";
const CREDS_HEADERS = { Authorization: `Bearer ${CREDS_KEY}` };

/** A stand-in for the MCP server that just records the registrations. */
function fakeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, { config, handler });
    },
  };
}

let renderServer;
let billingServer;
let renderUrl;
let billingUrl;
let tools;

beforeAll(async () => {
  renderServer = createRenderService();
  // Explicit fixture env: the local wallet stand-in is always bound, so
  // the metered path runs without the sibling creds-billing repo. A
  // download-token secret makes the delivered artifact URL openable
  // without credentials, the way a signed URL works in production.
  billingServer = createBillingService({
    DOWNLOAD_TOKEN_SECRET: "test-download-secret",
    // Pin the wallet: the factory also reads the developer's shell env,
    // and an exported balance must never decide the flow's affordability.
    BILLING_BALANCE_MICROS: 1_000_000_000,
  });

  await new Promise((resolve) => renderServer.listen(0, resolve));
  await new Promise((resolve) => billingServer.listen(0, resolve));
  renderUrl = `http://127.0.0.1:${renderServer.address().port}`;
  billingUrl = `http://127.0.0.1:${billingServer.address().port}`;
  // Publish the artifact URL the way the demo does, so a delivered
  // document is openable rather than a hash in a receipt.
  billingServer.runtimeEnv.PUBLIC_BASE_URL = billingUrl;

  const server = fakeServer();
  registerPdfProjectTools(server, { renderUrl, deliverUrl: billingUrl, credsKey: CREDS_KEY });
  tools = server.tools;
});

afterAll(async () => {
  await new Promise((resolve) => renderServer?.close(resolve));
  await new Promise((resolve) => billingServer?.close(resolve));
});

describe("the metered PDF tools", () => {
  test("both surfaces register the same four tools with the same fields", () => {
    const stdioServer = fakeServer();
    registerPdfProjectTools(stdioServer, {
      renderUrl: "http://127.0.0.1:1",
      deliverUrl: "http://127.0.0.1:1",
      credsKey: CREDS_KEY,
    });

    const workerServer = fakeServer();
    registerWorkerTools(workerServer, () => ({}));

    const expected = ["abandon_project", "check_pdf_layout", "open_project", "render_pdf"];
    expect([...stdioServer.tools.keys()].sort()).toEqual(expected);
    expect([...workerServer.tools.keys()].sort()).toEqual(expected);

    for (const name of expected) {
      const a = Object.keys(stdioServer.tools.get(name).config.inputSchema).sort();
      const b = Object.keys(workerServer.tools.get(name).config.inputSchema).sort();
      expect(a).toEqual(b);
      expect(stdioServer.tools.get(name).config.description).toBe(
        workerServer.tools.get(name).config.description,
      );
    }

    // The shared definitions are the source of truth for both.
    expect(PDF_PROJECT_TOOLS.map((t) => t.name).sort()).toEqual(expected);
  });

  test("open_project starts the meter and charges nothing", async () => {
    const result = await tools.get("open_project").handler({ markdown: MARKDOWN, footer: true });
    const data = result.structuredContent;

    expect(data.ok).toBe(true);
    expect(data.projectId).toBeTruthy();
    // The rate is deterministic; the estimate prices the document alone
    // and is not a promise about the total.
    expect(data.rate.microsPerUnit).toBeGreaterThan(0);
    expect(data.estimate.micros).toBeGreaterThan(0);
    expect(data.estimate.breakdown).toBeTruthy();
    // The budget is the work limit.
    expect(data.budget.micros).toBeGreaterThan(data.estimate.micros);
    expect(data.pageCount).toBeGreaterThan(0);
    expect(data.pageCountSource).toBe("paginated");
    expect(data.billing).toBe("creds");
  }, 30000);

  test("the budget bounds the work: a pass past it is refused", async () => {
    const opened = await tools.get("open_project").handler({ markdown: MARKDOWN, budget: 4 });
    const projectId = opened.structuredContent.projectId;
    expect(opened.structuredContent.budget.micros).toBe(40000);

    const refused = await tools.get("check_pdf_layout").handler({ projectId, markdown: MARKDOWN });
    expect(refused.structuredContent.ok).toBe(false);
    expect(refused.structuredContent.error.code).toBe("BUDGET_EXCEEDED");

    // Raising the budget lets the meter continue.
    const allowed = await tools.get("check_pdf_layout").handler({
      projectId,
      markdown: MARKDOWN,
      budget: 500,
    });
    expect(allowed.structuredContent.ok).toBe(true);
    expect(allowed.structuredContent.billed).toBe(false);

    await tools.get("abandon_project").handler({ projectId });
  }, 30000);

  test("check_pdf_layout reports findings and bills nothing", async () => {
    const opened = await tools.get("open_project").handler({ markdown: MARKDOWN });
    const projectId = opened.structuredContent.projectId;

    const checked = await tools.get("check_pdf_layout").handler({
      projectId,
      markdown: MARKDOWN,
    });
    const data = checked.structuredContent;

    expect(data.ok).toBe(true);
    expect(data.billed).toBe(false);
    expect(Array.isArray(data.findings)).toBe(true);
    expect(data.report.pages.length).toBeGreaterThan(0);
    expect(data.runningTotal.units).toBeGreaterThanOrEqual(data.report.pages.length);
    expect(data.passCount).toBe(1);
    expect(data.budget.micros).toBeGreaterThan(0);

    await tools.get("abandon_project").handler({ projectId });
  }, 30000);

  test("render_pdf delivers once, bills once, and recovers the settled artifact without rerendering", async () => {
    const opened = await tools.get("open_project").handler({ markdown: MARKDOWN });
    const projectId = opened.structuredContent.projectId;

    await tools.get("check_pdf_layout").handler({ projectId, markdown: MARKDOWN });
    const delivered = await tools.get("render_pdf").handler({ projectId });
    const data = delivered.structuredContent;

    expect(data.ok).toBe(true);
    expect(data.artifact.pages).toBeGreaterThan(0);
    expect(data.artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The artifact is openable: the URL serves the delivered bytes.
    expect(data.artifact.url).toContain("/document.pdf");
    const fetched = await fetch(data.artifact.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toContain("application/pdf");
    const bytes = new Uint8Array(await fetched.arrayBuffer());
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe("%PDF");
    expect(data.receipt.micros).toBeGreaterThan(0);
    expect(data.receipt.eventId).toMatch(/^evt_/);
    expect(data.receipt.rail).toBe("creds");

    // The ledger holds exactly one billable event.
    const status = await fetch(`${billingUrl}/v1/projects/${projectId}`, {
      headers: CREDS_HEADERS,
    }).then((r) => r.json());
    expect(status.event).toBeTruthy();
    expect(status.pending.billable).toBe(true);

    // A second render_pdf does not render at all: the project can never
    // take a second delivery by design, so the tool recovers the settled
    // artifact instead — the caller's way back from a lost delivery
    // response. Even a markdown change cannot alter that (a new document
    // means a new project), and the original artifact comes back
    // byte-identical because nothing was re-rendered or re-delivered.
    const again = await tools.get("render_pdf").handler({
      projectId,
      markdown: `${MARKDOWN}\n\nA late addition.`,
    });
    expect(again.structuredContent.ok).toBe(true);
    expect(again.structuredContent.alreadyDelivered).toBe(true);
    expect(again.structuredContent.receipt.duplicate).toBe(true);
    expect(again.structuredContent.receipt.eventId).toBe(data.receipt.eventId);
    expect(again.structuredContent.artifact.sha256).toBe(data.artifact.sha256);
    expect(again.structuredContent.artifact.url).toContain("/document.pdf");
  }, 30000);

  test("render_pdf retries the byte-identical delivery when settlement is ambiguous", async () => {
    const opened = await tools.get("open_project").handler({ markdown: MARKDOWN });
    const projectId = opened.structuredContent.projectId;
    const billing = billingServer.runtimeEnv.BILLING;
    const realCommit = billing.commit.bind(billing);
    let attempts = 0;
    let failOnce = true;
    billing.commit = async (reservationId, accountId, request) => {
      attempts += 1;
      const result = await realCommit(reservationId, accountId, request);
      // The debit lands, then the response is lost. Retrying the exact
      // bytes must recover the duplicate settlement, never charge again.
      if (failOnce) { failOnce = false; throw new Error("rpc down"); }
      return result;
    };

    try {
      const delivered = await tools.get("render_pdf").handler({ projectId });
      expect(delivered.structuredContent.ok).toBe(true);
      expect(delivered.structuredContent.receipt.micros).toBeGreaterThan(0);
      expect(attempts).toBe(2);
    } finally {
      billing.commit = realCommit;
    }

    const status = await fetch(`${billingUrl}/v1/projects/${projectId}`, {
      headers: CREDS_HEADERS,
    }).then((r) => r.json());
    expect(status.project.state).toBe("DELIVERED");
    expect(status.event).toBeTruthy();
  }, 30000);

  test("abandon_project charges nothing", async () => {
    const opened = await tools.get("open_project").handler({ markdown: MARKDOWN });
    const projectId = opened.structuredContent.projectId;
    await tools.get("check_pdf_layout").handler({ projectId, markdown: MARKDOWN });

    const abandoned = await tools.get("abandon_project").handler({ projectId });
    expect(abandoned.structuredContent.ok).toBe(true);
    expect(abandoned.structuredContent.charged).toBe(false);

    const status = await fetch(`${billingUrl}/v1/projects/${projectId}`, {
      headers: CREDS_HEADERS,
    }).then((r) => r.json());
    expect(status.event).toBe(null);
    expect(status.pending.billable).toBe(false);
  }, 30000);

  test("an unknown project is a typed error, not a crash", async () => {
    const result = await tools.get("check_pdf_layout").handler({ projectId: "nope" });
    expect(result.structuredContent.ok).toBe(false);
    expect(result.structuredContent.error.code).toBe("PROJECT_NOT_FOUND");
  });

  test("non-creds auth cannot reach the metered tools", async () => {
    // Only a caller-held creds_live_ key may touch the metered tools.
    // The operator key and any future non-wallet kind must not become
    // a free agent tier — the anonymous X-Mcp-Token path was removed.
    const keyServer = fakeServer();
    registerWorkerTools(keyServer, () => ({ authKind: "key" }));

    for (const name of ["open_project", "check_pdf_layout", "render_pdf", "abandon_project"]) {
      const result = await keyServer.tools.get(name).handler({ projectId: "x", markdown: "# hi" });
      expect(result.structuredContent.ok).toBe(false);
      expect(result.structuredContent.error.code).toBe("ACCOUNT_REQUIRED");
    }

    // An account key reaches them.
    const credsServer = fakeServer();
    registerWorkerTools(credsServer, () => ({
      authKind: "creds",
      credsKey: CREDS_KEY,
      RENDER_PDF_URL: renderUrl,
      DELIVER_URL: billingUrl,
    }));
    const allowed = await credsServer.tools.get("open_project").handler({ markdown: "# hi" });
    expect(allowed.structuredContent.ok).toBe(true);
    expect(allowed.structuredContent.projectId).toBeTruthy();
  }, 30000);

  test("a service that is down is a typed error, not a crash", async () => {
    const brokenServer = fakeServer();
    registerWorkerTools(brokenServer, () => ({
      authKind: "creds",
      credsKey: CREDS_KEY,
      RENDER_PDF_URL: "http://127.0.0.1:1",
      DELIVER_URL: "http://127.0.0.1:1",
    }));
    const result = await brokenServer.tools.get("open_project").handler({ markdown: "# hi" });
    expect(result.structuredContent.ok).toBe(false);
    expect(result.structuredContent.error.code).toBe("SERVICE_UNAVAILABLE");
  });
});
