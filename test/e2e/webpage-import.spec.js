const { test, expect } = require('@playwright/test');
const {
  IMPORT_SOURCE_URL,
  fulfillFetchDocument,
  fulfillFetchWebpage,
  webpageFixture,
} = require('./helpers');

/* E2E coverage for flatwrite.md/<target-url> deep links and the Load-from-URL
   webpage lane (PLAN-webpage-import.md Phase 9). /api/fetch-webpage is always
   mocked: these tests exercise the browser pipeline (parser → fetch →
   Readability/Turndown conversion → ephemeral lifecycle), not the endpoint. */

const ARTICLE_URL = 'https://example.com/articles/local-indexing';
const ARTICLE_PATH = '/example.com/articles/local-indexing';
const MARKDOWN_URL = 'https://example.com/notes.md';
const MARKDOWN_DEEP_LINK = '/example.com/notes.md';

function articleBody() {
  return webpageFixture('simple-article.html');
}

function captchaBody() {
  return webpageFixture('captcha.html');
}

/* Route /api/fetch-webpage and record request bodies. `responder` may return
   a fulfillFetchWebpage options object or handle the route itself. */
async function mockFetchWebpage(page, responder) {
  const calls = [];
  await page.route(/\/api\/fetch-webpage/, async route => {
    calls.push(route.request().postDataJSON());
    if (typeof responder === 'function') return responder(route, calls.length);
    return fulfillFetchWebpage(route, Object.assign({
      body: articleBody(),
      sourceUrl: ARTICLE_URL,
    }, responder || {}));
  });
  return calls;
}

async function countRoute(page, pattern) {
  const state = { count: 0 };
  await page.route(pattern, route => {
    state.count++;
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  return state;
}

async function openLoadModal(page, url) {
  await page.click('#btn-load-url');
  await page.fill('#load-url-input', url);
}

async function importUrl(page, url) {
  await openLoadModal(page, url);
  await page.click('#load-modal-insert');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
}

async function waitForEditorText(page, needle, timeout = 20000) {
  await page.waitForFunction(text => {
    const el = document.querySelector('#editor');
    return !!(el && el.value.includes(text));
  }, needle, { timeout });
}

async function editorValue(page) {
  return page.inputValue('#editor');
}

async function readActiveDocument(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('flatwrite');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('activeDocument')) { resolve(null); return; }
      const tx = db.transaction('activeDocument', 'readonly');
      const get = tx.objectStore('activeDocument').get('current');
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => reject(get.error);
    };
  }));
}

async function waitForIdbRecord(page, predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await readActiveDocument(page);
    if (last && predicate(last)) return last;
    await page.waitForTimeout(200);
  }
  return last;
}

async function documentState(page) {
  return page.evaluate(() => window.__flatwrite.getDocumentState());
}

/* --------------------------------------------------------------------------
   1. Direct deep-link success
   -------------------------------------------------------------------------- */

test('deep link imports a webpage via fetch-webpage and rewrites the address bar', async ({ page }) => {
  const calls = await mockFetchWebpage(page);
  const shareCalls = await countRoute(page, /\/api\/s\?/);
  const docCalls = await countRoute(page, /\/api\/fetch-document/);

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');

  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({ url: ARTICLE_URL });

  const md = await editorValue(page);
  expect(md).toContain('Local Indexing Notes');
  expect(md).toContain('deterministic extraction matters');
  // Relative links are absolutized against the final source URL.
  expect(md).toContain('https://example.com/guides/indexing.html');
  expect(md).not.toContain('<script');

  // Success strips the deep link; provenance is the fetched page URL.
  expect(new URL(page.url()).pathname).toBe('/');
  expect((await documentState(page)).url).toBe(ARTICLE_URL);

  // Import mode never touches share lookup or the document endpoint.
  expect(shareCalls.count).toBe(0);
  expect(docCalls.count).toBe(0);
});

/* --------------------------------------------------------------------------
   2. Query-bearing deep link must not be parsed as app parameters
   -------------------------------------------------------------------------- */

test('query-bearing deep link ignores s= and appsurface= app params', async ({ page }) => {
  const target = 'https://example.com/search?q=india+democracy&s=sharekey999&appsurface=1';
  const calls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: target,
  }));
  const shareCalls = await countRoute(page, /\/api\/s\?/);

  await page.goto('/example.com/search?q=india+democracy&s=sharekey999&appsurface=1', { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');

  expect(calls).toHaveLength(1);
  // The whole target query — including s and appsurface — belongs to the
  // upstream URL, not to FlatWrite.
  expect(calls[0].url).toBe(target);
  expect(shareCalls.count).toBe(0);
  expect(await page.evaluate(() => window.localStorage.getItem('fw.appsurface'))).toBeNull();
  expect((await documentState(page)).surfaceMode).toBe('doc');
});

