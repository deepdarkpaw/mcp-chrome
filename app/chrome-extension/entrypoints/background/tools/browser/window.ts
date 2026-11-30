import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { getSession } from '../../browser-session/session-store';
import type { ToolExecutionContext } from '../../browser-session/types';

interface TabSummary {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  /** Session ownership annotation, present only for session-scoped calls. */
  owner?: 'self' | 'other_session' | null;
}

class WindowTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS;

  /**
   * List windows and tabs.
   *
   * Session mode (`execCtx` present) additionally annotates every tab with its owner so a client
   * can tell which tabs belong to its own session, and reports the session's current tab.
   */
  async execute(_args?: unknown, execCtx?: ToolExecutionContext): Promise<ToolResult> {
    try {
      const windows = await chrome.windows.getAll({ populate: true });
      let tabCount = 0;

      const structuredWindows = windows.map((window) => {
        const tabs =
          window.tabs?.map((tab) => {
            tabCount++;
            const tabId = tab.id || 0;
            const summary: TabSummary = {
              tabId,
              url: tab.url || '',
              title: tab.title || '',
              active: tab.active || false,
            };
            if (execCtx) {
              summary.owner = execCtx.describeTabOwner(tabId);
            }
            return summary;
          }) || [];

        return {
          windowId: window.id || 0,
          tabs: tabs,
        };
      });

      const result: Record<string, unknown> = {
        windowCount: windows.length,
        tabCount: tabCount,
        windows: structuredWindows,
      };

      if (execCtx) {
        result.sessionId = execCtx.sessionId;
        result.currentTabId = getSession(execCtx.sessionId)?.currentTabId ?? null;
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in WindowTool.execute:', error);
      return createErrorResponse(
        `Error getting windows and tabs information: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const windowTool = new WindowTool();
