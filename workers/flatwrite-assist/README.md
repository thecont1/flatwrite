# flatwrite-assist Worker

AI document assist for FlatWrite — a single chat completion per request
through [OpenRouter](https://openrouter.ai) (`/chat/completions`).

Serves `https://flatwrite.creds.im/v1/assist` (+ `/v1/assist/health`)
on the creds.im surface — `creds_live_…` keys are metered per token
through the `BILLING` service binding — and the legacy
`https://assist.flatwrite.md/assist` surface for cutover. There is no
anonymous browser-token path: flatwrite.md's own pages reach the API
through the same-origin `/api/agent-assist` proxy, which holds the
site's funded key server-side.

See [docs/ASSIST.md](../../docs/ASSIST.md) for API, auth, deploy, and UI details.

```bash
# secrets
bunx wrangler secret put API_KEY
bunx wrangler secret put OPENROUTER_API_KEY

# deploy
bunx wrangler deploy
```

Local:

```bash
bunx wrangler dev
# then POST http://127.0.0.1:8787/v1/assist with a creds_live_ key
# (or /assist with X-Api-Key on the dev surface)
```
