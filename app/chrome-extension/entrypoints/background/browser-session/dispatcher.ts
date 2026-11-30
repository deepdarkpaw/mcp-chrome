/**
 * Session-aware tool dispatcher.
 *
 * Legacy callers (options UI, record-replay, quick panel) never reach this module: they call the
 * tool directly, so their behaviour is unchanged. Everything below only runs for native
 * `call_tool` messages that carry a `ToolCallContext`.
 *
 * Flow (ARD §5.2):
 * 1. validate context, register the in-flight call (AbortController)
 * 2. resolve the tool policy and the target tab, claim a lease, inject `tabId` into an args copy
 * 3. acquire `tab:<id>` (and `win:<id>` for focus-changing paths) locks, run the tool
 * 4. cancellation returns `[cancelled]` immediately but keeps the lock until the underlying
 *    promise settles (or the grace period expires)
 */

import { createErrorResponse } from '@/common/tool-handler';
import type { ToolResult } from '@/common/tool-handler';
import type { ToolCallContext } from 'chrome-mcp-shared';
import { ABORTED_CALL_LOCK_GRACE_MS, LOG_PREFIX } from './config';
import { finishCall, registerCall } from './call-registry';
import { isSessionClosed } from './closed-sessions';
import { closeIdleSessions } from './lifecycle';
import {
  abortReason,
  cancelledResult,
  executionFailureResult,
  invalidContextResult,
  ownershipConflictResult,
  sessionError,
  validateToolCallContext,
} from './errors';
import { acquireLocks, releaseLocks, tabLockKey, warnLockAbandoned, windowLockKey } from './locks';
import type { LockHandle } from './locks';
import { getLease, getSession, hydrateBrowserSessionStore, touchSession } from './session-store';
import { getEffectiveTabOwner, isLeaseAlive, isTabAvailableTo, touchLease } from './tab-lease';
import { addTabToSessionGroup } from './tab-groups';
import { claimTargetTab, resolveSessionWindowId, resolveTargetTab } from './tab-target';
import { resolveToolPolicy } from './tool-policy';
import type { BrowserSessionState, TabOwnerKind } from './types';
import type { DispatchableTool, ToolExecutionContext, ToolLookup } from './types';

/** Shape of the `call_tool` payload handled here (name + args; context is passed separately). */
export interface DispatchToolCallParam {
  name: string;
  args?: Record<string, unknown> | null;
}

/**
 * Why a session call must stop, or `null` when it may continue.
 *
 * Checked after every await: a `session_closed` (or `cancel_tool_call`) may land while the call is
 * waiting, and continuing would create sessions, leases or current-tab pointers for a dead call.
 */
function cancellationReason(context: ToolCallContext, signal: AbortSignal): string | null {
  if (signal.aborted) return abortReason(signal);
  if (isSessionClosed(context.sessionId)) return 'session_closed';
  return null;
}

/**
 * Build the exec context handed to tools.
 * Every callback is bound to the session, so a tool can only claim tabs for its own session.
 */
