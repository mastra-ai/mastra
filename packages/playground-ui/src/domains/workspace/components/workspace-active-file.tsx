import type { ReactNode } from 'react';
import { Panel } from 'react-resizable-panels';

/** The pane showing the open file, beside the aside. */
export function WorkspaceActiveFile({ children }: { children: ReactNode }) {
  return (
    <Panel id="workspace-active-file" className="flex min-w-0 flex-col" minSize={30}>
      {children}
    </Panel>
  );
}
