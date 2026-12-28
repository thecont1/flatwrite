const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;
const CHARSET_SNIFF_BYTES = 8 * 1024;
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const MEDIA_PROTOCOLS = new Set(['http:', 'https:']);
const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO', 'SELECT', 'TEXTAREA', 'BUTTON']);
const REMOVE_SELECTOR = 'script,style,noscript,template,form,input,button,select,textarea,iframe,object,embed,canvas,svg,meta,link,base,title,map,area,audio,video,track,applet,frame,frameset,noframes,param';
const NOISE_CLASS_RE = /copy|clipboard|share|social|comment|newsletter|subscribe|advert|cookie|consent|popup|modal|gutter|line-number|lineno|highlight-line|permalink|jump-to|skip-to|breadcrumb|pagination|pager|sidebar|widget|promo|tracking|toolbar/i;
const NOISE_EXACT_CLASS_RE = /(^|[\s_-])(ln|line-number|line-num|lineno|line-no|gutter|copy-button|copy-code|code-copy)([\s_-]|$)/i;
const CHALLENGE_KEYWORD_RE = /captcha|unusual traffic|verify you are human|checking your browser|cloudflare ray id|request was blocked|access denied|are you a robot|bot verification|security check|please verify|not a robot/i;
const CHALLENGE_STRUCTURE_RE = /captcha|recaptcha|hcaptcha|turnstile|cf-chl|cf-challenge|challenge-form|challenge-running|browser-verification|robot-check|are-you-a-robot/i;
const MATH_CONTAINER_RE = /mathjax|katex|math-tex|math-inline|math-display|math-block/i;
const MAX_EXPANDED_TABLE_CELLS = 20000;

export class WebpageImportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WebpageImportError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new WebpageImportError(code, message, details);
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string') return new TextEncoder().encode(input);
  fail('MALFORMED_CONTENT', 'Webpage bytes are not a supported binary input.');
}

function utf8Length(text) {
  return new TextEncoder().encode(text).length;
}

