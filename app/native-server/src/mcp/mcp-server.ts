/**
 * Factory for MCP `Server` instances.
 *
 * Every MCP session owns its own `Server` (protocol) instance: an MCP `Protocol` can only be
 * connected to a single transport, and sharing one instance across sessions either throws
 * `Already connected to a transport...` (new SDK) or silently sends one session's results to
 * another session's transport (old SDK). `createMcpServer()` therefore *always* returns a fresh
 * instance with the tools registered; the session registry keeps them separate.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { setupTools } from './register-tools';

/** MCP server name reported in `initialize` responses. */
export const MCP_SERVER_NAME = 'ChromeMcpServer';

/** MCP server version reported in `initialize` responses. */
export const MCP_SERVER_VERSION = '1.0.0';

/**
 * Create a new MCP `Server` with all Chrome tools registered.
 * Callers own the instance: they must connect it to exactly one transport and close it afterwards.
 */
export const createMcpServer = (): Server => {
  const server = new Server(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  setupTools(server);
  return server;
};
