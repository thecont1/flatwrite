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

// core/project.js
'use strict';

const meter = require('./meter');

const { WEIGHTS, quoteMicros, formatMicrosAmount, MICROS_PER_MINOR } = meter;

/**
 * The project state machine.
 *
 * A project is one document, from the moment an agent opens it and the
 * meter starts, to the moment it takes the PDF and gets billed — or the
 * moment it walks away and gets billed nothing.
 *
 *   OPEN ──────► DELIVERED   the only billable transition
 *     │
 *     ├────────► ABANDONED   the agent gave up: nothing is charged
 *     │
 *     └────────► EXPIRED     the TTL ran out: treated as abandonment
 *
 * Every transition is a pure function: it takes a project and returns a
 * NEW project. No mutation, no clocks, no I/O, no I/O-dependent values.
 * Illegal transitions throw. The Durable Object in
 * workers/flatwrite-deliver/src/project-do.js is the storage and the
 * single writer; this file is the rules, and nothing else.
 *
 * The rules that matter commercially:
 *
 *   1. THE METER RUNS. There is no price to quote, because nobody can
 *      know how much work the user will ask for once the agent starts
 *      changing things. What is deterministic is the rate — core/meter.js
 *      is a pure function of the document — not the total.
 *
 *   2. THE BUDGET IS THE LIMIT. A project may consume a bounded amount
 *      of work, set by the caller (or by the wallet balance). A pass
 *      that would take the running total past it is refused, the way a
 *      cab stops when the card declines. There is no mid-ride
 *      renegotiation.
 *
 *   3. PENDING USAGE IS NOT BILLABLE. Iteration is free until delivery.
 *      Every pass adds to a PENDING ledger. Nothing is billable until the
 *      project reaches DELIVERED.
 *
 *   4. A VOIDED PROJECT LEAVES NO TRACE. Abandonment and expiry both
 *      clear the pending ledger and leave the billable ledger empty.
 *      There is no negative event, no adjustment, no "credit note" —
 *      a project that was never delivered was never billed. The work it
 *      consumed is absorbed, and that absorption is bounded by the
 *      budget.
 */

/** The four states. */
const STATES = Object.freeze({
  OPEN: 'OPEN',
  DELIVERED: 'DELIVERED',
  ABANDONED: 'ABANDONED',
  EXPIRED: 'EXPIRED',
});

/** The two kinds of iteration pass. */
const PASS_KINDS = Object.freeze({
  STYLE: 'style',
  CONTENT: 'content',
});

/** Default project TTL: 24 hours (PLAN-agent-pdf.md §5, "Caps"). */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Default budget, in minor units (the public `budgetAmount` input
 * unit), when the caller does not set one. Internally the ledger
 * carries MICROS — see DEFAULT_BUDGET_MICROS.
 *
 * The wallet balance is the natural default — the meter stops when the
 * money runs out — so the tools pass the caller's budget when they can.
 * This is the fallback for a caller with no budget to set: $2.00 of
 * work on one project. Deliberately small: a project that can never
 * be paid for is worse than one that asks for a bigger budget.
 */
const DEFAULT_BUDGET_MINOR_UNITS = 200;

/** The same default in the ledger's micro-USD unit. */
const DEFAULT_BUDGET_MICROS = DEFAULT_BUDGET_MINOR_UNITS * MICROS_PER_MINOR;

/** Default renderer version, folded into the billable event id. */
const DEFAULT_RENDERER_VERSION = '1';

/** Default currency for the money model. */
const DEFAULT_CURRENCY = 'USD';

/** Prefix of every billable event id. */
const EVENT_ID_PREFIX = 'evt_';

/**
 * A coded error. `code` is stable and machine-readable — the API layer
 * turns it into a status code and an error body.
 */
class ProjectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
  }
}

/* ── input guards ─────────────────────────────────────────────────────── */

function requireId(id) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new ProjectError('INVALID_INPUT', 'project id is required');
  }
  return id.trim();
}

function requireTimestamp(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new ProjectError('INVALID_INPUT', `${label} must be a non-negative epoch millisecond number`);
  }
  return n;
}

