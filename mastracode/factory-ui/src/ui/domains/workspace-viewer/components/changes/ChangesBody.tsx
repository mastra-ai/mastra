import { SkeletonRows } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { lazy, Suspense } from 'react';
import type { Ref } from 'react';

import type { WorkspaceChangesScope } from '@internal/factory-contract';
import { useWorkspacePatches } from '@mastra/react/hooks/factory';
import type { DiffLayout } from '../../hooks/useDiffLayout';
import { ChangesEmptyState } from './ChangesEmptyState';
import { ChangesNotice } from './ChangesNotice';
import type { StackedDiffsHandle } from './diffs/StackedDiffs';

const StackedDiffs = lazy(() => import('./diffs/StackedDiffs').then(({ StackedDiffs }) => ({ default: StackedDiffs })));

const changesSkeleton = (
  <SkeletonRows
    label="Loading changes"
    rows={8}
    className="min-h-0 flex-1 gap-2 p-4"
    rowClassName="h-3.5"
    widths={['w-1/2', 'w-5/6', 'w-2/3', 'w-3/4']}
  />
);

interface ChangesBodyProps {
  workspacePath: string;
  scope: WorkspaceChangesScope;
  visible: boolean;
  layout: DiffLayout;
  diffsRef: Ref<StackedDiffsHandle>;
}

export function ChangesBody({ workspacePath, scope, visible, layout, diffsRef }: ChangesBodyProps) {
  const patches = useWorkspacePatches(workspacePath, scope, { enabled: visible });

  if (patches.error) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center">
        <Txt variant="caption" className="text-destructive-foreground">
          {patches.error.message}
        </Txt>
      </div>
    );
  }
  if (!patches.data) return changesSkeleton;
  if (patches.data.changes.length === 0) {
    return (
      <>
        <ChangesNotice changes={patches.data} />
        {patches.data.available || !patches.data.repositories ? (
          <ChangesEmptyState workspacePath={workspacePath} sandboxRunning={patches.data.available} />
        ) : null}
      </>
    );
  }
  return (
    <>
      <ChangesNotice changes={patches.data} />
      <Suspense fallback={changesSkeleton}>
        <StackedDiffs key={scope} ref={diffsRef} changes={patches.data} layout={layout} className="flex-1" />
      </Suspense>
    </>
  );
}
