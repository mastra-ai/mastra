import { useSyncExternalStore } from 'react';

// v2: the "configuration" tab became "memory" when the static memory config
// moved to the agent settings view; a new key invalidates stale stored values.
const STORAGE_KEY = 'agent-memory-sidebar-tab-v2';

type MemorySidebarTab = 'threads' | 'memory';

const listeners = new Set<() => void>();
/** The tab picked while the browser refused to store it, e.g. in a restricted context. */
let unstoredTab: MemorySidebarTab | undefined;

function readTab(): MemorySidebarTab {
  if (unstoredTab) return unstoredTab;
  try {
    return sessionStorage.getItem(STORAGE_KEY) === 'memory' ? 'memory' : 'threads';
  } catch {
    return 'threads';
  }
}

/** The server cannot read the session's storage, so it renders the thread list. */
const readServerTab = (): MemorySidebarTab => 'threads';

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The memory sidebar tab, kept for the browser session. */
export function useMemorySidebarTab() {
  const selectedTab = useSyncExternalStore(subscribe, readTab, readServerTab);

  const handleTabChange = (value: string) => {
    const tab = value === 'memory' ? 'memory' : 'threads';
    try {
      sessionStorage.setItem(STORAGE_KEY, tab);
      unstoredTab = undefined;
    } catch {
      unstoredTab = tab;
    }
    for (const listener of listeners) listener();
  };

  return { selectedTab, handleTabChange };
}
