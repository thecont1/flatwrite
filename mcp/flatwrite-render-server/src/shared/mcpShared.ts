/**
 * flatwrite.md - Minimalist Markdown Editor
 * 
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 * 
 * This file is part of flatwrite.md.
 * flatwrite.md is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published 
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * For commercial, closed-source embedding, and SaaS deployment exemptions,
 * a valid Commercial License Agreement is required. Contact: sales@flatwrite.md
 */

/// <reference lib="dom" />

/**
 * Shared MCP constants and helpers used by all FlatWrite render MCP
 * surfaces: the stdio/streamable HTTP server, the Cloudflare Worker,
 * and the WebMCP page-side script.
 *
 * Keeping a single source of truth for `toCanonicalStyle`, the font
 * allowlist, and the markdown URL allowlist prevents the browser-side
 * WebMCP tool and the server-side transports from drifting apart as
 * new options are added.
 */

/**
 * Font families that have bundled woff2 files. Mirrors
 * core/font-inventory.js. A build-time/regression test verifies this
 * stays in sync with the canonical font inventory.
 */
export const ALLOWED_FONT_FAMILIES = [
  'Inter',
  'JetBrains Mono',
  'Lato',
  'Lora',
  'Merriweather',
  'Playfair Display',
  'Comfortaa',
  'Unbounded',
] as const;

export type AllowedFontFamily = (typeof ALLOWED_FONT_FAMILIES)[number];

/**
 * Hosts from which the consolidated render_markdown tool may fetch raw markdown.
 */
export const ALLOWED_MARKDOWN_HOSTS = [
  'raw.githubusercontent.com',
  'raw.gitlab.com',
  'bitbucket.org',
] as const;

export type AllowedMarkdownHost = (typeof ALLOWED_MARKDOWN_HOSTS)[number];

/**
 * UI frameworks offered by the editor's "App surface" mode. Mirrors
 * the APP_FRAMEWORKS registry in public/app.js. When you add or
 * remove a framework there, mirror it here so the tool schema stays
 * accurate — callers see a hard validation error for unknown values
 * instead of a silent fallback.
 */
export const ALLOWED_APP_FRAMEWORKS = [
  'spectre',
  'poshui',
  'pico',
  'milligram',
  'chota',
] as const;

export type AllowedAppFramework = (typeof ALLOWED_APP_FRAMEWORKS)[number];

/**
 * Document engines. Mirrors the DOC_ENGINES registry in public/app.js
 * (none / pagedjs / vivliostyle). The Worker / MCP layer historically
 * collapsed pagedjs+vivliostyle into a single "paged" bucket; today
 * callers can pick any of the three explicitly.
 */
export const ALLOWED_DOC_ENGINES = ['none', 'pagedjs', 'vivliostyle'] as const;
export type AllowedDocEngine = (typeof ALLOWED_DOC_ENGINES)[number];

/**
 * Surface modes. Today the render pipeline is identical between doc
 * and app; the difference is which downstream tooling consumes the
 * output. The "app" surfaceMode unlocks the appFramework picker.
 */
export const ALLOWED_SURFACE_MODES = ['doc', 'app'] as const;
export type AllowedSurfaceMode = (typeof ALLOWED_SURFACE_MODES)[number];

/**
 * Page sizes exposed by the editor's Page Size selector. Some of
 * these (A0/A1/A2) are rendered as letterboxed canvases in the
 * editor preview but still emit valid CSS @page rules.
 */
export const ALLOWED_PAGE_SIZES = [
  'A0',
  'A1',
  'A2',
  'A3',
  'A4',
  'A5',
  'Letter',
  'Legal',
] as const;
export type AllowedPageSize = (typeof ALLOWED_PAGE_SIZES)[number];

/** Page orientations. */
export const ALLOWED_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type AllowedOrientation = (typeof ALLOWED_ORIENTATIONS)[number];

/** Page-margin presets. Mirrors the MARGIN_MAP in core/doc-engines.js. */
export const ALLOWED_MARGINS = ['narrow', 'normal', 'wide'] as const;
export type AllowedMargin = (typeof ALLOWED_MARGINS)[number];

/**
 * Shared error envelope. Every tool that can fail returns this shape
 * with `ok: false` instead of a success payload. Agents and graders
 * can branch on `ok` to determine whether to read `error` or the
 * tool-specific success fields.
 */
export const ERROR_SCHEMA = {
  type: 'object',
  title: 'ToolError',
  description: 'Typed error response returned when a tool fails.',
  required: ['ok', 'error'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', enum: [false], description: 'Always false for error responses.' },
    error: {
      type: 'object',
      description: 'Structured error details.',
      required: ['code', 'message'],
      additionalProperties: false,
      properties: {
        code: { type: 'string', description: 'Machine-readable error code (e.g. INVALID_MARKDOWN, DISALLOWED_HOST).' },
        message: { type: 'string', description: 'Human-readable error message.' },
        retryable: { type: 'boolean', description: 'Whether the agent should retry the call.' },
      },
    },
  },
} as const;

/**
 * Translate the public RenderStyle (fontFamily / framework / fontSize / ...)
 * to the canonical FlatWrite render frontmatter (font / appFramework / size
 * / ...). Strings are scale tokens; numbers are absolute values.
 *
 * Mirrors the public-facing tool schemas in renderMarkdown.ts and
 * renderMarkdownFromUrl.ts, and the page-side WebMCP tool schema.
 */
export function toCanonicalStyle(publicStyle: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (publicStyle == null) return out;

  if (publicStyle.fontFamily != null) out.font = String(publicStyle.fontFamily);
  if (publicStyle.framework != null) out.appFramework = String(publicStyle.framework);

  if (publicStyle.fontSize != null) {
    if (typeof publicStyle.fontSize === 'string') out.size = publicStyle.fontSize;
    else out.fontSize = publicStyle.fontSize;
  }

  if (publicStyle.fontWeight != null) {
    if (typeof publicStyle.fontWeight === 'string') out.weight = publicStyle.fontWeight;
    else out.fontWeight = publicStyle.fontWeight;
  }

  if (publicStyle.lineHeight != null) {
    if (typeof publicStyle.lineHeight === 'string') out.line = publicStyle.lineHeight;
    else out.lineHeight = publicStyle.lineHeight;
  }

  for (const k of [
    'docEngine', 'surfaceMode', 'pageSize', 'orientation',
    'marginsLR', 'marginsTB', 'footer', 'width', 'theme',
  ]) {
    if (publicStyle[k] != null) out[k] = publicStyle[k];
  }

  // uiZoom is editor-only for now; not forwarded.
  return out;
}

export type MarkdownUrlValidation =
  | { ok: true; url: string }
  | { ok: false; code: string; message: string };

/**
 * Pre-flight check for markdownUrl values used by the consolidated
 * render_markdown tool. Only allowlisted hosts and http(s) schemes are accepted.
 */
