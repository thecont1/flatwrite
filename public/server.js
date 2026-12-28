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

const http = require("http");
const fs = require("fs");
const path = require("path");
const importUrlHandler = require("../api/import-url.js");
const fetchDocumentHandler = require("../api/fetch-document.js");
const fetchWebpageHandler = require("../api/fetch-webpage.js");

const PORT = process.env.PORT || 3000;

const MIME_TYPES = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".md": "text/markdown",
  ".woff2": "font/woff2",
};

const CACHE_HEADERS = {
  ".css": "public, max-age=31536000, immutable",
  ".js": "public, max-age=31536000, immutable",
  ".woff2": "public, max-age=31536000, immutable",
  ".png": "public, max-age=31536000, immutable",
  ".jpg": "public, max-age=31536000, immutable",
  ".svg": "public, max-age=31536000, immutable",
  ".ico": "public, max-age=31536000, immutable",
  ".html": "no-cache",
};

/* When enabled, GET /api/s?key=<name> serves a fixture from
   public/test/fixtures/shares/<key>. This lets local development and
   Playwright tests reproduce the `?s=<key>` shared-doc flow without
   the upstream Dustebin paste backend.

   Security defaults:
     - Production (NODE_ENV=production): stubs OFF unless explicitly
       forced on with FW_STUB_SHARES=1. This file is server-runnable
       and binds to non-localhost interfaces in some deployments —
       the previous "enabled by default" default was an unauthenticated
       local file read when bound to a public interface.
     - Dev / unbranded: stubs ON by default so `npm start` continues
       to hydrate `?s=<fixture>` URLs without extra setup. Explicit
       FW_STUB_SHARES=0 always disables, FW_STUB_SHARES=1 always enables. */
const isProd = process.env.NODE_ENV === "production";
const stubEnv = process.env.FW_STUB_SHARES;
const STUB_SHARES = stubEnv === "1" || (!isProd && stubEnv !== "0");

/* Strict allowlist for share keys. Public HTTP callers can pass any
   string, so we treat the key as untrusted input and refuse anything
   outside [A-Za-z0-9._-] before it touches the filesystem. The
   explicit `..` reject is belt-and-braces in case the regex ever
   loosens; the regex alone already blocks slashes, null bytes,
   and other path metacharacters. */
const VALID_SHARE_KEY = /^[A-Za-z0-9._-]+$/;
function isValidShareKey(key) {
  return typeof key === "string" && key.length > 0 &&
    VALID_SHARE_KEY.test(key) && !key.includes("..");
}

const SHARE_FIXTURES_DIR = path.resolve(__dirname, "test", "fixtures", "shares");
const PUBLIC_DIR = __dirname;

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function safePublicPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  return filePath;
}

function sendIndexHtml(res, headOnly = false) {
  const indexPath = path.join(PUBLIC_DIR, "index.html");
  res.writeHead(200, {
    "Content-Type": "text/html",
    "Cache-Control": CACHE_HEADERS[".html"] || "no-cache",
  });
  if (headOnly) {
    res.end();
    return;
  }
  fs.createReadStream(indexPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }

  const pathOnly = req.url.split("?")[0];
  if (pathOnly === "/api/fetch-document") {
    await fetchDocumentHandler(req, res);
    return;
  }
  if (pathOnly === "/api/import-url") {
    await importUrlHandler(req, res);
    return;
  }
  if (pathOnly === "/api/fetch-webpage") {
    await fetchWebpageHandler(req, res);
    return;
  }

  /* Exact-path match: split off the query string first, then require
     the path component to be exactly "/api/s". The previous
     startsWith("/api/s") check accidentally matched /api/sx,
     /api/secrets, /api/s/anything, etc. */
  if (STUB_SHARES && pathOnly === "/api/s") {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    const reqUrl = new URL(req.url, "http://localhost");
    const key = reqUrl.searchParams.get("key");
    if (!key) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "missing_key" }));
      return;
    }
    if (!isValidShareKey(key)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_key" }));
      return;
    }
    /* Defense-in-depth path containment: even with the allowlist above,
       resolve the candidate and confirm it stays inside the fixtures
       directory. If any future caller or code path forgets to
       validate, this still catches classical ../ traversal. */
    const candidate = path.resolve(SHARE_FIXTURES_DIR, key);
    if (!candidate.startsWith(SHARE_FIXTURES_DIR + path.sep)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_key" }));
      return;
    }
    try {
      const data = await fs.promises.readFile(candidate, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
      });
      res.end(JSON.stringify({ content: data }));
    } catch (err) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    }
    return;
  }

  /* Unknown API paths must stay JSON failures, never the SPA. */
  if (pathOnly === "/api" || pathOnly.startsWith("/api/")) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }

  const filePath = safePublicPath(pathOnly);
  if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": CACHE_HEADERS[ext] || "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  /* SPA fallback for deep links such as /example.com/article. */
  if (fs.existsSync(path.join(PUBLIC_DIR, "index.html"))) {
    sendIndexHtml(res, req.method === "HEAD");
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log("Server running at http://localhost:" + PORT + (STUB_SHARES ? " (share stubs ENABLED, FW_STUB_SHARES=0 to disable)" : ""));
});
