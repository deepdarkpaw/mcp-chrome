/**
 * HTTP Server - Core server implementation.
 *
 * Responsibilities:
 * - Fastify instance management
 * - Plugin registration (CORS, etc.)
 * - Route delegation to specialized modules
 * - MCP transport handling
 * - Server lifecycle management
 */
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import {
  NATIVE_SERVER_PORT,
  TIMEOUTS,
  SERVER_CONFIG,
  HTTP_STATUS,
  ERROR_MESSAGES,
  MCP_JSONRPC_ERRORS,
} from '../constant';
import { NativeMessagingHost } from '../native-messaging-host';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { createMcpServer } from '../mcp/mcp-server';
import {
  closeAllSessions,
  closeSession,
  ensureSessionCapacity,
  getSession,
  registerSession,
  touchSession,
} from '../mcp/session-registry';
import { getNativeLogger } from '../util/logger';
import { AgentStreamManager } from '../agent/stream-manager';
import { AgentChatService } from '../agent/chat-service';
import { CodexEngine } from '../agent/engines/codex';
import { ClaudeEngine } from '../agent/engines/claude';
import { closeDb } from '../agent/db';
import { registerAgentRoutes } from './routes';

// ============================================================
// Types
// ============================================================

interface ExtensionRequestPayload {
  data?: unknown;
}

// ============================================================
// MCP session helpers
// ============================================================

