# FlatWrite — webpage URL import (Solution A): megaplan

**Status:** proposed; no implementation yet.  
**Started:** 27 December 2026.  
**Owner:** Mahesh Shantaram.  
**Scope guard:** this plan implements **Solution A only**: fast import of ordinary, publicly accessible article/documentation webpages. Google Search/SERP import, browser-extension clipping, authenticated sessions, crawling, paywall/CAPTCHA bypass, and multi-document workspace semantics are out of scope.

---

## 1. Objective

Make this work:

```text
https://flatwrite.md/scroll.in/article/1097662/prashant-panjiars-ayodhya-epicentre-of-a-divide-is-a-testament-to-the-power-of-photographs
```

The user prepends `flatwrite.md/` to a simple article URL, the app opens, fetches the public HTML through a guarded edge endpoint, converts it **in the browser**, and shows clean article Markdown ready to edit. The target feel is immediate:

| Condition | realistic budget |
|---|---:|
| Conversion after HTML is present | normally 30–100 ms |
| Fast static page, favourable network | sometimes under 1 s end-to-end |
| Typical cold static import | about 0.8–2 s |
| Rendered fallback, if added later | normally 2–5+ s |

Do not promise universal sub-second cold imports. Network latency dominates; conversion is not the bottleneck.

The architectural center is **not** markdown.new, Blood Browser, or a server-side conversion service. It is:

1. server-side safe fetching of public webpage bytes;
2. browser-local extraction with Mozilla Readability;
3. browser-local Markdown transformation with Turndown + GFM;
4. FlatWrite's existing editor insertion, URL rewriting, title, sanitization, and math flows.

---

## 2. Verified current state

These are facts established during research and repo inspection:

- AnyDoc remains the document-conversion engine, but it does not expose arbitrary HTML/webpage input.
- The Load modal advertises webpage URLs, but HTML currently routes into `/api/fetch-document`, which deliberately rejects HTML with 415. Webpage import is therefore broken, not merely low quality.
- `/api/fetch-document` already has the controls needed for safe public fetching: http/https-only validation, DNS resolution checks, private/reserved IP blocking, manual redirect handling with per-hop revalidation, a redirect limit, streaming byte cap, timeout, per-IP rate limiting, raw-byte responses, no-store cache policy, and no forwarding of upstream error bodies.
- A DNS time-of-check/time-of-use gap remains because the portability layers do not expose connection-level IP pinning. The new endpoint inherits that limitation; do not claim otherwise.
- Production already serves the SPA for schemeless arbitrary paths such as `/scroll.in/article/...` in the tested topology. Raw `/https://example.com` is normalized by the edge to `/https:/example.com`.
- `wrangler.jsonc` uses SPA fallback for the Cloudflare assets topology and invokes the Worker only for `/api/*`. Vercel routing must be verified separately because filesystem routes and SPA rewrites have different precedence.
- `public/_redirects` currently contains only the two `.well-known` rewrite lines; it has **no** `/* → /index.html` catchall. The comments in `wrangler.jsonc` and `worker/index.js` that claim such a catchall are stale and must be corrected during implementation rather than copied forward as fact.
- Root `index.js` is a legacy/custom-server compatibility handler: it is not referenced by the current `vercel.json` routes, so it is not proof of live production behavior. It currently falls back to `index.html` even for unknown `/api/*` paths, while the Worker returns JSON 404. Live production probing on 27 December 2026 also returned `200 text/html` for `/api/definitely-unknown` and `/missing.js`, so SPA fallback is currently broad rather than carefully scoped. Fallback work must normalize this deliberately: unknown API paths should remain API-style failures on every serving surface.
- Existing insertion behavior that must not regress: title extraction, `rewriteMarkdownUrls`, `ensureMarkdownH1`, dirty checking, `setMarkdownUrl(sourceUrl)` for relative resources, render refresh, and the one-shot math prompt.
- `APP_SURFACE_EXPERIMENT` is currently evaluated in an IIFE when `app.js` loads, before `init()`. Therefore merely reordering share parsing inside `init()` cannot prevent an embedded target's `appsurface` query parameter from mutating localStorage; that experiment flag must be refactored behind boot-time import parsing.
- Existing share-link behavior is the safest local-storage precedent: it does not restore the current IndexedDB document and suppresses autosave until the user edits. Naively autosaving a deep-linked import could silently overwrite the user's single local document.
- Research benchmark on the target Scroll article: HTML about 139,646 chars; fetch about 528 ms; local Readability + Turndown conversion about 64–65 ms; output about 6.7k chars and substantially cleaner than markdown.new. markdown.new auto took about 1.6–1.7 s and emitted about 19.5k chars including site chrome. Browser-rendered paths were blocked for Scroll.
- Browser dependency footprint is small: Readability 89,980 bytes uncompressed / about 24.9 KB gzipped; Turndown 26,879 / about 7.4 KB gzipped; GFM plugin 4,191 / about 1.4 KB gzipped. Total is about 121 KB raw / 34 KB gzipped.
- Exact dependency versions to vendor initially: `@mozilla/readability` 0.6.0 (Apache-2.0), `turndown` 7.2.5 (MIT), `turndown-plugin-gfm` 1.0.2 (MIT). Use `linkedom` 0.18.15 only as a dev/test DOM, never as a browser dependency.
- The committed vendor tree is already stale in one place: `package.json` declares `dompurify` 3.5.0 while `public/index.html` references `/vendor/dompurify-3.2.4/purify.min.js`. Because the vendor script wipes and regenerates the whole tree from installed package versions, the first correct regeneration changes that directory and must be coordinated with the HTML/test updates rather than treated as an unrelated accident.
- Focused library probes confirmed the two non-obvious conversion constraints behind the design: Readability removes `<script type="math/tex">` content but preserves alphanumeric sentinel text inserted before extraction; Turndown 7.2.5 does not escape `<` in ordinary text nodes, doubles backslashes through its normal escaper, and collapses `<br>` line breaks inside `<pre><code>` unless a custom code-block rule reconstructs them.
- Browser probes on Chromium and WebKit corrected an earlier assumption: documents created by `DOMParser` did **not** fetch `<img>` or `<iframe>` subresources in the probe, whereas assigning HTML to a detached live-document `div.innerHTML` did fetch the image. The conversion design therefore uses `DOMParser` for all raw/extracted HTML and must not route cleanup through `innerHTML`; it does not need a lossy pre-parse regex rewrite of image attributes.

---

## 3. Product contract

### 3.1 Canonical URL grammar

Canonical user-facing form:

```text
https://flatwrite.md/<target-host>/<target-path>?<target-query>#<target-fragment>
```

Example:

```text
https://flatwrite.md/scroll.in/article/1097662/prashant-panjiars-ayodhya-epicentre-of-a-divide-is-a-testament-to-the-power-of-photographs
```

Compatibility forms that must also work because of edge normalization and user copy/paste habits:

```text
https://flatwrite.md/https:/example.com/article
https://flatwrite.md/http:/example.com/article
```

Rules:

1. A schemeless first segment is treated as a target host only when it looks like a public dotted hostname, for example `example.com`, `scroll.in`, `en.wikipedia.org`, or `example.com:8443`.
2. Schemeless targets default to `https://`.
3. `/https:/host/...` and `/http:/host/...` are repaired to `https://host/...` and `http://host/...`; scheme matching is case-insensitive even though canonical output is lowercase.
4. Do **not** add a separate `/import/<encoded-url>` grammar in v1. It adds parsing ambiguity without improving the user's prepend gesture.
5. Do **not** treat ordinary app asset/API paths as targets. Explicitly exclude `/api/*`, `/vendor/*`, static file paths, `/index.html`, empty `/`, non-dotted first segments, and schemeless first segments ending in common static asset extensions such as `.js`, `.css`, `.json`, `.png`, `.jpg`, `.svg`, `.ico`, `.woff2`, or `.map`. A rare real host with such a suffix can still be imported through the explicit `/https:/host/...` compatibility form.
6. Reject recursive/self imports for `flatwrite.md`, `www.flatwrite.md`, subdomains of `flatwrite.md`, and the trusted current deployment host at the endpoint. This prevents self-fetch loops and importing the app shell as if it were content.
7. The server remains the authority: malformed URLs, localhost/private targets, non-http(s) schemes, and private redirect targets fail there even if client parsing admits them.

### 3.2 Query and fragment reconstruction

The target's query string becomes FlatWrite's outer query string. Therefore import parsing must run before the existing `?s=` shared-document and `appsurface` handling.

Use raw location components rather than `URLSearchParams` alone:

```js
rawPath = window.location.pathname
rawSearch = window.location.search   // includes leading '?' or is empty
rawHash = window.location.hash       // includes leading '#' or is empty
```

Algorithm:

1. Strip the single leading `/` from `rawPath` and call the result `rest`. Do not decode or re-encode it.
2. If the first segment is `https:` or `http:` (case-insensitive), the compatibility form is `rest = 'https:/example.com/a'`: remove the case-insensitive `https:/`/`http:/` prefix, then construct `'<lowercase-scheme>://' + remainder` (for example `https://example.com/a`).
3. Otherwise, if the first segment is a plausible dotted public host, construct `'https://' + rest` using the entire stripped path, including its first segment.
4. Append `rawSearch` and `rawHash` verbatim to the reconstructed target.
5. Validate the reconstructed target with `new URL(...)`; failure means no import route.
6. In import mode, every query parameter belongs to the target. In particular, `?s=...` must not trigger FlatWrite's shared-document loader and `appsurface=1` must not toggle the app surface.

Fragments are never sent upstream by HTTP. Preserve them in the parsed target for exact retry/display text; the endpoint normalizes them away before fetching, so the final source-URL metadata may omit them.

### 3.3 Deep-link document lifecycle

Use share-link semantics rather than immediate autosave:

1. When an embedded target is present, do not restore the existing IndexedDB document into the editor.
2. Fetch and import the webpage into an ephemeral editor state. Because a deep link is a fresh boot and no IDB document/mode is restored, the initial presentation remains edit mode: the user asked for Markdown source, not a read-only shared-document view.
3. Suppress autosave until the user edits, exactly as shared documents do. This requires a dedicated ephemeral insertion helper: the existing `setEditorContent` dispatches `input`, and the input listener immediately re-enables/schedules autosave. The deep-link helper must assign `editor.value` without dispatching `input`, update rendering/status explicitly, set `initialEditorContent` to the imported Markdown, and leave `suppressAutosave` true.
4. Once the user edits, the imported document becomes the active autosaved document.
5. After a successful import, replace the address-bar URL with `/` so refresh does not automatically reimport and race user edits.
6. If import fails, leave IndexedDB untouched. The previous local document is still available by opening plain `flatwrite.md`. If the failure-recovery modal retries successfully, that retry inherits the same ephemeral deep-link insertion semantics; it must not silently become a normal manual import that autosaves over the previous document merely because it was retried through the modal.

