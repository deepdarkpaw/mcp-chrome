import type { CallToolResult, TextContent, ImageContent } from '@modelcontextprotocol/sdk/types.js';
import type { ToolExecutionContext } from '@/entrypoints/background/browser-session/types';

export interface ToolResult extends CallToolResult {
  content: (TextContent | ImageContent)[];
  isError: boolean;
}

export interface ToolExecutor {
  /**
   * @param args tool arguments (a session copy: the dispatcher may inject `tabId`/`windowId`)
   * @param execCtx present only for MCP session calls; `undefined` keeps legacy behaviour
   */
  execute(args: any, execCtx?: ToolExecutionContext): Promise<ToolResult>;
}

export const createErrorResponse = (
  message: string = 'Unknown error, please try again',
): ToolResult => {
  return {
    content: [
      {
        type: 'text',
        text: message,
      },
    ],
    isError: true,
  };
};