function decoderFor(label) {
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

function charsetFromContentType(contentType) {
  if (!contentType) return null;
  const match = String(contentType).match(/charset\s*=\s*([^;]+)/i);
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

function sniffCharsetLabel(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';

  const prefixBytes = bytes.subarray(0, Math.min(bytes.length, CHARSET_SNIFF_BYTES));
  const prefix = new TextDecoder('utf-8', { fatal: false }).decode(prefixBytes);
  const meta = prefix.match(/<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i);
  if (meta && decoderFor(meta[1])) return meta[1];
  const xml = prefix.match(/<\?xml[^>]+encoding\s*=\s*["']([^"']+)["']/i);
  if (xml && decoderFor(xml[1])) return xml[1];
  return 'utf-8';
}

function decodeBytes(bytes, contentType) {
  const fromHeader = charsetFromContentType(contentType);
  let encoding = fromHeader && decoderFor(fromHeader) ? fromHeader : null;
  if (!encoding) encoding = sniffCharsetLabel(bytes);
  const decoder = decoderFor(encoding) || new TextDecoder('utf-8');
  return decoder.decode(bytes).replace(/^\uFEFF/, '');
}

function fallbackTitleFromUrl(finalUrl) {
  try {
    const url = new URL(finalUrl);
    const segment = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
    const cleaned = segment.replace(/\.[a-z0-9]{1,8}$/i, '').replace(/[-_+]+/g, ' ').trim();
    if (cleaned) return cleaned;
    return url.hostname.replace(/^www\./, '');
  } catch {
    return 'Imported webpage';
  }
}

function metaContent(doc, selectors) {
  for (const selector of selectors) {
    const el = doc.querySelector(selector);
    const value = el && el.getAttribute('content');
    if (value && value.trim()) return value.trim();
  }
  return '';
}

function extractFallbackMetadata(doc, finalUrl) {
  const titleEl = doc.querySelector('title');
  const html = doc.documentElement || {};
  let hostname = '';
  try { hostname = new URL(finalUrl).hostname.replace(/^www\./, ''); } catch { hostname = ''; }
  return {
    /* Curated social/meta titles only — used to outrank Readability's title,
       which can be hijacked by JSON-LD headlines or other structured data. */
    metaTitle: metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="title"]']),
    title: metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="title"]']) || (titleEl ? titleEl.textContent.trim() : '') || fallbackTitleFromUrl(finalUrl),
    byline: metaContent(doc, ['meta[name="author"]', 'meta[property="article:author"]', 'meta[name="byl"]']),
    excerpt: metaContent(doc, ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']),
    siteName: metaContent(doc, ['meta[property="og:site_name"]', 'meta[name="application-name"]']) || hostname,
    publishedTime: metaContent(doc, ['meta[property="article:published_time"]', 'meta[name="date"]', 'meta[itemprop="datePublished"]']),
    lang: html.getAttribute ? (html.getAttribute('lang') || '') : '',
    dir: html.getAttribute ? (html.getAttribute('dir') || '') : '',
  };
}

function isHiddenElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.hasAttribute && (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true')) return true;
  const style = el.getAttribute && el.getAttribute('style');
  if (style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
  return false;
}

function isEffectivelyHidden(el) {
  let node = el;
  while (node && node.nodeType === 1) {
    if (isHiddenElement(node)) return true;
    node = node.parentNode;
  }
  return false;
}

function visibleText(root) {
  const parts = [];
  function walk(node) {
    if (!node) return;
    if (node.nodeType === 3 || node.nodeType === 4) {
      parts.push(node.nodeValue || '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.nodeName;
    if (SKIP_TEXT_TAGS.has(tag) || isHiddenElement(node)) return;
    if (node.childNodes) for (const child of Array.from(node.childNodes)) walk(child);
  }
  walk(root);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function hasChallengeStructure(doc) {
  const candidates = doc.querySelectorAll('iframe,input,form,div,span,section,aside');
  for (const el of Array.from(candidates)) {
    if (isEffectivelyHidden(el)) continue;
    const tag = el.nodeName;
    if (tag === 'IFRAME') {
      const src = el.getAttribute('src') || '';
      const label = `${el.id || ''} ${el.className || ''} ${el.getAttribute('title') || ''}`;
      if (CHALLENGE_STRUCTURE_RE.test(src) || CHALLENGE_STRUCTURE_RE.test(label)) return true;
    }
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      const name = `${el.getAttribute('name') || ''} ${el.getAttribute('id') || ''}`;
      if (type === 'password' || CHALLENGE_STRUCTURE_RE.test(name)) return true;
    }
    if (tag === 'FORM') {
      const action = el.getAttribute('action') || '';
      const label = `${el.id || ''} ${el.className || ''}`;
      if (CHALLENGE_STRUCTURE_RE.test(action) || CHALLENGE_STRUCTURE_RE.test(label)) return true;
      const inputs = el.querySelectorAll ? Array.from(el.querySelectorAll('input')) : [];
      for (const input of inputs) {
        const type = (input.getAttribute('type') || '').toLowerCase();
        const name = `${input.getAttribute('name') || ''} ${input.getAttribute('id') || ''}`;
        if (type === 'password' || CHALLENGE_STRUCTURE_RE.test(name)) return true;
      }
    }
    const label = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute('role') || ''}`;
    if (CHALLENGE_STRUCTURE_RE.test(label) && /^(DIV|SPAN|SECTION|ASIDE)$/.test(tag)) return true;
  }
  return false;
}

function analyzeChallenge(doc) {
  const text = visibleText(doc.body || doc.documentElement || doc);
  const compactLength = text.replace(/\s+/g, '').length;
  const sample = text.slice(0, 50000);
  const titleEl = doc.querySelector('title');
  const title = titleEl ? titleEl.textContent : '';
  const keyword = CHALLENGE_KEYWORD_RE.test(`${title}\n${sample}`);
  const structural = hasChallengeStructure(doc);
  const blocked = (structural && (keyword || compactLength < 3000)) || (keyword && compactLength < 1200);
  return { blocked, keyword, structural, textLength: compactLength };
}

function resolveBaseUrl(href, finalUrl) {
  try {
    const resolved = new URL(href, finalUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return null;
  }
}

function computeBaseUrl(doc, finalUrl) {
  const baseEl = doc.querySelector('base[href]');
  if (baseEl) {
    const resolved = resolveBaseUrl(baseEl.getAttribute('href'), finalUrl);
    if (resolved) return resolved;
  }
  return finalUrl;
}

function isElement(node) {
  return node && node.nodeType === 1;
}

function removeNode(node) {
  if (!node || !node.parentNode) return;
  node.parentNode.removeChild(node);
}

function unwrapNode(node) {
  const parent = node.parentNode;
  if (!parent) return;
  while (node.firstChild) parent.insertBefore(node.firstChild, node);
  parent.removeChild(node);
}

function closestTagName(el, names) {
  let node = el.parentNode;
  while (node && node.nodeType === 1) {
    if (names.includes(node.nodeName)) return node;
    node = node.parentNode;
  }
  return null;
}

function isMathContainer(el) {
  if (!isElement(el)) return false;
  if (el.nodeName === 'MATH') return true;
  if (el.nodeName === 'SCRIPT' && /^math\/tex/i.test(el.getAttribute('type') || '')) return true;
  if (el.hasAttribute && (el.hasAttribute('data-latex') || el.hasAttribute('data-tex'))) return true;
  const label = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
  return MATH_CONTAINER_RE.test(label);
}

function mathUnitFor(el, doc) {
  let unit = el;
  let depth = 0;
  let parent = el.parentNode;
  while (isElement(parent) && parent !== doc.documentElement && parent.nodeName !== 'BODY' && depth < 4) {
    if (!isMathContainer(parent)) break;
    unit = parent;
    parent = parent.parentNode;
    depth += 1;
  }
  return unit;
}

function texFromAnnotation(mathEl) {
  const annotations = mathEl.querySelectorAll ? Array.from(mathEl.querySelectorAll('annotation')) : [];
  for (const annotation of annotations) {
    const encoding = (annotation.getAttribute('encoding') || '').toLowerCase();
    if (encoding !== 'application/x-tex' && encoding !== 'application/x-latex') continue;
    const tex = (annotation.textContent || '').trim();
    if (tex) return tex;
  }
  return '';
}

function texFromUnit(unit) {
  if (unit.nodeName === 'SCRIPT') {
    const tex = (unit.textContent || '').trim();
    if (tex) return { tex, display: /mode\s*=\s*display/i.test(unit.getAttribute('type') || '') };
  }
  const scripts = unit.querySelectorAll ? unit.querySelectorAll('script[type^="math/tex"]') : [];
  for (const script of Array.from(scripts)) {
    const tex = (script.textContent || '').trim();
    if (tex) {
      const type = script.getAttribute('type') || '';
      return { tex, display: /mode\s*=\s*display/i.test(type) };
    }
  }
  const mathEls = unit.nodeName === 'MATH' ? [unit] : (unit.querySelectorAll ? Array.from(unit.querySelectorAll('math')) : []);
  for (const mathEl of mathEls) {
    const tex = texFromAnnotation(mathEl);
    if (tex) return { tex, display: isDisplayMath(mathEl, unit) };
  }
  if (unit.hasAttribute && unit.hasAttribute('data-latex')) return { tex: unit.getAttribute('data-latex').trim(), display: isDisplayMath(unit, unit) };
  if (unit.hasAttribute && unit.hasAttribute('data-tex')) return { tex: unit.getAttribute('data-tex').trim(), display: isDisplayMath(unit, unit) };
  const mathEl = mathEls[0];
  if (mathEl) {
    const approx = (mathEl.textContent || '').replace(/\s+/g, ' ').trim();
    return { tex: approx, display: isDisplayMath(mathEl, unit), approximate: true };
  }
  return null;
}

function isDisplayMath(el, unit) {
  if (!isElement(el)) return false;
  if ((el.getAttribute('display') || '').toLowerCase() === 'block') return true;
  const labels = [];
  let node = el;
  for (let i = 0; i < 4 && isElement(node); i += 1) {
    labels.push(node.id || '', typeof node.className === 'string' ? node.className : '');
    if (node === unit) break;
    node = node.parentNode;
  }
  labels.push(unit.id || '', typeof unit.className === 'string' ? unit.className : '');
  return labels.some((label) => /display|MathJax_Display|katex-display/i.test(label));
}

function normalizeMathSentinels(doc, warnings) {
  const replacements = [];
  const used = new Set();
  const sourceText = doc.documentElement ? doc.documentElement.textContent || '' : '';
  const candidates = doc.querySelectorAll('script, math, [data-latex], [data-tex], [class*="MathJax"], [class*="mathjax"], [class*="KaTeX"], [class*="katex"], [class*="math-display"], [class*="math-inline"], [class*="math-block"]');
  let counter = 0;
  function nextToken() {
    let token = '';
    do {
      counter += 1;
      token = `FWQZ${counter.toString(36).toUpperCase()}X`;
    } while (sourceText.includes(token) || used.has(token));
    used.add(token);
    return token;
  }
  for (const candidate of Array.from(candidates)) {
    if (!isMathContainer(candidate)) continue;
    if (!doc.documentElement || !doc.documentElement.contains(candidate)) continue;
    const unit = mathUnitFor(candidate, doc);
    if (!doc.documentElement.contains(unit)) continue;
    const found = texFromUnit(unit);
    if (!found || !found.tex) {
      if (found && found.approximate) warnings.add('presentation-mathml-approximated');
      removeNode(unit);
      continue;
    }
    if (found.approximate) {
      warnings.add('presentation-mathml-approximated');
      const parent = unit.parentNode;
      if (parent) parent.replaceChild(doc.createTextNode(found.tex), unit);
      continue;
    }
    const token = nextToken();
    replacements.push({ token, tex: found.tex, display: !!found.display });
    const parent = unit.parentNode;
    if (!parent) continue;
    parent.replaceChild(doc.createTextNode(token), unit);
  }

  const literalTex = /\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)/g;
  function insideSkippedText(node) {
    let current = node.parentNode;
    while (current && current.nodeType === 1) {
      if (/^(CODE|PRE|SCRIPT|STYLE|TEMPLATE|TEXTAREA)$/.test(current.nodeName)) return true;
      current = current.parentNode;
    }
    return false;
  }
  function walkText(node) {
    if (!node) return;
    if (node.nodeType === 3 || node.nodeType === 4) {
      const value = node.nodeValue || '';
      if (!value || !value.includes('\\') || insideSkippedText(node)) return;
      const nextValue = value.replace(literalTex, (match, displayTex, inlineTex) => {
        const tex = displayTex !== undefined ? displayTex : inlineTex;
        if (!tex || !tex.trim()) return match;
        const token = nextToken();
        replacements.push({ token, tex, display: displayTex !== undefined });
        return token;
      });
      if (nextValue !== value) node.nodeValue = nextValue;
      return;
    }
    if (node.nodeType !== 1 || !node.childNodes) return;
    for (const child of Array.from(node.childNodes)) walkText(child);
  }
  walkText(doc.documentElement);
  return replacements;
}

function restoreMathSentinels(markdown, replacements) {
  let out = markdown;
  const ordered = replacements.slice().sort((a, b) => b.token.length - a.token.length);
  for (const replacement of ordered) {
    const value = replacement.display ? `\\[${replacement.tex}\\]` : `\\(${replacement.tex}\\)`;
    const wrapped = replacement.display ? `\n\n${value}\n\n` : value;
    out = out.split(replacement.token).join(wrapped);
  }
  return out;
}

function resolveUrl(value, baseUrl, protocols) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#') === false && /^\s*(javascript|data|vbscript|file):/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, baseUrl);
    if (!protocols.has(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function parseSrcset(value) {
  return String(value || '').split(',').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const [url] = trimmed.split(/\s+/);
    return url || null;
  }).filter(Boolean);
}

function firstUsableSrcset(value, baseUrl) {
  for (const candidate of parseSrcset(value)) {
    const resolved = resolveUrl(candidate, baseUrl, MEDIA_PROTOCOLS);
    if (resolved && !resolved.startsWith('data:')) return resolved;
  }
  return null;
}

function isDataUrl(value) {
  return /^data:/i.test(String(value || '').trim());
}

function normalizeImage(img, baseUrl, pictureSources, warnings) {
  const candidates = [];
  for (const attr of ['data-src', 'data-original', 'data-lazy-src']) {
    const value = img.getAttribute(attr);
    if (value && !isDataUrl(value)) candidates.push(resolveUrl(value, baseUrl, MEDIA_PROTOCOLS));
  }
  for (const source of pictureSources) {
    const fromSource = firstUsableSrcset(source.getAttribute('srcset'), baseUrl);
    if (fromSource) candidates.push(fromSource);
  }
  for (const attr of ['data-srcset']) {
    const fromData = firstUsableSrcset(img.getAttribute(attr), baseUrl);
    if (fromData) candidates.push(fromData);
  }
  const srcset = firstUsableSrcset(img.getAttribute('srcset'), baseUrl);
  if (srcset) candidates.push(srcset);
  const src = img.getAttribute('src');
  if (src && !isDataUrl(src)) candidates.push(resolveUrl(src, baseUrl, MEDIA_PROTOCOLS));

  const usable = candidates.find((candidate) => candidate && MEDIA_PROTOCOLS.has(new URL(candidate).protocol) && !candidate.startsWith('data:'));
  const hadData = [img.getAttribute('src'), img.getAttribute('data-src'), img.getAttribute('data-original'), img.getAttribute('data-lazy-src'), img.getAttribute('srcset'), img.getAttribute('data-srcset')].some(isDataUrl);
  if (hadData) warnings.add('data-uri-images-dropped');
  for (const attr of ['srcset', 'data-src', 'data-original', 'data-lazy-src', 'data-srcset', 'data-url', 'data-image', 'data-echo']) {
    if (img.hasAttribute && img.hasAttribute(attr)) img.removeAttribute(attr);
  }
  if (!usable) {
    removeNode(img);
    return;
  }
  img.setAttribute('src', usable);
}

function normalizeImages(root, baseUrl, warnings) {
  const images = Array.from(root.querySelectorAll('img'));
  for (const img of images) {
    let pictureSources = [];
    const parent = img.parentNode;
    if (isElement(parent) && parent.nodeName === 'PICTURE') {
      pictureSources = Array.from(parent.children || []).filter((child) => isElement(child) && child.nodeName === 'SOURCE');
    }
    normalizeImage(img, baseUrl, pictureSources, warnings);
  }
}

function isNoiseElement(el) {
  if (isHiddenElement(el)) return true;
  const className = el.getAttribute && el.getAttribute('class') || '';
  const label = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute('role') || ''}`;
  if (el.nodeName === 'PRE' || el.nodeName === 'CODE' || closestTagName(el, ['PRE', 'CODE'])) {
    return NOISE_EXACT_CLASS_RE.test(className) || NOISE_EXACT_CLASS_RE.test(el.id || '');
  }
  return NOISE_CLASS_RE.test(label) || NOISE_EXACT_CLASS_RE.test(className);
}

function cleanUrlAttributes(root, baseUrl) {
  const unsafeLinks = [];
  const elements = [root, ...Array.from(root.querySelectorAll('*'))].filter(isElement);
  for (const el of elements) {
    const names = typeof el.getAttributeNames === 'function' ? el.getAttributeNames() : [];
    for (const name of names) {
      if (/^on/i.test(name) || name === 'srcdoc') el.removeAttribute(name);
    }
    const tag = el.nodeName;
    if (tag === 'A') {
      const href = el.getAttribute('href');
      if (href) {
        const resolved = resolveUrl(href, baseUrl, LINK_PROTOCOLS);
        if (resolved) el.setAttribute('href', resolved);
        else unsafeLinks.push(el);
      } else {
        unsafeLinks.push(el);
      }
      continue;
    }
    if (tag === 'IMG') {
      const src = el.getAttribute('src');
      if (src) {
        const resolved = resolveUrl(src, baseUrl, MEDIA_PROTOCOLS);
        if (resolved) el.setAttribute('src', resolved);
        else el.removeAttribute('src');
      }
      continue;
    }
    for (const attr of ['href', 'src', 'poster', 'background', 'cite', 'data', 'longdesc']) {
      if (!el.hasAttribute || !el.hasAttribute(attr)) continue;
      const resolved = resolveUrl(el.getAttribute(attr), baseUrl, MEDIA_PROTOCOLS);
      if (resolved) el.setAttribute(attr, resolved);
      else el.removeAttribute(attr);
    }
    for (const attr of ['srcset']) {
      if (!el.hasAttribute || !el.hasAttribute(attr)) continue;
      const candidates = parseSrcset(el.getAttribute(attr)).map((candidate) => resolveUrl(candidate, baseUrl, MEDIA_PROTOCOLS)).filter(Boolean);
      if (candidates.length) el.setAttribute(attr, candidates.join(', '));
      else el.removeAttribute(attr);
    }
    for (const attr of ['action', 'formaction', 'ping', 'manifest', 'profile', 'usemap']) {
      if (el.hasAttribute && el.hasAttribute(attr)) el.removeAttribute(attr);
    }
  }
  for (const link of unsafeLinks) {
    const useful = (link.textContent || '').trim() || link.querySelector('img');
    if (useful) unwrapNode(link);
    else removeNode(link);
  }
}

function cleanExtractedRoot(root, baseUrl, warnings) {
  const hadMedia = root.querySelector && root.querySelector('audio,video') !== null;
  if (hadMedia) warnings.add('media-dropped');
  for (const el of Array.from(root.querySelectorAll(REMOVE_SELECTOR))) removeNode(el);
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (isNoiseElement(el)) removeNode(el);
  }
  normalizeImages(root, baseUrl, warnings);
  for (const el of Array.from(root.querySelectorAll('source,track'))) removeNode(el);
  dedupeFigureCaptions(root);
  cleanUrlAttributes(root, baseUrl);
  removeEmptyBlocks(root);
}

function normalizedCaption(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function conciseAlt(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function dedupeFigureCaptions(root) {
  for (const figure of Array.from(root.querySelectorAll('figure'))) {
    const img = figure.querySelector('img');
    const caption = figure.querySelector('figcaption');
    if (!img || !caption) continue;
    const captionText = normalizedCaption(caption.textContent);
    if (!captionText) continue;
    const alt = normalizedCaption(img.getAttribute('alt'));
    const title = normalizedCaption(img.getAttribute('title'));
    if (alt === captionText || title === captionText) {
      if (alt === captionText) img.removeAttribute('alt');
      if (title === captionText) img.removeAttribute('title');
    } else if (!alt && !title) {
      img.setAttribute('alt', conciseAlt(caption.textContent));
    }
  }
}

function removeEmptyBlocks(root) {
  const candidates = Array.from(root.querySelectorAll('p,div,section,article,li,blockquote,pre'));
  for (const el of candidates) {
    if ((el.textContent || '').trim()) continue;
    if (el.querySelector('img,audio,video,table,ul,ol,pre,code,math,picture,figure')) continue;
    removeNode(el);
  }
}

function escapeTablePipes(text) {
  let out = '';
  let backslashes = 0;
  for (const ch of String(text || '')) {
    if (ch === '\\') {
      out += ch;
      backslashes += 1;
      continue;
    }
    if (ch === '|' && backslashes % 2 === 0) out += '\\';
    out += ch;
    backslashes = 0;
  }
  return out;
}

function cellMarkdown(cell, convertCell) {
  const converted = String(convertCell(cell) || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/[ \t]*\n[ \t]*/g, '<br>')
    .replace(/(?:<br>){2,}/g, '<br>');
  return escapeTablePipes(converted);
}

function rowCells(row, table) {
  return Array.from(row.children || []).filter((cell) => isElement(cell) && /^(TD|TH)$/.test(cell.nodeName) && closestTagName(cell, ['TABLE']) === table);
}

function tableRows(table) {
  return Array.from(table.querySelectorAll('tr')).filter((row) => closestTagName(row, ['TABLE']) === table);
}

function tableToMarkdown(table, warnings, convertCell) {
  const rows = tableRows(table);
  if (!rows.length) return '';
  let hasSpan = false;
  let expandedCells = 0;
  const occupied = [];
  const texts = [];
  function ensure(row, col) {
    while (texts.length <= row) { texts.push([]); occupied.push([]); }
    while (texts[row].length <= col) { texts[row].push(''); occupied[row].push(false); }
  }
  rows.forEach((row, rowIndex) => {
    ensure(rowIndex, 0);
    let col = 0;
    for (const cell of rowCells(row, table)) {
      while (occupied[rowIndex][col]) col += 1;
      const rowspan = Math.max(1, Math.min(50, parseInt(cell.getAttribute('rowspan') || '1', 10) || 1));
      const colspan = Math.max(1, Math.min(50, parseInt(cell.getAttribute('colspan') || '1', 10) || 1));
      if (rowspan > 1 || colspan > 1) hasSpan = true;
      const text = cellMarkdown(cell, convertCell);
      expandedCells += rowspan * colspan;
      if (expandedCells > MAX_EXPANDED_TABLE_CELLS) {
        fail('TABLE_TOO_LARGE', 'A table in this page is too large to import cleanly.');
      }
      for (let r = 0; r < rowspan; r += 1) {
        for (let c = 0; c < colspan; c += 1) {
          ensure(rowIndex + r, col + c);
          if (r === 0 && c === 0) texts[rowIndex + r][col + c] = text;
          else if (!texts[rowIndex + r][col + c]) texts[rowIndex + r][col + c] = '';
          occupied[rowIndex + r][col + c] = true;
        }
      }
      col += colspan;
    }
  });
  if (hasSpan) warnings.add('table-spans-flattened');
  const columnCount = Math.max(...texts.map((row) => row.length), 0);
  if (!columnCount) return '';
  if (texts.length * columnCount > MAX_EXPANDED_TABLE_CELLS) {
    fail('TABLE_TOO_LARGE', 'A table in this page is too large to import cleanly.');
  }
  const matrix = texts.map((row) => {
    const out = row.slice(0, columnCount);
    while (out.length < columnCount) out.push('');
    return out;
  });
  const header = matrix[0] || [];
  const aligns = header.map((_, index) => {
    const cell = rowCells(rows[0], table)[index];
    const align = cell ? `${cell.getAttribute('align') || ''} ${cell.style && cell.style.textAlign ? cell.style.textAlign : ''}`.toLowerCase() : '';
    if (/center/.test(align)) return ':-:';
    if (/right/.test(align)) return '--:';
    if (/left/.test(align)) return ':--';
    return '---';
  });
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${aligns.join(' | ')} |`,
    ...matrix.slice(1).map((row) => `| ${row.join(' | ')} |`),
  ];
  return `\n\n${lines.join('\n')}\n\n`;
}

function collectPreText(node) {
  let out = '';
  function walk(current) {
    if (!current) return;
    if (current.nodeType === 3 || current.nodeType === 4) {
      out += current.nodeValue || '';
      return;
    }
    if (current.nodeType !== 1) return;
    const tag = current.nodeName;
    if (tag === 'BR') { out += '\n'; return; }
    if (SKIP_TEXT_TAGS.has(tag)) return;
    if (current.childNodes) for (const child of Array.from(current.childNodes)) walk(child);
    if (/^(DIV|P|LI|TR|H[1-6]|SECTION|ARTICLE)$/.test(tag)) out += '\n';
  }
  walk(node);
  return out;
}

function fenceMarker(line) {
  const match = String(line || '').match(/^ {0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length };
}

function collapseBlankLinesOutsideFences(markdown) {
  const lines = String(markdown || '').split('\n');
  const out = [];
  let fence = null;
  let blankRun = 0;
  for (const line of lines) {
    const marker = fenceMarker(line);
    if (fence) {
      out.push(line);
      if (marker && marker.char === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      blankRun = 0;
      out.push(line);
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      blankRun += 1;
      if (blankRun === 1) out.push('');
      continue;
    }
    blankRun = 0;
    out.push(line);
  }
  return out.join('\n');
}

function codeLanguage(node) {
  const candidates = [];
  const code = node.nodeName === 'CODE' ? node : node.querySelector && node.querySelector('code');
  if (code) candidates.push(code.getAttribute('class') || '', code.getAttribute('data-language') || '');
  candidates.push(node.getAttribute('class') || '', node.getAttribute('data-language') || '');
  for (const value of candidates) {
    const match = String(value).match(/(?:language|lang)-([A-Za-z0-9_+#.-]+)/);
    if (match && match[1]) return match[1];
  }
  return '';
}

function configureTurndown(libs, state) {
  const tableCellContent = new WeakMap();
  const service = new libs.TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
    preformattedCode: true,
  });
  const originalEscape = service.escape.bind(service);
  service.escape = function escapeWithHtmlGuard(string) {
    return originalEscape(string).replace(/</g, '\\<');
  };
  const gfm = libs.turndownPluginGfm && (libs.turndownPluginGfm.gfm || libs.turndownPluginGfm);
  if (typeof gfm === 'function') service.use(gfm);
  service.addRule('flatwriteCodeBlock', {
    filter(node) {
      if (node.nodeName === 'PRE') return true;
      return node.nodeName === 'DIV' && node.children && node.children.length === 1 && node.firstChild && node.firstChild.nodeName === 'PRE' && /highlight|code/i.test(node.className || '');
    },
    replacement(content, node, options) {
      const pre = node.nodeName === 'PRE' ? node : node.firstChild;
      const code = pre.nodeName === 'CODE' ? pre : (pre.querySelector && pre.querySelector('code')) || pre;
      const text = collectPreText(code).replace(/\n+$/, '');
      if (!text.trim()) return '';
      const language = codeLanguage(node) || codeLanguage(pre) || codeLanguage(code);
      const fenceChar = '`';
      let fenceSize = 3;
      const fenceRe = /^`{3,}/gm;
      let match;
      while ((match = fenceRe.exec(text))) fenceSize = Math.max(fenceSize, match[0].length + 1);
      const fence = fenceChar.repeat(fenceSize);
      return `\n\n${fence}${language}\n${text}\n${fence}\n\n`;
    },
  });
  service.addRule('flatwriteTable', {
    filter: 'table',
    replacement(content, node) {
      return tableToMarkdown(node, state.warnings, (cell) => tableCellContent.get(cell) || '');
    },
  });
  service.addRule('flatwriteTableCell', {
    filter: ['th', 'td'],
    replacement(content, node) {
      tableCellContent.set(node, content);
      return content;
    },
  });
  return service;
}

/* DOMParser documents inherit the embedding page's baseURI, so Readability's
   internal _fixRelativeUris would resolve article links against flatwrite.md
   (or the deep-link path) instead of the source page. Pin the document base
   to the final source URL unless the page declares its own <base href>,
   which is first resolved to an absolute HTTP(S) URL so it can win per HTML
   rules without inheriting flatwrite.md. */
function ensureDocumentBase(doc, finalUrl) {
  if (!doc || !doc.querySelector || typeof doc.createElement !== 'function') return;
  const existing = doc.querySelector('base[href]');
  if (existing) {
    const resolved = resolveBaseUrl(existing.getAttribute('href'), finalUrl);
    if (resolved) {
      existing.setAttribute('href', resolved);
      return;
    }
    removeNode(existing);
  }
  const base = doc.createElement('base');
  base.setAttribute('href', finalUrl);
  const head = doc.head || (doc.getElementsByTagName && doc.getElementsByTagName('head')[0]);
  if (head && head.insertBefore) head.insertBefore(base, head.firstChild);
  else if (doc.documentElement && doc.documentElement.insertBefore) {
    doc.documentElement.insertBefore(base, doc.documentElement.firstChild);
  }
}

function parseHtml(domContext, html) {
  if (!domContext || typeof domContext.parseHTML !== 'function') {
    fail('CONVERSION_FAILED', 'No DOM parser is available for webpage conversion.');
  }
  try {
    const doc = domContext.parseHTML(html, 'text/html');
    if (hasParserError(doc)) {
      fail('MALFORMED_CONTENT', 'The webpage HTML could not be parsed.');
    }
    return doc;
  } catch (error) {
    if (error instanceof WebpageImportError) throw error;
    fail('MALFORMED_CONTENT', 'The webpage HTML could not be parsed.');
  }
}

function hasParserError(doc) {
  if (!doc || !doc.documentElement) return true;
  if (doc.documentElement.nodeName === 'parsererror' || doc.documentElement.nodeName === 'PARSERERROR') return true;
  return !!(doc.getElementsByTagName && (doc.getElementsByTagName('parsererror').length || doc.getElementsByTagName('parserError').length));
}

function defaultDomContext() {
  if (typeof DOMParser === 'undefined') return null;
  return {
    parseHTML(html, mime) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, mime || 'text/html');
      if (hasParserError(doc) && mime === 'application/xhtml+xml') {
        return parser.parseFromString(html, 'text/html');
      }
      return doc;
    },
  };
}

function globalLibs() {
  const g = typeof window !== 'undefined' ? window : globalThis;
  return { Readability: g.Readability, TurndownService: g.TurndownService, turndownPluginGfm: g.turndownPluginGfm };
}

function resolveLibs(libs) {
  const resolved = libs || globalLibs();
  const gfm = resolved.turndownPluginGfm && (resolved.turndownPluginGfm.gfm || resolved.turndownPluginGfm);
  if (typeof resolved.Readability !== 'function' || typeof resolved.TurndownService !== 'function' || typeof gfm !== 'function') {
    fail('CONVERSION_FAILED', 'Webpage conversion libraries are not loaded.');
  }
  return resolved;
}

function semanticCandidate(doc) {
  const mains = Array.from(doc.querySelectorAll('main')).filter((el) => !closestTagName(el, ['MAIN']));
  if (mains.length) {
    if (mains.length !== 1) return null;
    return isMeaningfulCandidate(mains[0]) ? mains[0] : null;
  }
  const articles = Array.from(doc.querySelectorAll('article')).filter((el) => !closestTagName(el, ['MAIN', 'ARTICLE']));
  if (articles.length !== 1) return null;
  return isMeaningfulCandidate(articles[0]) ? articles[0] : null;
}

function isMeaningfulCandidate(el) {
  const text = visibleText(el).replace(/\s+/g, '');
  if (text.length < 120) return false;
  const hasStructure = !!el.querySelector('p,li,td,th,pre,code,h1,h2,h3,h4,h5,h6,blockquote,figure,table');
  return hasStructure || text.length >= 400;
}

function mergeMetadata(readability, fallback, finalUrl) {
  return {
    title: fallback.metaTitle || (readability && readability.title) || fallback.title || fallbackTitleFromUrl(finalUrl),
    byline: (readability && readability.byline) || fallback.byline || '',
    excerpt: (readability && readability.excerpt) || fallback.excerpt || '',
    siteName: (readability && readability.siteName) || fallback.siteName || '',
    publishedTime: fallback.publishedTime || '',
    lang: (readability && readability.lang) || fallback.lang || '',
    dir: (readability && readability.dir) || fallback.dir || '',
  };
}

const CONVERTER_ASSETS = [
  { src: '/vendor/readability-0.6.0/Readability.js', key: 'Readability' },
  { src: '/vendor/turndown-7.2.5/turndown.js', key: 'TurndownService' },
  { src: '/vendor/turndown-plugin-gfm-1.0.2/turndown-plugin-gfm.js', key: 'turndownPluginGfm' },
];
let converterAssetsPromise = null;

function browserLibs() {
  const libs = globalLibs();
  const gfm = libs.turndownPluginGfm && (libs.turndownPluginGfm.gfm || libs.turndownPluginGfm);
  if (typeof libs.Readability === 'function' && typeof libs.TurndownService === 'function' && typeof gfm === 'function') return libs;
  return null;
}

export function loadWebpageConverterAssets() {
  const existing = browserLibs();
  if (existing) return Promise.resolve(existing);
  if (typeof document === 'undefined') {
    return Promise.reject(new WebpageImportError('CONVERSION_FAILED', 'Webpage conversion assets require a browser document.'));
  }
  if (converterAssetsPromise) return converterAssetsPromise;
  converterAssetsPromise = new Promise((resolve, reject) => {
    const scripts = [];
    let remaining = CONVERTER_ASSETS.length;
    let settled = false;
    const finish = () => {
      if (settled) return;
      const libs = browserLibs();
      if (!libs) {
        settled = true;
        converterAssetsPromise = null;
        reject(new WebpageImportError('CONVERSION_FAILED', 'Webpage conversion assets failed to initialize.'));
        return;
      }
      settled = true;
      resolve(libs);
    };
    const failLoad = () => {
      if (settled) return;
      settled = true;
      converterAssetsPromise = null;
      for (const script of scripts) script.remove && script.remove();
      reject(new WebpageImportError('CONVERSION_FAILED', 'Webpage conversion assets failed to load.'));
    };
    for (const asset of CONVERTER_ASSETS) {
      const script = document.createElement('script');
      script.src = asset.src;
      script.async = false;
      script.onload = () => {
        remaining -= 1;
        if (remaining === 0) finish();
      };
      script.onerror = failLoad;
      scripts.push(script);
      (document.head || document.documentElement).appendChild(script);
    }
  });
  return converterAssetsPromise;
}

export async function convertWebpageBytes(options = {}) {
  const { bytes, contentType = '', finalUrl, kind } = options;
  if (!finalUrl) fail('MALFORMED_CONTENT', 'A final source URL is required for webpage conversion.');
  const input = toUint8Array(bytes);
  const resolvedKind = kind || (/markdown|text\/plain/i.test(contentType) ? 'markdown' : 'html');
  const decoded = decodeBytes(input, contentType);
  const warnings = new Set();

  if (resolvedKind === 'markdown') {
    const trimmed = decoded.trimStart();
    if (/^<!doctype\s+html|^<html[\s>]/i.test(trimmed)) {
      fail('MALFORMED_CONTENT', 'The server labelled an HTML document as Markdown.');
    }
    if (utf8Length(decoded) > MAX_MARKDOWN_BYTES) {
      fail('OUTPUT_TOO_LARGE', 'The converted Markdown exceeds the import size limit.');
    }
    return {
      markdown: decoded,
      metadata: {
        title: fallbackTitleFromUrl(finalUrl),
        byline: '',
        excerpt: '',
        siteName: (() => { try { return new URL(finalUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })(),
        publishedTime: '',
        lang: '',
        dir: '',
      },
      extraction: { mode: 'markdown-passthrough' },
      warnings: Array.from(warnings),
      finalUrl,
      markdownBytes: utf8Length(decoded),
    };
  }

  const domContext = options.domContext || defaultDomContext();
  const libs = resolveLibs(options.libs);
  const sourceDoc = parseHtml(domContext, decoded);
  ensureDocumentBase(sourceDoc, finalUrl);
  const fallbackMetadata = extractFallbackMetadata(sourceDoc, finalUrl);
  const baseUrl = computeBaseUrl(sourceDoc, finalUrl);
  const challenge = analyzeChallenge(sourceDoc);
  if (challenge.blocked) {
    fail('CHALLENGE_PAGE', 'The site returned a verification or bot-check page instead of article content.');
  }

  const state = { warnings };
  const turndown = configureTurndown(libs, state);
  let articleHtml = '';
  let readabilityResult = null;
  let extractionDoc = sourceDoc.cloneNode(true);
  let mathReplacements = normalizeMathSentinels(extractionDoc, warnings);
  try {
    readabilityResult = new libs.Readability(extractionDoc, { keepClasses: true }).parse();
  } catch {
    readabilityResult = null;
  }

  let extractionMode = 'readability';
  if (readabilityResult && readabilityResult.content) {
    articleHtml = readabilityResult.content;
  } else {
    extractionDoc = sourceDoc.cloneNode(true);
    mathReplacements = normalizeMathSentinels(extractionDoc, warnings);
    const candidate = semanticCandidate(extractionDoc);
    if (!candidate) {
      if (challenge.keyword || challenge.structural) {
        fail('CHALLENGE_PAGE', 'The site returned a verification or bot-check page instead of article content.');
      }
      fail(challenge.textLength < 80 ? 'EMPTY_EXTRACTION' : 'THIN_CONTENT', 'FlatWrite could not identify the main article content.');
    }
    articleHtml = candidate.outerHTML || candidate.innerHTML || '';
    extractionMode = 'semantic-main';
  }

  if (!articleHtml || !articleHtml.trim()) {
    fail('EMPTY_EXTRACTION', 'The webpage extraction produced no content.');
  }

  const cleanupDoc = parseHtml(domContext, articleHtml);
  const cleanupRoot = cleanupDoc.body || cleanupDoc.documentElement;
  cleanExtractedRoot(cleanupRoot, baseUrl, warnings);
  let markdown = turndown.turndown(cleanupRoot);
  markdown = restoreMathSentinels(markdown, mathReplacements);
  markdown = collapseBlankLinesOutsideFences(markdown).trim();
  if (!markdown) fail('EMPTY_EXTRACTION', 'The webpage extraction produced no Markdown.');
  const markdownTextLength = markdown.replace(/\s+/g, '').length;
  if (markdownTextLength < 40) fail('EMPTY_EXTRACTION', 'The webpage extraction produced no useful Markdown.');
  if (challenge.textLength < 120 && markdownTextLength < 80) {
    fail('THIN_CONTENT', 'FlatWrite could not identify the main article content.');
  }
  if (utf8Length(markdown) > MAX_MARKDOWN_BYTES) {
    fail('OUTPUT_TOO_LARGE', 'The converted Markdown exceeds the import size limit.');
  }

  return {
    markdown,
    metadata: mergeMetadata(readabilityResult, fallbackMetadata, finalUrl),
    extraction: {
      mode: extractionMode,
      readabilityLength: readabilityResult && readabilityResult.length ? readabilityResult.length : undefined,
    },
    warnings: Array.from(warnings),
    finalUrl,
    markdownBytes: utf8Length(markdown),
  };
}
