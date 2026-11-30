/**
 * Shared helpers for browser-session tests: chrome fake installation, module-state reset,
 * call-context factory and a fake tool registry driven through the real dispatcher.
 */

import { expect } from 'vitest';
import type { ToolCallContext } from 'chrome-mcp-shared';
import { installChromeFake } from './chrome-fake';
import type { FakeChromeController } from './chrome-fake';
import { resetBrowserSessionStore } from '@/entrypoints/background/browser-session/session-store';
import { resetKeyedLocks } from '@/entrypoints/background/browser-session/locks';
import {
  setCurrentTab,
  touchSession,
} from '@/entrypoints/background/browser-session/session-store';
import { claimTab } from '@/entrypoints/background/browser-session/tab-lease';
import { resetCallRegistry } from '@/entrypoints/background/browser-session/call-registry';
import { resetClosedSessions } from '@/entrypoints/background/browser-session/closed-sessions';
import { resetBrowserSessionLifecycle } from '@/entrypoints/background/browser-session/lifecycle';
import type {
  DispatchableTool,
  ToolExecutionContext,
} from '@/entrypoints/background/browser-session/types';

export interface FakeToolInvocation {
  name: string;
  args: Record<string, unknown>;
  execCtx?: ToolExecutionContext;
}

export interface FakeToolRegistry {
  lookup: (name: string) => DispatchableTool | undefined;
  invocations: FakeToolInvocation[];
  /** Register a tool implementation (defaults to a success result echoing the args). */
  register(name: string, impl?: DispatchableTool['execute']): void;
  names: string[];
}

export interface SessionTestHarness {
  fake: FakeChromeController;
  tools: FakeToolRegistry;
}

/** Install a fresh chrome fake and reset every module-level session state. */
export function setupSessionHarness(): SessionTestHarness {
  const fake = installChromeFake();
  resetBrowserSessionStore();
  resetKeyedLocks();
  resetCallRegistry();
  resetClosedSessions();
  resetBrowserSessionLifecycle();
  return { fake, tools: createFakeToolRegistry() };
}

/** Fake tool registry: records invocations and lets each test define its own behaviour. */
export function createFakeToolRegistry(): FakeToolRegistry {
  const impls = new Map<string, DispatchableTool['execute']>();
  const names: string[] = [];
  const invocations: FakeToolInvocation[] = [];

  const defaultImpl: DispatchableTool['execute'] = async (args) => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, args }) }],
    isError: false,
  });

  const lookup = (name: string): DispatchableTool | undefined => {
    if (!impls.has(name)) return undefined;
    return {
      name,
      execute: async (args: any, execCtx?: ToolExecutionContext) => {
        invocations.push({ name, args, execCtx });
        const impl = impls.get(name) ?? defaultImpl;
        return impl(args, execCtx);
      },
    };
  };

  return {
    lookup,
    invocations,
    names,
    register(name, impl) {
      names.push(name);
      impls.set(name, impl ?? defaultImpl);
    },
  };
}

let callCounter = 0;

/** Build a `ToolCallContext` for a session (unique callId per invocation). */
export function createContext(
  sessionId: string,
  overrides: Partial<ToolCallContext> = {},
): ToolCallContext {
  callCounter += 1;
  return {
    sessionId,
    callId: overrides.callId ?? `call-${callCounter}`,
    turnId: overrides.turnId,
    clientName: overrides.clientName,
  };
}

/** Parse the JSON payload of the first text content entry. */
export function readResultPayload(result: { content: { type: string; text?: string }[] }): any {
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') return undefined;
  try {
    return JSON.parse(first.text);
  } catch {
    return first.text;
  }
}

/** Assert that a tool result carries the given `[code]` prefix. */
export function expectErrorCode(
  result: { content: { type: string; text?: string }[] },
  code: string,
): string {
  const first = result.content[0];
  const text = first && first.type === 'text' ? (first.text ?? '') : '';
  expect(text.startsWith(`[${code}] `)).toBe(true);
  return text;
}

/**
 * Seed a session as if a previous call had claimed `currentTabId`.
 * `touchSession` is what the dispatcher uses on every call, so this mirrors real state.
 */
export function seedSession(
  sessionId: string,
  options: { currentTabId?: number; created?: boolean; clientName?: string } = {},
): void {
  touchSession({ sessionId, callId: `seed-${sessionId}`, clientName: options.clientName });
  if (typeof options.currentTabId === 'number') {
    claimTab(sessionId, options.currentTabId, { created: options.created });
    setCurrentTab(sessionId, options.currentTabId);
  }
}

/** Resolve after the microtask queue drains (dispatcher waits on promises only). */
export function tick(times = 1): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i++) chain = chain.then(() => undefined);
  return chain;
}