This is the recommended default because it protects the user's existing single-document workspace while keeping the first-use path fast. It mirrors a precedent already in the product rather than inventing multi-document storage.

### 3.4 Load-modal lifecycle

Manual Load-from-URL behavior:

- `.html`/`.htm`/`.xhtml` or a successful probe with `text/html`/`application/xhtml+xml`/`application/html` goes directly to webpage import.
- Extensionless URLs remain document-first for backward compatibility. If `/api/fetch-document` returns the machine-readable `HTML_PAGE` rejection, retry once through `/api/fetch-webpage`.
- Known document extensions and CSVs continue through `/api/fetch-document` exactly as today.
- Direct `.md`/`.markdown`/`.txt` browser loading remains unchanged.
- A manual import that would replace current editor content keeps the existing confirmation behavior.
- Cancel/close invalidates the outstanding import generation so a late response cannot close the modal and replace content after the user has cancelled.

### 3.5 Markdown output contract

The converter returns structured data, not just a string. In this result, `markdown` means the cleaned article/body Markdown produced by conversion; document-level composition (generated title H1 plus any defense-in-depth Markdown URL rewriting) is a separate editor-integration step so ownership of the existing helpers is unambiguous:

```js
{
  markdown: string,
  title: string,
  byline: string | null,
  excerpt: string | null,
  siteName: string | null,
  publishedTime: string | null,
  finalUrl: string,
  extraction: {
    mode: 'readability' | 'semantic-fallback' | 'markdown-passthrough',
    textLength: number,
    wordCount: number,
    warnings: string[]
  }
}
```

Final composed document shape after editor integration:

```markdown
# Article title

Article body…
```

**No provenance YAML frontmatter is emitted in v1.** FlatWrite already gives frontmatter a document-settings meaning (`pageSize`, `footer`, `math`, `url`, typography keys and related knobs). Emitting a second metadata block would clutter the editor, risk collisions with that settings contract, and produce nested/duplicate frontmatter when the document is later shared. This deliberately departs from the old markdown.new-shaped output rather than preserving its accidental format.

Metadata still has a home:

- `title` feeds the editor integration's effective-title decision (with native Markdown frontmatter/H1 extraction taking precedence for passthrough), which then drives generated title-H1 insertion and toast/document title behavior;
- `finalUrl` is passed to the webpage-safe provenance setter (`setMarkdownUrl(finalUrl, { rewriteGitHub: false })` or equivalent), so FlatWrite's existing share serialization can include its supported `url:` key without converting an HTML webpage's GitHub blob URL into a raw-file URL;
- extend the IndexedDB active-document record additively with the markdown source URL and restore it, so reloading does not silently lose provenance;
- author/site/published metadata remains available in the structured conversion result for tests/diagnostics but is not inserted unless it is already part of the extracted article body.

Rules:

- Editor integration inserts at most one generated title H1 through the existing `ensureMarkdownH1` helper after receiving the converter's body/metadata; never add a second title H1 when the source already has one. Do not demote or delete source headings in v1. Keep the helper's compatibility with leading frontmatter because user-supplied/shared Markdown may still contain it.
- Rewrite relative/root-relative links and image URLs against the final redirected source URL.
- Preserve meaningful code whitespace and fence info strings where the source exposes a language class.
- Convert tables with GFM syntax.
- Strip scripts, styles, forms, iframes, templates, event-handler attributes, `javascript:` links, tracking noise, and raw HTML payloads. Do not rely on Readability as a sanitizer.
- Do not run markdown.new-specific backslash unescaping as a generic input transformation. Preserve TeX delimiters and let the existing Math Mode pipeline decide how to render them.
- Do not invent hero images or body content from `og:image` when the image is absent from the extracted article.

---

## 4. Non-goals for this implementation

- No Google Search/SERP adapter and no browser extension. That is deferred Solution B work.
- No MCP/WebMCP/agent `openDocument` webpage-import expansion in v1. This plan covers the browser app's Load/deep-link flow; agent-facing HTML import needs its own contract and tests.
- No generic rendered fallback in the first production release. Static failure is preferable to silently paying/rendering or importing a CAPTCHA page.
- No markdown.new runtime dependency. It may remain a benchmark or future explicitly disclosed provider, but not the primary path.
- No Blood Browser service. It is too operationally heavy and too slow for simple articles.
- No crawling, batch import, authenticated browsing, paywall bypass, CAPTCHA solving, cookie forwarding, or user credential forwarding.
- No server-side conversion of HTML to Markdown.
- No server-side caching in v1.
- No multi-document workspace. Deep-link imports use the existing single-active-document plus share-style ephemeral semantics.
- No deep-link import of PDF/Office/media document formats in v1. Deep links support HTML/XHTML and Markdown/plain text; users can still import document URLs manually through the existing Load modal. A document target in a deep link should fail clearly rather than being silently treated as a webpage.

---

## 5. Architecture

```text
User opens flatwrite.md/<public-webpage-url>
                │
                ▼
SPA boot parses embedded target before ?s/appsurface handling
                │
                ├───────────────┐
                ▼               ▼
POST /api/fetch-webpage    lazy-load conversion assets
SSRF guard + redirects     Readability/Turndown/GFM
                │               │
                ▼               ▼
        HTML/Markdown bytes + final URL metadata
                │
                ▼
Browser DOMParser → Readability → cleanup → Turndown/GFM
                │
                ▼
Clean H1 + absolute URLs + existing math/dirty/render flow
                │
                ▼
Editor content, autosave deferred until first user edit
```

### Endpoint choice

Use `POST /api/fetch-webpage`.

This name is intentionally parallel to `/api/fetch-document`: it fetches bytes; it does not claim to convert. Do not revive `/api/import-url` and do not weaken `/api/fetch-document`'s document-only contract.

### Provider boundary

Keep the implementation internally shaped around two narrow boundaries even though v1 has only one provider:

```text
WebpageSourceProvider: url -> { bytes, contentType, finalUrl, upstreamStatus, redirectCount, kind }
WebpageConverter:      bytes + metadata -> conversion result
```

This makes a later rendered-HTML provider possible without rewriting editor insertion. Do not build a plugin framework or expose provider choice in the UI in v1.

---

## 6. Decision ledger

| Decision | Status |
|---|---|
| Endpoint name is `/api/fetch-webpage` | resolved |
| Conversion is browser-local Readability + Turndown/GFM | resolved |
| Canonical deep link is schemeless `flatwrite.md/host/path` | resolved |
| `/https:/` and `/http:/` compatibility forms are supported | resolved |
| No `/import/<encoded-url>` form in v1 | resolved |
| No server-side result cache in v1 | resolved |
| `/api/fetch-document` remains document-only | resolved |
| URL-userinfo rejection applies to webpage import now; document-fetch behavior is unchanged pending separate compatibility review | resolved |
| Extensionless ambiguous URLs stay document-first, with one HTML retry | resolved |
| markdown.new and Blood are not production dependencies | resolved |
| Google/SERP import is out of scope | resolved |
| `WEBPAGE_IMPORT_ENABLED` values `0`/`false`/`off` are the endpoint-only operations kill switch | resolved |
| Public non-default ports remain allowed initially, as in document fetch | resolved; revisit if abuse appears |
| Deep links automatically support HTML/XHTML/Markdown/plain text, not PDF/Office/media document formats in v1; an explicit manual recovery through the Load modal may still use the existing document-import flow, but that is not part of the deep-link guarantee | resolved |
| Deep links use share-style ephemeral autosave semantics | recommended default; confirm before coding if desired |
| No provenance YAML frontmatter is emitted; source URL lives in FlatWrite state/share metadata | resolved |
| Conversion returns clean body Markdown/metadata; editor integration owns final title-H1 composition through the existing helper | resolved |
| Untrusted HTML is parsed only through inert `DOMParser` documents, never live-document `innerHTML` cleanup containers | resolved |
| Extraction fallback is bounded to one unambiguous semantic `<main>`/`<article>` candidate; there is no whole-body fallback | resolved |
| Deep-link failure opens the Load modal prefilled with the target and error | recommended default; confirm before coding if desired |

---

## 7. Implementation phases

### Phase 0 — Acceptance fixtures and measurement harness

Create synthetic fixtures under `test/fixtures/webpage-import/` rather than committing large copyrighted third-party pages:

1. `simple-article.html` — article with navigation, ads, share chrome, related/tag links, JSON-LD, byline, canonical metadata, relative links and images, plus a figure whose title/figcaption duplication must collapse to one visible caption.
2. `technical-docs.html` — multi-language fenced/indented code, JSX-looking markup inside code, ordinary prose containing entity-encoded HTML-looking text, basic and colspan/rowspan tables, nested spans in `<pre>`, syntax-highlight line-number noise, copy buttons, and inline code.
3. `lazy-media.html` — `data-src`, `srcset`, `picture/source`, figure/figcaption, data-URI placeholders, protocol-relative and root-relative media.
4. `math-article.html` — inline and display TeX delimiters, MathJax/KaTeX markup with embedded TeX annotations, MathML without a TeX annotation, backslashes that must not be normalized as markdown.new artifacts, and fenced code containing fake TeX.
5. `thin-shell.html` — large JavaScript shell with little visible text.
6. `captcha.html` — bot/verification page wording and a form.
7. `semantic-main.html` — no Readability-friendly article structure but one meaningful `<main>`.
8. `malformed.html` — broken tags/entities that must not crash conversion.
9. `hostile.html` — scripts, event handlers, meta refresh, obfuscated `javascript:` links, hostile link/image titles, tracking/data-URI payloads, and malformed nesting; required for security regression tests.
10. `markdown-response.md` — native Markdown passthrough with source frontmatter (including a usable `title`), no real document H1, a fake H1 inside fenced code, inline-code links, reference-style link definitions, and relative links.
11. `base-href.html` — a document whose `<base href>` intentionally differs from the final URL, proving effective-base resolution and preventing links from resolving against flatwrite.md.
12. `legacy-encoding.html` — a windows-1252-style fixture with no HTTP charset but a bounded meta-charset declaration, plus a header-charset variant proving the HTTP header wins.

