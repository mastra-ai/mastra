import type { ReactNode } from 'react';

import { panelSurfaceStyle, WorkflowPanelResizeHandle } from './workflow-layout';

import { cn } from '@/utils/cn';

export interface WorkflowInformationFloatingPanelProps {
  /** Where the panel sits in the stack and how tall it may grow. */
  className: string;
  children: ReactNode;
}

/** A raised card floating over the graph, with the handle that resizes the side panel. */
export function WorkflowInformationFloatingPanel({ className, children }: WorkflowInformationFloatingPanelProps) {
  return (
    <div className={cn('relative flex min-h-0 min-w-0 flex-col', className)}>
      <section className={cn(panelSurfaceStyle, 'pointer-events-auto flex min-h-0 min-w-0 flex-col overflow-hidden')}>
        {children}
      </section>
      <WorkflowPanelResizeHandle />
    </div>
  );
}
