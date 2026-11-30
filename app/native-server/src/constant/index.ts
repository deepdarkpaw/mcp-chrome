export enum NATIVE_MESSAGE_TYPE {
  START = 'start',
  STARTED = 'started',
  STOP = 'stop',
  STOPPED = 'stopped',
  PING = 'ping',
  PONG = 'pong',
  ERROR = 'error',
}

export const NATIVE_SERVER_PORT = 12306;

// Timeout constants (in milliseconds)
export const TIMEOUTS = {
  DEFAULT_REQUEST_TIMEOUT: 15000,
  EXTENSION_REQUEST_TIMEOUT: 20000,
  PROCESS_DATA_TIMEOUT: 20000,
} as const;

// Server configuration
export const SERVER_CONFIG = {
  HOST: '127.0.0.1',
  /**
   * CORS origin whitelist - only allow Chrome/Firefox extensions and local debugging.
   * Use RegExp patterns for extension origins, string for exact match.
   */
  CORS_ORIGIN: [/^chrome-extension:\/\//, /^moz-extension:\/\//, 'http://127.0.0.1'] as const,
  LOGGER_ENABLED: false,
} as const;

// HTTP Status codes
export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
} as const;

// ============================================================
// MCP Session Registry Configuration
// ============================================================

/**
 * Bounded-memory settings for the per-session MCP server registry
 * (see `src/mcp/session-registry.ts` and ARD §4.2).
 */
export const MCP_SESSION_CONFIG = {
  /** Maximum number of concurrent MCP sessions kept in memory. */
  MAX_SESSIONS: 64,
  /** A session without any activity for this long is closed (idle_timeout). */
  IDLE_TTL_MS: 12 * 60 * 60 * 1000,
  /** How often idle sessions are swept. */
  SWEEP_INTERVAL_MS: 60 * 1000,
  /** Timeout for a tools/call forwarded to the Chrome extension. */
  TOOL_CALL_TIMEOUT_MS: 120 * 1000,
  /** Timeout for auxiliary extension requests (flow listing, etc). */
  FLOW_LIST_TIMEOUT_MS: 20 * 1000,
} as const;

/**
 * JSON-RPC error bodies returned by the HTTP layer for session problems.
 * `-32001` is used for unknown/expired sessions: per MCP spec the client should
 * drop its session and send a fresh `initialize`.
 */
export const MCP_JSONRPC_ERRORS = {
  SESSION_NOT_FOUND: { code: -32001, message: 'Session not found' },
  SERVER_AT_CAPACITY: { code: -32000, message: 'Too many active MCP sessions' },
} as const;

// ============================================================
// Logging Configuration
// ============================================================

/**
 * Structured file logging settings. The native host must never write to stdout:
 * stdout is the native messaging channel to the Chrome extension.
 */
export const LOG_CONFIG = {
  /** Directory (relative to the compiled `dist/` root) holding log files. */
  DIRECTORY: 'logs',
  /** Log file name inside LOG_CONFIG.DIRECTORY. */
  FILE_NAME: 'native-host.log',
  /** When the log file exceeds this size at startup it is truncated. */
  MAX_FILE_BYTES: 5 * 1024 * 1024,
  /** Default pino level. */
  LEVEL: 'info',
} as const;

// Error messages
export const ERROR_MESSAGES = {
  NATIVE_HOST_NOT_AVAILABLE: 'Native host connection not established.',
  SERVER_NOT_RUNNING: 'Server is not actively running.',
  REQUEST_TIMEOUT: 'Request to extension timed out.',
  INVALID_MCP_REQUEST: 'Invalid MCP request or session.',
  INVALID_SESSION_ID: 'Invalid or missing MCP session ID.',
  INTERNAL_SERVER_ERROR: 'Internal Server Error',
  MCP_SESSION_DELETION_ERROR: 'Internal server error during MCP session deletion.',
  MCP_REQUEST_PROCESSING_ERROR: 'Internal server error during MCP request processing.',
  INVALID_SSE_SESSION: 'Invalid or missing MCP session ID for SSE.',
} as const;

// ============================================================
// Chrome MCP Server Configuration
// ============================================================

/**
 * Environment variables for dynamically resolving the local MCP HTTP endpoint.
 * CHROME_MCP_PORT is the preferred source; MCP_HTTP_PORT is kept for backward compatibility.
 */
export const CHROME_MCP_PORT_ENV = 'CHROME_MCP_PORT';
export const MCP_HTTP_PORT_ENV = 'MCP_HTTP_PORT';

/**
 * Get the actual port the Chrome MCP server is listening on.
 * Priority: CHROME_MCP_PORT env > MCP_HTTP_PORT env > NATIVE_SERVER_PORT default
 */
export function getChromeMcpPort(): number {
  const raw = process.env[CHROME_MCP_PORT_ENV] || process.env[MCP_HTTP_PORT_ENV];
  const port = raw ? Number.parseInt(String(raw), 10) : NaN;
  return Number.isFinite(port) && port > 0 && port <= 65535 ? port : NATIVE_SERVER_PORT;
}

/**
 * Get the full URL to the local Chrome MCP HTTP endpoint.
 * This URL is used by Claude/Codex agents to connect to the MCP server.
 */
export function getChromeMcpUrl(): string {
  return `http://${SERVER_CONFIG.HOST}:${getChromeMcpPort()}/mcp`;
}