For real sites, use a network-gated smoke script/manual checklist instead of committing full pages. The live corpus is Scroll (target), MDN, React docs, Wikipedia, example.com, an HTTP→HTTPS redirector, a thin JS app shell, and a blocked/403 page.

Add `scripts/smoke-webpage-import.mjs`, a small timing harness that records fetch time, conversion time, output size, extraction mode, and warning count locally. It performs live network smoke only when `FW_WEBPAGE_IMPORT_LIVE=1` is set; otherwise it uses local fixtures/server mocks. Do not add product telemetry.

**Done when:** fixtures exist before converter implementation and the smoke harness can print comparable measurements without requiring production deployment.

### Phase 1 — Shared public-URL fetch core

Extract the reusable parts of `api/fetch-document.js` into a CommonJS core module named `core/public-url-fetch.js`:

- `validatePublicUrl(rawUrl, options)`
- `resolveHostAddresses(hostname)`
- `recheckDnsStability(parsedUrl, validatedAddresses)`
- `fetchPublicUrl(validated, options)` with manual redirects and bounded streaming
- `getClientIp(req)` or an equivalent platform-aware helper shared by both endpoints
- `responseHeader`, `cancelUpstreamBody`, `readBodyWithCap`, and `httpError(status, message, code)` helpers; machine codes must propagate instead of being re-derived from English strings

Design requirements:

1. Preserve current `/api/fetch-document` behavior byte-for-byte except for explicitly documented additive error metadata.
2. Make max bytes, timeout, Accept header, User-Agent, redirect limit, and response admission hook configurable; the shared fetch result must expose final URL, final parsed URL, content type, body bytes, and redirect count even if the document endpoint uses only the subset it already needs.
3. Reject credentials-in-URL for the new webpage endpoint. Do not apply the same hardening to document fetch in this implementation because that would be an unrelated behavior change; record it as a separate security-compatibility follow-up rather than silently changing it in the refactor.
4. Do not log full URLs with query strings. If logging is needed, log hostname plus error class.
5. Keep the DNS-TOCTOU limitation visible in comments and TECH-SPEC; do not pretend the shared helper closes it.

Refactor `api/fetch-document.js` onto the core first and run the entire existing test suite, especially `test/fetch-document.test.js`, before adding the webpage endpoint. Add one additive field to the HTML rejection:

```json
{ "ok": false, "code": "HTML_PAGE", "error": "This URL points to an HTML page. ..." }
```

That code lets the client distinguish HTML from other unsupported document types.

**Done when:** all existing `fetch-document`, worker, server-security, unit, and e2e tests pass with no behavior regression, focused coverage exists in `test/public-url-fetch.test.js`, and the document endpoint no longer owns a private copy of the redirect/SSRF logic.

### Phase 2 — `/api/fetch-webpage`

Implement `api/fetch-webpage.js` using the Phase 1 core.

#### Request

```json
{ "url": "https://example.com/article" }
```

- POST only.
- Request body cap: 8 KiB, same as fetch-document.
- Reject missing/invalid JSON and missing/invalid URL.
- Strip the client-side fragment before measuring/validation, then reject serialized target URLs longer than 4096 chars. This comfortably covers ordinary articles and the tested search-style URLs without allowing unbounded header/query abuse; oversized fragments are still bounded by the 8 KiB request-body cap.

#### Fetch policy

- Accept header: `text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, text/plain;q=0.4, */*;q=0.1`.
- User-Agent: `FlatWrite/1.0 (webpage importer)`.
- Send only fixed fetch headers such as Accept/User-Agent. Do not forward the browser's FlatWrite cookies, authorization headers, or other client request headers to the upstream target; the endpoint is for anonymous public resources only. Do not implement an upstream cookie jar across redirects in v1.
- Timeout: 20 seconds initially (shorter than the 60-second document budget because interactive webpage import is latency-sensitive). Treat this as one overall wall-clock deadline checked across validation, redirects, connect, and streaming, not merely time to response headers; DNS lookups may not be interruptible in every runtime, but their results must be rejected if the deadline has already elapsed.
- Response byte cap: 4 MiB decompressed initially. This is far above the measured article corpus and bounds abuse.
- Redirects: at most 5, every hop revalidated.
- Reject early when a declared `Content-Length` exceeds the response cap, then enforce the cap again while streaming because compressed/chunked responses can underdeclare.
- Rate limit: 20 requests/minute/IP initially, in an endpoint-independent bucket so webpage failures/abuse do not starve document imports. Revisit if combined-endpoint abuse becomes material.
- No caching; every success and error response carries `Cache-Control: no-store`.
- Reject self-referential FlatWrite hosts: canonical `flatwrite.md`, `www.flatwrite.md`, subdomains of `flatwrite.md`, and the current trusted deployment host where the runtime exposes one (covering preview/mirror hostnames). Do not trust a caller-supplied Host header blindly; use each platform's authenticated request host or an explicit deployment configuration.
- Reject URL userinfo on the initial target and every redirect hop.
- Normalize away URL fragments before validation/fetching. Fragments are client-side only; echoing them in the final source URL would imply upstream behavior that never occurred.
- Honor `WEBPAGE_IMPORT_ENABLED` as an operations kill switch in every runtime that serves the endpoint. The disabled values are exactly `0`, `false`, and `off` case-insensitively; unset or any other value means enabled. Disabled mode returns 503 with code `DISABLED`; the variable is unset/enabled in normal development and tests except the dedicated disablement test.
- Do not forward upstream error bodies.
- Best-effort cancellation: where the runtime exposes request close/aborted signals, connect client disconnect to the upstream `AbortController` so canceling the browser fetch can stop upstream streaming; do not claim this is guaranteed in every serverless runtime.
- Strip CR/LF and other header-unsafe characters from upstream metadata before copying it to response headers; omit the metadata header if it cannot be represented safely.

#### Content admission

Success kinds (match the MIME type case-insensitively after stripping parameters):

1. HTML: `text/html`, `application/xhtml+xml`, `application/html`.
2. Markdown/plain text: `text/markdown`, `text/x-markdown`, or `text/plain` when the final path has `.md`/`.markdown`/`.txt`; extension detection is case-insensitive and decodes the final path segment once, mirroring the document endpoint's percent-encoded-dot hardening.
3. HTML sniffing: if Content-Type is missing, `application/octet-stream`, or `binary/octet-stream` (the only generic types in v1) and the first bytes clearly look like HTML (`<!doctype html` or `<html` after whitespace/BOM), admit as HTML. Extensionless `text/plain` is not sniffed as HTML in v1; it is unsupported unless the final path has a Markdown/plain-text extension.

Implement sniffing without losing early rejection: buffer only a 4 KiB prefix, classify, then continue the same bounded stream rather than reading the whole body twice. Sniffing is only for missing/generic Content-Types. A declared supported type remains authoritative even if the payload looks mismatched; mismatches fail later as conversion/thin-content problems rather than triggering a second fetch. Declared unsupported content types are still rejected before body consumption.

Everything else returns 415 with a stable machine-readable code.

#### Success response

Return raw bytes as `application/octet-stream` with headers:

```text
X-Flatwrite-Source-Url: <final URL>
X-Flatwrite-Source-Content-Type: <upstream content type, when present and header-safe>
X-Flatwrite-Upstream-Status: <final upstream status code>
X-Flatwrite-Webpage-Kind: html | markdown
X-Flatwrite-Redirect-Count: <integer>
X-RateLimit-Limit: 20
X-RateLimit-Remaining: <integer>
Cache-Control: no-store
```

#### Error response shape

Use the existing JSON style, with stable additive codes:

```json
{ "ok": false, "code": "UPSTREAM_ERROR", "error": "Source URL returned 502" }
```

Required codes at minimum: `INVALID_REQUEST`, `PAYLOAD_TOO_LARGE`, `INVALID_URL`, `PRIVATE_TARGET`, `SELF_TARGET`, `METHOD_NOT_ALLOWED`, `UNSUPPORTED_CONTENT`, `TOO_LARGE`, `UPSTREAM_ERROR`, `TIMEOUT`, `RATE_LIMITED`, `DISABLED`. Preserve the established `{ ok:false,error }` compatibility shape for clients that ignore `code`; 429 responses also include numeric `retryAfter` seconds.

Exact initial status mapping:

| Case | HTTP | code |
|---|---:|---|
| Non-POST method | 405 | `METHOD_NOT_ALLOWED` |
| Rate limit exceeded | 429 | `RATE_LIMITED` |
| Request body over 8 KiB | 413 | `PAYLOAD_TOO_LARGE` |
| Malformed JSON, missing/non-string `url`, or unreadable request body | 400 | `INVALID_REQUEST` |
| Syntactically invalid URL, non-http(s) scheme, serialized URL over 4096 chars, or URL userinfo | 400 | `INVALID_URL` |
| localhost/private/reserved target, private DNS answer, or redirect to one | 400 | `PRIVATE_TARGET` |
| Self-referential FlatWrite/deployment host | 400 | `SELF_TARGET` |
| Unsupported final content type | 415 | `UNSUPPORTED_CONTENT` |
| Upstream body/declared length over 4 MiB | 413 | `TOO_LARGE` |
| Upstream 404 | 404 | `UPSTREAM_ERROR` |
| Other upstream non-2xx, DNS failure, redirect malformed/loop/too many, empty body, or transport failure | 502 | `UPSTREAM_ERROR` |
| Fetch timeout | 504 | `TIMEOUT` |
| Operations kill switch disabled | 503 | `DISABLED` |

Every request that enters the rate limiter carries rate-limit headers on success or error; 429 also carries `Retry-After`. Rate limiting happens before request-body parsing so malformed/oversized posts still consume quota. Method and kill-switch rejections may occur before rate limiting. Do not expose upstream response bodies or transport implementation detail in any of these errors.

#### Routing surfaces

Wire the same canonical handler into the following surfaces. As with fetch-document, route all methods to the handler rather than implementing divergent router-level method behavior so the 405 body shape remains consistent. In the Cloudflare request shim use an 8 KiB request-body cap, identical to the Node handler contract:

- `index.js` (legacy root/custom-server adapter; not proof of live Vercel behavior)
- `public/server.js` (local/dev/test server)
- `worker/index.js` (Cloudflare shim)
- `vercel.json` routes

No new secrets are required.

**Done when:** unit tests cover success, markdown negotiation, HTML sniffing, redirects, private redirect rejection, unsupported type, upstream status without body leakage, empty body, size cap, timeout, rate limit, self-target, userinfo, fragment stripping, method handling, kill-switch disablement, and all four routing surfaces.