function requirePositive(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ProjectError('INVALID_INPUT', `${label} must be a positive number`);
  }
  return n;
}

/**
 * Validate a budget amount (minor units) the same way everywhere:
 * non-finite or negative input is rejected, never silently coerced.
 * Coercion turned "abc" into a zero budget and 1e999 into an
 * unbounded one whose JSON rendering was null.
 */
function requireBudgetAmount(value) {
  const amount = Math.floor(Number(value));
  if (!Number.isFinite(amount) || amount < 0) {
    throw new ProjectError('INVALID_INPUT', 'budgetAmount must be a non-negative integer (minor units)');
  }
  // The ledger carries micros, so the budget must SURVIVE conversion:
  // a finite-but-huge input (1e305 passes the check above) multiplies
  // into Infinity and poisons the project — later mutations, including
  // the budget correction itself, then reject on the wallet-era guard.
  if (!Number.isSafeInteger(amount * MICROS_PER_MINOR)) {
    throw new ProjectError('INVALID_INPUT', 'budgetAmount is too large to represent in micro-USD');
  }
  return amount;
}

/**
 * The only rail a project settles on: the shared creds.im prepaid
 * wallet, billed through the flatwrite-deliver Worker's BILLING
 * binding. Anything else is a typo, not a rail.
 */
const RAILS = ['creds'];

function requireRail(value) {
  if (value == null || value === '' || value === 'creds') return 'creds';
  throw new ProjectError('INVALID_INPUT', `rail must be one of: ${RAILS.join(', ')}`);
}

function plainStyle(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...value };
}

function mergeStyle(base, patch) {
  const next = { ...plainStyle(base) };
  for (const [key, value] of Object.entries(plainStyle(patch))) {
    if (value !== undefined) next[key] = value;
  }
  return next;
}

/**
 * Validate and normalise a quote. The quote comes from the creds-billing
 * rate card via core/meter.js quoteMicros — `units` is complexity,
 * `micros` is integer micro-USD, `microsPerUnit` the card's rate.
 */
function normaliseQuote(input) {
  if (!input || typeof input !== 'object') {
    throw new ProjectError('INVALID_INPUT', 'quote is required');
  }
  const units = Number(input.units);
  if (!Number.isFinite(units) || units < 0) {
    throw new ProjectError('INVALID_INPUT', 'quote.units must be a non-negative number');
  }
  const micros = Number(input.micros);
  if (!Number.isFinite(micros) || micros < 0 || !Number.isInteger(micros)) {
    throw new ProjectError('INVALID_INPUT', 'quote.micros must be a non-negative integer (micro-USD)');
  }
  const microsPerUnit = Number(input.microsPerUnit);
  if (!Number.isFinite(microsPerUnit) || microsPerUnit < 0) {
    throw new ProjectError('INVALID_INPUT', 'quote.microsPerUnit must be non-negative');
  }
  const currency = typeof input.currency === 'string' && input.currency
    ? input.currency
    : DEFAULT_CURRENCY;

  return {
    units: meter.roundUnits(units),
    micros,
    microsPerUnit,
    currency,
    formatted: typeof input.formatted === 'string' && input.formatted
      ? input.formatted
      : formatMicrosAmount(micros, currency),
  };
}

function assertOpen(project, action) {
  if (!project || typeof project !== 'object') {
    throw new ProjectError('INVALID_INPUT', 'project is required');
  }
  if (project.state !== STATES.OPEN) {
    throw new ProjectError(
      'ILLEGAL_TRANSITION',
      `cannot ${action} a project in state ${project.state}`,
    );
  }
}

/* ── billable event id ────────────────────────────────────────────────── */

/**
 * Derive the billable event id from the project id and the renderer
 * version.
 *
 * The id is the idempotency key of the whole billing system: the same
 * project, rendered by the same renderer version, always produces the
 * same id, so a redelivery (a retry, a duplicated request, a replayed
 * Durable Object message) can never produce a second bill. Changing the
 * renderer version changes the id on purpose — a re-render with a new
 * renderer is a new billable thing.
 *
 * The project id and the renderer version are joined unambiguously
 * (JSON array) so that no pair of inputs can collide by concatenation.
 */