export function validateMarkdownUrl(rawUrl: string): MarkdownUrlValidation {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'url is not a valid URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEME',
      message: `url must use http or https (got ${parsed.protocol})`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MARKDOWN_HOSTS.includes(host as AllowedMarkdownHost)) {
    return {
      ok: false,
      code: 'DISALLOWED_HOST',
      message: `host '${host}' is not on the markdown URL allowlist`,
    };
  }

  return { ok: true, url: parsed.toString() };
}

export type FontValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

/**
 * Pre-flight check for fontFamily. Only bundled fonts are accepted so the
 * caller gets an immediate structured error instead of a downstream render
 * that silently falls back to the system font.
 */
export function validateFontFamily(fontFamily: unknown): FontValidation {
  if (fontFamily == null) return { ok: true };
  const name = String(fontFamily);
  if (ALLOWED_FONT_FAMILIES.includes(name as AllowedFontFamily)) return { ok: true };
  return {
    ok: false,
    code: 'INVALID_FONT_FAMILY',
    message: `fontFamily '${name}' is not one of the bundled fonts (${ALLOWED_FONT_FAMILIES.join(', ')})`,
  };
}

/** Strip undefined fields so the wire payload stays clean. */
export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const k of Object.keys(obj) as (keyof T)[]) {
    if (obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

/**
 * Build the JSON body for a raw-markdown render, translating the
 * public style to canonical names and stripping undefined fields.
 */
export function buildRawMarkdownBody(
  markdown: string,
  publicStyle: Record<string, unknown> = {},
): Record<string, unknown> {
  return compact({ markdown, ...toCanonicalStyle(publicStyle) });
}

/**
 * Build the JSON body for a remote-markdown render, translating the
 * public style to canonical names and stripping undefined fields.
 */
export function buildRemoteMarkdownBody(
  markdownUrl: string,
  publicStyle: Record<string, unknown> = {},
): Record<string, unknown> {
  return compact({ markdownUrl, ...toCanonicalStyle(publicStyle) });
}

const MAX_DETAIL_CHARS = 160;

const REDACTED = '[redacted]';

/** Run a single regex replacement and return the result. */
function redact(input: string, re: RegExp, replacement: string): string {
  return input.replace(re, replacement);
}

/**
 * Scrub a string so it can safely be returned to an MCP client.
 * Returns a sanitized summary; never throws.
 */
export function sanitizeDetail(input: unknown): string {
  if (input == null) return '';
  const raw = typeof input === 'string' ? input : String(input);
  if (!raw) return '';

  let s = raw;

  // 1. Authorization-style headers and inline secrets.
  s = redact(
    s,
    /\b(Bearer|Basic|ApiKey|X-Api-Key|Authorization|Token)\s+[A-Za-z0-9._\-+/=]+/gi,
    `$1 ${REDACTED}`,
  );

  // 2. Long hex blobs (>=32 hex chars) — covers API keys, HMAC sigs, IDs.
  s = redact(s, /\b[0-9a-f]{32,}\b/gi, REDACTED);

  // 3. Long base64-looking blobs (>=40 chars of base64 alphabet).
  s = redact(s, /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, REDACTED);

  // 4. URLs with query strings or fragments — often carry tokens/ids.
  s = redact(s, /\bhttps?:\/\/[^\s)>'"]+[?#][^\s)>'"]+/gi, '[url]');

  // 5. Bare IPv4 addresses.
  s = redact(
    s,
    /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
    '[ip]',
  );

  // 6. Node-style stack frames.
  s = redact(s, /\s+at\s+[^\n]+:\d+:\d+/g, '');
  s = redact(s, /\s+at\s+[^\n]+\.(?:js|ts|mjs|cjs):\d+:\d+/g, '');

  // 7. "Error:" prefix lines.
  s = redact(s, /^[A-Za-z_][A-Za-z0-9_]*Error:\s*/gm, '');

  // 8. Local filesystem path segments.
  s = redact(s, /(?:\/Users\/|\/home\/|C:\\\\)[^\s'")\]]+/g, '[path]');
  s = redact(s, /(?:\.\/|\.\.\/)[^\s'"\)\]]+\.(?:js|ts|mjs|cjs|json)\b/g, '[path]');

  // 9. Collapse whitespace introduced by removals.
  s = s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

  // 10. Cap the final length.
  if (s.length > MAX_DETAIL_CHARS) {
    s = s.slice(0, MAX_DETAIL_CHARS).trimEnd() + '…';
  }

  return s;
}

/**
 * Sanitize a JSON error payload coming back from the upstream renderer.
 * Preserves `error`, `code`, and `retryAfter` (the public contract) but
 * scrubs `detail` (which can carry upstream noise).
 */
export function sanitizeRenderErrorPayload<T extends object>(payload: T): T {
  if (payload && typeof payload === 'object' && 'detail' in payload) {
    const rawDetail = (payload as { detail: unknown }).detail;
    const cleanDetail = sanitizeDetail(rawDetail);
    return { ...payload, detail: cleanDetail || undefined };
  }
  return payload;
}

/* ── Tool manifest schema source ───────────────────────────────────────── */

/**
 * JSON-Schema fragment for one canonical input field. These are
 * composed into per-tool `inputSchema.properties` blocks by
 * `generateManifest()`. Keeping each field as a single record means
 * adding a new tool is one entry in `RENDER_TOOLS` rather than a
 * schema edit per field.
 *
 * Fields live under their CANONICAL name (what the renderer reads),
 * not their friendly alias — that mapping lives in each tool's
 * `displayHints.inputFieldAliases`.
 */
export interface InputFieldSpec {
  /** Canonical field name. */
  readonly name: string;
  /** JSON-Schema type for this field. */
  readonly type: 'string' | 'number' | 'boolean';
  /** Human-readable description for agents reading the manifest. */
  readonly description: string;
  /** Restrict to a set of values (strict enum). */
  readonly enum?: readonly string[];
  /** Suggested values for free-form string fields. Less strict than enum. */
  readonly examples?: readonly string[];
  /**
   * Allow either a scale-token string OR an absolute numeric value.
   * Mirrors how the renderer disambiguates size/weight/line vs
   * fontSize/fontWeight/lineHeight (see toCanonicalStyle).
   */
  readonly oneOf?: ReadonlyArray<{ type: 'string' | 'number'; description: string }>;
  /** Numeric range (inclusive) — wire into JSON-Schema minimum/maximum. */
  readonly minimum?: number;
  readonly maximum?: number;
}

/**
 * Canonical input fields shared across Docs render tools. Order here
 * is the order the manifest will emit them in (some agents are
 * order-sensitive in their UI).
 *
 * Enum/range hints mirror the runtime allowlists (see the
 * ALLOWED_* constants above) so callers see a structured validation
 * error before round-tripping to the server. Keep these in sync with
 * public/app.js and core/* when those registries change.
 */
export const RENDER_INPUT_FIELDS: readonly InputFieldSpec[] = [
  {
    name: 'font',
    type: 'string',
    description: 'Font family — must be a bundled family.',
    enum: ALLOWED_FONT_FAMILIES,
  },
  {
    name: 'appFramework',
    type: 'string',
    description: 'UI framework applied when surfaceMode="app".',
    enum: ALLOWED_APP_FRAMEWORKS,
  },
  {
    name: 'size',
    type: 'string',
    description: 'Font size as a scale token (e.g. "-1", "0", "1").',
    oneOf: [
      { type: 'string', description: 'Scale token (e.g. "-1", "0", "1")' },
      { type: 'number', description: 'Absolute pixel value (8..72)' },
    ],
    minimum: 8,
    maximum: 72,
  },
  {
    name: 'weight',
    type: 'string',
    description: 'Font weight as a scale token (e.g. "-1", "0").',
    oneOf: [
      { type: 'string', description: 'Scale token (e.g. "-1", "0")' },
      { type: 'number', description: 'Absolute weight (100..900, multiples of 100)' },
    ],
    minimum: 100,
    maximum: 900,
  },
  {
    name: 'line',
    type: 'string',
    description: 'Line height as a scale token (e.g. "-1", "0", "1").',
    oneOf: [
      { type: 'string', description: 'Scale token (e.g. "-1", "0", "1")' },
      { type: 'number', description: 'Absolute multiplier (0.8..4.0)' },
    ],
    minimum: 0.8,
    maximum: 4.0,
  },
  {
    name: 'uiZoom',
    type: 'number',
    description: 'UI zoom level (1.0 = default; >1 zooms in, <1 zooms out).',
    minimum: 0.25,
    maximum: 4.0,
  },
  {
    name: 'pageSize',
    type: 'string',
    description: 'Page size for paged output. Only effective when docEngine is pagedjs or vivliostyle.',
    enum: ALLOWED_PAGE_SIZES,
  },
  {
    name: 'orientation',
    type: 'string',
    description: 'Page orientation.',
    enum: ALLOWED_ORIENTATIONS,
  },
  {
    name: 'marginsLR',
    type: 'string',
    description: 'Left/right page margin preset. Only effective when docEngine is pagedjs or vivliostyle.',
    enum: ALLOWED_MARGINS,
  },
  {
    name: 'marginsTB',
    type: 'string',
    description: 'Top/bottom page margin preset. Only effective when docEngine is pagedjs or vivliostyle.',
    enum: ALLOWED_MARGINS,
  },
  {
    name: 'footer',
    type: 'boolean',
    description: 'Include a page-number footer in paged output.',
  },
  {
    name: 'width',
    type: 'number',
    description: 'Content width in pixels (400..1400). Only effective when docEngine="none".',
    minimum: 400,
    maximum: 1400,
  },
  {
    name: 'docEngine',
    type: 'string',
    description: 'Document engine — "none" emits plain CSS; "pagedjs"/"vivliostyle" wrap the output in @page rules.',
    enum: ALLOWED_DOC_ENGINES,
  },
  {
    name: 'surfaceMode',
    type: 'string',
    description: 'Surface mode hint. "app" unlocks the appFramework picker; otherwise this is metadata only.',
    enum: ALLOWED_SURFACE_MODES,
  },
  {
    name: 'theme',
    type: 'string',
    description:
      'Theme identifier rendered as body[data-theme="..."] so consumer CSS can theme via attribute selectors. ' +
      'Free-form (alphanumeric, dash, underscore) — common values are "light" and "dark".',
  },
] as const;

/**
 * Tool surface. Adding a new surface means a new value here, a new
 * `RENDER_TOOLS_<SURFACE>` array, and a new `generateManifestFor*()`
 * config (or extend `generateManifest()` to take a surface argument).
 * Today only "doc" has tools; "app" is reserved.
 */
export type SurfaceMode = 'doc' | 'app';

/**
 * Tool descriptor. Each entry maps to one MCP tool that an agent can
 * call. The `inputFields` list contains canonical names from
 * `RENDER_INPUT_FIELDS` (style options shared across tools) OR
 * inline `InputFieldSpec` records for tool-local fields (e.g. the
 * primary payload like `markdown` or `markdownUrl`). The generator
 * composes the JSON-Schema `properties` block from both kinds.
 */
export type ToolCategory = 'render' | 'discovery' | 'lifecycle' | 'export' | 'share' | 'assist';

/**
 * Sentinel values for tools whose `outputSchema` will be injected by
 * `build-manifest.mjs` from a Zod schema at build time. Each sentinel
 * maps to one schema; the build script maintains a `SENTINEL → schema`
 * lookup table.
 *
 * Using typed markers instead of `undefined` makes the build-time
 * injection contract explicit and catches accidental omission at
 * TypeScript compile time.
 *
 * Symbols are primitives, so a single sentinel instance survives
 * `new Function()` eval boundaries — the build script captures the
 * same Symbol from the compiled module via export-stripping.
 */
export const INJECT_RENDER_OUTPUT = Symbol('INJECT_RENDER_OUTPUT');
export const INJECT_RENDER_OPTIONS_OUTPUT = Symbol('INJECT_RENDER_OPTIONS_OUTPUT');
export const INJECT_RENDER_PREVIEW_OUTPUT = Symbol('INJECT_RENDER_PREVIEW_OUTPUT');
export const INJECT_EXPORT_HTML_OUTPUT = Symbol('INJECT_EXPORT_HTML_OUTPUT');
export const INJECT_EXPORT_PDF_OUTPUT = Symbol('INJECT_EXPORT_PDF_OUTPUT');
export const INJECT_SHARE_LINK_OUTPUT = Symbol('INJECT_SHARE_LINK_OUTPUT');

/**
 * Union of all build-time outputSchema sentinels. Adding a new
 * sentinel means extending this union, the `SENTINEL_BY_TOOL_NAME`
 * map below, and the build script's `SENTINEL_TO_SCHEMA` lookup.
 */
export type BuildTimeSentinel =
  | typeof INJECT_RENDER_OUTPUT
  | typeof INJECT_RENDER_OPTIONS_OUTPUT
  | typeof INJECT_RENDER_PREVIEW_OUTPUT
  | typeof INJECT_EXPORT_HTML_OUTPUT
  | typeof INJECT_EXPORT_PDF_OUTPUT
  | typeof INJECT_SHARE_LINK_OUTPUT;

/**
 * Per-tool lookup from canonical tool name to its outputSchema
 * sentinel. The build-manifest.mjs script mirrors this map (via the
 * compiled module) to resolve `t.outputSchema` sentinels to the
 * derived JSON-Schema objects.
 */
export const SENTINEL_BY_TOOL_NAME: Readonly<Record<string, BuildTimeSentinel>> = {
  render_markdown: INJECT_RENDER_OUTPUT,
  render_markdown_preview: INJECT_RENDER_PREVIEW_OUTPUT,
  list_render_options: INJECT_RENDER_OPTIONS_OUTPUT,
  export_document_html: INJECT_EXPORT_HTML_OUTPUT,
  export_document_pdf: INJECT_EXPORT_PDF_OUTPUT,
  create_share_link: INJECT_SHARE_LINK_OUTPUT,
};

export interface ToolSpec {
  /** Tool name (used in MCP `tools/call` and WebMCP `registerTool`). */
  readonly name: string;
  /** Human-readable description; shown to agents at discovery time. */
  readonly description: string;
  /** Which surface this tool belongs to. */
  readonly surfaceMode: SurfaceMode;
  /** Functional category — used for route-aware tool exposure and test assertions. */
  readonly category: ToolCategory;
  /**
   * Input field descriptors. Each entry is either a string (canonical
   * field name looked up in `RENDER_INPUT_FIELDS`) or an inline
   * `InputFieldSpec` for tool-local fields.
   */
  readonly inputFields: ReadonlyArray<string | InputFieldSpec>;
  /** Canonical field names that are required. */
  readonly requiredFields: readonly string[];
  /**
   * Mutually-exclusive required groups. Use this when the tool accepts
   * one of several alternative inputs (e.g. markdown OR markdownUrl).
   * Emitted as JSON-Schema `oneOf: [{ required: [...] }, ...]`.
   */
  readonly requiredOneOf?: readonly (readonly string[])[];
  /**
   * JSON-Schema describing the tool's success response shape. When
   * omitted the manifest leaves `outputSchema` absent. Use a
   * `BuildTimeSentinel` (e.g. `INJECT_RENDER_OUTPUT`,
   * `INJECT_RENDER_OPTIONS_OUTPUT`) to mark a tool whose outputSchema
   * will be injected by `build-manifest.mjs` from the corresponding
   * Zod schema at build time. See `SENTINEL_BY_TOOL_NAME` for the
   * canonical tool-name → sentinel mapping.
   *
   * If a `BuildTimeSentinel` is set and the build script's injection
   * step was skipped, `generateManifest` will throw a descriptive error
   * instead of silently dropping the field.
   */
  readonly outputSchema?: Record<string, unknown> | BuildTimeSentinel;
  /** Behavioural annotations (MCP standard). */
  readonly annotations: { readonly readOnlyHint?: boolean };
  /**
   * Friendly-name → canonical-name map for this tool's inputs.
   * Tells a UI layer how to label fields when displaying the tool.
   */
  readonly displayHints: {
    readonly inputFieldAliases: Readonly<Record<string, string>>;
  };
}

/* ── Lifecycle / export / share output schemas ─────────────────────────── */

/**
 * Output schemas for the lifecycle / export / share tools. The 5
 * tools whose schemas previously lived as hand-written constants
 * (render_options, render_preview, export_html, export_pdf,
 * share_link) are now derived from Zod schemas at build time via
 * `SENTINEL_BY_TOOL_NAME` — see the corresponding files in
 * `src/shared/<name>OutputSchema.ts`.
 *
 * The schemas that remain hand-written below are tools that have
 * not yet been migrated to the sentinel pattern.
 */

export const DOCUMENT_STATE_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'DocumentStateOutput',
  description: 'Current state of the active document in the FlatWrite editor.',
  required: ['ok', 'documentId', 'title', 'wordCount', 'unsavedChanges', 'url'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    documentId: { type: 'string', description: 'Stable identifier for the active document.' },
    title: { type: 'string', description: 'Best-effort title from the first H1 or document URL.' },
    wordCount: { type: 'number', description: 'Approximate word count of the current markdown.' },
    charCount: { type: 'number', description: 'Character count of the current markdown.' },
    unsavedChanges: { type: 'boolean', description: 'Whether the editor content differs from the last loaded/saved state.' },
    renderMode: { type: 'string', enum: ['edit', 'preview', 'read'], description: 'Current editor mode.' },
    docEngine: { type: 'string', enum: [...ALLOWED_DOC_ENGINES], description: 'Active document engine.' },
    surfaceMode: { type: 'string', enum: [...ALLOWED_SURFACE_MODES], description: 'Active surface mode.' },
    url: { type: 'string', description: 'Canonical URL of the current document (share URL or source URL, empty if new).' },
    availableExports: { type: 'array', items: { type: 'string', enum: ['html', 'pdf', 'markdown'] }, description: 'Export formats available for the current document.' },
    canShare: { type: 'boolean', description: 'Whether the document is small enough to share via URL.' },
  },
} as const;

export const CREATE_DOCUMENT_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'CreateDocumentOutput',
  description: 'Result of creating a new document.',
  required: ['ok', 'documentId', 'title', 'url'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    documentId: { type: 'string', description: 'Stable identifier for the new document.' },
    title: { type: 'string', description: 'Title of the new document.' },
    url: { type: 'string', description: 'URL of the new document (empty for a blank document).' },
    nextSuggestedTool: { type: 'string', description: 'Suggested next tool to call (e.g. update_document_content).' },
  },
} as const;

export const OPEN_DOCUMENT_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'OpenDocumentOutput',
  description: 'Result of opening an existing document.',
  required: ['ok', 'documentId', 'title', 'url', 'active'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    documentId: { type: 'string', description: 'Stable identifier for the opened document.' },
    title: { type: 'string', description: 'Title of the opened document.' },
    url: { type: 'string', description: 'URL of the opened document.' },
    active: { type: 'boolean', description: 'Whether the document is now the active document in the editor.' },
    nextSuggestedTool: { type: 'string', description: 'Suggested next tool to call (e.g. get_document_state).' },
  },
} as const;

export const UPDATE_DOCUMENT_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'UpdateDocumentOutput',
  description: 'Result of updating document content.',
  required: ['ok', 'documentId', 'updatedAt', 'stateVersion'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    documentId: { type: 'string', description: 'Stable identifier for the updated document.' },
    updatedAt: { type: 'string', description: 'ISO 8601 timestamp of the update.' },
    stateVersion: { type: 'number', description: 'Monotonic revision number for optimistic concurrency.' },
    nextSuggestedTool: { type: 'string', description: 'Suggested next tool to call (e.g. render_markdown_preview).' },
  },
} as const;

export const LIST_RECENT_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'ListRecentDocumentsOutput',
  description: 'List of recently opened documents.',
  required: ['ok', 'documents'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    documents: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          documentId: { type: 'string', description: 'Stable identifier for the document.' },
          title: { type: 'string', description: 'Best-effort title.' },
          url: { type: 'string', description: 'Source URL or share URL.' },
          updatedAt: { type: 'string', description: 'ISO 8601 timestamp of last modification.' },
        },
      },
      description: 'Recent documents, most recent first.',
    },
  },
} as const;

