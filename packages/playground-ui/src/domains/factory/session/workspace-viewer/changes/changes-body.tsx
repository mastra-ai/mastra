import type { WorkspaceChangePatches } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';
import { lazy, Suspense } from 'react';
import type { Ref } from 'react';

import { Centered, CenteredNote, CenteredSpinner } from '../centered';
import type { UnavailableRenderer } from '../unavailable-renderer';
import { ChangesNotice } from './changes-notice';
import type { StackedDiffsHandle } from './diffs/stacked-diffs';
import type { DiffLayout } from './use-diff-layout';

const StackedDiffs = lazy(() =>
  import('./diffs/stacked-diffs').then(({ StackedDiffs }) => ({ default: StackedDiffs })),
);

export interface ChangesBodyProps {
  patches: WorkspaceRead<WorkspaceChangePatches>;
  layout: DiffLayout;
  diffsRef: Ref<StackedDiffsHandle>;
  unavailable: UnavailableRenderer;
}

/** Every change's diff, one card per file. */
export function ChangesBody({ patches, layout, diffsRef, unavailable }: ChangesBodyProps) {
  if (patches.status === 'failed') return <CenteredNote tone="destructive">{patches.message}</CenteredNote>;
  if (patches.status !== 'ready') return <CenteredSpinner />;

  const { value: changes } = patches;
  if (changes.changes.length === 0) {
    // With several repositories the notice already names each one that couldn't be read.
    const empty = changes.available ? (
      <CenteredNote>No changes</CenteredNote>
    ) : changes.repositories ? null : (
      <Centered>{unavailable(changes.reason)}</Centered>
    );
    return (
      <>
        <ChangesNotice changes={changes} />
        {empty}
      </>
    );
  }
  return (
    <>
      <ChangesNotice changes={changes} />
      <Suspense fallback={<CenteredSpinner />}>
        <StackedDiffs key={changes.scope} ref={diffsRef} changes={changes} layout={layout} className="flex-1" />
      </Suspense>
    </>
  );
}
