/**
 * Minimal in-memory Chrome API fake for browser-session tests.
 *
 * Only the surface the session layer touches is implemented (tabs / windows / storage.session /
 * tabGroups + the events used for lifecycle tests). Everything is synchronous state behind
 * promise-based APIs so tests stay deterministic.
 */

/** Chrome's window types (the `chrome.windows.WindowType` alias is not exported by @types/chrome). */
export type FakeWindowType = 'normal' | 'popup' | 'panel' | 'app' | 'devtools';

/** Chrome's tab loading status. */
export type FakeTabStatus = 'unloaded' | 'loading' | 'complete';

export interface FakeTab {
  id: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  active: boolean;
  groupId: number;
  status: FakeTabStatus;
}

export interface FakeWindow {
  id: number;
  type: FakeWindowType;
  focused: boolean;
}

export interface FakeChromeController {
  chrome: typeof chrome;
  tabs: Map<number, FakeTab>;
  windows: Map<number, FakeWindow>;
  storage: Map<string, unknown>;
  /** Recorded chrome.tabs.group / ungroup / tabGroups.update calls. */
  groupCalls: { tabIds: number[]; groupId: number }[];
  ungroupCalls: number[][];
  groupUpdateCalls: { groupId: number; title?: string; color?: string }[];
  windowUpdateCalls: { windowId: number; properties: chrome.windows.UpdateInfo }[];
  tabUpdateCalls: { tabId: number; properties: chrome.tabs.UpdateProperties }[];
  removedTabIds: number[];
  /** Add a tab and return it (does not fire onCreated). */
  addTab(input: Partial<FakeTab> & { url: string }): FakeTab;
  addWindow(type?: FakeWindowType): FakeWindow;
  /** Remove a tab and fire tabs.onRemoved like Chrome does. */
  removeTab(tabId: number): void;
  fireTabRemoved(tabId: number): void;
  fireTabReplaced(addedTabId: number, removedTabId: number): void;
  fireGroupRemoved(groupId: number): void;
  setActiveTab(tabId: number): void;
  getLastGroupId(): number;
}

type Listener<T extends (...args: any[]) => void> = T;