export function createExecContext(
  context: ToolCallContext,
  session: BrowserSessionState,
  signal: AbortSignal,
): ToolExecutionContext {
  const sessionId = session.sessionId;

  const claim = async (tab: chrome.tabs.Tab, created: boolean): Promise<void> => {
    if (typeof tab?.id !== 'number') return;
    // A tool may finish (or report a created tab) after its call was cancelled / its session was
    // closed. Never write leases or current-tab pointers in that case.
    const reason = cancellationReason(context, signal);
    if (reason) {
      console.info(`${LOG_PREFIX} ignoring tab claim of a finished call`, {
        sessionId,
        callId: context.callId,
        tabId: tab.id,
        created,
        reason,
      });
      return;
    }
    const current = getSession(sessionId) ?? session;
    const claimed = await claimTargetTab(current, tab, context, { created, signal });
    if (!claimed.ok) {
      console.warn(`${LOG_PREFIX} could not claim tab used by tool`, {
        sessionId,
        callId: context.callId,
        tabId: tab.id,
      });
      return;
    }
    if (claimed.tookOverFrom) {
      console.info(`${LOG_PREFIX} took over tab for tool`, {
        sessionId,
        tabId: tab.id,
        from: claimed.tookOverFrom,
      });
    }
    if (created) {
      await addTabToSessionGroup(current, tab);
    }
  };

  return {
    ...context,
    signal,
    onTabCreated: (tab) => claim(tab, true),
    onTabUsed: (tab) => claim(tab, false),
    // A closed session must not reuse (or steal) any tab: report everything as unavailable.
    isTabAvailable: (tabId) => !isSessionClosed(sessionId) && isTabAvailableTo(sessionId, tabId),
    describeTabOwner: (tabId) => {
      const owner = getEffectiveTabOwner(tabId);
      if (!owner) return null;
      return owner === sessionId ? ('self' as TabOwnerKind) : ('other_session' as TabOwnerKind);
    },
  };
}

interface RunOptions {
  tool: DispatchableTool;
  args: Record<string, unknown>;
  execCtx: ToolExecutionContext;
  lockKeys: readonly string[];
  signal: AbortSignal;
}

/** Keep locks while the (ignored) tool promise is still running after a cancellation. */
function releaseWhenSettled(
  execPromise: Promise<unknown>,
  handles: readonly LockHandle[],
  reason: string,
): void {
  let released = false;
  const release = (how: 'settled' | 'grace'): void => {
    if (released) return;
    released = true;
    if (how === 'grace') {
      for (const handle of handles) warnLockAbandoned(handle.key, reason);
    }
    releaseLocks(handles);
  };
  const timer = setTimeout(() => release('grace'), ABORTED_CALL_LOCK_GRACE_MS);
  const clear = (): void => {
    clearTimeout(timer);
    release('settled');
  };
  execPromise.then(clear, clear);
}

/**
 * Run the tool under the given locks, honouring cancellation.
 * - queued + cancelled  -> the lock is never granted, the tool never runs
 * - running + cancelled -> immediate `[cancelled]`, lock kept until the promise settles
 */
async function runWithLocks(options: RunOptions): Promise<ToolResult> {
  const { tool, args, execCtx, lockKeys, signal } = options;

  if (signal.aborted) {
    return cancelledResult(abortReason(signal));
  }

  const handles = await acquireLocks(lockKeys, signal);
  if (!handles) {
    console.info(`${LOG_PREFIX} call cancelled while queued`, {
      sessionId: execCtx.sessionId,
      callId: execCtx.callId,
      lockKeys,
    });
    return cancelledResult(abortReason(signal));
  }

  // Cancellation may have happened while this call was queued for the locks.
  const reasonAfterLocks = cancellationReason(execCtx, signal);
  if (reasonAfterLocks) {
    releaseLocks(handles);
    console.info(`${LOG_PREFIX} call cancelled before execution`, {
      sessionId: execCtx.sessionId,
      callId: execCtx.callId,
      reason: reasonAfterLocks,
      lockKeys,
    });
    return cancelledResult(reasonAfterLocks);
  }

  const execPromise: Promise<ToolResult> = Promise.resolve().then(() =>
    tool.execute(args, execCtx),
  );
  const settled = execPromise.then(
    (result) => ({ kind: 'done' as const, result }),
    (error: unknown) => ({ kind: 'error' as const, error }),
  );
  const abortPromise = new Promise<{ kind: 'cancelled' }>((resolve) => {
    if (signal.aborted) {
      resolve({ kind: 'cancelled' });
      return;
    }
    signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true });
  });

  const winner = await Promise.race([settled, abortPromise]);

  if (winner.kind === 'cancelled') {
    const reason = abortReason(signal);
    console.info(`${LOG_PREFIX} call cancelled while running, keeping locks`, {
      sessionId: execCtx.sessionId,
      callId: execCtx.callId,
      reason,
      lockKeys,
    });
    releaseWhenSettled(execPromise, handles, reason);
    return cancelledResult(reason);
  }

  releaseLocks(handles);
  if (winner.kind === 'error') {
    console.error(`${LOG_PREFIX} tool execution failed`, {
      sessionId: execCtx.sessionId,
      callId: execCtx.callId,
      error: winner.error instanceof Error ? winner.error.message : String(winner.error),
    });
    return executionFailureResult(winner.error);
  }
  return winner.result;
}

