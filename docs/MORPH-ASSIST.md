# FlatWrite Assist (Morph)

In-product AI document assist powered by Morph:

| Step | Product | Role |
| --- | --- | --- |
| 1 | **Reflex** | Block jailbreak / NSFW; flag incomplete custom instructions |
| 2 | **Model Router** | Classify difficulty → pick Fast Model tier |
| 3 | **Compact** | Shrink long docs before generation (never the active selection) |
| 4 | **Fast Models** | Generate rewrite / shorten / fix / custom edit |

## Deploy

Worker source: `workers/flatwrite-assist/`

```bash
cd workers/flatwrite-assist
bunx wrangler secret put API_KEY        # operator key (server-to-server)
bunx wrangler secret put MORPH_API_KEY  # from https://morphllm.com/dashboard/api-keys
bunx wrangler deploy
```

DNS: `wrangler.toml` routes `flatwrite.creds.im/v1/assist*` (creds.im
surface) and `assist.flatwrite.md/*` (legacy, kept for cutover).

Optional vars:

- `MORPH_BASE_URL` (default `https://api.morphllm.com/v1`; local
  integration stubs it to a loopback server)
- `MORPH_MODEL_EASY` / `MORPH_MODEL_MEDIUM` / `MORPH_MODEL_HARD`

Default tiers:

| Tier | Model ID |
| --- | --- |
| easy | `morph-qwen36-27b` |
| medium | `morph-minimax27-230b` |
| hard | `morph-glm52-744b` |

## Auth

Three paths, dispatched by surface:

- **`creds_live_…` key** (`Authorization: Bearer` or `X-Api-Key`) on the
  `/v1/*` surface — metered through the `BILLING` service binding
  (creds-billing `BillingRPC`): authorize with the flat estimate → run →
  commit the actual token count (500-token fallback when usage is
  absent), release on failure. No CORS headers for it.
- **Browser:** `POST /v1/assist/token` (creds host) or `/mcp-token`
  (legacy) with a trusted Origin → short-lived `X-Mcp-Token`
  (scope `assist`), free.
- **Server / MCP:** operator `X-Api-Key` (rejected if `Origin` is present),
  unmetered.

Trusted origins: `https://flatwrite.md`, `https://www.flatwrite.md`, `*.flatwrite.md`, localhost.

## API

### `GET /v1/assist/health` (or `/health` on the legacy host)

```json
{ "ok": true, "service": "flatwrite-assist", "morphConfigured": true }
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
- `model`, `routing`, `compacted`, `usage`, `reflex`

Errors use `{ ok: false, error: { code, message, retryable } }` — billing
failures add `available_micros` on 402s and map to `UNAUTHORIZED` /
`FORBIDDEN` / `INSUFFICIENT_CREDITS` / `BILLING_UNAVAILABLE`.

Rate limit: 10 req/min/IP (token mint and assist separately).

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

Mocks Morph HTTP; no live key required. For the metered path,
`creds-billing` must run locally too — the `BILLING` service binding
resolves through wrangler's dev registry (see
`scripts/creds-integration.mjs`).

## Security notes

- `MORPH_API_KEY` never leaves the Worker
- Reflex pre-filter on every call
- Markdown size caps enforced in `schema.js`
- Do not log full document bodies in production logs
