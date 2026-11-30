/**
 * Real-tool tests: `chrome_navigate`, `chrome_close_tabs` and `get_windows_and_tabs` driven through
 * the session dispatcher, plus the legacy (no context) path which must keep working unchanged.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// `tools/index` pulls the whole browser tool tree, which imports the semantic-similarity engine
// and therefore `@xenova/transformers` -> `sharp`. The native binary is intentionally not built in
// this workspace (installs run with --ignore-scripts), so stub the module: these tests never use it.
vi.mock('@xenova/transformers', () => ({
  AutoTokenizer: { from_pretrained: async () => ({}) },
  env: { allowRemoteModels: false, allowLocalModels: false, backends: { onnx: { wasm: {} } } },
}));
import { dispatchSessionToolCall } from '@/entrypoints/background/browser-session/dispatcher';
import { getLease, getSession } from '@/entrypoints/background/browser-session/session-store';
import { closeTabsTool, navigateTool } from '@/entrypoints/background/tools/browser/common';
import { windowTool } from '@/entrypoints/background/tools/browser/window';
import { handleCallTool, shouldUseLegacyPath } from '@/entrypoints/background/tools';
import { LOCAL_SESSION_ID, TOOL_NAMES } from 'chrome-mcp-shared';
import {
  createContext,
  expectErrorCode,
  readResultPayload,
  seedSession,
  setupSessionHarness,
} from './helpers';
import type { SessionTestHarness } from './helpers';

const NAVIGATE = TOOL_NAMES.BROWSER.NAVIGATE;
const CLOSE_TABS = TOOL_NAMES.BROWSER.CLOSE_TABS;
const LIST_TABS = TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS;

let harness: SessionTestHarness;

beforeEach(() => {
  harness = setupSessionHarness();
  harness.tools.register(NAVIGATE, navigateTool.execute.bind(navigateTool));
  harness.tools.register(CLOSE_TABS, closeTabsTool.execute.bind(closeTabsTool));
  harness.tools.register(LIST_TABS, windowTool.execute.bind(windowTool));
});

describe('chrome_navigate in session mode', () => {
  it('opens a new tab instead of reusing another session tab', async () => {
    const shared = harness.fake.addTab({ url: 'https://shared.example/path', active: true });
    // Session A already drives the only tab that matches the URL.
    seedSession('sid-a', { currentTabId: shared.id });

    const result = await dispatchSessionToolCall(
      { name: NAVIGATE, args: { url: 'https://shared.example/path' } },
      createContext('sid-b'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    const payload = readResultPayload(result);
    expect(harness.fake.tabs.size).toBe(2);
    const created = harness.fake.tabs.get(payload.tabId)!;
    expect(created.id).not.toBe(shared.id);
    expect(created.url).toBe('https://shared.example/path');

    // The new tab belongs to B, is B's current tab and joined B's managed group.
    expect(getLease(created.id)?.sessionId).toBe('sid-b');
    expect(getLease(created.id)?.createdBySession).toBe(true);
    expect(getSession('sid-b')?.currentTabId).toBe(created.id);
    expect(created.groupId).toBeGreaterThanOrEqual(0);
    // A keeps its tab untouched.
    expect(harness.fake.tabs.has(shared.id)).toBe(true);
    expect(getLease(shared.id)?.sessionId).toBe('sid-a');
    expect(getSession('sid-a')?.currentTabId).toBe(shared.id);
  });

  it('reuses a tab the session already owns', async () => {
    const own = harness.fake.addTab({ url: 'https://own.example/page', active: true });
    seedSession('sid-a', { currentTabId: own.id });

    const result = await dispatchSessionToolCall(
      { name: NAVIGATE, args: { url: 'https://own.example/page' } },
      createContext('sid-a'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(harness.fake.tabs.size).toBe(1);
    expect(readResultPayload(result).tabId).toBe(own.id);
    expect(getSession('sid-a')?.currentTabId).toBe(own.id);
  });

  it('refreshes the session current tab when no tabId is passed', async () => {
    const own = harness.fake.addTab({ url: 'https://own.example/page', active: true });
    const other = harness.fake.addTab({ url: 'https://other.example/page' });
    seedSession('sid-a', { currentTabId: own.id });
    harness.fake.setActiveTab(other.id);

    const result = await dispatchSessionToolCall(
      { name: NAVIGATE, args: { refresh: true } },
      createContext('sid-a'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    expect(readResultPayload(result).tabId).toBe(own.id);
  });
});

describe('chrome_close_tabs in session mode', () => {
  it('closes only its own matching tabs and reports the skipped ones', async () => {
    const aTab = harness.fake.addTab({ url: 'https://skip.example/a/1', active: true });
    const bTab = harness.fake.addTab({ url: 'https://skip.example/a/2' });
    seedSession('sid-a', { currentTabId: aTab.id });
    seedSession('sid-b', { currentTabId: bTab.id });

    const result = await dispatchSessionToolCall(
      { name: CLOSE_TABS, args: { url: 'https://skip.example/a' } },
      createContext('sid-b'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    const payload = readResultPayload(result);
    expect(payload.closedTabIds).toEqual([bTab.id]);
    expect(payload.skippedOwnedByOtherSessions).toEqual([aTab.id]);
    expect(harness.fake.tabs.has(aTab.id)).toBe(true);
    expect(harness.fake.tabs.has(bTab.id)).toBe(false);
  });

  it('ignores tabs owned by another session when legacy (no context) semantics apply', async () => {
    const aTab = harness.fake.addTab({ url: 'https://skip.example/a/1', active: true });
    seedSession('sid-a', { currentTabId: aTab.id });

    // Legacy path: the tool runs unchecked, exactly like before this feature.
    const result = await harness.tools
      .lookup(CLOSE_TABS)!
      .execute({ url: 'https://skip.example/a' });
    expect(result.isError).toBe(false);
    expect(readResultPayload(result).closedTabIds).toEqual([aTab.id]);
  });
});

describe('get_windows_and_tabs in session mode', () => {
  it('annotates tab ownership and returns the session current tab', async () => {
    const aTab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const bTab = harness.fake.addTab({ url: 'https://b.example/' });
    const freeTab = harness.fake.addTab({ url: 'https://free.example/' });
    seedSession('sid-a', { currentTabId: aTab.id });
    seedSession('sid-b', { currentTabId: bTab.id });

    const result = await dispatchSessionToolCall(
      { name: LIST_TABS, args: {} },
      createContext('sid-a'),
      harness.tools.lookup,
    );

    expect(result.isError).toBe(false);
    const payload = readResultPayload(result);
    expect(payload.currentTabId).toBe(aTab.id);
    const tabs = payload.windows.flatMap((win: any) => win.tabs);
    const byId = new Map<number, any>(tabs.map((tab: any) => [tab.tabId, tab]));
    expect(byId.get(aTab.id).owner).toBe('self');
    expect(byId.get(bTab.id).owner).toBe('other_session');
    expect(byId.get(freeTab.id).owner).toBeNull();
  });
});

describe('legacy path', () => {
  it('treats missing context and the local session id as legacy', () => {
    expect(shouldUseLegacyPath(undefined)).toBe(true);
    expect(shouldUseLegacyPath({ sessionId: LOCAL_SESSION_ID, callId: 'c' })).toBe(true);
    expect(shouldUseLegacyPath({ sessionId: 'sid-a', callId: 'c' })).toBe(false);
  });

  it('keeps resolving the active tab when handleCallTool runs without context', async () => {
    const active = harness.fake.addTab({ url: 'https://legacy.example/', active: true });
    // Another tab is "owned" by a session: legacy calls ignore leases completely.
    const leased = harness.fake.addTab({ url: 'https://leased.example/' });
    seedSession('sid-a', { currentTabId: leased.id });

    const result = await handleCallTool({ name: LIST_TABS, args: {} });
    const payload = readResultPayload(result as any);
    const tabs = payload.windows.flatMap((win: any) => win.tabs);
    // No session annotations at all in legacy mode.
    expect(payload.currentTabId).toBeUndefined();
    expect(tabs.every((tab: any) => tab.owner === undefined)).toBe(true);
    expect(tabs.map((tab: any) => tab.tabId)).toContain(active.id);
  });

  it('maps LOCAL_SESSION_ID context onto the legacy path too', async () => {
    harness.fake.addTab({ url: 'https://legacy.example/', active: true });
    const result = await handleCallTool(
      { name: LIST_TABS, args: {} },
      { sessionId: LOCAL_SESSION_ID, callId: 'local-1' },
    );
    const payload = readResultPayload(result as any);
    expect(payload.currentTabId).toBeUndefined();
    expect(getSession(LOCAL_SESSION_ID)).toBeUndefined();
  });

  it('keeps closing the active tab for calls without context', async () => {
    const active = harness.fake.addTab({ url: 'https://legacy.example/', active: true });
    const other = harness.fake.addTab({ url: 'https://other.example/' });

    const result = await handleCallTool({ name: CLOSE_TABS, args: {} });

    expect((result as any).isError).toBe(false);
    expect(harness.fake.tabs.has(active.id)).toBe(false);
    expect(harness.fake.tabs.has(other.id)).toBe(true);
  });

  it('reports session errors through the dispatcher for session calls', async () => {
    harness.fake.addTab({ url: 'https://a.example/', active: true });
    const result = await handleCallTool({ name: LIST_TABS, args: {} }, {
      sessionId: 'sid-a',
      callId: '',
    } as any);
    expectErrorCode(result as any, 'session_context_invalid');
  });
});
