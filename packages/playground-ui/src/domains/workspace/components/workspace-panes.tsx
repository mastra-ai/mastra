import type { ReactNode } from 'react';
import { PanelGroup } from '@/lib/resize/panel-group';

/** The aside and the open file, side by side. */
export function WorkspacePanes({ children }: { children: ReactNode }) {
  return (
    <div className="size-full overflow-hidden">
      <PanelGroup className="size-full min-h-0 min-w-0" orientation="horizontal">
        {children}
      </PanelGroup>
    </div>
  );
}
