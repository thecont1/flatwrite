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
 * The metered PDF tools: open_project, check_pdf_layout, render_pdf,
 * abandon_project.
 *
 * Two services sit behind them and they never talk to each other:
 *
 *   the RENDER service  turns markdown into a layout report, and into PDF
 *                       bytes on delivery;
 *   the BILLING service owns the project ledger, the quote, the meter and
 *                       the rails.
 *
 * Keeping them apart means the price can be checked and re-priced
 * independently of the bytes, and it means the meter never has to trust
 * the renderer for anything but the page count.
 *
 * The flow an agent is expected to follow:
 *
 *   open_project      → rate, estimate, budget              (free)
 *   check_pdf_layout  → report + findings                    (free)
 *   ...fix, check again...
 *   render_pdf        → the PDF and a receipt                (billed)
 *   abandon_project   → nothing charged                      (free)
 */

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ALLOWED_DOC_ENGINES,
  ALLOWED_FONT_FAMILIES,
  ALLOWED_MARGINS,
  ALLOWED_ORIENTATIONS,
  ALLOWED_PAGE_SIZES,
  PDF_PROJECT_TOOLS,
  PdfProjectInputField,
  PdfProjectToolSpec,
} from '../shared/mcpShared.js';
import { renderErrorResult } from './error.js';

const DEFAULT_RENDER_URL = 'http://127.0.0.1:8788';
const DEFAULT_BILLING_URL = 'http://127.0.0.1:8789';

/** Build a Zod schema from a shared field spec, so both surfaces agree. */
function zodField(field: PdfProjectInputField): z.ZodTypeAny {
  switch (field.type) {
    case 'string':
      return z.string();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'enum':
      return z.enum(field.enumValues as [string, ...string[]]);
    default:
      return z.string();
  }
}

function zodShape(spec: PdfProjectToolSpec): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const field of spec.inputFields) {
    let type = zodField(field);
    if (field.required) {
      // A required string cannot be empty.
      if (field.type === 'string') {
        type = z.string().min(1).describe(field.description);
      } else {
        type = type.describe(field.description);
      }
    } else {
      type = type.optional().describe(field.description);
    }
    shape[field.name] = type;
  }
  return shape;
}

/** The style fields, flattened for the render service. */
function stylePayload(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  if (args.fontFamily) out.font = args.fontFamily;
  if (args.docEngine) out.engine = args.docEngine === 'none' ? 'pagedjs' : args.docEngine;
  if (args.pageSize) out.pageSize = args.pageSize;
  if (args.orientation) out.orientation = args.orientation;
  if (args.marginsLR) out.marginsLR = args.marginsLR;
  if (args.marginsTB) out.marginsTB = args.marginsTB;
  if (args.footer !== undefined) out.footer = args.footer;
  return out;
}

const STYLE_FIELDS = [
  'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'docEngine',
  'pageSize', 'orientation', 'marginsLR', 'marginsTB', 'footer',
];

/**
 * The style fields as supplied, in tool-arg shape, for billing to
 * persist on the project. undefined when the caller supplied none, so
 * a pass that only changes content does not masquerade as a style pass.
 */
function stylePatchFromArgs(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key of STYLE_FIELDS) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return Object.keys(out).length ? out : undefined;
}

/** Render-service shape of the style billing has stored on the project. */
function storedStylePayload(style: unknown) {
  if (!style || typeof style !== 'object') return {};
  return stylePayload(style as Record<string, unknown>);
}

/** Stored style with this call's explicit overrides merged over it. */
function effectiveStylePayload(storedStyle: unknown, args: Record<string, unknown>) {
  return { ...storedStylePayload(storedStyle), ...stylePayload(args) };
}

/**
 * The full effective style in tool-arg shape: stored style merged
 * with this call's explicit fields. This is what render_pdf sends
 * billing at delivery, so the billed revision is the rendered one —
 * a patch-only send would let a concurrent change to the stored
 * style silently rebind the delivery to a different revision.
 */
