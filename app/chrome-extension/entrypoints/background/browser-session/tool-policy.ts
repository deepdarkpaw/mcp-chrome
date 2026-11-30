/**
 * Tab policy table: how a session-scoped call selects and locks tabs.
 *
 * The table covers every tool exposed through `TOOL_SCHEMAS` in `packages/shared/src/tools.ts`
 * plus the record-replay tools. Unknown names fall back to `tab` (safest: resolve, claim, lock).
 *
 * Selection rules used while building this table (code is authoritative, not the wording of the
 * tool description):
 * - `tab_focus`  the code path activates a tab, focuses a window or calls
 *                `chrome.tabs.captureVisibleTab` (which captures whatever tab is visible)
 * - `tab`        the code path only touches the given tab through CDP / content scripts / scripting
 * - `navigate`   the tool itself looks up or opens tabs (`chrome.tabs.create` / `windows.create`)
 * - `none`       no tab is touched at all
 */

import { TOOL_NAMES } from 'chrome-mcp-shared';
import { LOG_PREFIX } from './config';
import type { TabPolicyName, ToolPolicyResolver } from './types';

const { BROWSER, RECORD_REPLAY } = TOOL_NAMES;

/** True when a non-empty string argument is present. */
function hasString(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  return typeof value === 'string' && value.length > 0;
}

/**
 * `chrome_screenshot` captures through `captureVisibleTab` for every path except a background CDP
 * viewport capture, so it needs the window lock unless that exact combination is requested.
 */
function screenshotPolicy(args: Record<string, unknown>): TabPolicyName {
  const cdpOnly =
    args.background === true && args.fullPage !== true && !hasString(args, 'selector');
  return cdpOnly ? 'tab' : 'tab_focus';
}

/**
 * `chrome_computer` is CDP driven (no focus change) except `action="screenshot"`, which delegates
 * to the screenshot tool and therefore hits `captureVisibleTab` unless `background=true`.
 */
function computerPolicy(args: Record<string, unknown>): TabPolicyName {
  return args.action === 'screenshot' && args.background !== true ? 'tab_focus' : 'tab';
}

/**
 * `chrome_network_capture` reuses/creates a tab when a URL is given (webRequest backend), and the
 * debugger backend additionally activates the tab and focuses its window.
 */
function networkCapturePolicy(args: Record<string, unknown>): TabPolicyName {
  if (args.action !== 'start') return 'tab';
  if (hasString(args, 'url')) return 'navigate';
  return args.needResponseBody === true ? 'tab_focus' : 'tab';
}

/**
 * `chrome_console` / `chrome_get_web_content` open a tab for a URL argument (and activate it
 * unless `background=true`), otherwise they operate on one tab.
 */
function urlAwarePolicy(args: Record<string, unknown>): TabPolicyName {
  return hasString(args, 'url') ? 'navigate' : 'tab';
}

export const TOOL_TAB_POLICY: Record<string, ToolPolicyResolver> = {
  // ---- tab list ----
  [BROWSER.GET_WINDOWS_AND_TABS]: 'list_tabs', // reads chrome.windows.getAll; only annotations added

  // ---- navigation / tab management ----
  [BROWSER.NAVIGATE]: 'navigate', // matches existing tabs, creates tabs/windows, focuses by default
  [BROWSER.SWITCH_TAB]: 'switch_tab', // activates a tab + focuses its window
  [BROWSER.CLOSE_TABS]: 'close_tabs', // closes tabs; must never close another session's tab

  // ---- page interaction ----
  [BROWSER.READ_PAGE]: 'tab', // content script / accessibility tree, no focus change
  [BROWSER.COMPUTER]: computerPolicy, // CDP input injection; screenshot action captures visible tab
  [BROWSER.SCREENSHOT]: screenshotPolicy, // captureVisibleTab unless background CDP viewport capture
  [BROWSER.CLICK]: 'tab', // content script / CDP, no focus change
  [BROWSER.FILL]: 'tab', // content script, no focus change
  [BROWSER.KEYBOARD]: 'tab', // CDP Input.dispatchKeyEvent on the target tab
  [BROWSER.JAVASCRIPT]: 'tab', // CDP Runtime.evaluate / scripting.executeScript
  [BROWSER.CONSOLE]: urlAwarePolicy, // navigates when `url` is given, else CDP console capture
  [BROWSER.FILE_UPLOAD]: 'tab', // CDP DOM.setFileInputFiles
  [BROWSER.HANDLE_DIALOG]: 'tab', // CDP Page.handleJavaScriptDialog
  [BROWSER.REQUEST_ELEMENT_SELECTION]: 'tab_focus', // element-picker activates tab + focuses window
  [BROWSER.WEB_FETCHER]: urlAwarePolicy, // reuses/opens a tab for `url`, else reads the current tab
  [BROWSER.GIF_RECORDER]: 'tab', // CDP screencast frames of the given tab

  // ---- network ----
  [BROWSER.NETWORK_REQUEST]: 'tab', // sends the request from a content script in the target tab
  [BROWSER.NETWORK_CAPTURE]: networkCapturePolicy, // start+url opens a tab; debugger backend focuses

  // ---- performance ----
  [BROWSER.PERFORMANCE_START_TRACE]: 'tab', // CDP Tracing on one tab
  [BROWSER.PERFORMANCE_STOP_TRACE]: 'tab', // same tab that started the trace
  [BROWSER.PERFORMANCE_ANALYZE_INSIGHT]: 'tab', // reads LAST_RESULTS keyed by tab id (per-tab state)

  // ---- no tab involved ----
  [BROWSER.HANDLE_DOWNLOAD]: 'none', // chrome.downloads only
  [BROWSER.HISTORY]: 'none', // chrome.history only (tab query is just for filtering)
  [BROWSER.BOOKMARK_SEARCH]: 'none', // chrome.bookmarks only
  [BROWSER.BOOKMARK_ADD]: (args) => (hasString(args, 'url') ? 'none' : 'tab'), // uses tab URL when none given
  [BROWSER.BOOKMARK_DELETE]: 'none', // chrome.bookmarks only
  [RECORD_REPLAY.FLOW_RUN]: 'none', // flows drive their own tabs; inner tools stay legacy
  [RECORD_REPLAY.LIST_PUBLISHED]: 'none', // storage read only
};

/** Prefix used for dynamic record-replay flow tools (`flow.<slug>`); they run legacy inside. */
export const FLOW_TOOL_PREFIX = 'flow.';

/** Resolve the policy for a tool call. Unknown tools default to `tab`. */
export function resolveToolPolicy(
  toolName: string,
  args: Record<string, unknown> = {},
): TabPolicyName {
  if (toolName.startsWith(FLOW_TOOL_PREFIX)) return 'none';
  const entry = TOOL_TAB_POLICY[toolName];
  if (!entry) {
    console.warn(`${LOG_PREFIX} unknown tool, defaulting to tab policy`, { toolName });
    return 'tab';
  }
  return typeof entry === 'function' ? entry(args) : entry;
}