function billableEventId(projectId, rendererVersion) {
  const id = String(projectId == null ? '' : projectId);
  const version = String(rendererVersion == null ? DEFAULT_RENDERER_VERSION : rendererVersion);
  return EVENT_ID_PREFIX + sha256Hex(JSON.stringify([id, version])).slice(0, 32);
}

/** The billable event of a delivered project, or null. */
function getBillableEvent(project) {
  if (!project || !Array.isArray(project.billableLedger)) return null;
  return project.billableLedger.length > 0 ? project.billableLedger[0] : null;
}

/* ── the state machine ────────────────────────────────────────────────── */

/**
 * Open a project and start the meter.
 *
 * There is no price to quote. Nobody can know how much work the user
 * will ask for once the agent starts changing things — the total
 * depends on the route, and the route is not knowable in advance. What
 * IS deterministic is the RATE: core/meter.js is a pure function of
 * the document, so the same document always costs the same per unit.
 *
 * So the project gets three numbers, none of them a promise about the
 * total: the rate, an estimate of what the document alone costs (a cab
 * shows an estimate too, and it is not binding), and the budget — how
 * much work this project may consume before it stops.
 *
 * @param {object} options
 * @param {string} options.id
 * @param {string} [options.markdown='']
 * @param {object} options.quote           - micros quote (quoteMicros)
 * @param {number} [options.budgetAmount]  - MINOR units; the work limit
 * @param {number} options.now             - epoch ms
 * @param {number} [options.ttlMs=86400000]
 * @param {string} [options.accountId='anonymous']
 * @param {string} [options.rendererVersion='1']
 * @param {string} [options.rail='creds']
 * @param {object} [options.style] - initial effective style, merged
 *                                   with every later pass's style
 * @returns {object} the new project
 */
function openProject(options) {
  const opts = options && typeof options === 'object' ? options : {};

  const id = requireId(opts.id);
  const now = requireTimestamp(opts.now, 'now');
  const ttlMs = opts.ttlMs == null ? DEFAULT_TTL_MS : requirePositive(opts.ttlMs, 'ttlMs');
  const markdown = typeof opts.markdown === 'string' ? opts.markdown : '';
  const estimate = normaliseQuote(opts.quote);

  const microsPerUnit = estimate.microsPerUnit;
  const budgetMinor = opts.budgetAmount == null
    ? DEFAULT_BUDGET_MINOR_UNITS
    : requireBudgetAmount(opts.budgetAmount);
  const budgetMicros = budgetMinor * MICROS_PER_MINOR;
  // A free rate has no money limit, so the budget is unlimited in units.
  const budgetUnits = microsPerUnit > 0 ? meter.roundUnits(budgetMicros / microsPerUnit) : null;

  if (estimate.micros > budgetMicros) {
    throw new ProjectError(
      'BUDGET_EXCEEDED',
      `the document alone costs ${estimate.formatted}, above the ${formatMicrosAmount(budgetMicros, estimate.currency)} budget`,
    );
  }

  return {
    id,
    state: STATES.OPEN,
    markdown,
    accountId: typeof opts.accountId === 'string' && opts.accountId.trim()
      ? opts.accountId.trim()
      : 'anonymous',
    rail: requireRail(opts.rail),
    // The style supplied at open, merged with every later pass's style.
    // Delivery renders with this effective style unless a call overrides
    // it — the billed PDF must be the document that was checked.
    style: plainStyle(opts.style),
    rendererVersion: typeof opts.rendererVersion === 'string' && opts.rendererVersion
      ? opts.rendererVersion
      : DEFAULT_RENDERER_VERSION,

    // The rate is fixed for the life of the project — the snapshot of
    // the creds-billing card taken at open.
    rate: { microsPerUnit, currency: estimate.currency },

    // What the document alone costs today, in micro-USD. Not binding:
    // a content pass re-prices it, and every pass adds to the meter.
    estimate: {
      units: estimate.units,
      micros: estimate.micros,
      currency: estimate.currency,
      formatted: estimate.formatted,
    },

    // How much work this project may consume before it stops. `micros`
    // is the cap the wallet charge is checked against at delivery;
    // `units` is the same cap expressed in complexity units for the
    // pass-time guard.
    budget: {
      micros: budgetMicros,
      units: budgetUnits,
      currency: estimate.currency,
      formatted: formatMicrosAmount(budgetMicros, estimate.currency),
    },

    baseUnits: estimate.units,

    // The running total. Starts at the document's complexity; every pass
    // adds to it. PENDING — not billable until delivery.
    units: estimate.units,
    counters: { stylePasses: 0, contentPasses: 0 },
    passes: 0,

    // The pending ledger: usage that has happened but is not billable.
    pendingLedger: [{ kind: 'open', units: estimate.units, documentUnits: estimate.units, at: now }],
    // The billable ledger: empty until delivery, empty forever if the
    // project is abandoned or expires.
    billableLedger: [],

    openedAt: now,
    expiresAt: now + ttlMs,
    deliveredAt: null,
    renderedAt: null,
    endedAt: null,
  };
}