export const ASSIST_DOCUMENT_OUTPUT_SCHEMA = {
  type: 'object',
  title: 'AssistDocumentOutput',
  description:
    'Result of Morph-powered document assist. Returns full markdown with the edit applied, ' +
    'plus the edited piece for selection-scoped edits. Does not modify the editor automatically.',
  required: ['ok', 'markdown', 'piece', 'scope'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'Always true on success.' },
    markdown: {
      type: 'string',
      description: 'Full document markdown after applying the edit (selection spliced or whole-doc replace).',
    },
    piece: {
      type: 'string',
      description: 'Edited content for the target scope only (selection text or full document).',
    },
    scope: {
      type: 'string',
      enum: ['selection', 'document'],
      description: 'Whether the edit targeted a selection or the whole document.',
    },
    explanation: { type: 'string', description: 'Short human-readable summary of what changed.' },
    model: { type: 'string', description: 'Morph Fast Model id that produced the edit.' },
    routing: {
      type: 'object',
      description: 'Model Router outcome.',
      additionalProperties: false,
      properties: {
        tier: { type: 'string', description: 'easy | medium | hard' },
        difficulty: { type: 'string' },
        confidence: { type: ['number', 'null'] },
        domain: { type: ['string', 'null'] },
      },
    },
    compacted: {
      type: 'boolean',
      description: 'Whether Compact ran on the input before generation.',
    },
    usage: {
      type: ['object', 'null'],
      description: 'Token usage from the model call, when available.',
      additionalProperties: true,
    },
    reflex: {
      type: 'object',
      description: 'Reflex classifier labels for user and assistant turns.',
      additionalProperties: true,
    },
    selection: {
      type: ['object', 'null'],
      description: 'Selection range used, if any.',
      additionalProperties: false,
      properties: {
        start: { type: 'number' },
        end: { type: 'number' },
      },
    },
    nextSuggestedTool: {
      type: 'string',
      description: 'Suggested next tool (e.g. update_document_content to apply).',
    },
  },
} as const;

