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
 * Delivery transport failures in the MCP clients.
 *
 * A connection that closes AFTER the response headers arrive rejects in
 * response.text() — and for a delivery post that is precisely the
 * lost-reply case postDeliveryWithRetries exists for. The read failure
 * must surface as a retryable SERVICE_UNAVAILABLE result inside the
 * retry loop, never as an exception escaping the tool handler. Both
 * clients — the stdio server and the hosted worker — share the contract,
 * so both are driven through the same scenario.
 */

import { describe, test, expect, afterEach } from "bun:test";

import { registerPdfProjectTools } from "../mcp/flatwrite-render-server/src/tools/pdfProject.js";
import { registerPdfProjectTools as registerWorkerTools } from "../workers/flatwrite-mcp/src/pdfProject.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fakeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, { config, handler });
    },
  };
}

/** A response whose body read fails mid-stream — the interrupted reply. */
function droppedBodyResponse(status) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
      controller.error(new Error("socket closed mid-body"));
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const RENDER_PAYLOAD = {
  ok: true,
  pageCount: 1,
  bytes: 100,
  sha256: "ab".repeat(32),
  engine: "pagedjs",
  engineVersion: "0.x",
  layout: { pages: [] },
  lint: { findings: [] },
  pdfBase64: Buffer.from("%PDF-fake").toString("base64"),
};

for (const [surface, register] of [
  ["stdio server", registerPdfProjectTools],
  ["hosted worker", registerWorkerTools],
]) {
  describe(`delivery body-read failure (${surface})`, () => {
    test("a dropped response body retries the exact bytes, then fails as a typed tool error", async () => {
      const server = fakeServer();
      const config = surface === "hosted worker"
        ? {
            RENDER_PDF_URL: "http://render.test",
            DELIVER_URL: "http://deliver.test",
            credsKey: "creds_live_test",
            // The hosted worker forwards the caller's key per request
            // and gates the tools on the caller actually having one.
            authKind: "creds",
          }
        : {
            renderUrl: "http://render.test",
            deliverUrl: "http://deliver.test",
            credsKey: "creds_live_test",
          };
      // The stdio registrar takes the config object; the hosted worker
      // registrar takes an env() thunk in the same shape.
      register(server, surface === "hosted worker" ? () => config : config);

      let deliverCalls = 0;
      globalThis.fetch = async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/deliver")) {
          deliverCalls += 1;
          return droppedBodyResponse(200);
        }
        if (pathname.endsWith("/layout") || pathname.endsWith("/render")) {
          return new Response(JSON.stringify(RENDER_PAYLOAD), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // The key-validation probe reads a project that cannot exist:
        // a live key is answered 404.
        if (pathname.includes("p_keycheck")) {
          return new Response(JSON.stringify({ error: "no such project", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        // The project lookup: an open project carrying markdown.
        return new Response(JSON.stringify({
          project: { id: "p_drop", state: "OPEN", units: 0 },
          markdown: "# hi",
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const handler = server.tools.get("render_pdf").handler;
      const result = await handler({ projectId: "p_drop" });

      // No exception escaped; the failure is a typed tool error the
      // agent can read, and the retry loop ran its full course — each
      // attempt reposting rather than throwing at the first drop.
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result);
      expect(text).toContain("SERVICE_UNAVAILABLE");
      expect(deliverCalls).toBe(3);
    }, 15000);

    test("a DELIVERED project recovers the settled artifact without rendering or charging", async () => {
      const server = fakeServer();
      const config = surface === "hosted worker"
        ? { RENDER_PDF_URL: "http://render.test", DELIVER_URL: "http://deliver.test", credsKey: "creds_live_test", authKind: "creds" }
        : { renderUrl: "http://render.test", deliverUrl: "http://deliver.test", credsKey: "creds_live_test" };
      register(server, surface === "hosted worker" ? () => config : config);

      let renderCalls = 0;
      let deliverPosts = 0;
      globalThis.fetch = async (url, init) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/deliver") && String((init && init.method) || "POST") === "POST") {
          deliverPosts += 1;
        }
        if (pathname.endsWith("/render") || pathname.endsWith("/layout")) {
          renderCalls += 1;
          return new Response(JSON.stringify(RENDER_PAYLOAD), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        if (pathname.includes("p_keycheck")) {
          return new Response(JSON.stringify({ error: "no such project", code: "NOT_FOUND" }), {
            status: 404, headers: { "Content-Type": "application/json" },
          });
        }
        // The project lookup: already delivered, artifact carried on the
        // status payload the way the deliver worker exposes it.
        return new Response(JSON.stringify({
          project: { id: "p_done", state: "DELIVERED", units: 1 },
          markdown: "# hi",
          event: { eventId: "evt_settled", micros: 20000, units: 1 },
          artifact: {
            sha256: "cd".repeat(32),
            pageCount: 2,
            size: 4321,
            url: "http://deliver.test/v1/projects/p_done/document.pdf?expires=1&token=abc",
          },
        }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      };

      const result = await server.tools.get("render_pdf").handler({ projectId: "p_done" });
      const data = result.structuredContent;
      expect(data.ok).toBe(true);
      expect(data.alreadyDelivered).toBe(true);
      expect(data.artifact.url).toContain("/document.pdf");
      expect(data.artifact.sha256).toBe("cd".repeat(32));
      expect(data.receipt.duplicate).toBe(true);
      expect(data.receipt.eventId).toBe("evt_settled");
      // The proof of recovery: nothing was rendered, nothing was posted.
      expect(renderCalls).toBe(0);
      expect(deliverPosts).toBe(0);
    }, 15000);

    test("a pending settlement refuses to render and tells the caller to retry later", async () => {
      const server = fakeServer();
      const config = surface === "hosted worker"
        ? { RENDER_PDF_URL: "http://render.test", DELIVER_URL: "http://deliver.test", credsKey: "creds_live_test", authKind: "creds" }
        : { renderUrl: "http://render.test", deliverUrl: "http://deliver.test", credsKey: "creds_live_test" };
      register(server, surface === "hosted worker" ? () => config : config);

      let renderCalls = 0;
      globalThis.fetch = async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/render") || pathname.endsWith("/layout")) {
          renderCalls += 1;
          return new Response(JSON.stringify(RENDER_PAYLOAD), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        if (pathname.includes("p_keycheck")) {
          return new Response(JSON.stringify({ error: "no such project", code: "NOT_FOUND" }), {
            status: 404, headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          project: { id: "p_held", state: "OPEN", units: 1 },
          markdown: "# hi",
          settlementPending: true,
        }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      };

      const result = await server.tools.get("render_pdf").handler({ projectId: "p_held" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe("DELIVERY_IN_PROGRESS");
      expect(result.structuredContent.error.retryable).toBe(true);
      // Rendering bytes that can only be refused would waste a full
      // render — the whole point of the short-circuit.
      expect(renderCalls).toBe(0);
    }, 15000);
  });
}
