/**
 * Chrome tool registration for one MCP `Server` instance.
 *
 * Every `tools/call` is bound to a `ToolCallContext` (sessionId / callId / turnId / clientName)
 * that travels with the request to the extension, so the extension can keep per-session tab
 * leases, locks and cancellations apart (ARD §3/§4.4).
 *
 * Cancellation paths:
 * - MCP client cancel (`notifications/cancelled` → `extra.signal`) → `cancel_tool_call`
 *   with reason `client_cancelled` and an `[cancelled]` error result;
 * - extension timeout → `cancel_tool_call` with reason `timeout` before failing the call;
 * - session close → in-flight calls are aborted by the session registry and we deliberately do
 *   NOT emit per-call cancels, because `session_closed` already covers the whole session.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import nativeMessagingHostInstance, {
  isExtensionRequestCancelledError,
  isExtensionRequestTimeoutError,
} from '../native-messaging-host';
import {
  DEFAULT_SESSION_ID,
  NativeMessageType,
  TOOL_SCHEMAS,
  extractTurnId,
  formatSessionError,
  type ToolCallContext,
} from 'chrome-mcp-shared';
import { randomUUID } from 'node:crypto';
import { MCP_SESSION_CONFIG } from '../constant';
import {
  isSessionClosing,
  registerInflightCall,
  removeInflightCall,
  sendCancelToolCall,
  setSessionClientName,
  touchSession,
} from './session-registry';
import { logToolCallFinished, logToolCallStarted, type ToolCallOutcome } from '../util/logger';

/** Structural view of the SDK request handler `extra` argument we rely on. */
export interface ToolCallHandlerExtra {
  /** Aborted when the MCP client sends `notifications/cancelled` for this request. */
  signal?: AbortSignal;
  /** Transport session id (Streamable HTTP `Mcp-Session-Id` / legacy SSE session id). */
  sessionId?: string;
  /** JSON-RPC id of the request (diagnostics only). */
  requestId?: string | number;
}

/** Tool name prefix used for published record-replay flows. */
const FLOW_TOOL_PREFIX = 'flow.';

/**
 * Timeouts used when forwarding to the extension. Overridable so tests can inject tiny values
 * instead of waiting minutes (see `configureToolCallTimeouts`).
 */
const callTimeouts = {
  toolCallMs: MCP_SESSION_CONFIG.TOOL_CALL_TIMEOUT_MS,
  flowListMs: MCP_SESSION_CONFIG.FLOW_LIST_TIMEOUT_MS,
};

/** Override extension-call timeouts (tests only; production uses `MCP_SESSION_CONFIG`). */
export function configureToolCallTimeouts(overrides: Partial<typeof callTimeouts>): void {
  Object.assign(callTimeouts, overrides);
}

/** Build the call context attached to a `call_tool` message. */
export function buildToolCallContext(
  server: Server,
  request: CallToolRequest,
  extra: ToolCallHandlerExtra,
): ToolCallContext {
  const sessionId = extra.sessionId ?? DEFAULT_SESSION_ID;
  // remember the client name as soon as initialize ran on this session
  setSessionClientName(sessionId, server.getClientVersion()?.name);
  return {
    sessionId,
    callId: randomUUID(),
    turnId: extractTurnId(request.params?._meta),
    clientName: server.getClientVersion()?.name,
  };
}

/** Register tool handlers on a freshly created MCP server. */
export const setupTools = (server: Server) => {
  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const dynamicTools = await listDynamicFlowTools();
    return { tools: [...TOOL_SCHEMAS, ...dynamicTools] };
  });

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    handleToolCall(server, request, extra),
  );
};

async function listDynamicFlowTools(): Promise<Tool[]> {
  try {
    const response = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
      {},
      'rr_list_published_flows',
      callTimeouts.flowListMs,
    );
    if (response && response.status === 'success' && Array.isArray(response.items)) {
      const tools: Tool[] = [];
      for (const item of response.items) {
        const name = `${FLOW_TOOL_PREFIX}${item.slug}`;
        const description =
          (item.meta && item.meta.tool && item.meta.tool.description) ||
          item.description ||
          'Recorded flow';
        const properties: Record<string, any> = {};
        const required: string[] = [];
        for (const v of item.variables || []) {
          const desc = v.label || v.key;
          const typ = (v.type || 'string').toLowerCase();
          const prop: any = { description: desc };
          if (typ === 'boolean') prop.type = 'boolean';
          else if (typ === 'number') prop.type = 'number';
          else if (typ === 'enum') {
            prop.type = 'string';
            if (v.rules && Array.isArray(v.rules.enum)) prop.enum = v.rules.enum;
          } else if (typ === 'array') {
            // default array of strings; can extend with itemType later
            prop.type = 'array';
            prop.items = { type: 'string' };
          } else {
            prop.type = 'string';
          }
          if (v.default !== undefined) prop.default = v.default;
          if (v.rules && v.rules.required) required.push(v.key);
          properties[v.key] = prop;
        }
        // Run options
        properties['tabTarget'] = { type: 'string', enum: ['current', 'new'], default: 'current' };
        properties['refresh'] = { type: 'boolean', default: false };
        properties['captureNetwork'] = { type: 'boolean', default: false };
        properties['returnLogs'] = { type: 'boolean', default: false };
        properties['timeoutMs'] = { type: 'number', minimum: 0 };
        const tool: Tool = {
          name,
          description,
          inputSchema: { type: 'object', properties, required },
        };
        tools.push(tool);
      }
      return tools;
    }
    return [];
  } catch (e) {
    return [];
  }
}