### Phase 3 — Vendored browser conversion assets

Add dependencies with exact versions using Bun as the primary interface:

```bash
bun add --exact @mozilla/readability@0.6.0 turndown@7.2.5 turndown-plugin-gfm@1.0.2
bun add --dev --exact linkedom@0.18.15
```

The repository currently carries both `bun.lock` and `package-lock.json`, while Bruno documentation calls `package-lock.json` authoritative. Use Bun for dependency selection and installation, then synchronize the npm lockfile without changing versions with:

```bash
npm install --package-lock-only --ignore-scripts
```

Verify the resolved versions in `package.json`, `bun.lock`, and `package-lock.json` match the exact pins. Do not leave lockfiles disagreeing.

Extend `scripts/vendor-extract-assets.mjs` so the existing wipe/regenerate vendor pipeline also copies the conversion assets below. Account for an existing vendor-tree inconsistency before the first regeneration: `package.json` currently declares `dompurify` 3.5.0 while `public/index.html` still references committed `/vendor/dompurify-3.2.4/purify.min.js`. Because the script derives directory names from installed package versions and wipes the whole tree, a correct regeneration will produce `dompurify-3.5.0`; update the script tag and affected cache/version assertions in the same commit rather than manually recreating the stale 3.2.4 directory. Conversion assets to copy:

- `Readability.js` and `LICENSE.md` into `public/vendor/readability-0.6.0/`
- `dist/turndown.js` and `LICENSE` into `public/vendor/turndown-7.2.5/`
- `dist/turndown-plugin-gfm.js` and `LICENSE` into `public/vendor/turndown-plugin-gfm-1.0.2/`

Do not eagerly load these scripts for every app user. Implement a lazy loader inside `public/webpage-import.js` that injects the versioned same-origin scripts in dependency order on first webpage import using root-relative `/vendor/...` URLs (never bare relative `vendor/...` URLs, which would resolve incorrectly under nested deep-link paths) (`async = false` so downloads can overlap while execution order stays deterministic). Concurrent callers share one in-flight promise; a failed load rejects cleanly and may be retried rather than poisoning the feature for the lifetime of the page. The browser globals are `window.Readability`, `window.TurndownService`, and `window.turndownPluginGfm`. Deep-link import starts this loader concurrently with `/api/fetch-webpage` so dependency loading is not serialized behind the network fetch.

The app module itself must be imported with an explicit cache-busting query, initially `./webpage-import.js?v=1`, because the deployment cache headers treat static `.js` paths as immutable. Bump the query and its cache-key tests whenever the hand-edited module changes. The vendored third-party files do not need query strings because their paths already contain exact versions.

**Done when:** `bun run vendor` regenerates all assets, license files are present, immutable vendor caching applies, unit tests assert the files exist, and cold ordinary editor startup does not fetch Readability/Turndown.

### Phase 4 — Browser-local conversion module

Create `public/webpage-import.js` as a dependency-injected ES module. It must be testable in Bun with `linkedom` while using native `DOMParser` in the browser. Keep its public surface small:

```js
loadWebpageConverterAssets() -> Promise<{ Readability, TurndownService, turndownPluginGfm }>
convertWebpageBytes({ bytes, contentType, finalUrl, kind, domContext, libs }) -> Promise<conversionResult>
```

Here `libs` is the dependency-injected `{ Readability, TurndownService, turndownPluginGfm }` triple: browser callers obtain it from `loadWebpageConverterAssets()`, while Bun tests may import/require the pinned npm packages directly. `domContext` carries the DOM implementation/parser so browser tests and `linkedom` do not depend on hidden globals.

Conversion failures use a structured error class with stable codes rather than opaque strings: `CHALLENGE_PAGE`, `THIN_CONTENT`, `EMPTY_EXTRACTION`, `MALFORMED_CONTENT`, `OUTPUT_TOO_LARGE`, `TABLE_TOO_LARGE`, and `CONVERSION_FAILED`. UX copy maps those codes without parsing English messages. Warning strings are stable machine-readable tokens such as `data-uri-images-dropped`, `presentation-mathml-approximated`, and `table-flattened`.

#### Pipeline

1. Decode bytes using the charset parameter from the upstream content type. Use `TextDecoder`; if the label is absent or unsupported, first honor a UTF-8/UTF-16LE/UTF-16BE byte-order mark, then inspect only a bounded ASCII prefix (initially 8 KiB) for an HTML `<meta charset>`/`http-equiv` charset declaration or XML encoding declaration before falling back to UTF-8. Do not scan or redecode the entire document repeatedly.
2. If the conversion input kind is markdown, bypass HTML extraction, decode/cap it, and return it as source body Markdown with `extraction.mode = 'markdown-passthrough'`; populate only conservative metadata there (final URL plus a hostname/filename title fallback), because editor integration's existing `extractTitle` helper is the authority for source frontmatter/H1s. Editor integration then applies the existing title/H1/URL-rewrite composition flow. Native Markdown remains source content: do not strip or reinterpret source-supplied frontmatter in the converter, but do not generate additional provenance frontmatter either. If the decoded passthrough input clearly begins as an HTML document (`<!doctype html` or `<html` after whitespace/BOM), fail with `MALFORMED_CONTENT` rather than importing server-mislabelled HTML as Markdown; ordinary embedded HTML later in a Markdown document remains source content. (The browser passes the endpoint's `X-Flatwrite-Webpage-Kind` through as `kind`; tests may inject it directly.)
3. Parse HTML in an inert document with `DOMParser`; use the XHTML parser mode for `application/xhtml+xml` when the browser supports it, detect browser `parsererror` documents explicitly, and fall back to HTML parsing if XML parsing fails. Browser scripts inside a `DOMParser` document are not inserted into the live DOM and must never execute.
4. Compute the effective base URL before extraction. If the source declares `<base href>`, resolve that href against the final URL and preserve its intent when it is a valid http(s) URL; otherwise ignore the invalid/non-http(s) base and use the final URL itself. Never let links resolve against flatwrite.md. Do not rely on DOM `.href` reflection alone: Turndown usually reads attributes, so cleanup must resolve attribute values explicitly.
5. Capture metadata and challenge signals before extraction because Readability mutates its input document. Clone the document (or parse a second copy) if extraction needs pristine DOM later.
6. Detect challenge/blocked pages before trusting extraction.
7. Normalize source-backed math in the extraction clone **before** running Readability. Readability's own cleanup can remove `<script type="math/tex">` sources, so extracting them only after Readability is too late:
   - extract TeX from `script[type^="math/tex"]` where present, treating `mode=display` in the type as display math and otherwise treating it as inline unless surrounding markup proves display mode;
   - extract TeX from MathML `<annotation encoding="application/x-tex">` descendants, using `math display="block"`, a display-mode MathJax container, or equivalent surrounding markup to infer inline versus display math;
   - use explicit `data-latex`/`data-tex` source attributes when present;
   - replace each recognized MathJax/KaTeX container exactly once with a collision-resistant alphanumeric sentinel token whose delimiter/prefix is first verified absent from the source text, so nested presentation markup is not also converted and source text cannot accidentally collide with a fixed token; keep the token → original TeX/display-mode mapping in conversion-local memory rather than trying to recover raw TeX after Readability;
   - when only presentation MathML exists, retain a readable text approximation and record a warning rather than pretending a full MathML-to-TeX converter exists.
8. Run Mozilla Readability with default article heuristics unless fixture measurements justify a documented threshold change.
9. If Readability fails, use a tightly bounded semantic fallback: exactly one unambiguous meaningful `<main>` or `<article>` candidate with enough visible text, treating an `<article>` nested inside that same `<main>` as one logical candidate. If multiple independent candidates compete or none is meaningful, fail thin rather than guessing. Never fall back to the whole body by default.
10. Parse/reparse the extracted article HTML only in a fresh `DOMParser` document or equivalently non-active/inert document for cleanup. Do not use a live-document `div.innerHTML` container: unlike the probed `DOMParser` documents, even a detached live-document container can fetch image subresources because its nodes belong to the active document. Never attach raw extracted HTML to the visible document before sanitization.
11. Clean the extracted DOM before conversion:
    - remove script/style/noscript/template/form/input/button/select/textarea/iframe/object/embed/canvas/svg/meta/link noise;
    - remove hidden, tracking, copy-button, and obvious line-number/gutter elements using structural/attribute/inline-style evidence (`hidden`, `aria-hidden`, inline `display:none`/`visibility:hidden`, class/role/artifact markers) rather than layout-dependent computed styles, which are meaningless in an inert document;
    - strip event handlers and unsafe URLs using parsed URL semantics rather than substring-only checks, so entity/case/whitespace obfuscation cannot smuggle `javascript:` through;
    - resolve relative and root-relative `href`/`src` attribute values against the effective base URL before conversion, rather than relying only on post-Markdown rewriting;
    - normalize lazy image candidates (`src`, `data-src`, `data-original`, `data-lazy-src`, first useful `srcset` candidate) into absolute `src` values; for `<picture>`, choose the best usable `<source>`/`<img>` candidate rather than silently dropping the image;
    - normalize protocol-relative media/links to the final URL's scheme rather than leaving `//host` ambiguity in Markdown;
    - drop all data-URI images in v1 and record a warning when any are removed; they are usually placeholders/tracking payloads and can otherwise dominate the Markdown;
    - drop `<audio>`/`<video>` media elements in v1 and record a `media-dropped` warning when one was present; do not invent Markdown body content from poster images or media metadata;
    - deduplicate figure captions: when an image `title`/`alt` and its visible `<figcaption>` carry the same caption after whitespace/case normalization, prefer the visible caption once rather than emitting it both inside the image Markdown and as a following paragraph; when the image has no useful `alt`, use a concise figcaption as the alt text so the emitted Markdown image remains accessible;
    - unwrap or remove empty links and links with unsafe schemes. Generated webpage links may use only `http:`, `https:`, `mailto:`, or `tel:`; generated images may use only `http:`/`https:`. All other schemes (`javascript:`, `data:`, `file:`, `vbscript:`, custom app schemes, etc.) are unsafe for v1 import.
