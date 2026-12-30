import type { ReactNode } from 'react';
import { CollapsiblePanel } from '@/lib/resize/collapsible-panel';
import { PanelSeparator } from '@/lib/resize/separator';

/** The resizable pane beside the open file, holding the tree or the search. */
export function WorkspaceAside({ children }: { children: ReactNode }) {
  return (
    <>
      <CollapsiblePanel
        direction="left"
        id="workspace-aside"
        minSize={200}
        maxSize="50%"
        defaultSize="25%"
        collapsible={false}
        className="min-w-0"
      >
        <div className="flex h-full min-h-0 flex-col">{children}</div>
      </CollapsiblePanel>
      <PanelSeparator className="w-px bg-border" />
    </>
  );
}
