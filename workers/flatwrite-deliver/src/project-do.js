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

/**
 * flatwrite-deliver — project Durable Objects.
 *
 * Why a Durable Object and not KV or D1:
 *
 *   A project's ledger is read-modify-write: open, record a pass, deliver,
 *   abandon. KV's eventual consistency makes a lost update possible, and
 *   D1 has no per-project single writer. The object id IS the project id,
 *   so there is exactly one writer for a project's ledger at a time.
 *
 * The rules of the ledger live in core/project.js as pure functions.
 * This file is the storage, the single writer, and the creds.im wallet
 * boundary.
 *
 * Billing model: there is exactly one billable moment — delivery. The
 * price comes from the creds-billing rate card (never local math), the
 * wallet is debited through the BILLING service binding
 * (authorize → store → commit, release on any failure), and an
 * abandoned or expired project is charged nothing.
 */

import { PDFDocument } from 'pdf-lib';
import projectCore from '../../../core/project.js';
import meter from '../../../core/meter.js';
import {
  quoteOp,
  authorizeOp,
  commitOp,
  releaseHold,
  isCommitOutcomeUnknown,
  toBillingError,
  BillingError,
} from '../../creds-billing.js';

const {
  STATES,
  DEFAULT_TTL_MS,
  DEFAULT_RENDERER_VERSION,
  ProjectError,
  openProject,
  recordPass,
  raiseBudget,
  deliverProject,
  abandonProject,
  expireProject,
  isExpired,
  pendingUsage,
  getBillableEvent,
  billableEventId,
} = projectCore;

const { computeComplexity, countDocumentComplexity, estimatePages, roundUnits, WEIGHTS } = meter;
const { quoteMicros, formatMicrosAmount } = meter;

/** Storage keys. */
const KEY_PROJECT = 'project';
const KEY_PDF = 'pdf';

/** The creds-billing op every delivery settles under. */
const BILLING_OP = 'pdf_delivery';

/**
 * One Durable Object per project. The object id is the project id, so
 * there is exactly one writer for a project's ledger.
 */
