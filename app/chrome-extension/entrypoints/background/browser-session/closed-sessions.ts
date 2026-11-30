/**
 * Tombstones for sessions the native server has explicitly closed.
 *
 * Purpose: `session_closed` is fire-and-forget and may arrive while a call of that session is
 * still awaiting something inside the dispatcher. Once the in-flight call resumes it must not
 * resurrect the closed session (session state, leases, current tab). Any call whose `callId` was
 * registered before the close is cancelled through its AbortController; the tombstone additionally
 * blocks state creation for that session id until it expires.
 *
 * Only `session_closed` messages from the native host create tombstones: idle cleanup and native
 * port disconnects must not block a future session with the same id. `DEFAULT_SESSION_ID` is never
 * tombstoned because the native server reuses it when the transport exposes no session id.
 */

import { DEFAULT_SESSION_ID } from 'chrome-mcp-shared';
import {
  CLOSED_SESSION_TOMBSTONE_TTL_MS,
  LOG_PREFIX,
  MAX_CLOSED_SESSION_TOMBSTONES,
} from './config';

interface ClosedSessionTombstone {
  sessionId: string;
  closedAt: number;
  reason?: string;
}

const tombstones = new Map<string, ClosedSessionTombstone>();

/** Drop expired tombstones and enforce the size cap (oldest first). */
function pruneTombstones(now: number): void {
  for (const [sessionId, tombstone] of tombstones) {
    if (now - tombstone.closedAt > CLOSED_SESSION_TOMBSTONE_TTL_MS) {
      tombstones.delete(sessionId);
    }
  }
  while (tombstones.size > MAX_CLOSED_SESSION_TOMBSTONES) {
    let oldest: ClosedSessionTombstone | undefined;
    for (const tombstone of tombstones.values()) {
      if (!oldest || tombstone.closedAt < oldest.closedAt) oldest = tombstone;
    }
    if (!oldest) break;
    tombstones.delete(oldest.sessionId);
  }
}

/**
 * Remember that `sessionId` was closed by the native host.
 * `DEFAULT_SESSION_ID` is ignored: it is reused for transports without a session id.
 */
export function markSessionClosed(
  sessionId: string,
  reason?: string,
  now: number = Date.now(),
): void {
  if (!sessionId || sessionId === DEFAULT_SESSION_ID) return;
  tombstones.set(sessionId, { sessionId, closedAt: now, reason });
  pruneTombstones(now);
  console.info(`${LOG_PREFIX} session tombstoned`, { sessionId, reason });
}

/** True while `sessionId` is inside the tombstone window (no state may be created for it). */
export function isSessionClosed(sessionId: string, now: number = Date.now()): boolean {
  if (!sessionId || sessionId === DEFAULT_SESSION_ID) return false;
  const tombstone = tombstones.get(sessionId);
  if (!tombstone) return false;
  if (now - tombstone.closedAt > CLOSED_SESSION_TOMBSTONE_TTL_MS) {
    tombstones.delete(sessionId);
    return false;
  }
  return true;
}

/** Number of live tombstones (diagnostics / tests). */
export function closedSessionCount(now: number = Date.now()): number {
  pruneTombstones(now);
  return tombstones.size;
}

/** Drop all tombstones (service worker restart / test isolation). */
export function resetClosedSessions(): void {
  tombstones.clear();
}
