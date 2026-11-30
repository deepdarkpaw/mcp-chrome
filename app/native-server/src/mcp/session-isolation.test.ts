/**
 * Session isolation integration tests.
 *
 * Starts a real Fastify server on a random loopback port, connects two independent
 * StreamableHTTP MCP clients and verifies that (ARD §6):
 * - both sessions initialize (no "Already connected to a transport" 500),
 * - concurrent tool calls echo their own sessionId / callId back,
 * - DELETE of session A only emits `session_closed` for A, B keeps working,
 * - an unknown `mcp-session-id` gets HTTP 404 + JSON-RPC `-32001`,
 * - client cancellation emits `cancel_tool_call(client_cancelled)` with the same callId,
 * - extension timeouts emit `cancel_tool_call(timeout)` and fail the call.
 *
 * The native messaging host is spied on: `sendMessage` records the frames that would go to the
 * extension and `sendRequestToExtensionAndWait` behaves like a tiny fake extension.
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach } from '@jest/globals';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import nativeMessagingHostInstance, {
  ExtensionRequestCancelledError,
  ExtensionRequestTimeoutError,
} from '../native-messaging-host';
import { NativeMessageType } from 'chrome-mcp-shared';
import Server from '../server';
import { configureToolCallTimeouts } from './register-tools';
import { closeAllSessions, configureSessionRegistry, getSessionCount } from './session-registry';
import { MCP_SESSION_CONFIG } from '../constant';

jest.setTimeout(30000);

/** Frames the native host would have sent to the extension. */
interface RecordedMessage {
  type?: string;
  payload?: any;
  requestId?: string;
}

const messages: RecordedMessage[] = [];
const requests: Array<{ payload: any; type: string; timeoutMs: number; opts: any }> = [];

let sendMessageSpy: any;
let requestSpy: any;
let baseUrl = '';
let port = 0;

/**
 * Minimal fake extension:
 * - `rr_list_published_flows` answers with an empty flow list,
 * - `echo_context` answers with the received `ToolCallContext` as JSON text,
 * - `wait_forever*` tools never answer on their own (they settle on abort or timeout).
 */