/** Sorted, de-duplicated tab lock keys (stable order prevents lock-order inversions). */
function tabLockKeys(tabIds: readonly number[]): string[] {
  return Array.from(new Set(tabIds.filter((id) => typeof id === 'number')))
    .sort((a, b) => a - b)
    .map(tabLockKey);
}

/**
 * Session-no-arg close: `chrome_close_tabs` without `tabIds`/`url` closes the session's current
 * tab. Ownership of every target is validated before anything is closed.
 */
function prepareCloseTabs(
  session: BrowserSessionState,
  args: Record<string, unknown>,
  now: number,
): { ok: true; lockKeys: string[] } | { ok: false; result: ToolResult } {
  const url = typeof args.url === 'string' && args.url.length > 0 ? args.url : undefined;
  const rawTabIds = Array.isArray(args.tabIds)
    ? args.tabIds.filter((id): id is number => typeof id === 'number')
    : [];

  if (url) {
    // URL based close: the tool itself skips tabs owned by other sessions.
    return { ok: true, lockKeys: [] };
  }

  let targets = rawTabIds;
  if (targets.length === 0) {
    if (typeof session.currentTabId !== 'number') {
      return {
        ok: false,
        result: sessionError(
          'tab_not_found',
          'This MCP session has no current tab to close. Pass tabIds, a url, or open a tab with chrome_navigate.',
        ),
      };
    }
    targets = [session.currentTabId];
  }

  for (const tabId of targets) {
    const lease = getLease(tabId);
    if (!lease || lease.sessionId === session.sessionId) continue;
    if (!isLeaseAlive(lease, now)) continue; // expired leases are free to take over
    return {
      ok: false,
      result: ownershipConflictResult(lease, getSession(lease.sessionId)?.clientName, now),
    };
  }

  args.tabIds = targets;
  return { ok: true, lockKeys: tabLockKeys(targets) };
}

/**
 * Dispatch one session-scoped tool call.
 *
 * `context` must be the `ToolCallContext` from the native server; callers without context use the
 * legacy path in `tools/index.ts` instead.
 */
