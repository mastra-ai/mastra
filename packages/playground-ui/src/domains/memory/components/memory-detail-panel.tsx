import type { ReactNode } from 'react';

export interface MemoryDetailPanelProps {
  /** Usually a `MemoryStudioPanel`. */
  children: ReactNode;
}

/** Fills the memory sidebar with a detail panel, replacing its regular content while open. */
export function MemoryDetailPanel({ children }: MemoryDetailPanelProps) {
  return (
    <div data-testid="memory-sidebar-om-detail-subpanel" className="h-full min-h-0 min-w-0 overflow-hidden bg-card">
      {children}
    </div>
  );
}