function effectiveStylePatch(storedStyle: unknown, args: Record<string, unknown>) {
  const merged: Record<string, unknown> = {};
  const stored = storedStyle && typeof storedStyle === 'object' && !Array.isArray(storedStyle)
    ? storedStyle as Record<string, unknown>
    : {};
  for (const key of STYLE_FIELDS) {
    if (stored[key] !== undefined) merged[key] = stored[key];
    if (args[key] !== undefined) merged[key] = args[key];
  }
  return stylePatchFromArgs(merged);
}

interface ServiceConfig {
  renderUrl: string;
  billingUrl: string;
  apiKey?: string;
  customerId?: string;
  rail?: 'metronome' | 'x402';
}

async function callService(
  url: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  method: 'GET' | 'POST' = 'POST',
): Promise<{ status: number; payload: any }> {
  let response: Response;
  try {
    response = await fetch(url.replace(/\/+$/, '') + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch (err) {
    // A service that is down is a typed error, not an exception thrown
    // out of a tool handler.
    return {
      status: 503,
      payload: {
        error: `the service at ${url} is unreachable: ${String((err as Error)?.message || err)}`,
        code: 'SERVICE_UNAVAILABLE',
      },
    };
  }
  const text = await response.text();
  let payload: any = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text };
  }
  return { status: response.status, payload };
}

function errorResult(code: string, message: string, extra?: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `${message} [${code}]` }],
    structuredContent: { ok: false, error: { code, message, ...(extra || {}) } },
  };
}

function okResult(payload: Record<string, unknown>, summary: string) {
  return {
    content: [{ type: 'text' as const, text: summary }],
    structuredContent: { ok: true, ...payload },
  };
}

