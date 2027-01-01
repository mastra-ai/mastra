import type { WorkspaceChangePatches } from '@mastra/client-js';
import { memo, useImperativeHandle, useRef } from 'react';
import type { Ref } from 'react';

import { changesInTreeOrder } from '../tree/change-tree';
import type { DiffLayout } from '../use-diff-layout';
import { ChangeDiff } from './change-diff';
import { CodeDiffList } from '@/ds/components/CodeDiff';

export interface StackedDiffsHandle {
  scrollToFile(path: string): void;
}

interface StackedDiffsProps {
  changes: WorkspaceChangePatches;
  layout: DiffLayout;
  className?: string;
  ref?: Ref<StackedDiffsHandle>;
}

function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Memoized: the viewer around it renders again with every piece of the transcript that streams in. */
export const StackedDiffs = memo(function StackedDiffs({ changes, layout, className, ref }: StackedDiffsProps) {
  const cardsByPath = useRef(new Map<string, HTMLDivElement>());

  useImperativeHandle(
    ref,
    () => ({ scrollToFile: path => cardsByPath.current.get(path)?.scrollIntoView({ block: 'start' }) }),
    [],
  );

  const trackCard = (path: string) => (element: HTMLDivElement) => {
    cardsByPath.current.set(path, element);
    return () => void cardsByPath.current.delete(path);
  };

  return (
    <CodeDiffList className={className}>
      {changesInTreeOrder(changes).map(change => (
        <ChangeDiff
          key={change.path}
          ref={trackCard(change.path)}
          change={change}
          patch={ownValue(changes.patches, change.path)}
          omission={ownValue(changes.omittedPatches, change.path)}
          layout={layout}
        />
      ))}
    </CodeDiffList>
  );
});