/**
 * Record one iteration pass.
 *
 * Increments the pass counters and the running total. Nothing is
 * billed. A pass that would take the running total past the budget
 * is refused with BUDGET_EXCEEDED — raise the budget or deliver.
 *
 * @param {object} project
 * @param {object} options
 * @param {'style'|'content'} options.kind
 * @param {object} [options.document] - measured complexity of the
 *                                      document as laid out ({units})
 * @param {object} [options.style] - style patch, merged into the
 *                                   project's effective style
 * @param {number} [options.now] - epoch ms; when given, an expired
 *                                 project is rejected
 * @returns {{ project: object }}
 */
function recordPass(project, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const kind = opts.kind;

  if (kind !== PASS_KINDS.STYLE && kind !== PASS_KINDS.CONTENT) {
    throw new ProjectError('INVALID_INPUT', 'pass kind must be "style" or "content"');
  }
  assertOpen(project, 'record a pass on');
  if (opts.now != null) {
    const now = requireTimestamp(opts.now, 'now');
    if (isExpired(project, now)) {
      throw new ProjectError('PROJECT_EXPIRED', 'project has expired');
    }
  }

  const weight = kind === PASS_KINDS.STYLE ? WEIGHTS.STYLE_PASS : WEIGHTS.CONTENT_PASS;
  const counters = {
    stylePasses: project.counters.stylePasses + (kind === PASS_KINDS.STYLE ? 1 : 0),
    contentPasses: project.counters.contentPasses + (kind === PASS_KINDS.CONTENT ? 1 : 0),
  };
  const passes = project.passes + 1;

  // A pass supplies the complexity measured from the document AS LAID
  // OUT for that pass. A content pass re-prices because the text changed.
  // A style pass does not re-price the content — but its layout is
  // authoritative for the page term: a style change that takes the
  // document from 2 pages to 20 must move the page contribution, or
  // delivery bills for a document nobody laid out. So whenever a caller
  // supplies measured document units, they become the document base for
  // either kind; the pass's own weight is what differs.
  //
  // Without this, an agent could add a hundred pages in the first content
  // pass and pay for the two pages it started with.
  const documentUnits = (
    opts.document
    && Number.isFinite(Number(opts.document.units))
  )
    ? meter.roundUnits(Number(opts.document.units))
    : project.baseUnits;

  const pendingLedger = project.pendingLedger.concat([
    {
      kind,
      units: weight,
      documentUnits,
      at: opts.now == null ? null : requireTimestamp(opts.now, 'now'),
    },
  ]);

  // The running total is the current document complexity plus every
  // iteration pass taken so far. It is derived, never accumulated in
  // place, so a re-priced document cannot leave a stale residue behind.
  const units = meter.roundUnits(
    documentUnits
    + pendingLedger.reduce((acc, entry) => (
      acc + (entry.kind === PASS_KINDS.STYLE || entry.kind === PASS_KINDS.CONTENT
        ? entry.units
        : 0)
    ), 0),
  );

  // The meter runs, and it stops when the money runs out: a pass that
  // would take the running total past the budget is refused, the way a
  // cab stops when the card declines. There is no mid-ride
  // renegotiation — the caller raises the budget or delivers what it has.
  // Admission is judged on the ROUNDED micro price — the amount the
  // wallet would actually charge — not the raw derived unit cap: the two
  // disagree by sub-micro rounding, and the unit comparison could refuse
  // a total whose rounded price is exactly the budget, an error that
  // would read "$0.01 exceeds a $0.01 budget".
  const priced = quoteMicros(units, project.rate.microsPerUnit, { currency: project.rate.currency });
  if (project.budget.units !== null && priced.micros > project.budget.micros) {
    throw new ProjectError(
      'BUDGET_EXCEEDED',
      `this pass would take the project to ${priced.formatted}, past its ${project.budget.formatted} budget; ` +
      'raise the budget or deliver what you have',
    );
  }

  const next = {
    ...project,
    units,
    baseUnits: documentUnits,
    style: mergeStyle(project.style, opts.style),
    counters,
    passes,
    pendingLedger,
  };

  return { project: next };
}

