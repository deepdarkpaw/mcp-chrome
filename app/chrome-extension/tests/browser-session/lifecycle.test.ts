/**
 * Lifecycle tests: `session_closed` cleanup policies, tab removal / replacement and native port
 * disconnect. Every case asserts that the *other* session is untouched.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchSessionToolCall } from '@/entrypoints/background/browser-session/dispatcher';
import {
  cleanupSessionTabs,
  handleNativePortDisconnected,
  handleSessionClosed,
  handleTabRemoved,
  handleTabReplaced,
  initBrowserSessionLifecycle,
} from '@/entrypoints/background/browser-session/lifecycle';
import {
  LEASE_IDLE_TTL_MS,
  SESSION_IDLE_TTL_MS,
} from '@/entrypoints/background/browser-session/config';
import {
  getLease,
  getSession,
  putLease,
  setCurrentTab,
  touchSession,
} from '@/entrypoints/background/browser-session/session-store';
import { claimTab } from '@/entrypoints/background/browser-session/tab-lease';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { createContext, seedSession, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

const READ_PAGE = TOOL_NAMES.BROWSER.READ_PAGE;

let harness: SessionTestHarness;

/** Claim a tab for a session through the real dispatcher (tab policy). */
async function claim(sessionId: string, tabId: number, clientName?: string): Promise<void> {
  const result = await dispatchSessionToolCall(
    { name: READ_PAGE, args: { tabId } },
    createContext(sessionId, { clientName }),
    harness.tools.lookup,
  );
  expect(result.isError).toBe(false);
}

beforeEach(() => {
  harness = setupSessionHarness();
  harness.tools.register(READ_PAGE);
});

describe('session_closed cleanup', () => {
  it("releases only the closing session's leases and ungroups only its tabs", async () => {
    const tabA1 = harness.fake.addTab({ url: 'https://a1.example/', active: true });
    const tabA2 = harness.fake.addTab({ url: 'https://a2.example/' });
    const tabB = harness.fake.addTab({ url: 'https://b.example/' });
    tabA1.groupId = 7;
    tabA2.groupId = 7;
    tabB.groupId = 8;

    await claim('sid-a', tabA1.id, 'nek');
    await claim('sid-a', tabA2.id, 'nek');
    await claim('sid-b', tabB.id, 'codex');

    await handleSessionClosed({ sessionId: 'sid-a', reason: 'client_delete' });

    // Session A is gone, both leases are gone, no tab was closed.
    expect(getSession('sid-a')).toBeUndefined();
    expect(getLease(tabA1.id)).toBeUndefined();
    expect(getLease(tabA2.id)).toBeUndefined();
    expect(harness.fake.tabs.has(tabA1.id)).toBe(true);
    expect(harness.fake.tabs.has(tabA2.id)).toBe(true);

    // Only A's tabs were ungrouped, B's group is untouched.
    const ungrouped = harness.fake.ungroupCalls.flat().sort();
    expect(ungrouped).toEqual([tabA1.id, tabA2.id].sort());
    expect(ungrouped).not.toContain(tabB.id);

    // Session B still owns its tab.
    expect(getLease(tabB.id)?.sessionId).toBe('sid-b');
    expect(getSession('sid-b')?.currentTabId).toBe(tabB.id);
    expect(harness.fake.tabs.get(tabB.id)?.groupId).toBe(8);
  });

  it('never touches unowned or expired tabs during cleanup', async () => {
    const tabOwned = harness.fake.addTab({ url: 'https://owned.example/', active: true });
    const tabExpired = harness.fake.addTab({ url: 'https://expired.example/' });
    const tabFree = harness.fake.addTab({ url: 'https://free.example/' });
    tabOwned.groupId = 3;
    tabExpired.groupId = 3;
    tabFree.groupId = 3;

    await claim('sid-a', tabOwned.id);
    await claim('sid-a', tabExpired.id);
    // Simulate the lease going idle: another session may now take the tab over.
    const expiredLease = getLease(tabExpired.id)!;
    putLease({ ...expiredLease, lastUsedAt: Date.now() - LEASE_IDLE_TTL_MS - 1_000 });

    await handleSessionClosed({ sessionId: 'sid-a', reason: 'transport_closed' });

    const ungrouped = harness.fake.ungroupCalls.flat();
    expect(ungrouped).toEqual([tabOwned.id]);
    expect(ungrouped).not.toContain(tabExpired.id);
    expect(ungrouped).not.toContain(tabFree.id);
  });

  it('closes only tabs this session created under the close_created policy', async () => {
    const adopted = harness.fake.addTab({ url: 'https://adopted.example/', active: true });
    const foreign = harness.fake.addTab({ url: 'https://foreign.example/' });

    // A opens its own tab (navigate-like tool reporting through onTabCreated).
    harness.tools.register(TOOL_NAMES.BROWSER.NAVIGATE, async (args, execCtx) => {
      const tab = harness.fake.addTab({ url: String(args.url), active: true });
      await execCtx?.onTabCreated?.({ id: tab.id, windowId: tab.windowId } as chrome.tabs.Tab);
      return { content: [{ type: 'text' as const, text: '{}' }], isError: false };
    });
    await dispatchSessionToolCall(
      { name: TOOL_NAMES.BROWSER.NAVIGATE, args: { url: 'https://created.example/' } },
      createContext('sid-a'),
      harness.tools.lookup,
    );
    const createdByNavigate = [...harness.fake.tabs.values()].find(
      (tab) => tab.url === 'https://created.example/',
    )!;
    expect(getLease(createdByNavigate.id)?.createdBySession).toBe(true);

    // A adopts an existing tab, B owns another one.
    await claim('sid-a', adopted.id);
    await claim('sid-b', foreign.id);

    const sessionA = getSession('sid-a')!;
    await cleanupSessionTabs(sessionA, 'close_created');

    expect(harness.fake.tabs.has(createdByNavigate.id)).toBe(false);
    expect(harness.fake.tabs.has(adopted.id)).toBe(true);
    expect(harness.fake.tabs.has(foreign.id)).toBe(true);
    expect(getLease(adopted.id)).toBeUndefined();
    expect(getLease(foreign.id)?.sessionId).toBe('sid-b');
  });

  it('releases every session when the native port disconnects, without closing tabs', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tabB = harness.fake.addTab({ url: 'https://b.example/' });
    await claim('sid-a', tabA.id);
    await claim('sid-b', tabB.id);

    await handleNativePortDisconnected();

    expect(getLease(tabA.id)).toBeUndefined();
    expect(getLease(tabB.id)).toBeUndefined();
    expect(getSession('sid-a')).toBeUndefined();
    expect(getSession('sid-b')).toBeUndefined();
    expect(harness.fake.removedTabIds).toEqual([]);
  });
});

