// creds-integration.mjs — SPEC-3 item E7 cross-worker integration check.
//
// Boots the real creds.im metering stack locally:
//
//   creds-billing      wrangler dev --local   (wallet + BillingRPC + D1)
//   flatwrite-render   wrangler dev --local   (BILLING binding → creds-billing)
//   flatwrite-assist   wrangler dev --local   (OpenRouter stubbed via OPENROUTER_BASE_URL)
//   flatwrite-deliver  wrangler dev --local   (DO + R2 local emulation)
//
// plus two loopback stubs: the canonical /api/render upstream the render
// worker HMAC-signs to (UPSTREAM_RENDER_URL) and the OpenRouter API
// (OPENROUTER_BASE_URL). The service bindings resolve through wrangler's local
// dev registry by worker name — no shared config needed.
//
// Accounts are seeded straight into creds-billing's local D1 and funded
// through the real signed Stripe webhook route (no test-only backdoors).
// FREE_MONTHLY_MICROS is pinned to 100 so the free-first split and the
// 402 path are both observable in one run.
//
// Assertions (SPEC-3 E7):
//   1. render with a funded creds_live_ key → 200 and exactly 500 micros
//      charged on the shared wallet (free-first).
//   2. render with an unfunded creds_live_ key → 402 insufficient_credits.
//   3. render with a bogus creds_live_ key → 401 unauthorized.
//   4. the removed X-Mcp-Token path stays removed: /v1/render/token → 404
//      and a forged X-Mcp-Token header → 401 with no spend.
//   5. assist with the funded key → 200 and the min-1000-micros commit.
//   6. deliver open/status with the funded key → 200 (identify path).

import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))) + '/';
const BILLING_DIR = process.env.CREDS_BILLING_DIR || '/Users/home/DEV/websites/creds-billing';
const LOG_DIR = join(ROOT, '.logs');

const WRANGLER = join(ROOT, 'node_modules/.bin/wrangler');
const BILLING_WRANGLER = join(BILLING_DIR, 'node_modules/.bin/wrangler');

const PORT_BILLING = 8931;
const PORT_RENDER = 8932;
const PORT_ASSIST = 8933;
const PORT_DELIVER = 8934;
const PORT_RENDER_STUB = 8935;
const PORT_LLM_STUB = 8936;

const BASE_BILLING = `http://localhost:${PORT_BILLING}`;
const BASE_RENDER = `http://localhost:${PORT_RENDER}`;
const BASE_ASSIST = `http://localhost:${PORT_ASSIST}`;
const BASE_DELIVER = `http://localhost:${PORT_DELIVER}`;
const BASE_RENDER_STUB = `http://localhost:${PORT_RENDER_STUB}`;
const BASE_LLM_STUB = `http://localhost:${PORT_LLM_STUB}`;

const FREE_MONTHLY_MICROS = 100; // < 500 so unfunded accounts 402 immediately
const API_KEY = 'it-flatwrite-api-key';
const INTERNAL_RENDER_KEY = 'it-internal-render-key';
const OPENROUTER_API_KEY = 'it-openrouter-api-key';
const DOWNLOAD_TOKEN_SECRET = 'it-download-secret';

let failures = 0;
const rows = [];
const logLines = [];
function row(name, pass, detail = '') {
    rows.push({ name, pass, detail });
    const line = `${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`;
    console.log(line);
    logLines.push(line);
    if (!pass) failures++;
}
function info(line) {
    console.log(line);
    logLines.push(line);
}

// ------------------------------------------------------------- utilities --

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
function credsKey() {
    const buf = new Uint8Array(64);
    crypto.getRandomValues(buf);
    let secret = '';
    for (const b of buf) {
        if (b >= 248) continue;
        secret += BASE62[b % 62];
        if (secret.length === 32) break;
    }
    while (secret.length < 32) secret += BASE62[crypto.getRandomValues(new Uint8Array(1))[0] % 62];
    return `creds_live_${secret}`;
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function billingD1(args) {
    const res = spawnSync(BILLING_WRANGLER, ['d1', 'execute', 'creds-billing', '--local', ...args], {
        cwd: BILLING_DIR, encoding: 'utf8',
    });
    if (res.status !== 0) throw new Error(`creds-billing d1 execute failed: ${res.stdout}\n${res.stderr}`);
    return res.stdout;
}

function devVars() {
    const file = join(BILLING_DIR, '.dev.vars');
    const out = {};
    if (!existsSync(file)) return out;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
    return out;
}

async function portFree(port) {
    try {
        await fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(600) });
        return false;
    } catch { return true; }
}