/* --------------------------------------------------------------------------
   3. /https:/ and /http:/ compatibility deep links
   -------------------------------------------------------------------------- */

test('scheme-prefixed deep links are repaired to absolute targets', async ({ page }) => {
  const calls = await mockFetchWebpage(page);

  await page.goto('/https:/example.com/legacy-path', { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect(calls[0].url).toBe('https://example.com/legacy-path');

  await page.goto('/http:/example.com/insecure-path', { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect(calls[1].url).toBe('http://example.com/insecure-path');
});

/* --------------------------------------------------------------------------
   4. Manual HTML URLs choose the webpage lane
   -------------------------------------------------------------------------- */

test('manual .html URL goes straight to fetch-webpage without probing', async ({ page }) => {
  const htmlUrl = 'https://example.com/page.html';
  const calls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: htmlUrl,
  }));
  const docCalls = await countRoute(page, /\/api\/fetch-document/);
  let probeHits = 0;
  await page.route(htmlUrl, route => {
    probeHits++;
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html></html>' });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, htmlUrl);
  await waitForEditorText(page, 'Local Indexing Notes');

  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(htmlUrl);
  expect(probeHits).toBe(0);
  expect(docCalls.count).toBe(0);
});

test('extensionless URL whose probe returns html content-type uses fetch-webpage', async ({ page }) => {
  const probeUrl = 'https://example.com/probe-me';
  const calls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: probeUrl,
  }));
  await page.route(probeUrl, route => route.fulfill({
    status: 200,
    contentType: 'application/html; charset=utf-8',
    body: '<html><body>probe</body></html>',
  }));

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, probeUrl);
  await waitForEditorText(page, 'Local Indexing Notes');

  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(probeUrl);
});

/* --------------------------------------------------------------------------
   5. Extensionless CORS failure: document-first, one HTML_PAGE retry
   -------------------------------------------------------------------------- */

test('extensionless CORS failure falls back to fetch-document then retries once via fetch-webpage', async ({ page }) => {
  const docCalls = [];
  const webCalls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: IMPORT_SOURCE_URL,
  }));
  await page.route(IMPORT_SOURCE_URL, route => route.abort());
  await page.route(/\/api\/fetch-document/, route => {
    docCalls.push(route.request().postDataJSON());
    return route.fulfill({
      status: 415,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, code: 'HTML_PAGE', error: 'HTML page' }),
    });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, IMPORT_SOURCE_URL);
  await waitForEditorText(page, 'Local Indexing Notes');

  expect(docCalls).toEqual([{ url: IMPORT_SOURCE_URL }]);
  expect(webCalls).toEqual([{ url: IMPORT_SOURCE_URL }]);
});

/* --------------------------------------------------------------------------
   6. Direct markdown URL never touches either server endpoint
   -------------------------------------------------------------------------- */

test('manual markdown URL loads directly without server endpoints', async ({ page }) => {
  const url = 'https://example.com/document.md';
  const docCalls = await countRoute(page, /\/api\/fetch-document/);
  const webCalls = await countRoute(page, /\/api\/fetch-webpage/);
  await page.route(url, route => route.fulfill({
    status: 200,
    contentType: 'text/markdown; charset=utf-8',
    body: '# Direct markdown\n\nNo importer involved.',
  }));

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, url);
  await waitForEditorText(page, '# Direct markdown');

  expect(docCalls.count).toBe(0);
  expect(webCalls.count).toBe(0);
});

/* --------------------------------------------------------------------------
   7. Document URL regression stays on fetch-document
   -------------------------------------------------------------------------- */

test('document URL regression still uses fetch-document only', async ({ page }) => {
  let docCalls = 0;
  const webCalls = await countRoute(page, /\/api\/fetch-webpage/);
  await page.route(IMPORT_SOURCE_URL, route => route.abort());
  await page.route(/\/api\/fetch-document/, route => {
    docCalls++;
    return fulfillFetchDocument(route);
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, IMPORT_SOURCE_URL);
  await waitForEditorText(page, 'fifteen and a half');

  expect(docCalls).toBe(1);
  expect(webCalls.count).toBe(0);
});

/* --------------------------------------------------------------------------
   8. Challenge pages never populate the editor
   -------------------------------------------------------------------------- */

test('challenge page fails conversion and leaves the editor empty', async ({ page }) => {
  const calls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: captchaBody(),
    sourceUrl: ARTICLE_URL,
  }));

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  // Deep-link failure opens the prefilled modal with the mapped error.
  await page.waitForSelector('#load-modal-overlay:not(.hidden)', { timeout: 20000 });
  await expect(page.locator('#load-url-status')).toContainText('verification or bot-check');
  expect(await editorValue(page)).toBe('');
  expect(calls).toHaveLength(1);
});

