/**
 * Tab lease policy: which session may drive which tab.
 *
 * Rules:
 * - A tab with no lease (or an expired lease) may be claimed by any session.
 * - A tab leased to another session that is still alive is a conflict (`ownership_conflict`).
 * - A lease idle for longer than `LEASE_IDLE_TTL_MS` can be taken over; the previous owner is
 *   logged and gets `ownership_conflict` the next time it tries to use the tab.
 */

import { LEASE_IDLE_TTL_MS, LOG_PREFIX } from './config';
import { deleteLease, getLease, leasesOfSession, listLeases, putLease } from './session-store';
import type { TabLease } from './types';

export interface ClaimOptions {
  /** True when the claiming session just created the tab. */
  created?: boolean;
  callId?: string;
  turnId?: string;
  now?: number;
}

export type ClaimOutcome =
  | { ok: true; lease: TabLease; tookOverFrom?: string }
  | { ok: false; owner: TabLease };

/** A lease is alive while its tab has been used within the idle TTL. */
export function isLeaseAlive(lease: TabLease, now: number = Date.now()): boolean {
  return now - lease.lastUsedAt <= LEASE_IDLE_TTL_MS;
}

/**
 * Claim `tabId` for `sessionId`.
 * Returns the owning lease on conflict, so the caller can build an actionable error message.
 */
export function claimTab(
  sessionId: string,
  tabId: number,
  options: ClaimOptions = {},
): ClaimOutcome {
  const now = options.now ?? Date.now();
  const existing = getLease(tabId);
  let tookOverFrom: string | undefined;
  let createdBySession = options.created === true;

  if (existing) {
    if (existing.sessionId === sessionId) {
      // Re-claim by the same session keeps the original acquisition facts.
      createdBySession = existing.createdBySession || createdBySession;
    } else if (isLeaseAlive(existing, now)) {
      return { ok: false, owner: existing };
    } else {
      tookOverFrom = existing.sessionId;
      console.info(`${LOG_PREFIX} taking over expired lease`, {
        tabId,
        from: existing.sessionId,
        to: sessionId,
        idleMs: now - existing.lastUsedAt,
      });
    }
  }

  const sameSession = existing && existing.sessionId === sessionId;
  const lease: TabLease = {
    tabId,
    sessionId,
    createdBySession,
    acquiredAt: sameSession ? existing!.acquiredAt : now,
    lastUsedAt: now,
    lastCallId: options.callId ?? (sameSession ? existing!.lastCallId : undefined),
    lastTurnId: options.turnId ?? (sameSession ? existing!.lastTurnId : undefined),
    tookOverFrom,
  };
  putLease(lease);
  return { ok: true, lease, tookOverFrom };
}

/** Refresh `lastUsedAt`/`lastCallId` of a lease held by `sessionId`. */
export function touchLease(
  sessionId: string,
  tabId: number,
  options: { callId?: string; turnId?: string; now?: number } = {},
): void {
  const lease = getLease(tabId);
  if (!lease || lease.sessionId !== sessionId) return;
  const now = options.now ?? Date.now();
  putLease({
    ...lease,
    lastUsedAt: now,
    lastCallId: options.callId ?? lease.lastCallId,
    lastTurnId: options.turnId ?? lease.lastTurnId,
  });
}

/** Session id currently owning the tab, ignoring expiry (for diagnostics). */
export function getTabOwnerSessionId(tabId: number): string | null {
  return getLease(tabId)?.sessionId ?? null;
}

/** Session id allowed to drive the tab right now (expired leases count as free). */
export function getEffectiveTabOwner(tabId: number, now: number = Date.now()): string | null {
  const lease = getLease(tabId);
  if (!lease) return null;
  return isLeaseAlive(lease, now) ? lease.sessionId : null;
}

/** True when `sessionId` may drive `tabId` (own lease, expired lease, or no lease). */
export function isTabAvailableTo(
  sessionId: string,
  tabId: number,
  now: number = Date.now(),
): boolean {
  const owner = getEffectiveTabOwner(tabId, now);
  return owner === null || owner === sessionId;
}

/** Leases currently held by a session. */
export function listSessionLeases(sessionId: string): TabLease[] {
  return leasesOfSession(sessionId);
}

/**
 * Release leases held by `sessionId`.
 * With `createdOnly` only leases where the session created the tab are released.
 * Returns the released tab ids.
 */
export function releaseSessionLeases(
  sessionId: string,
  options: { createdOnly?: boolean } = {},
): number[] {
  const released: number[] = [];
  for (const lease of leasesOfSession(sessionId)) {
    if (options.createdOnly && !lease.createdBySession) continue;
    deleteLease(lease.tabId);
    released.push(lease.tabId);
  }
  if (released.length > 0) {
    console.info(`${LOG_PREFIX} released leases`, { sessionId, tabIds: released });
  }
  return released;
}

/** Release a single tab lease. */
export function releaseTabLease(tabId: number): void {
  deleteLease(tabId);
}

/** Move a lease when Chrome replaces a tab (prerender / instant pages). */
export function migrateTabLease(addedTabId: number, removedTabId: number): void {
  const lease = getLease(removedTabId);
  if (!lease) return;
  deleteLease(removedTabId);
  putLease({ ...lease, tabId: addedTabId, lastUsedAt: Date.now() });
  console.info(`${LOG_PREFIX} migrated lease`, { from: removedTabId, to: addedTabId });
}

/** Drop leases that have been idle past the TTL; their tabs simply become unowned. */
export function pruneExpiredLeases(now: number = Date.now()): number[] {
  const pruned: number[] = [];
  for (const lease of listLeases()) {
    if (isLeaseAlive(lease, now)) continue;
    deleteLease(lease.tabId);
    pruned.push(lease.tabId);
  }
  if (pruned.length > 0) {
    console.info(`${LOG_PREFIX} pruned expired leases`, { tabIds: pruned });
  }
  return pruned;
}
