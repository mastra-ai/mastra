import type { ReactNode } from 'react';
import { EmptyState } from '@/ds/components/EmptyState';

export interface WorkspaceEmptyProps {
  /** Ways to fill the workspace, such as New folder and Add skill. */
  actions?: ReactNode;
}

/** An empty workspace, or one whose root folder doesn't exist yet: one empty state instead of two panes. */
export function WorkspaceEmpty({ actions }: WorkspaceEmptyProps) {
  return (
    <EmptyState
      variant="fill"
      titleSlot="This workspace is empty"
      descriptionSlot="Files written by your agents will show up here."
      actionSlot={
        actions ? <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div> : undefined
      }
    />
  );
}
