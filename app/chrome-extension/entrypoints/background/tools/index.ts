import { createErrorResponse } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import { LOCAL_SESSION_ID } from 'chrome-mcp-shared';
import type { ToolCallContext } from 'chrome-mcp-shared';
import * as browserTools from './browser';
import { flowRunTool, listPublishedFlowsTool } from './record-replay';
import { dispatchSessionToolCall } from '../browser-session';

const tools = { ...browserTools, flowRunTool, listPublishedFlowsTool } as any;
const toolsMap = new Map(Object.values(tools).map((tool: any) => [tool.name, tool]));

/**
 * Tool call parameter interface
 */
export interface ToolCallParam {
  name: string;
  args: any;
}

/**
 * Whether a call must run with legacy (pre-session) semantics.
 *
 * Calls without a native `ToolCallContext` and calls tagged with `LOCAL_SESSION_ID` (options UI,
 * record-replay, quick panel) behave exactly as before: they resolve "the active tab".
 */
export function shouldUseLegacyPath(context?: ToolCallContext): boolean {
  return !context || context.sessionId === LOCAL_SESSION_ID;
}

/**
 * Handle tool execution
 *
 * @param param tool name + arguments
 * @param context MCP session context from the native server. When omitted (or `local`), the call
 *                is a legacy call and keeps the original active-tab behaviour.
 */
export const handleCallTool = async (param: ToolCallParam, context?: ToolCallContext) => {
  const tool = toolsMap.get(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }

  if (!shouldUseLegacyPath(context)) {
    return dispatchSessionToolCall({ name: param.name, args: param.args }, context, (name) =>
      toolsMap.get(name),
    );
  }

  try {
    return await tool.execute(param.args);
  } catch (error) {
    console.error(`Tool execution failed for ${param.name}:`, error);
    return createErrorResponse(
      error instanceof Error ? error.message : ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
    );
  }
};