/* --------------------------------------------------------------------------
   9. Cancel paths prevent insertion and strip the deep link
   -------------------------------------------------------------------------- */

test('modal cancel mid-flight prevents insertion', async ({ page }) => {
  await mockFetchWebpage(page, async route => {
    await new Promise(resolve => setTimeout(resolve, 500));
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await openLoadModal(page, ARTICLE_URL);
  await page.click('#load-modal-insert');
  await page.waitForSelector('#load-modal-overlay:not(.hidden)');
  await page.click('#load-modal-cancel');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });

  // Let the delayed response land; the epoch guard must keep it out.
  await page.waitForTimeout(900);
  expect(await editorValue(page)).toBe('');
});

test('deep-link toast Cancel aborts the import and strips the address bar', async ({ page }) => {
  await mockFetchWebpage(page, async route => {
    await new Promise(resolve => setTimeout(resolve, 500));
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fw-toast-persistent', { timeout: 15000 });
  expect(new URL(page.url()).pathname).toBe(ARTICLE_PATH);

  await page.click('.fw-toast-cancel');
  await page.waitForFunction(() => !document.querySelector('.fw-toast-persistent'));
  await page.waitForTimeout(900);

  expect(new URL(page.url()).pathname).toBe('/');
  expect(await editorValue(page)).toBe('');
});


test('stale direct probe cannot dispatch an import after the modal closes', async ({ page }) => {
  const probeUrl = 'https://example.com/stale-probe';
  let probeStarted;
  const started = new Promise(resolve => { probeStarted = resolve; });
  let releaseProbe;
  const gate = new Promise(resolve => { releaseProbe = resolve; });
  await page.route(probeUrl, async route => {
    probeStarted();
    await gate;
    return route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<html><body>probe</body></html>',
    });
  });
  const webCalls = await mockFetchWebpage(page);
  const docCalls = await countRoute(page, /\/api\/fetch-document/);

  await page.goto('/', { waitUntil: 'networkidle' });
  await openLoadModal(page, probeUrl);
  await page.click('#load-modal-insert');
  await started;
  await page.click('#load-modal-cancel');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });

  releaseProbe();
  await page.waitForTimeout(800);
  expect(await editorValue(page)).toBe('');
  expect(webCalls).toHaveLength(0);
  expect(docCalls.count).toBe(0);
});

test('closing the modal aborts an in-flight direct probe', async ({ page }) => {
  const probeUrl = 'https://example.com/abortable-probe';
  await page.addInitScript((target) => {
    window.__probeAbortEvents = 0;
    const originalFetch = window.fetch;
    window.fetch = function (input, init) {
      const requestUrl = typeof input === 'string' ? input : input && input.url;
      if (requestUrl === target && init && init.signal) {
        init.signal.addEventListener('abort', () => {
          window.__probeAbortEvents += 1;
        }, { once: true });
      }
      return originalFetch.apply(this, arguments);
    };
  }, probeUrl);

  let probeStarted;
  const started = new Promise(resolve => { probeStarted = resolve; });
  let releaseProbe;
  const gate = new Promise(resolve => { releaseProbe = resolve; });
  await page.route(probeUrl, async route => {
    probeStarted();
    await gate;
    try {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<html><body>probe</body></html>',
      });
    } catch (_) {
      // The browser may already have discarded the request after the abort.
    }
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await openLoadModal(page, probeUrl);
  await page.click('#load-modal-insert');
  await started;
  await page.click('#load-modal-cancel');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });

  await page.waitForFunction(() => window.__probeAbortEvents === 1);
  releaseProbe();
});

test('starting a newer probe aborts the previous direct probe', async ({ page }) => {
  const firstUrl = 'https://example.com/first-probe';
  const secondUrl = 'https://example.com/second-probe';
  await page.addInitScript((target) => {
    window.__firstProbeAbortEvents = 0;
    const originalFetch = window.fetch;
    window.fetch = function (input, init) {
      const requestUrl = typeof input === 'string' ? input : input && input.url;
      if (requestUrl === target && init && init.signal) {
        init.signal.addEventListener('abort', () => {
          window.__firstProbeAbortEvents += 1;
        }, { once: true });
      }
      return originalFetch.apply(this, arguments);
    };
  }, firstUrl);

  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  await page.route(firstUrl, async route => {
    firstStarted();
    await firstGate;
    try {
      await route.fulfill({ status: 200, contentType: 'text/markdown', body: '# First' });
    } catch (_) {
      // The first request is expected to be aborted by the newer probe.
    }
  });
  await page.route(secondUrl, route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<html><body>second probe</body></html>',
  }));
  const webCalls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: secondUrl,
  }));

  await page.goto('/', { waitUntil: 'networkidle' });
  await openLoadModal(page, firstUrl);
  await page.click('#load-modal-insert');
  await started;

  await page.fill('#load-url-input', secondUrl);
  await page.press('#load-url-input', 'Enter');

  await page.waitForFunction(() => window.__firstProbeAbortEvents === 1);
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect(webCalls).toHaveLength(1);
  expect(webCalls[0].url).toBe(secondUrl);
  releaseFirst();
});