describe('idle sessions', () => {
  it('closes a session idle past the TTL on the next call and releases only its leases', async () => {
    const idleTab = harness.fake.addTab({ url: 'https://idle.example/', active: true });
    const liveTab = harness.fake.addTab({ url: 'https://live.example/' });
    idleTab.groupId = 4;
    liveTab.groupId = 4;

    seedSession('sid-live', { currentTabId: liveTab.id });
    // Seed a session whose last activity is older than the idle TTL.
    touchSession(
      { sessionId: 'sid-idle', callId: 'seed-idle' },
      Date.now() - SESSION_IDLE_TTL_MS - 60_000,
    );
    claimTab('sid-idle', idleTab.id, { created: false });
    setCurrentTab('sid-idle', idleTab.id);

    await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      createContext('sid-live'),
      harness.tools.lookup,
    );

    expect(getSession('sid-idle')).toBeUndefined();
    expect(getLease(idleTab.id)).toBeUndefined();
    expect(harness.fake.ungroupCalls.flat()).toContain(idleTab.id);
    // The tab itself stays open (release policy) and the live session is untouched.
    expect(harness.fake.tabs.has(idleTab.id)).toBe(true);
    expect(getLease(liveTab.id)?.sessionId).toBe('sid-live');
    expect(getSession('sid-live')?.currentTabId).toBe(liveTab.id);
  });

  it('never closes or cancels the session that is currently calling', async () => {
    const callerTab = harness.fake.addTab({ url: 'https://caller.example/', active: true });
    const idleTab = harness.fake.addTab({ url: 'https://idle.example/' });
    seedSession('sid-caller', { currentTabId: callerTab.id });
    seedSession('sid-idle', { currentTabId: idleTab.id });

    // Age both sessions past the idle TTL. The store keeps live objects, so mutate them directly:
    // going through `touchSession` would sweep the other session first.
    const past = Date.now() - SESSION_IDLE_TTL_MS - 60_000;
    getSession('sid-caller')!.lastSeenAt = past;
    getSession('sid-idle')!.lastSeenAt = past;

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      createContext('sid-caller'),
      harness.tools.lookup,
    );

    // The caller keeps working with its lease and current tab...
    expect(result.isError).toBe(false);
    expect(harness.tools.invocations.at(-1)!.args.tabId).toBe(callerTab.id);
    expect(getSession('sid-caller')?.currentTabId).toBe(callerTab.id);
    expect(getLease(callerTab.id)?.sessionId).toBe('sid-caller');
    // ...while the genuinely idle session is cleaned up.
    expect(getSession('sid-idle')).toBeUndefined();
    expect(getLease(idleTab.id)).toBeUndefined();
  });
});

describe('tab events', () => {
  it('drops the lease and currentTabId when a tab is closed', async () => {
    initBrowserSessionLifecycle();
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    await claim('sid-a', tab.id);
    expect(getLease(tab.id)?.sessionId).toBe('sid-a');
    expect(getSession('sid-a')?.currentTabId).toBe(tab.id);

    harness.fake.fireTabRemoved(tab.id);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getLease(tab.id)).toBeUndefined();
    expect(getSession('sid-a')?.currentTabId).toBeUndefined();
    expect(getSession('sid-a')).toBeDefined();
  });

  it('migrates the lease and currentTabId when Chrome replaces a tab', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    await claim('sid-a', tab.id);

    const addedTabId = tab.id + 1000;
    handleTabReplaced(addedTabId, tab.id);

    expect(getLease(tab.id)).toBeUndefined();
    expect(getLease(addedTabId)?.sessionId).toBe('sid-a');
    expect(getSession('sid-a')?.currentTabId).toBe(addedTabId);
  });

  it('is idempotent when a removed tab has no lease', () => {
    expect(() => handleTabRemoved(999)).not.toThrow();
    setCurrentTab('sid-x', 999);
    handleTabRemoved(999);
    expect(getSession('sid-x')).toBeUndefined();
  });
});
