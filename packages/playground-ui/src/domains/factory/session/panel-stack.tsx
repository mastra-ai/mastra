import { createContext, useContext, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { sidePanelsClass } from './thread/workspace-viewer/layout';
import { cn } from '@/lib/utils';

/** The element under the first card that the side panels go in; null until it mounts, undefined outside a stack. */
const SidePanelsHostContext = createContext<HTMLElement | null | undefined>(undefined);

/**
 * The session panel's cards, one above the other: `children` in the first, then the panels a `PanelFrame` inside
 * them passes along, each in a card of its own. The box around the stack sets its height (`--panel-room`).
 */
export function PanelStack({
  card,
  contentClassName,
  full,
  children,
}: {
  /** The first card's own box: its surface and height. */
  card: Omit<ComponentProps<'div'>, 'children' | 'ref'> & { 'data-resized'?: boolean };
  /** On the first card's content and on the panels under it, so both come and go as one. */
  contentClassName?: string;
  /** The first card takes the whole height. The panels step aside but stay mounted, so they come back as they were. */
  full: boolean;
  children: ReactNode;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <SidePanelsHostContext.Provider value={host}>
      <div {...card} className={cn('pointer-events-auto flex min-h-0 flex-col overflow-hidden', card.className)}>
        <div className={cn('flex min-h-0 grow flex-col', contentClassName)}>{children}</div>
      </div>
      <div ref={setHost} className={cn(sidePanelsClass, contentClassName, full && 'hidden')} />
    </SidePanelsHostContext.Provider>
  );
}

/** Draws `children` as cards under the stack's first one, or in place where there is no stack. */
export function SidePanels({ children }: { children: ReactNode }) {
  const host = useContext(SidePanelsHostContext);
  if (host === undefined) return children;
  return host && createPortal(children, host);
}
