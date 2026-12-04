import type { ReactNode } from 'react';
import { SkillCountSkeleton } from './workspace-search';
import { WorkspaceTreeSkeleton } from './workspace-tree';
import { Button } from '@/ds/components/Button';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { SearchIcon } from '@/ds/icons';
import { IconFolderAddRight } from '@/ds/icons/central/IconFolderAddRight';
import { IconMagicWand } from '@/ds/icons/central/IconMagicWand';

export interface WorkspaceTreeViewSkeletonProps {
  /** The workspace has skills: their count holds its place next to "Files". */
  withSkills?: boolean;
  /** The host's own aside actions (`WorkspaceTreeView`'s `asideActions`), disabled, after the built-in ones. */
  asideActions?: ReactNode;
  /** Skeleton rows in the tree. */
  rows?: number;
}

/**
 * `WorkspaceTreeView` before the host knows which workspace to show: the same two panes (files aside, open file) at
 * their default sizes, the aside header with its actions disabled, and the file tree as skeleton rows. Once the view
 * mounts, its tree keeps the same skeleton until the files arrive.
 */
export function WorkspaceTreeViewSkeleton({
  withSkills = true,
  asideActions,
  rows = 3,
}: WorkspaceTreeViewSkeletonProps) {
  return (
    <div className="flex size-full min-h-0 min-w-0 overflow-hidden">
      <div className="flex h-full w-1/4 min-w-50 flex-col border-r border-border">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <Txt as="span" variant="label" tone="muted" className="block min-w-0 flex-1">
            <Metadata singleLine>
              <Metadata.Item>Files</Metadata.Item>
              {withSkills && (
                <Metadata.Item>
                  <SkillCountSkeleton />
                </Metadata.Item>
              )}
            </Metadata>
          </Txt>
          <div inert className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="icon-sm" aria-label="Search files and skills" disabled>
              <SearchIcon />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="New folder" disabled>
              <IconFolderAddRight />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Add skill" disabled>
              <IconMagicWand />
            </Button>
            {asideActions}
          </div>
        </div>
        <WorkspaceTreeSkeleton rows={rows} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="h-11 shrink-0 border-b border-border" />
      </div>
    </div>
  );
}
