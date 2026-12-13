#!/usr/bin/env node
/**
 * Capture the production extract service's responses for the regression corpus.
 *
 * This script is intentionally self-contained (no dependencies): it posts
 * each file as multipart form-data with server-to-server X-Api-Key auth
 * (EXTRACT_API_KEY env or --api-key), and writes the verbatim response body
 * plus status to test/fixtures/extract-golden. It is a migration fixture
 * generator, not part of the app runtime. The anonymous X-Mcp-Token path
 * was removed — there is no free browser credential anymore.
 */
import { access, readdir, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS_DIR = path.join(ROOT, 'test', 'fixtures', 'extract-corpus');
const GOLDEN_DIR = path.join(ROOT, 'test', 'fixtures', 'extract-golden');
const BASE = process.env.EXTRACT_BASE_URL || 'https://flatwrite.creds.im';
const TIMEOUT_MS = 30_000;
const RETRIES_AFTER_FIRST = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetries(label, url, options) {
  let lastError;
  for (let attempt = 0; attempt <= RETRIES_AFTER_FIRST; attempt += 1) {
    try {
      return await fetchWithTimeout(url, options);
    } catch (error) {
      lastError = error;
      if (attempt < RETRIES_AFTER_FIRST) {
        const waitMs = 1000 * (attempt + 1);
        console.warn(`${label}: attempt ${attempt + 1} failed (${error.message}); retrying in ${waitMs}ms`);
        await sleep(waitMs);
      }
    }
  }
  throw lastError;
}

const API_KEY = process.argv.includes('--api-key')
  ? process.argv[process.argv.indexOf('--api-key') + 1]
  : process.env.EXTRACT_API_KEY || '';

async function extractFile(filename, bytes) {
  // /v1/extract has its own per-IP budget. A 429 here is infrastructure
  // backpressure, not a conversion outcome — it must never be saved as a
  // golden fixture. Wait out the sliding window and retry the same file.
  for (let rateLimitRetries = 0; rateLimitRetries < 6; rateLimitRetries += 1) {
    const form = new FormData();
    form.append('file', new Blob([bytes]), filename);
    const response = await fetchWithRetries(filename, `${BASE}/v1/extract`, {
      method: 'POST',
      headers: {
        // No Origin header: X-Api-Key is server-to-server only by design.
        'X-Api-Key': API_KEY,
      },
      body: form,
    });
    const text = await response.text();
    if (response.status === 429) {
      console.warn(`[${filename}] extract rate limited; waiting 62s for the sliding window`);
      await sleep(62_000);
      continue;
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { file: filename, status: response.status, body };
  }
  throw new Error(`[${filename}] extract still rate limited after retries`);
}

async function main() {
  if (!API_KEY) {
    throw new Error('EXTRACT_API_KEY env var (or --api-key) is required — the anonymous token path was removed');
  }
  await mkdir(GOLDEN_DIR, { recursive: true });
  const files = (await readdir(CORPUS_DIR))
    .filter((name) => !name.startsWith('.'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No corpus files found in ${CORPUS_DIR}`);
  }

  const force = process.argv.includes('--force');
  const results = [];
  for (const filename of files) {
    // Use the complete corpus filename in the golden name. Plain stems are
    // not unique (pres.ppsx and pres.pptm), while this form always is.
    const outPath = path.join(GOLDEN_DIR, `${filename}.json`);
    if (!force) {
      try {
        await access(outPath);
        console.log(`${filename}: existing golden, skipped`);
        results.push({ file: filename, status: 'SKIPPED', markdownLength: '-' });
        continue;
      } catch { /* no existing golden */ }
    }
    const bytes = await readFile(path.join(CORPUS_DIR, filename));
    process.stdout.write(`${filename}: `);
    try {
      const result = await extractFile(filename, bytes);
      await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
      const markdownLength = result.body && typeof result.body.markdown === 'string'
        ? result.body.markdown.length
        : '-';
      console.log(`HTTP ${result.status}, markdown ${markdownLength}`);
      results.push({ file: filename, status: result.status, markdownLength });
    } catch (error) {
      console.log(`capture failed: ${error.message}`);
      results.push({ file: filename, status: 'FETCH_FAILED', markdownLength: '-', error: error.message });
    }
  }

  console.log('\nSummary:');
  for (const row of results) {
    console.log(`${row.file}\t${row.status}\t${row.markdownLength}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
