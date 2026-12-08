import type { ReactNode } from 'react';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface WorkflowRecentRunsProps {
  /** Next to the title, e.g. `WorkflowRecentRuns.Count`; left out while there is nothing to count. */
  count?: ReactNode;
  /** The history: a skeleton, an error, an empty state, or a `WorkflowRecentRuns.List`. */
  children: ReactNode;
}

/** The "Recent runs" section: a title that folds the history away, and the history scrolling under it. */
export function WorkflowRecentRunsLayout({ count, children }: WorkflowRecentRunsProps) {
  return (
    <Collapsible defaultOpen className="min-h-0">
      <CollapsibleTrigger variant="caption" tone="muted" inset="md" className="shrink-0">
        <DisclosureChevron direction="right" className="size-4" />
        <span>Recent runs</span>
        {count}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted fill>
        <ScrollArea className="min-h-0 w-full flex-1" mask={{ top: false }}>
          {children}
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  );
}
