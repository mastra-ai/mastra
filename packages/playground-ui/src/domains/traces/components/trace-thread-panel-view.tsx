import type { ReactNode } from 'react';

import { DataPanel } from '@/ds/components/DataPanel';
import { Drawer, DrawerContent } from '@/ds/components/Drawer';

export interface TraceThreadPanelViewProps {
  /** Keep the panel mounted and toggle `open` so the drawer animates in and out. */
  open: boolean;
  threadId: string;
  /** Close the thread drawer, revealing the trace panel underneath. */
  onClose: () => void;
  /** The drawer takes the full frame while a span detail is open in the thread; otherwise it opens wide. */
  hasSelectedSpan?: boolean;
  /** Sibling-drawer elevation (see `DrawerContent`); defaults to 2, above the trace panel. */
  depth?: 1 | 2 | 3;
  /** Accessible drawer name; defaults to the thread id. */
  title?: string;
  /** `back` (default) leads the header with "Back to trace", for the drawer stacked above a trace; `close` ends it
   * with an X, for a drawer opened on its own. */
  dismiss?: 'back' | 'close';
  /** The thread itself, typically a `ThreadViewByTraceView` fed by the host. */
  children?: ReactNode;
}

/** The drawer that frames a full thread, stacked above the trace panel. Draws what the host hands it. */
export function TraceThreadPanelView({
  open,
  threadId,
  onClose,
  hasSelectedSpan = false,
  depth = 2,
  title,
  dismiss = 'back',
  children,
}: TraceThreadPanelViewProps) {
  return (
    <Drawer
      side="right"
      open={open}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DrawerContent
        aria-label={title ?? `Thread ${threadId}`}
        showCloseButton={false}
        depth={depth}
        size={hasSelectedSpan ? 'full' : 'wide'}
      >
        <DataPanel.Header>
          {dismiss === 'back' && <DataPanel.BackButton onClick={onClose} label="Back to trace" />}
          <DataPanel.HeaderContent>
            <DataPanel.Heading>
              Thread
              <DataPanel.CopyId id={threadId} />
            </DataPanel.Heading>
          </DataPanel.HeaderContent>
          {dismiss === 'close' && (
            <DataPanel.HeaderActions>
              <DataPanel.CloseButton onClick={onClose} label="Close thread" tooltip="Close thread" />
            </DataPanel.HeaderActions>
          )}
        </DataPanel.Header>
        <div className="min-h-0 flex-1">{children}</div>
      </DrawerContent>
    </Drawer>
  );
}