12. Convert with Turndown + GFM using at least:
    - ATX headings;
    - fenced code blocks;
    - hyphen bullets;
    - inlined links;
    - GFM tables/strikethrough/task-list support;
    - explicit degradation for colspan/rowspan tables: flatten or duplicate spanned content predictably and record a warning rather than dropping cells silently; reject expansion beyond the 20,000-cell budget with `TABLE_TOO_LARGE` instead of allocating an unbounded grid;
    - a custom `<pre><code>` rule that reconstructs line-oriented markup and `<br>` newlines where necessary, preserves whitespace, and extracts language hints from common class conventions;
    - escaping that prevents entity-encoded HTML-looking text nodes from becoming live raw HTML in the Markdown output, without corrupting inline code, fenced code, or TeX. The expected implementation wraps Turndown's escaper for non-code text and escapes `<` after the built-in Markdown escaping; do not post-process the whole document with a naive regex afterward.
13. Protect TeX during Turndown conversion. Turndown's normal Markdown escaper doubles backslashes in ordinary text nodes, which would recreate the same corrupted-math class of bug markdown.new produced. The step-7 sentinel tokens therefore pass through extraction and Turndown as inert alphanumeric-only text and are replaced only after conversion: inline math becomes `\(...\)`, display math becomes `\[...\]` with the blank lines Markdown needs around a block construct, and the captured TeX body itself is restored verbatim. Never apply a blanket backslash-unescape pass to non-math content.
14. Assemble the clean article/body Markdown without provenance frontmatter, return structured metadata, and enforce a Markdown output ceiling. Initial ceiling: 2 MiB measured as UTF-8-encoded bytes, not UTF-16 string length; fail rather than silently truncate. Editor integration rechecks the final composed document length after adding at most a small title H1 so composition cannot bypass the ceiling. Do not silently prepend the document title inside this conversion layer: H1 composition happens in the editor integration step so the same helper and dirty/provenance logic are used exactly once.

Metadata fallbacks are explicit: Readability title/byline/excerpt/siteName first, then `og:title`, `twitter:title`, `og:site_name`, `meta[name=author]`, `article:published_time`, and finally the source hostname for title. Do not parse JSON-LD in v1; JSON-LD is a common noise source in the benchmarked output and must never leak into the Markdown body.

#### Challenge and thin-content classification

Detect challenge pages conservatively. Signals include `captcha`, `unusual traffic`, `verify you are human`, `checking your browser`, `Cloudflare Ray ID`, `request was blocked`, `access denied` reference text, robot verification forms, and very low visible-text volume. A keyword alone is never sufficient: require either structural bot-check evidence or keyword evidence plus low visible-text/extraction failure. A long legitimate article merely mentioning CAPTCHA must not be rejected.

Return a failure classification rather than Markdown for:

- clear challenge/bot-verification pages;
- upstream error pages (already rejected server-side);
- empty extraction;
- app shells with no meaningful static content;
- malformed input that cannot produce a useful document.

Do not treat a short but coherent Readability article as thin merely because it is short; use extraction provenance plus visible-text evidence, not a single hard word count.

**Done when:** the fixture corpus produces golden or invariant-tested Markdown; conversion of the largest article/documentation fixtures meets the Phase 10 median/p95 measurement target on the development machine; and no fixture emits scripts, event handlers, `javascript:` links, JSON-LD blobs, navigation/ads/related-content chrome, or corrupted JSX/pre whitespace.

### Phase 5 — Embedded URL parser and SPA boot routing

Extend `public/url-routing.js` with a pure function:

```js
parseEmbeddedWebpageTarget({ pathname, search, hash }) -> targetUrl | null
```

Export it for unit tests and expose it through the existing `window.FlatwriteUrlRouting` browser global. Because `url-routing.js` and `app.js` are hand-edited scripts behind immutable cache headers, bump their query versions in `public/index.html` (currently `url-routing.js?v=3` and `app.js?v=151`) in the same commit and update cache-version assertions, including `test/export-parity.test.js` where applicable; do not rely on HTML no-cache behavior to invalidate them.

Boot order in `public/app.js`:

1. Parse embedded webpage target as early as module/boot state allows.
2. Refactor `APP_SURFACE_EXPERIMENT` out of its current script-load IIFE into a function evaluated only after this decision. In import mode, do not read or persist the target's `appsurface` parameter at all; outside import mode preserve the current experiment semantics exactly.
3. If an import target is present, enter webpage-import mode before reading `?s`.
4. Otherwise preserve existing share and IndexedDB boot behavior exactly.

Deep-link runtime behavior:

- Start the fetch and lazy library load concurrently.
- Do not restore the existing IDB document.
- Use a non-blocking persistent status toast/indicator. The current toast helper disappears after 2.5 seconds, which can be before the network fetch finishes; implement a small update/dismiss variant rather than a heavy splash screen. Include a keyboard-accessible Cancel action and keep the status text itself in a live region.
- On success, insert imported Markdown with autosave suppressed, set source URL, update mode/rendering, then `history.replaceState(null, '', '/')`.
- On failure, leave the editor blank/unchanged, leave IDB untouched, show a clear error, and open the Load modal prefilled with the reconstructed absolute target URL (not the FlatWrite deep link) plus the failure message. Keep the deep link in the address bar on failure so an explicit reload retries; do not rewrite it to `/` unless the user chooses a different action. Carry a deep-link import context into that modal so a successful retry still uses ephemeral insertion rather than immediate autosave. This recovery behavior is the recommended default.
- Invalidate stale generations when a newer import starts. Deep-link mode sets `suppressAutosave = true` from boot, before any content insertion. A real user edit in the blank deep-link editor before completion is treated as deliberate abandonment of the pending import: it invalidates/aborts the import, dismisses the status, rewrites the URL to `/` so refresh cannot race the edit with a reimport, and then follows the normal first-edit autosave behavior. A late response must never overwrite that edit.
- On explicit cancellation, dismiss the status, leave IDB untouched, and rewrite the URL to `/` so refresh does not automatically restart an import the user deliberately stopped. Do not open the retry modal merely because the user cancelled.

Deployment routing work:

- Confirm the live apex topology before relying on deep links.
- Add SPA fallback behavior to `public/server.js` for non-API GET/HEAD paths. The current local/test server returns 404 for unknown deep paths, so canonical deep-link e2e tests cannot even reach the SPA until this is fixed. Unknown `/api/*` paths must remain JSON/HTTP failures rather than falling back to HTML. While touching this static server, resolve/normalize static candidates inside `public/` and apply the same containment expectation to root `index.js`; do not carry forward path-traversal exposure in newly factored fallback code.
- Normalize fallback semantics everywhere: unknown `/api` and `/api/*` paths must return API-style failures rather than the SPA in root `index.js`, `public/server.js`, the Worker, and Vercel previews. Do not assume Cloudflare's `/api/*` `run_worker_first` pattern covers exact `/api`; verify it and add an exact `/api` pattern if the platform requires one. Use the Worker's existing minimal 404 JSON contract `{ "error": "not_found" }` for unknown API paths unless a more specific known endpoint/router 405 applies; do not invent a second API error namespace for this fallback work. Vercel cannot produce that JSON shape merely by excluding `/api` from the SPA rewrite, so add a tiny internal `api/not-found.js` handler and ordered legacy catchall routes for exact `/api` plus `/api/...` **after** every known API route. Because legacy routes run before filesystem function resolution, first inventory every existing `api/*.js` function and add explicit routes for any currently implicit endpoints — in the current repository that means `/api/share` and `/api/s` as well as the already explicit render/agent/document/import routes and the new `/api/fetch-webpage` route — before the catchall. The catchall shape itself should be exactly the two ordered legacy routes `{ "src": "/api", "dest": "/api/not-found.js" }` and `{ "src": "/api/(.*)", "dest": "/api/not-found.js" }`, placed only after the explicit endpoint routes. Add a routing regression test that fails if a future API function other than the internal `not-found.js` handler is not represented before the catchall; preview-verify that the catchall does not shadow functions or alter existing endpoint behavior. Root `index.js` currently violates the no-SPA-for-API rule because its unconditional fallback runs after API dispatch.
- For Vercel, add/verify an SPA fallback rewrite that excludes API paths while preserving filesystem and function precedence. The starting configuration should be equivalent to:

  ```json
  "rewrites": [
    { "source": "/((?!api(?:/|$)|\\.well-known(?:/|$)).*)", "destination": "/index.html" }
  ]
  ```

  Validate on a preview deployment that root `/`, canonical deep links, existing static files, known API functions, and unknown `/api/*` paths all keep their intended behavior. Existing `vercel.json` uses legacy `routes` plus `headers`; current Vercel routing allows these properties together, but the preview result is the authority.
- For Cloudflare, keep `not_found_handling: single-page-application` and `run_worker_first: ['/api', '/api/*']` behavior under test.

**Done when:** unit tests cover every URL grammar case and e2e tests prove direct navigation to canonical and compatibility URLs reaches the importer without invoking share loading.

### Phase 6 — Load-modal and editor integration

Refactor the current misleadingly named import path:

- Rename the current server-document flow internally to `doImportRemoteDocument`.
- Create a true `doImportWebpage`.
- Keep external behavior compatible.

Integration requirements:

1. Manual `.html`/`.htm`/`.xhtml` and probed `text/html`/`application/xhtml+xml`/`application/html` URLs call `/api/fetch-webpage` directly. Refactor the current overloaded `direct|probe|import` route vocabulary so webpage and remote-document routes are named distinctly (`webpage` versus `document`, or equivalent); `import` must not silently mean different endpoints in different branches.
2. When a direct probe response is sufficient to classify the URL as HTML, cancel the unused probe body immediately before starting the endpoint fetch; do not download a large HTML page once in the browser and then again through the server.
3. Ambiguous extensionless URLs keep `/api/fetch-document` first; on `HTML_PAGE` they retry once as webpage.
4. Reuse rather than duplicate insertion behavior:
   - title extraction: for HTML conversion prefer the structured `conversion.title` metadata; for Markdown passthrough run the existing `extractTitle` helper on the native Markdown first because it can see source frontmatter/H1s, then fall back to the converter's hostname/filename metadata. Harden `extractTitle`'s H1 detection with the same code/frontmatter-aware scanner before relying on it here: its current regex can mistake a fake `#` heading inside fenced code for the document title;
   - hardened `rewriteMarkdownUrls(markdown, finalUrl)`;
   - hardened `ensureMarkdownH1`;
   - `setEditorContent` or the ephemeral deep-link equivalent;
   - source-provenance setter using a webpage-safe variant of `setMarkdownUrl`: the existing helper rewrites GitHub `blob` URLs into raw Markdown URLs, which is correct for Markdown-file loading but false provenance for an HTML webpage import. Split or parameterize the helper (for example `setMarkdownUrl(finalUrl, { rewriteGitHub: false })`) rather than letting it mutate webpage source URLs. Also separate pure GitHub blob-to-raw fetch rewriting from provenance mutation: the current probe path calls `rewriteGitHubUrl(url)`, whose setter side effect can overwrite provenance before anyone knows the fetch/import succeeded. Probing must use a pure rewrite helper; provenance is set only after successful insertion or restored from IDB;
   - dirty confirmation where applicable;
   - math prompt reset/detection;
   - preview refresh;
   - provenance persistence: extend the active-document IDB record with an optional `markdownUrl` field. Save `markdownUrl: currentMarkdownUrl || ""` on every autosave so loading a local file or another URL does not leave stale provenance behind; restore it when it is a string by calling the parameterized setter with `rewriteGitHub: false`, so `currentMarkdownUrl` is preserved exactly while `githubBaseUrl` is still recomputed for relative-resource resolution; default both to empty for older records. This is additive and requires no migration. Audit every content-reset/load path (`createDocument`, logo reset, file/CSV load, share load, remote document/webpage import) so provenance is set or cleared deliberately rather than leaking across documents. In particular, share/frontmatter hydration must call the parameterized setter with `rewriteGitHub: false`: a serialized `url:` value is already the canonical provenance value, and re-applying blob-to-raw rewriting on the receiver would corrupt webpage provenance.
