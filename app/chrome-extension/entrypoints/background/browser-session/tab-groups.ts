/**
 * Managed tab groups, one per (session, window).
 *
 * Purely presentational: every failure here is a warning, never an error in a tool result. If the
 * user deletes the group, the next created tab re-creates it.
 */

import { ENABLE_SESSION_TAB_GROUPS, LOG_PREFIX, TAB_GROUP_COLORS } from './config';
import { clearGroupId, setGroupId } from './session-store';
import type { BrowserSessionState } from './types';

/** Title shown on the tab group: `clientName·abcd` (client name defaults to "MCP"). */
export function sessionGroupTitle(session: BrowserSessionState): string {
  const client = session.clientName?.trim() || 'MCP';
  return `${client}·${session.sessionId.slice(0, 4)}`;
}

/** Stable color per session (rotated over the palette). */
export function sessionGroupColor(sessionId: string): `${chrome.tabGroups.Color}` {
  let hash = 0;
  for (let i = 0; i < sessionId.length; i++) {
    hash = (hash * 31 + sessionId.charCodeAt(i)) % 100_000;
  }
  return TAB_GROUP_COLORS[hash % TAB_GROUP_COLORS.length];
}

function tabGroupsApi(): typeof chrome.tabGroups | undefined {
  try {
    return chrome?.tabGroups;
  } catch {
    return undefined;
  }
}

function canGroupTabs(): boolean {
  return ENABLE_SESSION_TAB_GROUPS && typeof chrome?.tabs?.group === 'function';
}

async function groupExists(groupId: number): Promise<boolean> {
  const api = tabGroupsApi();
  if (!api?.get) return false;
  try {
    await api.get(groupId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Add a freshly created tab to the session's group in its window, creating/repairing the group
 * as needed. Never throws.
 */
export async function addTabToSessionGroup(
  session: BrowserSessionState,
  tab: chrome.tabs.Tab,
): Promise<void> {
  if (!canGroupTabs()) return;
  const tabId = tab.id;
  const windowId = tab.windowId;
  if (typeof tabId !== 'number' || typeof windowId !== 'number') return;

  try {
    const existingGroupId = session.groupIdsByWindow?.[windowId];
    let groupId: number;
    if (typeof existingGroupId === 'number' && (await groupExists(existingGroupId))) {
      groupId = await chrome.tabs.group({ tabIds: [tabId], groupId: existingGroupId });
    } else {
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId },
      });
    }
    setGroupId(session.sessionId, windowId, groupId);

    const api = tabGroupsApi();
    if (api?.update) {
      await api.update(groupId, {
        title: sessionGroupTitle(session),
        color: sessionGroupColor(session.sessionId),
      });
    }
  } catch (error) {
    console.warn(`${LOG_PREFIX} tab group attach failed`, {
      sessionId: session.sessionId,
      tabId,
      windowId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Remove tabs from the session's groups (release / session close).
 * Only tabs that still exist and are grouped are ungrouped; unknown ids are ignored.
 */
export async function ungroupSessionTabs(
  session: BrowserSessionState,
  tabIds: readonly number[],
): Promise<void> {
  if (tabIds.length === 0) return;
  if (typeof chrome?.tabs?.ungroup !== 'function') return;

  const existing: number[] = [];
  for (const tabId of tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (typeof tab?.id === 'number' && typeof tab.groupId === 'number' && tab.groupId >= 0) {
        existing.push(tab.id);
      }
    } catch {
      // Tab already gone: nothing to ungroup.
    }
  }
  if (existing.length === 0) {
    for (const windowId of Object.keys(session.groupIdsByWindow)) {
      clearGroupId(session.sessionId, Number(windowId));
    }
    return;
  }

  try {
    await chrome.tabs.ungroup(existing);
  } catch (error) {
    console.warn(`${LOG_PREFIX} tab ungroup failed`, {
      sessionId: session.sessionId,
      tabIds: existing,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