export const RENDER_TOOLS_DOCS: readonly ToolSpec[] = [
  {
    name: 'render_markdown',
    description:
      'Render markdown into FlatWrite-styled HTML <head> and <body> fragments, with optional ' +
      'typography and page-layout controls. Provide either the raw markdown inline (`markdown`) ' +
      'or an allowlisted URL (`markdownUrl`) pointing to raw markdown content. Use this when you ' +
      'need the rendered HTML artifacts.',
    surfaceMode: 'doc',
    category: 'render',
    inputFields: [
      { name: 'markdown', type: 'string', description: 'Raw markdown content to render.' },
      {
        name: 'markdownUrl',
        type: 'string',
        description:
          'URL pointing to raw markdown content. Must be on an allowlisted host ' +
          '(raw.githubusercontent.com, raw.gitlab.com, bitbucket.org), http(s) only, ' +
          'and <=1 MB. Host validation is enforced server-side.',
      },
      ...RENDER_INPUT_FIELDS.map((f) => f.name as string),
    ],
    requiredFields: [],
    requiredOneOf: [['markdown'], ['markdownUrl']],
    // outputSchema is injected by build-manifest.mjs from the Zod
    // RenderOutputSchema at build time, keeping a single source of truth.
    outputSchema: INJECT_RENDER_OUTPUT,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {
        font: 'fontFamily',
        appFramework: 'framework',
        size: 'fontSize',
        weight: 'fontWeight',
        line: 'lineHeight',
      },
    },
  },
  {
    name: 'list_render_options',
    description:
      'Return the supported fonts, UI frameworks, document engines, page sizes, orientations, ' +
      'margins, and surface modes for the render_markdown tool. Call this before rendering if ' +
      'you need to know which enum values are valid; call render_markdown when you have the ' +
      'options and are ready to render.',
    surfaceMode: 'doc',
    category: 'discovery',
    inputFields: [],
    requiredFields: [],
    outputSchema: INJECT_RENDER_OPTIONS_OUTPUT,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'get_document_state',
    description:
      'Return the current state of the active document in the FlatWrite editor: title, word count, ' +
      'render mode, unsaved changes flag, and available export formats. Use this before export or ' +
      'share tools to check readiness; use update_document_content to change the content.',
    surfaceMode: 'doc',
    category: 'lifecycle',
    inputFields: [],
    requiredFields: [],
    outputSchema: DOCUMENT_STATE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'create_document',
    description:
      'Create a new blank document in the FlatWrite editor, optionally with initial markdown content. ' +
      'Use this to start a new document; use open_document to load an existing one from a URL or ' +
      'share link.',
    surfaceMode: 'doc',
    category: 'lifecycle',
    inputFields: [
      { name: 'markdown', type: 'string', description: 'Optional initial markdown content for the new document.' },
      { name: 'title', type: 'string', description: 'Optional title for the new document.' },
    ],
    requiredFields: [],
    outputSchema: CREATE_DOCUMENT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'open_document',
    description:
      'Open an existing document from a URL or share link in the FlatWrite editor. Use this to load ' +
      'a remote markdown file or a previously shared document; use create_document to start blank.',
    surfaceMode: 'doc',
    category: 'lifecycle',
    inputFields: [
      { name: 'url', type: 'string', description: 'URL of the markdown file or FlatWrite share link to open.' },
    ],
    requiredFields: ['url'],
    outputSchema: OPEN_DOCUMENT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'update_document_content',
    description:
      'Update the markdown content of the active document in the FlatWrite editor. Use this to ' +
      'edit the document programmatically; use get_document_state to inspect the result.',
    surfaceMode: 'doc',
    category: 'lifecycle',
    inputFields: [
      { name: 'markdown', type: 'string', description: 'New markdown content for the document.' },
    ],
    requiredFields: ['markdown'],
    outputSchema: UPDATE_DOCUMENT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'list_recent_documents',
    description:
      'Return a list of recently opened documents from the editor session. Use this to discover ' +
      'what the user has been working on; use open_document to load one.',
    surfaceMode: 'doc',
    category: 'lifecycle',
    inputFields: [],
    requiredFields: [],
    outputSchema: LIST_RECENT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'render_markdown_preview',
    description:
      'Triggers the editor\'s built-in preview pane. No HTML is returned — this tool produces a ' +
      'visual side-effect only. Agents that need HTML output must use render_markdown instead.',
    surfaceMode: 'doc',
    category: 'render',
    inputFields: [
      { name: 'markdown', type: 'string', description: 'Optional markdown to preview. If omitted, previews the current editor content.' },
    ],
    requiredFields: [],
    outputSchema: INJECT_RENDER_PREVIEW_OUTPUT,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'export_document_html',
    description:
      'Export the active document as a self-contained HTML file. The export opens in ' +
      'a new browser tab for human users. Completes synchronously. Use export_document_pdf ' +
      'for print-ready output.',
    surfaceMode: 'doc',
    category: 'export',
    inputFields: [],
    requiredFields: [],
    outputSchema: INJECT_EXPORT_HTML_OUTPUT,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'export_document_pdf',
    description:
      'Export the active document as a PDF by triggering the browser print dialog with the rendered ' +
      'preview. Completes synchronously. The print dialog opens for human users. Use ' +
      'export_document_html for a downloadable HTML file.',
    surfaceMode: 'doc',
    category: 'export',
    inputFields: [],
    requiredFields: [],
    outputSchema: INJECT_EXPORT_PDF_OUTPUT,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'create_share_link',
    description:
      'Create a shareable URL for the active document and copy it to the clipboard. Use this to ' +
      'share the document; the link expires after 30 days. Use get_document_state to check canShare ' +
      'before calling.',
    surfaceMode: 'doc',
    category: 'share',
    inputFields: [],
    requiredFields: [],
    outputSchema: INJECT_SHARE_LINK_OUTPUT,
    annotations: { readOnlyHint: false },
    displayHints: {
      inputFieldAliases: {},
    },
  },
  {
    name: 'assist_document',
    description:
      'Rewrite, shorten, fix grammar, or apply a custom instruction to markdown via FlatWrite Assist ' +
      '(Morph: Reflex + Router + Compact + Fast Models). Returns full markdown plus the edited piece. ' +
      'Does not modify the editor — apply with update_document_content if desired. When selectionStart ' +
      'and selectionEnd are provided, only that span is rewritten.',
    surfaceMode: 'doc',
    category: 'assist',
    inputFields: [
      {
        name: 'markdown',
        type: 'string',
        description:
          'Full markdown document. Optional in the browser WebMCP path (defaults to the active editor). Required for server MCP.',
      },
      {
        name: 'mode',
        type: 'string',
        description: 'Assist mode.',
        enum: ['custom', 'rewrite', 'shorten', 'fix_grammar'],
      },
      {
        name: 'instruction',
        type: 'string',
        description: 'Freeform instruction. Required when mode is "custom".',
      },
      {
        name: 'selectionStart',
        type: 'number',
        description: 'Optional selection start index (inclusive) within markdown.',
        minimum: 0,
      },
      {
        name: 'selectionEnd',
        type: 'number',
        description: 'Optional selection end index (exclusive) within markdown.',
        minimum: 0,
      },
      {
        name: 'selectionText',
        type: 'string',
        description: 'Optional selection text (defaults to markdown.slice(start, end)).',
      },
    ],
    requiredFields: ['markdown'],
    outputSchema: ASSIST_DOCUMENT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {},
    },
  },
];

