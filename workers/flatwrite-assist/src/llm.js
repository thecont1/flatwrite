/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md under the GNU AGPL v3.0.
 *
 * Thin OpenRouter HTTP client (no SDK) for Cloudflare Workers.
 * OpenRouter exposes an OpenAI-compatible /chat/completions API.
 */

const DEFAULT_BASE = 'https://openrouter.ai/api/v1';
export const DEFAULT_MODEL = 'openai/gpt-4.1-mini';

/**
 * @param {object} env
 * @param {{ fetch?: typeof fetch }} [deps]
 */
export function createChatClient(env, deps = {}) {
  const apiKey = env.OPENROUTER_API_KEY;
  const baseURL = (env.OPENROUTER_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
  const model = env.ASSIST_MODEL || DEFAULT_MODEL;
  const doFetch = deps.fetch || globalThis.fetch.bind(globalThis);

  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured');
  }

  /**
   * Chat completion (non-stream).
   * @returns {Promise<{ content: string, model: string, usage: object | null }>}
   */
  async function chat({ messages, max_tokens = 4096, temperature = 0.3 }) {
    const resp = await doFetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://flatwrite.md',
        'X-Title': 'FlatWrite Assist',
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens,
        temperature,
      }),
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* leave null */
    }
    if (!resp.ok) {
      const msg =
        (json && (json.error?.message || json.message || json.error)) ||
        text.slice(0, 300) ||
        `HTTP ${resp.status}`;
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      err.status = resp.status;
      err.body = json;
      throw err;
    }
    const content = json?.choices?.[0]?.message?.content ?? '';
    return {
      content: typeof content === 'string' ? content : '',
      model: json?.model || model,
      usage: json?.usage || null,
    };
  }

  return { model, chat };
}
