# FlatWrite Assist

In-product AI document assist. Each request is a single chat completion
through [OpenRouter](https://openrouter.ai) — the model rewrites,
shortens, fixes grammar, or applies a custom instruction to the target
markdown (whole document or selection).

## Deploy

Worker source: `workers/flatwrite-assist/`

```bash
cd workers/flatwrite-assist
bunx wrangler secret put API_KEY             # operator key (server-to-server)
bunx wrangler secret put OPENROUTER_API_KEY  # from https://openrouter.ai/keys
bunx wrangler deploy
```

DNS: `wrangler.toml` routes `flatwrite.creds.im/v1/assist*` (creds.im
surface) and `assist.flatwrite.md/*` (legacy, kept for cutover).

Optional vars:

- `OPENROUTER_BASE_URL` (default `https://openrouter.ai/api/v1`; local
  integration stubs it to a loopback server)
- `ASSIST_MODEL` (default `openai/gpt-4.1-mini`; any OpenRouter model id)

## Auth

Two paths, dispatched by surface:

- **`creds_live_…` key** (`Authorization: Bearer` or `X-Api-Key`) on the
  `/v1/*` surface — metered through the `BILLING` service binding
  (creds-billing `BillingRPC`): authorize with the flat estimate → run →
  commit the actual token count (500-token fallback when usage is
  absent). Definitive rejections release the hold; unknown commit
  outcomes retry the same reservation and are never blind-released.
  No CORS headers for it.
- **Server / MCP:** operator `X-Api-Key` (rejected if `Origin` is present),
  unmetered.

There is no anonymous browser-token path — every agent call is metered.
flatwrite.md's own pages reach the API through the same-origin
`/api/agent-assist` proxy, which holds the site's funded `creds_live_`
key server-side (`FLATWRITE_CREDS_KEY` env on the site deployment).

Trusted origins (CORS only — auth is still required):
`https://flatwrite.md`, `https://www.flatwrite.md`, `*.flatwrite.md`.
Dev origins are accepted only when listed in `ALLOWED_DEV_ORIGINS`
(`http://localhost:*` is not trusted by default).

## API

### `GET /v1/assist/health` (or `/health` on the legacy host)

```json
{ "ok": true, "service": "flatwrite-assist", "llmConfigured": true }
```

### `POST /v1/assist` (or `/assist` on the legacy host)

```bash
curl -s https://flatwrite.creds.im/v1/assist \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $CREDS_LIVE_KEY" \
  -d '{
    "mode": "rewrite",
    "markdown": "# Hello\n\nThis is a draft.",
    "instruction": ""
  }'
```

Modes: `rewrite` | `shorten` | `fix_grammar` | `custom` (custom requires `instruction`).

Optional `selection: { start, end, text? }` — operate on a span; response includes:

- `piece` — edited span (or full doc when no selection)
- `markdown` — full document with splice applied
- `scope` — `selection` | `document`
- `model`, `usage`, `explanation`, `selection`

Errors use `{ ok: false, error: { code, message, retryable } }` — billing
failures add `available_micros` on 402s and map to `UNAUTHORIZED` /
`FORBIDDEN` / `INSUFFICIENT_CREDITS` / `BILLING_UNAVAILABLE`.

Rate limit: 10 req/min/IP on unmetered (operator-key) traffic only.
Metered creds.im calls are bounded by the wallet rather than per-IP
throttling — behind the site's same-origin proxy every human shares the
proxy's egress address, so a per-IP ceiling on paid calls would silently
become the whole site's budget. The per-client ceiling for human traffic
lives at the proxy (`api/agent-assist.js`), keyed on the real client IP.
(The former token-mint limiter went away with the token endpoints.)

## Editor UI

Edit-mode toolbar star → panel:

1. Pick mode
2. Optional instruction
3. **Run** (selection-aware)
4. **Accept** / **Discard** — never auto-applies

Bridge: `window.__flatwrite.assistDocument({ mode, instruction, markdown?, selection? })`.

## Local test

```bash
bun test ./test/assist.test.js
```

Mocks the OpenRouter HTTP API; no live key required. For the metered path,
`creds-billing` must run locally too — the `BILLING` service binding
resolves through wrangler's dev registry (see
`scripts/creds-integration.mjs`).

## Security notes

- `OPENROUTER_API_KEY` never leaves the Worker
- Markdown size caps enforced in `schema.js`
- Do not log full document bodies in production logs
