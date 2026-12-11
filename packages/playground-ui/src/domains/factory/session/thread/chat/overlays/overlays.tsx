import { useState } from 'react';
import type { ReactNode } from 'react';

import { OverlaysContext } from './OverlaysContext';
import type { OverlayName, OverlaysApi } from './OverlaysContext';
import { ShortcutsOverlay } from './ShortcutsOverlay';

const CLOSED: Record<OverlayName, boolean> = {
  search: false,
  sidebar: false,
  shortcuts: false,
};

// Consumers sit in unrelated branches of the layout tree — context, not props
export function OverlaysProvider({
  globalSearch = false,
  children,
}: {
  /** The host binds ⌘K to its own global search, so the shortcuts help lists it. */
  globalSearch?: boolean;
  children: ReactNode;
}) {
  const [openState, setOpenState] = useState<Record<OverlayName, boolean>>(CLOSED);

  const isOpen = (name: OverlayName) => openState[name];
  const open = (name: OverlayName) => setOpenState(state => ({ ...state, [name]: true }));
  const close = (name: OverlayName) => setOpenState(state => ({ ...state, [name]: false }));
  const toggle = (name: OverlayName) => setOpenState(state => ({ ...state, [name]: !state[name] }));

  const value: OverlaysApi = { isOpen, open, close, toggle };

  return (
    <OverlaysContext.Provider value={value}>
      {children}
      {openState.shortcuts && <ShortcutsOverlay globalSearch={globalSearch} />}
    </OverlaysContext.Provider>
  );
}