function fakeExtensionRequest(
  payload: any,
  type: string,
  timeoutMs: number,
  opts: any = {},
): Promise<any> {
  if (type === 'rr_list_published_flows') {
    return Promise.resolve({ status: 'success', items: [] });
  }

  const toolName: string = payload?.name ?? '';
  const respondsImmediately = !toolName.startsWith('wait_forever');

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () =>
      finish(() => reject(new ExtensionRequestCancelledError('Request cancelled')));

    const timer = setTimeout(() => {
      finish(() => {
        opts.onTimeout?.();
        reject(new ExtensionRequestTimeoutError(`Request timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    if (respondsImmediately) {
      setImmediate(() =>
        finish(() =>
          resolve({
            status: 'success',
            data: {
              content: [{ type: 'text', text: JSON.stringify(payload?.context ?? null) }],
            },
          }),
        ),
      );
    }
  });
}

/** All recorded frames of one type. */
function messagesOfType(type: NativeMessageType): RecordedMessage[] {
  return messages.filter((message) => message.type === type);
}

/** Wait until `predicate` is true (extension messages arrive asynchronously). */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

/** Connect one MCP client to the test server. */
async function connectClient(name: string): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

/** Parse the JSON text block of a tool result. */
function textOf(result: any): any {
  const block = result?.content?.[0];
  return JSON.parse(block.text);
}

beforeAll(async () => {
  sendMessageSpy = jest
    .spyOn(nativeMessagingHostInstance, 'sendMessage')
    .mockImplementation((message: any) => {
      messages.push(message);
    });
  requestSpy = jest
    .spyOn(nativeMessagingHostInstance, 'sendRequestToExtensionAndWait')
    .mockImplementation(
      (payload: any, type: string | undefined, timeoutMs: number | undefined, opts: any) => {
        const requestType = type ?? 'request_data';
        const requestTimeout = timeoutMs ?? 0;
        requests.push({ payload, type: requestType, timeoutMs: requestTimeout, opts });
        // mirror the real implementation: the frame goes out through sendMessage
        nativeMessagingHostInstance.sendMessage({
          type: requestType,
          payload,
          requestId: `mock-request-${requests.length}`,
        });
        return fakeExtensionRequest(payload, requestType, requestTimeout, opts);
      },
    );

  // port 0 => random free port, never 12306 (used by the user's live Chrome host)
  await Server.start(0, nativeMessagingHostInstance);
  port = (Server.getInstance().server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await Server.stop();
  sendMessageSpy?.mockRestore();
  requestSpy?.mockRestore();
});

beforeEach(() => {
  messages.length = 0;
  requests.length = 0;
  configureToolCallTimeouts({ toolCallMs: MCP_SESSION_CONFIG.TOOL_CALL_TIMEOUT_MS });
  configureSessionRegistry({
    maxSessions: MCP_SESSION_CONFIG.MAX_SESSIONS,
    idleTtlMs: MCP_SESSION_CONFIG.IDLE_TTL_MS,
    sweepIntervalMs: MCP_SESSION_CONFIG.SWEEP_INTERVAL_MS,
  });
});

describe('per-session MCP server isolation', () => {
  test('two clients initialize and both can list tools', async () => {
    const a = await connectClient('nek-a');
    const b = await connectClient('nek-b');

    expect(a.transport.sessionId).toBeTruthy();
    expect(b.transport.sessionId).toBeTruthy();
    expect(a.transport.sessionId).not.toBe(b.transport.sessionId);

    const [toolsA, toolsB] = await Promise.all([a.client.listTools(), b.client.listTools()]);
    expect(toolsA.tools.length).toBeGreaterThan(0);
    expect(toolsB.tools.length).toBe(toolsA.tools.length);

    await a.client.close();
    await b.client.close();
  });

  test('concurrent calls echo their own sessionId and unique callIds', async () => {
    const a = await connectClient('nek-a');
    const b = await connectClient('nek-b');

    const [resultA, resultB] = await Promise.all([
      a.client.callTool({ name: 'echo_context', arguments: {} }),
      b.client.callTool({ name: 'echo_context', arguments: {} }),
    ]);

    const contextA = textOf(resultA);
    const contextB = textOf(resultB);

    expect(contextA.sessionId).toBe(a.transport.sessionId);
    expect(contextB.sessionId).toBe(b.transport.sessionId);
    expect(contextA.sessionId).not.toBe(contextB.sessionId);
    expect(contextA.callId).toBeTruthy();
    expect(contextB.callId).toBeTruthy();
    expect(contextA.callId).not.toBe(contextB.callId);
    expect(contextA.clientName).toBe('nek-a');
    expect(contextB.clientName).toBe('nek-b');

    // the extension received exactly two call_tool frames, each with its own context
    const callToolFrames = messagesOfType(NativeMessageType.CALL_TOOL);
    expect(callToolFrames).toHaveLength(2);
    const callIds = callToolFrames.map((frame) => frame.payload.context.callId).sort();
    expect(callIds).toEqual([contextA.callId, contextB.callId].sort());

    await a.client.close();
    await b.client.close();
  });

  test('DELETE of one session only closes that session', async () => {
    const a = await connectClient('nek-a');
    const b = await connectClient('nek-b');
    const sessionA = a.transport.sessionId as string;
    const sessionB = b.transport.sessionId as string;

    messages.length = 0;
    await a.transport.terminateSession();
    await waitFor(() => messagesOfType(NativeMessageType.SESSION_CLOSED).length > 0);

    const closed = messagesOfType(NativeMessageType.SESSION_CLOSED);
    expect(closed).toHaveLength(1);
    expect(closed[0].payload).toEqual({ sessionId: sessionA, reason: 'client_delete' });
    expect(closed.some((frame) => frame.payload.sessionId === sessionB)).toBe(false);

    // B is untouched and still serves calls
    const resultB = await b.client.callTool({ name: 'echo_context', arguments: {} });
    expect(textOf(resultB).sessionId).toBe(sessionB);

    await a.client.close();
    await b.client.close();
  });

  test('unknown mcp-session-id is answered with 404 and JSON-RPC -32001', async () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'unknown-session-id' },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });

    const getResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { 'mcp-session-id': 'unknown-session-id', accept: 'text/event-stream' },
    });
    expect(getResponse.status).toBe(404);
  });

  test('client cancellation sends cancel_tool_call with the same callId', async () => {
    const a = await connectClient('nek-a');
    const controller = new AbortController();

    const pending = a.client
      .callTool({ name: 'wait_forever_cancel', arguments: {} }, undefined, {
        signal: controller.signal,
      })
      .catch((error: Error) => error);

    await waitFor(() =>
      requests.some((request) => request.payload?.name === 'wait_forever_cancel'),
    );
    const callFrame = messagesOfType(NativeMessageType.CALL_TOOL).find(
      (frame) => frame.payload.name === 'wait_forever_cancel',
    );
    const expectedCallId = callFrame?.payload.context.callId as string;

    controller.abort();
    await pending;

    await waitFor(() => messagesOfType(NativeMessageType.CANCEL_TOOL_CALL).length > 0);
    const cancels = messagesOfType(NativeMessageType.CANCEL_TOOL_CALL);
    expect(cancels).toHaveLength(1);
    expect(cancels[0].payload).toEqual({
      sessionId: a.transport.sessionId,
      callId: expectedCallId,
      reason: 'client_cancelled',
    });

    await a.client.close();
  });

  test('extension timeout sends cancel_tool_call with reason timeout', async () => {
    // shrink the forwarded-call timeout so the test does not wait minutes
    configureToolCallTimeouts({ toolCallMs: 150 });

    const a = await connectClient('nek-a');
    const result = await a.client.callTool({ name: 'wait_forever_timeout', arguments: {} });

    expect((result as any).isError).toBe(true);
    expect((result as any).content[0].text).toContain('timed out');

    const callFrame = messagesOfType(NativeMessageType.CALL_TOOL).find(
      (frame) => frame.payload.name === 'wait_forever_timeout',
    );
    expect(callFrame).toBeTruthy();

    await waitFor(() => messagesOfType(NativeMessageType.CANCEL_TOOL_CALL).length > 0);
    const cancels = messagesOfType(NativeMessageType.CANCEL_TOOL_CALL);
    expect(cancels).toHaveLength(1);
    expect(cancels[0].payload).toEqual({
      sessionId: a.transport.sessionId,
      callId: callFrame?.payload.context.callId,
      reason: 'timeout',
    });

    await a.client.close();
  });

  test('a full registry of busy sessions answers 503 without leaking a session', async () => {
    // clients that only `close()` never send DELETE, so earlier tests may have left idle
    // sessions behind (production relies on TTL/eviction for those): start from a clean slate
    await closeAllSessions('server_stopping');
    expect(getSessionCount()).toBe(0);

    const a = await connectClient('nek-a');
    const b = await connectClient('nek-b');

    // keep both sessions busy so nobody can be evicted
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const pendingA = a.client
      .callTool({ name: 'wait_forever_busy_a', arguments: {} }, undefined, {
        signal: controllerA.signal,
      })
      .catch((error: Error) => error);
    const pendingB = b.client
      .callTool({ name: 'wait_forever_busy_b', arguments: {} }, undefined, {
        signal: controllerB.signal,
      })
      .catch((error: Error) => error);
    await waitFor(
      () =>
        requests.filter((request) => request.payload?.name?.startsWith('wait_forever')).length ===
        2,
    );

    configureSessionRegistry({ maxSessions: getSessionCount() });

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'too-many', version: '1.0.0' },
        },
      }),
    });

    expect(response.status).toBe(503);
    const body: any = await response.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.code).toBe(-32000);
    expect(body.id).toBe(42);
    // the rejected initialize must not leave a half-open session behind
    expect(getSessionCount()).toBe(2);

    controllerA.abort();
    controllerB.abort();
    await pendingA;
    await pendingB;
    await a.client.close();
    await b.client.close();
  });
});
