/**
 * Keyed FIFO mutexes used to serialize tab / window operations.
 *
 * Two lock scopes exist:
 * - `tab:<tabId>`    one command at a time may drive a tab
 * - `win:<windowId>` one command at a time may change focus / capture inside a window
 *
 * Lock ordering is fixed: tab first, then window (never the other way around) so two calls can
 * never deadlock each other.
 */

import { LOG_PREFIX } from './config';

/** Handle returned by `acquireKeyedLock`; `release` is idempotent. */
export interface LockHandle {
  key: string;
  release(): void;
}

interface Waiter {
  resolve: (handle: LockHandle | null) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  /** Set once the waiter owns the lock; a granted wait stays in the queue as its head. */
  granted?: boolean;
}

/** key -> FIFO queue of waiters; the first entry owns the lock. */
const queues = new Map<string, Waiter[]>();

export function tabLockKey(tabId: number): string {
  return `tab:${tabId}`;
}

export function windowLockKey(windowId: number): string {
  return `win:${windowId}`;
}

/**
 * Acquire the lock for `key`.
 *
 * Resolves with a handle when the lock is granted, or with `null` when `signal` aborted while the
 * caller was still queued (in which case the caller must not run the operation at all).
 */
export function acquireKeyedLock(key: string, signal?: AbortSignal): Promise<LockHandle | null> {
  if (signal?.aborted) return Promise.resolve(null);

  return new Promise<LockHandle | null>((resolve) => {
    const waiter: Waiter = { resolve, signal };

    if (signal) {
      waiter.onAbort = () => {
        // Cancellation of a *running* call is handled by the dispatcher (immediate `[cancelled]`,
        // lock kept until the promise settles or the grace period expires). Only queued waiters
        // leave the queue here.
        if (waiter.granted) return;
        const queue = queues.get(key);
        if (!queue) return;
        const index = queue.indexOf(waiter);
        if (index < 0) return;
        queue.splice(index, 1);
        if (queue.length === 0) queues.delete(key);
        resolve(null);
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }

    const queue = queues.get(key);
    if (!queue) {
      queues.set(key, [waiter]);
      queueMicrotask(() => {
        if (queues.get(key)?.[0] !== waiter) return;
        waiter.granted = true;
        detachAbortListener(waiter);
        resolve(createHandle(key));
      });
      return;
    }
    queue.push(waiter);
  });
}

function detachAbortListener(waiter: Waiter): void {
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = undefined;
  }
}

/** Create a handle for the waiter currently at the head of `key`'s queue. */
function createHandle(key: string): LockHandle {
  let released = false;
  return {
    key,
    release(): void {
      if (released) return;
      released = true;
      const queue = queues.get(key);
      if (!queue) return;
      queue.shift();
      if (queue.length === 0) {
        queues.delete(key);
        return;
      }
      const next = queue[0];
      next.granted = true;
      detachAbortListener(next);
      // Hand the lock over synchronously (FIFO) so callers keep their arrival order.
      next.resolve(createHandle(key));
    },
  };
}

/**
 * Acquire several locks in the given order, aborting cleanly if `signal` fires in between.
 * Returns `null` when the acquisition was cancelled (already acquired locks are released).
 */
export async function acquireLocks(
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<LockHandle[] | null> {
  const handles: LockHandle[] = [];
  for (const key of keys) {
    const handle = await acquireKeyedLock(key, signal);
    if (!handle) {
      releaseLocks(handles);
      return null;
    }
    handles.push(handle);
  }
  return handles;
}

/** Release locks in reverse acquisition order (window before tab). */
export function releaseLocks(handles: readonly LockHandle[]): void {
  for (let i = handles.length - 1; i >= 0; i--) {
    handles[i].release();
  }
}

/** Number of queued (not yet granted) waiters for a key; exposed for tests and diagnostics. */
export function lockQueueLength(key: string): number {
  const queue = queues.get(key);
  if (!queue || queue.length === 0) return 0;
  return queue.length - 1;
}

/** Drop all lock state (service worker restart / test isolation). */
export function resetKeyedLocks(): void {
  for (const [, queue] of queues) {
    for (const waiter of queue) {
      detachAbortListener(waiter);
      waiter.resolve(null);
    }
  }
  queues.clear();
}

/** Structured warning helper so lock abandonment is visible in logs. */
export function warnLockAbandoned(key: string, reason: string): void {
  console.warn(`${LOG_PREFIX} lock force-released`, { key, reason });
}
