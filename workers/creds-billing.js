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
 * Shared client for the creds-billing BillingRPC service binding.
 *
 * Every metered flatwrite worker binds creds-billing as
 *   { binding: "BILLING", service: "creds-billing", entrypoint: "BillingRPC" }
 * and calls its methods as plain async functions:
 *
 *   identify(presentedKey)                      -> { ok, accountId, keyId } | { ok:false, status, code }
 *   quote(service, op, quantity)                -> { ok, micros } | { ok:false, status, code }
 *   authorize(presentedKey, {service, op, quantity}) -> { ok, accountId, keyId, reservationId, estimateMicros } | { ok:false, ... }
 *   commit(reservationId, accountId, {service, op, quantity}) -> { ok, chargedMicros, availableMicros, duplicate } | { ok:false, ... }
 *   release(reservationId, accountId)           -> { ok:true } | { ok:false, ... }
 *
 * The contract is fail-closed: every non-ok result is thrown as a
 * BillingError carrying the HTTP status and machine code the caller
 * maps into its own error shape. A missing binding or a thrown RPC is
 * billing_unavailable (503) — never a silent pass.
 */

export const CREDS_KEY_PREFIX = 'creds_live_';
export const BILLING_SERVICE = 'flatwrite';
export const TOP_UP_URL = 'https://billing.creds.im';

/**
 * The creds.im key a request presents, or null. Accepted on either
 * `Authorization: Bearer creds_live_…` or `X-Api-Key: creds_live_…`.
 * Anything else (the operator key, a bare Bearer token, nothing) is not
 * a creds key and falls through to the caller's other auth paths.
 */
export function presentedCredsKey(req) {
  const auth = req.headers.get('Authorization') || '';
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(auth.trim());
  if (bearer && bearer[1].startsWith(CREDS_KEY_PREFIX)) return bearer[1];
  const apiKey = req.headers.get('X-Api-Key') || '';
  if (apiKey.startsWith(CREDS_KEY_PREFIX)) return apiKey;
  return null;
}

/** A billing outcome that must reach the caller as an error response. */
export class BillingError extends Error {
  constructor(status, code, detail, extra = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }
}

const TOP_UP_DETAIL = `Not enough creds.im credit — top up at ${TOP_UP_URL}`;

// Map a BillingRPC { ok:false, status, code, ... } onto the worker-facing
// error vocabulary. 401 stays 401 (a bogus key must never surface as a
// credit problem), 402 carries the wallet's available balance, and
// anything unexpected fails closed as billing_unavailable.
export function toBillingError(result) {
  const status = result && typeof result.status === 'number' ? result.status : 503;
  switch (status) {
    case 401:
      return new BillingError(401, 'unauthorized', 'Unknown or invalid creds.im API key.');
    case 402:
      if (result.code === 'budget_exceeded') {
        return new BillingError(402, 'budget_exceeded',
          'The charge exceeds the project budget — raise the budget or reduce the document.');
      }
      return new BillingError(402, 'insufficient_credits', TOP_UP_DETAIL, {
        available_micros: result.availableMicros ?? null,
      });
    case 403:
      return new BillingError(403, 'forbidden', 'This creds.im key is not authorized for this operation.');
    case 400:
      // A malformed op/quantity is our bug, not the caller's.
      console.error('billing rpc rejected request:', result);
      return new BillingError(500, 'billing_error', 'Billing request was malformed.');
    default:
      return new BillingError(503, 'billing_unavailable', 'creds.im billing is unavailable — retry shortly.');
  }
}

async function call(env, method, args) {
  const billing = env && env.BILLING;
  if (!billing || typeof billing[method] !== 'function') {
    throw new BillingError(503, 'billing_unavailable', 'creds.im billing is not configured on this deployment.');
  }
  try {
    return await billing[method](...args);
  } catch (e) {
    console.error(`billing ${method} failed:`, e);
    throw new BillingError(503, 'billing_unavailable', 'creds.im billing is unavailable — retry shortly.');
  }
}

/**
 * identify(presentedKey) -> { accountId, keyId }.
 * The non-charging key/account lookup — resolves which creds.im account
 * owns a presented key so the caller can scope its own resources.
 */
export async function identifyKey(env, presentedKey) {
  const result = await call(env, 'identify', [presentedKey]);
  if (!result || result.ok !== true) throw toBillingError(result);
  return { accountId: result.accountId, keyId: result.keyId };
}

/**
 * quote(op, quantity) -> micros (integer micro-USD).
 * The exact non-charging price from the creds-billing rate card.
 */