export async function dispatchSessionToolCall(
  param: DispatchToolCallParam,
  context: ToolCallContext | undefined,
  lookup: ToolLookup,
): Promise<ToolResult> {
  const invalid = validateToolCallContext(context);
  if (invalid) {
    return invalidContextResult(invalid);
  }
  const ctx = context as ToolCallContext;

  // A late call of a session the native host already closed must not create any state.
  if (isSessionClosed(ctx.sessionId)) {
    console.info(`${LOG_PREFIX} rejecting call for a closed session`, {
      tool: param.name,
      sessionId: ctx.sessionId,
      callId: ctx.callId,
    });
    return cancelledResult('session_closed');
  }

  const tool = lookup(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }

  // Register before any await so a fast `cancel_tool_call` cannot be missed.
  const call = registerCall(ctx, param.name);
  const signal = call.controller.signal;

  try {
    await hydrateBrowserSessionStore();
    const afterHydrate = cancellationReason(ctx, signal);
    if (afterHydrate) return cancelledResult(afterHydrate);

    // Opportunistic idle cleanup: service workers cannot rely on long-lived timers.
    // The calling session is exempt: it is alive (this call proves it) and is refreshed below.
    await closeIdleSessions(Date.now(), { exceptSessionId: ctx.sessionId });
    const afterIdleSweep = cancellationReason(ctx, signal);
    if (afterIdleSweep) return cancelledResult(afterIdleSweep);

    const session = touchSession(ctx);
    const args: Record<string, unknown> = { ...(param.args ?? {}) };
    const policy = resolveToolPolicy(param.name, args);
    console.info(`${LOG_PREFIX} dispatch`, {
      tool: param.name,
      policy,
      sessionId: ctx.sessionId,
      callId: ctx.callId,
      tabId: args.tabId,
    });

    const execCtx = createExecContext(ctx, session, signal);

    switch (policy) {
      case 'none':
      case 'list_tabs': {
        return await runWithLocks({ tool, args, execCtx, lockKeys: [], signal });
      }

      case 'tab':
      case 'tab_focus': {
        const target = await resolveTargetTab(session, args, ctx, Date.now(), signal);
        if (!target.ok) return target.result;
        args.tabId = target.tabId;
        const lockKeys = tabLockKeys([target.tabId]);
        if (policy === 'tab_focus') {
          lockKeys.push(windowLockKey(target.windowId));
        }
        return await runWithLocks({ tool, args, execCtx, lockKeys, signal });
      }

      case 'switch_tab': {
        const target = await resolveTargetTab(session, args, ctx, Date.now(), signal);
        if (!target.ok) return target.result;
        args.tabId = target.tabId;
        if (typeof args.windowId !== 'number') args.windowId = target.windowId;
        const lockKeys = [...tabLockKeys([target.tabId]), windowLockKey(target.windowId)];
        return await runWithLocks({ tool, args, execCtx, lockKeys, signal });
      }

      case 'navigate': {
        const explicitTabId = typeof args.tabId === 'number' ? args.tabId : undefined;
        const historyOnly = args.refresh === true || args.url === 'back' || args.url === 'forward';
        const background = args.background === true;

        if (typeof explicitTabId === 'number' || historyOnly) {
          // Refresh / history / explicit tab: resolve exactly like a `tab` call.
          const target = await resolveTargetTab(session, args, ctx, Date.now(), signal);
          if (!target.ok) return target.result;
          args.tabId = target.tabId;
          const lockKeys = tabLockKeys([target.tabId]);
          if (!background) lockKeys.push(windowLockKey(target.windowId));
          return await runWithLocks({ tool, args, execCtx, lockKeys, signal });
        }

        // URL navigation: the tool reuses an available tab or opens a new one. Point it at the
        // session's window so the new tab lands next to the tab the session already drives.
        const windowId = await resolveSessionWindowId(session, args);
        if (windowId !== null && typeof args.windowId !== 'number') {
          args.windowId = windowId;
        }
        const lockKeys = !background && windowId !== null ? [windowLockKey(windowId)] : [];
        return await runWithLocks({ tool, args, execCtx, lockKeys, signal });
      }

      case 'close_tabs': {
        const prepared = prepareCloseTabs(session, args, Date.now());
        if (!prepared.ok) return prepared.result;
        return await runWithLocks({ tool, args, execCtx, lockKeys: prepared.lockKeys, signal });
      }

      default: {
        // Unreachable: keeps the switch exhaustive without a runtime fallback.
        const exhaustive: never = policy;
        return createErrorResponse(`Unsupported tab policy: ${String(exhaustive)}`);
      }
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} dispatch failed`, {
      tool: param.name,
      sessionId: ctx.sessionId,
      callId: ctx.callId,
      error: error instanceof Error ? error.message : String(error),
    });
    return executionFailureResult(error);
  } finally {
    finishCall(ctx.callId);
    // Touch the current tab so an actively driven tab never expires mid-session. A closed session
    // is skipped: its leases are being released by the cleanup and must not be refreshed.
    if (!isSessionClosed(ctx.sessionId)) {
      const state = getSession(ctx.sessionId);
      if (typeof state?.currentTabId === 'number') {
        touchLease(ctx.sessionId, state.currentTabId, { callId: ctx.callId, turnId: ctx.turnId });
      }
    }
  }
}
