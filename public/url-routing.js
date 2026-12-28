(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FlatwriteUrlRouting = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var DIRECT_EXTENSIONS = /\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx?|csv|json|xml|zip|epub|png|jpe?g|gif|webp|tiff?|svg|mp3|wav|m4a|ogg|flac)$/i;
  var DIRECT_CONTENT_TYPES = /^(?:text\/(?:markdown|plain)|application\/(?:pdf|json|xml|zip|epub\+zip|msword|vnd\.|octet-stream)|image\/|audio\/)/i;

  function isKnownRawUrl(url) {
    try {
      var parsed = new URL(url);
      if (/^raw\.githubusercontent\.com$/i.test(parsed.hostname)) return true;
      if (/^github\.com$/i.test(parsed.hostname) && /\/blob\//.test(parsed.pathname)) return true;
      return DIRECT_EXTENSIONS.test(parsed.pathname);
    } catch (_) {
      return false;
    }
  }

  function decideUrlRoute(url, contentType) {
    if (isKnownRawUrl(url)) return "direct";
    var type = String(contentType || "").split(";", 1)[0].trim().toLowerCase();
    if (!type) return "probe";
    if (type === "text/html" || type === "application/xhtml+xml" || type === "application/html") return "webpage";
    if (DIRECT_CONTENT_TYPES.test(type)) return "direct";
    return "document";
  }

  function resolveUrlTarget(target, baseUrl) {
    if (!target || !baseUrl) return target;
    if (/^(?:https?:|data:|mailto:|#)/i.test(target)) return target;
    try {
      /* Protocol-relative targets (//host/path) intentionally fall through to
         URL resolution so they inherit the final document's scheme. */
      return new URL(target, baseUrl).href;
    } catch (_) {
      return target;
    }
  }

  /* ==========================================================================
     Markdown code mask

     Webpage/technical Markdown must not be rewritten or heading-scanned inside
     code. computeMarkdownMask returns a Uint8Array where 1 marks bytes that are
     part of a leading YAML frontmatter block, a fenced code block, an indented
     code block, or an inline code span. Newline bytes stay unmasked so line
     structure is preserved for the consumers.
     ========================================================================== */

  function computeMarkdownMask(src) {
    var n = src.length;
    var mask = new Uint8Array(n);
    function mark(a, b) {
      if (a < 0) a = 0;
      if (b > n) b = n;
      for (var k = a; k < b; k++) {
        if (src.charCodeAt(k) !== 10) mask[k] = 1;
      }
    }

    var pos = 0;

    /* Leading YAML frontmatter: '---' line … closing '---' line, only at the
       very start of the document. */
    var firstNl = src.indexOf("\n");
    var firstLine = firstNl === -1 ? src : src.slice(0, firstNl);
    if (/^---[ \t]*\r?$/.test(firstLine)) {
      var closeRe = /^[ \t]*---[ \t]*\r?$/;
      var scan = firstNl === -1 ? n : firstNl + 1;
      var found = false;
      while (scan < n) {
        var scanNl = src.indexOf("\n", scan);
        var scanEnd = scanNl === -1 ? n : scanNl;
        if (closeRe.test(src.slice(scan, scanEnd))) {
          mark(0, scanNl === -1 ? n : scanNl);
          pos = scanNl === -1 ? n : scanNl + 1;
          found = true;
          break;
        }
        if (scanNl === -1) break;
        scan = scanNl + 1;
      }
      if (!found) pos = 0;
    }

    /* Line pass: fenced code blocks and indented code blocks. */
    var inFence = null;
    var inIndented = false;
    var prevBlank = true;
    while (pos < n) {
      var nl = src.indexOf("\n", pos);
      var lineEnd = nl === -1 ? n : nl;
      var line = src.slice(pos, lineEnd);

      if (inFence) {
        mark(pos, lineEnd);
        var closeM = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/);
        if (closeM) {
          var closeRun = closeM[1];
          if (closeRun.charAt(0) === inFence.ch && closeRun.length >= inFence.len) {
            inFence = null;
          }
        }
        /* A closed leaf block lets indented code follow without a blank line. */
        prevBlank = inFence === null;
        inIndented = false;
        pos = nl === -1 ? n : nl + 1;
        continue;
      }

      var fenceM = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
      if (fenceM) {
        var run = fenceM[1];
        var info = line.slice(fenceM[0].length);
        /* A backtick fence's info string may not contain '`'; tilde fences
           have no such restriction. */
        if (run.charAt(0) === "~" || info.indexOf("`") === -1) {
          inFence = { ch: run.charAt(0), len: run.length };
          mark(pos, lineEnd);
          prevBlank = false;
          inIndented = false;
          pos = nl === -1 ? n : nl + 1;
          continue;
        }
      }

      if (/^[ \t]*\r?$/.test(line)) {
        prevBlank = true;
        inIndented = false;
        pos = nl === -1 ? n : nl + 1;
        continue;
      }

      /* Indented code needs a blank line (or doc start / prior code line)
         before it; a 4-space continuation inside a list is not code. */
      var indented = /^(?: {4}|\t| {1,3}\t)/.test(line);
      if (indented && (prevBlank || inIndented)) {
        mark(pos, lineEnd);
        inIndented = true;
        prevBlank = false;
        pos = nl === -1 ? n : nl + 1;
        continue;
      }

      inIndented = false;
      prevBlank = false;
      pos = nl === -1 ? n : nl + 1;
    }

    /* Inline pass: backtick code spans, matched by equal-length runs. Only
       unmasked positions participate, so spans inside fenced code are
       already covered. A second unmasked run of the same length closes the
       first, so each length has at most one live opener. The stack keeps
       openers in position order; closing an outer span pops and invalidates
       nested unmatched openers, making the pass linear rather than rescanning
       the suffix for every stray run. */
    var activeCodeOpeners = new Map();
    var codeOpenerStack = [];
    var i = 0;
    while (i < n) {
      if (mask[i] === 0 && src.charCodeAt(i) === 96 /* ` */) {
        var runStart = i;
        var k = i;
        while (k < n && src.charCodeAt(k) === 96) k++;
        var ticks = k - runStart;
        if (activeCodeOpeners.has(ticks)) {
          var opener = activeCodeOpeners.get(ticks);
          mark(opener.start, k);
          while (codeOpenerStack.length && codeOpenerStack[codeOpenerStack.length - 1].start >= opener.start) {
            var stale = codeOpenerStack.pop();
            if (activeCodeOpeners.get(stale.len) === stale) activeCodeOpeners.delete(stale.len);
          }
          i = k;
          continue;
        }
        var nextOpener = { len: ticks, start: runStart };
        activeCodeOpeners.set(ticks, nextOpener);
        codeOpenerStack.push(nextOpener);
        i = k;
        continue;
      }
      i++;
    }

    return mask;
  }

  /* Same document with masked bytes blanked to spaces (newlines preserved),
     for line-oriented regexes that must ignore code/frontmatter content. */
  function maskToProse(src, mask) {
    var out = new Array(src.length);
    for (var i = 0; i < src.length; i++) {
      var c = src.charAt(i);
      out[i] = mask[i] && c !== "\n" && c !== "\r" ? " " : c;
    }
    return out.join("");
  }

  /* ==========================================================================
     Markdown link rewriting (scanner, not one global regex)
     ========================================================================== */

  var LINK_SCAN_WORK_FACTOR = 4;

  function makeLinkScanState(n) {
    return { used: 0, limit: n * LINK_SCAN_WORK_FACTOR + 1024, exhausted: false };
  }

  function scanStep(scan) {
    if (!scan) return true;
    scan.used++;
    if (scan.used > scan.limit) {
      scan.exhausted = true;
      return false;
    }
    return true;
  }

  /* Skip inline whitespace (spaces, tabs, single newlines) inside a link
     construct. Returns -1 on a masked byte, a blank line, or EOF-after-
     newline — all of which make the construct invalid. */
  function skipLinkWs(src, i, n, mask, scan) {
    while (i < n) {
      if (!scanStep(scan)) return -1;
      if (mask[i]) return -1;
      var c = src.charAt(i);
      if (c === " " || c === "\t") { i++; continue; }
      if (c === "\n" || c === "\r") {
        var j = i + 1;
        if (c === "\r" && src.charAt(j) === "\n") j++;
        var k = j;
        while (k < n && (src.charAt(k) === " " || src.charAt(k) === "\t")) {
          if (!scanStep(scan)) return -1;
          k++;
        }
        if (k >= n || src.charAt(k) === "\n" || src.charAt(k) === "\r") return -1;
        i = k;
        continue;
      }
      break;
    }
    return i;
  }

  /* Parse an optional quoted/parenthesized link title starting at m.
     Returns the index just past the title, or -1. */
  function scanLinkTitle(src, m, n, mask, scan) {
    var q = src.charAt(m);
    if (q !== '"' && q !== "'" && q !== "(") return -1;
    var close = q === "(" ? ")" : q;
    var t = m + 1;
    while (t < n) {
      if (!scanStep(scan)) return -1;
      var c = src.charAt(t);
      if (c === "\\") { t += 2; continue; }
      if (c === close) return t + 1;
      if (c === "\n" || c === "\r") return -1;
      t++;
    }
    return -1;
  }

  function scanLabelCodeSpan(src, i, n, scan) {
    var k = i;
    while (k < n && src.charAt(k) === "`") {
      if (!scanStep(scan)) return -1;
      k++;
    }
    var ticks = k - i;
    var j = k;
    while (j < n) {
      if (!scanStep(scan)) return -1;
      var c = src.charAt(j);
      if (c === "\n" || c === "\r") return -1;
      if (c !== "`") { j++; continue; }
      var end = j;
      while (end < n && src.charAt(end) === "`") {
        if (!scanStep(scan)) return -1;
        end++;
      }
      if (end - j === ticks) return end;
      j = end;
    }
    return k;
  }

  /* Try to parse an inline link or image starting at i ('[' or '![').
     Returns { end, destStart, destEnd } or null. Only the destination byte
     range is ever replaced; every surrounding byte is preserved. */
  function tryParseInlineLink(src, i, n, mask, scan) {
    var j = i;
    if (src.charAt(j) === "!") {
      j++;
      if (j >= n || mask[j]) return null;
    }
    if (src.charAt(j) !== "[") return null;
    j++;

    /* Link text: up to the first unescaped ']'. Nested '[' or a newline
       makes the construct ambiguous — leave it unchanged. */
    while (j < n) {
      if (!scanStep(scan)) return null;
      var c = src.charAt(j);
      if (c === "\\") { j += 2; continue; }
      if (c === "`") {
        var codeEnd = scanLabelCodeSpan(src, j, n, scan);
        if (codeEnd < 0) return null;
        j = codeEnd;
        continue;
      }
      if (c === "]") break;
      if (c === "[" || c === "\n" || c === "\r") return null;
      j++;
    }
    if (j >= n || src.charAt(j) !== "]") return null;
    j++;
    if (j >= n || src.charAt(j) !== "(") return null;
    j++;

    j = skipLinkWs(src, j, n, mask, scan);
    if (j < 0 || j >= n) return null;

    var destStart, destEnd;
    if (src.charAt(j) === "<") {
      var k = j + 1;
      while (k < n && src.charAt(k) !== ">") {
        if (!scanStep(scan)) return null;
        if (mask[k] || src.charAt(k) === "\n" || src.charAt(k) === "\r") return null;
        k++;
      }
      if (k >= n) return null;
      destStart = j + 1;
      destEnd = k;
      j = k + 1;
    } else {
      /* Bare destination: ends at whitespace or an unescaped ')' at paren
         depth 0. Balanced parens inside the destination are allowed. */
      var k2 = j;
      var depth = 0;
      while (k2 < n) {
        if (!scanStep(scan)) return null;
        if (mask[k2]) return null;
        var c2 = src.charAt(k2);
        if (c2 === "\\") { k2 += 2; continue; }
        if (c2 === "(") { depth++; k2++; continue; }
        if (c2 === ")") { if (depth === 0) break; depth--; k2++; continue; }
        if (/\s/.test(c2)) break;
        k2++;
      }
      if (k2 === j) return null;
      destStart = j;
      destEnd = k2;
      j = k2;
    }

    /* Optional whitespace + optional title + ')' */
    var m = skipLinkWs(src, j, n, mask, scan);
    if (m < 0) return null;
    if (src.charAt(m) === ")") {
      return { end: m + 1, destStart: destStart, destEnd: destEnd };
    }
    var titleEnd = scanLinkTitle(src, m, n, mask, scan);
    if (titleEnd < 0) return null;
    var e = skipLinkWs(src, titleEnd, n, mask, scan);
    if (e < 0 || src.charAt(e) !== ")") return null;
    return { end: e + 1, destStart: destStart, destEnd: destEnd };
  }

  /* Try to parse a reference-style link definition at a line start:
     '[label]: destination "optional title"' followed by end-of-line. */
  function tryParseReferenceDef(src, i, n, mask, scan) {
    var j = i;
    var sp = 0;
    while (j < n && src.charAt(j) === " " && sp < 3) { j++; sp++; }
    if (j < n && src.charAt(j) === " ") return null;
    if (j >= n || src.charAt(j) !== "[") return null;
    j++;
    while (j < n) {
      if (!scanStep(scan)) return null;
      var c = src.charAt(j);
      if (c === "\\") { j += 2; continue; }
      if (c === "]") break;
      if (c === "\n" || c === "\r") return null;
      j++;
    }
    if (j >= n || src.charAt(j) !== "]") return null;
    j++;
    if (j >= n || src.charAt(j) !== ":") return null;
    j++;
    while (j < n && (src.charAt(j) === " " || src.charAt(j) === "\t")) {
      if (!scanStep(scan)) return null;
      j++;
    }
    if (j >= n || src.charAt(j) === "\n" || src.charAt(j) === "\r" || mask[j]) return null;

    var destStart, destEnd;
    if (src.charAt(j) === "<") {
      var k = j + 1;
      while (k < n && src.charAt(k) !== ">") {
        if (!scanStep(scan)) return null;
        if (mask[k] || src.charAt(k) === "\n" || src.charAt(k) === "\r") return null;
        k++;
      }
      if (k >= n) return null;
      destStart = j + 1;
      destEnd = k;
      j = k + 1;
    } else {
      var k2 = j;
      while (k2 < n) {
        if (!scanStep(scan)) return null;
        if (mask[k2]) return null;
        var c2 = src.charAt(k2);
        if (c2 === " " || c2 === "\t" || c2 === "\n" || c2 === "\r") break;
        k2++;
      }
      if (k2 === j) return null;
      destStart = j;
      destEnd = k2;
      j = k2;
    }

    /* Rest of the line must be blank or a single valid title. */
    var m = j;
    while (m < n && (src.charAt(m) === " " || src.charAt(m) === "\t")) {
      if (!scanStep(scan)) return null;
      m++;
    }
    if (m < n && src.charAt(m) !== "\n" && src.charAt(m) !== "\r") {
      var titleEnd = scanLinkTitle(src, m, n, mask, scan);
      if (titleEnd < 0) return null;
      m = titleEnd;
      while (m < n && (src.charAt(m) === " " || src.charAt(m) === "\t")) {
        if (!scanStep(scan)) return null;
        m++;
      }
      if (m < n && src.charAt(m) !== "\n" && src.charAt(m) !== "\r") return null;
    }
    return { end: m, destStart: destStart, destEnd: destEnd };
  }

  function rewriteMarkdownUrls(markdown, baseUrl) {
    if (!markdown || !baseUrl) return markdown;
    var src = String(markdown);
    var n = src.length;
    var mask = computeMarkdownMask(src);
    var scan = makeLinkScanState(n);
    var out = [];
    var i = 0;
    while (i < n) {
      if (!scanStep(scan)) {
        out.push(src.slice(i));
        break;
      }
      if (mask[i]) { out.push(src.charAt(i)); i++; continue; }
      var c = src.charAt(i);
      var atLineStart = i === 0 || src.charAt(i - 1) === "\n";
      if (atLineStart) {
        var ref = tryParseReferenceDef(src, i, n, mask, scan);
        if (ref) {
          var rdest = src.slice(ref.destStart, ref.destEnd);
          var rresolved = resolveUrlTarget(rdest, baseUrl);
          out.push(
            src.slice(i, ref.destStart),
            rresolved === rdest ? rdest : rresolved,
            src.slice(ref.destEnd, ref.end)
          );
          i = ref.end;
          continue;
        }
      }
      if (c === "[" || c === "!") {
        var link = tryParseInlineLink(src, i, n, mask, scan);
        if (link) {
          var dest = src.slice(link.destStart, link.destEnd);
          var resolved = resolveUrlTarget(dest, baseUrl);
          out.push(
            src.slice(i, link.destStart),
            resolved === dest ? dest : resolved,
            src.slice(link.destEnd, link.end)
          );
          i = link.end;
          continue;
        }
      }
      out.push(c);
      i++;
    }
    return out.join("");
  }

  /* ==========================================================================
     H1 detection and insertion
     ========================================================================== */

  var ATX_H1_RE = /(?:^|\n) {0,3}#(?=[ \t]|$)/;
  /* Setext H1: a paragraph line followed by an '=' underline. The lookahead
     excludes lines that open other block structures (ATX headings, quotes,
     lists, tables) so '===' after them is not misread as a title. */
  var SETEXT_H1_RE = /(?:^|\n)[ \t]{0,3}(?!#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|\|)[^\n]*\S[^\n]*\r?\n[ \t]{0,3}=+[ \t]*(?=\r?\n|$)/;

  function markdownHasH1(src) {
    var mask = computeMarkdownMask(src);
    var prose = maskToProse(src, mask);
    return ATX_H1_RE.test(prose) || SETEXT_H1_RE.test(prose);
  }

  /* Webpage metadata titles are untrusted plain text: collapse control
     characters and escape the Markdown/HTML metacharacters that could turn a
     <title> into a link, raw HTML, or extra heading structure. */
  function sanitizeHeadingTitle(title) {
    var t = String(title == null ? "" : title)
      .replace(/[\x00-\x1F\x7F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!t) return "";
    return t.replace(/([\\`*_[\]<>])/g, "\\$1");
  }

  function ensureMarkdownH1(markdown, title) {
    var source = String(markdown || "");
    var safeTitle = sanitizeHeadingTitle(title);
    if (!safeTitle || markdownHasH1(source)) return source;
    var heading = "# " + safeTitle;
    var frontmatter = source.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/);
    if (!frontmatter) return heading + "\n\n" + source.replace(/^\s+/, "");
    var rest = source.slice(frontmatter[0].length).replace(/^\s+/, "");
    return frontmatter[0].replace(/\s*$/, "\n\n") + heading + "\n\n" + rest;
  }

  var EMBEDDED_SCHEME_RE = /^https?:\/\/?(.*)$/i;
  var STATIC_HOST_EXTENSIONS = /\.(?:html?|xhtml|js|mjs|css|map|json|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot|pdf|zip|mp[34]|wav|xml|txt)$/i;

  function isStaticAssetLikeHost(hostname) {
    var host = String(hostname || "").toLowerCase();
    return STATIC_HOST_EXTENSIONS.test(host) || host === "index.html";
  }

  function parseEmbeddedWebpageTarget(parts) {
    if (!parts || typeof parts.pathname !== "string" || parts.pathname.charAt(0) !== "/") return null;
    var body = parts.pathname.slice(1);
    if (!body) return null;

    var candidate;
    var schemeMatch = body.match(EMBEDDED_SCHEME_RE);
    if (schemeMatch) {
      var scheme = body.slice(0, body.indexOf(":")).toLowerCase();
      candidate = scheme + "://" + schemeMatch[1] + (parts.search || "") + (parts.hash || "");
    } else {
      candidate = "https://" + body + (parts.search || "") + (parts.hash || "");
    }

    var parsed;
    try {
      parsed = new URL(candidate);
    } catch (_) {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    var hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname.indexOf(".") === -1) return null;
    if (isStaticAssetLikeHost(hostname)) return null;
    return parsed.href;
  }

  return {
    decideUrlRoute: decideUrlRoute,
    ensureMarkdownH1: ensureMarkdownH1,
    isKnownRawUrl: isKnownRawUrl,
    parseEmbeddedWebpageTarget: parseEmbeddedWebpageTarget,
    resolveUrlTarget: resolveUrlTarget,
    rewriteMarkdownUrls: rewriteMarkdownUrls,
  };
});
