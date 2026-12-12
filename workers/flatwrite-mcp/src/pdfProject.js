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
 * The metered PDF tools on the hosted MCP surface.
 *
 * The tool definitions come from the shared module, so this file and the
 * stdio server cannot drift apart: same names, same fields, same
 * descriptions. Only the transport differs — the Worker calls the render
 * and billing services over HTTPS instead of over localhost.
 */

import { z } from "zod";
import { PDF_PROJECT_TOOLS } from "../../../public/webmcp-shared.js";

const DEFAULT_RENDER_URL = "http://127.0.0.1:8788";
const DEFAULT_BILLING_URL = "http://127.0.0.1:8789";

/** Build a Zod schema from a shared field spec. */
function zodField(field) {
  switch (field.type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "boolean":
      return z.boolean();
    case "enum":
      return z.enum(field.enumValues);
    default:
      return z.string();
  }
}

function zodShape(spec) {
  const shape = {};
  for (const field of spec.inputFields) {
    let type = zodField(field);
    if (field.required) {
      type = field.type === "string" ? type.min(1) : type;
    } else {
      type = type.optional();
    }
    shape[field.name] = type.describe(field.description);
  }
  return shape;
}

function stylePayload(args) {
  const out = {};
  if (args.fontFamily) out.font = args.fontFamily;
  if (args.docEngine) out.engine = args.docEngine === "none" ? "pagedjs" : args.docEngine;
  if (args.pageSize) out.pageSize = args.pageSize;
  if (args.orientation) out.orientation = args.orientation;
  if (args.marginsLR) out.marginsLR = args.marginsLR;
  if (args.marginsTB) out.marginsTB = args.marginsTB;
  if (args.footer !== undefined) out.footer = args.footer;
  return out;
}

const STYLE_FIELDS = [
  "fontFamily", "fontSize", "fontWeight", "lineHeight", "docEngine",
  "pageSize", "orientation", "marginsLR", "marginsTB", "footer",
];

/** Style fields as supplied (tool-arg shape) for billing to persist. */
function stylePatchFromArgs(args) {
  const out = {};
  for (const key of STYLE_FIELDS) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return Object.keys(out).length ? out : undefined;
}

function storedStylePayload(style) {
  if (!style || typeof style !== "object") return {};
  return stylePayload(style);
}

function effectiveStylePayload(storedStyle, args) {
  return { ...storedStylePayload(storedStyle), ...stylePayload(args) };
}

/** Full effective style (tool-arg shape) for the delivery request. */
function effectiveStylePatch(storedStyle, args) {
  const merged = {};
  const stored = storedStyle && typeof storedStyle === "object" && !Array.isArray(storedStyle) ? storedStyle : {};
  for (const key of STYLE_FIELDS) {
    if (stored[key] !== undefined) merged[key] = stored[key];
    if (args[key] !== undefined) merged[key] = args[key];
  }
  return stylePatchFromArgs(merged);
}

async function callService(url, path, body, headers = {}, method = "POST") {
  let response;
  try {
    response = await fetch(url.replace(/\/+$/, "") + path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch (err) {
    // A service that is down is a typed error, not an exception thrown
    // out of a tool handler.
    return {
      status: 503,
      payload: {
        error: `the service at ${url} is unreachable: ${String((err && err.message) || err)}`,
        code: "SERVICE_UNAVAILABLE",
      },
    };
  }
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text };
  }
  return { status: response.status, payload };
}

function errorResult(code, message, extra) {
  return {
    isError: true,
    content: [{ type: "text", text: `${message} [${code}]` }],
    structuredContent: { ok: false, error: { code, message, ...(extra || {}) } },
  };
}

function okResult(payload, summary) {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: { ok: true, ...payload },
  };
}

/**
 * Register the four metered PDF tools on an MCP server.
 * @param {object} server  an McpServer instance
 * @param {function} env   returns the per-request environment
 */