function createEvent<T extends (...args: any[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener: (listener: T) => listeners.add(listener),
    removeListener: (listener: T) => listeners.delete(listener),
    hasListener: (listener: T) => listeners.has(listener),
    emit: (...args: Parameters<T>) => {
      for (const listener of [...listeners]) listener(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

/** Convert a Chrome match pattern (`*://host/path*`) to a RegExp; plain urls match exactly. */
function matchPatternToRegExp(pattern: string): RegExp | null {
  if (!pattern.includes('*')) return null;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesUrl(tabUrl: string, pattern: string): boolean {
  const regexp = matchPatternToRegExp(pattern);
  if (regexp) return regexp.test(tabUrl);
  return tabUrl === pattern;
}

export function createChromeFake(): FakeChromeController {
  const tabs = new Map<number, FakeTab>();
  const windows = new Map<number, FakeWindow>();
  const storage = new Map<string, unknown>();
  const groupCalls: { tabIds: number[]; groupId: number }[] = [];
  const ungroupCalls: number[][] = [];
  const groupUpdateCalls: { groupId: number; title?: string; color?: string }[] = [];
  const windowUpdateCalls: { windowId: number; properties: chrome.windows.UpdateInfo }[] = [];
  const tabUpdateCalls: { tabId: number; properties: chrome.tabs.UpdateProperties }[] = [];
  const removedTabIds: number[] = [];

  let nextTabId = 1;
  let nextWindowId = 100;
  let nextGroupId = 1;

  const onCreated = createEvent<(tab: chrome.tabs.Tab) => void>();
  const onRemoved = createEvent<(tabId: number, info: chrome.tabs.TabRemoveInfo) => void>();
  const onReplaced = createEvent<(added: number, removed: number) => void>();
  const onUpdated =
    createEvent<(tabId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void>();
  const onGroupRemoved = createEvent<(group: chrome.tabGroups.TabGroup) => void>();

  const toChromeTab = (tab: FakeTab): chrome.tabs.Tab =>
    ({
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      groupId: tab.groupId,
      status: tab.status,
    }) as chrome.tabs.Tab;

  const toChromeWindow = (win: FakeWindow): chrome.windows.Window =>
    ({
      id: win.id,
      type: win.type,
      focused: win.focused,
      tabs: [...tabs.values()].filter((t) => t.windowId === win.id).map(toChromeTab),
    }) as chrome.windows.Window;

  const addWindow = (type: FakeWindowType = 'normal'): FakeWindow => {
    // The first window of a browser is the focused one.
    const win: FakeWindow = { id: nextWindowId++, type, focused: windows.size === 0 };
    windows.set(win.id, win);
    return win;
  };

  const addTab = (input: Partial<FakeTab> & { url: string }): FakeTab => {
    let windowId = input.windowId;
    if (typeof windowId !== 'number') {
      const existing = [...windows.values()].find((w) => w.type === 'normal');
      windowId = existing ? existing.id : addWindow().id;
    }
    if (!windows.has(windowId)) {
      windows.set(windowId, { id: windowId, type: 'normal', focused: false });
    }
    const tab: FakeTab = {
      id: input.id ?? nextTabId++,
      windowId,
      index: input.index ?? tabs.size,
      url: input.url,
      title: input.title ?? input.url,
      active: input.active ?? false,
      groupId: input.groupId ?? -1,
      status: input.status ?? 'complete',
    };
    tabs.set(tab.id, tab);
    if (tab.active) {
      // Chrome keeps exactly one active tab per window.
      for (const other of tabs.values()) {
        if (other.windowId === tab.windowId && other.id !== tab.id) other.active = false;
      }
    }
    nextTabId = Math.max(nextTabId, tab.id + 1);
    return tab;
  };

  const removeTab = (tabId: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    removedTabIds.push(tabId);
    onRemoved.emit(tabId, { windowId: tab.windowId, isWindowClosing: false });
  };

  const setActiveTab = (tabId: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    for (const other of tabs.values()) {
      if (other.windowId === tab.windowId) other.active = other.id === tabId;
    }
  };

  const chromeFake = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      sendMessage: async () => undefined,
      connect: () => ({
        onMessage: { addListener: () => {}, removeListener: () => {} },
        onDisconnect: { addListener: () => {}, removeListener: () => {} },
        postMessage: () => {},
        disconnect: () => {},
      }),
      onMessage: createEvent(),
      onStartup: createEvent(),
      onInstalled: createEvent(),
    },
    tabs: {
      get: async (tabId: number) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return toChromeTab(tab);
      },
      query: async (queryInfo: any = {}) => {
        let result = [...tabs.values()];
        if (typeof queryInfo.windowId === 'number') {
          result = result.filter((t) => t.windowId === queryInfo.windowId);
        }
        if (queryInfo.active === true) result = result.filter((t) => t.active);
        if (queryInfo.currentWindow === true) {
          const focused = [...windows.values()].find((w) => w.focused);
          if (focused) result = result.filter((t) => t.windowId === focused.id);
        }
        if (typeof queryInfo.url === 'string') {
          result = result.filter((t) => matchesUrl(t.url, queryInfo.url));
        } else if (Array.isArray(queryInfo.url)) {
          result = result.filter((t) => queryInfo.url.some((p: string) => matchesUrl(t.url, p)));
        }
        return result.map(toChromeTab);
      },
      create: async (props: chrome.tabs.CreateProperties) => {
        const windowId =
          typeof props.windowId === 'number'
            ? props.windowId
            : ([...windows.values()].find((w) => w.focused)?.id ??
              [...windows.values()].find((w) => w.type === 'normal')?.id);
        const tab = addTab({
          url: props.url ?? 'about:blank',
          windowId,
          active: props.active ?? true,
        });
        onCreated.emit(toChromeTab(tab));
        return toChromeTab(tab);
      },
      update: async (tabId: number, properties: chrome.tabs.UpdateProperties) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        tabUpdateCalls.push({ tabId, properties });
        if (typeof properties.url === 'string') tab.url = properties.url;
        if (properties.active === true) setActiveTab(tabId);
        onUpdated.emit(tabId, {} as chrome.tabs.TabChangeInfo, toChromeTab(tab));
        return toChromeTab(tab);
      },
      remove: async (idOrIds: number | number[]) => {
        const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
        for (const id of ids) removeTab(id);
      },
      reload: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      captureVisibleTab: async () => 'data:image/png;base64,ZmFrZQ==',
      group: async (options: chrome.tabs.GroupOptions) => {
        const tabIds = (
          Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds]
        ) as number[];
        let groupId = options.groupId ?? -1;
        if (groupId < 0) groupId = nextGroupId++;
        for (const id of tabIds) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = groupId;
        }
        groupCalls.push({ tabIds, groupId });
        return groupId;
      },
      ungroup: async (tabIds: number | number[]) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        ungroupCalls.push(ids);
        for (const id of ids) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = -1;
        }
      },
      sendMessage: async () => ({ status: 'pong' }),
      onCreated,
      onRemoved,
      onReplaced,
      onUpdated,
    },
    windows: {
      getAll: async (info: any = {}) => {
        const all = [...windows.values()].filter(
          (w) => !info.windowTypes || info.windowTypes.includes(w.type),
        );
        return info.populate
          ? all.map(toChromeWindow)
          : all.map((w) => ({ id: w.id, type: w.type }));
      },
      get: async (windowId: number) => toChromeWindow(windows.get(windowId) ?? addWindow()),
      getLastFocused: async (info: any = {}) => {
        const all = [...windows.values()].filter(
          (w) => !info.windowTypes || info.windowTypes.includes(w.type),
        );
        const focused = all.find((w) => w.focused) ?? all[0];
        if (!focused) throw new Error('No window');
        return toChromeWindow(focused);
      },
      update: async (windowId: number, properties: chrome.windows.UpdateInfo) => {
        const win = windows.get(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}.`);
        windowUpdateCalls.push({ windowId, properties });
        if (properties.focused === true) {
          for (const other of windows.values()) other.focused = other.id === windowId;
        }
        return toChromeWindow(win);
      },
      create: async (props: chrome.windows.CreateData = {}) => {
        const win = addWindow();
        win.focused = props.focused ?? true;
        if (props.url) {
          const url = typeof props.url === 'string' ? props.url : props.url[0];
          addTab({ url, windowId: win.id, active: true });
        }
        return toChromeWindow(win);
      },
      onRemoved: createEvent(),
    },
    storage: {
      session: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries(storage);
          const keys = Array.isArray(key) ? key : [key];
          const result: Record<string, unknown> = {};
          for (const k of keys) if (storage.has(k)) result[k] = storage.get(k);
          return result;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) storage.set(k, v);
        },
        remove: async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) storage.delete(k);
        },
      },
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
    },
    tabGroups: {
      get: async (groupId: number) => {
        const tab = [...tabs.values()].find((t) => t.groupId === groupId);
        if (!tab && !groupUpdateCalls.some((c) => c.groupId === groupId)) {
          throw new Error(`No group with id: ${groupId}.`);
        }
        const update = groupUpdateCalls.find((c) => c.groupId === groupId);
        return {
          id: groupId,
          title: update?.title,
          color: update?.color,
        } as chrome.tabGroups.TabGroup;
      },
      update: async (groupId: number, properties: chrome.tabGroups.UpdateProperties) => {
        groupUpdateCalls.push({
          groupId,
          title: properties.title ?? undefined,
          color: properties.color ?? undefined,
        });
        return { id: groupId } as chrome.tabGroups.TabGroup;
      },
      onRemoved: onGroupRemoved,
    },
  };

  return {
    chrome: chromeFake as unknown as typeof chrome,
    tabs,
    windows,
    storage,
    groupCalls,
    ungroupCalls,
    groupUpdateCalls,
    windowUpdateCalls,
    tabUpdateCalls,
    removedTabIds,
    addTab,
    addWindow,
    removeTab,
    fireTabRemoved: (tabId: number) => removeTab(tabId),
    fireTabReplaced: (addedTabId: number, removedTabId: number) => {
      const tab = tabs.get(removedTabId);
      if (tab) {
        tabs.delete(removedTabId);
        tab.id = addedTabId;
        tabs.set(addedTabId, tab);
      }
      onReplaced.emit(addedTabId, removedTabId);
    },
    fireGroupRemoved: (groupId: number) =>
      onGroupRemoved.emit({ id: groupId } as chrome.tabGroups.TabGroup),
    setActiveTab,
    getLastGroupId: () => nextGroupId - 1,
  };
}

/** Install the fake as `globalThis.chrome`. */
export function installChromeFake(): FakeChromeController {
  const controller = createChromeFake();
  (globalThis as unknown as { chrome: typeof chrome }).chrome = controller.chrome;
  return controller;
}
