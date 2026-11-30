/**
 * MCP session registry.
 *
 * Each MCP session (Streamable HTTP `initialize` or legacy SSE connection) owns its own
 * `Server` instance + transport, so concurrent conversations share ONE Chrome / ONE native host
 * without ever sharing a transport (ARD §4.1/§4.2). This module is the single source of truth for
 * "which session exists, which tool calls are in flight, and what has to be cleaned up".
 *
 * Invariants:
 * - every entry owns exactly one `Server`; `closeSession` closes it exactly once (idempotent);
 * - the registry is bounded (MAX_SESSIONS) and expires idle sessions (IDLE_TTL_MS);
 * - closing a session aborts its in-flight calls *before* telling the extension it is gone, and
 *   the extension is told `session_closed` so it can release that session's tab leases;
 * - aborting in-flight calls during a session close intentionally does NOT emit per-call
 *   `cancel_tool_call` messages: `session_closed` already covers all of them.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { NativeMessageType } from 'chrome-mcp-shared';
import type { CancelToolCallReason, SessionCloseReason } from 'chrome-mcp-shared';
import nativeMessagingHostInstance from '../native-messaging-host';
import { MCP_SESSION_CONFIG } from '../constant';
import {
  logSessionCapacityExceeded,
  logSessionClosed,
  logSessionCreated,
  logSessionEvicted,
  logSessionSweep,
  logToolCallCancelSent,
} from '../util/logger';

/** Transport kind of a registered MCP session. */
export type McpSessionKind = 'streamable-http' | 'sse';

/** Any MCP server transport owned by a session. */
export type McpSessionTransport = StreamableHTTPServerTransport | SSEServerTransport;

/** Abort reason used when a session close cancels its in-flight tool calls. */
export const SESSION_CLOSED_ABORT_REASON = 'session_closed';

export interface McpSessionEntry {
  /** Transport session id (`Mcp-Session-Id` header / SSE sessionId). */
  sessionId: string;
  kind: McpSessionKind;
  /** Dedicated MCP `Server` instance for this session. */
  server: Server;
  transport: McpSessionTransport;
  /** MCP client name from `initialize.clientInfo.name`, when known. */
  clientName?: string;
  createdAt: number;
  lastActivityAt: number;
  /** Tools/calls currently awaiting a reply from the extension. */
  inflight: Map<string, AbortController>;
  /** Set as soon as a close starts; makes `closeSession` idempotent. */
  closing: boolean;
}

/** Tunables of the registry (overridable for tests). */
export interface McpSessionRegistryConfig {
  maxSessions: number;
  idleTtlMs: number;
  sweepIntervalMs: number;
}

export interface RegisterSessionInput {
  sessionId: string;
  kind: McpSessionKind;
  server: Server;
  transport: McpSessionTransport;
  clientName?: string;
}

export type RegisterSessionResult =
  | { ok: true; entry: McpSessionEntry }
  | { ok: false; reason: 'capacity' };

const DEFAULT_CONFIG: McpSessionRegistryConfig = {
  maxSessions: MCP_SESSION_CONFIG.MAX_SESSIONS,
  idleTtlMs: MCP_SESSION_CONFIG.IDLE_TTL_MS,
  sweepIntervalMs: MCP_SESSION_CONFIG.SWEEP_INTERVAL_MS,
};

const sessions = new Map<string, McpSessionEntry>();
let config: McpSessionRegistryConfig = { ...DEFAULT_CONFIG };
let sweepTimer: NodeJS.Timeout | null = null;

// ============================================================
// Configuration / test hooks
// ============================================================

/** Override parts of the registry configuration (tests use tiny limits). */
export function configureSessionRegistry(overrides: Partial<McpSessionRegistryConfig>): void {
  config = { ...config, ...overrides };
}

/** Number of currently registered sessions. */
export function getSessionCount(): number {
  return sessions.size;
}

/** Snapshot of all registered sessions (diagnostics/tests). */
export function listSessions(): McpSessionEntry[] {
  return Array.from(sessions.values());
}

/** Current effective configuration (diagnostics/tests). */
export function getSessionRegistryConfig(): McpSessionRegistryConfig {
  return { ...config };
}

/**
 * Reset registry state: closes nothing, just forgets sessions and stops the sweeper.
 * Only for tests — production code always goes through `closeSession`.
 */