export function registerPdfProjectTools(server: McpServer, config: ServiceConfig) {
  const specs = new Map<string, PdfProjectToolSpec>(
    PDF_PROJECT_TOOLS.map((t) => [t.name as string, t]),
  );

  const register = (name: string, handler: (args: any) => Promise<any>) => {
    const spec = specs.get(name)!;
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: zodShape(spec),
      },
      handler,
    );
  };

  /**
   * Load a project (with its markdown and stored style) from billing.
   * Every unsuccessful status stops here: 404 keeps its typed
   * PROJECT_NOT_FOUND; anything else (a 503 billing outage included)
   * surfaces as-is instead of rendering an empty document and letting
   * the renderer mask the real failure.
   */
  async function lookupProject(projectId: string): Promise<any> {
    const res = await callService(
      config.billingUrl,
      `/projects/${encodeURIComponent(projectId)}?include=markdown${config.customerId ? `&customerId=${encodeURIComponent(config.customerId)}` : ''}`,
      undefined,
      { 'X-Api-Key': config.apiKey || '' },
      'GET',
    );
    if (res.status === 200) {
      return {
        ok: true,
        current: (res.payload && res.payload.project) || {},
        markdown: (res.payload && res.payload.markdown) || '',
      };
    }
    if (res.status === 404) {
      return { ok: false, result: errorResult('PROJECT_NOT_FOUND', `no project ${projectId}`) };
    }
    const payload = res.payload || {};
    return {
      ok: false,
      result: errorResult(
        payload.code || 'SERVICE_UNAVAILABLE',
        payload.error || 'the project could not be loaded',
      ),
    };
  }

  /* ── open_project ──────────────────────────────────────────────────── */
  register('open_project', async (args) => {
    const markdown = String(args.markdown || '');
    if (!markdown.trim()) {
      return errorResult('INVALID_INPUT', 'markdown is required');
    }

    // Paginate first: the page count is the biggest term in the quote,
    // and it has to be the real one.
    const layout = await callService(config.renderUrl, '/layout', {
      markdown,
      ...stylePayload(args),
    });
    if (layout.status !== 200) {
      return errorResult(
        (layout.payload && layout.payload.code) || 'RENDER_FAILED',
        (layout.payload && layout.payload.error) || 'the document could not be laid out',
      );
    }

    const projectId = `p_${crypto.randomUUID()}`;
    // Budget clamp: with no caller budget, clamp the server default
    // (200 minor units) down to this account's available balance, so
    // a funded account can always open its next project (the whole
    // budget is reserved at open). A failed lookup or a non-positive
    // balance leaves the server default — its own gate then refuses
    // with the typed 402 if the account truly cannot cover it.
    let openBudget = args.budget;
    if ((openBudget === undefined || openBudget === null) && config.customerId && config.customerId !== 'anonymous') {
      try {
        const credits = await callService(
          config.billingUrl,
          `/customers/${encodeURIComponent(config.customerId)}/credits`,
          undefined,
          config.apiKey ? { 'X-Api-Key': config.apiKey } : {},
          'GET',
        );
        const available = Number(credits.payload && credits.payload.customer && credits.payload.customer.balanceMinor);
        if (credits.status === 200 && Number.isFinite(available) && available > 0) {
          openBudget = Math.min(available, 200);
        }
      } catch { /* fall through to the server default */ }
    }
    const opened = await callService(config.billingUrl, '/projects', {
      id: projectId,
      markdown,
      pages: layout.payload.pageCount,
      customerId: config.customerId,
      rail: config.rail,
      // The budget is the work limit. When the caller does not set one,
      // the billing service falls back to its default.
      budgetAmount: openBudget,
      style: stylePatchFromArgs(args),
    }, config.apiKey ? { 'X-Api-Key': config.apiKey } : {});

    if (opened.status >= 400) {
      const payload = opened.payload || {};
      return errorResult(
        payload.code || 'PROJECT_OPEN_FAILED',
        payload.error || 'the project could not be opened',
      );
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
        pageCountSource: (opened.payload.complexity && opened.payload.complexity.pageCountSource) || 'paginated',
        report: layout.payload.layout,
        findings: layout.payload.lint ? layout.payload.lint.findings : [],
        warnings: layout.payload.lint ? layout.payload.lint.warnings || [] : [],
        billing: 'free',
      },
      `Project ${projectId} opened. The meter is running; the budget is ` +
      `${opened.payload.budget ? opened.payload.budget.formatted : 'unset'}. ` +
      'Iteration is free until you deliver.',
    );
  });

  /* ── check_pdf_layout ─────────────────────────────────────────────── */
  register('check_pdf_layout', async (args) => {
    const projectId = String(args.projectId || '');
    const lookedUp = await lookupProject(projectId);
    if (!lookedUp.ok) return lookedUp.result;
    const current = lookedUp.current;
    const currentMarkdown = lookedUp.markdown;

    // A markdown change is a content pass; a style-only change is not.
    const kind = typeof args.markdown === 'string' && args.markdown !== '' ? 'content' : 'style';
    const markdown = typeof args.markdown === 'string' && args.markdown !== ''
      ? args.markdown
      : undefined;

    // A higher `budget` on this call raises the project's work limit, so
    // an agent that has run out of room can widen it and keep going.
    if (Number.isFinite(Number(args.budget)) && Number(args.budget) > 0) {
      const raised = await callService(
        config.billingUrl,
        `/projects/${encodeURIComponent(projectId)}/budget`,
        { budgetAmount: Number(args.budget) },
        config.apiKey ? { 'X-Api-Key': config.apiKey } : {},
      );
      if (raised.status >= 400) {
        const payload = raised.payload || {};
        return errorResult(payload.code || 'BUDGET_FAILED', payload.error || 'the budget could not be raised');
      }
    }

    const layout = await callService(config.renderUrl, '/layout', {
      ...(markdown !== undefined ? { markdown } : { markdown: currentMarkdown }),
      ...effectiveStylePayload(current.style, args),
    });
    if (layout.status !== 200) {
      return errorResult(
        (layout.payload && layout.payload.code) || 'RENDER_FAILED',
        (layout.payload && layout.payload.error) || 'the document could not be laid out',
      );
    }

    const passed = await callService(
      config.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/passes`,
      { kind, markdown, pages: layout.payload.pageCount, style: stylePatchFromArgs(args) },
      config.apiKey ? { 'X-Api-Key': config.apiKey } : {},
    );
    if (passed.status >= 400) {
      const payload = passed.payload || {};
      return errorResult(
        payload.code || 'PASS_FAILED',
        payload.error || 'the pass could not be recorded',
        payload.code === 'BUDGET_EXCEEDED' ? { budget: payload.budget } : undefined,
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
      `Checked. ${(layout.payload.lint && layout.payload.lint.summary) ? layout.payload.lint.summary.total : 0} finding(s). ` +
      'Nothing billed.',
    );
  });

  /* ── render_pdf ───────────────────────────────────────────────────── */
  register('render_pdf', async (args) => {
    const projectId = String(args.projectId || '');
    const lookedUp = await lookupProject(projectId);
    if (!lookedUp.ok) return lookedUp.result;
    const current = lookedUp.current;
    const currentMarkdown = lookedUp.markdown;

    const replacement = typeof args.markdown === 'string' && args.markdown !== ''
      ? args.markdown
      : undefined;
    const rendered = await callService(config.renderUrl, '/render', {
      markdown: replacement !== undefined ? replacement : currentMarkdown,
      ...effectiveStylePayload(current.style, args),
    });
    if (rendered.status !== 200) {
      return errorResult(
        (rendered.payload && rendered.payload.code) || 'RENDER_FAILED',
        (rendered.payload && rendered.payload.error) || 'the document could not be rendered',
      );
    }

    const delivered = await callService(
      config.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/deliver`,
      {
        bytesBase64: rendered.payload.pdfBase64,
        sha256: rendered.payload.sha256,
        pageCount: rendered.payload.pageCount,
        pages: rendered.payload.pageCount,
        // The exact revision that was rendered, explicitly: billing
        // meters any replacement markdown (and any style override
        // relative to its stored revision) as a pass before pricing,
        // so a concurrent project change cannot rebind this delivery
        // to a revision nobody rendered.
        markdown: replacement !== undefined ? replacement : currentMarkdown,
        style: effectiveStylePatch(current.style, args),
        payment: args.payment || undefined,
        filename: args.filename || undefined,
      },
      config.apiKey ? { 'X-Api-Key': config.apiKey } : {},
    );

    if (delivered.status === 402) {
      // The accountless rail: the challenge carries the price. Pay it and
      // call again with the proof in `payment`.
      const challenge = delivered.payload.x402 || {};
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `Payment required: ${JSON.stringify(challenge.accepts || [])} [PAYMENT_REQUIRED]`,
          },
        ],
        structuredContent: {
          ok: false,
          error: {
            code: 'PAYMENT_REQUIRED',
            message: 'pay the challenge and call render_pdf again with the proof in `payment`',
            retryable: true,
          },
          price: delivered.payload.price,
          x402: challenge,
        },
      };
    }

    if (delivered.status >= 400) {
      const payload = delivered.payload || {};
      return errorResult(payload.code || 'DELIVERY_FAILED', payload.error || 'the document could not be delivered');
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

  /* ── abandon_project ──────────────────────────────────────────────── */
  register('abandon_project', async (args) => {
    const projectId = String(args.projectId || '');
    const abandoned = await callService(
      config.billingUrl,
      `/projects/${encodeURIComponent(projectId)}/abandon`,
      {},
      config.apiKey ? { 'X-Api-Key': config.apiKey } : {},
    );
    if (abandoned.status === 404) {
      return errorResult('PROJECT_NOT_FOUND', `no project ${projectId}`);
    }
    if (abandoned.status >= 400) {
      const payload = abandoned.payload || {};
      return errorResult(payload.code || 'ABANDON_FAILED', payload.error || 'the project could not be abandoned');
    }
    return okResult(
      { projectId, voided: true, charged: false, billed: false },
      'Project abandoned. Nothing was charged.',
    );
  });
}

export { DEFAULT_RENDER_URL, DEFAULT_BILLING_URL };