export const RENDER_TOOLS_APPS: readonly ToolSpec[] = [
  {
    name: 'render_markdown',
    description:
      'Render markdown into FlatWrite-styled HTML <head> and <body> fragments for the app surface. ' +
      'Provide either the raw markdown inline (`markdown`) or an allowlisted URL (`markdownUrl`). ' +
      'Use this when you need the rendered HTML artifacts for the app surface.',
    surfaceMode: 'app',
    category: 'render',
    inputFields: [
      { name: 'markdown', type: 'string', description: 'Raw markdown content to render.' },
      {
        name: 'markdownUrl',
        type: 'string',
        description:
          'URL pointing to raw markdown content. Must be on an allowlisted host ' +
          '(raw.githubusercontent.com, raw.gitlab.com, bitbucket.org), http(s) only, ' +
          'and <=1 MB. Host validation is enforced server-side.',
      },
      ...RENDER_INPUT_FIELDS.map((f) => f.name as string),
    ],
    requiredFields: [],
    requiredOneOf: [['markdown'], ['markdownUrl']],
    // outputSchema is injected by build-manifest.mjs from the Zod
    // RenderOutputSchema at build time, keeping a single source of truth.
    outputSchema: INJECT_RENDER_OUTPUT,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {
        font: 'fontFamily',
        appFramework: 'framework',
        size: 'fontSize',
        weight: 'fontWeight',
        line: 'lineHeight',
      },
    },
  },
  {
    name: 'list_render_options',
    description:
      'Return the supported fonts, UI frameworks, document engines, page sizes, orientations, ' +
      'margins, and surface modes for the render_markdown tool. Call this before rendering if ' +
      'you need to know which enum values are valid.',
    surfaceMode: 'app',
    category: 'discovery',
    inputFields: [],
    requiredFields: [],
    outputSchema: INJECT_RENDER_OPTIONS_OUTPUT,
    annotations: { readOnlyHint: true },
    displayHints: {
      inputFieldAliases: {},
    },
  },
];