export class ProjectDO {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    // Mutations are serialized through this queue. Cloudflare's input
    // gates do not serialize awaits on external I/O (the wallet RPC, R2),
    // so without this an in-flight delivery can overwrite a concurrent
    // abandonment (and vice versa) with a stale snapshot. In the local
    // stand-in there are no gates at all. One instance serves one
    // project, so an in-object queue is the whole lock.
    this._queue = Promise.resolve();
  }

  /** Run `fn` after every previously queued mutation has settled. */
  _serialized(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Delivered-PDF retention: purge bytes (and markdown) after this long. */
  retentionMs() {
    const n = Number(this.env.PDF_RETENTION_MS);
    return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
  }

  /**
   * The earliest deadline anything is due at, or null when nothing is
   * pending: project expiry (OPEN), delivered-PDF retention (DELIVERED),
   * a failed PDF cleanup, or a hold whose commit outcome is unknown.
   */
  async nextAlarmAt(project) {
    const candidates = [];
    const now = Date.now();
    if (project.state === STATES.OPEN) {
      candidates.push(Number(project.expiresAt));
      // Bytes left behind by a failed or ambiguous delivery — or a
      // hold whose commit outcome is still unknown — are retried on
      // the same cadence the terminal states use.
      const hold = project.deliveryHold;
      if ((await this.state.storage.get(KEY_PDF))
        || (hold && hold.reservationId && hold.accountId)) {
        candidates.push(now + 60000);
      }
    }
    if (project.state === STATES.DELIVERED && project.deliveredAt) {
      // Only arm retention while there is something to purge; after
      // the purge the deadline is in the past and would loop forever.
      if (project.markdown || (await this.state.storage.get(KEY_PDF))) {
        candidates.push(Number(project.deliveredAt) + this.retentionMs());
      }
    }
    if (
      (project.state === STATES.ABANDONED || project.state === STATES.EXPIRED)
      && (await this.state.storage.get(KEY_PDF))
    ) {
      candidates.push(now + 60000);
    }
    return candidates.length ? Math.min(...candidates) : null;
  }

  /**
   * Arm the single DO alarm at the earliest moment anything is due.
   * One alarm slot, several deadlines — always the minimum.
   */
  async scheduleNextAlarm(project) {
    const at = await this.nextAlarmAt(project);
    if (at !== null) {
      await this.state.storage.setAlarm(at);
    }
  }

  /**
   * Release a crashed delivery's wallet hold, if one is recorded on
   * the project. Best-effort: an unreleased reservation expires on its
   * own TTL, so a billing outage here must never block a state change.
   */
  async releaseDeliveryHold(project) {
    const hold = project && project.deliveryHold;
    if (!hold || !hold.reservationId || !hold.accountId) return;
    await releaseHold(this.env, hold);
  }

  /**
   * Resolve an outstanding delivery hold before any terminal
   * transition or bytes purge. A recorded hold means an earlier
   * commit's outcome is UNKNOWN; the only way to learn it is to retry
   * the commit — creds commits dedup on reservationId, so the retry
   * either recovers the original settlement or lands it now, never
   * twice. The budget cap rides the retry as maxMicros.
   *
   * Outcomes:
   *   settled — the wallet charged: the delivery transition is applied
   *             (a paid delivery must not be voided by expiry or
   *             abandonment) and the PDF bytes stay as the artifact.
   *   cleared — definitive rejection: hold released, bytes deleted,
   *             deliveryHold cleared — the caller's transition may
   *             proceed on the returned project.
   *   pending — still unknown: NOTHING is released or deleted; the
   *             caller re-arms the alarm or answers retryable.
   */
  async resolveDeliveryHold(project) {
    const hold = project && project.deliveryHold;
    if (!hold || !hold.reservationId || !hold.accountId) {
      return { outcome: 'none', project };
    }
    if (project.state !== STATES.OPEN) {
      // A terminal project cannot take the delivery transition, so a
      // stray hold here is residue: release it (a no-op if it secretly
      // settled) and purge the bytes. Committing is never attempted —
      // a terminal project must not settle a new charge.
      await releaseHold(this.env, hold);
      const cleaned = await this.deletePdf();
      const next = { ...project, deliveryHold: null };
      await this.save(next);
      if (!cleaned) await this.scheduleNextAlarm(next).catch(() => {});
      return { outcome: 'cleared', project: next };
    }
    // Only a reservation whose commit was SUBMITTED may be resolved
    // by replaying it: the marker is persisted before the RPC leaves,
    // so its absence proves the commit was never sent — no charge can
    // exist, and releasing is safe even though bytes may be stored.
    if (hold.commitAttempted !== true) {
      await releaseHold(this.env, hold);
      const next = { ...project, deliveryHold: null };
      await this.save(next);
      const cleaned = await this.deletePdf();
      if (!cleaned) await this.scheduleNextAlarm(next).catch(() => {});
      return { outcome: 'cleared', project: next };
    }
    const committed = await commitOp(
      this.env,
      hold,
      BILLING_OP,
      Number.isFinite(Number(hold.units)) && Number(hold.units) > 0 ? Number(hold.units) : 1,
      budgetCapMicros(project),
    );
    if (isCommitOutcomeUnknown(committed)) return { outcome: 'pending', project };
    if (committed.ok !== true) {
      await releaseHold(this.env, hold);
      const next = { ...project, deliveryHold: null };
      await this.save(next);
      const cleaned = await this.deletePdf();
      if (!cleaned) await this.scheduleNextAlarm(next).catch(() => {});
      return { outcome: 'cleared', project: next };
    }
    // The charge landed — complete the delivery from the wallet's
    // confirmed amount. No fresh quote: a quote outage must not stall
    // a settlement replay, and a quote obtained after settlement
    // validates nothing — chargedMicros IS the charge. Any failure
    // below leaves deliveryHold set and returns pending: the next
    // resolution retries the commit, which dedups to this same result.
    try {
      const chargedMicros = Number.isFinite(Number(committed.chargedMicros))
        ? Number(committed.chargedMicros)
        : (Number.isFinite(project.estimate && project.estimate.micros)
          ? project.estimate.micros
          : null);
      if (chargedMicros === null) {
        throw new Error('commit result carried no chargedMicros');
      }
      // Price the transition at the rate that actually charged: the
      // stored snapshot can be stale after a rate-card move, and a
      // stale-high rate would trip deliverProject's budget guard on a
      // charge the wallet already capped at maxMicros.
      const billableUnits = Number.isFinite(project.units) && project.units > 0
        ? project.units
        : 1;
      const now = Date.now();
      const effective = {
        ...project,
        rate: {
          microsPerUnit: billableUnits > 0 ? chargedMicros / billableUnits : project.rate.microsPerUnit,
          currency: project.rate.currency,
        },
        // deliverProject refuses expired projects, but the commit was
        // attempted while the project was live — extend the TTL to the
        // resolution instant so the transition stamps the true
        // settlement time instead of failing or backdating.
        expiresAt: isExpired(project, now) ? now + 1 : project.expiresAt,
      };
      const result = deliverProject(effective, {
        now,
        renderedAt: heldRenderedAt(hold),
      });
      result.event.micros = chargedMicros;
      const next = { ...result.project, deliveryHold: null };
      await this.save(next);
      try {
        await this.scheduleNextAlarm(next);
      } catch {
        // Retention unarmed — the next alarm fire re-arms it; the
        // settled delivery itself is already durable.
        await this.state.storage.setAlarm(now + 60000).catch(() => {});
      }
      return { outcome: 'settled', project: next, event: result.event };
    } catch (err) {
      console.error('delivery hold resolution failed after commit:', err);
      return { outcome: 'pending', project };
    }
  }

  /**
   * Projects opened before the shared-wallet cutover carry minor-unit
   * rates and no micros budget — every money comparison against them
   * would silently pass. Fail closed on any mutation; reads still work.
   */
  walletEraGuard(project) {
    if (
      project
      && (!Number.isFinite(project.rate && project.rate.microsPerUnit)
        || !Number.isFinite(project.budget && project.budget.micros))
    ) {
      return jsonResponse(409, {
        error: 'project predates the shared wallet — open a new project',
        code: 'ILLEGAL_TRANSITION',
      });
    }
    return null;
  }

  /**
   * Validate and decode the PDF bytes a delivery must carry. Returns
   * `{ bytes, pageCount }`, or a ready-to-return error Response. A
   * delivery must never commit a wallet charge for bytes nobody can
   * open, and must never store bytes that are not a readable PDF.
   */
  async decodePdfBody(body) {
    if (!this.env.PDF_BUCKET) {
      return jsonResponse(503, {
        error: 'PDF_BUCKET is not configured',
        code: 'NOT_CONFIGURED',
      });
    }
    if (typeof (body && body.bytesBase64) !== 'string' || !body.bytesBase64.length) {
      return jsonResponse(400, {
        error: 'deliver requires PDF bytes (bytesBase64)',
        code: 'INVALID_INPUT',
      });
    }
    let bytes;
    try {
      bytes = base64ToBytes(body.bytesBase64);
    } catch {
      return jsonResponse(400, {
        error: 'bytesBase64 is not valid base64',
        code: 'INVALID_INPUT',
      });
    }
    // Structure, not just magic: a versioned header plus the end
    // markers in the tail. A truncated stream that merely begins
    // with %PDF must not settle payment or be stored as the artifact.
    const head = bytes && bytes.byteLength >= 8
      ? String.fromCharCode(...bytes.slice(0, 8))
      : '';
    if (!bytes || !/^%PDF-\d\.\d/.test(head)) {
      return jsonResponse(400, {
        error: 'deliver requires a nonempty PDF (%PDF-x.y header)',
        code: 'INVALID_INPUT',
      });
    }
    const tailStart = Math.max(0, bytes.byteLength - 2048);
    const tail = new TextDecoder().decode(bytes.subarray(tailStart));
    if (!tail.includes('%%EOF') || !tail.includes('startxref')) {
      return jsonResponse(400, {
        error: 'deliver requires a complete PDF (missing %%EOF/startxref end marker)',
        code: 'INVALID_INPUT',
      });
    }
    // Structure, not just markers: the bytes must load in a real PDF
    // parser and expose a page tree. Text-level /Type /Page matches
    // can be forged inside content streams, and compressed object
    // streams hide real pages from scans — only the parser's page
    // count is a number the bill can stand on. Files the parser
    // cannot measure are rejected, never billed.
    let pageCount = 0;
    try {
      const doc = await PDFDocument.load(bytes);
      pageCount = doc.getPageCount();
    } catch {
      return jsonResponse(400, {
        error: 'deliver requires a PDF the parser can read',
        code: 'INVALID_INPUT',
      });
    }
    if (pageCount < 1) {
      return jsonResponse(400, {
        error: 'deliver requires a PDF with at least one page',
        code: 'INVALID_INPUT',
      });
    }
    return { bytes, pageCount };
  }

  /* ── storage helpers ─────────────────────────────────────────────── */

  async load() {
    return (await this.state.storage.get(KEY_PROJECT)) || null;
  }

  async save(project) {
    await this.state.storage.put(KEY_PROJECT, project);
  }

  /** The R2 key of a project's delivered bytes. */
  r2Key(projectId) {
    return `projects/${projectId}/document.pdf`;
  }

  /** The public artifact URL, when the deployment publishes one. */
  artifactUrl(project) {
    if (!this.env.PUBLIC_BASE_URL) return null;
    return `${String(this.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/v1/projects/${encodeURIComponent(project.id)}/document.pdf`;
  }

  /* ── HTTP surface (called by the worker, and by tests) ───────────── */

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.replace(/^\/+|\/+$/g, '') || 'status';

    // Every action runs inside the mutation queue: reads included,
    // because a read that races a delivery (status during abandon)
    // is exactly the stale-snapshot class this lock exists to kill.
    return this._serialized(async () => {
      try {
        switch (action) {
          case 'open':
            return await this.handleOpen(request);
          case 'pass':
            return await this.handlePass(request);
          case 'budget':
            return await this.handleBudget(request);
          case 'deliver':
            return await this.handleDeliver(request);
          case 'abandon':
            return await this.handleAbandon(request);
          case 'status':
            return await this.handleStatus(request);
          case 'document':
            return await this.handleDocument(request);
          default:
            return jsonResponse(404, { error: 'unknown action', code: 'NOT_FOUND' });
        }
      } catch (err) {
        if (err instanceof BillingError) {
          const body = {
            error: err.detail,
            code: billingWireCode(err.code),
          };
          if (err.extra && err.extra.available_micros !== undefined && err.extra.available_micros !== null) {
            body.available_micros = err.extra.available_micros;
          }
          return jsonResponse(err.status, body);
        }
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        return jsonResponse(500, {
          error: String((err && err.message) || err),
          code: 'INTERNAL_ERROR',
        });
      }
    });
  }

  /* ── actions ─────────────────────────────────────────────────────── */

  async handleOpen(request) {
    const body = await readJson(request);
    const projectId = String(body.id || '').trim();
    if (!projectId) {
      return jsonResponse(400, { error: 'id is required', code: 'INVALID_INPUT' });
    }
    // The id becomes a DO name, an R2 key and a Content-Disposition
    // filename. Restricting it to a portable ASCII charset at open
    // keeps every downstream sink safe by construction (a CR/LF or
    // non-ASCII id previously 500'd the paid document route).
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)) {
      return jsonResponse(400, {
        error: 'id must be 1-128 chars of letters, digits, dot, underscore or hyphen, starting with a letter or digit',
        code: 'INVALID_INPUT',
      });
    }
    // Query first, body as fallback — the worker forwards tenancy on the
    // query string so the capped body carries client bytes only; direct
    // DO callers (tests) keep using the body field.
    const queryAccount = new URL(request.url).searchParams.get('accountId');
    const callerAccountId = namedAccountId(queryAccount)
      || (typeof body.accountId === 'string' && body.accountId.trim()
        ? body.accountId.trim()
        : undefined);

    const existing = await this.load();
    if (existing) {
      // Ownership is bound at open: an id created by one account can
      // never be adopted by another. Without this check, re-opening
      // an id returned the first account's project — markdown and
      // all — and its delivery spent the first account's wallet.
      if (ownershipConflict(existing.accountId, callerAccountId)) {
        return jsonResponse(409, {
          error: 'project id belongs to a different account',
          code: 'PROJECT_OWNERSHIP_CONFLICT',
        });
      }
      if (existing.state === STATES.OPEN) {
        // Idempotent open: the same project id returns the same quote.
        // Repair a missing or stale expiry alarm first: if the original
        // alarm write failed after the save, this retry is the only
        // chance to re-arm it before the project outlives its TTL
        // forever. An earlier deadline already armed — a settlement
        // retry or a cleanup — is preserved, never pushed out.
        try {
          const desired = await this.nextAlarmAt(existing);
          const armed = await this.state.storage.getAlarm();
          if (desired !== null && (armed === null || desired < armed)) {
            await this.state.storage.setAlarm(desired);
          }
        } catch {
          // Best-effort repair: the project is still readable, and the
          // next idempotent open tries again.
        }
        return jsonResponse(200, { project: summarise(existing), created: false });
      }
      return jsonResponse(409, {
        error: `project ${projectId} is ${existing.state}`,
        code: 'ILLEGAL_TRANSITION',
      });
    }

    const markdown = typeof body.markdown === 'string' ? body.markdown : '';
    if (!markdown.trim()) {
      // An empty document meters to $0.00: a free, legal delivery is
      // a billing edge agents must not be able to drive. The MCP
      // tools already refuse empty markdown; the HTTP API matches.
      return jsonResponse(400, {
        error: 'markdown is required (empty documents cannot be opened)',
        code: 'INVALID_INPUT',
      });
    }
    const currency = this.env.CURRENCY || 'USD';

    const { counts, complexity, pageCountSource } = documentComplexityFor(markdown, body.pages);

    // The price comes from the creds-billing rate card — never local
    // math. quote(1 unit) yields the card's micros-per-unit rate; the
    // project's own quote is then the same floor(units*rate+0.5)
    // formula the wallet's priceFor applies, so the estimate shown
    // here is the charge the commit will make.
    const microsPerUnit = await quoteOp(this.env, BILLING_OP, 1);
    const priced = quoteMicros(complexity.units, microsPerUnit, { currency });

    // One canonical account id, trimmed once, used for the ledger
    // lookup, the stored project, and every later spend — a raw
    // " acct_x " must not gate against one ledger and spend from another.
    const accountId = callerAccountId || 'anonymous';

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const ttlMs = Number.isFinite(Number(body.ttlMs)) ? Number(body.ttlMs) : undefined;

    const project = {
      ...openProject({
        id: projectId,
        markdown,
        quote: priced,
        now,
        ttlMs,
        accountId,
        rail: 'creds',
        rendererVersion: body.rendererVersion,
        budgetAmount: body.budgetAmount,
        style: body.style,
      }),
      pageCountSource,
    };

    // Arm the TTL before saving: the alarm IS the TTL, and an alarm
    // for a project that failed to save is a harmless no-op on load,
    // while a saved OPEN project with no alarm never expires.
    try {
      await this.state.storage.setAlarm(project.expiresAt);
      await this.save(project);
    } catch (err) {
      throw err;
    }

    return jsonResponse(201, {
      project: summarise(project),
      created: true,
      rate: project.rate,
      estimate: project.estimate,
      budget: project.budget,
      complexity: {
        units: complexity.units,
        breakdown: complexity.breakdown,
        formula: complexity.formula,
        counts,
        pageCountSource,
      },
    });
  }

  async handlePass(request) {
    const body = await readJson(request);
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    const ownership = mutationOwnershipResponse(project, request, body);
    if (ownership) return ownership;
    const era = this.walletEraGuard(project);
    if (era) return era;

    // A pass changes the units a pending deliveryHold was authorized
    // for — the reservation covers exactly its recorded units, so the
    // pass must wait for the hold to resolve (deliver retry, alarm,
    // or abandon) rather than mutate the project underneath it.
    const pendingHold = project.deliveryHold;
    if (pendingHold && pendingHold.reservationId && pendingHold.accountId) {
      return jsonResponse(409, {
        error: 'a delivery settlement is unresolved — retry the delivery or abandon the project before iterating',
        code: 'DELIVERY_IN_PROGRESS',
      });
    }

    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const markdown = typeof body.markdown === 'string' ? body.markdown : project.markdown;

    // A CONTENT pass re-prices the document from its new complexity, so a
    // document that grows during iteration costs what it now is rather
    // than what it was when the project opened.
    const { complexity } = documentComplexityFor(markdown, body.pages);
    const result = recordPass(project, {
      kind: body.kind,
      now,
      document: { units: complexity.units },
      style: body.style,
    });
    const next = { ...result.project, markdown };
    await this.save(next);

    return jsonResponse(200, {
      project: summarise(next),
      pending: pendingUsage(next),
      budget: result.project.budget,
      // A pass is never a bill. This is here so the invariant is visible
      // in the response, not just in the rules.
      billed: false,
    });
  }

  async handleBudget(request) {
    const body = await readJson(request);
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    const ownership = mutationOwnershipResponse(project, request, body);
    if (ownership) return ownership;
    const era = this.walletEraGuard(project);
    if (era) return era;
    // Raising the budget is a customer-side cap change only — the
    // wallet is never held for the project lifetime (creds reservations
    // live minutes, projects live a day), so there is nothing to
    // reserve here. The charge happens once, at delivery.
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const next = raiseBudget(project, { budgetAmount: body.budgetAmount, now });
    await this.save(next);
    return jsonResponse(200, { project: summarise(next), budget: next.budget });
  }

  async handleDeliver(request) {
    const body = await readJson(request);
    let project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }

    const ownership = mutationOwnershipResponse(project, request, body);
    if (ownership) return ownership;
    const era = this.walletEraGuard(project);
    if (era) return era;

    // State guard BEFORE any side effect. DELIVERED is the one state
    // allowed through the read-only artifact check below: a client that
    // lost the success response must be able to replay the exact same
    // bytes and recover the settled receipt without touching the wallet.
    if (project.state !== STATES.OPEN && project.state !== STATES.DELIVERED) {
      return jsonResponse(409, {
        error: `project is ${project.state}`,
        code: 'ILLEGAL_TRANSITION',
      });
    }

    // Validate the transition inputs BEFORE any metering or storage:
    // deliverProject would reject renderedAt=-1, but only after money
    // moved. Same for the budget invariant below.
    if (
      body.renderedAt != null
      && (!Number.isFinite(Number(body.renderedAt)) || Number(body.renderedAt) < 0)
    ) {
      return jsonResponse(400, {
        error: 'renderedAt must be a non-negative epoch millisecond number',
        code: 'INVALID_INPUT',
      });
    }

    // The server clock, never the caller's: expiry, pass timestamps,
    // the delivery instant and the hold record all trust this one
    // value, so a forged `now` cannot make an expired project
    // deliverable or backdate the bill.
    const now = Date.now();
    if (isExpired(project, now)) {
      // An outstanding delivery hold means a commit outcome is unknown,
      // and the expiry alarm can still settle it into DELIVERED — a 410
      // here would tell the caller their PAID delivery died. Resolve
      // before answering: a settled hold falls through to the replay
      // path below (the exact bytes recover the receipt read-only), a
      // still-unknown outcome stays retryable, and only a cleared hold
      // makes expiry an honest answer.
      if (project.state === STATES.OPEN && project.deliveryHold) {
        const resolution = await this.resolveDeliveryHold(project);
        if (resolution.outcome === 'pending') {
          await this.scheduleNextAlarm(project).catch(() => {});
          return jsonResponse(503, {
            error: 'delivery settlement is unresolved — retry the same delivery; it cannot be charged twice',
            code: 'BILLING_UNAVAILABLE',
          });
        }
        project = resolution.project;
        if (project.state !== STATES.DELIVERED) {
          return jsonResponse(410, { error: 'project has expired', code: 'PROJECT_EXPIRED' });
        }
      } else {
        return jsonResponse(410, { error: 'project has expired', code: 'PROJECT_EXPIRED' });
      }
    }

    // ── validate and measure the artifact FIRST ──────────────────────
    // Decoding precedes every delivery-time revision save: a rejected
    // payload must not persist replacement markdown or a pass. The
    // measured page count (always readable — decodePdfBody rejects
    // PDFs the parser cannot measure) is the page term for the
    // passes below and for the final price; declared pages are never
    // the bill's basis.
    const decoded = await this.decodePdfBody(body);
    if (decoded instanceof Response) return decoded;
    const validatedBytes = decoded.bytes;
    const measuredSha256 = await sha256Hex(validatedBytes);
    const measuredPages = decoded.pageCount;

    if (project.state === STATES.DELIVERED) {
      // The artifact digest is the delivery's idempotency key. An exact
      // replay is not a second delivery: it performs no pass, no bucket
      // write, no authorize and no commit — it returns the settlement
      // already recorded on the ledger. Different bytes remain the old
      // 409 second-delivery refusal.
      const recordedPdf = await this.state.storage.get(KEY_PDF);
      const event = getBillableEvent(project);
      if (!event || !recordedPdf || recordedPdf.stored !== true || recordedPdf.sha256 !== measuredSha256) {
        return jsonResponse(409, {
          error: `project is ${project.state}`,
          code: 'ILLEGAL_TRANSITION',
        });
      }
      let retentionArmed = false;
      try {
        retentionArmed = typeof this.state.storage.getAlarm === 'function'
          && (await this.state.storage.getAlarm()) !== null;
      } catch {
        retentionArmed = false;
      }
      return jsonResponse(200, {
        project: summarise(project),
        retentionArmed,
        event,
        receipt: {
          eventId: event.eventId,
          micros: event.micros,
          formatted: formatMicrosAmount(event.micros, project.rate.currency),
          duplicate: true,
        },
        pdf: recordedPdf,
        url: this.env.PUBLIC_BASE_URL
          ? `${String(this.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/v1/projects/${encodeURIComponent(project.id)}/document.pdf`
          : null,
        rail: 'creds',
      });
    }

    // A recorded delivery hold means an earlier attempt's commit
    // outcome is UNKNOWN — holds are only cleared on definitive
    // outcomes. While one stands, only the identical revision may
    // retry: the reservation covers exactly the units it was
    // authorized for, and different bytes must never store or settle
    // against it. This check runs BEFORE any pass is recorded, so a
    // rejected revision cannot mutate the project into a state no
    // retry can satisfy.
    const outstandingHold = project.deliveryHold;
    const holdOutstanding = Boolean(
      outstandingHold && outstandingHold.reservationId && outstandingHold.accountId,
    );
    if (holdOutstanding) {
      const markdownUnchanged = typeof body.markdown !== 'string' || body.markdown === project.markdown;
      if (!markdownUnchanged || styleDiffers(body.style, project.style)) {
        return jsonResponse(409, {
          error: 'a delivery is already in progress for a different revision — retry the same delivery or abandon the project',
          code: 'DELIVERY_IN_PROGRESS',
        });
      }
      // The reservation also binds the artifact itself: the digest was
      // persisted before the first bucket write, so a retry carrying
      // different bytes is a different delivery — reject it rather
      // than store or settle bytes the hold never covered. A record
      // without a digest (crash before the first write) binds nothing.
      const recordedPdf = await this.state.storage.get(KEY_PDF);
      if (
        recordedPdf
        && typeof recordedPdf.sha256 === 'string'
        && recordedPdf.sha256 !== measuredSha256
      ) {
        return jsonResponse(409, {
          error: 'a delivery is already in progress for different PDF bytes — retry the same delivery or abandon the project',
          code: 'DELIVERY_IN_PROGRESS',
        });
      }
    }

    // Replacement markdown is metered HERE, at the billing boundary,
    // whatever the caller did: delivering different (e.g. larger)
    // content than the last checked revision records a content pass
    // and re-prices from the new document before any price or wallet
    // call is made. Identical markdown adds no pass.
    if (typeof body.markdown === 'string' && body.markdown !== project.markdown) {
      const { complexity } = documentComplexityFor(body.markdown, measuredPages);
      let passed;
      try {
        passed = recordPass(project, {
          kind: 'content',
          now,
          document: { units: complexity.units },
          style: body.style,
        });
      } catch (err) {
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        throw err;
      }
      project = { ...passed.project, markdown: body.markdown };
      await this.save(project);
    } else if (styleDiffers(body.style, project.style)) {
      // A style override at delivery with unchanged content: record a
      // style pass re-priced from THIS layout (its authoritative page
      // count), so the billed style is the delivered style. Repeating
      // the already-effective style adds no pass.
      const { complexity } = documentComplexityFor(project.markdown, measuredPages);
      try {
        const passed = recordPass(project, {
          kind: 'style',
          now,
          document: { units: complexity.units },
          style: body.style,
        });
        project = passed.project;
        await this.save(project);
      } catch (err) {
        if (err instanceof ProjectError) {
          return jsonResponse(statusForCode(err.code), {
            error: err.message,
            code: err.code,
          });
        }
        throw err;
      }
    }
    // ── measured re-price (safety net) ───────────────────────────────
    // The passes above already priced from the measured count; this
    // delta adjustment covers any path that did not (and keeps the
    // base honest if the branches above change). It touches only the
    // document base — passes keep their weights.
    if (measuredPages > 0) {
      const { complexity } = documentComplexityFor(project.markdown, measuredPages);
      if (complexity.units !== project.baseUnits) {
        const ledger = project.pendingLedger.slice();
        if (ledger.length) {
          const last = ledger.length - 1;
          ledger[last] = { ...ledger[last], documentUnits: complexity.units };
        }
        project = {
          ...project,
          baseUnits: complexity.units,
          units: roundUnits(project.units + (complexity.units - project.baseUnits)),
          pages: measuredPages,
          pageCountSource: 'measured',
          pendingLedger: ledger,
        };
      }
    }

    const units = project.units;

    // The outstanding hold was authorized for exactly its recorded
    // units. Same revision but a different measured page count is a
    // different intent — reject before any bytes are stored, rather
    // than settle a quantity the reservation never covered.
    if (holdOutstanding && Number(outstandingHold.units) !== units) {
      return jsonResponse(409, {
        error: 'a delivery is already in progress for a different revision — retry the same delivery or abandon the project',
        code: 'DELIVERY_IN_PROGRESS',
      });
    }

    // ── admit ────────────────────────────────────────────────────────
    // An outstanding hold means an earlier commit's outcome is still
    // unknown: its reservation was authorized for exactly these units,
    // so the fresh quote/budget checks below apply ONLY when creating
    // a new authorization. An identical retry resolves the existing
    // reservation directly — the wallet dedups on reservationId and
    // the budget cap still rides the commit as maxMicros.
    let hold = project.deliveryHold || null;
    const reusingHold = holdOutstanding && hold !== null;
    let authoritativeMicros = Number.isFinite(project.estimate && project.estimate.micros)
      ? project.estimate.micros
      : 0;
    if (!reusingHold) {
      // ── the budget cap, against the wallet's own price ────────────
      // The estimate is quoted fresh from the rate card: the cap must
      // be checked against what the commit will actually charge, not
      // the rate snapshot the project opened with (the card can be
      // re-priced between open and deliver).
      authoritativeMicros = units > 0 ? await quoteOp(this.env, BILLING_OP, units) : 0;
      if (authoritativeMicros > project.budget.micros) {
        return jsonResponse(402, {
          error: 'the metered total exceeds the budget',
          code: 'BUDGET_EXCEEDED',
          budget: project.budget,
          micros: authoritativeMicros,
          formatted: formatMicrosAmount(authoritativeMicros, project.rate.currency),
        });
      }
      // Refresh the rate snapshot to the card's current rate so the
      // billable transition below prices what the wallet will charge.
      const currentMicrosPerUnit = await quoteOp(this.env, BILLING_OP, 1);
      if (currentMicrosPerUnit !== project.rate.microsPerUnit) {
        project = {
          ...project,
          rate: { microsPerUnit: currentMicrosPerUnit, currency: project.rate.currency },
        };
      }
    } else {
      // Hold reuse: no fresh quote or budget gate — the reservation
      // already covers exactly these units, and a quote outage must
      // not block the settlement replay. The rate snapshot must not be
      // refreshed either: the first commit may already have landed with
      // only its response lost, and a card increase since then must not
      // trip deliverProject's local guard before the wallet can return
      // that settled duplicate. The commit still carries maxMicros, so
      // a commit that never landed cannot overrun the budget.
    }

    // ── validate the billable transition BEFORE reserving or staging ──
    // deliverProject is pure — its budget invariant and input validation
    // cost nothing to run here, and running them here means a rejection
    // fails cheaply: no wallet hold created, no bytes staged, nothing
    // for terminal cleanup to sweep. Computed but NOT yet persisted:
    // the wallet commit must still land before the project may read
    // DELIVERED, or a failed commit would hand out a free PDF.
    const result = deliverProject(project, {
      now,
      // A hold replay settles the revision the reservation was opened
      // for — its recorded renderedAt, not whatever this retry claims.
      // A new delivery takes the validated body value.
      renderedAt: reusingHold
        ? heldRenderedAt(hold)
        : (Number.isFinite(Number(body.renderedAt)) ? Number(body.renderedAt) : undefined),
    });

    if (!reusingHold) {
      // The worker injects the caller's creds_live_ key as billingKey —
      // in a header so it never inflates the size-capped body; the body
      // field remains as the fallback direct-DO callers (tests) use.
      const headerKey = request.headers.get('X-Billing-Key');
      const billingKey = typeof headerKey === 'string' && headerKey
        ? headerKey
        : (typeof body.billingKey === 'string' ? body.billingKey : '');
      if (!billingKey) {
        return jsonResponse(400, {
          error: 'deliver requires the caller billing key (billingKey)',
          code: 'INVALID_INPUT',
        });
      }
      hold = await authorizeOp(this.env, billingKey, BILLING_OP, units);
      project = {
        ...project,
        deliveryHold: {
          reservationId: hold.reservationId,
          accountId: hold.accountId,
          units,
          at: now,
          // Carried so a settlement resolved later (alarm/abandon)
          // can stamp the same renderedAt the delivery attempted.
          renderedAt: Number.isFinite(Number(body.renderedAt))
            ? Number(body.renderedAt)
            : null,
        },
      };
      await this.save(project);
      // Arm recovery NOW, before the byte staging below: while the hold
      // stands unresolved the next deadline is 60s out, and an isolate
      // death mid-upload must not leave the settlement waiting on the
      // 24h expiry alarm. scheduleNextAlarm keeps any earlier deadline.
      await this.scheduleNextAlarm(project).catch(() => {});
    }

    // ── the bytes ────────────────────────────────────────────────────
    const key = this.r2Key(project.id);
    const bytes = validatedBytes;
    // A retry whose artifact is already durable must not rewrite it:
    // rewriting would clobber the stored marker back to false and
    // re-put identical bytes for nothing. The digest guard above
    // already proved this is the same artifact the hold covers.
    const existingPdf = await this.state.storage.get(KEY_PDF);
    let pdfMeta;
    if (existingPdf && existingPdf.stored === true && existingPdf.sha256 === measuredSha256) {
      pdfMeta = existingPdf;
    } else {
      pdfMeta = {
        key,
        stored: false,
        size: bytes.byteLength,
        // Measured server-side over the stored bytes. A caller-supplied
        // sha256/pageCount is never recorded: assertions are not
        // measurements, and the receipt's determinism claim rests on
        // this being computed here.
        sha256: measuredSha256,
        pageCount: measuredPages > 0
          ? measuredPages
          : (Number.isFinite(Number(body.pageCount)) ? Number(body.pageCount) : null),
      };
      // Cleanup intent BEFORE the bucket write: if this isolate dies
      // between the two writes, the deterministic key is already
      // recorded, so terminal cleanup can always find the object.
      await this.state.storage.put(KEY_PDF, pdfMeta);
      await this.env.PDF_BUCKET.put(key, bytes, {
        httpMetadata: { contentType: 'application/pdf' },
        customMetadata: {
          projectId: project.id,
          eventId: billableEventId(project.id, project.rendererVersion),
          units: String(project.units),
        },
      });
      pdfMeta.stored = true;
      await this.state.storage.put(KEY_PDF, pdfMeta);
    }

    // ── settle: commit the reservation at the actual units ───────────
    // Mark the commit as SUBMITTED before the RPC leaves: the marker
    // is the durable evidence that separates a reservation whose
    // outcome is unknown (resolve by replaying the commit) from one
    // that was never sent (release it). It is written while the hold
    // is still recorded, so a failed save aborts BEFORE the commit —
    // exactly the unsubmitted case.
    if (project.deliveryHold && project.deliveryHold.commitAttempted !== true) {
      project = {
        ...project,
        deliveryHold: { ...project.deliveryHold, commitAttempted: true },
      };
      await this.save(project);
    }
    // Arm recovery while the outcome is still unknown — BEFORE the
    // commit is sent, so an isolate death mid-RPC or a failed project
    // save afterwards still leaves a scheduled replay of this same
    // reservation. scheduleNextAlarm keeps any earlier deadline
    // (expiry, cleanup); the post-settle arm below switches to
    // retention.
    await this.scheduleNextAlarm(project).catch(() => {});

    // Awaited before any release for the same hold. The wallet prices
    // the commit itself, so the project budget rides along as a hard
    // cap: a rate-card move between the quote above and this commit
    // can never debit past it. An unknown outcome — transport null OR
    // an infrastructure 5xx — means the wallet may have settled it, so
    // the hold and the stored bytes stay: a retry reuses the same
    // reservationId and commits dedup on it. Only a definitive ok:false
    // releases the hold and removes the bytes.
    const committed = await commitOp(this.env, hold, BILLING_OP, units, budgetCapMicros(project));
    if (isCommitOutcomeUnknown(committed)) {
      return jsonResponse(503, {
        error: 'creds.im billing commit outcome is unknown — retry the same delivery; it cannot be charged twice',
        code: 'BILLING_UNAVAILABLE',
      });
    }
    if (committed.ok !== true) {
      await releaseHold(this.env, hold);
      // Clear the hold BEFORE removing the bytes: a replay that lands
      // between the two must not find a commitAttempted hold whose
      // PDF is already gone. The save failing aborts before any
      // deletion — the hold stays and the resolver replays the same
      // definitive rejection.
      project = { ...project, deliveryHold: null };
      await this.save(project);
      const cleaned = await this.deletePdf();
      if (!cleaned) await this.scheduleNextAlarm(project);
      throw toBillingError(committed);
    }

    // The charge is the wallet's own number, not the local estimate:
    // the rate card may have moved between open and deliver.
    const chargedMicros = Number.isFinite(Number(committed.chargedMicros))
      ? Number(committed.chargedMicros)
      : authoritativeMicros;
    result.event.micros = chargedMicros;

    const next = { ...result.project, deliveryHold: null };
    await this.save(next);

    // Arm the alarm for whatever is due next: delivered-PDF retention.
    // A failed alarm write must not hide a settled delivery behind a
    // 500 — the charge already landed and the project is DELIVERED.
    // The caller learns retention was not armed; without it the
    // delivered bytes simply persist past the retention window.
    let retentionArmed = true;
    try {
      await this.scheduleNextAlarm(next);
    } catch {
      retentionArmed = false;
    }

    return jsonResponse(200, {
      project: summarise(next),
      retentionArmed,
      event: result.event,
      receipt: {
        eventId: result.event.eventId,
        micros: chargedMicros,
        formatted: formatMicrosAmount(chargedMicros, project.rate.currency),
        duplicate: committed.duplicate === true,
      },
      pdf: pdfMeta,
      // The artifact URL, when the deployment publishes one. The MCP
      // tool hands this to the agent, which is what makes the delivered
      // PDF openable rather than a hash in a receipt.
      url: this.env.PUBLIC_BASE_URL
        ? `${String(this.env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/v1/projects/${encodeURIComponent(project.id)}/document.pdf`
        : null,
      rail: 'creds',
    });
  }

  async handleAbandon(request) {
    const body = await readJson(request).catch(() => ({}));
    let project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    const ownership = mutationOwnershipResponse(project, request, body);
    if (ownership) return ownership;
    // An outstanding delivery hold means a commit outcome is unknown:
    // resolve it before the project may terminate. A landed charge
    // completes the delivery (the customer paid — abandonment must
    // not erase it), a definitive rejection clears the way, and a
    // still-unknown outcome refuses the abandon rather than releasing
    // a hold that may already have settled.
    const resolution = await this.resolveDeliveryHold(project);
    if (resolution.outcome === 'pending') {
      await this.scheduleNextAlarm(project).catch(() => {});
      return jsonResponse(503, {
        error: 'delivery settlement is unresolved — retry the abandon; nothing was released or deleted',
        code: 'BILLING_UNAVAILABLE',
      });
    }
    project = resolution.project;
    if (project.state === STATES.DELIVERED) {
      return jsonResponse(409, {
        error: 'the delivery settled — the project cannot be abandoned',
        code: 'ILLEGAL_TRANSITION',
        project: summarise(project),
      });
    }
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now();
    const result = abandonProject(project, { now });
    const next = { ...result.project, deliveryHold: null };
    await this.save(next);
    // A crashed delivery may have left a wallet hold: release it.
    // Best-effort — an unreleased reservation expires on its own TTL.
    await this.releaseDeliveryHold(project);
    const cleaned = await this.deletePdf();
    if (!cleaned) {
      // Bytes cleanup failed: the record is kept, and the alarm
      // retries the delete. The abandonment itself still stands.
      await this.state.storage.setAlarm(now + 60000);
    }
    return jsonResponse(200, {
      project: summarise(next),
      event: null,
      billed: false,
    });
  }

  /** The delivered bytes, for the artifact URL. Delivered projects only:
   * an abandoned/expired project whose cleanup is still pending must
   * not keep serving its bytes. A caller identified by accountId must
   * own the project; the signed-token path arrives without one and is
   * authorised by the token itself. The guard therefore compares only
   * when BOTH sides are named — tightening it to `owner !== caller`
   * would 404 every legitimate token-path read, and an ownerless
   * ('anonymous') project is unreachable in practice anyway: Durable
   * Objects are not internet-facing and the worker injects an account
   * on every open. */
  async handleDocument(request) {
    const project = await this.load();
    const pdf = await this.state.storage.get(KEY_PDF);
    if (!project || project.state !== STATES.DELIVERED || !pdf || !this.env.PDF_BUCKET) {
      return jsonResponse(404, { error: 'no document', code: 'NOT_FOUND' });
    }
    const aid = request ? new URL(request.url).searchParams.get('accountId') : null;
    if (namedAccountId(aid) && namedAccountId(project.accountId)
      && namedAccountId(aid) !== namedAccountId(project.accountId)) {
      return jsonResponse(404, { error: 'no document', code: 'NOT_FOUND' });
    }
    const object = await this.env.PDF_BUCKET.get(pdf.key);
    if (!object) {
      return jsonResponse(404, { error: 'the document has been deleted', code: 'NOT_FOUND' });
    }
    const bytes = typeof object?.arrayBuffer === 'function' ? await object.arrayBuffer() : object;
    // RFC 5987: the ASCII fallback is sanitised even for legacy ids
    // created before the open-time charset rule; filename* carries
    // the exact name. A raw id in the header could otherwise break
    // (or, on lenient runtimes, inject into) the response.
    const safeId = String(project.id).replace(/[^A-Za-z0-9._-]/gu, '_');
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeId}.pdf"; filename*=UTF-8''${encodeURIComponent(`${project.id}.pdf`)}`,
        'Cache-Control': 'private, max-age=300',
      },
    });
  }

  async handleStatus(request) {
    const project = await this.load();
    if (!project) {
      return jsonResponse(404, { error: 'no such project', code: 'NOT_FOUND' });
    }
    /* Ownership gates the whole status read, not just the markdown
     * field: units, passes, budget and the billable event are the
     * owner's account data. `include=markdown` stays a field selector
     * on top of that — it never substitutes for ownership. The signed
     * download-token path never reaches this handler. */
    const owner = namedAccountId(project.accountId);
    const caller = callerAccountId(request, null);
    if (owner && caller !== owner) {
      return jsonResponse(409, {
        error: 'accountId does not own this project',
        code: 'PROJECT_OWNERSHIP_CONFLICT',
      });
    }
    /* The document itself is not part of the public shape — but the caller
     * that owns the project may need it back to render a delivery, and the
     * same credential guards both. Ask for it explicitly. */
    const include = request
      ? new URL(request.url).searchParams.get('include')
      : null;
    const payload = {
      project: summarise(project),
      pending: pendingUsage(project),
      event: getBillableEvent(project),
    };
    if (include === 'markdown') payload.markdown = project.markdown;
    /* Settlement recovery is owner data too: a delivery whose commit
     * outcome is still unknown is flagged so the caller waits instead
     * of rerendering, and a DELIVERED project exposes its settled
     * artifact — the recovery path for a caller whose delivery response
     * was lost. The URL is the key-gated document route; the worker
     * bakes a short-lived download token into it on the way out, the
     * same as it does for delivery responses. */
    if (project.deliveryHold) payload.settlementPending = true;
    if (project.state === STATES.DELIVERED) {
      const pdfMeta = await this.state.storage.get(KEY_PDF);
      if (pdfMeta && pdfMeta.stored === true) {
        payload.artifact = {
          sha256: pdfMeta.sha256,
          pageCount: pdfMeta.pageCount,
          size: pdfMeta.size,
          url: this.artifactUrl(project),
        };
      }
    }
    return jsonResponse(200, payload);
  }

  /* ── the alarm: TTL expiry ───────────────────────────────────────── */

  /**
   * The alarm is the single scheduled deadline. It fires for whichever
   * is due first — project expiry, delivered-PDF retention, or a failed
   * PDF cleanup — then re-arms itself for the next deadline. Serialized
   * with fetch mutations so an alarm can never race a delivery.
   *
   * Expiry is treated as abandonment: the pending ledger is voided, no
   * billable event is produced, any crashed delivery's wallet hold is
   * released, and the delivered bytes are deleted. Delivery retention
   * is the same purge, later: bytes and markdown go, the billing
   * record (event, ledgers) stays.
   */
  async alarm() {
    return this._serialized(async () => {
      let project = await this.load();
      if (!project) return;

      const now = Date.now();

      if (project.state === STATES.OPEN) {
        // A delivery hold means a commit outcome is unknown: resolve
        // it before expiry may void the project or cleanup may purge
        // the bytes — a landed charge completes the delivery, a
        // definitive rejection clears the way, and a still-unknown
        // outcome keeps everything for the next alarm.
        const resolveIfHeld = async () => {
          if (!project.deliveryHold) return 'none';
          const resolution = await this.resolveDeliveryHold(project);
          if (resolution.outcome === 'pending') {
            await this.state.storage.setAlarm(now + 60000);
            return 'pending';
          }
          project = resolution.project;
          if (project.state === STATES.DELIVERED) {
            await this.scheduleNextAlarm(project);
            return 'delivered';
          }
          return resolution.outcome;
        };
        if (isExpired(project, now)) {
          const gate = await resolveIfHeld();
          if (gate === 'pending' || gate === 'delivered') return;
          const result = expireProject(project, { now });
          const next = { ...result.project, deliveryHold: null };
          await this.save(next);
          await this.releaseDeliveryHold(project);
          const cleaned = await this.deletePdf();
          if (!cleaned) {
            await this.state.storage.setAlarm(now + 60000);
            return;
          }
          await this.scheduleNextAlarm(next);
          return;
        }
        // Fired early (a cleanup/settlement retry): resolve any
        // outstanding hold, then purge orphaned delivery bytes if a
        // failed commit left any, then re-arm expiry.
        const gate = await resolveIfHeld();
        if (gate === 'pending' || gate === 'delivered') return;
        if (await this.state.storage.get(KEY_PDF)) {
          const cleaned = await this.deletePdf();
          if (!cleaned) {
            await this.state.storage.setAlarm(now + 60000);
            return;
          }
        }
        await this.scheduleNextAlarm(project);
        return;
      }

      if (project.state === STATES.DELIVERED) {
        const due = Number(project.deliveredAt) + this.retentionMs();
        if (now >= due) {
          const cleaned = await this.deletePdf();
          if (project.markdown) {
            project = { ...project, markdown: '' };
            await this.save(project);
          }
          if (!cleaned) {
            await this.state.storage.setAlarm(now + 60000);
            return;
          }
        }
        await this.scheduleNextAlarm(project);
        return;
      }

      // ABANDONED / EXPIRED: a stray delivery hold is residue — resolve
      // it (release + purge, never a commit on a terminal project) —
      // then retry any failed bytes cleanup.
      if (project.deliveryHold) {
        const resolution = await this.resolveDeliveryHold(project);
        project = resolution.project;
      }
      if (await this.state.storage.get(KEY_PDF)) {
        const cleaned = await this.deletePdf();
        if (!cleaned) {
          await this.state.storage.setAlarm(now + 60000);
          return;
        }
      }
      await this.scheduleNextAlarm(project);
    });
  }

  /**
   * Delete the delivered bytes from R2. The KEY_PDF cleanup record is
   * removed ONLY after the bucket delete succeeds: on failure the
   * record stays (and the alarm retries), so a rejected delete can
   * never orphan an object nobody remembers. If the record itself is
   * missing, the deterministic per-project key is still deleted —
   * the key is derivable from the project id alone. Returns true
   * when there is nothing left to clean.
   */
  async deletePdf() {
    const pdf = await this.state.storage.get(KEY_PDF);
    let key = pdf && pdf.key;
    if (!key) {
      const project = await this.load().catch(() => null);
      if (project) key = this.r2Key(project.id);
    }
    if (!key) return true;
    if (!this.env.PDF_BUCKET) {
      if (pdf) await this.state.storage.delete(KEY_PDF);
      return true;
    }
    // Mark the record unstored BEFORE removing the object: a crash
    // between the two must never leave stored:true pointing at bytes
    // that no longer exist — a delivery replay would skip the rewrite
    // and commit a charge for an artifact nobody can open. If the
    // marker cannot be written, keep the object: deleting it anyway
    // would create exactly that window.
    if (pdf) {
      try {
        await this.state.storage.put(KEY_PDF, { ...pdf, stored: false });
      } catch {
        return false;
      }
    }
    try {
      await this.env.PDF_BUCKET.delete(key);
    } catch {
      return false;
    }
    if (pdf) {
      try {
        await this.state.storage.delete(KEY_PDF);
      } catch {
        return false;
      }
    }
    return true;
  }
}

