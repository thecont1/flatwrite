# FlatWrite Bruno v4 integration

The canonical usage guide is [`bruno/README.md`](../bruno/README.md).

## Coverage

`bruno/flatwrite-api` covers every operation in `openapi.yaml` (18 requests,
enforced by `bruno:lint`):

- **render**: `POST /v1/render`, `OPTIONS /v1/render`
- **assist**: `POST /v1/assist`, `GET /v1/assist/health`
- **extract**: `POST /v1/extract`, `OPTIONS /v1/extract`
- **projects**: `POST /v1/projects`, `GET /v1/projects/{id}`, `GET …/document.pdf`,
  `POST …/passes`, `POST …/budget`, `POST …/deliver`, `POST …/estimate`,
  `POST …/abandon`
- **mcp**: `POST /mcp`
- **api (flatwrite.md)**: `POST /api/fetch-document`, `POST /api/fetch-webpage`, `POST /api/import-url` (410)

Path parameters are written OpenAPI-style (`{projectId}`) so the lint
operation check matches `openapi.yaml` exactly — substitute a real id before
running state-dependent requests. `…/deliver` embeds a minimal one-page PDF
as `bytesBase64`; it still needs a funded creds.im wallet (`FW_API_KEY`) and
an OPEN project to return 200.

`bruno/flatwrite-webmcp` contains:

- four executable HTTP requests (`render_markdown`, two auth modes for `assist_document` — creds key and the site's `/api/agent-assist` proxy — `create_share_link`)
- one skipped contract for `list_render_options`, because no HTTP endpoint exists
- nine skipped browser-only side-effect contracts from `public/webmcp-tools.js`

## Design corrections discovered during porting

The planning counts were stale. `public/webmcp-tools.js` currently exposes 12 document tools: two render/discovery tools, nine browser/editor tools (including browser-mode sharing), and `assist_document`. Counting two HTTP auth flavours and the HTTP share adapter produces five planned HTTP files, but only four map to real endpoints.

The anonymous `X-Mcp-Token` mint path was removed (forgeable-Origin security finding): every metered call now needs a `creds_live_` key, and flatwrite.md's own pages reach the API through same-origin `/api/agent-*` proxies holding the site's funded key server-side. The WebMCP collection's browser-mode assist request therefore targets `{{shareBaseUrl}}/api/agent-assist`, not the worker directly.

Transient retry state uses Bruno runtime variables. `bru.setCollectionVar`
persists mutations into `collection.bru` in CLI v4 and must never hold credentials.

The share handler is `POST /api/share`, not `/share`, and returns `{ key }`. The richer WebMCP share envelope is assembled in browser code.

## Regeneration policy

`bun run bruno:import` writes to `bruno/.openapi-import/`. Never import directly over `bruno/flatwrite-api`; the importer cannot preserve the manual auth, host routing, multipart fixture, tests, and retry behavior.

After changing `openapi.yaml`:

1. Run `bun run bruno:import`.
2. Diff `bruno/.openapi-import` against `bruno/flatwrite-api`.
3. Port intentional operation/schema changes — `bruno:lint` fails until the collection covers every OpenAPI operation exactly once.
4. Run `bun run bruno:lint`.
5. With `FW_API_KEY` set to a funded `creds_live_…` key, run the relevant requests. The project routes (`/v1/projects…`) REQUIRE a creds key — the Deliver Worker rejects the operator key with `401` before the project handler — and delivery additionally needs a funded wallet. The operator key is only an alternative on the render/assist/extract surfaces that accept it.

## Secret handling

`Local.bru` and `.openapi-import/` are gitignored. Committed `example.bru` files contain placeholders only. Shell interpolation is `{{process.env.FW_API_KEY}}`.

The validator must not require `Local.bru` to exist: it is intentionally absent
from a clean clone. Bruno Desktop users copy `example.bru` to `Local.bru` and
store their machine-local key there, or launch Desktop from a shell exporting
`FW_API_KEY`.
