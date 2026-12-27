# flatwrite.creds.im deployment runbook

The cutover for the creds-unification merge. Everything here is ordered;
each stage has its own verification so a failure is caught where it
happens, not three stages later. Execute from the merged `main`.

## 0. Canonical secret inventory

Every secret the merged code reads, per worker. Anything in
`wrangler secret list` that is NOT in this table is legacy — see §5.

| Worker | Secrets (wrangler secret put) | Notes |
|---|---|---|
| `creds-billing` (sibling repo) | already live | the BILLING service binding target; nothing in flatwrite deploys it |
| `flatwrite-render` | `API_KEY`, `INTERNAL_RENDER_KEY` | INTERNAL_RENDER_KEY must be the SAME value the app worker verifies with |
| `flatwrite-assist` | `API_KEY`, `OPENROUTER_API_KEY` | never deployed before — fresh service. The key is an **OpenRouter** key (<https://openrouter.ai/keys>); there is no MORPH_API_KEY anywhere in the merged code — that name died with the Morph rail |
| `flatwrite-extract` | `API_KEY` | deploy with `--env production` — see stage 3 |
| `flatwrite-mcp` | `API_KEY` | PDF tools additionally need RENDER_PDF_URL — see stage 5 |
| `flatwrite-deliver` | `DOWNLOAD_TOKEN_SECRET` | creds-only surface — no operator path. Set the dedicated secret; without it the artifact tokens fall back to being signed by API_KEY, which would then need setting too |
| `flatwrite` (app worker) | `INTERNAL_RENDER_KEY`, `FLATWRITE_CREDS_KEY`, `DUSTEBIN_BASE_URL` | FLATWRITE_CREDS_KEY is the site's own funded creds_live_ key — the proxies spend it |
| Vercel project (if still serving) | `FLATWRITE_CREDS_KEY` env | the same value — the api/agent-* proxies run there identically |

`API_KEY` is the long-lived operator key, self-issued — one shared value
is fine across the workers. It never touches the wallet.

## 1. Pre-flight (no deploys)

1. Confirm `creds-billing` is live and healthy: the workers bind it as a
   service (`service = "creds-billing"`, entrypoint `BillingRPC`); a
   missing binding target fails closed as 503, not as free service.
2. Confirm the R2 bucket `flatwrite-pdfs` exists (the legacy
   flatwrite-billing worker already uses it — it should).
3. Have ready: the operator `API_KEY` value, the site's funded
   `creds_live_…` key, a fresh OpenRouter key, the INTERNAL_RENDER_KEY
   value currently on the app worker (or a new one — but then the app
   worker MUST be updated in the same cutover, which it is anyway).

## 2. Stage 1 — the metered workers (order within the stage is free)

```bash
# --config wrangler.toml on every one: wrangler merges a parent config
# when it walks up, and the repo root's wrangler.jsonc would otherwise
# try to upload the whole public/ tree with the worker (documented in
# workers/flatwrite-deliver/wrangler.toml).
cd workers/flatwrite-render   && bunx wrangler deploy --config wrangler.toml
cd ../flatwrite-assist        && bunx wrangler deploy --config wrangler.toml
cd ../flatwrite-extract       && bunx wrangler deploy --config wrangler.toml --env production   # NOTE: bare deploy has NO routes
cd ../flatwrite-deliver       && bunx wrangler deploy --config wrangler.toml
cd ../flatwrite-mcp           && bunx wrangler deploy --config wrangler.toml
```

Then the secrets, per the table in §0:

```bash
cd workers/flatwrite-render   && bunx wrangler secret put API_KEY && bunx wrangler secret put INTERNAL_RENDER_KEY
cd ../flatwrite-assist        && bunx wrangler secret put API_KEY && bunx wrangler secret put OPENROUTER_API_KEY
cd ../flatwrite-extract       && bunx wrangler secret put API_KEY --env production
cd ../flatwrite-deliver       && bunx wrangler secret put DOWNLOAD_TOKEN_SECRET
cd ../flatwrite-mcp           && bunx wrangler secret put API_KEY
```

Verify each BEFORE moving on — unauthenticated probes should fail as
typed 401/404s, proving the route and isolate are alive. (A missing
operator API_KEY does NOT fail the metered surface — the creds path is
decoupled from it — so secret verification is the real metered call
further below, not these probes. What these probes catch is a deploy
that did not land, a route that does not resolve, or a 5xxing isolate.)

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://flatwrite.creds.im/v1/render   # expect 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://flatwrite.creds.im/v1/assist   # expect 401
curl -s -o /dev/null -w '%{http_code}\n' https://flatwrite.creds.im/v1/projects/healthcheck-nonexistent -H "Authorization: Bearer creds_live_test"  # expect 401 (bad key)
curl -s https://flatwrite.creds.im/health   # deliver health — expect 200
```

And one real metered call per surface with a funded key — the FIRST
live exercise of the whole chain (identify → authorize → upstream →
commit). A handful of test calls cannot hit the stale upstream per-IP
limiter that still protects `/api/render` at this point; it disappears
with the app-worker deploy in stage 3.

**Why workers-first is safe despite the upstream limiter:** main's
`/api/render` still throttles 60/min per IP, keyed on what will be the
render worker's single egress address. That limiter would be a capacity
cliff under real traffic — but no traffic exists yet: the metered host
is unannounced and the site only starts calling it when the app worker
lands, which is the same deploy that removes the limiter. The window
never carries load.

## 3. Stage 2 — the app worker

```bash
# repo root
bunx wrangler deploy
bunx wrangler secret put INTERNAL_RENDER_KEY   # must MATCH the render worker's
bunx wrangler secret put FLATWRITE_CREDS_KEY   # the site's funded creds_live_ key
```

Verify:

1. `https://flatwrite.md` loads; a render through the page works — that
   is the browser → `/api/agent-render` → metered worker → upstream
   `/api/render` chain end to end.
2. The assist panel answers (this is also flatwrite-assist's first live
   traffic ever — watch its logs).
3. Direct agent probe: a metered `POST /v1/render` and `/v1/assist` with
   a creds key return 200s; the wallet balance decreases.

If Vercel still serves traffic: set `FLATWRITE_CREDS_KEY` there too, and
confirm the same proxy chain — XFF keying on Vercel is already correct
in the merged code.

## 4. Stage 3 — verification gate before any cleanup

Do not remove anything until ALL of these hold:

- [ ] `POST /v1/render`, `/v1/assist`, `/v1/extract` with a funded
      creds key: 200s, correct metering, balance decrements once per call.
- [ ] MCP initialize + `tools/list` against
      `https://flatwrite.creds.im/mcp` with a Bearer key; one real
      `render_markdown` roundtrip.
- [ ] The four PDF tools respond with their typed SERVICE_UNAVAILABLE
      rather than crashing — expected until a production render service
      exists (`RENDER_PDF_URL` is loopback by design; see MCP.md §14).
      If a render service IS deployed by then, set `RENDER_PDF_URL` in
      workers/flatwrite-mcp/wrangler.toml `[vars]` and run one real
      `open_project` end to end.
- [ ] Site traffic: flatwrite.md renders and assists through the
      proxies with no elevated 429/502 rates in worker logs.
- [ ] 24–48h quiet: no legacy consumer errors surfacing anywhere.

## 5. Stage 4 — cleanup, in order

1. **The legacy flatwrite-billing worker.** The migration chain in
   flatwrite-deliver's wrangler.toml is continuous with it, so deploying
   transfers the ProjectDO namespace — live objects and pending alarms
   included — rather than starting empty. But while BOTH deployments
   exist, the old worker's retention alarms still write and delete
   objects in the SAME `flatwrite-pdfs` bucket, keyed by project id:
   a legacy alarm firing for a project id a new paid project reuses
   would delete bytes the new delivery just wrote. Decommission it once
   the new deployment is verified healthy (`wrangler delete`); the
   namespace transfer only makes collision impossible if the old worker
   no longer serves. Do not leave both live indefinitely.
2. **Legacy host routes** (`render|assist|extract|mcp.flatwrite.md/*`).
   They are served by the SAME new workers, so removal is a wrangler.toml
   route deletion + redeploy per worker — no traffic migration needed,
   just confirmation nothing meaningful still calls them (check worker
   analytics per route).
3. **The misnamed app-worker secret.** See §6 — rotate first, delete
   second, in that order.
4. PR housekeeping: the description still claims "726 pass" and a live
   X-Mcp-Token free tier — both stale; edit before merge.

## 6. Rotating the misnamed secret

The situation: the `flatwrite` app worker carries a secret whose NAME is
wrong and whose VALUE is a live API key in plaintext. Because the value
is a real credential, deletion alone is not enough — whoever holds a copy
keeps working access until the issuer revokes it.

Procedure:

1. Inventory first: `cd` to the repo root and `bunx wrangler secret list`.
   Compare against §0 — the app worker should carry exactly
   INTERNAL_RENDER_KEY, FLATWRITE_CREDS_KEY, DUSTEBIN_BASE_URL. Anything
   else is the suspect.
2. Identify what the value actually unlocks before rotating — pull the
   issuer's dashboard (creds.im for a creds_live_ key, OpenRouter for an
   sk-or- key) and match by prefix/last-four if shown. Do not skip this:
   rotating the wrong credential breaks a live consumer somewhere.
