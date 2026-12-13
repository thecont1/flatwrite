# flatwrite-render Worker

Cloudflare Worker serving the public render endpoint — a thin JSON-first
façade in front of the canonical `/api/render` handler on `flatwrite.md`.

Two surfaces, dispatched by hostname:

- `https://flatwrite.creds.im/v1/render` — the creds.im surface. A
  `creds_live_…` key (Bearer or `X-Api-Key`) is metered through the
  `BILLING` service binding (creds-billing `BillingRPC`): authorize →
  render → commit, release on failure.
- `https://render.flatwrite.md/render` — the legacy flatwrite.md surface,
unmetered, kept for cutover.

Both surfaces also accept the free browser path: `X-Mcp-Token`, a
60-second HMAC token minted by `POST /v1/render/token` (creds host) or
`POST /mcp-token` (legacy host) for trusted origins.

## Endpoints

- `POST /v1/render` / `POST /render`: `application/json` body with
  `{ markdown?, markdownUrl?, framework?, fontFamily?, theme?, fontSize?, lineHeight?, uiZoom? }`,
  or legacy `text/yaml` with `{ url, framework?, ... }` (fetches the
  markdown, then forwards as JSON). Returns `{ head, body }`.
- `POST /v1/render/token` / `POST /mcp-token`: mints the browser token.
- `OPTIONS`: 204 with CORS headers (trusted origins only).
- Any other method/path: 405 / 404.

## Auth

- `creds_live_…` — metered; see above. No CORS headers are emitted for it.
- `X-Mcp-Token` — free browser path.
- `X-Api-Key: <API_KEY>` — operator key, server-to-server only; rejected
  when an `Origin` header is present.
- Outbound calls to `/api/render` always carry an HMAC-SHA256 signature
  using `INTERNAL_RENDER_KEY`, plus a 1-second timestamp to match the
  canonical handler's replay window. The caller's credentials never
  reach upstream.

## CORS

Allowlist-only (`https://flatwrite.md` plus any `https://<sub>.flatwrite.md`
origin, and worker-specific dev allowances). Browser-safe allow-headers:
`Content-Type, X-Mcp-Token, Accept, Mcp-Session-Id, Last-Event-Id` —
`X-Api-Key` and `Authorization` are intentionally not advertised.

## Error shape

All errors are JSON with `{ error, code, retryAfter?, detail?,
available_micros? }`. Codes include `UNAUTHORIZED`, `FORBIDDEN`,
`INSUFFICIENT_CREDITS` (402, wallet shortfall), `BILLING_UNAVAILABLE`
(503, billing unreachable — fail closed), `INVALID_TOKEN`,
`MISSING_CONTENT`, `INVALID_JSON`, `INVALID_YAML`, `METHOD_NOT_ALLOWED`,
`PAYLOAD_TOO_LARGE`, `RATE_LIMIT`, `UPSTREAM_FETCH_FAILED`,
`UPSTREAM_UNREACHABLE`, `UNSUPPORTED_MEDIA_TYPE`, `MISCONFIGURED`,
`RENDER_FAILED`, `BAD_REQUEST`, `API_KEY_NOT_ALLOWED_FROM_BROWSER`,
`ORIGIN_NOT_ALLOWED`, `NOT_FOUND`.

Rate-limit headers from the upstream `/api/render` (`X-RateLimit-Limit`,
`X-RateLimit-Remaining`, `Retry-After`) are forwarded as-is.

## Local development

```bash
# from repo root
cd workers/flatwrite-render
wrangler dev
```

Requires `API_KEY` and `INTERNAL_RENDER_KEY` in `.dev.vars` (gitignored).
For the metered path, `creds-billing` must be running locally too — the
`BILLING` service binding resolves through wrangler's dev registry.
`compatibility_date` must stay ≥ 2024-04-03 or service-binding RPC
methods are not exposed.

`wrangler dev` rewrites `req.url` to the FIRST declared route's hostname,
so `flatwrite.creds.im` routes are listed first in `wrangler.toml` — local
dev then exercises the creds surface. The legacy paths remain reachable
on the dev host (both path families are served there).

## Deploy

```bash
cd workers/flatwrite-render
wrangler deploy
```

Routes to `flatwrite.creds.im/v1/render*` and `render.flatwrite.md/*`
(configured in `wrangler.toml`).