export function resetSessionRegistry(): void {
  stopSessionSweeper();
  sessions.clear();
  config = { ...DEFAULT_CONFIG };
}

// ============================================================
// Lookup / activity tracking
// ============================================================

/** Look up a session by transport session id. */
export function getSession(sessionId: string | undefined | null): McpSessionEntry | undefined {
  if (!sessionId) return undefined;
  return sessions.get(sessionId);
}

/** True when the session exists and its close already started. */
export function isSessionClosing(sessionId: string | undefined | null): boolean {
  const entry = getSession(sessionId);
  return entry ? entry.closing : false;
}

/** Mark a session as recently used (POST/GET/DELETE traffic and tool calls). */
export function touchSession(sessionId: string | undefined | null): void {
  const entry = getSession(sessionId);
  if (entry) entry.lastActivityAt = Date.now();
}

/** Remember the MCP client name once `initialize` has been handled. */
export function setSessionClientName(
  sessionId: string | undefined | null,
  clientName: string | undefined,
): void {
  const entry = getSession(sessionId);
  if (entry && !entry.clientName && clientName) entry.clientName = clientName;
}

// ============================================================
// Register / evict / sweep
// ============================================================

/**
 * Register a fresh session. Idempotent: registering an existing id returns the existing entry.
 * When the registry is full an idle session is evicted (`evicted`) to make room; if every
 * session has in-flight calls the call fails with `capacity` and the HTTP layer answers 503.
 */
export function registerSession(input: RegisterSessionInput): RegisterSessionResult {
  const existing = sessions.get(input.sessionId);
  if (existing) return { ok: true, entry: existing };

  if (sessions.size >= config.maxSessions) {
    const evicted = evictIdleSession();
    if (!evicted) {
      logSessionCapacityExceeded({ sessionCount: sessions.size, maxSessions: config.maxSessions });
      return { ok: false, reason: 'capacity' };
    }
  }

  const now = Date.now();
  const entry: McpSessionEntry = {
    sessionId: input.sessionId,
    kind: input.kind,
    server: input.server,
    transport: input.transport,
    clientName: input.clientName,
    createdAt: now,
    lastActivityAt: now,
    inflight: new Map(),
    closing: false,
  };
  sessions.set(entry.sessionId, entry);
  startSessionSweeper();
  logSessionCreated({
    sessionId: entry.sessionId,
    kind: entry.kind,
    clientName: entry.clientName,
    sessionCount: sessions.size,
  });
  return { ok: true, entry };
}

/**
 * Check whether one more session may be registered, evicting an idle session when needed.
 * Used by the HTTP layer *before* creating a server/transport so a full registry can answer 503
 * instead of leaking a half-initialized transport.
 */
export function ensureSessionCapacity(): boolean {
  if (sessions.size < config.maxSessions) return true;
  if (evictIdleSession()) return true;
  logSessionCapacityExceeded({ sessionCount: sessions.size, maxSessions: config.maxSessions });
  return false;
}

/**
 * Evict the least recently active session without in-flight calls.
 * The eviction itself is asynchronous (it notifies the extension and closes the server), so the
 * map entry disappears on the next tick; capacity accounting therefore re-checks `closing`.
 */
function evictIdleSession(): boolean {
  let victim: McpSessionEntry | undefined;
  for (const entry of sessions.values()) {
    if (entry.closing || entry.inflight.size > 0) continue;
    if (!victim || entry.lastActivityAt < victim.lastActivityAt) victim = entry;
  }
  if (!victim) return false;
  logSessionEvicted({
    sessionId: victim.sessionId,
    kind: victim.kind,
    clientName: victim.clientName,
    idleMs: Date.now() - victim.lastActivityAt,
    sessionCount: sessions.size,
  });
  void closeSession(victim.sessionId, 'evicted');
  return true;
}

/**
 * Close every session idle for at least `idleTtlMs`. Sessions with in-flight calls are skipped:
 * they are not idle. Returns the ids that were closed (tests).
 */
