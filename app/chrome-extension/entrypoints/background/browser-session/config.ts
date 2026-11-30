/**
 * Tunable knobs for the browser-session isolation layer.
 *
 * Everything that decides "how long", "how many" or "which cleanup strategy" lives here so the
 * behaviour can be reviewed in one place.
 */

import type { SessionCloseTabPolicy } from './types';

/** A tab lease idle for this long may be taken over by another session (previous owner is logged). */
export const LEASE_IDLE_TTL_MS = 10 * 60_000;

/** A session without any activity for this long is closed automatically (same as session_closed). */
export const SESSION_IDLE_TTL_MS = 12 * 60 * 60_000;

/** Upper bound of tracked MCP sessions; the least recently used idle session is evicted first. */
export const MAX_SESSIONS = 64;

/** Upper bound of tab leases kept in memory / storage.session. */
export const MAX_LEASES = 512;

/** Upper bound of concurrently tracked in-flight calls (cancellation registry). */
export const MAX_INFLIGHT_CALLS = 256;

/** Create one managed tab group per session and window (pure presentation, failures are warnings). */
export const ENABLE_SESSION_TAB_GROUPS = true;

/** What happens to a session's tabs when the session closes. */
export const SESSION_CLOSE_TAB_POLICY: SessionCloseTabPolicy = 'release';

/**
 * How long a cancelled call returned `[cancelled]` to the client.
 * Keeps a zombie tool run from interleaving with the next command on the same tab/window.
 */
export const ABORTED_CALL_LOCK_GRACE_MS = 30_000;

/**
 * How long a session closed by the native host is remembered as "do not resurrect".
 *
 * `session_closed` can arrive while a call of that session is still awaiting something inside the
 * dispatcher. Without a tombstone the late call would re-create session state and leases for a
 * session that no longer exists, blocking other sessions until the lease TTL expires.
 */
export const CLOSED_SESSION_TOMBSTONE_TTL_MS = 5 * 60_000;

/** Upper bound of remembered closed sessions (oldest tombstone is dropped first). */
export const MAX_CLOSED_SESSION_TOMBSTONES = 256;

/** chrome.storage.session key holding the persisted sessions/leases snapshot. */
export const STORAGE_KEY = 'mcp.browserSessions.v1';

/** Schema version of the persisted snapshot. */
export const STORAGE_VERSION = 1;

/** Tab group colors cycled per session (`chrome.tabGroups.Color` string values). */
export const TAB_GROUP_COLORS: readonly `${chrome.tabGroups.Color}`[] = [
  'blue',
  'cyan',
  'green',
  'orange',
  'pink',
  'purple',
  'red',
  'yellow',
  'grey',
];

/** Prefix used by every log line emitted from this module. */
export const LOG_PREFIX = '[browser-session]';