test('successful modal import retires a pending deep-link job', async ({ page }) => {
  let releaseInitial;
  const initialGate = new Promise(resolve => { releaseInitial = resolve; });
  const manualUrl = 'https://example.com/manual.html';
  const manualBody = [
    '<!doctype html><html><head><title>Manual Imported Page</title></head><body><main><article>',
    '<h1>Manual Imported Page</h1>',
    '<p>', 'manual conversion sentinel prose for extraction. '.repeat(12), '</p>',
    '</article></main></body></html>',
  ].join('');
  await mockFetchWebpage(page, async route => {
    const target = route.request().postDataJSON().url;
    if (target === ARTICLE_URL) {
      await initialGate;
      return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
    }
    return fulfillFetchWebpage(route, { body: manualBody, sourceUrl: manualUrl });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fw-toast-persistent', { timeout: 15000 });

  await openLoadModal(page, manualUrl);
  await page.click('#load-modal-insert');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await waitForEditorText(page, 'manual conversion sentinel');

  expect(new URL(page.url()).pathname).toBe('/');
  await page.waitForFunction(() => !document.querySelector('.fw-toast-persistent'));

  releaseInitial();
  await page.waitForTimeout(900);
  const md = await editorValue(page);
  expect(md).toContain('manual conversion sentinel');
  expect(md).not.toContain('deterministic extraction matters');
});

test('superseded deep-link conversion dismisses its toast without cancelling the newer import', async ({ page }) => {
  const mdSource = [
    '---',
    'title: Native Notes',
    'custom: keepme',
    '---',
    '',
    '# Native Notes',
    '',
    'Body copy that stays exactly as authored.',
    '',
  ].join('\n');
  let extractRequested;
  const extractRequestedPromise = new Promise(resolve => { extractRequested = resolve; });
  let releaseExtract;
  const extractGate = new Promise(resolve => { releaseExtract = resolve; });
  await page.route(/\/extract-core\.js(?:\?.*)?$/, async route => {
    extractRequested();
    await extractGate;
    return route.continue();
  });

  let releaseManual;
  const manualGate = new Promise(resolve => { releaseManual = resolve; });
  const manualUrl = 'https://example.com/manual-late.html';
  const manualBody = [
    '<!doctype html><html><head><title>Manual Late Page</title></head><body><main><article>',
    '<h1>Manual Late Page</h1>',
    '<p>', 'manual late conversion sentinel prose for extraction. '.repeat(12), '</p>',
    '</article></main></body></html>',
  ].join('');
  await mockFetchWebpage(page, async route => {
    const target = route.request().postDataJSON().url;
    if (target === MARKDOWN_URL) {
      return fulfillFetchWebpage(route, {
        body: mdSource,
        sourceUrl: MARKDOWN_URL,
        sourceContentType: 'text/markdown; charset=utf-8',
        kind: 'markdown',
      });
    }
    await manualGate;
    return fulfillFetchWebpage(route, { body: manualBody, sourceUrl: manualUrl });
  });

  await page.goto(MARKDOWN_DEEP_LINK, { waitUntil: 'domcontentloaded' });
  await extractRequestedPromise;
  await page.waitForSelector('.fw-toast-persistent', { timeout: 15000 });

  await openLoadModal(page, manualUrl);
  await page.click('#load-modal-insert');
  await expect(page.locator('#load-url-status')).toContainText('Fetching', { timeout: 15000 });

  releaseExtract();
  await expect(page.locator('.fw-toast-persistent')).toHaveCount(0, { timeout: 8000 });
  expect(await editorValue(page)).not.toContain('custom: keepme');

  releaseManual();
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await waitForEditorText(page, 'manual late conversion sentinel');
  await expect(page.locator('.fw-toast-persistent')).toHaveCount(0);
});

test('real edit during a deep-link retry invalidates the late retry response', async ({ page }) => {
  let attempt = 0;
  let releaseRetry;
  const retryGate = new Promise(resolve => { releaseRetry = resolve; });
  await mockFetchWebpage(page, async route => {
    attempt++;
    if (attempt === 1) {
      return fulfillFetchWebpage(route, {
        status: 502,
        code: 'UPSTREAM_ERROR',
        error: 'Could not fetch the URL.',
      });
    }
    await retryGate;
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#load-modal-overlay:not(.hidden)', { timeout: 20000 });
  await page.click('#load-modal-insert');
  await expect(page.locator('#load-url-status')).toContainText('Fetching', { timeout: 15000 });

  await page.evaluate(() => {
    const el = document.querySelector('#editor');
    el.value = 'USER TYPED DURING RETRY';
    el.dispatchEvent(new Event('input'));
  });
  expect(new URL(page.url()).pathname).toBe('/');

  releaseRetry();
  await page.waitForTimeout(900);
  expect(await editorValue(page)).toBe('USER TYPED DURING RETRY');
  expect(attempt).toBe(2);
});

/* --------------------------------------------------------------------------
   10. Dirty manual import requires confirmation
   -------------------------------------------------------------------------- */

test('dirty editor requires confirmation before webpage import replaces it', async ({ page }) => {
  await mockFetchWebpage(page);
  // Extensionless manual URL: the direct probe reports HTML so the modal
  // routes to the webpage lane without touching the real network.
  await page.route(ARTICLE_URL, route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<html><body>probe</body></html>',
  }));
  let dialogCount = 0;
  page.on('dialog', async dialog => {
    dialogCount++;
    if (dialogCount === 1) await dialog.dismiss();
    else await dialog.accept();
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await page.fill('#editor', 'USER WORK IN PROGRESS');
  await openLoadModal(page, ARTICLE_URL);
  await page.click('#load-modal-insert');

  // First import declined: the confirm is dismissed, the modal stays open,
  // and the editor keeps the user's content.
  await expect.poll(() => dialogCount, { timeout: 15000 }).toBe(1);
  await expect(page.locator('#load-modal-overlay')).toBeVisible();
  expect(await editorValue(page)).toBe('USER WORK IN PROGRESS');

  // Second attempt accepted: content is replaced and the modal closes.
  await page.click('#load-modal-insert');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect(dialogCount).toBe(2);
});

/* --------------------------------------------------------------------------
   11–12. IDB lifecycle: prior content intact, adopted after first edit,
          provenance survives reload
   -------------------------------------------------------------------------- */

test('deep-link import preserves prior IDB until first edit, then adopts with provenance', async ({ page }) => {
  await mockFetchWebpage(page);

  // Seed a prior document and let autosave persist it.
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.fill('#editor', 'PRIOR DOCUMENT CONTENT');
  const seeded = await waitForIdbRecord(page, rec => (rec.markdown || '').includes('PRIOR DOCUMENT CONTENT'));
  expect(seeded).toBeTruthy();

  // Deep-link import runs in ephemeral mode: no IDB restore, no autosave.
  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  await page.waitForTimeout(1800);
  const duringImport = await readActiveDocument(page);
  expect(duringImport.markdown).toContain('PRIOR DOCUMENT CONTENT');

  // First real edit adopts the imported document into autosave.
  await page.evaluate(() => {
    const el = document.querySelector('#editor');
    el.value += ' EDIT';
    el.dispatchEvent(new Event('input'));
  });
  const adopted = await waitForIdbRecord(page, rec =>
    (rec.markdown || '').includes('Local Indexing Notes') && (rec.markdown || '').includes('EDIT'));
  expect(adopted).toBeTruthy();
  expect(adopted.markdownUrl).toBe(ARTICLE_URL);

  // Reload restores the imported Markdown and its source provenance.
  await page.reload({ waitUntil: 'networkidle' });
  await waitForEditorText(page, 'Local Indexing Notes');
  const restored = await editorValue(page);
  expect(restored).toContain('EDIT');
  expect((await documentState(page)).url).toBe(ARTICLE_URL);
});

/* --------------------------------------------------------------------------
   13. Preview renders sanitized content without scripts
   -------------------------------------------------------------------------- */

test('preview of imported webpage contains no scripts or javascript URLs', async ({ page }) => {
  await mockFetchWebpage(page);
  await page.route('https://example.com/images/**', route => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  }));

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  await page.click('#btn-preview');
  await page.waitForFunction(() => {
    const f = document.querySelector('#preview-frame');
    return !!(f && f.contentDocument && f.contentDocument.body &&
      f.contentDocument.body.innerHTML.length > 100);
  }, null, { timeout: 30000 });

  const info = await page.evaluate(() => {
    const doc = document.querySelector('#preview-frame').contentDocument;
    /* The preview document legitimately contains FlatWrite's own runtime
       scripts; what must never appear is script/markup derived from the
       imported page (JSON-LD blocks, inline handlers, foreign srcs). */
    const suspicious = [...doc.querySelectorAll('script')].filter(s => {
      const blob = (s.src || '') + ' ' + (s.textContent || '');
      return /ld\+json|alert\s*\(|fixture\.example|cdn\.example|evil/i.test(blob);
    });
    return {
      suspiciousScripts: suspicious.length,
      jsUrls: (doc.documentElement.innerHTML.match(/javascript:/gi) || []).length,
      text: doc.body.innerText.slice(0, 300),
    };
  });
  expect(info.suspiciousScripts).toBe(0);
  expect(info.jsUrls).toBe(0);
  expect(info.text).toContain('Local Indexing Notes');
});

/* --------------------------------------------------------------------------
   14. Deep-link failure keeps the link, opens prefilled modal, retry stays
       ephemeral until the first real edit
   -------------------------------------------------------------------------- */

test('deep-link failure keeps link, prefills modal, and retry preserves ephemeral semantics', async ({ page }) => {
  let attempt = 0;
  const calls = await mockFetchWebpage(page, async route => {
    attempt++;
    if (attempt === 1) {
      return fulfillFetchWebpage(route, {
        status: 502,
        code: 'UPSTREAM_ERROR',
        error: 'Could not fetch the URL.',
      });
    }
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#load-modal-overlay:not(.hidden)', { timeout: 20000 });

  // The retrying deep link stays in the address bar; the modal is prefilled
  // with the absolute target and a mapped, actionable error.
  expect(new URL(page.url()).pathname).toBe(ARTICLE_PATH);
  expect(await page.inputValue('#load-url-input')).toBe(ARTICLE_URL);
  await expect(page.locator('#load-url-status')).toContainText('could not be fetched');

  // Retry through the modal: unchanged URL keeps ephemeral semantics —
  // content lands, address bar strips to /, and autosave stays suppressed.
  await page.click('#load-modal-insert');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect(calls).toHaveLength(2);
  expect(calls[1].url).toBe(ARTICLE_URL);
  expect(new URL(page.url()).pathname).toBe('/');

  await page.waitForTimeout(1800);
  const afterRetry = await readActiveDocument(page);
  // Ephemeral import must not have autosaved over prior state.
  expect(!afterRetry || !(afterRetry.markdown || '').includes('Local Indexing Notes')).toBe(true);

  // First real edit flips to normal autosave and adopts the document.
  await page.evaluate(() => {
    const el = document.querySelector('#editor');
    el.value += ' EDIT';
    el.dispatchEvent(new Event('input'));
  });
  const adopted = await waitForIdbRecord(page, rec =>
    (rec.markdown || '').includes('Local Indexing Notes'));
  expect(adopted).toBeTruthy();
  expect(adopted.markdownUrl).toBe(ARTICLE_URL);
});

/* --------------------------------------------------------------------------
   15. Native Markdown deep link preserves source frontmatter
   -------------------------------------------------------------------------- */

test('markdown deep link passes through fetch-webpage preserving frontmatter', async ({ page }) => {
  const mdSource = [
    '---',
    'title: Native Notes',
    'custom: keepme',
    '---',
    '',
    '# Native Notes',
    '',
    'Body copy that stays exactly as authored.',
    '',
  ].join('\n');
  const calls = await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: mdSource,
    sourceUrl: MARKDOWN_URL,
    sourceContentType: 'text/markdown; charset=utf-8',
    kind: 'markdown',
  }));

  await page.goto(MARKDOWN_DEEP_LINK, { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'custom: keepme');

  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(MARKDOWN_URL);

  const md = await editorValue(page);
  expect(md).toContain('custom: keepme');
  expect(md).toContain('# Native Notes');
  // No generated provenance frontmatter or duplicate H1 is injected.
  expect(md).not.toContain('url: https://');
  expect((md.match(/^# /gm) || []).length).toBe(1);
  expect((await documentState(page)).url).toBe(MARKDOWN_URL);
});

/* --------------------------------------------------------------------------
   16. GitHub blob HTML import keeps blob provenance through share round-trip
   -------------------------------------------------------------------------- */

test('github blob webpage import preserves blob URL provenance through share hydration', async ({ page }) => {
  const blobUrl = 'https://github.com/example/repo/blob/main/docs/page.html';
  await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: articleBody(),
    sourceUrl: blobUrl,
  }));
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  let shareBody = null;
  await page.route(/\/api\/share/, route => {
    shareBody = route.request().postData();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ key: 'sharetest1' }),
    });
  });

  await page.goto('/github.com/example/repo/blob/main/docs/page.html', { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect((await documentState(page)).url).toBe(blobUrl);

  // Share serializes the blob URL verbatim — never a raw.githubusercontent
  // rewrite, which would be false provenance for an HTML page.
  await page.click('#btn-share');
  await expect.poll(() => shareBody, { timeout: 10000 }).not.toBeNull();
  expect(shareBody).toContain(`url: ${blobUrl}`);

  // Share-load hydration restores the same provenance on the receiving side.
  await page.route(/\/api\/s\?key=sharetest1/, route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ content: shareBody }),
  }));
  await page.goto('/?s=sharetest1', { waitUntil: 'networkidle' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect((await documentState(page)).url).toBe(blobUrl);
});

