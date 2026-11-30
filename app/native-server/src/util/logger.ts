/**
 * Structured file logging for the native messaging host.
 *
 * Hard rule: **stdout is the native messaging channel** (4 byte little-endian length + JSON body).
 * Writing anything to stdout corrupts the protocol, therefore this logger only ever writes to a
 * file (or to a null sink). Plain pino defaults to stdout, so a destination is always provided.
 *
 * Default file: `dist/logs/native-host.log` (i.e. `<executable dir>/logs`). The file is truncated
 * at startup when it is larger than `LOG_CONFIG.MAX_FILE_BYTES` to keep the footprint bounded.
 *
 * Environment overrides:
 * - `MCP_NATIVE_LOG_FILE`  absolute/relative path of the log file (implicitly disables silence)
 * - `MCP_NATIVE_LOG_LEVEL` pino level name, defaults to `LOG_CONFIG.LEVEL`
 *
 * Under jest (`JEST_WORKER_ID`/`NODE_ENV=test`) logging is silenced so test output stays clean.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino, { type Logger } from 'pino';
import { LOG_CONFIG } from '../constant';

export type { Logger };

/** No-op sink used when logging is disabled (never touches stdout). */
const NULL_DESTINATION = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  },
});

let cachedLogger: Logger | null = null;

/** True when running inside jest. */
function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;
}

/** Absolute path of the log file, honoring `MCP_NATIVE_LOG_FILE`. */
export function resolveLogFilePath(): string {
  const override = process.env.MCP_NATIVE_LOG_FILE?.trim();
  if (override) return path.resolve(override);
  return path.join(__dirname, '..', LOG_CONFIG.DIRECTORY, LOG_CONFIG.FILE_NAME);
}

/**
 * Ensure the log directory exists and truncate an oversized log file.
 * Failures are reported on stderr (never stdout) and never abort startup.
 */
function prepareLogFile(filePath: string): boolean {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > LOG_CONFIG.MAX_FILE_BYTES) {
      fs.truncateSync(filePath, 0);
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `[native-log] cannot prepare log file ${filePath}: ${(error as Error).message}\n`,
    );
    return false;
  }
}

/** Build a logger writing structured JSON lines to the log file (or silence under jest). */
export function createLogger(): Logger {
  const overridePath = process.env.MCP_NATIVE_LOG_FILE?.trim();
  if (isTestEnvironment() && !overridePath) {
    return pino({ level: 'silent' }, NULL_DESTINATION);
  }

  const level = process.env.MCP_NATIVE_LOG_LEVEL?.trim() || LOG_CONFIG.LEVEL;
  const filePath = resolveLogFilePath();
  if (!prepareLogFile(filePath)) {
    return pino({ level: 'silent' }, NULL_DESTINATION);
  }

  // sync writes keep the last events on disk even when the host is killed by Chrome.
  const destination = pino.destination({ dest: filePath, sync: true, mkdir: true });
  return pino(
    {
      level,
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
      },
    },
    destination,
  );
}

/** Lazily created process-wide logger. */
export function getNativeLogger(): Logger {
  if (!cachedLogger) {
    cachedLogger = createLogger();
  }
  return cachedLogger;
}

/** Drop the cached logger (used by tests that change logging env/config). */
export function resetNativeLogger(): void {
  cachedLogger = null;
}

// ============================================================
// Structured event helpers (session / tool call lifecycle)
// ============================================================

/** MCP session transport kind. */
export type LoggedSessionKind = 'streamable-http' | 'sse';

/** Terminal state of a forwarded tool call. */
export type ToolCallOutcome = 'success' | 'error' | 'cancelled' | 'timeout';

export interface SessionLogFields {
  sessionId: string;
  kind?: LoggedSessionKind;
  clientName?: string;
  reason?: string;
  sessionCount?: number;
  idleMs?: number;
  lifetimeMs?: number;
  /** In-flight tool calls aborted by this close. */
  abortedCalls?: number;
  /** Set when the `session_closed` frame could not be sent to the extension. */
  notifyError?: string;
  /** Set when `server.close()` failed. */
  closeError?: string;
}

/** Record creation of an MCP session. */
export function logSessionCreated(fields: SessionLogFields): void {
  getNativeLogger().info({ evt: 'session_created', ...fields }, 'mcp session created');
}

/** Record closure of an MCP session together with the close reason. */
export function logSessionClosed(fields: SessionLogFields): void {
  getNativeLogger().info({ evt: 'session_closed', ...fields }, 'mcp session closed');
}

/** Record eviction of an idle session to make room for a new one. */
export function logSessionEvicted(fields: SessionLogFields): void {
  getNativeLogger().warn({ evt: 'session_evicted', ...fields }, 'mcp session evicted');
}

/** Record refusal of a new session because every session is busy. */
export function logSessionCapacityExceeded(fields: { sessionCount: number; maxSessions: number }) {
  getNativeLogger().warn(
    { evt: 'session_capacity_exceeded', ...fields },
    'mcp session capacity exceeded',
  );
}

/** Record the outcome of a single idle-session sweep. */
export function logSessionSweep(fields: {
  swept: number;
  expiredSessionIds: string[];
  sessionCount: number;
}): void {
  if (fields.swept === 0) return;
  getNativeLogger().info({ evt: 'session_idle_sweep', ...fields }, 'idle mcp sessions closed');
}

export interface ToolCallLogFields {
  sessionId: string;
  callId: string;
  turnId?: string;
  toolName: string;
  clientName?: string;
  durationMs?: number;
  outcome?: ToolCallOutcome;
  errorMessage?: string;
}

/** Record the start of a tool call forwarded to the extension. */
export function logToolCallStarted(fields: ToolCallLogFields): void {
  getNativeLogger().info({ evt: 'tool_call_started', ...fields }, 'tool call started');
}

/** Record the terminal state of a tool call forwarded to the extension. */
export function logToolCallFinished(fields: ToolCallLogFields): void {
  getNativeLogger().info({ evt: 'tool_call_finished', ...fields }, 'tool call finished');
}

/** Record a cancel_tool_call message sent to the extension. */
export function logToolCallCancelSent(fields: {
  sessionId: string;
  callId: string;
  reason: string;
  toolName?: string;
}): void {
  getNativeLogger().warn({ evt: 'tool_call_cancel_sent', ...fields }, 'tool call cancel sent');
}
