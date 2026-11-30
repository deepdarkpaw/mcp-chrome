/**
 * Target-tab resolution for session-scoped calls.
 *
 * In session mode a tool NEVER falls back to "whatever tab is globally active" without claiming
 * it first: the resolved tab gets a lease, becomes the session's current tab and is injected into
 * a copy of the tool arguments.
 */

import type { ToolCallContext } from 'chrome-mcp-shared';
import { LOG_PREFIX } from './config';
import { isSessionClosed } from './closed-sessions';
import { abortReason, cancelledResult, ownershipConflictResult, tabNotFoundResult } from './errors';
import { claimTab, isTabAvailableTo, touchLease } from './tab-lease';
import { getLease, getSession, setCurrentTab } from './session-store';
import type { BrowserSessionState, TabLease } from './types';
import type { ToolResult } from '@/common/tool-handler';

/** Where the resolved tab came from (diagnostics + tests). */
export type TargetSource = 'explicit' | 'current' | 'window_active';

export type TargetResolution =
  | {
      ok: true;
      tab: chrome.tabs.Tab;
      tabId: number;
      windowId: number;
      source: TargetSource;
      tookOverFrom?: string;
    }
  | { ok: false; result: ToolResult };

/** `chrome.tabs.get` that returns null instead of throwing. */
export async function getTabSafe(tabId: number): Promise<chrome.tabs.Tab | null> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab ?? null;
  } catch {
    return null;
  }
}

async function getActiveTabInWindow(windowId: number): Promise<chrome.tabs.Tab | null> {
  try {
    const tabs = await chrome.tabs.query({ active: true, windowId });
    return tabs?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Most recently focused normal window (ignores devtools / popup windows). */
export async function getLastFocusedNormalWindowId(): Promise<number | null> {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (typeof win?.id === 'number') return win.id;
  } catch {
    // fall through to the enumeration below
  }
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const first = wins?.[0];
    return typeof first?.id === 'number' ? first.id : null;
  } catch {
    return null;
  }
}

function ownerClientName(sessionId: string): string | undefined {
  return getSession(sessionId)?.clientName;
}

/** Build the actionable ownership conflict result for a lease owner. */
function conflictResult(ownerLease: TabLease, now: number): ToolResult {
  return ownershipConflictResult(ownerLease, ownerClientName(ownerLease.sessionId), now);
}

/**
 * Claim `tab` for `session` and make it the session's current tab.
 * Returns an `ownership_conflict` result when another live session holds the lease, and a
 * `[cancelled]` result when the session was closed or the call was cancelled in the meantime.
 */
export async function claimTargetTab(
  session: BrowserSessionState,
  tab: chrome.tabs.Tab,
  context: ToolCallContext,
  options: { created?: boolean; now?: number; signal?: AbortSignal } = {},
): Promise<{ ok: true; tookOverFrom?: string } | { ok: false; result: ToolResult }> {
  const tabId = tab.id;
  if (typeof tabId !== 'number') {
    return { ok: false, result: tabNotFoundResult(undefined, 'Tab has no id.') };
  }
  const now = options.now ?? Date.now();

  // Never write a lease / current tab for a session that is gone or for a cancelled call: a late
  // claim would block other sessions until the lease TTL expires.
  const sessionClosed = isSessionClosed(session.sessionId, now);
  if (sessionClosed || options.signal?.aborted) {
    const reason = sessionClosed ? 'session_closed' : abortReason(options.signal);
    console.info(`${LOG_PREFIX} refusing to claim tab for a finished call`, {
      sessionId: session.sessionId,
      callId: context.callId,
      tabId,
      reason,
    });
    return { ok: false, result: cancelledResult(reason) };
  }

  const outcome = claimTab(session.sessionId, tabId, {
    created: options.created,
    callId: context.callId,
    turnId: context.turnId,
    now,
  });
  if (!outcome.ok) {
    return { ok: false, result: conflictResult(outcome.owner, now) };
  }
  setCurrentTab(session.sessionId, tabId);
  touchLease(session.sessionId, tabId, { callId: context.callId, turnId: context.turnId, now });
  return { ok: true, tookOverFrom: outcome.tookOverFrom };
}

