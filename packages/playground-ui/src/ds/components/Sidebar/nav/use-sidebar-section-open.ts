import { useState } from 'react';

const storageKey = (key: string) => `mastra:sidebar:open:${key}`;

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
 * `openOnMount` opens it for this visit without overwriting what they chose.
 */
export function useSidebarSectionOpen(
  key: string,
  { defaultOpen = false, openOnMount = false }: SidebarSectionOpenOptions = {},
) {
  const [open, setOpenState] = useState(() => openOnMount || (readStored(key) ?? defaultOpen));
  const setOpen = (next: boolean) => {
    try {
      localStorage.setItem(storageKey(key), next ? 'open' : 'closed');
    } catch {
      // Unavailable storage keeps the choice for this visit only.
    }
    setOpenState(next);
  };
  return [open, setOpen] as const;
}
