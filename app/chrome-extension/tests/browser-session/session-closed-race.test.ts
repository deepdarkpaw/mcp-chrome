/**
 * `session_closed` / in-flight call race tests.
 *
 * `session_closed` is fire-and-forget: it can land while a call of that session is still awaiting
 * something inside the dispatcher. The late call must not resurrect the session, claim leases or
 * set a current tab, otherwise a dead session keeps tabs locked for the whole lease TTL.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchSessionToolCall } from '@/entrypoints/background/browser-session/dispatcher';
import { handleSessionClosed } from '@/entrypoints/background/browser-session/lifecycle';
import { CLOSED_SESSION_TOMBSTONE_TTL_MS } from '@/entrypoints/background/browser-session/config';
import {
  isSessionClosed,
  markSessionClosed,
} from '@/entrypoints/background/browser-session/closed-sessions';
import { getLease, getSession } from '@/entrypoints/background/browser-session/session-store';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import type { ToolExecutionContext } from '@/entrypoints/background/browser-session/types';
import { createContext, expectErrorCode, seedSession, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

const READ_PAGE = TOOL_NAMES.BROWSER.READ_PAGE;

let harness: SessionTestHarness;

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  harness = setupSessionHarness();
  harness.tools.register(READ_PAGE);
});

describe('late calls of a closed session', () => {
  it('rejects a call for a session closed by the native host without creating state', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    await handleSessionClosed({ sessionId: 'sid-gone', reason: 'client_delete' });
    const invocationsBefore = harness.tools.invocations.length;

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id } },
      createContext('sid-gone'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'cancelled');
    expect(getSession('sid-gone')).toBeUndefined();
    expect(getLease(tab.id)).toBeUndefined();
    expect(harness.tools.invocations.length).toBe(invocationsBefore);
  });

  it('claims nothing when session_closed arrives while the dispatcher awaits the tab lookup', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    seedSession('sid-race', { currentTabId: tab.id });

    // Block the tab lookup the dispatcher performs while resolving the session's current tab.
    const tabsApi = harness.fake.chrome.tabs;
    const originalGet = tabsApi.get.bind(tabsApi);
    let signalLookupStarted: () => void = () => {};
    const lookupStarted = new Promise<void>((resolve) => {
      signalLookupStarted = resolve;
    });
    let releaseLookup: () => void = () => {};
    const lookupBlocked = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let gated = false;
    (tabsApi as { get: typeof tabsApi.get }).get = async (tabId: number) => {
      if (!gated && tabId === tab.id) {
        gated = true;
        signalLookupStarted();
        await lookupBlocked;
      }
      return originalGet(tabId);
    };

    const pending = dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      createContext('sid-race'),
      harness.tools.lookup,
    );

    await lookupStarted;
    // The session was created by the call before it reached the lookup.
    expect(getSession('sid-race')).toBeDefined();

    await handleSessionClosed({ sessionId: 'sid-race', reason: 'client_delete' });
    expect(isSessionClosed('sid-race')).toBe(true);

    releaseLookup();
    const result = await pending;

    expect(result.isError).toBe(true);
    expectErrorCode(result, 'cancelled');
    // The late resolution must not have re-created the session or a lease.
    expect(getSession('sid-race')).toBeUndefined();
    expect(getLease(tab.id)).toBeUndefined();
  });

  it('ignores tab claims from a tool that keeps running after its session was closed', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const lateTab = harness.fake.addTab({ url: 'https://late.example/' });
    let releaseTool: () => void = () => {};
    let execCtx: ToolExecutionContext | undefined;

    harness.tools.register(READ_PAGE, async (args, ctx) => {
      execCtx = ctx;
      await new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      // A tool that ignores the abort signal and reports tabs afterwards.
      await ctx!.onTabCreated({
        id: lateTab.id,
        windowId: lateTab.windowId,
      } as chrome.tabs.Tab);
      await ctx!.onTabUsed({ id: tab.id, windowId: tab.windowId } as chrome.tabs.Tab);
      return { content: [{ type: 'text' as const, text: '{}' }], isError: false };
    });

    const pending = dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      createContext('sid-late'),
      harness.tools.lookup,
    );
    await flush();
    expect(getSession('sid-late')?.currentTabId).toBe(tab.id);

    await handleSessionClosed({ sessionId: 'sid-late', reason: 'client_delete' });

    const result = await pending;
    expect(result.isError).toBe(true);
    expectErrorCode(result, 'cancelled');
    expect(execCtx?.signal.aborted).toBe(true);
    expect(getSession('sid-late')).toBeUndefined();
    expect(getLease(tab.id)).toBeUndefined();

    // Let the zombie tool finish: its claims must be dropped.
    releaseTool();
    await flush();

    expect(getLease(lateTab.id)).toBeUndefined();
    expect(getLease(tab.id)).toBeUndefined();
    expect(getSession('sid-late')).toBeUndefined();
  });

  it('allows the same session id again once the tombstone expired', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    markSessionClosed(
      'sid-reborn',
      'client_delete',
      Date.now() - CLOSED_SESSION_TOMBSTONE_TTL_MS - 1_000,
    );

    const result = await dispatchSessionToolCall(
      { name: READ_PAGE, args: {} },
      createContext('sid-reborn'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(isSessionClosed('sid-reborn')).toBe(false);
    expect(getSession('sid-reborn')?.currentTabId).toBe(tab.id);
    expect(getLease(tab.id)?.sessionId).toBe('sid-reborn');
  });
});
