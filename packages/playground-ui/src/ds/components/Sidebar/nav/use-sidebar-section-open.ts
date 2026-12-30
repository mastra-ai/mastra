import { useState, useSyncExternalStore } from 'react';

const storageKey = (key: string) => `mastra:sidebar:open:${key}`;

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

function readStored(key: string): boolean | undefined {
  try {
    const stored = localStorage.getItem(storageKey(key));
    return stored === null ? undefined : stored === 'open';
  } catch {
    return undefined;
  }
}

export type SidebarSectionOpenOptions = {
  /** Open when nothing is kept for this section yet. */
  defaultOpen?: boolean;
  /** Open when it first draws, whatever was kept, such as a group holding the page you're on. */
  openOnMount?: boolean;
};

/**
 * Whether a sidebar section or group is open, kept in this browser per `key`. Only a person's own toggles are kept:
 * `openOnMount` opens it for this visit without overwriting what they chose. Server rendering and hydration use the
 * defaults, and the kept choice applies once in the browser.
 */
export function useSidebarSectionOpen(
  key: string,
  { defaultOpen = false, openOnMount = false }: SidebarSectionOpenOptions = {},
) {
  const stored = useSyncExternalStore(
    subscribe,
    () => readStored(key),
    () => undefined,
  );
  // What this visit shows over what's kept: `openOnMount`, or a choice storage couldn't keep.
  const [override, setOverride] = useState<boolean | undefined>(openOnMount ? true : undefined);
  const open = override ?? stored ?? defaultOpen;

  const setOpen = (next: boolean) => {
    try {
      localStorage.setItem(storageKey(key), next ? 'open' : 'closed');
      setOverride(undefined);
    } catch {
      // Unavailable storage keeps the choice for this visit only.
      setOverride(next);
    }
    listeners.forEach(listener => listener());
  };

  return [open, setOpen] as const;
}
