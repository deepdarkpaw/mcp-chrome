/**
 * Error helpers for session-scoped tool calls.
 *
 * Every message is prefixed with a machine readable code via `formatSessionError` so the native
 * server (and ultimately the MCP client) can react without parsing prose.
 */

import { createErrorResponse } from '@/common/tool-handler';
import type { ToolResult } from '@/common/tool-handler';
import { formatSessionError } from 'chrome-mcp-shared';
import type { BrowserSessionErrorCode, ToolCallContext } from 'chrome-mcp-shared';
import { LEASE_IDLE_TTL_MS } from './config';
import type { TabLease } from './types';

/** Human readable "3m ago" style duration used in ownership conflict messages. */
export function formatAgo(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Build an error result for one of the shared browser-session error codes. */
export function sessionError(code: BrowserSessionErrorCode, message: string): ToolResult {
  return createErrorResponse(formatSessionError(code, message));
}

/**
 * Validate an incoming `ToolCallContext`.
 * Returns a description of the problem, or `null` when the context is usable.
 */
export function validateToolCallContext(context: unknown): string | null {
  if (!context || typeof context !== 'object') return 'context.object.expected';
  const record = context as Partial<ToolCallContext>;
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
    return 'context.sessionId.empty';
  }
  if (typeof record.callId !== 'string' || record.callId.length === 0) {
    return 'context.callId.empty';
  }
  return null;
}

/** `[session_context_invalid]` result. */
export function invalidContextResult(reason: string): ToolResult {
  return sessionError('session_context_invalid', `Invalid tool call context (${reason}).`);
}

/** `[cancelled]` result; the native server already answered the client, this is just the payload. */
export function cancelledResult(reason: string): ToolResult {
  return sessionError('cancelled', `Tool call cancelled (${reason}).`);
}

/** Reason carried by an aborted signal (`AbortController.abort(reason)`), with a safe default. */
export function abortReason(signal: AbortSignal | undefined): string {
  const reason = signal?.reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : 'cancelled';
}

/** `[tab_not_found]` result. */
export function tabNotFoundResult(tabId: number | undefined, detail?: string): ToolResult {
  const suffix = detail ? ` ${detail}` : '';
  return sessionError(
    'tab_not_found',
    typeof tabId === 'number' ? `Tab ${tabId} does not exist.${suffix}` : `No target tab.${suffix}`,
  );
}

/** Session label shown in messages: short id plus optional client name. */
export function describeSession(sessionId: string | undefined, clientName?: string): string {
  if (!sessionId) return 'another MCP session';
  const shortId = sessionId.slice(0, 8);
  return clientName ? `${clientName} (session ${shortId})` : `session ${shortId}`;
}

/**
 * `[ownership_conflict]` result.
 * The message must be actionable: who owns the tab, when it was last used, and what to do now.
 * When the lease was taken over after the idle TTL expired, that is spelled out so the previous
 * owner understands why an old tabId stopped working.
 */
export function ownershipConflictResult(
  lease: TabLease,
  ownerClientName: string | undefined,
  now: number = Date.now(),
): ToolResult {
  const owner = describeSession(lease.sessionId, ownerClientName);
  const age = formatAgo(now - lease.lastUsedAt);
  const takeover = lease.tookOverFrom
    ? ` It was taken over from session ${lease.tookOverFrom.slice(0, 8)} after its lease went idle for ${Math.round(
        LEASE_IDLE_TTL_MS / 60_000,
      )}m.`
    : '';
  return sessionError(
    'ownership_conflict',
    `Tab ${lease.tabId} is already owned by ${owner} (last used ${age}).${takeover} ` +
      `Open your own tab with chrome_navigate, or pass a tabId owned by this session.`,
  );
}

/** Wrap an unexpected tool error into a result while keeping the original message. */
export function executionFailureResult(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return createErrorResponse(message);
}
