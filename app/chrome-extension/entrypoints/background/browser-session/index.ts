/**
 * Public surface of the browser-session isolation layer.
 *
 * Consumers:
 * - `entrypoints/background/tools/index.ts` -> `dispatchSessionToolCall`
 * - `entrypoints/background/native-host.ts` -> cancel/session-closed handlers + disconnect hook
 * - `entrypoints/background/index.ts`       -> `initBrowserSessionLifecycle`
 *
 * Tools receive an optional `ToolExecutionContext`; when it is `undefined` (options UI,
 * record-replay, quick panel) every tool keeps its legacy behaviour.
 */

export {
  ABORTED_CALL_LOCK_GRACE_MS,
  CLOSED_SESSION_TOMBSTONE_TTL_MS,
  ENABLE_SESSION_TAB_GROUPS,
  LEASE_IDLE_TTL_MS,
  MAX_CLOSED_SESSION_TOMBSTONES,
  MAX_INFLIGHT_CALLS,
  MAX_LEASES,
  MAX_SESSIONS,
  SESSION_CLOSE_TAB_POLICY,
  SESSION_IDLE_TTL_MS,
  STORAGE_KEY,
} from './config';

export type {
  BrowserSessionState,
  TabLease,
  TabOwnerKind,
  TabPolicyName,
  ToolExecutionContext,
  ToolLookup,
  ToolPolicyResolver,
} from './types';

export { dispatchSessionToolCall, createExecContext } from './dispatcher';
export { resolveToolPolicy, TOOL_TAB_POLICY } from './tool-policy';
export {
  closeIdleSessions,
  handleCancelToolCall,
  handleSessionClosed,
  handleNativePortDisconnected,
  handleTabGroupRemoved,
  handleTabRemoved,
  handleTabReplaced,
  initBrowserSessionLifecycle,
  resetBrowserSessionLifecycle,
  cleanupSessionTabs,
} from './lifecycle';
export {
  claimTab,
  getEffectiveTabOwner,
  isTabAvailableTo,
  listSessionLeases,
  releaseSessionLeases,
  releaseTabLease,
} from './tab-lease';
export {
  getSession,
  listSessions,
  listLeases,
  resetBrowserSessionStore,
  hydrateBrowserSessionStore,
} from './session-store';
export { cancelCall, cancelSessionCalls, inflightCount } from './call-registry';
export {
  closedSessionCount,
  isSessionClosed,
  markSessionClosed,
  resetClosedSessions,
} from './closed-sessions';
export { resetKeyedLocks, lockQueueLength, tabLockKey, windowLockKey } from './locks';
export { sessionGroupTitle, sessionGroupColor } from './tab-groups';
