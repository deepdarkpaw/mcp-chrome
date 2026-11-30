#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOL_SCHEMAS } from 'chrome-mcp-shared';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as fs from 'fs';
import * as path from 'path';
import { getNativeLogger } from '../util/logger';

let stdioMcpServer: Server | null = null;
let mcpClient: Client | null = null;

// Read configuration from stdio-config.json
const loadConfig = () => {
  try {
    const configPath = path.join(__dirname, 'stdio-config.json');
    const configData = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(configData);
  } catch (error) {
    console.error('Failed to load stdio-config.json:', error);
    throw new Error('Configuration file stdio-config.json not found or invalid');
  }
};

export const getStdioMcpServer = () => {
  if (stdioMcpServer) {
    return stdioMcpServer;
  }
  stdioMcpServer = new Server(
    {
      name: 'StdioChromeMcpServer',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  setupTools(stdioMcpServer);
  return stdioMcpServer;
};

export const ensureMcpClient = async (options: { forceReconnect?: boolean } = {}) => {
  const { forceReconnect = false } = options;

  if (mcpClient && !forceReconnect) {
    try {
      await mcpClient.ping();
      return mcpClient;
    } catch (error) {
      // The native host may have answered 404 for our session (session evicted / server restarted):
      // drop the dead client and reconnect below.
      getNativeLogger().warn(
        { evt: 'stdio_proxy_client_stale', error: (error as Error).message },
        'stdio proxy MCP client is stale, reconnecting',
      );
      await disposeMcpClient();
    }
  } else if (mcpClient) {
    await disposeMcpClient();
  }

  try {
    const config = loadConfig();
    const client = new Client({ name: 'Mcp Chrome Proxy', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {});
    await client.connect(transport);
    mcpClient = client;
    return mcpClient;
  } catch (error) {
    getNativeLogger().error(
      { evt: 'stdio_proxy_connect_failed', error: (error as Error).message },
      'failed to connect stdio proxy to the local MCP server',
    );
    return undefined;
  }
};

/** Close and forget the current HTTP MCP client. */
async function disposeMcpClient(): Promise<void> {
  const current = mcpClient;
  mcpClient = null;
  if (!current) return;
  try {
    await current.close();
  } catch {
    // already dead: nothing to release
  }
}

/** True when the failure means "our HTTP session is gone" and a reconnect should be attempted. */
function isSessionLostError(error: any): boolean {
  const message = String(error?.message ?? error ?? '').toLowerCase();
  return (
    message.includes('session not found') ||
    message.includes('404') ||
    message.includes('not connected') ||
    message.includes('terminated') ||
    message.includes('fetch failed')
  );
}

export const setupTools = (server: Server) => {
  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS }));

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(request.params.name, request.params.arguments || {}),
  );

  // List resources handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));

  // List prompts handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));
};

const handleToolCall = async (name: string, args: any): Promise<CallToolResult> => {
  try {
    // Use a sane default of 2 minutes; the previous value mistakenly used 2*6*1000 (12s)
    const DEFAULT_CALL_TIMEOUT_MS = 2 * 60 * 1000;

    let client = await ensureMcpClient();
    if (!client) {
      throw new Error('Failed to connect to MCP server');
    }

    try {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: DEFAULT_CALL_TIMEOUT_MS,
      });
      return result as CallToolResult;
    } catch (error) {
      // The HTTP session can disappear (native host restarted, session evicted, client DELETE):
      // reconnect once and retry so a long-lived stdio proxy keeps working.
      if (!isSessionLostError(error)) throw error;
      getNativeLogger().warn(
        { evt: 'stdio_proxy_retry', tool: name, error: (error as Error).message },
        'retry tool call after MCP session loss',
      );
      client = await ensureMcpClient({ forceReconnect: true });
      if (!client) throw error;
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: DEFAULT_CALL_TIMEOUT_MS,
      });
      return result as CallToolResult;
    }
  } catch (error: any) {
    return {
      content: [
        {
          type: 'text',
          text: `Error calling tool: ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

async function main() {
  const transport = new StdioServerTransport();
  await getStdioMcpServer().connect(transport);
}

main().catch((error) => {
  console.error('Fatal error Chrome MCP Server main():', error);
  process.exit(1);
});