/** Read the `mcp-session-id` header of an MCP HTTP request. */
function readSessionIdHeader(request: FastifyRequest): string | undefined {
  const raw = request.headers['mcp-session-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Answer an unknown/expired session with 404 + JSON-RPC error `-32001`.
 * Per the MCP spec the client must then drop its session id and `initialize` again.
 */
function sendSessionNotFound(reply: FastifyReply): void {
  reply
    .code(HTTP_STATUS.NOT_FOUND)
    .type('application/json')
    .send({
      jsonrpc: '2.0',
      error: { ...MCP_JSONRPC_ERRORS.SESSION_NOT_FOUND },
      id: null,
    });
}

/** JSON-RPC error body used when the session registry is full (HTTP 503). */
function capacityErrorBody(body: unknown): Record<string, unknown> {
  const id =
    body && typeof body === 'object' && 'id' in (body as Record<string, unknown>)
      ? (body as Record<string, unknown>).id
      : null;
  return {
    jsonrpc: '2.0',
    error: { ...MCP_JSONRPC_ERRORS.SERVER_AT_CAPACITY },
    id,
  };
}

/**
 * Close an MCP server + transport that never became (or stopped being) an owned session.
 * Errors are logged, never thrown: this runs on failure paths and must not mask the original error.
 */
async function closeQuietly(
  mcpServer: McpServer,
  transport: StreamableHTTPServerTransport | SSEServerTransport,
): Promise<void> {
  try {
    await transport.close();
  } catch (error) {
    getNativeLogger().warn(
      { evt: 'transport_close_failed', error: (error as Error).message },
      'failed to close MCP transport',
    );
  }
  try {
    await mcpServer.close();
  } catch (error) {
    getNativeLogger().warn(
      { evt: 'mcp_server_close_failed', error: (error as Error).message },
      'failed to close MCP server',
    );
  }
}

// ============================================================
// Server Class
// ============================================================

export class Server {
  private fastify: FastifyInstance;
  public isRunning = false;
  private nativeHost: NativeMessagingHost | null = null;
  private agentStreamManager: AgentStreamManager;
  private agentChatService: AgentChatService;

  constructor() {
    this.fastify = Fastify({ logger: SERVER_CONFIG.LOGGER_ENABLED });
    this.agentStreamManager = new AgentStreamManager();
    this.agentChatService = new AgentChatService({
      engines: [new CodexEngine(), new ClaudeEngine()],
      streamManager: this.agentStreamManager,
    });
    this.setupPlugins();
    this.setupRoutes();
  }

  /**
   * Associate NativeMessagingHost instance.
   */
  public setNativeHost(nativeHost: NativeMessagingHost): void {
    this.nativeHost = nativeHost;
  }

  private async setupPlugins(): Promise<void> {
    await this.fastify.register(cors, {
      origin: (origin, cb) => {
        // Allow requests with no origin (e.g., curl, server-to-server)
        if (!origin) {
          return cb(null, true);
        }
        // Check if origin matches any pattern in whitelist
        const allowed = SERVER_CONFIG.CORS_ORIGIN.some((pattern) =>
          pattern instanceof RegExp ? pattern.test(origin) : origin.startsWith(pattern),
        );
        cb(null, allowed);
      },
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      credentials: true,
    });
  }

  private setupRoutes(): void {
    // Health check
    this.setupHealthRoutes();

    // Extension communication
    this.setupExtensionRoutes();

    // Agent routes (delegated to separate module)
    registerAgentRoutes(this.fastify, {
      streamManager: this.agentStreamManager,
      chatService: this.agentChatService,
    });

    // MCP routes
    this.setupMcpRoutes();
  }

  // ============================================================
  // Health Routes
  // ============================================================

  private setupHealthRoutes(): void {
    this.fastify.get('/ping', async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.status(HTTP_STATUS.OK).send({
        status: 'ok',
        message: 'pong',
      });
    });
  }

  // ============================================================
  // Extension Routes
  // ============================================================

  private setupExtensionRoutes(): void {
    this.fastify.get(
      '/ask-extension',
      async (request: FastifyRequest<{ Body: ExtensionRequestPayload }>, reply: FastifyReply) => {
        if (!this.nativeHost) {
          return reply
            .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.NATIVE_HOST_NOT_AVAILABLE });
        }
        if (!this.isRunning) {
          return reply
            .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.SERVER_NOT_RUNNING });
        }

        try {
          const extensionResponse = await this.nativeHost.sendRequestToExtensionAndWait(
            request.query,
            'process_data',
            TIMEOUTS.EXTENSION_REQUEST_TIMEOUT,
          );
          return reply.status(HTTP_STATUS.OK).send({ status: 'success', data: extensionResponse });
        } catch (error: unknown) {
          const err = error as Error;
          if (err.message.includes('timed out')) {
            return reply
              .status(HTTP_STATUS.GATEWAY_TIMEOUT)
              .send({ status: 'error', message: ERROR_MESSAGES.REQUEST_TIMEOUT });
          } else {
            return reply.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).send({
              status: 'error',
              message: `Failed to get response from extension: ${err.message}`,
            });
          }
        }
      },
    );
  }

  // ============================================================
  // MCP Routes
  // ============================================================

  /**
   * MCP endpoints.
   *
   * Every MCP session gets its own `Server` + transport (see `mcp/session-registry.ts`), therefore
   * many conversations can share this single native host. Requests carrying an unknown
   * `mcp-session-id` are answered with HTTP 404 + a JSON-RPC error so the client knows it has to
   * `initialize` again (MCP spec), and a full registry answers 503 instead of silently reusing a
   * transport.
   */
  private setupMcpRoutes(): void {
    // Legacy SSE endpoint: one dedicated Server + SSEServerTransport per connection
    this.fastify.get('/sse', async (_request, reply) => {
      if (!ensureSessionCapacity()) {
        reply
          .code(HTTP_STATUS.SERVICE_UNAVAILABLE)
          .send({ error: MCP_JSONRPC_ERRORS.SERVER_AT_CAPACITY.message });
        return;
      }

      try {
        reply.raw.writeHead(HTTP_STATUS.OK, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const transport = new SSEServerTransport('/messages', reply.raw);
        const sessionId = transport.sessionId;
        const mcpServer = createMcpServer();
        const registration = registerSession({
          sessionId,
          kind: 'sse',
          server: mcpServer,
          transport,
          clientName: mcpServer.getClientVersion()?.name,
        });

        if (!registration.ok) {
          // capacity was taken between the check above and the registration: do not leak resources
          reply.raw.end();
          await closeQuietly(mcpServer, transport);
          return;
        }

        transport.onclose = () => {
          void closeSession(sessionId, 'transport_closed');
        };
        reply.raw.on('close', () => {
          void closeSession(sessionId, 'transport_closed');
        });

        await mcpServer.connect(transport);
        reply.raw.write(':\n\n');
      } catch (error) {
        getNativeLogger().error(
          { evt: 'sse_session_failed', error: (error as Error).message },
          'failed to open SSE MCP session',
        );
        if (!reply.raw.headersSent && !reply.sent) {
          reply.code(HTTP_STATUS.INTERNAL_SERVER_ERROR).send(ERROR_MESSAGES.INTERNAL_SERVER_ERROR);
        } else if (!reply.raw.writableEnded) {
          // closing the stream triggers the 'close' handler that closes the registration
          reply.raw.end();
        }
      }
    });

    // Legacy SSE messages endpoint
    this.fastify.post('/messages', async (req, reply) => {
      try {
        const { sessionId } = req.query as { sessionId?: string };
        const entry = getSession(sessionId);
        if (!sessionId || !entry || !(entry.transport instanceof SSEServerTransport)) {
          sendSessionNotFound(reply);
          return;
        }

        touchSession(sessionId);
        await entry.transport.handlePostMessage(req.raw, reply.raw, req.body);
      } catch (error) {
        if (!reply.sent) {
          reply.code(HTTP_STATUS.INTERNAL_SERVER_ERROR).send(ERROR_MESSAGES.INTERNAL_SERVER_ERROR);
        }
      }
    });

    // MCP POST endpoint (Streamable HTTP)
    this.fastify.post('/mcp', async (request, reply) => {
      const sessionId = readSessionIdHeader(request);

      if (sessionId) {
        const entry = getSession(sessionId);
        if (!entry || !(entry.transport instanceof StreamableHTTPServerTransport)) {
          sendSessionNotFound(reply);
          return;
        }

        touchSession(sessionId);
        try {
          await entry.transport.handleRequest(request.raw, reply.raw, request.body);
        } catch (error) {
          if (!reply.sent) {
            reply
              .code(HTTP_STATUS.INTERNAL_SERVER_ERROR)
              .send({ error: ERROR_MESSAGES.MCP_REQUEST_PROCESSING_ERROR });
          }
        }
        return;
      }

      if (!isInitializeRequest(request.body)) {
        reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: ERROR_MESSAGES.INVALID_MCP_REQUEST });
        return;
      }

      if (!ensureSessionCapacity()) {
        reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send(capacityErrorBody(request.body));
        return;
      }

      const mcpServer = createMcpServer();
      let registeredSessionId: string | undefined;
      let initializeHeldSessionId: string | undefined;
      let clientRequestedDelete = false;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => (initializeHeldSessionId ??= randomUUID()),
        onsessioninitialized: (initializedSessionId) => {
          const registration = registerSession({
            sessionId: initializedSessionId,
            kind: 'streamable-http',
            server: mcpServer,
            transport,
            clientName: mcpServer.getClientVersion()?.name,
          });
          if (registration.ok) {
            registeredSessionId = initializedSessionId;
          } else {
            getNativeLogger().error(
              { evt: 'session_register_failed', sessionId: initializedSessionId },
              'failed to register initialized MCP session (capacity)',
            );
          }
        },
        onsessionclosed: () => {
          // DELETE: transport.close() right after this triggers onclose, keep the real reason
          clientRequestedDelete = true;
        },
      });

      transport.onclose = () => {
        const transportSessionId = transport.sessionId;
        if (!transportSessionId) return;
        void closeSession(
          transportSessionId,
          clientRequestedDelete ? 'client_delete' : 'transport_closed',
        );
      };

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (error) {
        getNativeLogger().error(
          {
            evt: 'mcp_initialize_failed',
            sessionId: transport.sessionId,
            error: (error as Error).message,
          },
          'failed to handle MCP initialize request',
        );
        if (!reply.sent) {
          reply
            .code(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.MCP_REQUEST_PROCESSING_ERROR });
        }
      } finally {
        // never leak a Server/transport that did not end up owning a registered session
        if (!registeredSessionId) {
          await closeQuietly(mcpServer, transport);
        }
        if (registeredSessionId) {
          touchSession(registeredSessionId);
        }
      }
    });

    // MCP GET endpoint (SSE stream)
    this.fastify.get('/mcp', async (request, reply) => {
      const sessionId = readSessionIdHeader(request);
      const entry = getSession(sessionId);

      if (!sessionId || !entry || !(entry.transport instanceof StreamableHTTPServerTransport)) {
        sendSessionNotFound(reply);
        return;
      }

      touchSession(sessionId);

      try {
        await entry.transport.handleRequest(request.raw, reply.raw);
        if (!reply.sent) {
          reply.hijack();
        }
      } catch {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    });

    // MCP DELETE endpoint: client terminates its own session
    this.fastify.delete('/mcp', async (request, reply) => {
      const sessionId = readSessionIdHeader(request);
      const entry = getSession(sessionId);

      if (!sessionId || !entry || !(entry.transport instanceof StreamableHTTPServerTransport)) {
        sendSessionNotFound(reply);
        return;
      }

      touchSession(sessionId);

      try {
        await entry.transport.handleRequest(request.raw, reply.raw);
        if (!reply.sent) {
          reply.code(HTTP_STATUS.NO_CONTENT).send();
        }
        // transport.onclose already closed it with reason 'client_delete'; this is a no-op then
        await closeSession(sessionId, 'client_delete');
      } catch (error) {
        if (!reply.sent) {
          reply
            .code(HTTP_STATUS.INTERNAL_SERVER_ERROR)
            .send({ error: ERROR_MESSAGES.MCP_SESSION_DELETION_ERROR });
        }
      }
    });
  }

  // ============================================================
  // Server Lifecycle
  // ============================================================

  public async start(port = NATIVE_SERVER_PORT, nativeHost: NativeMessagingHost): Promise<void> {
    if (!this.nativeHost) {
      this.nativeHost = nativeHost;
    } else if (this.nativeHost !== nativeHost) {
      this.nativeHost = nativeHost;
    }

    if (this.isRunning) {
      return;
    }

    try {
      await this.fastify.listen({ port, host: SERVER_CONFIG.HOST });

      // Set port environment variables after successful listen for Chrome MCP URL resolution
      process.env.CHROME_MCP_PORT = String(port);
      process.env.MCP_HTTP_PORT = String(port);

      this.isRunning = true;
    } catch (err) {
      this.isRunning = false;
      throw err;
    }
  }

  public async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    try {
      // Close MCP sessions first so the extension can release their tabs/leases while the
      // native messaging port is still open.
      await closeAllSessions('server_stopping');
      await this.fastify.close();
      closeDb();
      this.isRunning = false;
    } catch (err) {
      this.isRunning = false;
      closeDb();
      throw err;
    }
  }

  public getInstance(): FastifyInstance {
    return this.fastify;
  }
}

const serverInstance = new Server();
export default serverInstance;
