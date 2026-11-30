/**
 * Registry of in-flight session tool calls.
 *
 * Each call owns an `AbortController`; the native server can cancel it by `callId` (client
 * cancellation, timeout) or cancel everything for a session (`session_closed`). Cancellation is
 * only honoured when the `sessionId` matches, so one session can never abort another one's call.
 */

import type { CancelToolCallReason } from 'chrome-mcp-shared';
import type { ToolCallContext } from 'chrome-mcp-shared';
import { LOG_PREFIX, MAX_INFLIGHT_CALLS } from './config';

export interface InflightCall {
  sessionId: string;
  callId: string;
  controller: AbortController;
  startedAt: number;
  toolName?: string;
}

const inflight = new Map<string, InflightCall>();

/** Register a new in-flight call and return its record (with a fresh AbortController). */
export function registerCall(context: ToolCallContext, toolName?: string): InflightCall {
  const existing = inflight.get(context.callId);
  if (existing) {
    console.warn(`${LOG_PREFIX} duplicate callId registered`, {
      callId: context.callId,
      sessionId: context.sessionId,
    });
    existing.controller.abort('duplicate');
    inflight.delete(context.callId);
  }

  if (inflight.size >= MAX_INFLIGHT_CALLS) {
    // Bounded memory: drop the oldest call registration (its lock still protects the tab).
    const oldest = inflight.values().next().value as InflightCall | undefined;
    if (oldest) {
      console.warn(`${LOG_PREFIX} in-flight registry full, dropping oldest`, {
        callId: oldest.callId,
        sessionId: oldest.sessionId,
      });
      inflight.delete(oldest.callId);
    }
  }

  const record: InflightCall = {
    sessionId: context.sessionId,
    callId: context.callId,
    controller: new AbortController(),
    startedAt: Date.now(),
    toolName,
  };
  inflight.set(context.callId, record);
  return record;
}

/** Remove a finished call from the registry. */
export function finishCall(callId: string): void {
  inflight.delete(callId);
}

/** Look up an in-flight call (tests / diagnostics). */
export function getInflightCall(callId: string): InflightCall | undefined {
  return inflight.get(callId);
}

/**
 * Cancel one call. Only applies when the call belongs to `sessionId`.
 * Returns true when a matching in-flight call was aborted.
 */
export function cancelCall(
  sessionId: string,
  callId: string,
  reason: CancelToolCallReason,
): boolean {
  const call = inflight.get(callId);
  if (!call) return false;
  if (call.sessionId !== sessionId) {
    console.warn(`${LOG_PREFIX} ignoring cancel for foreign call`, { sessionId, callId });
    return false;
  }
  console.info(`${LOG_PREFIX} cancelling call`, {
    sessionId,
    callId,
    reason,
    toolName: call.toolName,
  });
  call.controller.abort(reason);
  return true;
}

/** Abort every in-flight call of a session (used by `session_closed`). Returns how many were hit. */
export function cancelSessionCalls(
  sessionId: string,
  reason: 'session_closed' | 'client_cancelled' | 'timeout',
): number {
  let count = 0;
  for (const call of inflight.values()) {
    if (call.sessionId !== sessionId) continue;
    call.controller.abort(reason);
    count++;
  }
  if (count > 0) {
    console.info(`${LOG_PREFIX} cancelled in-flight calls`, { sessionId, reason, count });
  }
  return count;
}

/** Number of in-flight calls, optionally for one session. */
export function inflightCount(sessionId?: string): number {
  if (!sessionId) return inflight.size;
  let count = 0;
  for (const call of inflight.values()) {
    if (call.sessionId === sessionId) count++;
  }
  return count;
}

/** Drop all registry state (service worker restart / test isolation). */
export function resetCallRegistry(): void {
  inflight.clear();
}