5. Read the endpoint response with `response.arrayBuffer()` and pass bytes plus charset/content metadata into the converter. Do not use `response.text()`, which would force UTF-8 before charset-aware decoding.
6. Before relying on the shared Markdown helpers, harden them for webpage/technical-document content: skip fenced code, inline code, and leading YAML frontmatter when rewriting or detecting headings; handle inline links/images (including angle-bracket destinations) plus reference-style link definitions; resolve protocol-relative targets using the final URL's scheme; and detect existing ATX or Setext H1 headings only outside code. Generated HTML conversion already absolutizes DOM attributes, so this pass is both defense-in-depth and the native-Markdown passthrough path. Treat metadata titles as untrusted plain text when generating an H1: strip control characters/newlines and escape or neutralize Markdown/HTML metacharacters enough that a webpage `<title>` cannot inject a link, raw HTML, or additional heading structure. Do not implement the rewrite as one global regex: use a small scanner that recognizes frontmatter, fenced code delimiters, inline code spans with variable-length backtick delimiters, inline link/image destinations, angle-bracket destinations, and reference-style definitions; where unambiguous, also skip indented code. Replace only the destination bytes and preserve every surrounding byte exactly. If a construct is too ambiguous for the scanner, leave it unchanged rather than corrupting technical Markdown; missed rewriting is preferable to false rewriting inside code.
7. Status messages distinguish stages honestly: `Fetching webpage…`, `Extracting article…`, `Loading Markdown…`.
8. Error messages are user-actionable and do not expose upstream HTML bodies.
9. Cancel/close/Escape invalidates in-flight work. Use an `AbortController` for the endpoint request where the runtime supports it, check the generation before and after every asynchronous stage (fetch, asset load, conversion, title insertion), and ensure a late response must not insert content.
10. Preserve existing valid document regression behavior, including filename-header-driven conversion. Helper behavior changes inside code spans/frontmatter are intentional bugfixes and must be documented by focused tests rather than slipping in unnoticed.

**Done when:** e2e tests prove manual HTML import, document fallback, markdown direct loading, cancellation, dirty confirmation, and no unexpected endpoint selection.

### Phase 7 — UX copy, errors, and accessibility

Refactor `loadFromUrlModal` so callers can optionally supply an initial URL, initial status/error, and insertion context instead of always clearing both; deep-link failure recovery depends on that capability. A modal opened manually from the toolbar keeps normal manual-import semantics.

Update Load modal copy so it is true and privacy-relevant without becoming dense:

```text
Document or public webpage URL
FlatWrite fetches public webpages through its server and converts them in your browser. Avoid URLs containing private tokens.
```

Error copy requirements:

- `PRIVATE_TARGET`: explain that local/private network URLs cannot be imported.
- `UNSUPPORTED_CONTENT`: explain that the URL is not a webpage or Markdown/plain-text page; when a PDF/Office/media document target is involved, direct the user to the normal manual document-import flow rather than pretending the deep link supports it.
- `TIMEOUT`/`UPSTREAM_ERROR`: suggest checking the URL or trying later.
- `INVALID_URL`/`SELF_TARGET`: explain what part of the URL cannot be imported without exposing internal validation detail.
- `TOO_LARGE`/`OUTPUT_TOO_LARGE`: say the fetched page or converted Markdown exceeds FlatWrite's current import size limit; do not silently truncate either one. `TABLE_TOO_LARGE`: say a table in the page is too large to import cleanly.
- `RATE_LIMITED`: ask the user to wait briefly; use the `retryAfter` JSON field/`Retry-After` value when available.
- `DISABLED`: say webpage import is temporarily unavailable, not that the user did anything wrong.
- challenge detection: say the site returned a verification/bot-check page rather than article content.
- thin extraction: say FlatWrite could not identify the main article content; do not pretend the import succeeded.
- malformed/empty/conversion failure: say the page could not be converted cleanly and suggest the normal manual copy/paste path or trying later; never insert partially converted output as a fallback.

Accessibility requirements:

- Modal status remains in an `aria-live` status region. The persistent deep-link indicator exposes its changing text through a live region and keeps Cancel as a real button rather than burying interaction inside the live announcement.
- Focus returns correctly after cancel/success/failure.
- Retry controls have clear text (`Retry`, not misleading “browser” language) and are replaced rather than accumulated on repeated failures.
- Keyboard Escape behavior does not leave stale imports running.
- Toast/error text does not rely on color alone; persistent import status uses `role="status"` or the existing live-region equivalent and is always dismissed exactly once on completion/failure/cancellation.
- Any new prefilled failure modal follows the existing modal focus pattern. Put the persistent deep-link status pill/banner styling in `public/styles.css` rather than inline styles.

**Done when:** copy is accurate, accessibility behavior is covered in e2e or targeted DOM tests, and no UI text overstates either side of the trust boundary (fetching is server-side; conversion is browser-local).

### Phase 8 — API contract and documentation

Update:

- `openapi.yaml` with `/api/fetch-webpage` request, binary success response, headers, status codes, error schema/codes, rate limits, and examples.
- `bruno/flatwrite-api/api/fetch-webpage.bru`; update Bruno operation counts plus `docs/BRUNO.md`/`bruno/README.md` validation expectations.
- `README.md` privacy and feature copy.
- `TECH-SPEC.md`:
  - system overview;
  - §5 URL import architecture;
  - security properties;
  - asset vendoring sizes;
  - repository layout.
- `docs/DEPLOYMENT.md` only to state that no new secret is required, document the optional `WEBPAGE_IMPORT_ENABLED=0` kill switch, and list smoke verification.
- `wrangler.jsonc` and `worker/index.js` comments to remove the stale claim that `public/_redirects` contains an SPA catchall.
- `public/index.html` modal text and cache-busted versions for any hand-edited scripts.

Privacy wording must preserve the meaningful distinction:

- Local files are converted in the browser.
- Public webpage/document URLs may be fetched through FlatWrite serverlessly and transiently.
- Webpage conversion still happens in the browser in v1.
- Fetched bytes are not stored or cached server-side.
- Users should avoid signed/tokenized/private-capability URLs even though the page may technically be public.
- Rendering remote images or other subresources in imported Markdown can make subsequent browser requests to those third-party hosts; this is existing Markdown-preview behavior, but webpage import makes it more visible and the privacy copy should not pretend otherwise.

**Done when:** OpenAPI and implementation agree, Bruno lint passes, and the privacy copy names the actual trust boundary without overstating it.

### Phase 9 — Test and CI hardening

Add or extend tests as follows.

#### Unit: URL parser

Cover:

- `/scroll.in/article/1097662/test` → `https://scroll.in/article/1097662/test`;
- `/www.example.com/path` → `https://www.example.com/path`;
- `/https:/example.com/x` and `/http:/example.com/x` repair, including mixed-case scheme compatibility input;
- target query reconstruction including `q`, repeated params, encoded entities, `s`, and `appsurface`;
- fragment preservation;
- port-bearing dotted hosts;
- rejection of `/`, `/api/...`, `/vendor/...`, `/index.html`, non-dotted paths, schemeless static-asset-looking paths such as `/missing.js` or `/foo.css`, and malformed targets. Recursive FlatWrite hosts are **not** parser rejections: they reconstruct as ordinary dotted-host targets so the endpoint can return the explicit `SELF_TARGET` error instead of silently booting the app;
- no decoding double-unescaping: `%2F`, `%3F`, `%23` in the target path must not be silently reinterpreted more than once;
- tests use browser-like percent-encoded `pathname` values rather than pre-decoded convenience strings, so encoded slashes/spaces/Unicode behavior matches production.

#### Unit: endpoint

Implement these as `test/fetch-webpage.test.js` plus focused shared-core cases in `test/public-url-fetch.test.js`. Cover every behavior listed in Phase 2, especially the exact status/code table, redirect revalidation, no upstream error-body leakage, cancellation of rejected bodies, markdown/native-content handling including `.md`, `.markdown`, and `.txt` text/plain admission, HTML sniffing, declared-length early rejection, decompressed byte cap, rate-limit headers, kill-switch values, and additive machine codes.

#### Unit: conversion

Implement these as `test/webpage-import.test.js`. Cover every fixture with a mixture of exact small goldens and robust invariants. Add focused inline cases for multiple independent `<main>`/`<article>` candidates (must fail rather than guess) and challenge vocabulary appearing in a long legitimate article (must not false-positive). Mandatory conversion invariants include absolute links/images, no accidental generated provenance frontmatter, preservation of native Markdown source frontmatter, fenced-code whitespace, language preservation, table structure, TeX delimiter and single-backslash command fidelity, HTML-looking plain text not becoming live raw HTML, script/javascript stripping, lazy image normalization, and challenge/thin classification. Mandatory composition/helper invariants include a correct title H1 (inserted when absent and never duplicated when present). Separately cover the hardened Markdown helpers: links inside fenced/inline/indented code are not rewritten, reference-style definitions are rewritten, frontmatter is not treated as Markdown link content, and `#` lines inside fenced code do not count as document H1s, while Setext H1s outside code do, and `extractTitle` does not use fake H1s inside code. Keep the existing `ensureMarkdownH1` frontmatter-compatibility tests because user-supplied/shared Markdown can still begin with frontmatter.

