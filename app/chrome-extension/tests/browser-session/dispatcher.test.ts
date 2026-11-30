/**
 * Dispatcher tests: per-session tab resolution, ownership conflicts, lease expiry and the
 * close_tabs / switch_tab / list_tabs policies.
 *
 * The real `dispatchSessionToolCall` runs against an in-memory chrome fake and a fake tool
 * registry, so these tests exercise the real policy table, lease store and error formatting.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchSessionToolCall } from '@/entrypoints/background/browser-session/dispatcher';
import { LEASE_IDLE_TTL_MS } from '@/entrypoints/background/browser-session/config';
import {
  getLease,
  getSession,
  putLease,
} from '@/entrypoints/background/browser-session/session-store';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { createContext, expectErrorCode, readResultPayload, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

const READ_PAGE = TOOL_NAMES.BROWSER.READ_PAGE;
const NAVIGATE = TOOL_NAMES.BROWSER.NAVIGATE;
const CLOSE_TABS = TOOL_NAMES.BROWSER.CLOSE_TABS;
const SWITCH_TAB = TOOL_NAMES.BROWSER.SWITCH_TAB;

let harness: SessionTestHarness;

/** Age a lease past the idle TTL so another session may take the tab over. */
function expireLease(tabId: number): void {
  const lease = getLease(tabId);
  if (!lease) throw new Error(`no lease for tab ${tabId}`);
  putLease({ ...lease, lastUsedAt: Date.now() - LEASE_IDLE_TTL_MS - 5_000 });
}

beforeEach(() => {
  harness = setupSessionHarness();
  harness.tools.register(READ_PAGE);
  harness.tools.register(SWITCH_TAB, async (args) => {
    // Mirrors the real switchTabTool: activate the tab (and focus its window) after claiming.
    await chrome.tabs.update(args.tabId, { active: true });
    await chrome.windows.update(args.windowId, { focused: true });
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ switched: args.tabId }) }],
      isError: false,
    };
  });
  harness.tools.register(CLOSE_TABS);
  harness.tools.register('get_windows_and_tabs');
  // Navigate fake: opens (or reuses) a tab like the real tool does, reporting through execCtx.
  harness.tools.register(NAVIGATE, async (args, execCtx) => {
    const existing = [...harness.fake.tabs.values()].find(
      (tab) => tab.url === args.url && (execCtx ? execCtx.isTabAvailable(tab.id) : true),
    );
    if (existing) {
      await execCtx?.onTabUsed?.({
        id: existing.id,
        windowId: existing.windowId,
      } as chrome.tabs.Tab);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ reused: existing.id }) }],
        isError: false,
      };
    }
    const created = harness.fake.addTab({ url: String(args.url), active: true });
    await execCtx?.onTabCreated?.({
      id: created.id,
      windowId: created.windowId,
      url: created.url,
    } as chrome.tabs.Tab);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ created: created.id }) }],
      isError: false,
    };
  });
});

