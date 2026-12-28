import { describe, test, expect, beforeEach, afterEach } from "bun:test";
const dns = require("dns");

const MAX_WEBPAGE_BYTES = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_TEST_MS = 20_000;

let ipCounter = 1;
function nextIp() {
  ipCounter = (ipCounter + 1) % 250;
  return "203.0.113." + ipCounter;
}

function mockReq({ method = "POST", headers = {}, body = null, ip, host } = {}) {
  const bodyStr = body === null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  const req = new (require("events").EventEmitter)();
  req.method = method;
  req.headers = Object.assign({}, headers);
  if (host) req.headers.host = host;
  req.socket = { remoteAddress: ip || nextIp() };
  req.destroy = () => {};
  process.nextTick(() => {
    if (bodyStr) req.emit("data", bodyStr);
    req.emit("end");
  });
  return req;
}

function mockManualReq({ method = "POST", headers = {}, ip, host } = {}) {
  const req = new (require("events").EventEmitter)();
  req.method = method;
  req.headers = Object.assign({}, headers);
  if (host) req.headers.host = host;
  req.socket = { remoteAddress: ip || nextIp() };
  req.destroy = () => {};
  return req;
}

function mockRes() {
  const emitter = new (require("events").EventEmitter)();
  const res = { _status: 200, _headers: {}, _rawBody: null, _body: null, writableFinished: false, writableEnded: false };
  res.on = emitter.on.bind(emitter);
  res.off = emitter.off.bind(emitter);
  res.removeListener = emitter.removeListener.bind(emitter);
  res.listenerCount = emitter.listenerCount.bind(emitter);
  res.emit = emitter.emit.bind(emitter);
  res.setHeader = (k, v) => { res._headers[k] = v; };
  res.end = (d) => {
    res._rawBody = d;
    res.writableEnded = true;
    res.writableFinished = true;
    if (typeof d === "string") {
      try { res._body = JSON.parse(d); } catch { res._body = d; }
    } else {
      res._body = d;
    }
    return res;
  };
  Object.defineProperty(res, "statusCode", {
    set(v) { res._status = v; },
    get() { return res._status; },
  });
  return res;
}

function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  return new TextEncoder().encode(String(input));
}

function streamBody(chunks) {
  const encoded = chunks.map(bytesOf);
  let index = 0;
  let cancelled = false;
  return {
    cancelled: () => cancelled,
    cancel() { cancelled = true; return Promise.resolve(); },
    getReader() {
      return {
        read() {
          if (cancelled || index >= encoded.length) return Promise.resolve({ done: true, value: undefined });
          return Promise.resolve({ done: false, value: encoded[index++] });
        },
        cancel() { cancelled = true; return Promise.resolve(); },
      };
    },
  };
}

function mockResponse({ status = 200, headers = {}, body = "", chunks = null } = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(name) { const v = normalized[String(name).toLowerCase()]; return v === undefined ? null : v; } },
    body: chunks === null && body === null ? null : streamBody(chunks || [body]),
  };
}

function webpageResponse(overrides = {}) {
  return mockResponse({
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: "<!doctype html><html><body><article><h1>Hello</h1><p>Enough article text for the fixture.</p></article></body></html>",
    ...overrides,
  });
}

function mockFetchHandler(fn) { global.fetch = fn; }
function mockSimpleFetch(overrides = {}) {
  const calls = [];
  mockFetchHandler(async (url, opts) => {
    calls.push({ url: String(url), opts });
    return webpageResponse(overrides);
  });
  return calls;
}

function mockPublicDns() {
  dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
}

const REAL_FETCH = global.fetch;
const REAL_DNS_LOOKUP = dns.promises.lookup;
const REAL_DNS_RESOLVE4 = dns.promises.resolve4;
const REAL_DNS_RESOLVE6 = dns.promises.resolve6;
const REAL_WEBPAGE_ENV = process.env.WEBPAGE_IMPORT_ENABLED;

mockPublicDns();
const handler = require("../api/fetch-webpage.js");

async function invoke(body, options = {}) {
  const req = mockReq({ body, method: options.method || "POST", ip: options.ip, headers: options.headers || {}, host: options.host });
  const res = mockRes();
  await handler(req, res);
  return res;
}

beforeEach(() => {
  mockPublicDns();
  delete process.env.WEBPAGE_IMPORT_ENABLED;
});

