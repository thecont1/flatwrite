import { describe, test, expect, beforeEach, afterEach } from "bun:test";
const dns = require("dns");

const {
  fetchPublicUrl,
  httpError,
  readBodyWithAdmission,
  validatePublicUrl,
} = require("../core/public-url-fetch.js");

function streamBody(chunks) {
  const encoded = chunks.map((chunk) => typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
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

function mockResponse({ status = 200, headers = {}, chunks = ["ok"] } = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(name) { const v = normalized[String(name).toLowerCase()]; return v === undefined ? null : v; } },
    body: streamBody(chunks),
  };
}

const REAL_DNS_LOOKUP = dns.promises.lookup;
const REAL_DNS_RESOLVE4 = dns.promises.resolve4;
const REAL_DNS_RESOLVE6 = dns.promises.resolve6;
const REAL_FETCH = global.fetch;

beforeEach(() => {
  dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
});

afterEach(() => {
  global.fetch = REAL_FETCH;
  dns.promises.lookup = REAL_DNS_LOOKUP;
  dns.promises.resolve4 = REAL_DNS_RESOLVE4;
  dns.promises.resolve6 = REAL_DNS_RESOLVE6;
});

describe("core/public-url-fetch validation", () => {
  test("rejectUserinfo rejects credentials on the initial URL", async () => {
    const result = await validatePublicUrl("https://user:pass@example.com/x", { rejectUserinfo: true });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("invalid_url");
    expect(result.error).toContain("credentials");
  });

  test("document-default validation still permits userinfo", async () => {
    const result = await validatePublicUrl("https://user:pass@example.com/x");
    expect(result.ok).toBe(true);
  });

  test("stripFragment removes the fragment before validation", async () => {
    const result = await validatePublicUrl("https://example.com/x#section", { stripFragment: true });
    expect(result.ok).toBe(true);
    expect(result.url.hash).toBe("");
    expect(result.url.href).toBe("https://example.com/x");
  });

  test("private literal and DNS answers carry stable reasons", async () => {
    const literal = await validatePublicUrl("http://127.0.0.1/x");
    expect(literal.ok).toBe(false);
    expect(literal.reason).toBe("private_target");

    dns.promises.lookup = async () => [{ address: "10.0.0.8", family: 4 }];
    const resolved = await validatePublicUrl("https://private.example/x");
    expect(resolved.ok).toBe(false);
    expect(resolved.reason).toBe("private_target");
  });

  test("DNS failure uses the caller-supplied reason", async () => {
    dns.promises.lookup = async () => { throw new Error("NXDOMAIN"); };
    const result = await validatePublicUrl("https://missing.example/x", { dnsFailureReason: "upstream_error" });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("upstream_error");
  });
});

describe("core/public-url-fetch body admission", () => {
  test("readBodyWithAdmission classifies a bounded prefix and preserves the full body", async () => {
    const upstream = mockResponse({ chunks: ["<!doctype html>", "<html><body>rest</body></html>"] });
    const result = await readBodyWithAdmission(upstream, {
      maxBytes: 1024,
      prefixBytes: 15,
      onPrefix: async (prefix) => {
        expect(prefix.toString()).toBe("<!doctype html>");
        return { kind: "html" };
      },
    });
    expect(result.kind).toBe("html");
    expect(result.body.toString()).toBe("<!doctype html><html><body>rest</body></html>");
  });

  test("readBodyWithAdmission enforces the byte cap", async () => {
    const upstream = mockResponse({ chunks: ["x".repeat(20)] });
    await expect(readBodyWithAdmission(upstream, {
      maxBytes: 10,
      onPrefix: async () => ({ kind: "html" }),
    })).rejects.toMatchObject({ status: 413, code: "TOO_LARGE" });
  });
});

describe("core/public-url-fetch redirect handling", () => {
  test("fetchPublicUrl revalidates redirects through the supplied validator", async () => {
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      if (calls.length === 1) {
        return mockResponse({ status: 302, headers: { location: "/final" }, chunks: [] });
      }
      return mockResponse({ chunks: ["done"] });
    };
    const initial = await validatePublicUrl("https://example.com/start");
    const result = await fetchPublicUrl(initial, {
      maxBytes: 1024,
      validateUrl: async (urlString) => {
        calls.push("validate:" + urlString);
        return validatePublicUrl(urlString);
      },
    });
    expect(result.redirectCount).toBe(1);
    expect(result.finalUrl).toBe("https://example.com/final");
    expect(result.body.toString()).toBe("done");
    expect(calls).toContain("validate:https://example.com/final");
  });

  test("fetchPublicUrl maps validation failures through validationError", async () => {
    global.fetch = async () => mockResponse({ status: 302, headers: { location: "http://127.0.0.1/x" }, chunks: [] });
    const initial = await validatePublicUrl("https://example.com/start");
    await expect(fetchPublicUrl(initial, {
      maxBytes: 1024,
      validationError: (validated) => httpError(400, validated.error, "PRIVATE_TARGET"),
    })).rejects.toMatchObject({ status: 400, code: "PRIVATE_TARGET" });
  });
});