#### E2E: browser integration

Add a dedicated `test/e2e/webpage-import.spec.js` while keeping the existing `import-url.spec.js` regression lane intact:

1. direct deep-link success with mocked `/api/fetch-webpage`;
2. query-bearing deep link does not hit `/api/s`, does not enable appsurface, and does not write `fw.appsurface` to localStorage;
3. compatibility `/https:/...` deep link;
4. manual `.html`/`.xhtml` URLs and an `application/html` probe choose fetch-webpage;
5. extensionless CORS failure keeps document-first then retries once after `HTML_PAGE`;
6. manual direct markdown URL never calls either server endpoint;
7. document URL regression remains on fetch-document;
8. challenge page does not populate the editor;
9. modal cancel and deep-link Cancel both prevent insertion, and explicit deep-link cancellation strips the retrying deep link from the address bar;
10. dirty manual import requires confirmation;
11. deep-link import leaves prior IDB content intact before first edit and adopts imported content after first edit;
12. after first edit plus autosave, reload restores the imported Markdown and its source URL provenance;
13. generated preview contains no scripts/javascript URLs and renders sanitized content;
14. deep-link failure keeps the retrying deep link in the address bar, opens the modal prefilled with the absolute target plus error, and a failure-modal retry preserves deep-link ephemeral semantics until the first real user edit;
15. a native Markdown deep link is fetched through `/api/fetch-webpage` and preserves source frontmatter/content without adding generated provenance frontmatter;
16. a GitHub `blob` HTML webpage import preserves the blob URL as provenance rather than rewriting it to a raw Markdown URL, including after share serialization and share-load hydration;
17. provenance is cleared or replaced deliberately across create/reset/local-file/share/document-load paths;
18. a failed probe/webpage import does not mutate existing provenance or autosave state;
19. a real user edit in the blank deep-link editor while an import is in flight invalidates that import, rewrites the address bar to `/`, and is never overwritten by the late response;
20. conversion itself does not request source-image/iframe subresources before insertion; any later image requests occur only because the user-visible Markdown preview intentionally renders the sanitized imported image URLs.

Add a dedicated CI job named `webpage-import-e2e` in `.github/workflows/ci.yml` with `FW_E2E_PORT=4173` that runs `test/e2e/webpage-import.spec.js`, the existing `test/e2e/import-url.spec.js` regression lane, and `test/e2e/security.spec.js`. Do not fold this into the PDF pipeline job; the failure signals should stay separate.

#### Regression commands

```bash
bun test --timeout 30000 ./test/*.test.js
bun run vendor
FW_E2E_PORT=4173 bunx playwright test test/e2e/webpage-import.spec.js
FW_E2E_PORT=4173 bunx playwright test test/e2e/import-url.spec.js
FW_E2E_PORT=4173 bunx playwright test test/e2e/security.spec.js
bun run bruno:lint
```

**Done when:** all new tests fail before implementation where practical, pass after implementation, and CI covers unit plus browser integration without live third-party network dependence.

### Phase 10 — Performance verification and live smoke

Measure locally and on preview/production without telemetry:

1. Cold deep-link navigation to a small static article.
2. Warm repeat navigation after vendor assets are cached.
3. Scroll target article.
4. MDN documentation.
5. React documentation.
6. Wikipedia article.
7. Redirecting URL.
8. Blocked/403/challenge URL.
9. Thin JS-only shell.

Record:

- time to first byte from endpoint;
- total endpoint time;
- conversion time, with median and p95 over repeated fixture runs rather than a single anecdotal run; the release target applies to Chromium using the real native `DOMParser` path, while Bun/linkedom timings are useful regression diagnostics but not a substitute;
- total time to editor content;
- HTML bytes;
- Markdown chars;
- extraction mode;
- warnings;
- output-quality notes.

Acceptance targets:

- static conversion target: median below 100 ms and p95 below 150 ms for article/documentation fixtures on the development machine. This is a release-measurement target, not a flaky hard CI timing gate;
- typical simple-article cold import feels immediate, generally within about 0.8–2 s when the network cooperates;
- no artificial serial dependency between library loading and network fetch;
- no server-side rendered fallback is invoked in v1.

Live smoke output quality for Scroll must include the correct article title/body and exclude trending links, ads, share chrome, related articles, JSON-LD, and bot-block page text. Use broad assertions because the live article/page can change.

**Done when:** a measurements table is added to this plan or a follow-up note, and any regression from the target experience is explained before release.

#### Measurements (2026-12-27, dev machine, real Chromium via `scripts/measure-webpage-import.mjs`, 9 runs/URL)

Endpoint = `POST /api/fetch-webpage` against `http://127.0.0.1:8899` (local `public/server.js`); conversion = in-page `convertWebpageBytes` with native `DOMParser` + vendored libs.

| Target | Endpoint total | TTFB | Bytes | Kind | Conv median | Conv p95 | Markdown chars | Mode |
|---|---:|---:|---:|---|---:|---:|---:|---|
| example.com | 36 ms | 36 ms | 577 | html | 0.5 ms | 12.0 ms | 156 | readability |
| MDN Fetch_API | 97 ms | 97 ms | 154,231 | html | 10.6 ms | 20.6 ms | 5,630 | readability |
| react.dev/learn | 281 ms | 281 ms | 15,890 | markdown | 0.1 ms | 0.6 ms | 15,888 | markdown-passthrough |
| Wikipedia "Markdown" | 454 ms | 454 ms | 337,313 | html | 47.4 ms | 64.0 ms | 46,110 | readability |
| Scroll article | 622 ms | 622 ms | 139,815 | html | 8.4 ms | 12.6 ms | 6,461 | readability |
| http://example.com (redirect) | 26 ms | 26 ms | 577 | html | 0.2 ms | 0.7 ms | 156 | readability |

Fixture corpus (same in-page path, 5 runs): all conversions 0.4–1.3 ms median; `thin-shell` → THIN_CONTENT, `captcha` → CHALLENGE_PAGE as designed.

Deep-link end-to-end (goto → editor populated): Scroll cold 692 ms, warm-repeat sample 3,360 ms — upstream `scroll.in` latency varies run to run (an earlier cold sample was 1,628 ms); conversion itself is never the bottleneck.

Findings recorded during measurement:

- **react.dev serves `text/plain` Markdown** via content negotiation. `declaredWebpageKind`/`classifyWebpagePrefix` were adjusted so `text/plain` defers to the body sniff (HTML-looking → html, otherwise → markdown) and text-extension URLs served as `application/octet-stream` classify as markdown. Unit tests updated; live result is a clean 15.9 KB Markdown passthrough with frontmatter.
- **Scroll output quality verified**: correct article title and body, author byline, book credit, comments link, article tags; zero hits for trending/ads/subscribe/sign-in/related-articles/share-chrome/JSON-LD/CAPTCHA patterns.
- Lazy converter-asset load already runs concurrently with the endpoint fetch in `fetchWebpageConversion` — no serial dependency.

Post-review validation rerun (same date, 3 conversion runs/URL after the CodeRabbit hardening): endpoint/conversion medians were example.com 136/1.0 ms, MDN 116/12.0 ms, react.dev 360/0.2 ms, Wikipedia 564/68.3 ms, Scroll 925/8.8 ms, redirect example 263/0.4 ms; fixture medians were 0.6–1.4 ms. Scroll deep-link cold/warm totals were 1,027/564 ms with identical 6,559-character Markdown output. The warm figure is now meaningful because both navigations share one explicit browser context.

Follow-up hardening after that rerun:

- `computeMarkdownMask` now uses a linear active-opener map/stack for inline code instead of rescanning the suffix for every unmatched backtick run. The former 256 KiB closing-search cap is gone, so long legitimate inline spans stay masked; small-mask parity was differential-checked against the prior scanner, and regressions cover dense unmatched runs, mixed-length nested runs, and spans beyond the old cap.
- The Load modal's direct probe now has its own `AbortController`. Closing the modal or starting a newer Fetch attempt aborts the probe network request, while the existing epoch/generation guards still reject stale callbacks.
- `/api/fetch-webpage` cancellation scaffolding now wraps the whole handler and observes `res.close` before request-body reading. The upstream deadline still arms only immediately before target validation, preserving the 20 s upstream budget semantics; `req.close`/`req.aborted` remain attached only after validation because Node can emit `req.close` when the request body merely completes.
- Review follow-up hardening: a superseded deep-link conversion now settles and dismisses its job only while that job still owns `embeddedWebpageImport`, preserving replacement jobs and the newer import generation. Table conversion reuses Turndown's already-computed cell content instead of recursively reconverting cells, and padded table grids are checked against `TABLE_TOO_LARGE` before matrix construction. Current cache keys are `app.js?v=151` and `webpage-import.js?v=4`.
- Cloudflare preview verification with `wrangler dev` passed: exact `/api` (with or without query), unknown `/api/*` for GET and POST, and `/api/sx` return `404 application/json` + `{"error":"not_found"}`; known `/api/fetch-webpage` still returns its method/SSRF JSON contracts; `/` and canonical deep links return the SPA; the then-current served index referenced `url-routing.js?v=3` and `app.js?v=150`; `wrangler deploy --dry-run` passes. Vercel preview verification remains a separate pre-merge gate.

### Phase 11 — Deployment and rollback

Pre-merge:

1. Confirm working tree/build uses regenerated vendored assets.
2. Confirm `vercel.json` SPA fallback on a preview deployment, including unknown `/api/*` behavior.
3. Confirm the Vercel preview, legacy root adapter, local server, and Cloudflare mirror all expose the endpoint consistently.
4. Confirm no new secrets or always-on services are introduced.

Deployment order:

1. Merge the additive endpoint + client together only after tests pass. The endpoint alone is safe but useless; the client alone would fail.
2. Deploy/promote the Vercel production path as usual.
3. Deploy the Cloudflare mirror with `bunx wrangler deploy` only when intentionally rolling out the mirror.
4. Immediately smoke:
   - `GET https://flatwrite.md/scroll.in/article/1097662/test` returns the SPA, not 404;
   - `POST /api/fetch-webpage` with a small public HTML URL returns 200 and no-store headers;
   - private/localhost URL returns 400;
   - direct browser deep-link import succeeds.
5. Watch serverless/Worker logs for elevated 429/502/timeout rates and unexpected upstream failure clusters.

Rollback:

