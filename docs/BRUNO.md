# FlatWrite Bruno v4 integration

The canonical usage guide is [`bruno/README.md`](../bruno/README.md).

## Coverage

`bruno/flatwrite-api` covers every operation in `openapi.yaml` (20 requests,
enforced by `bruno:lint`):

- **render**: `POST /v1/render`, `OPTIONS /v1/render`, `POST /v1/render/token`
- **assist**: `POST /v1/assist`, `GET /v1/assist/health`, `POST /v1/assist/token`
- **extract**: `POST /v1/extract`, `OPTIONS /v1/extract`, `POST /v1/extract/token`
- **projects**: `POST /v1/projects`, `GET /v1/projects/{id}`, `GET …/document.pdf`,
  `POST …/passes`, `POST …/budget`, `POST …/deliver`, `POST …/estimate`,
  `POST …/abandon`
- **mcp**: `POST /mcp`
- **api (flatwrite.md)**: `POST /api/fetch-document`, `POST /api/import-url` (410)

Path parameters are written OpenAPI-style (`{projectId}`) so the lint
operation check matches `openapi.yaml` exactly — substitute a real id before
running state-dependent requests. `…/deliver` embeds a minimal one-page PDF
as `bytesBase64`; it still needs a funded creds.im wallet (`FW_API_KEY`) and
an OPEN project to return 200.

`bruno/flatwrite-webmcp` contains:

- four executable HTTP requests (`render_markdown`, two auth modes for `assist_document`, `create_share_link`)
- one skipped contract for `list_render_options`, because no HTTP endpoint exists
- nine skipped browser-only side-effect contracts from `public/webmcp-tools.js`

## Design corrections discovered during porting

The planning counts were stale. `public/webmcp-tools.js` currently exposes 12 document tools: two render/discovery tools, nine browser/editor tools (including browser-mode sharing), and `assist_document`. Counting two HTTP auth flavours and the HTTP share adapter produces five planned HTTP files, but only four map to real endpoints.

Token issuers are not interchangeable. Assist uses HMAC scope `assist`; Render and Extract use `mcp`. On the creds.im surface the issuers are `POST /v1/{service}/token` on `flatwrite.creds.im` (legacy `*.flatwrite.md` hosts still answer `/mcp-token`); collection pre-request scripts therefore choose the issuer path from the request URL and cache separate token/expiry variables.

The token workers require `Origin`, return a 60-second token, and encode `expiresAt` as seconds since Unix epoch. A millisecond comparison would refresh every token immediately.

Transient token and retry state uses Bruno runtime variables. `bru.setCollectionVar`
persists mutations into `collection.bru` in CLI v4 and must never hold credentials.

The share handler is `POST /api/share`, not `/share`, and returns `{ key }`. The richer WebMCP share envelope is assembled in browser code.

## Regeneration policy

`bun run bruno:import` writes to `bruno/.openapi-import/`. Never import directly over `bruno/flatwrite-api`; the importer cannot preserve the manual auth, host routing, multipart fixture, tests, and retry behavior.

After changing `openapi.yaml`:

1. Run `bun run bruno:import`.
2. Diff `bruno/.openapi-import` against `bruno/flatwrite-api`.
3. Port intentional operation/schema changes — `bruno:lint` fails until the collection covers every OpenAPI operation exactly once.
4. Run `bun run bruno:lint`.
5. With `FW_API_KEY` set to a `creds_live_…` key (or the operator key), run the relevant requests.

## Secret handling

`Local.bru` and `.openapi-import/` are gitignored. Committed `example.bru` files contain placeholders only. Shell interpolation is `{{process.env.FW_API_KEY}}`.

The validator must not require `Local.bru` to exist: it is intentionally absent
from a clean clone. Bruno Desktop users copy `example.bru` to `Local.bru` and
store their machine-local key there, or launch Desktop from a shell exporting
`FW_API_KEY`.
