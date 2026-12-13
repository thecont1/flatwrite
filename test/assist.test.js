/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * Tests for flatwrite-assist schema, pipeline, and Worker auth.
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import {
  parseAssistRequest,
  applyScope,
  extractMarkdownOutput,
  ASSIST_MODES,
} from '../workers/flatwrite-assist/src/schema.js';
import { buildMessages } from '../workers/flatwrite-assist/src/prompts.js';
import { runAssistPipeline } from '../workers/flatwrite-assist/src/pipeline.js';
import { createChatClient, DEFAULT_MODEL } from '../workers/flatwrite-assist/src/llm.js';
import { mintToken } from '../public/webmcp-shared.js';

const KEY = 'test-assist-api-key';
const OPENROUTER = 'test-openrouter-key';

// ── schema ───────────────────────────────────────────────────────────────

describe('parseAssistRequest', () => {
  test('accepts rewrite with markdown only', () => {
    const r = parseAssistRequest({ mode: 'rewrite', markdown: '# Hi\n\nworld' });
    expect(r.ok).toBe(true);
    expect(r.value.mode).toBe('rewrite');
    expect(r.value.selection).toBe(null);
  });

  test('defaults mode to rewrite when omitted', () => {
    const r = parseAssistRequest({ markdown: '# Hi\n\nworld' });
    expect(r.ok).toBe(true);
    expect(r.value.mode).toBe('rewrite');
  });

  test('requires instruction for custom', () => {
    const r = parseAssistRequest({ mode: 'custom', markdown: 'x' });
    expect(r.ok).toBe(false);
    expect(r.body.error.code).toBe('MISSING_INSTRUCTION');
  });

  test('rejects unknown mode', () => {
    const r = parseAssistRequest({ mode: 'explode', markdown: 'x' });
    expect(r.ok).toBe(false);
    expect(r.body.error.code).toBe('INVALID_MODE');
  });

  test('parses selection and slices text', () => {
    const md = 'aaaBBBBccc';
    const r = parseAssistRequest({
      mode: 'shorten',
      markdown: md,
      selection: { start: 3, end: 7 },
    });
    expect(r.ok).toBe(true);
    expect(r.value.selection.text).toBe('BBBB');
  });

  test('rejects selection past end', () => {
    const r = parseAssistRequest({
      mode: 'rewrite',
      markdown: 'hi',
      selection: { start: 0, end: 99 },
    });
    expect(r.ok).toBe(false);
    expect(r.body.error.code).toBe('INVALID_SELECTION');
  });

  test('modes list is stable', () => {
    expect(ASSIST_MODES).toEqual(['custom', 'rewrite', 'shorten', 'fix_grammar']);
  });
});

describe('applyScope / extractMarkdownOutput', () => {
  test('applyScope splices selection', () => {
    expect(applyScope('aaXXbb', { start: 2, end: 4 }, 'YY')).toBe('aaYYbb');
  });

  test('extractMarkdownOutput unwraps fence', () => {
    const raw = 'Sure!\n```markdown\n# Title\n```\n';
    expect(extractMarkdownOutput(raw)).toBe('# Title');
  });
});

describe('buildMessages', () => {
  test('includes system + user with target', () => {
    const msgs = buildMessages({
      mode: 'fix_grammar',
      instruction: '',
      markdown: 'Teh cat',
      selection: null,
      options: { preserveFrontmatter: true },
      history: [],
    });
    expect(msgs[0].role).toBe('system');
    expect(msgs.at(-1).content).toContain('Teh cat');
    expect(msgs.at(-1).content).toContain('Scope: document');
  });
});

// ── llm client + pipeline with mocks ─────────────────────────────────────