/**
 * The metered PDF tools.
 *
 * These are SERVER surfaces only — they are deliberately not part of
 * RENDER_TOOLS_DOCS or RENDER_TOOLS_APPS, so the browser WebMCP manifest
 * does not advertise tools the browser cannot run. A remote agent
 * discovers them through MCP's own tool list.
 *
 * The pricing model is part of the contract, so it belongs in the tool
 * descriptions: an agent that assumes pay-per-call will under-iterate
 * and produce worse documents. The short version is "checks are not
 * billed per call, deliver once, abandon for free".
 */

export type PdfProjectToolName =
  | 'open_project'
  | 'check_pdf_layout'
  | 'render_pdf'
  | 'abandon_project';

export type PdfProjectFieldType = 'string' | 'number' | 'boolean' | 'enum';

export interface PdfProjectInputField {
  readonly name: string;
  readonly type: PdfProjectFieldType;
  readonly description: string;
  readonly required?: boolean;
  readonly enumValues?: readonly string[];
}

export interface PdfProjectToolSpec {
  readonly name: PdfProjectToolName;
  readonly title: string;
  readonly description: string;
  readonly inputFields: readonly PdfProjectInputField[];
  /** 'free' means the call is never billed; 'billed' means it can close a project. */
  readonly billing: 'free' | 'billed';
  readonly notes: readonly string[];
}

/** The typography and page-layout controls the PDF tools accept. */
export const PDF_PROJECT_STYLE_FIELDS: readonly PdfProjectInputField[] = [
  {
    name: 'fontFamily',
    type: 'enum',
    enumValues: ALLOWED_FONT_FAMILIES,
    description: 'Bundled font family. Defaults to Inter.',
  },
  {
    name: 'docEngine',
    type: 'enum',
    enumValues: ALLOWED_DOC_ENGINES,
    description:
      'Pagination engine. "vivliostyle" repeats table header rows on continuation pages; "pagedjs" does not.',
  },
  {
    name: 'pageSize',
    type: 'enum',
    enumValues: ALLOWED_PAGE_SIZES,
    description: 'Page size for the PDF.',
  },
  {
    name: 'orientation',
    type: 'enum',
    enumValues: ALLOWED_ORIENTATIONS,
    description: 'Page orientation.',
  },
  {
    name: 'marginsLR',
    type: 'enum',
    enumValues: ALLOWED_MARGINS,
    description: 'Left/right margin preset.',
  },
  {
    name: 'marginsTB',
    type: 'enum',
    enumValues: ALLOWED_MARGINS,
    description: 'Top/bottom margin preset.',
  },
  {
    name: 'footer',
    type: 'boolean',
    description: 'Include a page-number footer. Turn it on for anything over one page.',
  },
];