export function registerPdfProjectTools(server, env) {
  const specs = new Map(PDF_PROJECT_TOOLS.map((t) => [t.name, t]));

  const config = () => {
    const e = env() || {};
    return {
      renderUrl: e.RENDER_PDF_URL || DEFAULT_RENDER_URL,
      billingUrl: e.BILLING_URL || DEFAULT_BILLING_URL,
      apiKey: e.BILLING_API_KEY || "",
      customerId: e.CUSTOMER_ID || undefined,
      rail: e.RAIL || "metronome",
    };
  };

  /**
   * Load a project (markdown + stored style) from billing. Every
   * unsuccessful status stops here — 404 keeps PROJECT_NOT_FOUND,
   * anything else surfaces instead of rendering an empty document.
   */
  async function lookupProject(cfg, projectId) {
    const res = await callService(
      cfg.billingUrl,
      `/projects/${encodeURIComponent(projectId)}?include=markdown${cfg.customerId ? `&customerId=${encodeURIComponent(cfg.customerId)}` : ''}`,
      undefined,
      { "X-Api-Key": cfg.apiKey },
      "GET",
    );
    if (res.status === 200) {
      return {
        ok: true,
        current: (res.payload && res.payload.project) || {},
        markdown: (res.payload && res.payload.markdown) || "",
      };
    }
    if (res.status === 404) {
      return { ok: false, result: errorResult("PROJECT_NOT_FOUND", `no project ${projectId}`) };
    }
    const payload = res.payload || {};
    return {
      ok: false,
      result: errorResult(
        payload.code || "SERVICE_UNAVAILABLE",
        payload.error || "the project could not be loaded",
      ),
    };
  }

  const register = (name, handler) => {
    const spec = specs.get(name);
    if (!spec) return;
    server.registerTool(
      name,
      { title: spec.title, description: spec.description, inputSchema: zodShape(spec) },
      async (args) => {
        /* The metered PDF service is for agents running unattended. The
         * 60-second browser token is for the free tier, which is for
         * humans — it must not become a free agent tier. */
        const kind = env().authKind;
        if (kind === "token") {
          return errorResult(
            "ACCOUNT_REQUIRED",
            "the metered PDF tools need an account key, not a browser token — " +
            "the browser tier stays free for people",
          );
        }
        return handler(args);
      },
    );
  };

  register("open_project", async (args) => {
    const cfg = config();
    const markdown = String(args.markdown || "");
    if (!markdown.trim()) return errorResult("INVALID_INPUT", "markdown is required");

    const layout = await callService(cfg.renderUrl, "/layout", { markdown, ...stylePayload(args) });
    if (layout.status !== 200) {
      return errorResult(
        (layout.payload && layout.payload.code) || "RENDER_FAILED",
        (layout.payload && layout.payload.error) || "the document could not be laid out",
      );
    }

    const projectId = `p_${crypto.randomUUID()}`;
    // Budget clamp (mirrors the stdio surface): no caller budget →
    // clamp the server default (200) down to the available balance.
    let openBudget = args.budget;
    if ((openBudget === undefined || openBudget === null) && cfg.customerId && cfg.customerId !== "anonymous") {
      try {
        const credits = await callService(
          cfg.billingUrl,
          `/customers/${encodeURIComponent(cfg.customerId)}/credits`,
          undefined,
          cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
          "GET",
        );
        const available = Number(credits.payload && credits.payload.customer && credits.payload.customer.balanceMinor);
        if (credits.status === 200 && Number.isFinite(available) && available > 0) {
          openBudget = Math.min(available, 200);
        }
      } catch { /* fall through to the server default */ }
    }
    const opened = await callService(
      cfg.billingUrl,
      "/projects",
      {
        id: projectId,
        markdown,
        pages: layout.payload.pageCount,
        customerId: cfg.customerId,
        rail: cfg.rail,
        budgetAmount: openBudget,
        style: stylePatchFromArgs(args),
      },
      cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
    );
    if (opened.status >= 400) {
      const payload = opened.payload || {};
      return errorResult(payload.code || "PROJECT_OPEN_FAILED", payload.error || "the project could not be opened");
    }

    const project = opened.payload.project || {};
    return okResult(
      {
        projectId,
        rate: opened.payload.rate,
        estimate: opened.payload.complexity && opened.payload.complexity.breakdown
          ? {
            ...opened.payload.estimate,
            breakdown: opened.payload.complexity.breakdown,
            formula: opened.payload.complexity.formula,
          }
          : opened.payload.estimate,
        budget: opened.payload.budget,
        expiresAt: project.expiresAt,
        pageCount: layout.payload.pageCount,
        pageCountSource: (opened.payload.complexity && opened.payload.complexity.pageCountSource) || "paginated",
        report: layout.payload.layout,
        findings: layout.payload.lint ? layout.payload.lint.findings : [],
        billing: "free",
      },
      `Project ${projectId} opened. Iteration is free until you deliver.`,
    );
  });

  register("check_pdf_layout", async (args) => {
    const cfg = config();
    const projectId = String(args.projectId || "");
    const lookedUp = await lookupProject(cfg, projectId);
    if (!lookedUp.ok) return lookedUp.result;
    const current = lookedUp.current;
    const currentMarkdown = lookedUp.markdown;

    const kind = typeof args.markdown === "string" && args.markdown !== "" ? "content" : "style";
    const markdown = kind === "content" ? args.markdown : undefined;

    // A higher `budget` on this call raises the project's work limit.
    if (Number.isFinite(Number(args.budget)) && Number(args.budget) > 0) {
      const raised = await callService(
        cfg.billingUrl,
        `/projects/${encodeURIComponent(projectId)}/budget`,
        { budgetAmount: Number(args.budget) },
        cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
      );
      if (raised.status >= 400) {
        const payload = raised.payload || {};
        return errorResult(payload.code || "BUDGET_FAILED", payload.error || "the budget could not be raised");
      }
    }

    const layout = await callService(cfg.renderUrl, "/layout", {
      markdown: markdown !== undefined ? markdown : currentMarkdown,
      ...effectiveStylePayload(current.style, args),
    });
    if (layout.status !== 200) {
      return errorResult(
        (layout.payload && layout.payload.code) || "RENDER_FAILED",
        (layout.payload && layout.payload.error) || "the document could not be laid out",
      );
    }

    const passed = await callService(
      cfg.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/passes`,
      { kind, markdown, pages: layout.payload.pageCount, style: stylePatchFromArgs(args) },
      cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
    );
    if (passed.status >= 400) {
      const payload = passed.payload || {};
      return errorResult(
        payload.code || "PASS_FAILED",
        payload.error || "the pass could not be recorded",
        payload.code === "BUDGET_EXCEEDED" ? { budget: payload.budget } : undefined,
      );
    }

    const pending = passed.payload.pending || {};
    return okResult(
      {
        projectId,
        report: layout.payload.layout,
        findings: layout.payload.lint ? layout.payload.lint.findings : [],
        runningTotal: { units: pending.units, amount: pending.amount, currency: pending.currency },
        passCount: pending.passes,
        budget: passed.payload.budget,
        billed: false,
      },
      "Checked. " + ((layout.payload.lint && layout.payload.lint.summary) ? layout.payload.lint.summary.total : 0) + " finding(s). " +
      "Nothing billed.",
    );
  });

  register("render_pdf", async (args) => {
    const cfg = config();
    const projectId = String(args.projectId || "");
    const lookedUp = await lookupProject(cfg, projectId);
    if (!lookedUp.ok) return lookedUp.result;
    const current = lookedUp.current;
    const currentMarkdown = lookedUp.markdown;

    const replacement = typeof args.markdown === "string" && args.markdown !== "" ? args.markdown : undefined;
    const rendered = await callService(cfg.renderUrl, "/render", {
      markdown: replacement !== undefined ? replacement : currentMarkdown,
      ...effectiveStylePayload(current.style, args),
    });
    if (rendered.status !== 200) {
      return errorResult(
        (rendered.payload && rendered.payload.code) || "RENDER_FAILED",
        (rendered.payload && rendered.payload.error) || "the document could not be rendered",
      );
    }

    const delivered = await callService(
      cfg.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/deliver`,
      {
        bytesBase64: rendered.payload.pdfBase64,
        sha256: rendered.payload.sha256,
        pageCount: rendered.payload.pageCount,
        pages: rendered.payload.pageCount,
        // The exact rendered revision: billing meters replacement
        // markdown / style overrides as a pass before pricing, so a
        // concurrent project change cannot rebind this delivery.
        markdown: replacement !== undefined ? replacement : currentMarkdown,
        style: effectiveStylePatch(current.style, args),
        payment: args.payment || undefined,
        filename: args.filename || undefined,
      },
      cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
    );

    if (delivered.status === 402) {
      const challenge = delivered.payload.x402 || {};
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Payment required: ${JSON.stringify(challenge.accepts || [])} [PAYMENT_REQUIRED]`,
          },
        ],
        structuredContent: {
          ok: false,
          error: {
            code: "PAYMENT_REQUIRED",
            message: "pay the challenge and call render_pdf again with the proof in `payment`",
            retryable: true,
          },
          price: delivered.payload.price,
          x402: challenge,
        },
      };
    }

    if (delivered.status >= 400) {
      const payload = delivered.payload || {};
      return errorResult(payload.code || "DELIVERY_FAILED", payload.error || "the document could not be delivered");
    }

    const receipt = delivered.payload.receipt || {};
    return okResult(
      {
        projectId,
        artifact: {
          url: delivered.payload.url || null,
          sha256: rendered.payload.sha256,
          bytes: rendered.payload.bytes,
          pages: rendered.payload.pageCount,
        },
        report: rendered.payload.layout,
        findings: rendered.payload.lint ? rendered.payload.lint.findings : [],
        receipt: {
          eventId: receipt.eventId,
          amount: receipt.amount,
          currency: receipt.currency,
          formatted: receipt.formatted,
          rail: delivered.payload.rail,
        },
      },
      `Delivered ${rendered.payload.pageCount} page(s). ${receipt.billingPending ? `Billed ${receipt.formatted || receipt.amount} — usage recording pending.` : `Charged ${receipt.formatted || receipt.amount}.`}`,
    );
  });

  register("abandon_project", async (args) => {
    const cfg = config();
    const projectId = String(args.projectId || "");
    const abandoned = await callService(
      cfg.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/abandon`,
      {},
      cfg.apiKey ? { "X-Api-Key": cfg.apiKey } : {},
    );
    if (abandoned.status === 404) return errorResult("PROJECT_NOT_FOUND", `no project ${projectId}`);
    if (abandoned.status >= 400) {
      const payload = abandoned.payload || {};
      return errorResult(payload.code || "ABANDON_FAILED", payload.error || "the project could not be abandoned");
    }
    return okResult({ projectId, voided: true, charged: false, billed: false }, "Project abandoned. Nothing was charged.");
  });
}
