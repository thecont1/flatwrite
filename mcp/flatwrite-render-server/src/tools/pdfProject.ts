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
 *   the DELIVER service (flatwrite-deliver on flatwrite.creds.im) owns
 *                       the project ledger and settles each delivery on
 *                       the caller's shared creds.im wallet.
 *
 * Billing runs on the shared creds.im prepaid wallet: every call to the
 * deliver service carries the caller's creds_live_ key as
 * `Authorization: Bearer`, and deliver authorizes/commits against it.
 * There is no server-side billing credential and no rail selection —
 * the wallet is the only rail.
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
  PDF_PROJECT_TOOLS,
  PdfProjectInputField,
  PdfProjectToolSpec,
} from '../shared/mcpShared.js';
import { renderErrorResult } from './error.js';

const DEFAULT_RENDER_URL = 'http://127.0.0.1:8788';
const DEFAULT_DELIVER_URL = 'https://flatwrite.creds.im';
const TOP_UP_URL = 'https://billing.creds.im';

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
 * The style fields as supplied, in tool-arg shape, for deliver to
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

/** Render-service shape of the style deliver has stored on the project. */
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
 * deliver at delivery, so the billed revision is the rendered one —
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
  /** The /layout + /render (PDF bytes) service base URL. */
  renderUrl: string;
  /** The flatwrite-deliver base URL (…/v1/projects* lives under it). */
  deliverUrl: string;
  /** The caller's creds.im key (creds_live_…), sent as Bearer. */
  credsKey?: string;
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
  let text: string;
  try {
    // The body read is transport too: a connection that closes after
    // the headers arrive rejects here, and for a delivery post that is
    // precisely the lost-response case the retries exist for — it must
    // surface as a retryable 503, never as an exception out of the tool.
    text = await response.text();
  } catch (err) {
    return {
      status: 503,
      payload: {
        error: `the service at ${url} dropped the response body: ${String((err as Error)?.message || err)}`,
        code: 'SERVICE_UNAVAILABLE',
      },
    };
  }
  let payload: any = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text };
  }
  return { status: response.status, payload };
}

/**
 * Retry a delivery with the exact same PDF bytes after a 5xx. This is
 * safe by contract: the artifact digest binds the existing reservation,
 * an unknown commit is replayed on that same reservation, and an exact
 * replay after DELIVERED is read-only. A retry with newly rendered bytes
 * would not be the same delivery — Chromium embeds a creation timestamp,
 * so the bytes usually differ even for identical markdown.
 */