/**
 * The complexity of a document, and where its page count came from.
 *
 * The page count MUST be the paginated count when the caller has one — a
 * word-count estimate is a fallback for a preview, and the source is
 * reported so a quote never quietly guesses. A quote that guesses the
 * page count cannot price a lengthy document honestly.
 *
 * @param {string} markdown
 * @param {number} [pages] the authoritative, paginated page count
 */
function documentComplexityFor(markdown, pages) {
  const counts = countDocumentComplexity(markdown);
  const authoritative = Number(pages);
  // Only a positive INTEGER is an authoritative page count. A fraction
  // like 0.5 used to floor to a reported-as-paginated 0; invalid counts
  // fall back to the estimate and say so.
  const pageCountSource = Number.isInteger(authoritative) && authoritative > 0
    ? 'paginated'
    : 'estimated';
  if (pageCountSource === 'paginated') {
    counts.pages = authoritative;
  }
  return { counts, complexity: computeComplexity(counts), pageCountSource };
}

/* ── helpers ──────────────────────────────────────────────────────────── */

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function readJson(request) {
  try {
    const text = await readCappedText(request);
    if (!text) return {};
    const parsed = JSON.parse(text);
    // A JSON null/array/string body parses fine and then throws on
    // property reads in the handlers. Treat non-object bodies as an
    // empty body so dispatch returns a typed 400, not a 500.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

/**
 * Project ownership: the creds.im account bound at open. Two
 * present-but-different identities always conflict; a named project
 * also cannot be re-opened anonymously. (The presented key is already
 * authenticated by the worker — accountId is tenancy binding, not
 * authentication.)
 */
function namedAccountId(value) {
  return typeof value === 'string' && value.trim() && value.trim() !== 'anonymous'
    ? value.trim()
    : undefined;
}

/**
 * The caller's account identity, from whichever channel carried it:
 * the worker forwards it as an `accountId` query parameter (which
 * survives an unparseable body) and also injects it into the JSON
 * body. Direct DO calls may supply either.
 */
function callerAccountId(request, body) {
  const fromQuery = request ? new URL(request.url).searchParams.get('accountId') : null;
  return namedAccountId(fromQuery) || namedAccountId(body && body.accountId);
}

function ownershipConflict(ownerAccountId, callerAccountId) {
  const owner = namedAccountId(ownerAccountId);
  const caller = namedAccountId(callerAccountId);
  return Boolean(owner || caller) && owner !== caller;
}

/**
 * Mutation guard: the worker always forwards the identified account,
 * so a mutation against a project owned by a different account is a
 * conflict. A project bound to an account fails CLOSED when no caller
 * identity arrives at all — an unparseable body must not downgrade an
 * authenticated abandon/pass/deliver into an anonymous one. Direct DO
 * calls in tests may omit the identity only for unowned projects.
 */
function mutationOwnershipResponse(project, request, body) {
  const caller = callerAccountId(request, body);
  const owner = namedAccountId(project.accountId);
  if (owner && caller === undefined) {
    return jsonResponse(409, {
      error: 'accountId does not own this project',
      code: 'PROJECT_OWNERSHIP_CONFLICT',
    });
  }
  if (caller === undefined || caller === owner) return null;
  return jsonResponse(409, {
    error: 'accountId does not own this project',
    code: 'PROJECT_OWNERSHIP_CONFLICT',
  });
}

/**
 * Whether a delivery-time style patch differs from the project's
 * recorded style. Undefined values never count as a difference.
 */
function styleDiffers(style, recorded) {
  if (!style || typeof style !== 'object' || Array.isArray(style)) return false;
  return Object.entries(style).some(
    ([key, value]) => value !== undefined && (!recorded || recorded[key] !== value),
  );
}

/**
 * The project budget as a hard cap for the wallet commit, in micros.
 * Undefined when the project predates wallet-era budgets — the
 * walletEraGuard has already refused those mutations.
 */
function budgetCapMicros(project) {
  const micros = project && project.budget && project.budget.micros;
  return Number.isFinite(micros) ? micros : undefined;
}

/**
 * Map a BillingError code onto this worker's error-code vocabulary.
 */
function billingWireCode(code) {
  switch (code) {
    case 'unauthorized':
      return 'UNAUTHORIZED';
    case 'forbidden':
      return 'FORBIDDEN';
    case 'insufficient_credits':
      return 'INSUFFICIENT_CREDITS';
    case 'budget_exceeded':
      return 'BUDGET_EXCEEDED';
    case 'billing_unavailable':
      return 'BILLING_UNAVAILABLE';
    default:
      return 'BILLING_ERROR';
  }
}

/** SHA-256 hex over the delivered bytes — measured, never caller-supplied. */
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* JSON bodies are capped while streaming: an unbounded read lets a
 * caller exhaust the isolate before any handler validation runs. A
 * body over the cap reads as empty, so handlers answer their typed
 * 400s instead of a 500. 16 MB comfortably covers a base64 PDF. */
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

async function readCappedText(request) {
  if (!request || !request.body || typeof request.body.getReader !== 'function') {
    const text = await request.text();
    return text.length > MAX_JSON_BODY_BYTES ? null : text;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      try { await reader.cancel(); } catch { /* already closed */ }
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function statusForCode(code) {
  switch (code) {
    case 'INVALID_INPUT':
      return 400;
    case 'ILLEGAL_TRANSITION':
      return 409;
    case 'PROJECT_OWNERSHIP_CONFLICT':
      return 409;
    case 'PROJECT_EXPIRED':
      return 410;
    case 'BUDGET_EXCEEDED':
      return 402;
    case 'CEILING_EXCEEDED':
      return 500;
    default:
      return 400;
  }
}

/** The public shape of a project — no markdown, no internals. */
function summarise(project) {
  return {
    id: project.id,
    state: project.state,
    accountId: project.accountId,
    rail: project.rail,
    style: project.style || {},
    rendererVersion: project.rendererVersion,
    rate: project.rate,
    estimate: project.estimate,
    budget: project.budget,
    pageCountSource: project.pageCountSource || 'estimated',
    units: project.units,
    baseUnits: project.baseUnits,
    counters: project.counters,
    passes: project.passes,
    pendingReQuote: project.pendingReQuote,
    openedAt: project.openedAt,
    expiresAt: project.expiresAt,
    deliveredAt: project.deliveredAt,
    endedAt: project.endedAt,
  };
}

/* The renderedAt a hold recorded at authorization: absent stays
 * undefined, an explicit 0 is preserved, anything non-numeric drops. */
function heldRenderedAt(hold) {
  if (!hold || hold.renderedAt == null) return undefined;
  const n = Number(hold.renderedAt);
  return Number.isFinite(n) ? n : undefined;
}

function base64ToBytes(b64) {
  const raw = String(b64 || '');
  if (typeof atob === 'function') {
    try {
      const binary = atob(raw);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      return new Uint8Array(0);
    }
  }
  try {
    return new Uint8Array(Buffer.from(raw, 'base64'));
  } catch {
    return new Uint8Array(0);
  }
}

export {
  WEIGHTS,
  estimatePages,
  documentComplexityFor,
};
