/**
 * Unit tests for the MCP session registry: bounded memory (MAX_SESSIONS + idle eviction),
 * idle TTL sweeping, idempotent close and in-flight call abortion (ARD §4.2/§6).
 */
import { describe, expect, test, beforeEach, afterEach, jest } from '@jest/globals';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { NativeMessageType } from 'chrome-mcp-shared';
import nativeMessagingHostInstance from '../native-messaging-host';
import {
  SESSION_CLOSED_ABORT_REASON,
  type McpSessionTransport,
  closeAllSessions,
  closeSession,
  configureSessionRegistry,
  ensureSessionCapacity,
  getSession,
  getSessionCount,
  registerInflightCall,
  registerSession,
  resetSessionRegistry,
  sweepIdleSessions,
} from './session-registry';

interface FakeSession {
  server: McpServer;
  closeCalls: number;
  transport: McpSessionTransport;
}

/** Build a fake MCP server/transport pair (the registry only needs `close()`). */
function createFakeSession(): FakeSession {
  const fake: FakeSession = {
    server: null as unknown as McpServer,
    closeCalls: 0,
    transport: {} as McpSessionTransport,
  };
  fake.server = {
    close: async () => {
      fake.closeCalls += 1;
    },
  } as unknown as McpServer;
  return fake;
}

let sendMessageSpy: any;
let messages: Array<{ type?: string; payload?: any }> = [];

/** Register a session backed by a fake server and return its fake. */
function registerFakeSession(sessionId: string): FakeSession {
  const fake = createFakeSession();
  registerSession({
    sessionId,
    kind: 'streamable-http',
    server: fake.server,
    transport: fake.transport,
    clientName: 'jest-client',
  });
  return fake;
}

/** Let pending promise chains (closeSession's awaits) settle. */
async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  messages = [];
  resetSessionRegistry();
  configureSessionRegistry({ maxSessions: 4, idleTtlMs: 60_000, sweepIntervalMs: 600_000 });
  sendMessageSpy = jest
    .spyOn(nativeMessagingHostInstance, 'sendMessage')
    .mockImplementation((message: any) => {
      messages.push(message);
    });
});

afterEach(() => {
  resetSessionRegistry();
  sendMessageSpy?.mockRestore();
});

describe('session registry', () => {
  test('registerSession is idempotent and tracks activity', () => {
    const first = registerSession({
      sessionId: 'session-a',
      kind: 'streamable-http',
      server: createFakeSession().server,
      transport: {} as McpSessionTransport,
    });
    const second = registerSession({
      sessionId: 'session-a',
      kind: 'streamable-http',
      server: createFakeSession().server,
      transport: {} as McpSessionTransport,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(getSessionCount()).toBe(1);
    if (first.ok && second.ok) {
      expect(second.entry).toBe(first.entry);
    }
  });

  test('evicts the least recently active idle session when full', async () => {
    configureSessionRegistry({ maxSessions: 2 });

    const sessionA = registerFakeSession('session-a');
    await flushAsync();
    const sessionB = registerFakeSession('session-b');
    await flushAsync();

    // make A the least recently used session
    const entryA = getSession('session-a');
    const entryB = getSession('session-b');
    expect(entryA).toBeTruthy();
    expect(entryB).toBeTruthy();
    entryA!.lastActivityAt = Date.now() - 10_000;
    entryB!.lastActivityAt = Date.now();

    const sessionC = registerFakeSession('session-c');
    await flushAsync();

    expect(getSession('session-a')).toBeUndefined();
    expect(getSession('session-b')).toBeTruthy();
    expect(getSession('session-c')).toBeTruthy();
    expect(getSessionCount()).toBe(2);
    expect(sessionA.closeCalls).toBe(1);
    expect(sessionC.closeCalls).toBe(0);

    const closed = messages.filter((m) => m.type === NativeMessageType.SESSION_CLOSED);
    expect(closed).toHaveLength(1);
    expect(closed[0].payload).toEqual({ sessionId: 'session-a', reason: 'evicted' });
  });

  test('refuses new sessions when every session has in-flight calls', async () => {
    configureSessionRegistry({ maxSessions: 1 });
    const sessionA = registerFakeSession('session-a');
    expect(registerInflightCall('session-a', 'call-1', new AbortController())).toBe(true);

    expect(ensureSessionCapacity()).toBe(false);
    const rejected = registerSession({
      sessionId: 'session-b',
      kind: 'streamable-http',
      server: createFakeSession().server,
      transport: {} as McpSessionTransport,
    });

    expect(rejected).toEqual({ ok: false, reason: 'capacity' });
    expect(getSessionCount()).toBe(1);
    expect(getSession('session-a')).toBeTruthy();
    expect(sessionA.closeCalls).toBe(0);
  });

  test('sweeps sessions idle beyond the TTL but keeps busy ones', async () => {
    configureSessionRegistry({ idleTtlMs: 1_000 });

    const idle = registerFakeSession('session-idle');
    const busy = registerFakeSession('session-busy');
    registerInflightCall('session-busy', 'call-busy', new AbortController());

    const swept = sweepIdleSessions(Date.now() + 5_000);
    await flushAsync();

    expect(swept).toEqual(['session-idle']);
    expect(getSession('session-idle')).toBeUndefined();
    expect(getSession('session-busy')).toBeTruthy();
    expect(idle.closeCalls).toBe(1);
    expect(busy.closeCalls).toBe(0);

    const closed = messages.filter((m) => m.type === NativeMessageType.SESSION_CLOSED);
    expect(closed).toHaveLength(1);
    expect(closed[0].payload).toEqual({ sessionId: 'session-idle', reason: 'idle_timeout' });
  });

  test('closeSession aborts in-flight calls and does not emit per-call cancels', async () => {
    const session = registerFakeSession('session-a');
    const controller = new AbortController();
    registerInflightCall('session-a', 'call-1', controller);

    await closeSession('session-a', 'server_stopping');

    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe(SESSION_CLOSED_ABORT_REASON);
    expect(getSession('session-a')).toBeUndefined();
    expect(session.closeCalls).toBe(1);

    const closed = messages.filter((m) => m.type === NativeMessageType.SESSION_CLOSED);
    expect(closed).toHaveLength(1);
    expect(closed[0].payload).toEqual({ sessionId: 'session-a', reason: 'server_stopping' });
    expect(messages.filter((m) => m.type === NativeMessageType.CANCEL_TOOL_CALL)).toHaveLength(0);

    // idempotent: a second close (e.g. transport.onclose after server.close) is a no-op
    await closeSession('session-a', 'transport_closed');
    expect(session.closeCalls).toBe(1);
    expect(messages.filter((m) => m.type === NativeMessageType.SESSION_CLOSED)).toHaveLength(1);
  });

  test('closeAllSessions closes every session once', async () => {
    const a = registerFakeSession('session-a');
    const b = registerFakeSession('session-b');

    await closeAllSessions('server_stopping');

    expect(getSessionCount()).toBe(0);
    expect(a.closeCalls).toBe(1);
    expect(b.closeCalls).toBe(1);
    const closed = messages.filter((m) => m.type === NativeMessageType.SESSION_CLOSED);
    expect(closed).toHaveLength(2);
    expect(closed.map((m) => m.payload.reason)).toEqual(['server_stopping', 'server_stopping']);
  });
});
