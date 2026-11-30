/**
 * In-memory session + lease store with write-through persistence to `chrome.storage.session`.
 *
 * - Authoritative state lives in two Maps so lookups are synchronous and lock-free.
 * - Writes are serialized (one pending `set` at a time) and coalesced, so a burst of calls does
 *   not hammer storage.
 * - Both maps are bounded: sessions are evicted LRU when above `MAX_SESSIONS`, idle sessions are
 *   swept by TTL, leases above `MAX_LEASES` drop their oldest entry.
 * - On service-worker start `hydrateBrowserSessionStore()` restores the previous snapshot.
 */

import type { ToolCallContext } from 'chrome-mcp-shared';
import {
  LOG_PREFIX,
  MAX_LEASES,
  MAX_SESSIONS,
  SESSION_IDLE_TTL_MS,
  STORAGE_KEY,
  STORAGE_VERSION,
} from './config';
import type { BrowserSessionState, PersistedBrowserSessionState, TabLease } from './types';

const sessions = new Map<string, BrowserSessionState>();
const leases = new Map<number, TabLease>();

let hydratePromise: Promise<void> | null = null;
let writeChain: Promise<void> = Promise.resolve();
let flushScheduled = false;

/** Storage area used for persistence; undefined in environments without storage.session. */
function getStorageArea(): chrome.storage.StorageArea | undefined {
  try {
    return chrome?.storage?.session;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Lifecycle / persistence
// ---------------------------------------------------------------------------

/** Restore the persisted snapshot exactly once. Safe to await on every call. */
export function hydrateBrowserSessionStore(): Promise<void> {
  if (!hydratePromise) {
    hydratePromise = loadSnapshot();
  }
  return hydratePromise;
}

async function loadSnapshot(): Promise<void> {
  const area = getStorageArea();
  if (!area) return;
  try {
    const raw = await area.get(STORAGE_KEY);
    const snapshot = raw?.[STORAGE_KEY] as PersistedBrowserSessionState | undefined;
    if (!snapshot || snapshot.version !== STORAGE_VERSION) return;
    const now = Date.now();
    for (const session of snapshot.sessions ?? []) {
      if (!session?.sessionId) continue;
      if (now - session.lastSeenAt > SESSION_IDLE_TTL_MS) continue;
      sessions.set(session.sessionId, {
        ...session,
        groupIdsByWindow: session.groupIdsByWindow ?? {},
      });
    }
    for (const lease of snapshot.leases ?? []) {
      if (typeof lease?.tabId !== 'number' || !lease.sessionId) continue;
      leases.set(lease.tabId, lease);
    }
    console.info(`${LOG_PREFIX} restored state`, {
      sessions: sessions.size,
      leases: leases.size,
    });
  } catch (error) {
    console.warn(`${LOG_PREFIX} failed to restore state`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Persist the current snapshot; serialized onto `writeChain` and coalesced (while a write is
 * already queued no second write is scheduled, the queued one reads the live maps anyway).
 */
export function schedulePersist(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  writeChain = writeChain
    .then(() => {
      flushScheduled = false;
      return persistSnapshot();
    })
    .catch((error) => {
      flushScheduled = false;
      console.warn(`${LOG_PREFIX} persist failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

/** Await any pending write (tests / SW shutdown). */
export function flushBrowserSessionStore(): Promise<void> {
  return writeChain;
}

async function persistSnapshot(): Promise<void> {
  const area = getStorageArea();
  if (!area) return;
  const snapshot: PersistedBrowserSessionState = {
    version: STORAGE_VERSION,
    sessions: Array.from(sessions.values()),
    leases: Array.from(leases.values()),
  };
  await area.set({ [STORAGE_KEY]: snapshot });
}

// ---------------------------------------------------------------------------
// Session accessors
// ---------------------------------------------------------------------------

export function getSession(sessionId: string): BrowserSessionState | undefined {
  return sessions.get(sessionId);
}

export function listSessions(): BrowserSessionState[] {
  return Array.from(sessions.values());
}

export function sessionCount(): number {
  return sessions.size;
}

/**
 * Touch (or create) the session described by `context`.
 * Runs the idle sweep first so long-lived service workers cannot accumulate dead sessions.
 * The calling session itself is exempt: it is being refreshed by this very call.
 */
export function touchSession(
  context: ToolCallContext,
  now: number = Date.now(),
): BrowserSessionState {
  sweepIdleSessions(now, context.sessionId);
  let session = sessions.get(context.sessionId);
  if (!session) {
    session = {
      sessionId: context.sessionId,
      clientName: context.clientName,
      groupIdsByWindow: {},
      createdAt: now,
      lastSeenAt: now,
    };
    sessions.set(session.sessionId, session);
    console.info(`${LOG_PREFIX} session opened`, {
      sessionId: session.sessionId,
      clientName: session.clientName,
    });
    enforceSessionLimit();
  } else {
    session.lastSeenAt = now;
    if (context.clientName) session.clientName = context.clientName;
  }
  schedulePersist();
  return session;
}

/** Remember the tab this session currently drives. */
export function setCurrentTab(sessionId: string, tabId: number | undefined): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.currentTabId === tabId) return;
  session.currentTabId = tabId;
  schedulePersist();
}

/** Forget `tabId` as current tab of every session (tab closed / leased away). */
export function clearCurrentTabReferences(tabId: number): void {
  let changed = false;
  for (const session of sessions.values()) {
    if (session.currentTabId === tabId) {
      session.currentTabId = undefined;
      changed = true;
    }
  }
  if (changed) schedulePersist();
}

/** Remove a session without touching its tabs (caller handles cleanup). */
export function removeSession(sessionId: string): void {
  if (sessions.delete(sessionId)) {
    console.info(`${LOG_PREFIX} session removed`, { sessionId });
    schedulePersist();
  }
}

export function setGroupId(sessionId: string, windowId: number, groupId: number): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.groupIdsByWindow = { ...session.groupIdsByWindow, [windowId]: groupId };
  schedulePersist();
}

export function clearGroupId(sessionId: string, windowId: number): void {
  const session = sessions.get(sessionId);
  if (!session || !(windowId in session.groupIdsByWindow)) return;
  const next = { ...session.groupIdsByWindow };
  delete next[windowId];
  session.groupIdsByWindow = next;
  schedulePersist();
}

/**
 * Drop sessions idle for longer than `SESSION_IDLE_TTL_MS` together with their leases.
 *
 * This is the synchronous safety net used by `touchSession`; the full cleanup (tab groups, close
 * policies) is done by `closeIdleSessions()` in lifecycle.ts before this ever triggers.
 *
 * `exceptSessionId` protects the caller: an MCP session can stay alive for hours through
 * non-tool traffic (tools/list, pings) while its `lastSeenAt` in this extension is old, so the
 * session issuing the current call must never be swept.
 */
export function sweepIdleSessions(now: number = Date.now(), exceptSessionId?: string): string[] {
  const removed: string[] = [];
  for (const session of sessions.values()) {
    if (session.sessionId === exceptSessionId) continue;
    if (now - session.lastSeenAt <= SESSION_IDLE_TTL_MS) continue;
    sessions.delete(session.sessionId);
    for (const [tabId, lease] of leases) {
      if (lease.sessionId === session.sessionId) leases.delete(tabId);
    }
    removed.push(session.sessionId);
  }
  if (removed.length > 0) {
    console.info(`${LOG_PREFIX} swept idle sessions`, { removed });
    schedulePersist();
  }
  return removed;
}

/** Evict least recently used sessions until `MAX_SESSIONS` is respected. */
function enforceSessionLimit(): void {
  if (sessions.size <= MAX_SESSIONS) return;
  const ordered = Array.from(sessions.values()).sort((a, b) => a.lastSeenAt - b.lastSeenAt);
  const overflow = sessions.size - MAX_SESSIONS;
  for (let i = 0; i < overflow; i++) {
    const victim = ordered[i];
    if (!victim) break;
    sessions.delete(victim.sessionId);
    console.warn(`${LOG_PREFIX} evicted session (limit reached)`, { sessionId: victim.sessionId });
    for (const [tabId, lease] of leases) {
      if (lease.sessionId === victim.sessionId) leases.delete(tabId);
    }
  }
  schedulePersist();
}

// ---------------------------------------------------------------------------
// Lease accessors (policy lives in tab-lease.ts)
// ---------------------------------------------------------------------------

export function getLease(tabId: number): TabLease | undefined {
  return leases.get(tabId);
}

export function listLeases(): TabLease[] {
  return Array.from(leases.values());
}

export function leaseCount(): number {
  return leases.size;
}

/** Store (or replace) a lease and enforce the lease cap. */
export function putLease(lease: TabLease): void {
  leases.set(lease.tabId, lease);
  if (leases.size > MAX_LEASES) {
    const oldest = Array.from(leases.values()).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (oldest) {
      leases.delete(oldest.tabId);
      console.warn(`${LOG_PREFIX} evicted lease (limit reached)`, {
        tabId: oldest.tabId,
        sessionId: oldest.sessionId,
      });
    }
  }
  schedulePersist();
}

export function deleteLease(tabId: number): void {
  if (leases.delete(tabId)) schedulePersist();
}

export function leasesOfSession(sessionId: string): TabLease[] {
  return Array.from(leases.values()).filter((lease) => lease.sessionId === sessionId);
}

/** Drop all in-memory state (service worker restart simulation / test isolation). */
export function resetBrowserSessionStore(): void {
  sessions.clear();
  leases.clear();
  hydratePromise = null;
  writeChain = Promise.resolve();
  flushScheduled = false;
}