function mockFetch(handler) {
  return mock(async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : {};
    const result = await handler(String(url), body, opts);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

describe('createChatClient', () => {
  test('uses the configured model and default base URL', () => {
    const client = createChatClient(
      { OPENROUTER_API_KEY: OPENROUTER },
      { fetch: mockFetch(async () => ({})) },
    );
    expect(client.model).toBe(DEFAULT_MODEL);
  });

  test('honours ASSIST_MODEL and OPENROUTER_BASE_URL overrides', async () => {
    const fetchImpl = mockFetch(async (url, body) => {
      expect(url).toBe('http://stub.local/v1/chat/completions');
      expect(body.model).toBe('anthropic/claude-haiku-4.5');
      return {
        model: body.model,
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
    });
    const client = createChatClient(
      {
        OPENROUTER_API_KEY: OPENROUTER,
        ASSIST_MODEL: 'anthropic/claude-haiku-4.5',
        OPENROUTER_BASE_URL: 'http://stub.local/v1/',
      },
      { fetch: fetchImpl },
    );
    expect(client.model).toBe('anthropic/claude-haiku-4.5');
    await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    // The assertions inside the mock only run if chat actually fetches.
    expect(fetchImpl.mock.calls.length).toBe(1);
  });

  test('throws when OPENROUTER_API_KEY is missing', () => {
    expect(() => createChatClient({}, { fetch: mockFetch(async () => ({})) })).toThrow(
      'OPENROUTER_API_KEY',
    );
  });
});

describe('runAssistPipeline', () => {
  test('happy path rewrite', async () => {
    const fetchImpl = mockFetch(async (url, body) => {
      if (url.includes('/chat/completions')) {
        expect(body.model).toBe(DEFAULT_MODEL);
        expect(body.messages[0].role).toBe('system');
        return {
          model: body.model,
          choices: [{ message: { content: '```markdown\n# Hello world\n```' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
      }
      throw new Error('unexpected ' + url);
    });
    const client = createChatClient({ OPENROUTER_API_KEY: OPENROUTER }, { fetch: fetchImpl });
    const result = await runAssistPipeline(
      {
        mode: 'rewrite',
        instruction: '',
        markdown: '# Hello\n\nworld',
        selection: null,
        options: { maxOutputTokens: 256, preserveFrontmatter: true },
        history: [],
      },
      client,
    );
    expect(result.ok).toBe(true);
    expect(result.body.markdown).toBe('# Hello world');
    expect(result.body.model).toBe(DEFAULT_MODEL);
    expect(result.body.usage.totalTokens).toBe(15);
  });

  test('selection scope returns spliced full markdown + piece', async () => {
    const fetchImpl = mockFetch(async (url) => {
      if (url.includes('/chat/completions')) {
        return {
          choices: [{ message: { content: 'FIXED' } }],
          usage: {},
        };
      }
      throw new Error('unexpected ' + url);
    });
    const client = createChatClient({ OPENROUTER_API_KEY: OPENROUTER }, { fetch: fetchImpl });
    const md = 'aaaBBBBccc';
    const result = await runAssistPipeline(
      {
        mode: 'fix_grammar',
        instruction: '',
        markdown: md,
        selection: { start: 3, end: 7, text: 'BBBB' },
        options: { maxOutputTokens: 128, preserveFrontmatter: true },
        history: [],
      },
      client,
    );
    expect(result.ok).toBe(true);
    expect(result.body.scope).toBe('selection');
    expect(result.body.piece).toBe('FIXED');
    expect(result.body.markdown).toBe('aaaFIXEDccc');
  });

  test('empty model output → EMPTY_MODEL_OUTPUT', async () => {
    const fetchImpl = mockFetch(async () => ({
      choices: [{ message: { content: '' } }],
      usage: {},
    }));
    const client = createChatClient({ OPENROUTER_API_KEY: OPENROUTER }, { fetch: fetchImpl });
    const result = await runAssistPipeline(
      {
        mode: 'rewrite',
        instruction: '',
        markdown: '# Hi',
        selection: null,
        options: { maxOutputTokens: 128, preserveFrontmatter: true },
        history: [],
      },
      client,
    );
    expect(result.ok).toBe(false);
    expect(result.body.error.code).toBe('EMPTY_MODEL_OUTPUT');
  });

  test('upstream error → LLM_CHAT_FAILED with status passthrough', async () => {
    const fetchImpl = mockFetch(async () => {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
      });
    });
    const client = createChatClient({ OPENROUTER_API_KEY: OPENROUTER }, { fetch: fetchImpl });
    const result = await runAssistPipeline(
      {
        mode: 'rewrite',
        instruction: '',
        markdown: '# Hi',
        selection: null,
        options: { maxOutputTokens: 128, preserveFrontmatter: true },
        history: [],
      },
      client,
    );
    expect(result.ok).toBe(false);
    expect(result.body.error.code).toBe('LLM_CHAT_FAILED');
    expect(result.status).toBe(429);
  });
});

// ── Worker HTTP ──────────────────────────────────────────────────────────

describe('assist Worker HTTP', () => {
  const originalFetch = globalThis.fetch;
  let llmHandler;

  beforeEach(() => {
    llmHandler = null;
    globalThis.fetch = mock(async (url, opts) => {
      if (String(url).includes('openrouter.ai') && llmHandler) {
        return llmHandler(url, opts);
      }
      return new Response('unexpected', { status: 500 });
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function loadWorker() {
    return import(`../workers/flatwrite-assist/src/index.js?t=${Date.now()}`);
  }

  function workerEnv(extra = {}) {
    return { API_KEY: KEY, OPENROUTER_API_KEY: OPENROUTER, ...extra };
  }

  test('rejects unauthenticated assist', async () => {
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      new Request('https://assist.flatwrite.md/assist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'rewrite', markdown: 'x' }),
      }),
      workerEnv(),
    );
    expect(resp.status).toBe(401);
  });

  test('rejects browser X-Api-Key', async () => {
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      new Request('https://assist.flatwrite.md/assist', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://flatwrite.md',
          'X-Api-Key': KEY,
        },
        body: JSON.stringify({ mode: 'rewrite', markdown: 'x' }),
      }),
      workerEnv(),
    );
    expect(resp.status).toBe(401);
    const body = await resp.json();
    expect(body.error.code).toBe('API_KEY_NOT_ALLOWED_FROM_BROWSER');
  });

  test('accepts X-Api-Key server-to-server and returns assist result', async () => {
    llmHandler = async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'OK md' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 },
      );
    };

    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      new Request('https://assist.flatwrite.md/assist', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': KEY,
        },
        body: JSON.stringify({ mode: 'rewrite', markdown: '# A' }),
      }),
      workerEnv(),
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.markdown).toBe('OK md');
  });

  test('accepts mint token + X-Mcp-Token from trusted origin', async () => {
    llmHandler = async () => {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'tok' } }], usage: {} }),
        { status: 200 },
      );
    };

    const { default: worker } = await loadWorker();
    const { token } = await mintToken(KEY, 60, 'assist');
    const resp = await worker.fetch(
      new Request('https://assist.flatwrite.md/assist', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://flatwrite.md',
          'X-Mcp-Token': token,
        },
        body: JSON.stringify({ mode: 'shorten', markdown: 'long text here' }),
      }),
      workerEnv(),
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(resp.headers.get('Access-Control-Allow-Origin')).toBe('https://flatwrite.md');
  });

  test('health endpoint', async () => {
    const { default: worker } = await loadWorker();
    const resp = await worker.fetch(
      new Request('https://assist.flatwrite.md/health', { method: 'GET' }),
      workerEnv(),
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.service).toBe('flatwrite-assist');
    expect(body.llmConfigured).toBe(true);
  });
});
