/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md under the GNU AGPL v3.0.
 *
 * Assist pipeline: a single chat completion through OpenRouter.
 */

import { buildMessages } from './prompts.js';
import { applyScope, extractMarkdownOutput } from './schema.js';

/**
 * @param {object} req - parsed assist request (parseAssistRequest value)
 * @param {ReturnType<import('./llm.js').createChatClient>} client
 */
export async function runAssistPipeline(req, client) {
  const messages = buildMessages(req);

  let chat;
  try {
    chat = await client.chat({
      messages,
      max_tokens: req.options.maxOutputTokens,
      temperature: req.mode === 'fix_grammar' ? 0.1 : 0.35,
    });
  } catch (e) {
    return {
      ok: false,
      status: e.status && e.status < 500 ? e.status : 502,
      body: {
        ok: false,
        error: {
          code: 'LLM_CHAT_FAILED',
          message: e.message || 'Model call failed',
          retryable: true,
        },
      },
    };
  }

  const piece = extractMarkdownOutput(chat.content);
  if (!piece) {
    return {
      ok: false,
      status: 502,
      body: {
        ok: false,
        error: {
          code: 'EMPTY_MODEL_OUTPUT',
          message: 'Model returned empty content',
          retryable: true,
        },
      },
    };
  }

  return success({
    req,
    piece,
    model: chat.model || client.model,
    usage: chat.usage,
    explanation: defaultExplanation(req.mode),
  });
}

function success({ req, piece, model, usage, explanation }) {
  const scope = req.selection ? 'selection' : 'document';
  const markdown =
    scope === 'selection' ? applyScope(req.markdown, req.selection, piece) : piece;

  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      markdown,
      piece,
      scope,
      explanation,
      model,
      usage: usage
        ? {
            inputTokens: usage.prompt_tokens ?? usage.input_tokens ?? null,
            outputTokens: usage.completion_tokens ?? usage.output_tokens ?? null,
            totalTokens: usage.total_tokens ?? null,
          }
        : null,
      selection: req.selection
        ? { start: req.selection.start, end: req.selection.end }
        : null,
    },
  };
}

function defaultExplanation(mode) {
  switch (mode) {
    case 'rewrite':
      return 'Rewrote for clarity.';
    case 'shorten':
      return 'Shortened while keeping key points.';
    case 'fix_grammar':
      return 'Fixed grammar and spelling.';
    default:
      return 'Applied your instruction.';
  }
}
