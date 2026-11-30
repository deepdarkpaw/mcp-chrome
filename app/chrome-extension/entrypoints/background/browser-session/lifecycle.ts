/**
 * Lifecycle glue: native messages (`cancel_tool_call`, `session_closed`), Chrome tab events and
 * service-worker startup.
 *
 * Hard rule: every cleanup action re-confirms ownership right before touching a tab, so closing a
 * session can never close, ungroup or release a tab that belongs to another session or to nobody.
 */

import type { CancelToolCallPayload, SessionClosedPayload } from 'chrome-mcp-shared';
import { LOG_PREFIX, SESSION_CLOSE_TAB_POLICY, SESSION_IDLE_TTL_MS } from './config';
import { cancelCall, cancelSessionCalls } from './call-registry';
import {
  clearCurrentTabReferences,
  getSession,
  hydrateBrowserSessionStore,
  listSessions,
  removeSession,
  setCurrentTab,
  clearGroupId,
} from './session-store';
import {
  getEffectiveTabOwner,
  listSessionLeases,
  migrateTabLease,
  releaseSessionLeases,
  releaseTabLease,
} from './tab-lease';
import { ungroupSessionTabs } from './tab-groups';
import { markSessionClosed } from './closed-sessions';
import type { BrowserSessionState } from './types';

