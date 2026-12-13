# flatwrite-mcp (Cloudflare Worker)

Streamable HTTP MCP server exposing the FlatWrite tools —
`render_markdown`, `render_markdown_from_url`, and the metered PDF
project tools (`open_project`, `check_pdf_layout`, `render_pdf`,
`abandon_project`) — at `https://flatwrite.creds.im/mcp` (legacy:
`https://mcp.flatwrite.md/mcp`).

It forwards to the public render Worker at
`https://flatwrite.creds.im/v1/render` (override `UPSTREAM_RENDER_URL`)
and to flatwrite-deliver at `https://flatwrite.creds.im` (override
`DELIVER_URL`), so a tool call produces byte-identical output to the
HTTP API surface.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/mcp` | Send a JSON-RPC request. Used for `initialize`, `tools/list`, `tools/call`. |
| `GET` | `/mcp` | Subscribe to server-initiated notifications (SSE). Requires an existing session ID. |
| `DELETE` | `/mcp` | Close a session. |
| `OPTIONS` | `/mcp` | CORS preflight. |

The Worker returns responses in JSON-RPC form when the request's
`Accept` header is `application/json, text/event-stream`. SSE mode
uses the same single-request, single-response shape.

## Auth

Three paths:

- `Authorization: Bearer creds_live_…` (or `X-Api-Key: creds_live_…`) —
  a creds.im account key. The worker is **not** metered itself: it
  forwards the caller's key to the render upstream (`Bearer`), which
  does the billing, and the same key unlocks the metered PDF project
  tools — flatwrite-deliver authorizes/commits against the caller's
  wallet. Top up at <https://billing.creds.im>.
- `X-Api-Key` — long-lived operator key, server-to-server only,
  unmetered; rejected from any caller that carries an `Origin` header.
- `X-Mcp-Token` — 60-second HMAC token minted by the render Worker's
  `/v1/render/token` (or `/mcp-token` on the legacy host). Browser-safe
  and free, but the metered PDF tools refuse it with `ACCOUNT_REQUIRED`
  — the free tier is for humans, and the paid product needs a real
  wallet.

Browser callers (requests with an `Origin` header) MUST use
`X-Mcp-Token` or a creds key; `X-Api-Key` is rejected for them.

## Client config

```yaml
mcpServers:
  flatwrite-render:
    type: streamable-http
    url: https://flatwrite.creds.im/mcp
    headers:
      Authorization: Bearer creds_live_…
```

Hermes and any other MCP client that supports the Streamable HTTP
transport can connect directly — no local Node process needed.

## DNS

The Worker routes are `flatwrite.creds.im/mcp*` (creds.im surface) and
`mcp.flatwrite.md/*` (legacy). Before the legacy route resolves, add a
DNS record:

```
mcp.flatwrite.md  CNAME  flatwrite-mcp.<account>.workers.dev
```

(or whatever Cloudflare gives for the worker's `*.workers.dev` URL
once deployed). The creds.im route lives on the creds.im zone.

## Deployment

```
cd workers/flatwrite-mcp
bun install
bunx wrangler deploy
```

The `wrangler.toml` declares both route patterns. The deploy step
uploads the bundle to Cloudflare.

## Architecture

```
Client (Hermes / Claude / curl)
       │  POST /mcp   Authorization: Bearer creds_live_…
       ▼
flatwrite.creds.im/mcp  ←  Cloudflare Worker (this directory)
       │  POST /v1/render   Authorization: Bearer creds_live_…  (forwarded)
       │  /v1/projects*     Authorization: Bearer creds_live_…  (deliver)
       ▼
flatwrite.creds.im/v1/*  ←  render / deliver Workers → creds-billing wallet
```

The MCP Worker is stateless — each request gets a fresh transport
and a fresh `McpServer` instance. This is fine for tool-call style
usage (no SSE streaming) and avoids the complexity of stateful
Workers across invocations.

For more sophisticated use cases (server-initiated notifications,
multi-step sessions), revisit session management and switch to
stateful mode.

## Test

The Node-side `mcp/flatwrite-render-server/test/streamableHttp.test.ts`
suite exercises the same handler logic against a real HTTP server.
The Worker source mirrors that handler one-to-one (same tool
registrations, same translator, same validator), so the test
coverage applies.

Run locally:

```
cd workers/flatwrite-mcp
bun install
bunx wrangler dev --local --port 8787
```

Then in another terminal:

```
curl -X POST http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer creds_live_…" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