- Revert the client script/boot routing first if imports misbehave; the endpoint can remain additive and unused.
- If endpoint abuse appears, set `WEBPAGE_IMPORT_ENABLED=0` in the affected runtime while preparing a route-level revert. The kill switch is endpoint-only; it does not need a static-client build flag because the client already handles structured endpoint errors.
- Do not roll back `/api/fetch-document` security refactoring separately unless a regression is isolated to it.

**Done when:** production verification evidence is recorded and rollback ownership/steps are clear.

### Phase 12 — Deferred rendered fallback design, not v1 implementation

Do not build this in the first release. When static extraction proves insufficient often enough, the honest next step is:

1. Show an explicit `Try rendered import` action only after static extraction is thin or clearly JS-only.
2. Use Cloudflare Browser Run `/content` as a renderer, not necessarily as a Markdown converter.
3. Return rendered HTML with final URL/status metadata.
4. Run the same browser-local Readability/Turndown pipeline on that HTML.
5. Treat rendered 403/CAPTCHA/challenge pages as failures, never as content.
6. Block heavy assets where possible, cap output/time, disclose the server-rendering trust/cost boundary, and require explicit user action.
7. Keep markdown.new outside the default path; if ever added, isolate it behind the provider boundary and disclose caching/third-party processing.

This phase requires separate cost, quota, deployment, and abuse analysis. It must not delay Solution A.

---

## 8. File map

### New files

- `core/public-url-fetch.js` — shared SSRF/public-fetch machinery.
- `api/fetch-webpage.js` — canonical endpoint handler.
- `api/not-found.js` — tiny internal JSON 404 handler used only to keep unknown Vercel `/api/*` paths out of the SPA fallback.
- `public/webpage-import.js` — browser conversion module and lazy asset loader.
- `test/fetch-webpage.test.js` — endpoint unit tests.
- `test/webpage-import.test.js` — parser/converter unit tests.
- `test/public-url-fetch.test.js` — focused shared-core/SSRF tests.
- `test/fixtures/webpage-import/*` — synthetic HTML/Markdown corpus.
- `test/e2e/webpage-import.spec.js` — dedicated browser integration lane.
- `scripts/smoke-webpage-import.mjs` — network-gated measurement/smoke harness required by Phase 0/10.
- `bruno/flatwrite-api/api/fetch-webpage.bru`.

### Modified files

- `api/fetch-document.js` — refactor onto shared core; add `HTML_PAGE` code.
- `test/fetch-document.test.js`, `test/import-url.test.js`, `test/server-security.test.js`, `test/url-routing.test.js`, and `test/worker-index.test.js` — parity, modal-routing, routing-surface, and helper-regression coverage.
- `public/url-routing.js` — embedded target parser, hardened Markdown helper scanner, and exports.
- `public/extract-core.js` — code-aware `extractTitle` H1 detection used by Markdown passthrough composition.
- `public/app.js` — boot order, deep-link lifecycle, modal routing, cancellation, insertion.
- `public/index.html` — modal copy/cache-bust versions if scripts or copy require it.
- `public/styles.css` — persistent import status/toast variant.
- `scripts/vendor-extract-assets.mjs` — Readability/Turndown/GFM vendoring.
- `worker/index.js` — Worker route and stale `_redirects` comment correction.
- `index.js` — legacy/custom-server root adapter route and static/API fallback normalization.
- `public/server.js` — local/dev route.
- `vercel.json` — endpoint route and SPA fallback verification/change.
- `wrangler.jsonc` — stale `_redirects`/SPA-fallback comment correction.
- `openapi.yaml`, `README.md`, `TECH-SPEC.md`, `docs/DEPLOYMENT.md`, `docs/BRUNO.md`, `bruno/README.md`, `bruno/scripts/validate-collections.mjs`.
- `package.json`, `bun.lock`, `package-lock.json` — dependency updates.
- `.github/workflows/ci.yml` — add import e2e coverage.
- `test/export-parity.test.js` and related cache-version assertions when script versions are legitimately bumped.

---

## 9. Security and privacy review checklist

Before merge, explicitly verify:

- [ ] Non-http(s), localhost, private/reserved IP, DNS-private, redirect-to-private, malformed redirect, redirect-loop, and self-target cases fail closed.
- [ ] Credentials in URLs are rejected for webpage import.
- [ ] Browser cookies/authorization/client headers are not forwarded upstream.
- [ ] No upstream error body is forwarded.
- [ ] No server-side caching/storage of HTML, Markdown, or target URLs is introduced.
- [ ] Logs do not include full query-bearing target URLs.
- [ ] HTML parsing is inert; no live DOM insertion of raw source HTML occurs.
- [ ] `javascript:`, event-handler attributes, scripts, forms, iframes, and raw HTML payloads do not survive into rendered preview.
- [ ] Markdown rendering continues through the existing DOMPurify path and fails closed if unavailable.
- [ ] Response size/time/rate caps are enforced on decompressed bytes and streaming chunks.
- [ ] The DNS-TOCTOU limitation is documented rather than hidden.
- [ ] Privacy copy accurately distinguishes local file bytes from public webpage URL fetching.
- [ ] The user is warned not to import signed/private-token URLs.
- [ ] Remote image/subresource loading in rendered Markdown is acknowledged accurately rather than implicitly promising that no third-party browser requests occur after import.
- [ ] Static SPA fallback changes do not introduce path traversal or turn unknown `/api/*` paths into HTML responses.

---

## 10. Risk register

| Risk | Impact | Mitigation |
|---|---|---|
| Readability misses a legitimate non-article page | extraction failure/empty output | bounded semantic `<main>`/`<article>` fallback, fixtures, honest error |
| Readability over-selects navigation on unusual pages | noisy Markdown | fixture invariants, quality corpus, no whole-body fallback |
| Large/complex HTML conversion blocks the browser main thread | UI jank on pathological pages | 4 MiB input cap, conversion measurements, clear failure rather than a worker architecture that cannot use DOMParser/Readability directly |
| SPA fallback differs between Vercel and Cloudflare | canonical links 404 | preview verification before merge; route tests; deployment gate |
| Deep-link import overwrites user's existing document | data loss/loss of trust | share-style ephemeral autosave semantics, edit-cancel behavior, and e2e IDB test |
| Query reconstruction misparses target `s`/`appsurface` params | wrong app mode or lost target query | parser-before-app-param boot order and dedicated tests |
| Charset mishandling corrupts older articles | mojibake | charset-aware TextDecoder tests, including BOM handling and bounded meta-charset sniffing when the HTTP header is absent |
| The Markdown rewrite/H1 scanner is not a full CommonMark parser | missed rewrites or corrupted technical Markdown | conservative scanner leaves ambiguous constructs unchanged, fixture coverage for fenced/inline/indented code, reference links, angle destinations, frontmatter, and Setext/ATX headings |
| Lazy-loaded scripts fail offline/cache mismatch | feature unavailable | versioned same-origin assets, license/file assertions, clear error |
| Endpoint abused as a general fetch proxy | cost/abuse | content-type admission, caps, rate limiting, no arbitrary content types, self-target block |
| Public but signed/capability URLs are transited server-side | privacy surprise | explicit copy/warning; no caching/logging |
| Sites object to automated retrieval even for user-initiated public pages | blocking/reputational or terms risk | no crawling/batch mode, no CAPTCHA/paywall bypass, honest User-Agent, rate limits, failure instead of evasion |
| Committing real article fixtures raises copyright/noise problems | legal/repo hygiene | synthetic fixtures in git; live smoke network-gated |
| `turndown-plugin-gfm` is old | maintenance risk | tiny surface, pinned version, tests, replaceable behind module |
| Source URL persistence is additive IDB schema work | older clients ignore the field; newer clients must tolerate its absence | additive optional field, migration-free restore tests, no schema rewrite |
| Per-isolate rate limiting is not global | distributed serverless traffic can exceed the nominal per-IP budget | keep request/content caps strict, monitor, add platform WAF/upstream controls if abuse appears |

---

## 11. Open decisions to confirm before coding

The implementation can proceed with the recommended defaults, but these are product choices worth one explicit confirmation:

1. **Deep-link storage semantics:** use share-style ephemeral import (recommended) rather than immediate autosave replacement.
2. **Failure recovery UX:** open the Load modal prefilled with the failed target (recommended) rather than only showing a toast.

Everything else in this plan is intended as a decision, not an open question.

---

## 12. Acceptance criteria

Solution A is complete when all of the following are true:

1. `https://flatwrite.md/scroll.in/article/1097662/prashant-panjiars-ayodhya-epicentre-of-a-divide-is-a-testament-to-the-power-of-photographs` opens FlatWrite and loads a clean Markdown representation of the article without manual paste.
2. The output has the correct title/H1 and article body, absolute links/images, no accidental provenance frontmatter, no scripts/raw JSON-LD, and no substantial trending/ad/share/related-article chrome.
3. Manual Load-from-URL handles `.html`, `.xhtml`, and extensionless HTML pages while document, CSV, markdown, and direct URL behavior remain regression-free.
4. Conversion happens in the browser. `/api/fetch-webpage` only fetches bytes and metadata.
5. Query-bearing target URLs survive reconstruction; embedded `s` and `appsurface` parameters do not trigger FlatWrite modes.
6. Source URL provenance is preserved through FlatWrite's supported `url` state/share metadata and restored after autosave/reload.
7. Import failure never leaves CAPTCHA/challenge/app-shell text in the editor and never overwrites IndexedDB content.
8. Security, rate-limit, redirect, size, content-type, and self-target tests pass.
9. Unit, import e2e, vendor regeneration, Bruno lint, and CI lanes pass.
10. README/TECH-SPEC/OpenAPI/privacy copy accurately describe the behavior.
11. Production smoke evidence exists for canonical deep-link routing, endpoint behavior, a private-target rejection, and one real simple-article import.
12. The release measurement shows browser conversion is not the latency bottleneck: median below 100 ms and p95 below 150 ms on the article/documentation fixture corpus, with end-to-end network time reported separately rather than hidden inside that conversion metric.

---

## 13. Execution order summary

The safest commit sequence is:

1. Fixture corpus + parser skeleton tests.
2. Shared public-fetch refactor with fetch-document parity.
3. `/api/fetch-webpage` endpoint + routing + endpoint tests.
4. Dependency vendoring + conversion module + fixture tests.
5. Boot/modal/editor integration + e2e.
6. Docs/OpenAPI/Bruno/copy/accessibility.
7. Performance measurements + preview/production deployment verification.

Do not start with the UI. The feature depends on routing, fetch semantics, and conversion correctness being pinned first.