/**
 * Resolve the tab a `tab` / `tab_focus` / `switch_tab` call must operate on.
 *
 * Order: explicit `args.tabId` -> session current tab -> active tab of `args.windowId` or of the
 * last focused normal window.
 *
 * A current tab that was taken over by another session is a hard error, never a silent fallback:
 * falling back would drive a completely different page (often the user's own tab) while the client
 * believes it is still talking to the page it opened.
 */
export async function resolveTargetTab(
  session: BrowserSessionState,
  args: Record<string, unknown>,
  context: ToolCallContext,
  now: number = Date.now(),
  signal?: AbortSignal,
): Promise<TargetResolution> {
  const explicitTabId = typeof args.tabId === 'number' ? args.tabId : undefined;

  if (typeof explicitTabId === 'number') {
    const tab = await getTabSafe(explicitTabId);
    if (!tab) return { ok: false, result: tabNotFoundResult(explicitTabId) };
    const claimed = await claimTargetTab(session, tab, context, { now, signal });
    if (!claimed.ok) return { ok: false, result: claimed.result };
    return {
      ok: true,
      tab,
      tabId: explicitTabId,
      windowId: tab.windowId,
      source: 'explicit',
      tookOverFrom: claimed.tookOverFrom,
    };
  }

  if (typeof session.currentTabId === 'number') {
    const currentTabId = session.currentTabId;
    const tab = await getTabSafe(currentTabId);
    if (!tab || typeof tab.id !== 'number') {
      // The tab really is gone: forget the stale pointer and behave like a session without a
      // current tab (window active tab, claimed below).
      console.info(`${LOG_PREFIX} session current tab is gone, falling back`, {
        sessionId: session.sessionId,
        currentTabId,
      });
      setCurrentTab(session.sessionId, undefined);
    } else if (!isTabAvailableTo(session.sessionId, tab.id, now)) {
      // The tab still exists but another live session holds it (usually a takeover after our lease
      // went idle). Report the conflict instead of silently switching to another page.
      const ownerLease = getLease(tab.id);
      console.info(`${LOG_PREFIX} session current tab is owned by another session`, {
        sessionId: session.sessionId,
        currentTabId: tab.id,
        owner: ownerLease?.sessionId,
      });
      if (ownerLease) {
        return { ok: false, result: conflictResult(ownerLease, now) };
      }
    } else {
      const claimed = await claimTargetTab(session, tab, context, { now, signal });
      if (!claimed.ok) return { ok: false, result: claimed.result };
      return {
        ok: true,
        tab,
        tabId: tab.id,
        windowId: tab.windowId,
        source: 'current',
        tookOverFrom: claimed.tookOverFrom,
      };
    }
  }

  const windowId =
    typeof args.windowId === 'number' ? args.windowId : await getLastFocusedNormalWindowId();
  if (windowId === null) {
    return {
      ok: false,
      result: tabNotFoundResult(
        undefined,
        'No normal browser window is open. Open one with chrome_navigate first.',
      ),
    };
  }
  const activeTab = await getActiveTabInWindow(windowId);
  if (!activeTab || typeof activeTab.id !== 'number') {
    return {
      ok: false,
      result: tabNotFoundResult(undefined, `No active tab in window ${windowId}.`),
    };
  }
  const claimed = await claimTargetTab(session, activeTab, context, { now, signal });
  if (!claimed.ok) return { ok: false, result: claimed.result };
  return {
    ok: true,
    tab: activeTab,
    tabId: activeTab.id,
    windowId,
    source: 'window_active',
    tookOverFrom: claimed.tookOverFrom,
  };
}

/**
 * Window a `navigate` / focus-changing call should serialize on and open tabs in.
 * Priority: explicit `args.windowId` -> window of the session's current tab -> last focused window.
 */
export async function resolveSessionWindowId(
  session: BrowserSessionState,
  args: Record<string, unknown>,
): Promise<number | null> {
  if (typeof args.windowId === 'number') return args.windowId;
  if (typeof session.currentTabId === 'number') {
    const tab = await getTabSafe(session.currentTabId);
    if (tab && typeof tab.windowId === 'number') return tab.windowId;
  }
  return getLastFocusedNormalWindowId();
}