3. Rotate AT THE ISSUER (revoke + reissue), not just in Cloudflare:
   - creds_live_ key → rotate in the creds.im billing dashboard
   - OpenRouter key → https://openrouter.ai/keys
   - operator API_KEY → self-issued: generate a fresh random value
     (`openssl rand -hex 32`) and distribute it to every worker that
     carries API_KEY — they share one value
4. If anything legitimate still needs the rotated value, update it with
   the NEW value first and verify it works.
5. Only then delete the misnamed secret:
   `bunx wrangler secret delete <NAME>` — and confirm the app worker
   still deploys clean and the site still renders.
6. The plaintext exposure window closes when the ISSUER revokes the old
   value, not when the secret is deleted — step 3 is the one that matters.

## 7. Webpage import (`/api/fetch-webpage`)

The webpage-import feature ships inside the apex app — no new Worker, no
new secret. `api/fetch-webpage.js` runs wherever the other `/api/*`
handlers run (Vercel serverless + the `flatwrite` Workers mirror via
`worker/index.js`), is unauthenticated and rate-limited per IP, and the
HTML→Markdown conversion happens in the visitor's browser on vendored
assets.

- **Secrets:** none required. Do not add one — the endpoint is designed
  to be callable anonymously.
- **Kill switch:** set `WEBPAGE_IMPORT_ENABLED=0` in the deployment
  environment (Vercel env var / `wrangler secret` or `[vars]` on the
  mirror) to make every request return `503 DISABLED` without a redeploy
  of code. The deep-link and Load-modal paths surface this as a normal
  import error.
- **Smoke verification after deploy:**
  1. `curl -X POST https://flatwrite.md/api/fetch-webpage -H
     'content-type: application/json' -d '{"url":"https://example.com"}'`
     returns `200` with `content-type: application/octet-stream` and
     `x-flatwrite-webpage-kind: html`.
  2. Open `https://flatwrite.md/example.com/` in a browser — the editor
     should load the page's extracted article Markdown.
  3. `curl -X POST https://flatwrite.md/api/fetch-webpage …` with a
     `flatwrite.md` URL returns `400 SELF_TARGET`.
  4. With the kill switch set, the same curl returns `503 DISABLED`.
