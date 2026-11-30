/**
 * Session store tests: write-through persistence, service-worker restart restore, bounded session
 * count and the tab-group presentation helpers.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  flushBrowserSessionStore,
  getSession,
  hydrateBrowserSessionStore,
  listLeases,
  resetBrowserSessionStore,
  sessionCount,
  touchSession,
} from '@/entrypoints/background/browser-session/session-store';
import { claimTab, isTabAvailableTo } from '@/entrypoints/background/browser-session/tab-lease';
import {
  MAX_SESSIONS,
  STORAGE_KEY,
  SESSION_IDLE_TTL_MS,
  LEASE_IDLE_TTL_MS,
} from '@/entrypoints/background/browser-session/config';
import {
  sessionGroupColor,
  sessionGroupTitle,
} from '@/entrypoints/background/browser-session/tab-groups';
import { seedSession, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

let harness: SessionTestHarness;

beforeEach(() => {
  harness = setupSessionHarness();
});

describe('persistence', () => {
  it('mirrors sessions and leases into chrome.storage.session', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    seedSession('sid-a', { currentTabId: tab.id, clientName: 'nek' });
    await flushBrowserSessionStore();

    const snapshot = harness.fake.storage.get(STORAGE_KEY) as any;
    expect(snapshot.version).toBe(1);
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0].sessionId).toBe('sid-a');
    expect(snapshot.sessions[0].clientName).toBe('nek');
    expect(snapshot.sessions[0].currentTabId).toBe(tab.id);
    expect(snapshot.leases).toHaveLength(1);
    expect(snapshot.leases[0].tabId).toBe(tab.id);
  });

  it('restores state after a service worker restart', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    seedSession('sid-a', { currentTabId: tab.id });
    await flushBrowserSessionStore();

    // Simulate the service worker dying: in-memory maps are gone, storage.session survives.
    resetBrowserSessionStore();
    expect(sessionCount()).toBe(0);
    expect(listLeases()).toHaveLength(0);

    await hydrateBrowserSessionStore();

    expect(getSession('sid-a')?.currentTabId).toBe(tab.id);
    expect(listLeases()).toHaveLength(1);
    expect(isTabAvailableTo('sid-a', tab.id)).toBe(true);
    expect(isTabAvailableTo('sid-b', tab.id)).toBe(false);
  });

  it('drops sessions and leases that expired while the worker was asleep', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    seedSession('sid-a', { currentTabId: tab.id });
    await flushBrowserSessionStore();

    const snapshot = harness.fake.storage.get(STORAGE_KEY) as any;
    snapshot.sessions[0].lastSeenAt = Date.now() - SESSION_IDLE_TTL_MS - 1_000;
    harness.fake.storage.set(STORAGE_KEY, snapshot);

    resetBrowserSessionStore();
    await hydrateBrowserSessionStore();

    expect(getSession('sid-a')).toBeUndefined();
  });
});

describe('bounds', () => {
  it('keeps the session map bounded by evicting the least recently used session', () => {
    for (let i = 0; i < MAX_SESSIONS + 5; i++) {
      touchSession({ sessionId: `session-${i}`, callId: `call-${i}` }, Date.now() + i);
    }
    expect(sessionCount()).toBeLessThanOrEqual(MAX_SESSIONS);
    // The five oldest sessions are gone, the newest survive.
    expect(getSession('session-0')).toBeUndefined();
    expect(getSession(`session-${MAX_SESSIONS + 4}`)).toBeDefined();
  });

  it('treats leases as free once the idle TTL passed', () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    claimTab('sid-a', tab.id, { created: false, now: Date.now() });
    expect(isTabAvailableTo('sid-b', tab.id, Date.now())).toBe(false);
    expect(isTabAvailableTo('sid-b', tab.id, Date.now() + LEASE_IDLE_TTL_MS + 1)).toBe(true);
  });
});

describe('tab group presentation', () => {
  it('builds a stable title and color per session', () => {
    const session = {
      sessionId: 'abcdef12-3456',
      clientName: 'nek',
      groupIdsByWindow: {},
      createdAt: 0,
      lastSeenAt: 0,
    };
    expect(sessionGroupTitle(session)).toBe('nek·abcd');
    expect(sessionGroupTitle({ ...session, clientName: undefined })).toBe('MCP·abcd');
    expect(sessionGroupColor(session.sessionId)).toBe(sessionGroupColor(session.sessionId));
  });
});