async function postDeliveryWithRetries(
  deliverUrl: string,
  projectId: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; payload: any }> {
  const path = `/v1/projects/${encodeURIComponent(projectId)}/deliver`;
  let result = await callService(deliverUrl, path, body, headers);
  for (const delayMs of [150, 450]) {
    if (result.status < 500) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await callService(deliverUrl, path, body, headers);
  }
  return result;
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

  const deliverUrl = config.deliverUrl || DEFAULT_DELIVER_URL;
  /** Deliver-service auth: the caller's own creds_live_ key. */
  const deliverHeaders: Record<string, string> = config.credsKey
    ? { Authorization: `Bearer ${config.credsKey}` }
    : {};

  /**
   * Prove the caller's creds key before spending a renderer pass on
   * it. Deliver authenticates every request through the same
   * identify() path, so a status read on a project that cannot exist
   * answers 404 for a live key and 401/403 for a dead one — the same
   * criteria open_project's later calls will be judged by, checked
   * before pagination starts.
   */
  async function validateCredsKey(): Promise<{ ok: true } | { ok: false; result: any }> {
    const probe = `p_keycheck_${crypto.randomUUID()}`;
    const res = await callService(
      deliverUrl,
      `/v1/projects/${encodeURIComponent(probe)}`,
      undefined,
      deliverHeaders,
      'GET',
    );
    if (res.status === 404) return { ok: true };
    const payload = res.payload || {};
    return {
      ok: false,
      result: deliverErrorResult({
        ...payload,
        code: payload.code || (res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'SERVICE_UNAVAILABLE'),
        error: payload.error || 'the creds.im key could not be verified',
      }),
    };
  }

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
   * Load a project (with its markdown and stored style) from deliver.
   * Every unsuccessful status stops here: 404 keeps its typed
   * PROJECT_NOT_FOUND; anything else (a 503 billing outage included)
   * surfaces as-is instead of rendering an empty document and letting
   * the renderer mask the real failure.
   */
  async function lookupProject(projectId: string): Promise<any> {
    const res = await callService(
      deliverUrl,
      `/v1/projects/${encodeURIComponent(projectId)}?include=markdown`,
      undefined,
      deliverHeaders,
      'GET',
    );
    if (res.status === 200) {
      return {
        ok: true,
        current: (res.payload && res.payload.project) || {},
        markdown: (res.payload && res.payload.markdown) || '',
        settlementPending: !!(res.payload && res.payload.settlementPending),
        artifact: (res.payload && res.payload.artifact) || null,
        event: (res.payload && res.payload.event) || null,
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

    // The key must survive deliver's own auth before /layout burns a
    // renderer pass — a dead key would otherwise paginate first and be
    // rejected at open.
    const keyCheck = await validateCredsKey();
    if (!keyCheck.ok) return keyCheck.result;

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
    const opened = await callService(deliverUrl, '/v1/projects', {
      id: projectId,
      markdown,
      pages: layout.payload.pageCount,
      // The budget is the work limit. When the caller does not set one,
      // the deliver service falls back to its default.
      budgetAmount: args.budget,
      style: stylePatchFromArgs(args),
    }, deliverHeaders);

    if (opened.status >= 400) {
      const payload = opened.payload || {};
      return deliverErrorResult(payload);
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
        billing: 'creds',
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
        deliverUrl,
        `/v1/projects/${encodeURIComponent(projectId)}/budget`,
        { budgetAmount: Number(args.budget) },
        deliverHeaders,
      );
      if (raised.status >= 400) {
        const payload = raised.payload || {};
        return deliverErrorResult(payload);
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
      deliverUrl,
      `/v1/projects/${encodeURIComponent(projectId)}/passes`,
      { kind, markdown, pages: layout.payload.pageCount, style: stylePatchFromArgs(args) },
      deliverHeaders,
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
        runningTotal: { units: pending.units, micros: pending.micros, formatted: pending.formatted },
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

    /* Recovery before rendering — bytes that cannot be delivered must
     * never be rendered. A DELIVERED project cannot take a second
     * delivery by design, so the only honest answer is the artifact the
     * caller already paid for: no render, no charge. This is the path
     * back from a lost delivery response — the caller does not need the
     * original bytes because the settlement is already durable. */
    if (current.state === 'DELIVERED') {
      const artifact = lookedUp.artifact || {};
      const event = lookedUp.event || {};
      return okResult(
        {
          projectId,
          alreadyDelivered: true,
          artifact: {
            url: artifact.url || null,
            sha256: artifact.sha256 || null,
            pages: artifact.pageCount != null ? artifact.pageCount : null,
          },
          receipt: {
            eventId: event.eventId || null,
            micros: event.micros != null ? event.micros : null,
            duplicate: true,
          },
        },
        'Project already delivered — this is the settled artifact, recovered without rendering or charging again. Open a new project to change the document.',
      );
    }
    /* A delivery hold means a commit outcome is still unknown and the
     * project resolves it on its own schedule: rendering now would burn
     * a full render on bytes that can only ever be refused. Tell the
     * caller to wait — the next call either recovers the settled
     * artifact above or finds the hold released and delivers normally. */
    if (lookedUp.settlementPending) {
      return errorResult(
        'DELIVERY_IN_PROGRESS',
        'a delivery of this project is still settling — its outcome resolves on its own and cannot be charged twice. Retry render_pdf later: once settled, the call returns the artifact without rendering or charging again.',
        { retryable: true },
      );
    }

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

    const delivered = await postDeliveryWithRetries(
      deliverUrl,
      projectId,
      {
        bytesBase64: rendered.payload.pdfBase64,
        sha256: rendered.payload.sha256,
        pageCount: rendered.payload.pageCount,
        pages: rendered.payload.pageCount,
        // The exact revision that was rendered, explicitly: deliver
        // meters any replacement markdown (and any style override
        // relative to its stored revision) as a pass before pricing,
        // so a concurrent project change cannot rebind this delivery
        // to a revision nobody rendered.
        markdown: replacement !== undefined ? replacement : currentMarkdown,
        style: effectiveStylePatch(current.style, args),
        filename: args.filename || undefined,
      },
      deliverHeaders,
    );

    if (delivered.status >= 500) {
      // Every attempt's outcome is unknown — the charge may have
      // landed. The caller must NOT assume failure: the project resolves
      // the settlement on its own, and a later render_pdf either
      // recovers the artifact (no rendering, no second charge) or finds
      // the hold released and delivers normally.
      const payload = (delivered.payload || {}) as Record<string, unknown>;
      return errorResult(
        (payload.code as string) || 'BILLING_UNAVAILABLE',
        `${payload.error || 'the delivery outcome is unknown'}. Do not assume the delivery failed: retry render_pdf later — if the settlement landed, the call returns the artifact without rendering or charging again.`,
        { retryable: true },
      );
    }
    if (delivered.status >= 400) {
      const payload = delivered.payload || {};
      return deliverErrorResult(payload);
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
          micros: receipt.micros,
          formatted: receipt.formatted,
          rail: delivered.payload.rail,
        },
      },
      `Delivered ${rendered.payload.pageCount} page(s). Charged ${receipt.formatted || ''}.`,
    );
  });

  /* ── abandon_project ──────────────────────────────────────────────── */
  register('abandon_project', async (args) => {
    const projectId = String(args.projectId || '');
    const abandoned = await callService(
      deliverUrl,
      `/v1/projects/${encodeURIComponent(projectId)}/abandon`,
      {},
      deliverHeaders,
    );
    if (abandoned.status === 404) {
      return errorResult('PROJECT_NOT_FOUND', `no project ${projectId}`);
    }
    if (abandoned.status >= 400) {
      const payload = abandoned.payload || {};
      return deliverErrorResult(payload);
    }
    return okResult(
      { projectId, voided: true, charged: false, billed: false },
      'Project abandoned. Nothing was charged.',
    );
  });
}

/**
 * Map a flatwrite-deliver error payload onto a tool error. The wallet's
 * 402 (insufficient_credits) gets the top-up pointer; everything else
 * passes its code and message through.
 */
function deliverErrorResult(payload: any) {
  const code = payload.code || 'DELIVERY_FAILED';
  if (code === 'INSUFFICIENT_CREDITS' || payload.code === 'insufficient_credits') {
    return errorResult(
      'INSUFFICIENT_CREDITS',
      `${payload.error || 'not enough creds.im credit'} — top up at ${TOP_UP_URL}`,
      payload.available_micros !== undefined ? { available_micros: payload.available_micros } : undefined,
    );
  }
  return errorResult(code, payload.error || 'the project request failed');
}

export { DEFAULT_RENDER_URL, DEFAULT_DELIVER_URL };