/* --------------------------------------------------------------------------
   17. Provenance is cleared or replaced deliberately across load paths
   -------------------------------------------------------------------------- */

test('provenance resets across create, file, and document-load paths', async ({ page }) => {
  await mockFetchWebpage(page);
  const docCalls = [];
  await page.route(IMPORT_SOURCE_URL, route => route.abort());
  await page.route(/\/api\/fetch-document/, route => {
    docCalls.push(route.request().postDataJSON());
    return fulfillFetchDocument(route);
  });
  // The document import below replaces existing content — accept the
  // dirty-confirm dialog it raises.
  page.on('dialog', dialog => dialog.accept());

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Local Indexing Notes');
  expect((await documentState(page)).url).toBe(ARTICLE_URL);

  // API createDocument clears provenance.
  await page.evaluate(() => window.__flatwrite.createDocument('# Fresh doc', 'Fresh'));
  expect((await documentState(page)).url).toBe('');

  // Local .md file load clears provenance.
  await page.evaluate(() => window.__flatwrite.createDocument('# Seed', 'Seed'));
  const mdFile = {
    name: 'local-notes.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Local file notes\n\nFrom disk.'),
  };
  await page.locator('#load-file-input').setInputFiles(mdFile);
  await waitForEditorText(page, '# Local file notes');
  expect((await documentState(page)).url).toBe('');

  // Remote document import replaces provenance with the document source.
  await importUrl(page, IMPORT_SOURCE_URL);
  await waitForEditorText(page, 'fifteen and a half');
  expect(docCalls).toEqual([{ url: IMPORT_SOURCE_URL }]);
  expect((await documentState(page)).url).toBe(IMPORT_SOURCE_URL);
});