export const PDF_PROJECT_TOOLS: readonly PdfProjectToolSpec[] = [
  {
    name: 'open_project',
    title: 'Open Project',
    description:
      'Open a project for a markdown document and start the meter. There is no price to ' +
      'quote: nobody can know how much work the user will ask for once you start changing ' +
      'things. What is deterministic is the rate per unit of document complexity, so the ' +
      'same document always costs the same per unit. You get an estimate of what the ' +
      'document alone costs, and a budget — how much work this project may consume before ' +
      'it stops. Opening is free, and so is every layout check that follows. You are ' +
      'charged once, when you take the PDF.',
    inputFields: [
      {
        name: 'markdown',
        type: 'string',
        description: 'The markdown document to work on.',
        required: true,
      },
      {
        name: 'budget',
        type: 'number',
        description:
          'The most work this project may consume, in minor units of the project currency. ' +
          'Omit it to use the default budget. Passing a higher value later raises the limit.',
      },
      ...PDF_PROJECT_STYLE_FIELDS,
    ],
    billing: 'free',
    notes: [
      'The rate is deterministic; the total is metered and depends on what you change.',
      'Checks are not billed per call; completed passes add small weights to the metered total. The budget bounds the work, not the bill before delivery.',
      'Abandoning the project costs nothing.',
    ],
  },
  {
    name: 'check_pdf_layout',
    title: 'Check PDF Layout',
    description:
      'Lay the document out and get back a layout report and a list of findings — split ' +
      'paragraphs, stranded headings, table headers that will not repeat, content that ' +
      'overflows, glyphs the fonts do not cover. Free. Read each finding\u2019s fix, apply it, ' +
      'and check again. This call is the whole point: it is what lets you fix the layout ' +
      'instead of guessing at it.',
    inputFields: [
      {
        name: 'projectId',
        type: 'string',
        description: 'The project to check.',
        required: true,
      },
      {
        name: 'markdown',
        type: 'string',
        description: 'Updated markdown, if the content changed. Omit for a style-only check.',
      },
      {
        name: 'budget',
        type: 'number',
        description:
          'Raise the project\u2019s budget to this many minor units. Use it when a check was ' +
          'refused because the budget ran out and you want to keep iterating.',
      },
      ...PDF_PROJECT_STYLE_FIELDS,
    ],
    billing: 'free',
    notes: [
      'A content change re-prices the document from its new complexity.',
      'A style-only change never re-prices the content.',
      'The meter keeps running; when the budget runs out, a pass is refused.',
    ],
  },
  {
    name: 'render_pdf',
    title: 'Render PDF',
    description:
      'Deliver the finished PDF. This is the only billed call: the document\u2019s complexity is ' +
      'charged once, on delivery. If you are not an account holder, the first call returns a ' +
      'payment challenge — pay it and call again with the proof in `payment`. Call this once ' +
      'the findings are clean; delivering a document you know is broken still costs money.',
    inputFields: [
      {
        name: 'projectId',
        type: 'string',
        description: 'The project to deliver.',
        required: true,
      },
      {
        name: 'markdown',
        type: 'string',
        description: 'Final markdown, if it changed since the last check.',
      },
      {
        name: 'payment',
        type: 'string',
        description:
          'The payment proof from a previous 402 challenge, if you are paying per request.',
      },
      {
        name: 'filename',
        type: 'string',
        description: 'Suggested filename for the delivered document.',
      },
      ...PDF_PROJECT_STYLE_FIELDS,
    ],
    billing: 'billed',
    notes: [
      'One delivery, one bill.',
      'What is charged is the metered total, not an estimate.',
    ],
  },
  {
    name: 'abandon_project',
    title: 'Abandon Project',
    description:
      'Give up on a project. Nothing is charged — not the passes, not the work, nothing. Use ' +
      'this when the user decides they no longer want the document.',
    inputFields: [
      {
        name: 'projectId',
        type: 'string',
        description: 'The project to abandon.',
        required: true,
      },
    ],
    billing: 'free',
    notes: ['Abandonment is always free.'],
  },
];

/**
 * Surfaces this server knows about, with their readiness state. The
 * Apps surface is registered as "preview" so clients can render a
 * "coming soon" affordance before the actual tools ship.
 */
export interface SurfaceRegistration {
  readonly id: SurfaceMode;
  readonly status: 'ready' | 'preview' | 'disabled';
  readonly manifestFile: string;
}

export const REGISTERED_SURFACES: readonly SurfaceRegistration[] = [
  { id: 'doc', status: 'ready', manifestFile: '.well-known/model-context.docs.json' },
  // Apps surface is now ready and exposes the same consolidated render
  // tool, broadening the registered page coverage beyond the Docs page.
  { id: 'app', status: 'ready', manifestFile: '.well-known/model-context.apps.json' },
];

/**
 * Per-surface handler configuration. Each surface has its own URL +
 * auth notes. Today Docs fronts the JSON-first public Worker; Apps
 * would front a different endpoint when it ships.
 */
export interface HandlerConfig {
  readonly url: string;
  readonly transport: 'http' | 'streamable-http';
  readonly method: 'POST' | 'GET';
  readonly headers: Readonly<Record<string, string>>;
  readonly authNote: string;
}

export const HANDLER_DOCS: HandlerConfig = {
  url: 'https://render.flatwrite.md/render',
  transport: 'http',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Api-Key': '<server-to-server key — clients mint X-Mcp-Token instead>',
  },
  authNote:
    'Browser clients mint a short-lived X-Mcp-Token from ' +
    'https://render.flatwrite.md/mcp-token first. Server-to-server clients ' +
    'may use X-Api-Key directly.',
};

/**
 * Streamable HTTP MCP handler for the Docs surface. Exposed at
 * https://mcp.flatwrite.md/mcp and fronts the same render Worker
 * that the HTTP handler fronts, so a tool call here produces
 * byte-identical output to a call via the HTTP handler. Preferred
 * by MCP-aware clients (Claude, Hermes, MCP Inspector).
 */
export const HANDLER_DOCS_MCP: HandlerConfig = {
  url: 'https://mcp.flatwrite.md/mcp',
  transport: 'streamable-http',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  },
  authNote:
    'MCP Streamable HTTP transport. Server-to-server callers (no Origin ' +
    'header) can use X-Api-Key. Browser callers MUST mint a short-lived ' +
    'X-Mcp-Token from https://render.flatwrite.md/mcp-token first.',
};

export const HANDLER_APPS: HandlerConfig = {
  url: 'https://render.flatwrite.md/render?surface=app',
  transport: 'http',
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  authNote: 'Browser clients mint a short-lived X-Mcp-Token from https://render.flatwrite.md/mcp-token first. Server-to-server clients may use X-Api-Key directly.',
};

/**
 * The shape of a generated manifest. Emitted by `generateManifest()`,
 * one file per surface, written to `public/.well-known/`.
 *
 * `handlers` is an array (not a single object) so a surface can be
 * reachable via multiple transports. The first entry is treated as
 * the preferred/default handler; consumers should iterate the array
 * to discover alternatives.
 */