function startWrangler(cwd, configPath, port, vars, wrangler = WRANGLER) {
    // --inspector-port 0: each dev server gets a random inspector port —
    // the default 9229 collides when several wrangler dev run at once.
    const args = ['dev', '--local', '--config', configPath, '--port', String(port), '--inspector-port', '0'];
    for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
    const child = spawn(wrangler, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    return child;
}

async function waitReady(child, probe, timeoutMs = 120000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (child.exitCode !== null) throw new Error(`wrangler exited early (code ${child.exitCode})\n${child.log.slice(-2000)}`);
        try {
            const r = await probe();
            if (r) return;
        } catch { }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`wrangler dev did not become ready in time\n${child.log.slice(-2000)}`);
}

function stopChild(child) {
    return new Promise((res) => {
        if (!child || child.exitCode !== null || child.killed) return res();
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } res(); }, 8000);
        child.once('exit', () => { clearTimeout(t); res(); });
        try { child.kill('SIGTERM'); } catch { res(); }
    });
}

async function req(method, url, { key, body, raw, headers = {} } = {}) {
    const h = { ...headers };
    if (key) h.authorization = `Bearer ${key}`;
    let payload;
    if (raw !== undefined) {
        payload = raw;
    } else if (body !== undefined) {
        h['content-type'] = 'application/json';
        payload = JSON.stringify(body);
    }
    // One deadline covers headers AND body: a hung resp.json() must
    // fail the run, not stall it — and a timeout must propagate, not
    // be swallowed by the JSON parse catch below.
    const signal = AbortSignal.timeout(30000);
    const resp = await fetch(url, { method, headers: h, body: payload, signal });
    let json = null;
    try {
        json = await resp.json();
    } catch (e) {
        if (signal.aborted) throw e;
    }
    return { status: resp.status, json, headers: resp.headers };
}

// Stripe webhook signature: t=<unix>,v1=<hex hmac-sha256(secret, `${t}.${body}`)>
function stripeSignature(secret, rawBody, timestampSec) {
    const t = timestampSec || Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    return `t=${t},v1=${v1}`;
}

// ------------------------------------------------------------- stubs ------

// The canonical /api/render upstream: the render worker HMAC-signs to it.
// The stub only needs to answer 200 JSON — it does not verify the HMAC
// (that is the real flatwrite.md Worker's job, exercised in unit tests).
function startRenderStub() {
    const server = createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'POST' && req.url === '/api/render') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ head: '<style>stub</style>', body: '<main>stub render</main>' }));
                return;
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'stub: not found' }));
        });
    });
    return new Promise((resolve) => server.listen(PORT_RENDER_STUB, '127.0.0.1', () => resolve(server)));
}