/* --------------------------------------------------------------------------
   18. Failed imports do not mutate provenance or autosave state
   -------------------------------------------------------------------------- */

test('failed webpage import leaves provenance, content, and IDB untouched', async ({ page }) => {
  // First establish a document with webpage provenance and let autosave
  // persist it (first call succeeds, everything after fails).
  const calls = await mockFetchWebpage(page, (route, n) => n === 1
    ? fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL })
    : fulfillFetchWebpage(route, {
        status: 502,
        code: 'UPSTREAM_ERROR',
        error: 'Could not fetch the URL.',
      }));
  // Extensionless manual URL: probe reports HTML → webpage lane.
  await page.route(ARTICLE_URL, route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<html><body>probe</body></html>',
  }));

  await page.goto('/', { waitUntil: 'networkidle' });
  await importUrl(page, ARTICLE_URL);
  await waitForEditorText(page, 'Local Indexing Notes');
  await page.waitForTimeout(1800);
  const seeded = await readActiveDocument(page);
  expect(seeded.markdownUrl).toBe(ARTICLE_URL);

  // A second webpage import fails: editor, provenance, and IDB must not move.
  await openLoadModal(page, 'https://example.com/broken-page.html');
  await page.click('#load-modal-insert');
  await expect(page.locator('#load-url-status')).toContainText('could not be fetched', { timeout: 15000 });
  expect(calls).toHaveLength(2);

  expect(await editorValue(page)).toContain('Local Indexing Notes');
  expect((await documentState(page)).url).toBe(ARTICLE_URL);
  await page.waitForTimeout(1800);
  const after = await readActiveDocument(page);
  expect(after.markdown).toContain('Local Indexing Notes');
  expect(after.markdownUrl).toBe(ARTICLE_URL);
});