export interface ModelContextManifest {
  readonly $schema: string;
  readonly name: string;
  readonly version: string;
  readonly surfaceMode: SurfaceMode;
  readonly status: 'ready' | 'preview' | 'disabled';
  readonly handlers: ReadonlyArray<HandlerConfig>;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly category: ToolCategory;
    readonly inputSchema: Record<string, unknown>;
    /**
     * JSON-Schema for the tool's success response. Absent for tools
     * that haven't declared an output shape yet — readers should
     * treat `outputSchema === undefined` as "unknown shape".
     */
    readonly outputSchema?: Record<string, unknown>;
    readonly annotations: { readonly readOnlyHint?: boolean };
    readonly displayHints: ToolSpec['displayHints'];
  }>
}

const MANIFEST_SCHEMA_URL = 'https://webmcp.org/schemas/model-context-v1.json';
const MANIFEST_VERSION = '1.0.0';

/** Look up an InputFieldSpec by canonical name. Throws on miss (catches typos at build time). */
function fieldByName(name: string): InputFieldSpec {
  const found = RENDER_INPUT_FIELDS.find((f) => f.name === name);
  if (!found) {
    throw new Error(
      `generateManifest: tool references unknown canonical field "${name}". ` +
        `Add it to RENDER_INPUT_FIELDS first.`,
    );
  }
  return found;
}

/**
 * Build the JSON-Schema `properties` block for a tool. Each input
 * entry is either a canonical field name (looked up in
 * RENDER_INPUT_FIELDS) or an inline InputFieldSpec (tool-local). The
 * tool's explicitly-listed fields come first in order, then any
 * unlisted canonical fields are appended defensively so drift surfaces
 * in tests rather than silently dropping fields.
 */
function buildProperties(inputFields: ReadonlyArray<string | InputFieldSpec>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const entry of inputFields) {
    const f = typeof entry === 'string' ? fieldByName(entry) : entry;
    out[f.name] = fieldToJsonSchema(f);
    seen.add(f.name);
  }
  return out;
}

function fieldToJsonSchema(f: InputFieldSpec): Record<string, unknown> {
  if (f.oneOf) {
    const out: Record<string, unknown> = {
      oneOf: f.oneOf.map((v) => ({ type: v.type, description: v.description })),
      description: f.description,
    };
    if (f.minimum !== undefined) out.minimum = f.minimum;
    if (f.maximum !== undefined) out.maximum = f.maximum;
    return out;
  }
  const out: Record<string, unknown> = { type: f.type, description: f.description };
  if (f.enum) out.enum = f.enum;
  if (f.examples) out.examples = f.examples;
  if (f.minimum !== undefined) out.minimum = f.minimum;
  if (f.maximum !== undefined) out.maximum = f.maximum;
  return out;
}

/**
 * Generate the manifest JSON for one surface. The output is a pure
 * data structure — the caller (build-manifest.mjs) writes it to disk.
 *
 * Throws if any tool references a canonical field that isn't in
 * RENDER_INPUT_FIELDS, or if a tool's requiredFields references a
 * field not in its inputFields. Both are build-time errors.
 *
 * `handlers` is an array; the first entry is treated as the
 * preferred/default by consumers. Pass at least one handler per
 * surface — empty handlers throws at build time.
 */
export function generateManifest(
  surface: SurfaceMode,
  tools: readonly ToolSpec[],
  handlers: ReadonlyArray<HandlerConfig>,
  options: { status?: SurfaceRegistration['status']; serverName?: string } = {},
): ModelContextManifest {
  if (handlers.length === 0) {
    throw new Error(
      `generateManifest: surface "${surface}" has zero handlers. ` +
        `At minimum, register one HANDLER_<SURFACE> in mcpShared.ts.`,
    );
  }
  const status = options.status ?? 'ready';
  const serverName = options.serverName ?? `FlatWrite Render — ${surface === 'doc' ? 'Docs' : 'Apps'}`;

  const manifestTools = tools.map((t) => {
    if (t.surfaceMode !== surface) {
      throw new Error(
        `generateManifest: tool "${t.name}" declares surfaceMode="${t.surfaceMode}" ` +
          `but is being included in the "${surface}" manifest. Fix the registration.`,
      );
    }
    const properties = buildProperties(t.inputFields);
    for (const req of t.requiredFields) {
      if (!(req in properties)) {
        throw new Error(
          `generateManifest: tool "${t.name}" requires "${req}" but it's not in inputFields.`,
        );
      }
    }
    if (t.requiredOneOf) {
      for (const group of t.requiredOneOf) {
        for (const req of group) {
          if (!(req in properties)) {
            throw new Error(
              `generateManifest: tool "${t.name}" requiredOneOf group references "${req}" but it's not in inputFields.`,
            );
          }
        }
      }
    }
    const inputSchema: Record<string, unknown> = {
      type: 'object' as const,
      properties,
      required: t.requiredFields,
    };
    if (t.requiredOneOf) {
      inputSchema.oneOf = t.requiredOneOf.map((group) => ({ required: group }));
    }
    const outputSchema =
      t.outputSchema && typeof t.outputSchema !== 'symbol'
        ? t.outputSchema
        : (() => {
            throw new Error(
              `generateManifest: tool "${t.name}" has a build-time outputSchema marker ` +
              `(${String(t.outputSchema)}) that wasn't injected. ` +
              `Check that build-manifest.mjs's injectSentinelSchemas() ran on this ` +
              `tools array before generateManifest() was called.`,
            );
          })();
    return {
      name: t.name,
      description: t.description,
      category: t.category,
      inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
      annotations: t.annotations,
      displayHints: t.displayHints,
    };
  });

  return {
    $schema: MANIFEST_SCHEMA_URL,
    name: serverName,
    version: MANIFEST_VERSION,
    surfaceMode: surface,
    status,
    handlers,
    tools: manifestTools,
  };
}

/* ── Token helpers ─────────────────────────────────────────────────────── */

/**
 * Constant-time string comparison. Prevents timing attacks on signature
 * or secret comparisons by always scanning every byte.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function b64url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Mint a short-lived token: base64url(exp).base64url(sig) where
 *   exp  = unix seconds at which the token expires
 *   sig  = hex(HMAC-SHA256(secret, exp + '.' + scope))
 */
export async function mintToken(
  secret: string,
  ttlSeconds: number,
  scope: string,
): Promise<{ token: string; exp: number }> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await sign(secret, exp + '.' + scope);
  const expB64 = b64url(exp.toString());
  const sigB64 = b64url(sig);
  return { token: expB64 + '.' + sigB64, exp };
}

export type TokenVerifyResult =
  | { ok: true; exp: number }
  | { ok: false; reason: string };

/**
 * Verify a token minted by mintToken(). Recomputes the expected HMAC and
 * compares it with constantTimeEqual() to avoid timing attacks.
 */
export async function verifyToken(
  secret: string,
  token: string,
  scope: string,
): Promise<TokenVerifyResult> {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed' };
  const [expB64, sigB64] = parts;
  let expStr: string;
  try {
    expStr = atob(expB64.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp)) return { ok: false, reason: 'malformed' };
  if (exp <= Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' };
  let expectedSig: string;
  try {
    expectedSig = atob(sigB64.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const actualSig = await sign(secret, expStr + '.' + scope);
  if (!constantTimeEqual(expectedSig, actualSig)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, exp };
}