/**
 * Raise the budget. The project stays OPEN and the meter keeps running.
 *
 * @param {object} project
 * @param {object} options
 * @param {number} options.budgetAmount - minor units
 * @param {number} [options.now]
 * @returns {object} the new project
 */
function raiseBudget(project, options) {
  const opts = options && typeof options === 'object' ? options : {};
  assertOpen(project, 'raise the budget of');
  if (opts.now != null) {
    const now = requireTimestamp(opts.now, 'now');
    if (isExpired(project, now)) {
      throw new ProjectError('PROJECT_EXPIRED', 'project has expired');
    }
  }

  const amount = requireBudgetAmount(opts.budgetAmount);
  const micros = amount * MICROS_PER_MINOR;
  if (micros < project.budget.micros) {
    throw new ProjectError(
      'INVALID_INPUT',
      `the budget can only be raised (it is ${project.budget.formatted})`,
    );
  }

  const microsPerUnit = project.rate.microsPerUnit;
  return {
    ...project,
    budget: {
      micros,
      units: microsPerUnit > 0 ? meter.roundUnits(micros / microsPerUnit) : null,
      currency: project.budget.currency,
      formatted: formatMicrosAmount(micros, project.budget.currency),
    },
  };
}

/**
 * Deliver the project. This is the ONLY billable transition.
 *
 * Produces exactly one billable event. The event id is derived from the
 * project id and the renderer version, so delivering the same project
 * twice cannot produce two bills — and the state machine refuses the
 * second delivery anyway.
 *
 * Preconditions (all enforced):
 *   - the project is OPEN;
 *   - the project has not expired;
 *   - the metered total is at or below the budget.
 *
 * @param {object} project
 * @param {object} options
 * @param {number} options.now - epoch ms (the delivery instant)
 * @param {number} [options.renderedAt] - epoch ms of the render
 * @returns {{ project: object, event: object }}
 */
function deliverProject(project, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = requireTimestamp(opts.now, 'now');

  assertOpen(project, 'deliver');
  if (isExpired(project, now)) {
    throw new ProjectError('PROJECT_EXPIRED', 'project has expired and cannot be delivered');
  }

  const units = project.units;
  const priced = quoteMicros(units, project.rate.microsPerUnit, { currency: project.rate.currency });

  if (priced.micros > project.budget.micros) {
    // Invariant: the bill can never exceed the budget the work was
    // allowed to consume. recordPass refuses to cross it, so reaching
    // here means the project was tampered with.
    throw new ProjectError('BUDGET_EXCEEDED', 'the metered total exceeds the budget');
  }

  const event = {
    eventId: billableEventId(project.id, project.rendererVersion),
    accountId: project.accountId,
    units,
    micros: priced.micros,
    projectId: project.id,
    occurredAt: now,
  };

  const next = {
    ...project,
    state: STATES.DELIVERED,
    deliveredAt: now,
    renderedAt: opts.renderedAt == null ? null : requireTimestamp(opts.renderedAt, 'renderedAt'),
    pendingLedger: [],
    billableLedger: [event],
  };

  return { project: next, event };
}