export async function quoteOp(env, op, quantity = 1) {
  const result = await call(env, 'quote', [BILLING_SERVICE, op, quantity]);
  if (!result || result.ok !== true) throw toBillingError(result);
  return result.micros;
}

/**
 * authorize(presentedKey, op, quantity) -> { accountId, reservationId }.
 * The admission hold. `quantity` may be omitted for ops whose estimate
 * the rate card fixes (flatwrite.assist reserves its flat estimate).
 */
export async function authorizeOp(env, presentedKey, op, quantity) {
  const request = { service: BILLING_SERVICE, op };
  if (quantity !== undefined) request.quantity = quantity;
  const result = await call(env, 'authorize', [presentedKey, request]);
  if (!result || result.ok !== true) throw toBillingError(result);
  return { accountId: result.accountId, reservationId: result.reservationId };
}

/**
 * True when a commit result cannot prove whether the wallet settled.
 *
 * Transport failure (null) is only one ambiguous shape. BillingRPC maps
 * infrastructure failure to a structured 503, and that failure can occur
 * after the wallet transaction landed but before the reply came back.
 * Only client/business rejections are safe to treat as definitive: they
 * are evaluated before the wallet debit. Everything else — especially
 * 5xx and malformed responses — must be retried on the same reservation.
 */
export function isCommitOutcomeUnknown(result) {
  if (result == null) return true;
  if (result.ok === true) {
    // A success that cannot substantiate its charge is not definitive:
    // the wallet contract always carries chargedMicros, so a missing or
    // malformed one means the response itself cannot be trusted — the
    // same ambiguity rule as a 5xx. Recording a locally estimated amount
    // instead would fabricate a receipt the wallet never confirmed.
    const micros = result.chargedMicros;
    return !(typeof micros === 'number' && Number.isSafeInteger(micros) && micros >= 0);
  }
  const status = Number(result.status);
  return ![400, 401, 402, 403, 404].includes(status);
}

/**
 * commit(hold, op, quantity, maxMicros) -> the commit result.
 * Awaited by design — must land before any release attempt for the same
 * hold. A failed commit is returned, not thrown: the caller decides
 * whether the delivered work may go unbilled (it may not — see the
 * workers' finally-release pattern). `maxMicros` is an optional hard
 * cap the wallet enforces against the priced amount — a caller budget
 * that survives a rate-card move between quote and commit.
 */
export async function commitOp(env, hold, op, quantity = 1, maxMicros) {
  if (!hold || !hold.reservationId || !hold.accountId) return null;
  const request = { service: BILLING_SERVICE, op, quantity };
  if (Number.isFinite(maxMicros)) request.maxMicros = maxMicros;
  try {
    return await call(env, 'commit', [hold.reservationId, hold.accountId, request]);
  } catch (e) {
    console.error('billing commit failed:', e);
    return null;
  }
}

/**
 * settleOp(env, hold, op, quantity, opts) — commit with bounded retries
 * for STATELESS callers (render/assist/extract), which cannot persist
 * a hold across requests the way the deliver DO can.
 *
 * commitOp returns null when the call itself failed in transport: the
 * wallet may or may not have settled. A structured 5xx is ambiguous for
 * the same reason — BillingRPC can learn that its own reply failed only
 * after the wallet transaction landed. Commits dedup on reservationId,
 * so retrying the SAME reservation is safe and either recovers the
 * committed result or lands it now. Returns the first definitive/success
 * result, or null when every attempt's outcome stayed unknown.
 *
 * On null the caller must NOT release the hold: the reservation may
 * have settled, and releasing could orphan a real charge. It expires
 * on its own TTL instead.
 */
export async function settleOp(env, hold, op, quantity = 1, { attempts = 3, maxMicros } = {}) {
  let result = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    result = await commitOp(env, hold, op, quantity, maxMicros);
    if (!isCommitOutcomeUnknown(result)) return result;
  }
  return null;
}

/**
 * release(hold) — drop a hold without charging. Idempotent on the
 * billing side; failures only log — an unreleased reservation expires
 * on its own TTL.
 */
export async function releaseHold(env, hold) {
  if (!hold || !hold.reservationId || !hold.accountId) return;
  try {
    const result = await call(env, 'release', [hold.reservationId, hold.accountId]);
    if (!result || result.ok !== true) {
      console.error('billing release failed:', result);
    }
  } catch (e) {
    console.error('billing release failed:', e);
  }
}
