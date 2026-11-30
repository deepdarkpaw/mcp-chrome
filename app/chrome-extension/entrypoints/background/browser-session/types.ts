/**
 * Internal types of the browser-session isolation layer.
 *
 * The wire contract lives in `chrome-mcp-shared` (`browser-session.ts`); everything here is
 * extension-internal state and never leaves the service worker.
 */

import type { ToolCallContext } from 'chrome-mcp-shared';

/**
 * Which tab policy applies to a tool call.
 *
 * - `tab`        resolve one target tab, lock it (no focus change)
 * - `tab_focus`  same as `tab`, plus lock the window because the code path activates a tab,
 *                focuses a window or captures the visible tab
 * - `navigate`   the tool itself reuses/creates tabs; only session-available tabs may be reused
 * - `close_tabs` close only tabs the session owns
 * - `switch_tab` claim + activate a single tab (always focus changing)
 * - `list_tabs`  read-only, only annotates ownership
 * - `none`       does not touch any tab
 */
export type TabPolicyName =
  | 'tab'
  | 'tab_focus'
  | 'navigate'
  | 'close_tabs'
  | 'switch_tab'
  | 'list_tabs'
  | 'none';

/** A policy entry is either fixed or computed from the tool arguments. */
export type ToolPolicyResolver = TabPolicyName | ((args: Record<string, unknown>) => TabPolicyName);

/** Per-session state kept in memory and mirrored to chrome.storage.session. */
export interface BrowserSessionState {
  sessionId: string;
  /** MCP client name (initialize.clientInfo.name), used for the tab group title. */
  clientName?: string;
  /** Tab the session currently drives when a call does not pass `tabId`. */
  currentTabId?: number;
  /** Managed tab group id per window id (a session may own tabs in several windows). */
  groupIdsByWindow: Record<number, number>;
  createdAt: number;
  lastSeenAt: number;
}

/** Lease binding a tab to the session that currently drives it. */
export interface TabLease {
  tabId: number;
  sessionId: string;
  /** True when the tab was opened by this session (used by the `close_created` close policy). */
  createdBySession: boolean;
  acquiredAt: number;
  lastUsedAt: number;
  lastCallId?: string;
  lastTurnId?: string;
  /** Session that lost this tab because its lease expired (set on takeover, for diagnostics). */
  tookOverFrom?: string;
}

/** Ownership of a tab as seen by one session. */
export type TabOwnerKind = 'self' | 'other_session' | null;

/** Cleanup strategy applied to a session's tabs when the session closes. */
export type SessionCloseTabPolicy = 'release' | 'close_created';

/**
 * Execution context handed to tools for a session-scoped call.
 *
 * `undefined` for legacy callers (options UI, record-replay, quick panel), so tool code must use
 * optional chaining on every field.
 */
export interface ToolExecutionContext extends ToolCallContext {
  /** Aborted when the native server cancels the call (client cancel, timeout, session close). */
  signal: AbortSignal;
  /** Claim a tab the tool just created: makes it owned by this session, current and grouped. */
  onTabCreated: (tab: chrome.tabs.Tab) => Promise<void>;
  /** Mark a tab the tool reused as this session's current tab (claim when it is unowned). */
  onTabUsed: (tab: chrome.tabs.Tab) => Promise<void>;
  /** True when the tab is owned by this session or by nobody (safe to drive). */
  isTabAvailable: (tabId: number) => boolean;
  /** Ownership of a tab relative to this session. */
  describeTabOwner: (tabId: number) => TabOwnerKind;
}

/** Minimal tool surface the dispatcher needs (keeps tests free of the real tool tree). */
export interface DispatchableTool {
  name?: string;
  execute(args: any, execCtx?: ToolExecutionContext): Promise<any>;
}

/** Lookup used by the dispatcher to resolve a tool by name. */
export type ToolLookup = (name: string) => DispatchableTool | undefined;

/** Persisted snapshot written to chrome.storage.session. */
export interface PersistedBrowserSessionState {
  version: number;
  sessions: BrowserSessionState[];
  leases: TabLease[];
}