export function sweepIdleSessions(now: number = Date.now()): string[] {
  const expired: string[] = [];
  for (const entry of sessions.values()) {
    if (entry.closing || entry.inflight.size > 0) continue;
    if (now - entry.lastActivityAt >= config.idleTtlMs) expired.push(entry.sessionId);
  }
  for (const sessionId of expired) {
    void closeSession(sessionId, 'idle_timeout');
  }
  logSessionSweep({
    swept: expired.length,
    expiredSessionIds: expired,
    sessionCount: sessions.size,
  });
  return expired;
}

/** Start the idle-session sweeper (idempotent, timer is unref'd so it never blocks exit). */
export function startSessionSweeper(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepIdleSessions();
  }, config.sweepIntervalMs);
  sweepTimer.unref();
}

/** Stop the idle-session sweeper. */
export function stopSessionSweeper(): void {
  if (!sweepTimer) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

// ============================================================
// In-flight tool calls
// ============================================================

/**
 * Track an in-flight tool call so that closing the session can abort it.
 * Returns false when the session is unknown or already closing (caller still keeps its own
 * controller for cancellation, it just is not registered for session-close abortion).
 */
export function registerInflightCall(
  sessionId: string,
  callId: string,
  controller: AbortController,
): boolean {
  const entry = getSession(sessionId);
  if (!entry || entry.closing) return false;
  entry.inflight.set(callId, controller);
  entry.lastActivityAt = Date.now();
  return true;
}

/** Forget an in-flight tool call (always called when the call settles). */
export function removeInflightCall(sessionId: string, callId: string): void {
  const entry = getSession(sessionId);
  if (!entry) return;
  entry.inflight.delete(callId);
  entry.lastActivityAt = Date.now();
}

/**
 * Tell the extension to cancel one tool call (fire and forget, no reply expected).
 * Never throws: a broken native port must not break the MCP response path.
 */
export function sendCancelToolCall(
  sessionId: string,
  callId: string,
  reason: CancelToolCallReason,
  toolName?: string,
): void {
  try {
    nativeMessagingHostInstance.sendMessage({
      type: NativeMessageType.CANCEL_TOOL_CALL,
      payload: { sessionId, callId, reason },
    });
    logToolCallCancelSent({ sessionId, callId, reason, toolName });
  } catch (error) {
    // logging only: the transport may already be gone
    logToolCallCancelSent({
      sessionId,
      callId,
      reason: `${reason} (send failed: ${(error as Error).message})`,
      toolName,
    });
  }
}

// ============================================================
// Close
// ============================================================

/**
 * Close one session: abort its in-flight calls, notify the extension, close the MCP server and
 * forget the entry. Idempotent — concurrent/re-entrant calls (e.g. `transport.onclose` firing
 * inside `server.close()`) return immediately.
 */
export async function closeSession(sessionId: string, reason: SessionCloseReason): Promise<void> {
  const entry = sessions.get(sessionId);
  if (!entry || entry.closing) return;

  const closedAt = Date.now();
  entry.closing = true;

  const inflightCount = entry.inflight.size;
  for (const controller of entry.inflight.values()) {
    try {
      controller.abort(SESSION_CLOSED_ABORT_REASON);
    } catch {
      // an AbortController abort listener failing must not block the close
    }
  }
  entry.inflight.clear();

  // Remove first so transport.onclose / re-entrant closes become no-ops.
  sessions.delete(sessionId);

  let notifyError: string | undefined;
  try {
    nativeMessagingHostInstance.sendMessage({
      type: NativeMessageType.SESSION_CLOSED,
      payload: { sessionId, reason },
    });
  } catch (error) {
    notifyError = (error as Error).message;
  }

  let closeError: string | undefined;
  try {
    await entry.server.close();
  } catch (error) {
    closeError = (error as Error).message;
  }

  logSessionClosed({
    sessionId,
    kind: entry.kind,
    clientName: entry.clientName,
    reason,
    sessionCount: sessions.size,
    lifetimeMs: closedAt - entry.createdAt,
    idleMs: closedAt - entry.lastActivityAt,
    abortedCalls: inflightCount,
    notifyError,
    closeError,
  });
}

/** Close every session (server shutdown). Stops the idle sweeper. */
export async function closeAllSessions(reason: SessionCloseReason): Promise<void> {
  stopSessionSweeper();
  const ids = Array.from(sessions.keys());
  await Promise.all(ids.map((sessionId) => closeSession(sessionId, reason)));
}