afterEach(() => {
  global.fetch = REAL_FETCH;
  dns.promises.lookup = REAL_DNS_LOOKUP;
  dns.promises.resolve4 = REAL_DNS_RESOLVE4;
  dns.promises.resolve6 = REAL_DNS_RESOLVE6;
  if (REAL_WEBPAGE_ENV === undefined) delete process.env.WEBPAGE_IMPORT_ENABLED;
  else process.env.WEBPAGE_IMPORT_ENABLED = REAL_WEBPAGE_ENV;
});

describe("api/fetch-webpage.js", () => {
  test("HTML success returns bytes with provenance and admission headers", async () => {
    const calls = mockSimpleFetch();
    const res = await invoke({ url: "https://example.com/article#frag" });
    expect(res._status).toBe(200);
    expect(res._headers["Content-Type"]).toBe("application/octet-stream");
    expect(res._headers["X-Flatwrite-Source-Url"]).toBe("https://example.com/article");
    expect(res._headers["X-Flatwrite-Source-Content-Type"]).toBe("text/html; charset=utf-8");
    expect(res._headers["X-Flatwrite-Upstream-Status"]).toBe("200");
    expect(res._headers["X-Flatwrite-Webpage-Kind"]).toBe("html");
    expect(res._headers["X-Flatwrite-Redirect-Count"]).toBe("0");
    expect(res._headers["Cache-Control"]).toBe("no-store");
    expect(res._headers["X-RateLimit-Limit"]).toBe("20");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://example.com/article");
    expect(calls[0].opts.redirect).toBe("manual");
    expect(calls[0].opts.headers.Accept).toContain("text/markdown");
    expect(calls[0].opts.headers["User-Agent"]).toBe("FlatWrite/1.0 (webpage importer)");
  });

  test("markdown content type passes through as markdown kind", async () => {
    mockSimpleFetch({ headers: { "content-type": "text/markdown; charset=utf-8" }, body: "# Native\n\nBody" });
    const res = await invoke({ url: "https://example.com/doc.md" });
    expect(res._status).toBe(200);
    expect(res._headers["X-Flatwrite-Webpage-Kind"]).toBe("markdown");
    expect(Buffer.from(res._rawBody).toString()).toBe("# Native\n\nBody");
  });

  test("text/plain is admitted as markdown after the body sniff", async () => {
    mockSimpleFetch({ headers: { "content-type": "text/plain; charset=utf-8" }, body: "plain text body" });
    const ok = await invoke({ url: "https://example.com/notes.txt" });
    expect(ok._status).toBe(200);
    expect(ok._headers["X-Flatwrite-Webpage-Kind"]).toBe("markdown");

    // Extensionless text/plain (e.g. docs hosts that content-negotiate
    // Markdown) is still admitted — prose is valid Markdown.
    const extensionless = await invoke({ url: "https://example.com/notes" });
    expect(extensionless._status).toBe(200);
    expect(extensionless._headers["X-Flatwrite-Webpage-Kind"]).toBe("markdown");
  });

  test("text/plain mislabeled HTML still resolves to the html kind", async () => {
    mockSimpleFetch({ headers: { "content-type": "text/plain; charset=utf-8" }, body: "<!doctype html><html><body>hi</body></html>" });
    const res = await invoke({ url: "https://example.com/page" });
    expect(res._status).toBe(200);
    expect(res._headers["X-Flatwrite-Webpage-Kind"]).toBe("html");
  });

  test("generic content types sniff HTML but reject non-HTML", async () => {
    mockSimpleFetch({ headers: { "content-type": "application/octet-stream" }, body: "  <!doctype html><html></html>" });
    const html = await invoke({ url: "https://example.com/shell" });
    expect(html._status).toBe(200);
    expect(html._headers["X-Flatwrite-Webpage-Kind"]).toBe("html");

    mockSimpleFetch({ headers: { "content-type": "application/octet-stream" }, body: "plain bytes" });
    const bad = await invoke({ url: "https://example.com/blob" });
    expect(bad._status).toBe(415);
    expect(bad._body.code).toBe("UNSUPPORTED_CONTENT");
  });

  test("declared unsupported content type is rejected before body consumption", async () => {
    let bodyRead = false;
    mockFetchHandler(async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => name.toLowerCase() === "content-type" ? "image/png" : null },
      body: { getReader: () => { bodyRead = true; return { read: async () => ({ done: true }) }; } },
    }));
    const res = await invoke({ url: "https://example.com/image.png" });
    expect(res._status).toBe(415);
    expect(res._body.code).toBe("UNSUPPORTED_CONTENT");
    expect(bodyRead).toBe(false);
  });

  test("relative redirect is followed and final metadata is emitted", async () => {
    const calls = [];
    mockFetchHandler(async (url) => {
      calls.push(String(url));
      if (calls.length === 1) return mockResponse({ status: 302, headers: { location: "/final" }, chunks: [] });
      return webpageResponse({ headers: { "content-type": "text/html" } });
    });
    const res = await invoke({ url: "https://example.com/start" });
    expect(res._status).toBe(200);
    expect(calls).toEqual(["https://example.com/start", "https://example.com/final"]);
    expect(res._headers["X-Flatwrite-Source-Url"]).toBe("https://example.com/final");
    expect(res._headers["X-Flatwrite-Redirect-Count"]).toBe("1");
  });

  test("redirect to a private target is rejected", async () => {
    const calls = [];
    mockFetchHandler(async (url) => {
      calls.push(String(url));
      return mockResponse({ status: 302, headers: { location: "http://127.0.0.1/admin" }, chunks: [] });
    });
    const res = await invoke({ url: "https://example.com/start" });
    expect(res._status).toBe(400);
    expect(res._body.code).toBe("PRIVATE_TARGET");
    expect(calls).toEqual(["https://example.com/start"]);
  });

  test("URL userinfo is rejected on the initial target and redirects", async () => {
    const direct = await invoke({ url: "https://user:pass@example.com/x" });
    expect(direct._status).toBe(400);
    expect(direct._body.code).toBe("INVALID_URL");

    mockFetchHandler(async () => mockResponse({ status: 302, headers: { location: "https://user:pass@example.com/x" }, chunks: [] }));
    const redirected = await invoke({ url: "https://example.com/start" });
    expect(redirected._status).toBe(400);
    expect(redirected._body.code).toBe("INVALID_URL");
  });

  test("FlatWrite hosts are rejected as self targets", async () => {
    for (const url of ["https://flatwrite.md/x", "https://www.flatwrite.md/x", "https://app.flatwrite.md/x"]) {
      const res = await invoke({ url });
      expect(res._status).toBe(400);
      expect(res._body.code).toBe("SELF_TARGET");
    }
  });

  test("the current deployment host is rejected as a self target", async () => {
    mockSimpleFetch();
    const res = await invoke({ url: "https://preview.example.com/article" }, { host: "preview.example.com" });
    expect(res._status).toBe(400);
    expect(res._body.code).toBe("SELF_TARGET");
  });

  test("private and localhost targets map to PRIVATE_TARGET", async () => {
    for (const url of ["http://localhost/x", "http://127.0.0.1/x", "http://10.0.0.1/x"]) {
      const res = await invoke({ url });
      expect(res._status).toBe(400);
      expect(res._body.code).toBe("PRIVATE_TARGET");
    }
  });

  test("unsupported upstream statuses do not leak bodies", async () => {
    mockSimpleFetch({ status: 500, headers: { "content-type": "text/html" }, body: "<html>secret</html>" });
    const res = await invoke({ url: "https://example.com/page" });
    expect(res._status).toBe(502);
    expect(res._body.code).toBe("UPSTREAM_ERROR");
    expect(JSON.stringify(res._body)).not.toContain("secret");

    mockSimpleFetch({ status: 404, body: "missing" });
    const notFound = await invoke({ url: "https://example.com/missing" });
    expect(notFound._status).toBe(404);
    expect(notFound._body.code).toBe("UPSTREAM_ERROR");
  });

  test("empty upstream body is an upstream error", async () => {
    mockSimpleFetch({ body: "" });
    const res = await invoke({ url: "https://example.com/empty" });
    expect(res._status).toBe(502);
    expect(res._body.code).toBe("UPSTREAM_ERROR");
  });

  test("declared and streamed size caps map to TOO_LARGE", async () => {
    mockSimpleFetch({ headers: { "content-type": "text/html", "content-length": String(MAX_WEBPAGE_BYTES + 1) }, body: "x" });
    const declared = await invoke({ url: "https://example.com/large" });
    expect(declared._status).toBe(413);
    expect(declared._body.code).toBe("TOO_LARGE");

    const oversized = new Uint8Array(MAX_WEBPAGE_BYTES + 1);
    mockSimpleFetch({ headers: { "content-type": "text/html" }, chunks: [oversized] });
    const streamed = await invoke({ url: "https://example.com/large2" });
    expect(streamed._status).toBe(413);
    expect(streamed._body.code).toBe("TOO_LARGE");
  });

  test("timeout maps to TIMEOUT", async () => {
    mockFetchHandler(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
    const res = await invoke({ url: "https://example.com/slow" });
    expect(res._status).toBe(504);
    expect(res._body.code).toBe("TIMEOUT");
  });

  test("method, JSON, URL, and request-size validation use stable codes", async () => {
    const get = await invoke(null, { method: "GET" });
    expect(get._status).toBe(405);
    expect(get._body.code).toBe("METHOD_NOT_ALLOWED");
    expect(get.listenerCount("close")).toBe(0);

    const badJson = await invoke("not json");
    expect(badJson._status).toBe(400);
    expect(badJson._body.code).toBe("INVALID_REQUEST");

    const missing = await invoke({});
    expect(missing._status).toBe(400);
    expect(missing._body.code).toBe("INVALID_REQUEST");

    const invalid = await invoke({ url: "not a url" });
    expect(invalid._status).toBe(400);
    expect(invalid._body.code).toBe("INVALID_URL");

    const tooLong = await invoke({ url: "https://example.com/" + "x".repeat(4096) });
    expect(tooLong._status).toBe(400);
    expect(tooLong._body.code).toBe("INVALID_URL");

    const bigBody = await invoke({ url: "https://example.com/" + "x".repeat(9 * 1024) });
    expect(bigBody._status).toBe(413);
    expect(bigBody._body.code).toBe("PAYLOAD_TOO_LARGE");
  });

  test("rate limit returns RATE_LIMITED with retryAfter", async () => {
    mockSimpleFetch();
    const ip = "198.51.100.77";
    let last;
    for (let i = 0; i < 21; i++) last = await invoke({ url: "https://example.com/page" }, { ip });
    expect(last._status).toBe(429);
    expect(last._body.code).toBe("RATE_LIMITED");
    expect(typeof last._body.retryAfter).toBe("number");
    expect(last._headers["Retry-After"]).toBe(String(last._body.retryAfter));
  });


  test("initial DNS validation counts toward the overall upstream deadline", async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    dns.promises.lookup = async () => {
      now += UPSTREAM_TIMEOUT_TEST_MS + 1;
      return [{ address: "93.184.216.34", family: 4 }];
    };
    let fetchCalled = false;
    mockFetchHandler(async () => {
      fetchCalled = true;
      return webpageResponse();
    });
    try {
      const res = await invoke({ url: "https://example.com/slow-dns" });
      expect(res._status).toBe(504);
      expect(res._body.code).toBe("TIMEOUT");
      expect(fetchCalled).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  test("response close during initial validation aborts before the upstream fetch", async () => {
    dns.promises.lookup = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [{ address: "93.184.216.34", family: 4 }];
    };
    const signals = [];
    mockFetchHandler(async (url, opts) => {
      signals.push(opts && opts.signal && opts.signal.aborted);
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const req = mockReq({ body: { url: "https://example.com/closed-early" } });
    const res = mockRes();
    const pending = handler(req, res);
    setTimeout(() => res.emit("close"), 5);
    await pending;
    expect(res.listenerCount("close")).toBe(0);
    if (signals.length) expect(signals[0]).toBe(true);
    expect(res._status).toBe(504);
  });

  test("response close during request-body reading aborts before validation finishes", async () => {
    const signals = [];
    mockFetchHandler(async (url, opts) => {
      signals.push(opts && opts.signal && opts.signal.aborted);
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const req = mockManualReq();
    const res = mockRes();
    const pending = handler(req, res);
    res.emit("close");
    req.emit("data", JSON.stringify({ url: "https://example.com/closed-during-body" }));
    req.emit("end");
    await pending;
    expect(res.listenerCount("close")).toBe(0);
    if (signals.length) expect(signals[0]).toBe(true);
    expect(res._status).toBe(504);
  });

  test("request close caused by body completion does not abort a normal import", async () => {
    mockSimpleFetch();
    const req = mockManualReq();
    const res = mockRes();
    process.nextTick(() => {
      req.emit("data", JSON.stringify({ url: "https://example.com/article" }));
      req.emit("end");
      req.emit("close");
    });
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._headers["X-Flatwrite-Source-Url"]).toBe("https://example.com/article");
  });

  test("WEBPAGE_IMPORT_ENABLED kill switch returns DISABLED", async () => {
    process.env.WEBPAGE_IMPORT_ENABLED = "0";
    const res = await invoke({ url: "https://example.com/page" });
    expect(res._status).toBe(503);
    expect(res._body.code).toBe("DISABLED");
    expect(res._headers["Cache-Control"]).toBe("no-store");
  });
});