describe('session tab resolution', () => {
  it('resolves each session to its own current tab when calls alternate without tabId', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const sessionA = createContext('sid-a', { clientName: 'nek' });
    const sessionB = createContext('sid-b', { clientName: 'codex' });

    // A's first call has no tabId: it claims the active tab of the last focused window.
    const first = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      sessionA,
      harness.tools.lookup,
    );
    expect(first.isError).toBe(false);
    expect(harness.tools.invocations[0].args.tabId).toBe(tabA.id);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);

    // B opens its own tab (navigate never reuses A's tab) and becomes its current tab.
    const navigate = await dispatchSessionToolCall(
      { name: NAVIGATE, args: { url: 'https://b.example/' } },
      sessionB,
      harness.tools.lookup,
    );
    expect(navigate.isError).toBe(false);
    const tabB = [...harness.fake.tabs.values()].find((tab) => tab.url === 'https://b.example/');
    expect(tabB).toBeDefined();
    expect(getSession('sid-b')?.currentTabId).toBe(tabB!.id);
    expect(getLease(tabB!.id)?.sessionId).toBe('sid-b');
    expect(getLease(tabB!.id)?.createdBySession).toBe(true);

    // Alternating calls now resolve to each session's own tab.
    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);
    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionB, harness.tools.lookup);

    const [callA, callB] = harness.tools.invocations.slice(-2);
    expect(callA.args.tabId).toBe(tabA.id);
    expect(callB.args.tabId).toBe(tabB!.id);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);
  });

  it('reports ownership_conflict for another session tab and leaves its state untouched', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const sessionA = createContext('sid-a', { clientName: 'nek' });
    const sessionB = createContext('sid-b', { clientName: 'codex' });

    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);
    const invocationsBefore = harness.tools.invocations.length;

    const conflict = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionB,
      harness.tools.lookup,
    );

    expect(conflict.isError).toBe(true);
    const text = expectErrorCode(conflict, 'ownership_conflict');
    expect(text).toContain(`Tab ${tabA.id}`);
    expect(text).toContain('sid-a');
    expect(text).toContain('chrome_navigate');
    // The tool never ran and A's ownership is intact.
    expect(harness.tools.invocations.length).toBe(invocationsBefore);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);
    expect(getSession('sid-b')?.currentTabId).toBeUndefined();
    expect(getLease(tabA.id)?.sessionId).toBe('sid-a');
  });

  it('lets another session take over an expired lease and then blocks the previous owner', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');

    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);
    expect(getLease(tabA.id)?.sessionId).toBe('sid-a');

    expireLease(tabA.id);

    const takeover = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionB,
      harness.tools.lookup,
    );
    expect(takeover.isError).toBe(false);
    expect(getLease(tabA.id)?.sessionId).toBe('sid-b');
    expect(getSession('sid-b')?.currentTabId).toBe(tabA.id);

    const back = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionA,
      harness.tools.lookup,
    );
    expect(back.isError).toBe(true);
    const text = expectErrorCode(back, 'ownership_conflict');
    // The message explains the takeover so the previous owner understands the failure.
    expect(text).toContain('taken over from session sid-a');
    expect(text).toContain('chrome_navigate');
  });

  it('reports ownership_conflict instead of falling back when the current tab was taken over', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const userTab = harness.fake.addTab({ url: 'https://user.example/' });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');

    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);

    // B takes the tab over once A's lease went idle.
    expireLease(tabA.id);
    const takeover = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionB,
      harness.tools.lookup,
    );
    expect(takeover.isError).toBe(false);

    // The focused window's active tab is now the user's own, unowned tab.
    harness.fake.setActiveTab(userTab.id);
    const invocationsBefore = harness.tools.invocations.length;

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      sessionA,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    const text = expectErrorCode(result, 'ownership_conflict');
    expect(text).toContain('taken over from session sid-a');
    // No silent fallback: the tool never ran and the user's tab was neither claimed nor used.
    expect(harness.tools.invocations.length).toBe(invocationsBefore);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);
    expect(getLease(userTab.id)).toBeUndefined();
  });

  it('falls back to the window active tab when the session current tab was closed', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const otherTab = harness.fake.addTab({ url: 'https://other.example/' });
    const sessionA = createContext('sid-a');

    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);
    expect(getSession('sid-a')?.currentTabId).toBe(tabA.id);

    // Remove the tab without firing tabs.onRemoved (simulates a missed event), so the session
    // keeps a stale currentTabId and the resolution path itself must detect the closed tab.
    harness.fake.tabs.delete(tabA.id);
    harness.fake.setActiveTab(otherTab.id);

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      sessionA,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(harness.tools.invocations.at(-1)!.args.tabId).toBe(otherTab.id);
    expect(getSession('sid-a')?.currentTabId).toBe(otherTab.id);
    expect(getLease(otherTab.id)?.sessionId).toBe('sid-a');
  });

  it('applies the same ownership rule to navigate with an explicit tabId', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');
    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);

    const result = await dispatchSessionToolCall(
      { name: NAVIGATE, args: { tabId: tabA.id, url: 'https://a.example/other' } },
      sessionB,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'ownership_conflict');
    expect(harness.fake.tabs.get(tabA.id)?.url).toBe('https://a.example/');
    expect(getLease(tabA.id)?.sessionId).toBe('sid-a');
  });

  it('reports tab_not_found for a missing tabId without touching any state', async () => {
    harness.fake.addTab({ url: 'https://a.example/', active: true });
    const session = createContext('sid-a');

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: 4242 } },
      session,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'tab_not_found');
    expect(getSession('sid-a')?.currentTabId).toBeUndefined();
  });

  it('rejects an invalid tool call context', async () => {
    harness.fake.addTab({ url: 'https://a.example/', active: true });

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      {
        sessionId: '',
        callId: 'x',
      } as any,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'session_context_invalid');
    expect(harness.tools.invocations.length).toBe(0);
  });
});