/** Build an `isError` tool result with a single text block. */
function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Convert an extension reply into an MCP `CallToolResult`. */
function toCallToolResult(response: any): CallToolResult {
  if (response && response.status === 'success') {
    return response.data as CallToolResult;
  }
  return errorResult(`Error calling tool: ${response?.error ?? 'no response payload'}`);
}

/** Per-call cancellation plumbing shared by the direct and flow-proxy paths. */
interface CallScope {
  controller: AbortController;
  onTimeout: () => void;
  /** Reason recorded when the MCP client cancelled the request. */
  clientCancelReason?: 'client_cancelled';
}

/**
 * Handle one `tools/call`: attach session context, track the call, forward it to the extension
 * and translate cancellation/timeout into explicit results.
 */
const handleToolCall = async (
  server: Server,
  request: CallToolRequest,
  extra: ToolCallHandlerExtra,
): Promise<CallToolResult> => {
  const toolName = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  const context = buildToolCallContext(server, request, extra);

  if (isSessionClosing(context.sessionId)) {
    return errorResult(
      formatSessionError('cancelled', `MCP session ${context.sessionId} is closing`),
    );
  }

  const scope: CallScope = {
    controller: new AbortController(),
    onTimeout: () => sendCancelToolCall(context.sessionId, context.callId, 'timeout', toolName),
  };
  const tracked = registerInflightCall(context.sessionId, context.callId, scope.controller);
  if (!tracked && isSessionClosing(context.sessionId)) {
    // lost the race against a session close: never start work for a dead session
    return errorResult(
      formatSessionError('cancelled', `MCP session ${context.sessionId} is closing`),
    );
  }
  touchSession(context.sessionId);

  const clientSignal = extra.signal;
  const onClientAbort = () => {
    if (scope.controller.signal.aborted) return;
    scope.clientCancelReason = 'client_cancelled';
    sendCancelToolCall(context.sessionId, context.callId, 'client_cancelled', toolName);
    // 'client_cancelled' is only a local marker: the registry aborts with 'session_closed'
    scope.controller.abort('client_cancelled');
  };
  if (clientSignal) {
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }

  const startedAt = Date.now();
  logToolCallStarted({
    sessionId: context.sessionId,
    callId: context.callId,
    turnId: context.turnId,
    toolName,
    clientName: context.clientName,
  });

  let outcome: ToolCallOutcome = 'error';
  let errorMessage: string | undefined;
  try {
    const result = await callToolWithContext(toolName, args, context, scope);
    outcome = result.isError ? 'error' : 'success';
    errorMessage = result.isError ? extractText(result) : undefined;
    return result;
  } catch (error) {
    const handled = toCancellationResult(error, scope);
    outcome = handled.outcome;
    errorMessage = handled.text;
    return errorResult(handled.text);
  } finally {
    clientSignal?.removeEventListener('abort', onClientAbort);
    removeInflightCall(context.sessionId, context.callId);
    logToolCallFinished({
      sessionId: context.sessionId,
      callId: context.callId,
      turnId: context.turnId,
      toolName,
      clientName: context.clientName,
      durationMs: Date.now() - startedAt,
      outcome,
      errorMessage,
    });
  }
};

/** Forward the tool call to the extension, resolving dynamic `flow.*` tools first. */
async function callToolWithContext(
  toolName: string,
  args: Record<string, unknown>,
  context: ToolCallContext,
  scope: CallScope,
): Promise<CallToolResult> {
  const requestOptions = { signal: scope.controller.signal, onTimeout: scope.onTimeout };

  if (toolName.startsWith(FLOW_TOOL_PREFIX)) {
    const slug = toolName.slice(FLOW_TOOL_PREFIX.length);
    let listing: any;
    try {
      listing = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
        {},
        'rr_list_published_flows',
        callTimeouts.flowListMs,
        requestOptions,
      );
    } catch (error) {
      if (isExtensionRequestCancelledError(error) || isExtensionRequestTimeoutError(error)) {
        throw error;
      }
      return errorResult(`Error resolving dynamic flow tool: ${(error as Error).message}`);
    }
    const items = (listing && listing.items) || [];
    const match = items.find((it: any) => it.slug === slug);
    if (!match) {
      return errorResult(`Error calling dynamic flow tool: Flow not found for tool ${toolName}`);
    }
    const proxyResponse = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
      { name: 'record_replay_flow_run', args: { flowId: match.id, args }, context },
      NativeMessageType.CALL_TOOL,
      callTimeouts.toolCallMs,
      requestOptions,
    );
    return toCallToolResult(proxyResponse);
  }

  const response = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
    { name: toolName, args, context },
    NativeMessageType.CALL_TOOL,
    callTimeouts.toolCallMs,
    requestOptions,
  );
  return toCallToolResult(response);
}

/** Map a thrown error into a cancelled/timeout/error result description. */
function toCancellationResult(
  error: unknown,
  scope: CallScope,
): { outcome: ToolCallOutcome; text: string } {
  if (isExtensionRequestTimeoutError(error)) {
    return {
      outcome: 'timeout',
      text: `Error calling tool: ${(error as Error).message}`,
    };
  }
  if (isExtensionRequestCancelledError(error)) {
    const text =
      scope.clientCancelReason === 'client_cancelled'
        ? formatSessionError('cancelled', 'Tool call cancelled by the MCP client')
        : formatSessionError('cancelled', 'MCP session was closed while the tool call was running');
    return { outcome: 'cancelled', text };
  }
  return { outcome: 'error', text: `Error calling tool: ${(error as Error)?.message ?? error}` };
}

/** Extract the first text block of a tool result (log/diagnostic helper). */
function extractText(result: CallToolResult): string | undefined {
  const block = result.content?.find((item) => item.type === 'text');
  return block && block.type === 'text' ? block.text : undefined;
}