/** `chrome.tabs.remove` that tolerates already-closed tabs. */
async function safeRemoveTabs(tabIds: readonly number[]): Promise<number[]> {
  const removed: number[] = [];
  for (const tabId of tabIds) {
    try {
      await chrome.tabs.remove(tabId);
      removed.push(tabId);
    } catch (error) {
      console.warn(`${LOG_PREFIX} failed to close session tab`, {
        tabId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return removed;
}

/** Handle a native `cancel_tool_call` message (fire-and-forget, no reply). */
export function handleCancelToolCall(payload: unknown): void {
  const parsed = payload as Partial<CancelToolCallPayload> | undefined;
  if (!parsed || typeof parsed.sessionId !== 'string' || typeof parsed.callId !== 'string') {
    console.warn(`${LOG_PREFIX} invalid cancel_tool_call payload`, { payload });
    return;
  }
  const reason = parsed.reason ?? 'client_cancelled';
  const cancelled = cancelCall(parsed.sessionId, parsed.callId, reason);
  if (!cancelled) {
    console.info(`${LOG_PREFIX} cancel_tool_call matched no in-flight call`, {
      sessionId: parsed.sessionId,
      callId: parsed.callId,
      reason,
    });
  }
}

/**
 * Clean up a closing session's tabs.
 * - `release`      : drop leases and move still-owned tabs out of the session group
 * - `close_created`: close tabs this session created and still owns, then drop the rest of leases
 */
export async function cleanupSessionTabs(
  session: BrowserSessionState,
  policy: 'release' | 'close_created' = SESSION_CLOSE_TAB_POLICY,
): Promise<void> {
  const sessionId = session.sessionId;
  const now = Date.now();
  const ownedTabIds: number[] = [];
  const createdTabIds: number[] = [];

  for (const lease of listSessionLeases(sessionId)) {
    // Re-confirm ownership: an expired/taken-over lease is not ours to touch.
    if (getEffectiveTabOwner(lease.tabId, now) !== sessionId) continue;
    ownedTabIds.push(lease.tabId);
    if (lease.createdBySession) createdTabIds.push(lease.tabId);
  }

  if (policy === 'close_created') {
    const closed = await safeRemoveTabs(createdTabIds);
    if (closed.length > 0) {
      console.info(`${LOG_PREFIX} closed session tabs`, { sessionId, tabIds: closed });
    }
    releaseSessionLeases(sessionId);
    return;
  }

  releaseSessionLeases(sessionId);
  if (ownedTabIds.length > 0) {
    await ungroupSessionTabs(session, ownedTabIds);
  }
}

/**
 * Close one session: cancel its in-flight calls, clean its tabs, drop its state.
 *
 * `tombstone` must only be set for `session_closed` messages coming from the native host: a late
 * call of that session must never resurrect it. Idle cleanup and native port disconnects do not
 * tombstone, so a future session with the same id can be created normally.
 */
async function closeSession(
  sessionId: string,
  reason: SessionClosedPayload['reason'],
  options: { tombstone: boolean },
): Promise<void> {
  if (options.tombstone) {
    // Registered before cancelling so a call resuming from an await sees it immediately.
    markSessionClosed(sessionId, reason);
  }

  cancelSessionCalls(sessionId, 'session_closed');

  const session = getSession(sessionId);
  if (!session) {
    // Nothing to clean: never touch tabs of a session we do not know.
    return;
  }

  await cleanupSessionTabs(session);
  removeSession(sessionId);
}

/** Handle a native `session_closed` message (fire-and-forget, no reply). */
export async function handleSessionClosed(payload: unknown): Promise<void> {
  const parsed = payload as Partial<SessionClosedPayload> | undefined;
  if (!parsed || typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) {
    console.warn(`${LOG_PREFIX} invalid session_closed payload`, { payload });
    return;
  }

  console.info(`${LOG_PREFIX} session closed`, {
    sessionId: parsed.sessionId,
    reason: parsed.reason,
  });
  await closeSession(parsed.sessionId, parsed.reason ?? 'client_delete', { tombstone: true });
}

/**
 * Close sessions that have been idle past `SESSION_IDLE_TTL_MS` with the normal `session_closed`
 * cleanup (cancel calls, release leases, ungroup own tabs). Called opportunistically on every
 * session call: service workers have no reliable long-lived timers.
 *
 * `exceptSessionId` is the session issuing the current call; it is being refreshed right now and
 * must never be closed (nor have its calls cancelled) by its own cleanup pass.
 */
export async function closeIdleSessions(
  now: number = Date.now(),
  options: { exceptSessionId?: string } = {},
): Promise<string[]> {
  const idle = listSessions().filter(
    (session) =>
      session.sessionId !== options.exceptSessionId &&
      now - session.lastSeenAt > SESSION_IDLE_TTL_MS,
  );
  for (const session of idle) {
    console.info(`${LOG_PREFIX} closing idle session`, {
      sessionId: session.sessionId,
      idleMs: now - session.lastSeenAt,
    });
    // Idle cleanup never tombstones: the same session id may legitimately come back.
    await closeSession(session.sessionId, 'idle_timeout', { tombstone: false });
  }
  return idle.map((session) => session.sessionId);
}

/** Native port gone: treat every session as closed with the `release` policy. */
export async function handleNativePortDisconnected(
  reason: SessionClosedPayload['reason'] = 'transport_closed',
): Promise<void> {
  const sessions = listSessions();
  if (sessions.length === 0) return;
  console.info(`${LOG_PREFIX} native port disconnected, releasing sessions`, {
    count: sessions.length,
    reason,
  });
  for (const session of sessions) {
    // No tombstone: a reconnected native host may re-open sessions with the same ids.
    await closeSession(session.sessionId, reason, { tombstone: false });
  }
}

/** `tabs.onRemoved`: drop the lease and any `currentTabId` pointing at the tab. */
export function handleTabRemoved(tabId: number): void {
  releaseTabLease(tabId);
  clearCurrentTabReferences(tabId);
  console.info(`${LOG_PREFIX} tab removed, lease released`, { tabId });
}

/** `tabs.onReplaced`: the tab id changed, keep ownership and current-tab pointers. */
export function handleTabReplaced(addedTabId: number, removedTabId: number): void {
  for (const session of listSessions()) {
    if (session.currentTabId === removedTabId) {
      setCurrentTab(session.sessionId, addedTabId);
    }
  }
  migrateTabLease(addedTabId, removedTabId);
  clearCurrentTabReferences(removedTabId);
}

/** `tabGroups.onRemoved`: forget the group id so the next created tab re-creates it. */
export function handleTabGroupRemoved(groupId: number): void {
  for (const session of listSessions()) {
    for (const [windowId, id] of Object.entries(session.groupIdsByWindow)) {
      if (id === groupId) clearGroupId(session.sessionId, Number(windowId));
    }
  }
}

let initialized = false;

/** Register tab listeners and restore persisted state. Idempotent. */
export function initBrowserSessionLifecycle(): void {
  if (initialized) return;
  initialized = true;

  try {
    chrome.tabs?.onRemoved?.addListener((tabId) => {
      handleTabRemoved(tabId);
    });
    chrome.tabs?.onReplaced?.addListener((addedTabId, removedTabId) => {
      handleTabReplaced(addedTabId, removedTabId);
    });
    chrome.tabGroups?.onRemoved?.addListener((group) => {
      handleTabGroupRemoved(group.id);
    });
  } catch (error) {
    console.warn(`${LOG_PREFIX} failed to register tab listeners`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  void hydrateBrowserSessionStore();
}

/** Reset the one-shot initialisation flag (tests / service worker restart simulation). */
export function resetBrowserSessionLifecycle(): void {
  initialized = false;
}