/* --------------------------------------------------------------------------
   19. Mid-flight edit invalidates the deep-link import
   -------------------------------------------------------------------------- */

test('real edit during deep-link import invalidates it and is never overwritten', async ({ page }) => {
  let resolveFetch;
  const fetchGate = new Promise(resolve => { resolveFetch = resolve; });
  const calls = await mockFetchWebpage(page, async route => {
    await fetchGate;
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fw-toast-persistent', { timeout: 15000 });
  expect(new URL(page.url()).pathname).toBe(ARTICLE_PATH);

  // User types while the fetch is still in flight.
  await page.fill('#editor', 'USER TYPED THIS');
  expect(new URL(page.url()).pathname).toBe('/');
  await page.waitForFunction(() => !document.querySelector('.fw-toast-persistent'));

  // Late response lands — the generation guard must drop it.
  resolveFetch();
  await page.waitForTimeout(800);
  expect(await editorValue(page)).toBe('USER TYPED THIS');
  expect(calls).toHaveLength(1);
});

/* --------------------------------------------------------------------------
   Accessibility: live regions, focus return, Escape, retry dedup
   -------------------------------------------------------------------------- */

test('deep-link status toast exposes a live region and a real Cancel button', async ({ page }) => {
  await mockFetchWebpage(page, async route => {
    await new Promise(resolve => setTimeout(resolve, 400));
    return fulfillFetchWebpage(route, { body: articleBody(), sourceUrl: ARTICLE_URL });
  });

  await page.goto(ARTICLE_PATH, { waitUntil: 'domcontentloaded' });
  const toast = page.locator('.fw-toast-persistent');
  await toast.waitFor({ state: 'visible', timeout: 15000 });

  // Changing status text lives in an aria-live region; Cancel is a button.
  await expect(toast.locator('[role="status"][aria-live="polite"]')).toBeVisible();
  const cancel = toast.locator('button', { hasText: 'Cancel' });
  await expect(cancel).toBeVisible();
});

test('modal focus returns on Escape and retry controls are replaced not accumulated', async ({ page }) => {
  let attempt = 0;
  await mockFetchWebpage(page, route => {
    attempt++;
    return fulfillFetchWebpage(route, {
      status: 502,
      code: 'UPSTREAM_ERROR',
      error: 'Could not fetch the URL.',
    });
  });
  await page.route(ARTICLE_URL, route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<html><body>probe</body></html>',
  }));

  await page.goto('/', { waitUntil: 'networkidle' });
  await page.click('#btn-load-url');
  const dialog = page.locator('#load-modal');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog).toHaveAttribute('aria-labelledby', 'load-modal-title');
  await expect(page.locator('#load-url-input')).toBeFocused();

  // Escape closes and returns focus to the invoking control.
  await page.keyboard.press('Escape');
  await page.waitForSelector('#load-modal-overlay', { state: 'hidden' });
  await expect(page.locator('#btn-load-url')).toBeFocused();

  // Two failed attempts leave exactly one Retry control with clear text.
  await openLoadModal(page, ARTICLE_URL);
  await page.click('#load-modal-insert');
  await expect(page.locator('#load-url-status')).toContainText('could not be fetched', { timeout: 15000 });
  const retry = page.locator('.load-url-try-browser');
  await expect(retry).toHaveCount(1);
  await expect(retry).toHaveText('Retry');
  await retry.click();
  await expect(page.locator('#load-url-status')).toContainText('could not be fetched', { timeout: 15000 });
  await expect(retry).toHaveCount(1);
  expect(attempt).toBe(2);
});

