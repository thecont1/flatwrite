#!/usr/bin/env node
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
 * FlatWrite Render MCP Server.
 *
 * Exposes two tools — `render_markdown` and `render_markdown_from_url` —
 * that POST to the public `https://flatwrite.creds.im/v1/render` endpoint.
 *
 * Configuration via environment variables:
 *   FLATWRITE_RENDER_API_KEY  required, sent as `X-Api-Key` — a creds.im
 *                             key (creds_live_…) from https://billing.creds.im
 *   FLATWRITE_RENDER_BASE_URL optional, override the default render URL
 *   FLATWRITE_CREDS_KEY       creds.im key for the metered PDF tools
 *                             (falls back to FLATWRITE_BILLING_API_KEY)
 *   FLATWRITE_DELIVER_URL     optional, override the deliver service URL
 *   FLATWRITE_RENDER_PDF_URL  optional, override the /layout + PDF render URL
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { registerRenderMarkdownTool } from './tools/renderMarkdown.js';
import { registerRenderMarkdownFromUrlTool } from './tools/renderMarkdownFromUrl.js';
import { registerAssistDocumentTool } from './tools/assistDocument.js';
import { registerPdfProjectTools, DEFAULT_RENDER_URL, DEFAULT_DELIVER_URL } from './tools/pdfProject.js';

const RENDER_URL_DEFAULT = 'https://flatwrite.creds.im/v1/render';
const ASSIST_URL_DEFAULT = 'https://flatwrite.creds.im/v1/assist';

function main(): void {
  const apiKey = process.env.FLATWRITE_RENDER_API_KEY;
  if (!apiKey) {
    process.stderr.write(
      'FATAL: FLATWRITE_RENDER_API_KEY environment variable is required.\n',
    );
    process.exit(1);
  }

  const baseUrl = process.env.FLATWRITE_RENDER_BASE_URL ?? RENDER_URL_DEFAULT;
  const assistUrl = process.env.FLATWRITE_ASSIST_BASE_URL ?? ASSIST_URL_DEFAULT;

  /* The metered PDF service. The render service turns markdown into
   * pages; the deliver service owns the project ledger and settles each
   * delivery on the caller's shared creds.im wallet. The caller's own
   * creds_live_ key is forwarded as Bearer — there is no server-side
   * billing credential and no rail selection. */
  const pdfConfig = {
    renderUrl: process.env.FLATWRITE_RENDER_PDF_URL ?? DEFAULT_RENDER_URL,
    deliverUrl: process.env.FLATWRITE_DELIVER_URL ?? DEFAULT_DELIVER_URL,
    credsKey: process.env.FLATWRITE_CREDS_KEY ?? process.env.FLATWRITE_BILLING_API_KEY,
  };

  const server = new McpServer(
    {
      name: 'flatwrite-render',
      version: '0.2.0',
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'Render markdown via the FlatWrite public render API. ' +
        'Use render_markdown for raw markdown and render_markdown_from_url ' +
        'when the markdown is hosted at a URL on an allowlisted host ' +
        '(raw.githubusercontent.com, raw.gitlab.com, bitbucket.org). ' +
        'Use assist_document to rewrite/shorten/fix markdown via Morph-powered Assist. ' +
        'To produce a finished PDF, use open_project to get the rate, a non-binding ' +
        'estimate, and a budget (the work limit), then check_pdf_layout to see what ' +
        'is wrong with the pagination. Checks are not billed per call, but completed ' +
        'passes add a small weight to the metered total and a pass past the budget ' +
        'is refused — raise the budget or deliver what you have. Iterate until the ' +
        'findings are clean, then render_pdf once: it is the only billed call, ' +
        'charged by the delivered document’s complexity. Abandoning costs nothing.',
    },
  );

  registerRenderMarkdownTool(server, apiKey, baseUrl);
  registerRenderMarkdownFromUrlTool(server, apiKey, baseUrl);
  registerAssistDocumentTool(server, apiKey, assistUrl);
  registerPdfProjectTools(server, pdfConfig);

  const transport = new StdioServerTransport();
  server
    .connect(transport)
    .catch((e: unknown) => {
      process.stderr.write(`FATAL: ${String((e as Error)?.message ?? e)}\n`);
      process.exit(1);
    });

  const shutdown = async (signal: string): Promise<void> => {
    process.stderr.write(`Received ${signal}, shutting down…\n`);
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main();
