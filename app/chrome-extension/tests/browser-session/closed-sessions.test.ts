/**
 * Closed-session tombstone tests (module level).
 *
 * A tombstone only exists for `session_closed` messages from the native host: it must expire, stay
 * bounded, never apply to `DEFAULT_SESSION_ID`, and never be produced by idle cleanup or a native
 * port disconnect (those must not block a future session with the same id).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_ID } from 'chrome-mcp-shared';
import {
  CLOSED_SESSION_TOMBSTONE_TTL_MS,
  MAX_CLOSED_SESSION_TOMBSTONES,
  SESSION_IDLE_TTL_MS,
} from '@/entrypoints/background/browser-session/config';
import {
  closedSessionCount,
  isSessionClosed,
  markSessionClosed,
  resetClosedSessions,
} from '@/entrypoints/background/browser-session/closed-sessions';
import {
  closeIdleSessions,
  handleNativePortDisconnected,
  handleSessionClosed,
} from '@/entrypoints/background/browser-session/lifecycle';
import { getSession, getLease } from '@/entrypoints/background/browser-session/session-store';
import { seedSession, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

let harness: SessionTestHarness;

beforeEach(() => {
  harness = setupSessionHarness();
});

describe('tombstone table', () => {
  it('expires after the configured TTL', () => {
    const t0 = Date.now();
    markSessionClosed('sid-ttl', 'client_delete', t0);

    expect(isSessionClosed('sid-ttl', t0 + CLOSED_SESSION_TOMBSTONE_TTL_MS - 1)).toBe(true);
    expect(isSessionClosed('sid-ttl', t0 + CLOSED_SESSION_TOMBSTONE_TTL_MS + 1)).toBe(false);
    expect(closedSessionCount(t0 + CLOSED_SESSION_TOMBSTONE_TTL_MS + 1)).toBe(0);
  });

  it('stays bounded by dropping the oldest tombstone', () => {
    const base = Date.now();
    for (let i = 0; i <= MAX_CLOSED_SESSION_TOMBSTONES; i++) {
      markSessionClosed(`sid-cap-${i}`, 'client_delete', base + i);
    }

    expect(closedSessionCount(base + MAX_CLOSED_SESSION_TOMBSTONES)).toBe(
      MAX_CLOSED_SESSION_TOMBSTONES,
    );
    expect(isSessionClosed('sid-cap-0', base + MAX_CLOSED_SESSION_TOMBSTONES)).toBe(false);
    expect(
      isSessionClosed(
        `sid-cap-${MAX_CLOSED_SESSION_TOMBSTONES}`,
        base + MAX_CLOSED_SESSION_TOMBSTONES,
      ),
    ).toBe(true);
  });

  it('never tombstones the default session id', () => {
    markSessionClosed(DEFAULT_SESSION_ID, 'client_delete');

    expect(isSessionClosed(DEFAULT_SESSION_ID)).toBe(false);
    expect(closedSessionCount()).toBe(0);
  });

  it('can be reset (service worker restart)', () => {
    markSessionClosed('sid-reset', 'client_delete');
    expect(isSessionClosed('sid-reset')).toBe(true);

    resetClosedSessions();

    expect(isSessionClosed('sid-reset')).toBe(false);
    expect(closedSessionCount()).toBe(0);
  });
});

describe('which close paths tombstone', () => {
  it('tombstones a session_closed message from the native host', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    seedSession('sid-native', { currentTabId: tab.id });

    await handleSessionClosed({ sessionId: 'sid-native', reason: 'client_delete' });

    expect(isSessionClosed('sid-native')).toBe(true);
    expect(getSession('sid-native')).toBeUndefined();
    expect(getLease(tab.id)).toBeUndefined();
  });

  it('does not tombstone idle cleanup or a native port disconnect', async () => {
    const idleTab = harness.fake.addTab({ url: 'https://idle.example/', active: true });
    const liveTab = harness.fake.addTab({ url: 'https://live.example/' });
    seedSession('sid-idle', { currentTabId: idleTab.id });
    seedSession('sid-live', { currentTabId: liveTab.id });
    getSession('sid-idle')!.lastSeenAt = Date.now() - SESSION_IDLE_TTL_MS - 60_000;

    await closeIdleSessions();
    expect(getSession('sid-idle')).toBeUndefined();
    expect(isSessionClosed('sid-idle')).toBe(false);

    await handleNativePortDisconnected();
    expect(getSession('sid-live')).toBeUndefined();
    expect(isSessionClosed('sid-live')).toBe(false);
    expect(closedSessionCount()).toBe(0);
  });
});