/* --------------------------------------------------------------------------
   20. Conversion does not fetch page subresources; preview does it visibly
   -------------------------------------------------------------------------- */

test('conversion issues no subresource requests; preview renders the sanitized image', async ({ page }) => {
  const subresourceRequests = [];
  page.on('request', request => {
    if (request.url().startsWith('https://cdn.example.com/')) {
      subresourceRequests.push(request.url());
    }
  });
  await page.route('https://cdn.example.com/**', route => route.fulfill({
    status: 200,
    contentType: 'image/png',
    body: Buffer.from('89504e470d0a1a0a', 'hex'),
  }));

  const html = [
    '<!doctype html><html><head><title>Subresource Page</title></head><body>',
    '<main><article>',
    '<h1>Subresource Page</h1>',
    '<p>', 'Enough body text to satisfy the article heuristics. '.repeat(8), '</p>',
    '<img src="https://cdn.example.com/pic.png" alt="Pic">',
    '<iframe src="https://cdn.example.com/frame.html"></iframe>',
    '</article></main></body></html>',
  ].join('');
  await mockFetchWebpage(page, route => fulfillFetchWebpage(route, {
    body: html,
    sourceUrl: 'https://example.com/subresource-page',
  }));

  await page.goto('/example.com/subresource-page', { waitUntil: 'domcontentloaded' });
  await waitForEditorText(page, 'Subresource Page');

  // DOMParser conversion is inert: no image or iframe bytes were requested.
  expect(subresourceRequests).toEqual([]);

  // Switching to View renders the sanitized Markdown image on purpose.
  await page.click('#btn-preview');
  await expect.poll(() => subresourceRequests.length, { timeout: 15000 }).toBeGreaterThan(0);
  expect(subresourceRequests.every(u => u.startsWith('https://cdn.example.com/pic.png'))).toBe(true);
});
