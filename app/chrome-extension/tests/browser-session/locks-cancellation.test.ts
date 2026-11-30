/**
 * Locking + cancellation tests.
 *
 * Covers: FIFO serialization on one tab, parallelism across tabs, window serialization for
 * focus-changing (`tab_focus`) calls, cancellation of queued calls (never executed) and of running
 * calls (immediate `[cancelled]`, lock kept until the underlying promise settles).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchSessionToolCall } from '@/entrypoints/background/browser-session/dispatcher';
import { cancelCall } from '@/entrypoints/background/browser-session/call-registry';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { createContext, expectErrorCode, setupSessionHarness } from './helpers';
import type { SessionTestHarness } from './helpers';

const READ_PAGE = TOOL_NAMES.BROWSER.READ_PAGE;
const SCREENSHOT = TOOL_NAMES.BROWSER.SCREENSHOT;

let harness: SessionTestHarness;
let order: string[] = [];
let gates: (() => void)[] = [];
let concurrent = 0;
let maxConcurrent = 0;

/** Let every pending promise / microtask settle. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function trackableTool(label: string): void {
  order.push(`start:${label}`);
  concurrent += 1;
  maxConcurrent = Math.max(maxConcurrent, concurrent);
  // The tool "runs" until the test opens its gate.
  return new Promise<void>((resolve) => {
    gates.push(() => {
      concurrent -= 1;
      order.push(`end:${label}`);
      resolve();
    });
  }).then(() => undefined) as unknown as void;
}

beforeEach(() => {
  harness = setupSessionHarness();
  order = [];
  gates = [];
  concurrent = 0;
  maxConcurrent = 0;

  const impl = async (args: Record<string, unknown>, execCtx?: { sessionId: string }) => {
    await trackableTool(String(args.label));
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ tabId: args.tabId, sessionId: execCtx?.sessionId }),
        },
      ],
      isError: false,
    };
  };
  harness.tools.register(READ_PAGE, impl);
  harness.tools.register(SCREENSHOT, impl);
});

describe('tab locks', () => {
  it('serializes three calls on the same tab in FIFO order', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const context = createContext('sid-a');

    const calls = ['1', '2', '3'].map((label) =>
      dispatchSessionToolCall(
        { name: READ_PAGE, args: { tabId: tab.id, label } },
        { ...context, callId: `c-${label}` },
        harness.tools.lookup,
      ),
    );

    await flush();
    expect(order).toEqual(['start:1']);

    gates[0]();
    await flush();
    expect(order).toEqual(['start:1', 'end:1', 'start:2']);

    gates[1]();
    await flush();
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3']);

    gates[2]();
    await Promise.all(calls);
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
    expect(maxConcurrent).toBe(1);
  });

  it('runs calls on different tabs in parallel', async () => {
    const tab1 = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tab2 = harness.fake.addTab({ url: 'https://b.example/' });
    const sessionA = createContext('sid-a');
    const sessionB = createContext('sid-b');

    const first = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab1.id, label: '1' } },
      sessionA,
      harness.tools.lookup,
    );
    const second = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab2.id, label: '2' } },
      sessionB,
      harness.tools.lookup,
    );

    await flush();
    expect(maxConcurrent).toBe(2);
    expect(order.sort()).toEqual(['start:1', 'start:2']);

    for (const gate of gates) gate();
    await Promise.all([first, second]);
    expect(order.filter((entry) => entry.startsWith('end'))).toHaveLength(2);
  });

  it('serializes focus-changing calls that share a window', async () => {
    const tab1 = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const tab2 = harness.fake.addTab({ url: 'https://b.example/' });
    const sessionA = createContext('sid-a');

    const first = dispatchSessionToolCall(
      { name: SCREENSHOT, args: { tabId: tab1.id, label: 'shot-1' } },
      { ...sessionA, callId: 'c-shot-1' },
      harness.tools.lookup,
    );
    const second = dispatchSessionToolCall(
      { name: SCREENSHOT, args: { tabId: tab2.id, label: 'shot-2' } },
      { ...sessionA, callId: 'c-shot-2' },
      harness.tools.lookup,
    );

    await flush();
    // Different tabs, same window: the window lock keeps them apart (only one started).
    expect(order).toEqual(['start:shot-1']);
    expect(maxConcurrent).toBe(1);

    gates[0]();
    await flush();
    expect(order).toEqual(['start:shot-1', 'end:shot-1', 'start:shot-2']);

    gates[1]();
    await Promise.all([first, second]);
    expect(maxConcurrent).toBe(1);
  });
});

describe('cancellation', () => {
  it('removes a queued call from the queue and never executes it', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const context = createContext('sid-a');

    const first = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id, label: '1' } },
      { ...context, callId: 'c-1' },
      harness.tools.lookup,
    );
    await flush();

    const second = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id, label: '2' } },
      { ...context, callId: 'c-2' },
      harness.tools.lookup,
    );
    await flush();
    expect(order).toEqual(['start:1']);

    expect(cancelCall('sid-a', 'c-2', 'client_cancelled')).toBe(true);
    const cancelled = await second;
    expect(cancelled.isError).toBe(true);
    expectErrorCode(cancelled, 'cancelled');

    gates[0]();
    await flush();
    // The cancelled call never started, so the tab stays idle after call 1.
    expect(order).toEqual(['start:1', 'end:1']);

    await first;
  });

  it('returns [cancelled] immediately but keeps the lock until the tool promise settles', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const context = createContext('sid-a');

    const running = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id, label: '1' } },
      { ...context, callId: 'c-1' },
      harness.tools.lookup,
    );
    await flush();
    expect(order).toEqual(['start:1']);

    cancelCall('sid-a', 'c-1', 'timeout');
    const cancelled = await running;
    expect(cancelled.isError).toBe(true);
    expectErrorCode(cancelled, 'cancelled');
    // The cancelled tool keeps running underneath: no `end` yet.
    expect(order).toEqual(['start:1']);

    const next = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id, label: '2' } },
      { ...context, callId: 'c-2' },
      harness.tools.lookup,
    );
    await flush();
    // Still locked by the zombie call.
    expect(order).toEqual(['start:1']);

    gates[0]();
    await flush();
    expect(order).toEqual(['start:1', 'end:1', 'start:2']);

    gates[1]();
    await next;
  });

  it('only cancels calls of the requesting session', async () => {
    const tab = harness.fake.addTab({ url: 'https://a.example/', active: true });
    const sessionA = createContext('sid-a');

    const running = dispatchSessionToolCall(
      { name: READ_PAGE, args: { tabId: tab.id, label: '1' } },
      { ...sessionA, callId: 'c-1' },
      harness.tools.lookup,
    );
    await flush();

    // A foreign session must not be able to cancel this call.
    expect(cancelCall('sid-b', 'c-1', 'client_cancelled')).toBe(false);

    gates[0]();
    const result = await running;
    expect(result.isError).toBe(false);
  });
});