describe('close_tabs policy', () => {
  it('rejects the whole call when any requested tab belongs to another session', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tabB = harness.fake.addTab({ url: 'https://b.example/' });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');

    await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionA,
      harness.tools.lookup,
    );
    await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabB.id } },
      sessionB,
      harness.tools.lookup,
    );

    const result = await dispatchSessionToolCall(
      { name: CLOSE_TABS, args: { tabIds: [tabB.id, tabA.id] } },
      sessionB,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'ownership_conflict');
    expect(harness.fake.tabs.has(tabA.id)).toBe(true);
    expect(harness.fake.tabs.has(tabB.id)).toBe(true);
    expect(harness.fake.removedTabIds).toEqual([]);
  });

  it('closes only the session current tab when no argument is given', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tabB = harness.fake.addTab({ url: 'https://b.example/' });
    const sessionA = createContext('sid-a');
    await dispatchSessionToolCall({ name: READ_PAGE, args: {} }, sessionA, harness.tools.lookup);

    const result = await dispatchSessionToolCall(
      { name: CLOSE_TABS, args: {} },
      sessionA,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    const invocation = harness.tools.invocations.at(-1)!;
    expect(invocation.args.tabIds).toEqual([tabA.id]);
    expect(harness.fake.tabs.has(tabB.id)).toBe(true);
  });

  it('errors when a session without a current tab closes tabs without arguments', async () => {
    harness.fake.addTab({ url: 'https://a.example/', active: true });
    const session = createContext('sid-a');

    const result = await dispatchSessionToolCall(
      { name: CLOSE_TABS, args: {} },
      session,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'tab_not_found');
  });
});

describe('switch_tab and list_tabs', () => {
  it('claims, marks current and activates the target tab', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tabC = harness.fake.addTab({ url: 'https://c.example/' });
    const sessionA = createContext('sid-a');

    const result = await dispatchSessionToolCall(
      { name: SWITCH_TAB, args: { tabId: tabC.id } },
      sessionA,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(getSession('sid-a')?.currentTabId).toBe(tabC.id);
    expect(getLease(tabC.id)?.sessionId).toBe('sid-a');
    expect(harness.fake.tabs.get(tabC.id)?.active).toBe(true);
    expect(harness.fake.tabs.get(tabC.id)?.active && harness.fake.tabs.get(tabA.id)?.active).toBe(
      false,
    );
  });

  it('annotates tab ownership and returns the session current tab for list_tabs', async () => {
    const tabA = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tabB = harness.fake.addTab({ url: 'https://b.example/' });
    const tabFree = harness.fake.addTab({ url: 'https://free.example/' });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');
    await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabA.id } },
      sessionA,
      harness.tools.lookup,
    );
    await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tabB.id } },
      sessionB,
      harness.tools.lookup,
    );

    // Real window tool logic is exercised in tools-session.test.ts; here the fake echoes the
    // ownership annotations the dispatcher provides through execCtx.
    harness.tools.register('get_windows_and_tabs', async (_args, execCtx) => ({
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            currentTabId: getSession(execCtx!.sessionId)?.currentTabId ?? null,
            owners: {
              [tabA.id]: execCtx!.describeTabOwner(tabA.id),
              [tabB.id]: execCtx!.describeTabOwner(tabB.id),
              [tabFree.id]: execCtx!.describeTabOwner(tabFree.id),
            },
            available: {
              [tabA.id]: execCtx!.isTabAvailable(tabA.id),
              [tabB.id]: execCtx!.isTabAvailable(tabB.id),
              [tabFree.id]: execCtx!.isTabAvailable(tabFree.id),
            },
          }),
        },
      ],
      isError: false,
    }));

    const result = await dispatchSessionToolCall(
      { name: 'get_windows_and_tabs', args: {} },
      sessionA,
      harness.tools.lookup,
    );
    const payload = readResultPayload(result);
    expect(payload.currentTabId).toBe(tabA.id);
    expect(payload.owners[tabA.id]).toBe('self');
    expect(payload.owners[tabB.id]).toBe('other_session');
    expect(payload.owners[tabFree.id]).toBeNull();
    expect(payload.available[tabFree.id]).toBe(true);
    expect(payload.available[tabB.id]).toBe(false);
  });

  it('does not lock or claim anything for policy=none tools', async () => {
    harness.fake.addTab({ url: 'https://a.example/', active: true });
    harness.tools.register('chrome_history', async (args) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, args }) }],
      isError: false,
    }));
    const session = createContext('sid-a');

    const result = await dispatchSessionToolCall(
      { name: 'chrome_history', args: { text: 'nek' } },
      session,
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(getSession('sid-a')?.currentTabId).toBeUndefined();
    expect(harness.tools.invocations.at(-1)!.args.tabId).toBeUndefined();
  });
});