// The OpenRouter API stub: a single /chat/completions endpoint,
// shaped exactly as workers/flatwrite-assist/src/llm.js consumes it.
function startLlmStub() {
    const server = createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const path = new URL(req.url, 'http://stub').pathname;
            const send = (obj) => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            if (path.endsWith('/chat/completions')) {
                return send({
                    model: 'llm-stub',
                    choices: [{ message: { content: 'integration rewritten markdown' } }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                });
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: `stub: unexpected ${path}` }));
        });
    });
    return new Promise((resolve) => server.listen(PORT_LLM_STUB, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------- seeding ----

async function seedAccount(tag) {
    const accountId = `acct_integration_${tag}_${randomUUID().slice(0, 8)}`;
    const keyId = `key_integration_${tag}_${randomUUID().slice(0, 8)}`;
    const plaintext = credsKey();
    const keyHash = await sha256Hex(plaintext);
    const displayPrefix = `creds_live_${plaintext.slice('creds_live_'.length, 'creds_live_'.length + 8)}`;
    const now = new Date().toISOString();
    billingD1(['--command',
        `INSERT INTO accounts (id, email, status, billing_mode, created_at) VALUES ('${accountId}', 'integration-${tag}@example.com', 'active', 'prepaid', '${now}');` +
        `INSERT INTO api_keys (id, account_id, key_hash, display_prefix, name, created_at) VALUES ('${keyId}', '${accountId}', '${keyHash}', '${displayPrefix}', 'creds-integration', '${now}');`,
    ]);
    return { accountId, keyId, plaintext, displayPrefix };
}

// --------------------------------------------------------------- main ----

async function main() {
    if (!existsSync(WRANGLER)) throw new Error(`flatwrite wrangler not found at ${WRANGLER}`);
    if (!existsSync(BILLING_WRANGLER)) throw new Error(`creds-billing wrangler not found at ${BILLING_WRANGLER}`);
    const vars = devVars();
    if (!vars.STRIPE_WEBHOOK_SECRET) {
        throw new Error('STRIPE_WEBHOOK_SECRET missing from creds-billing/.dev.vars — cannot sign the funding webhook');
    }

    for (const port of [PORT_BILLING, PORT_RENDER, PORT_ASSIST, PORT_DELIVER, PORT_RENDER_STUB, PORT_LLM_STUB]) {
        if (!(await portFree(port))) throw new Error(`port ${port} already in use`);
    }

    const renderStub = await startRenderStub();
    const llmStub = await startLlmStub();
    info('stubs up: /api/render upstream + OpenRouter API (loopback only)');

    info('== creds-billing local D1: migrate + seed ==');
    billingD1(['--file', 'migrations/0001_init.sql']);
    const funded = await seedAccount('funded');
    const broke = await seedAccount('broke');
    info(`seeded funded account ${funded.accountId} key ${funded.displayPrefix}…`);
    info(`seeded unfunded account ${broke.accountId} key ${broke.displayPrefix}…`);

    const children = [];
    try {
        info('== boot creds-billing wrangler dev --local ==');
        const childBilling = startWrangler(BILLING_DIR, 'wrangler.jsonc', PORT_BILLING,
            { FREE_MONTHLY_MICROS: String(FREE_MONTHLY_MICROS) }, BILLING_WRANGLER);
        children.push(['creds-billing', childBilling]);
        await waitReady(childBilling, async () => {
            const r = await fetch(`${BASE_BILLING}/health`, { signal: AbortSignal.timeout(1000) });
            return r.ok;
        });
        info('creds-billing healthy');

        info('== fund funded account via locally signed Stripe webhook ==');
        const sessionId = `cs_test_integration_${randomUUID().slice(0, 8)}`;
        const event = {
            id: `evt_integration_${randomUUID().slice(0, 8)}`,
            object: 'event',
            type: 'checkout.session.completed',
            created: Math.floor(Date.now() / 1000),
            data: {
                object: {
                    id: sessionId,
                    object: 'checkout.session',
                    payment_status: 'paid',
                    currency: 'usd',
                    amount_total: 500, // starter pack = $5 -> 5,000,000 micros
                    customer: `cus_integration_${randomUUID().slice(0, 8)}`,
                    customer_details: { email: 'integration-funded@example.com' },
                    payment_intent: `pi_integration_${randomUUID().slice(0, 8)}`,
                    metadata: {
                        pack_id: 'starter',
                        account_id: funded.accountId,
                        flow: 'account',
                    },
                },
            },
        };
        const rawBody = JSON.stringify(event);
        const fund = await req('POST', `${BASE_BILLING}/v1/webhooks/stripe`, {
            raw: rawBody,
            headers: {
                'content-type': 'application/json',
                'Stripe-Signature': stripeSignature(vars.STRIPE_WEBHOOK_SECRET, rawBody),
            },
        });
        row('stripe webhook funds wallet', fund.status === 200 && fund.json && fund.json.handled === true,
            `status=${fund.status} ${JSON.stringify(fund.json).slice(0, 200)}`);

        info('== boot flatwrite-render / flatwrite-assist / flatwrite-deliver ==');
        const childRender = startWrangler(join(ROOT, 'workers/flatwrite-render'), 'wrangler.toml', PORT_RENDER, {
            API_KEY,
            INTERNAL_RENDER_KEY,
            UPSTREAM_RENDER_URL: `${BASE_RENDER_STUB}/api/render`,
        });
        children.push(['flatwrite-render', childRender]);
        const childAssist = startWrangler(join(ROOT, 'workers/flatwrite-assist'), 'wrangler.toml', PORT_ASSIST, {
            API_KEY,
            OPENROUTER_API_KEY,
            OPENROUTER_BASE_URL: `${BASE_LLM_STUB}/v1`,
        });
        children.push(['flatwrite-assist', childAssist]);
        const childDeliver = startWrangler(join(ROOT, 'workers/flatwrite-deliver'), 'wrangler.toml', PORT_DELIVER, {
            API_KEY,
            DOWNLOAD_TOKEN_SECRET,
        });
        children.push(['flatwrite-deliver', childDeliver]);

        // flatwrite-render has no /health route; any HTTP answer means up.
        await waitReady(childRender, async () => {
            try {
                const r = await fetch(`${BASE_RENDER}/v1/render`, { method: 'GET', signal: AbortSignal.timeout(1000) });
                return r.status === 405;
            } catch { return false; }
        });
        info('flatwrite-render healthy');
        await waitReady(childAssist, async () => {
            const r = await fetch(`${BASE_ASSIST}/v1/assist/health`, { signal: AbortSignal.timeout(1000) });
            return r.ok;
        });
        info('flatwrite-assist healthy');
        await waitReady(childDeliver, async () => {
            const r = await fetch(`${BASE_DELIVER}/health`, { signal: AbortSignal.timeout(1000) });
            return r.ok;
        });
        info('flatwrite-deliver healthy');

        // Give the dev-registry service bindings a moment to connect.
        await new Promise((r) => setTimeout(r, 2000));

        const renderBody = { markdown: '# Integration check\n\nRendered through the shared wallet.\n' };

        info('== 1. funded creds key: POST /v1/render → 200 ==');
        const okRender = await req('POST', `${BASE_RENDER}/v1/render`, { key: funded.plaintext, body: renderBody });
        row('funded creds_live_ key renders → 200', okRender.status === 200,
            `status=${okRender.status} body=${JSON.stringify(okRender.json).slice(0, 200)}`);

        info('== wallet spend assertion (expect exactly 500 micros, free-first) ==');
        const usage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
        const spends = (usage.json && usage.json.spends) || [];
        const flatwriteSpends = spends.filter((s) => s.service === 'flatwrite');
        const renderSpend = flatwriteSpends.find((s) => s.op === 'render');
        row('usage endpoint reachable', usage.status === 200, `status=${usage.status}`);
        row('exactly one flatwrite render spend of 500 micros',
            flatwriteSpends.filter((s) => s.op === 'render').length === 1 && renderSpend && renderSpend.amountMicros === 500,
            JSON.stringify(flatwriteSpends).slice(0, 300));
        row('charged free-first (100 free + 400 paid)',
            !!renderSpend && renderSpend.fromFreeMicros === FREE_MONTHLY_MICROS && renderSpend.fromPaidMicros === 500 - FREE_MONTHLY_MICROS,
            renderSpend ? `fromFree=${renderSpend.fromFreeMicros} fromPaid=${renderSpend.fromPaidMicros}` : 'no spend row');

        info('== 2. unfunded creds key: POST /v1/render → 402 ==');
        const brokeRender = await req('POST', `${BASE_RENDER}/v1/render`, { key: broke.plaintext, body: renderBody });
        row('unfunded creds_live_ key → 402 insufficient_credits',
            brokeRender.status === 402 && brokeRender.json && brokeRender.json.code === 'INSUFFICIENT_CREDITS',
            `status=${brokeRender.status} body=${JSON.stringify(brokeRender.json).slice(0, 250)}`);
        row('402 carries available_micros',
            brokeRender.json && typeof brokeRender.json.available_micros === 'number',
            `available_micros=${brokeRender.json && brokeRender.json.available_micros}`);

        const brokeUsage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: broke.plaintext });
        // Require a real usage payload: an error response must not
        // pass the check through an empty-array fallback.
        const brokeSpends = brokeUsage.status === 200 && brokeUsage.json && Array.isArray(brokeUsage.json.spends)
            ? brokeUsage.json.spends.filter((s) => s.service === 'flatwrite')
            : null;
        row('failed authorize charged nothing', brokeSpends !== null && brokeSpends.length === 0,
            `status=${brokeUsage.status} spends=${JSON.stringify(brokeSpends).slice(0, 200)}`);

        info('== 3. bogus creds_live_ key: POST /v1/render → 401 ==');
        const bogusRender = await req('POST', `${BASE_RENDER}/v1/render`, { key: credsKey(), body: renderBody });
        row('unknown creds_live_ key → 401 unauthorized',
            bogusRender.status === 401 && bogusRender.json && bogusRender.json.code === 'UNAUTHORIZED',
            `status=${bogusRender.status} body=${JSON.stringify(bogusRender.json).slice(0, 250)}`);

        info('== 4. removed token path: /v1/render/token → 404, forged X-Mcp-Token → 401 ==');
        const mint = await req('POST', `${BASE_RENDER}/v1/render/token`, {
            headers: { Origin: 'https://flatwrite.md' },
        });
        row('token mint endpoint removed → 404', mint.status === 404,
            `status=${mint.status}`);
        const tokenRender = await req('POST', `${BASE_RENDER}/v1/render`, {
            headers: { 'X-Mcp-Token': 'forged.token.value', Origin: 'https://flatwrite.md' },
            body: renderBody,
        });
        row('forged X-Mcp-Token render → 401', tokenRender.status === 401,
            `status=${tokenRender.status} body=${JSON.stringify(tokenRender.json).slice(0, 200)}`);
        const usageAfterToken = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
        const spendsAfterToken = ((usageAfterToken.json && usageAfterToken.json.spends) || [])
            .filter((s) => s.service === 'flatwrite');
        row('forged-token render spent nothing', spendsAfterToken.length === flatwriteSpends.length,
            `spends before=${flatwriteSpends.length} after=${spendsAfterToken.length}`);

        info('== 5. funded creds key: POST /v1/assist → 200, min-1000 commit ==');
        const okAssist = await req('POST', `${BASE_ASSIST}/v1/assist`, {
            key: funded.plaintext,
            body: { mode: 'rewrite', markdown: '# Assist check\n\nPlease tighten this paragraph.\n' },
        });
        row('funded creds_live_ key assists → 200', okAssist.status === 200 && okAssist.json && okAssist.json.ok === true,
            `status=${okAssist.status} body=${JSON.stringify(okAssist.json).slice(0, 250)}`);
        const usageAssist = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
        const assistSpend = ((usageAssist.json && usageAssist.json.spends) || [])
            .find((s) => s.service === 'flatwrite' && s.op === 'assist');
        row('assist committed the 1000-micros minimum (15 stub tokens × 2µ$)',
            !!assistSpend && assistSpend.amountMicros === 1000,
            assistSpend ? `amountMicros=${assistSpend.amountMicros}` : 'no assist spend row');

        info('== 6. funded creds key: deliver open + status → 200 ==');
        const projectId = `p_integration_${randomUUID().slice(0, 8)}`;
        const openProject = await req('POST', `${BASE_DELIVER}/v1/projects`, {
            key: funded.plaintext,
            body: { id: projectId, markdown: '# Deliver check\n\nA short document.\n' },
        });
        row('deliver open → 201 with estimate', (openProject.status === 201 || openProject.status === 200)
            && openProject.json && openProject.json.project && openProject.json.project.id === projectId
            // A fresh open carries pricing at the top level; an idempotent
            // re-open of the same OPEN project answers 200 with the pricing
            // inside the project shape. Both are valid responses.
            && (openProject.json.estimate || openProject.json.project.estimate)
            && typeof (openProject.json.estimate || openProject.json.project.estimate).micros === 'number',
            `status=${openProject.status} body=${JSON.stringify(openProject.json).slice(0, 250)}`);
        const projectStatus = await req('GET', `${BASE_DELIVER}/v1/projects/${projectId}`, { key: funded.plaintext });
        row('deliver status → 200', projectStatus.status === 200,
            `status=${projectStatus.status}`);
        const bogusDeliver = await req('GET', `${BASE_DELIVER}/v1/projects/${projectId}`, { key: credsKey() });
        row('deliver bogus key → 401', bogusDeliver.status === 401,
            `status=${bogusDeliver.status}`);
    } finally {
        info('== teardown ==');
        for (const [name, child] of children.reverse()) {
            await stopChild(child);
            if (child.log) {
                logLines.push(`--- ${name} wrangler tail ---`);
                logLines.push(child.log.split('\n').slice(-15).join('\n'));
            }
        }
        await new Promise((res) => renderStub.close(res));
        await new Promise((res) => llmStub.close(res));
    }

    mkdirSync(LOG_DIR, { recursive: true });
    const logPath = join(LOG_DIR, 'creds-integration.log');
    writeFileSync(logPath, `${logLines.join('\n')}\n\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}\n`);
    console.log(`\nlog written to ${logPath}`);
    console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('creds-integration failed:', e);
    logLines.push(`FATAL ${e.stack || e}`);
    try {
        mkdirSync(LOG_DIR, { recursive: true });
        writeFileSync(join(LOG_DIR, 'creds-integration.log'), logLines.join('\n') + '\n');
    } catch { }
    process.exit(1);
});