/**
 * Abandon the project. The agent gave up: the pending ledger is voided
 * and NO billable event is produced.
 *
 * @param {object} project
 * @param {object} options
 * @param {number} options.now
 * @returns {{ project: object, event: null }}
 */
function abandonProject(project, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = requireTimestamp(opts.now, 'now');
  assertOpen(project, 'abandon');

  const next = {
    ...project,
    state: STATES.ABANDONED,
    // Privacy: abandonment deletes the document content with the
    // bytes (README promises no retained document content).
    markdown: '',
    endedAt: now,
    pendingLedger: [],
    billableLedger: [],
  };

  return { project: next, event: null };
}

/**
 * Expire the project (the TTL ran out). Treated exactly as abandonment:
 * the pending ledger is voided and NO billable event is produced.
 *
 * @param {object} project
 * @param {object} options
 * @param {number} options.now
 * @returns {{ project: object, event: null }}
 */
function expireProject(project, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = requireTimestamp(opts.now, 'now');
  assertOpen(project, 'expire');

  const next = {
    ...project,
    state: STATES.EXPIRED,
    // Privacy: expiry deletes the document content with the bytes,
    // exactly like abandonment.
    markdown: '',
    endedAt: now,
    pendingLedger: [],
    billableLedger: [],
  };

  return { project: next, event: null };
}

/**
 * Has this project passed its TTL? True for a project already in the
 * EXPIRED state, and for an OPEN project whose `expiresAt` has passed.
 *
 * @param {object} project
 * @param {number} now - epoch ms
 * @returns {boolean}
 */
function isExpired(project, now) {
  if (!project || typeof project !== 'object') return false;
  if (project.state === STATES.EXPIRED) return true;
  if (project.state !== STATES.OPEN) return false;
  if (now == null) return false;
  return Number(now) >= Number(project.expiresAt);
}

/**
 * The pending (not yet billable) usage of a project.
 *
 * @param {object} project
 * @returns {{ units: number, micros: number, formatted: string, passes: number,
 *             counters: object, billable: boolean }}
 */
function pendingUsage(project) {
  if (!project || typeof project !== 'object') {
    throw new ProjectError('INVALID_INPUT', 'project is required');
  }
  const priced = quoteMicros(project.units, project.rate.microsPerUnit, {
    currency: project.rate.currency,
  });
  return {
    units: project.units,
    micros: priced.micros,
    formatted: priced.formatted,
    passes: project.passes,
    counters: { ...project.counters },
    billable: project.state === STATES.DELIVERED,
  };
}

/* ── SHA-256 (self-contained, so this file stays dependency-free) ─────── */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value, bits) {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/**
 * SHA-256 of a UTF-8 string, as lowercase hex.
 *
 * Implemented here rather than imported from node:crypto so that this
 * file has NO dependencies at all — it runs unchanged in Node, in Bun and
 * in a Cloudflare Worker, with no compatibility flags. The billable event
 * id is the one thing in the billing path that must be byte-identical
 * everywhere, so it is not allowed to depend on the platform.
 */
function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const length = bytes.length;
  const paddedLength = Math.ceil((length + 9) / 64) * 64;

  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[length] = 0x80;

  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(length / 0x20000000), false);
  view.setUint32(paddedLength - 4, (length * 8) >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0], b = h[1], c = h[2], d = h[3];
    let e = h[4], f = h[5], g = h[6], hh = h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e;
      e = (d + temp1) >>> 0;
      d = c; c = b; b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let out = '';
  for (let i = 0; i < 8; i++) {
    out += h[i].toString(16).padStart(8, '0');
  }
  return out;
}

module.exports = {
  STATES,
  PASS_KINDS,
  DEFAULT_TTL_MS,
  DEFAULT_BUDGET_MINOR_UNITS,
  DEFAULT_BUDGET_MICROS,
  DEFAULT_RENDERER_VERSION,
  DEFAULT_CURRENCY,
  EVENT_ID_PREFIX,
  RAILS,
  ProjectError,
  openProject,
  recordPass,
  raiseBudget,
  deliverProject,
  abandonProject,
  expireProject,
  isExpired,
  pendingUsage,
  billableEventId,
  getBillableEvent,
  sha256Hex,
};
